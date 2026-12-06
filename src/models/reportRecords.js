import { REPORT_DATE_SCOPES, REPORT_ENGINES, validateReportExpressions } from './reportEngine.js';

export const FIGURE_TYPE_OPTIONS = [
  ['monetary', 'Monetary'],
  ['percentage', 'Percentage'],
  ['integer', 'Integer'],
  ['float', 'Float'],
  ['date', 'Date'],
  ['datetime', 'Datetime'],
  ['boolean', 'Boolean'],
  ['string', 'String'],
];
const FIGURE_TYPE_VALUES = new Set(FIGURE_TYPE_OPTIONS.map(([code]) => code));

const label = (type, text, extra = {}) => ({ type, label: text, ...extra });
const related = (model, field, id, db) => (db.records?.[model] ?? []).filter((record) => record[field] === id);

/** Validate a report column definition against required fields, figure type, and expression label uniqueness. */
export function validateReportColumn(column, seenLabels = new Set()) {
  if (!String(column?.name ?? '').trim()) return 'Name is required';
  const exprLabel = String(column?.expression_label ?? '');
  if (!exprLabel.trim()) return 'Expression Label is required';
  const figureType = column?.figure_type ?? 'monetary';
  if (!FIGURE_TYPE_VALUES.has(figureType)) return 'Invalid figure type';
  if (seenLabels.has(exprLabel)) return 'The Expression label must be unique per account report.';
  seenLabels.add(exprLabel);
  return null;
}

function columnGuard(db, _before, column) {
  const report = (db.records?.['account.report'] ?? []).find((item) => item.id === column.report_id);
  if (!report) return 'Select an existing report';
  if ((column.company_id ?? 1) !== (report.company_id ?? 1)) return 'Report column company must match the report';
  const siblings = related('account.report.column', 'report_id', column.report_id, db).filter((item) => item.id !== column.id);
  const seenLabels = new Set(siblings.map((item) => item.expression_label).filter((v) => v != null && v !== ''));
  return validateReportColumn(column, seenLabels);
}

function lineGuard(db, before, line) {
  const report = (db.records['account.report'] ?? []).find((item) => item.id === line.report_id);
  if (!report) return 'Select an existing report';
  if ((line.company_id ?? 1) !== (report.company_id ?? 1)) return 'Report line company must match the report';
  const siblings = related('account.report.line', 'report_id', line.report_id, db).filter((item) => item.id !== line.id);
  if (line.code && siblings.some((item) => item.code === line.code)) return `Duplicate report line code: ${line.code}`;
  let parent = line.parent_id;
  const visited = new Set([line.id]);
  while (parent) {
    if (visited.has(parent)) return 'Report line parent cycle';
    visited.add(parent);
    const row = siblings.find((item) => item.id === parent);
    if (!row) return 'Parent line must belong to the same report';
    parent = row.parent_id;
  }
  return null;
}

function expressionGuard(db, before, expression) {
  const line = (db.records['account.report.line'] ?? []).find((item) => item.id === expression.report_line_id);
  if (!line) return 'Select an existing report line';
  if ((expression.company_id ?? 1) !== (line.company_id ?? 1)) return 'Expression company must match the report line';
  const lines = related('account.report.line', 'report_id', line.report_id, db);
  const ids = new Set(lines.map((item) => item.id));
  const expressions = (db.records['account.report.expression'] ?? []).filter((item) => ids.has(item.report_line_id) && item.id !== expression.id);
  return validateReportExpressions(lines, [...expressions, expression]);
}

