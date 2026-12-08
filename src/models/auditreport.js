// Annual Report model and body generation (Odoo parity).
import { read, write } from '../orm.js';
import { today } from './common.js';
import { configurableReport, findStatementReport } from './configurableReports.js';
import { currentCompany, documentCompany } from './company.js';
import { LANGUAGES, lang as currentUiLang, t } from '../i18n.js';
import { companyNegativeFormat, round } from '../money.js';
import { downloadCsv, htmlToText } from '../csv.js';
import { downloadXlsx } from '../xlsx.js';
import { renderTemplate } from './mailing.js';
import { isValidEmailAddress } from './invoiceSend.js';

function formatMoney(n, negativeFormat = 'minus') {
  const num = Number(n || 0);
  const formatted = Math.abs(num).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (num < 0) return negativeFormat === 'parentheses' ? `(${formatted})` : `-${formatted}`;
  return formatted;
}

/** Render HTML tables for Balance Sheet and Profit and Loss scoped to the given period and company. */
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const COLUMN_LABELS = { balance: 'Balance', debit: 'Debit', credit: 'Credit' };

const accountKey = (acc) => acc.account?.id ?? acc.account?.code ?? acc.account?.name;

/** Net coefficient of each line code in an aggregation formula such as `A - B + C`; selectors and earnings have none. */
function formulaTermCoefficients(formula) {
  const coefficients = new Map();
  const text = String(formula ?? '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\s*[+-]\s*[A-Za-z_][A-Za-z0-9_]*)*$/.test(text)) return coefficients;
  for (const term of text.match(/[+-]?\s*[A-Za-z_][A-Za-z0-9_]*/g)) {
    const code = term.replace(/^[+\-\s]+/, '');
    coefficients.set(code, (coefficients.get(code) ?? 0) + (term.trim().startsWith('-') ? -1 : 1));
  }
  return coefficients;
}

/**
 * Per account, the amounts the line's direct child lines already show, as they contribute to this line: the balance
 * column scales by the child's term coefficient and this line's sign, debit/credit columns by the coefficient only.
 */
function childAccountTotals(rows, index, columns) {
  const parent = rows[index];
  const parentDepth = Number(parent?.depth) || 0;
  const coefficients = formulaTermCoefficients(parent?.formula);
  const parentSign = Number(parent?.sign) || 1;
  const totals = new Map();
  for (let j = index + 1; j < rows.length && (Number(rows[j].depth) || 0) > parentDepth; j += 1) {
    if ((Number(rows[j].depth) || 0) !== parentDepth + 1) continue;
    const coefficient = coefficients.get(rows[j].code) ?? 0;
    if (!coefficient) continue;
    for (const acc of rows[j].accountRows ?? []) {
      const key = accountKey(acc);
      if (key == null) continue;
      const sum = totals.get(key) ?? [];
      totals.set(key, (acc.values ?? []).map((v, i) => {
        const factor = columns[i % columns.length] === 'balance' ? coefficient * parentSign : coefficient;
        return (sum[i] ?? 0) + factor * (Number(v) || 0);
      }));
    }
  }
  return totals;
}

/** The part of each account's amount on this line that its child lines do not already show (a direct selector in the parent formula). */
function residualAccountRows(rows, index, columns) {
  const childTotals = childAccountTotals(rows, index, columns);
  return (rows[index].accountRows ?? [])
    .map((acc) => {
      const shown = childTotals.get(accountKey(acc)) ?? [];
      return { ...acc, values: (acc.values ?? []).map((v, i) => round((Number(v) || 0) - (shown[i] ?? 0))) };
    })
    .filter((acc) => acc.values.some((v) => v !== 0));
}

function renderReportTable(title, reportData, tableClass, valueHeader, negativeFormat = 'minus') {
  const columns = reportData.columns?.length ? reportData.columns : ['balance'];
  const headers = columns.map((col) => (columns.length === 1 && col === 'balance' ? valueHeader : COLUMN_LABELS[col] ?? col));
  const colCount = 1 + columns.length;
  const valueCells = (values) => columns
    .map((_, idx) => `<td class="text-right">${formatMoney(values?.[idx] ?? 0, negativeFormat)}</td>`)
    .join('');

  const rows = reportData.rows || [];
  const bodyRows = rows.map((r, index) => {
    const depth = Math.max(0, Number(r.depth) || 0);
    const isLastStrong = Boolean(r.strong && index === rows.length - 1);
    const totalClass = isLastStrong ? 'grand-total-row' : (r.strong ? 'total-row' : '');
    const visibleAccounts = residualAccountRows(rows, index, columns);
    if (visibleAccounts.length > 0) {
      const accRows = visibleAccounts.map((acc) =>
        `      <tr><td class="depth-${depth + 1}">${escapeHtml(acc.account?.code ?? '')} ${escapeHtml(acc.account?.name ?? '')}</td>${valueCells(acc.values)}</tr>`
      ).join('\n');
      const totClass = totalClass || 'total-row';
      return `      <tr class="section-header"><td colspan="${colCount}" class="depth-${depth}"><strong>${escapeHtml(t(r.name ?? ''))}</strong></td></tr>\n${accRows}\n      <tr class="${totClass}"><td class="depth-${depth}">${escapeHtml(t(r.name ?? ''))}</td>${valueCells(r.values)}</tr>`;
    }
    return `      <tr${totalClass ? ` class="${totalClass}"` : ''}><td class="depth-${depth}">${escapeHtml(t(r.name ?? ''))}</td>${valueCells(r.values)}</tr>`;
  }).join('\n');

  const headerCells = headers.map((h) => `<th class="text-right">${escapeHtml(t(h))}</th>`).join('\n        ');

  return `  <h2>${escapeHtml(t(title))}</h2>
  <table class="report-table ${tableClass}">
    <thead>
      <tr>
        <th class="text-left">${escapeHtml(t('Account'))}</th>
        ${headerCells}
      </tr>
    </thead>
    <tbody>
${bodyRows}
    </tbody>
  </table>`;
}

export function annualReportToRows(body) {
  if (typeof document !== 'undefined') {
    const div = document.createElement('div');
    div.innerHTML = body || '';
    for (const br of div.querySelectorAll('br')) {
      if (typeof br.replaceWith === 'function') {
        br.replaceWith('\n');
      } else if (br.parentNode) {
        br.parentNode.replaceChild(document.createTextNode('\n'), br);
      }
    }
    const rows = [];
    for (const tr of div.querySelectorAll('tr')) {
      const cells = Array.from(tr.querySelectorAll('th, td')).map((c) => c.textContent.trim());
      if (cells.length) rows.push(cells);
    }
    if (rows.length) return rows;
  }
  const rows = [];
  const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const cellRegex = /<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
  let trMatch;
  while ((trMatch = trRegex.exec(body || '')) !== null) {
    const cells = [];
    let cellMatch;
    while ((cellMatch = cellRegex.exec(trMatch[1])) !== null) {
      const cellContent = cellMatch[1].replace(/<br\s*\/?>/gi, '\n');
      cells.push(
        htmlToText(cellContent).trim(),
      );
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function annualReportExportData(db, r) {
  const current = read(db, 'audit.report', r.id) ?? r;
  const body = current.body || renderAnnualReportHtml(db, {
    start_date: current.start_date,
    end_date: current.end_date,
    company_id: current.company_id ?? 1,
    section_ids: current.section_ids,
  });
  const rows = annualReportToRows(body);
  const baseName = String(current.title || 'annual_report').toLowerCase().replace(/\s+/g, '_');
  return { rows, baseName };
}

export function exportAnnualReportXlsx(db, r) {
  const current = read(db, 'audit.report', r.id) ?? r;
  const negativeFormat = companyNegativeFormat(db, current?.company_id ?? (db ? currentCompany(db) : 1));
  const { rows, baseName } = annualReportExportData(db, r);
  const maxCols = rows.reduce((m, row) => Math.max(m, row.length), 1);
  const columnTypes = ['text', ...Array(Math.max(0, maxCols - 1)).fill('number')];
  return downloadXlsx(`${baseName}.xlsx`, rows, { sheetName: 'Annual Report', columnTypes, negativeFormat });
}

export function exportAnnualReportCsv(db, r) {
  const { rows, baseName } = annualReportExportData(db, r);
  return downloadCsv(`${baseName}.csv`, rows);
}

function defaultSections(db, company) {
  return ['balance', 'pnl'].map((kind, index) => {
    const report = findStatementReport(db, kind, company);
    if (!report) throw new Error(kind === 'balance' ? 'Configure the Balance Sheet report for this company' : 'Configure the Profit and Loss report for this company');
    return { type: 'report', report_id: report.id, note: '', sequence: (index + 1) * 10 };
  });
}

function sectionError(db, sections, company) {
  if (!Array.isArray(sections)) return 'Invalid report sections';
  for (const section of sections) {
    if (section.type === 'note') continue;
    if (section.type !== 'report') return 'Invalid report section type';
    const report = read(db, 'account.report', section.report_id);
    if (!report || report.active === false || (report.company_id ?? 1) !== company) return 'Select an active report for this company';
  }
  return null;
}

/**
 * The annual report sections in display order, each with the report data the body and the PDF export render.
 * Report sections carry the evaluated `configurableReport` rows; note sections carry their text.
 */
export function annualReportSections(db, { start_date, end_date, company_id, section_ids } = {}) {
  const company = company_id ?? (db ? currentCompany(db) : 1);
  const from = start_date || `${today().slice(0, 4)}-01-01`;
  const to = end_date || `${today().slice(0, 4)}-12-31`;
  const sections = section_ids ?? defaultSections(db, company);
  const error = sectionError(db, sections, company);
  if (error) throw new Error(error);
  return [...sections]
    .sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0))
    .map((section) => {
      if (section.type === 'note') return { type: 'note', note: section.note ?? '', sequence: Number(section.sequence) || 0 };
      const report = read(db, 'account.report', section.report_id);
      const data = configurableReport(db, report, { from, to }, null, { companyId: company });
      return { type: 'report', name: report.name, kind: report.kind, data, sequence: Number(section.sequence) || 0 };
    });
}

export function renderAnnualReportHtml(db, { start_date, end_date, company_id, section_ids }) {
  const negativeFormat = companyNegativeFormat(db, company_id ?? (db ? currentCompany(db) : 1));
  const content = annualReportSections(db, { start_date, end_date, company_id, section_ids }).map((section) => {
    if (section.type === 'note') return `<table class="report-table"><tbody><tr><td>${escapeHtml(section.note ?? '').replace(/\n/g, '<br>')}</td></tr></tbody></table>`;
    const tableClass = section.kind === 'balance' ? 'balance-sheet-table' : section.kind === 'pnl' ? 'pnl-table' : '';
    return renderReportTable(section.name, section.data, tableClass, section.kind === 'balance' ? 'Balance' : 'Total', negativeFormat);
  }).join('\n\n');
  return `<div class="annual-report-body">\n${content}\n</div>`;
}

/** Body regenerated from the report's sections, or null when the sections are invalid (the guard reports that). */
function sectionBody(db, r) {
  if (r.section_ids == null) return null;
  const company_id = r.company_id ?? currentCompany(db);
  if (sectionError(db, r.section_ids, company_id)) return null;
  const year = today().slice(0, 4);
  return { body: renderAnnualReportHtml(db, { start_date: r.start_date || `${year}-01-01`, end_date: r.end_date || `${year}-12-31`, company_id, section_ids: r.section_ids }) };
}

/** The mail templates the annual report may use: those of its kind and of its company. */
export function annualReportMailTemplates(db, record = null) {
  const company = record?.company_id ?? (record && db ? currentCompany(db) : null);
  return (db?.records?.['mail.template'] ?? []).filter((tpl) => (
    (!tpl.model || tpl.model === 'audit.report')
    && (!company || !tpl.company_id || Number(tpl.company_id) === Number(company))
  ));
}

/** The default email template for the annual report: one that applies to it, or the first usable one. */
export function defaultAnnualReportMailTemplate(db, record = null) {
  const templates = annualReportMailTemplates(db, record);
  if (!templates.length) return null;
  return templates.find((tpl) => tpl.code === 'annual_report_sending')
    ?? templates.find((tpl) => tpl.model === 'audit.report')
    ?? templates[0];
}

/** The placeholder context of an annual report for the mail template rendering. */
export function annualReportTemplateContext(db, record) {
  const company = documentCompany(db, record);
  return {
    ...record,
    company_id: company ?? {},
    start_date: record?.start_date ?? '',
    end_date: record?.end_date ?? '',
  };
}

/** The subject and body the annual report email carries without a template of its own. */
export function annualReportMailDefaults(db, record, langCode = 'en') {
  const company = documentCompany(db, record);
  const name = company?.name ?? '';
  const title = record?.title ?? (langCode === 'ar' ? 'التقرير السنوي' : 'Annual Report');
  const period = `${record?.start_date ?? ''} - ${record?.end_date ?? ''}`;
  if (langCode === 'ar') {
    return {
      subject: `${name} - ${title}`,
      body: [
        'تحية طيبة وبعد،',
        '',
        `يرجى الإطلاع على التقرير السنوي المرفق «${title}» للفترة من ${record?.start_date ?? ''} إلى ${record?.end_date ?? ''}.`,
        '',
        'مع أطيب التحيات،',
        name,
      ].join('\n'),
    };
  }
  return {
    subject: `${name} - ${title}`,
    body: [
      'Dear colleague,',
      '',
      `Please find attached the annual report ${title} for the period ${period}.`,
      '',
      'Best regards,',
      name,
    ].join('\n'),
  };
}

/** Render the annual report email from a mail template, in the requested language. */
export function renderAnnualReportMailTemplate(db, template, record, langCode = 'en') {
  if (!template) return { subject: '', body: '' };
  const rawSubject = langCode === 'ar' ? (template.subject_ar || template.subject || '') : (template.subject || '');
  const rawBody = langCode === 'ar' ? (template.body_ar || template.body || '') : (template.body || '');
  const ctx = annualReportTemplateContext(db, record);
  return { subject: renderTemplate(rawSubject, ctx).trim(), body: renderTemplate(rawBody, ctx).trim() };
}

/** The generated PDF of the annual report, as the attachment descriptor of the Send wizard. */
export function annualReportPdfAttachment(record) {
  const safeName = String(record?.title || 'annual-report').replace(/[^A-Za-z0-9._-]+/g, '_');
  return {
    id: `annual_report_pdf_${record?.id ?? 'doc'}`,
    kind: 'annual_report_pdf',
    name: `${safeName}.pdf`,
    type: 'application/pdf',
  };
}

/** The Send wizard of the annual report: the recipients, the message and the report PDF. */
export function annualReportSendWizard(db, record) {
  const tpl = defaultAnnualReportMailTemplate(db, record);
  const langCode = LANGUAGES.some(([code]) => code === currentUiLang) ? currentUiLang : 'en';
  const defaults = tpl
    ? renderAnnualReportMailTemplate(db, tpl, record, langCode)
    : annualReportMailDefaults(db, record, langCode);
  return {
    title: 'Send',
    confirmLabel: 'Send',
    fields: [
      { name: 'email', type: 'boolean', label: 'Email', default: true },
      {
        name: 'mail_partner_ids',
        type: 'many2many',
        widget: 'many2many_tags',
        relation: 'res.partner',
        label: 'To',
        default: [],
        domain: (p) => p.active !== false,
        invisible: (vals) => !vals?.email,
      },
      {
        name: 'template_id',
        type: 'many2one',
        relation: 'mail.template',
        label: 'Mail Template',
        default: tpl?.id ?? null,
        domain: (template) => (!template?.model || template.model === 'audit.report')
          && (!template?.company_id || Number(template.company_id) === Number(record?.company_id ?? 1)),
        invisible: (vals) => !vals?.email,
      },
      { name: 'lang', type: 'selection', label: 'Language', options: LANGUAGES, default: langCode, invisible: (vals) => !vals?.email },
      { name: 'subject', type: 'char', label: 'Subject', default: defaults.subject, invisible: (vals) => !vals?.email },
      { name: 'body', type: 'text', label: 'Body', default: defaults.body, invisible: (vals) => !vals?.email },
      {
        name: 'attachments',
        type: 'attachments',
        label: 'Attachments',
        default: [annualReportPdfAttachment(record)],
        invisible: (vals) => !vals?.email,
      },
    ],
    onchange: (vals, key, currentDb) => {
      const activeDb = currentDb ?? db;
      if (key === 'template_id' || key === 'lang') {
        const candidate = vals.template_id ? read(activeDb, 'mail.template', vals.template_id) : null;
        // A template of another kind or company is not offered, so the defaults stay in place.
        const template = candidate && annualReportMailTemplates(activeDb, record).some((tpl) => tpl.id === candidate.id)
          ? candidate
          : null;
        const nextLang = vals.lang || langCode;
        const rendered = template
          ? renderAnnualReportMailTemplate(activeDb, template, record, nextLang)
          : annualReportMailDefaults(activeDb, record, nextLang);
        const attachments = Array.isArray(vals.attachments) ? vals.attachments : [];
        return {
          ...rendered,
          attachments: attachments.some((att) => att?.kind === 'annual_report_pdf')
            ? attachments
            : [annualReportPdfAttachment(record)],
        };
      }
      return {};
    },
  };
}

/** Build the email payload of the annual report for the server to send. */
export function runAnnualReportSend(db, record, values = {}) {
  const partnerIds = Array.isArray(values.mail_partner_ids)
    ? values.mail_partner_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    : [];
  if (values.email && !partnerIds.length) throw new Error('Select at least one recipient');
  for (const pid of partnerIds) {
    const partner = read(db, 'res.partner', pid);
    const email = String(partner?.email ?? '').trim();
    if (!partner || !email) throw new Error('The customer has no email address');
    if (!isValidEmailAddress(email)) throw new Error('Enter a valid email address');
  }
  const tplId = 'template_id' in values ? values.template_id : (defaultAnnualReportMailTemplate(db, record)?.id ?? null);
  const candidate = tplId ? read(db, 'mail.template', tplId) : null;
  const template = candidate && annualReportMailTemplates(db, record).some((tpl) => tpl.id === candidate.id) ? candidate : null;
  const langCode = values.lang || (LANGUAGES.some(([code]) => code === currentUiLang) ? currentUiLang : 'en');
  const rendered = template
    ? renderAnnualReportMailTemplate(db, template, record, langCode)
    : annualReportMailDefaults(db, record, langCode);
  const subject = values.subject !== undefined ? String(values.subject ?? '') : rendered.subject;
  const body = values.body !== undefined ? String(values.body ?? '') : rendered.body;
  const attachments = Array.isArray(values.attachments) && values.attachments.length
    ? values.attachments
    : [annualReportPdfAttachment(record)];
  return {
    db,
    emailPayloads: {
      [record.id]: {
        mail_partner_ids: partnerIds,
        template_id: template?.id ?? null,
        lang: langCode,
        subject,
        body,
        attachments,
      },
    },
  };
}

export const auditReportModels = {
  'audit.report': {
    label: 'Annual Report',
    fields: {
      title: { type: 'char', label: 'Title', required: true },
      start_date: { type: 'date', label: 'Start Date', required: true },
      end_date: { type: 'date', label: 'End Date', required: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      responsible_user_ids: { type: 'many2many', relation: 'hr.employee', label: 'Responsible Users' },
      status: {
        type: 'selection',
        label: 'Status',
        tracking: true,
        options: [
          ['draft', 'Draft'],
          ['done', 'Done'],
        ],
      },
      body: { type: 'html', label: 'Body' },
      section_ids: { type: 'one2many', label: 'Report Sections', fields: {
        sequence: { type: 'integer', label: 'Sequence' },
        type: { type: 'selection', label: 'Section Type', options: [['report', 'Financial Report'], ['note', 'Note']] },
        report_id: { type: 'many2one', relation: 'account.report', label: 'Financial Report', domain: (report, line) => report.active !== false && (report.company_id ?? 1) === (line.company_id ?? 1) },
        note: { type: 'text', label: 'Note' },
      }, newLine: () => ({ type: 'note', report_id: null, note: '', sequence: 10 }) },
    },
    defaults: (id, db) => ({
      title: `${t('Annual Report')} ${today().slice(0, 4)}`,
      start_date: `${today().slice(0, 4)}-01-01`,
      end_date: `${today().slice(0, 4)}-12-31`,
      status: 'draft',
      responsible_user_ids: [],
      company_id: db ? currentCompany(db) : 1,
    }),
    createDefaults: (db, vals) => {
      const companyId = vals?.company_id ?? (db ? currentCompany(db) : 1);
      const startDate = vals?.start_date || `${today().slice(0, 4)}-01-01`;
      const endDate = vals?.end_date || `${today().slice(0, 4)}-12-31`;
      const sections = vals?.section_ids ?? defaultSections(db, companyId);
      const body = vals?.body ?? renderAnnualReportHtml(db, { start_date: startDate, end_date: endDate, company_id: companyId, section_ids: sections });
      return {
        start_date: startDate,
        end_date: endDate,
        company_id: companyId,
        status: vals?.status ?? 'draft',
        body,
        section_ids: sections,
      };
    },
    prepareCreate: (db, vals) => {
      if (vals?.section_ids == null || vals?.body == null) return { db, vals };
      const defaultYear = today().slice(0, 4);
      const defaultStartDate = `${defaultYear}-01-01`;
      const defaultEndDate = `${defaultYear}-12-31`;
      const companyId = vals.company_id ?? (db ? currentCompany(db) : 1);
      const sectionChangeBody = sectionBody(db, {
        start_date: defaultStartDate,
        end_date: defaultEndDate,
        company_id: companyId,
        section_ids: vals.section_ids,
      })?.body;
      if (vals.body === sectionChangeBody) {
        return { db, vals: { ...vals, ...sectionBody(db, { ...vals, company_id: companyId }) } };
      }
      return { db, vals };
    },
    // Changing the sections regenerates the body, so the report, print, CSV and XLSX follow the saved sections.
    onchange: (r, key, db) => (key === 'section_ids' ? sectionBody(db, r) ?? {} : {}),
    prepareWrite: (db, vals, before) => {
      if (vals.section_ids == null || JSON.stringify(vals.section_ids) === JSON.stringify(before?.section_ids)) return { db, vals };
      // A body the user edited in the same save wins over the regenerated one.
      const sectionChangeBody = sectionBody(db, { ...before, section_ids: vals.section_ids })?.body;
      if (vals.body != null && vals.body !== before?.body && vals.body !== sectionChangeBody) return { db, vals };
      return { db, vals: { ...vals, ...sectionBody(db, { ...before, ...vals }) } };
    },
    guard: (db, before, after) => {
      if (before?.status === 'done' && after.status === 'done') {
        const LOCKED = ['title', 'start_date', 'end_date', 'company_id', 'responsible_user_ids', 'body', 'section_ids'];
        if (LOCKED.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))) {
          return 'Done reports are read-only';
        }
      }
      if (after.section_ids != null) {
        const error = sectionError(db, after.section_ids, after.company_id);
        if (error) return error;
      }
      if (!['draft', 'done'].includes(after.status)) {
        return 'Invalid status for annual report';
      }
      if (after.start_date && after.end_date && after.start_date > after.end_date) {
        return 'Start date must be before or equal to end date';
      }
      return null;
    },
    list: ['title', 'start_date', 'end_date', 'company_id', 'status'],
    kanban: { title: 'title', lines: ['start_date', 'end_date', 'company_id'], badge: 'status' },
    filters: [
      [
        { id: 'draft', label: 'Draft', fn: (r) => r.status === 'draft' },
        { id: 'done', label: 'Done', fn: (r) => r.status === 'done' },
      ],
    ],
    form: {
      statusbar: 'status',
      statusbarClickable: false,
      lockedWhen: (r) => r.status === 'done',
      title: 'title',
      groups: [
        ['start_date', 'end_date', 'company_id'],
        ['status', 'responsible_user_ids'],
      ],
      tabs: [
        {
          label: 'Report',
          fields: ['section_ids', 'body'],
        },
      ],
      buttons: [
        {
          label: 'Refresh',
          when: (r) => r.status === 'draft',
          run: (db, r) => {
            const currentReport = read(db, 'audit.report', r.id) ?? r;
            const body = renderAnnualReportHtml(db, {
              start_date: currentReport.start_date,
              end_date: currentReport.end_date,
              company_id: currentReport.company_id ?? 1,
              section_ids: currentReport.section_ids,
            });
            return { db: write(db, 'audit.report', r.id, { body }) };
          },
        },
        {
          label: 'Mark as Done',
          primary: true,
          when: (r) => r.status === 'draft',
          run: (db, r) => ({ db: write(db, 'audit.report', r.id, { status: 'done' }) }),
        },
        {
          label: 'Reset to Draft',
          when: (r) => r.status === 'done',
          run: (db, r) => ({ db: write(db, 'audit.report', r.id, { status: 'draft' }) }),
        },
        {
          label: 'Print',
          run: (db, r) => ({ db, go: `#/print/audit.report/${r.id}` }),
        },
        {
          label: 'Send',
          email: 'document',
          wizard: annualReportSendWizard,
          run: runAnnualReportSend,
        },
        {
          label: 'Export CSV',
          run: (db, r) => {
            exportAnnualReportCsv(db, r);
            return { db };
          },
        },
        {
          label: 'Export XLSX',
          run: (db, r) => {
            exportAnnualReportXlsx(db, r);
            return { db };
          },
        },
      ],
      chatter: true,
    },
  },
};