export const reportRecordModels = {
  'account.report.line': {
    label: 'Accounting Report Lines',
    fields: {
      report_id: label('many2one', 'Report', { relation: 'account.report', required: true }),
      parent_id: label('many2one', 'Parent Line', { relation: 'account.report.line' }),
      children_ids: label('one2many', 'Child Lines', {
        relation: 'account.report.line',
        openRelated: true,
        fields: {
          name: label('char', 'Name'),
          code: label('char', 'Code'),
          sequence: label('integer', 'Sequence'),
        },
        compute: (line, db) => related('account.report.line', 'parent_id', line.id, db),
      }),
      sequence: label('integer', 'Sequence'), name: label('char', 'Name', { required: true }), code: label('char', 'Code'),
      inline_code: label('char', 'Inline Code', { readonly: true }),
      hierarchy_level: label('integer', 'Level'), strong: label('boolean', 'Emphasized'), foldable: label('boolean', 'Foldable'), hide_if_zero: label('boolean', 'Hide if Zero'),
      print_on_new_page: label('boolean', 'Print on New Page'), groupby: label('char', 'Group By'),
      expression_ids: label('one2many', 'Expressions', {
        relation: 'account.report.expression',
        openRelated: true,
        fields: {
          label: label('char', 'Label'),
          engine: label('selection', 'Computation Engine', { options: REPORT_ENGINES.map((value) => [value, value]) }),
          formula: label('text', 'Formula'),
          subformula: label('char', 'Subformula'),
          date_scope: label('selection', 'Date Scope', { options: REPORT_DATE_SCOPES.map((value) => [value, value]) }),
        },
        compute: (line, db) => related('account.report.expression', 'report_line_id', line.id, db),
      }),
    },
    defaults: () => ({ sequence: 10, hierarchy_level: 0, foldable: false, hide_if_zero: false, print_on_new_page: false }),
    guard: lineGuard,
    finalizeWrite: (db, values, before) => {
      if (!before) return values;
      const report = (db.records['account.report'] ?? []).find((item) => item.id === before.report_id);
      return before.inline_code || !before.code || !report?.line_ids?.some((line) => line.code === before.code) ? values : { ...values, inline_code: before.code };
    },
    onWrite: (db, after, before) => {
      if (!before.code || !after.code || before.code === after.code) return db;
      const lineIds = new Set((db.records['account.report.line'] ?? []).filter((line) => line.report_id === after.report_id).map((line) => line.id));
      return { ...db, records: { ...db.records, 'account.report.expression': (db.records['account.report.expression'] ?? []).map((expr) => lineIds.has(expr.report_line_id) && expr.engine === 'aggregation' ? { ...expr, formula: String(expr.formula).replace(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g, (match, code, label) => code === before.code ? `${after.code}.${label}` : match) } : expr) } };
    },
    list: ['name', 'code', 'report_id', 'sequence'],
    form: { title: 'name', groups: [['report_id', 'parent_id', 'sequence'], ['code', 'hierarchy_level', 'groupby'], ['foldable', 'hide_if_zero', 'print_on_new_page']], tabs: [{ label: 'Expressions', fields: ['expression_ids'] }, { label: 'Child Lines', fields: ['children_ids'] }] },
  },
  'account.report.expression': {
    label: 'Accounting Report Expressions',
    fields: {
      report_line_id: label('many2one', 'Report Line', { relation: 'account.report.line', required: true }),
      label: label('char', 'Label', { required: true }),
      engine: label('selection', 'Computation Engine', { required: true, options: REPORT_ENGINES.map((value) => [value, value]) }),
      formula: label('text', 'Formula', { required: true }), subformula: label('char', 'Subformula'),
      date_scope: label('selection', 'Date Scope', { required: true, options: REPORT_DATE_SCOPES.map((value) => [value, value]) }),
      carryover_target: label('char', 'Carry Over To'), green_on_positive: label('boolean', 'Is Growth Good when Positive'),
      blank_if_zero: label('boolean', 'Blank if Zero'), figure_type: label('selection', 'Figure Type', { options: [['monetary', 'Monetary'], ['percentage', 'Percentage'], ['integer', 'Integer'], ['float', 'Float'], ['string', 'String']] }),
    },
    defaults: () => ({ date_scope: 'strict_range', green_on_positive: true, blank_if_zero: false }),
    guard: expressionGuard,
    list: ['label', 'report_line_id', 'engine', 'formula'],
    form: { title: 'label', groups: [['report_line_id', 'label', 'engine'], ['formula', 'subformula', 'date_scope'], ['figure_type', 'green_on_positive', 'blank_if_zero', 'carryover_target']] },
  },
  'account.report.column': {
    label: 'Accounting Report Columns',
    fields: {
      report_id: label('many2one', 'Report', { relation: 'account.report', required: true }),
      sequence: label('integer', 'Sequence'),
      name: label('char', 'Name', { required: true }),
      expression_label: label('char', 'Expression Label', { required: true }),
      sortable: label('boolean', 'Sortable'),
      figure_type: label('selection', 'Figure Type', { required: true, options: FIGURE_TYPE_OPTIONS }),
      blank_if_zero: label('boolean', 'Blank if Zero'),
    },
    defaults: () => ({ sequence: 10, sortable: false, figure_type: 'monetary', blank_if_zero: false }),
    createDefaults: (db, vals) => ({
      company_id: (db?.records?.['account.report'] ?? []).find((item) => item.id === vals?.report_id)?.company_id ?? vals?.company_id ?? 1,
    }),
    guard: columnGuard,
    sort: (a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0) || (a.id ?? 0) - (b.id ?? 0),
    list: ['sequence', 'name', 'expression_label', 'report_id', 'figure_type', 'sortable', 'blank_if_zero'],
    form: { title: 'name', groups: [['report_id', 'sequence'], ['name', 'expression_label'], ['figure_type', 'sortable', 'blank_if_zero']] },
  },
};
