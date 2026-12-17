// Landed costs: allocate additional costs across validated receipts and post valuation/accounting entries.
import { getActiveCompany, read, write } from '../orm.js';
import { LANDED_SPLIT_METHODS, today } from './common.js';
import { accountInCompany } from './account-company.js';
import { resolveStockAccount } from './stock-accounts.js';
import { productProperty } from './productconfig-helpers.js';
import { allocateCents, round } from '../money.js';
import {
  applyTargetGroup,
  buildValuationAdjustmentLines,
  resolveBillLineSource,
  resolveTargets,
  selectedPickingIds,
  splitWeights,
  validateAdjustmentLines,
} from './landed-cost-compute.js';

const stableValue = (value) => JSON.stringify(value ?? null, (key, item) => (item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
  : item));

const PROTECTED_FIELDS = [
  'name', 'state', 'company_id', 'picking_id', 'picking_ids', 'bill_id',
  'date', 'journal_id', 'cost_lines', 'valuation_adjustment_lines', 'amount_total', 'account_move_ids',
];

function nextLandedCostName(db, companyId, date) {
  const cid = companyId ?? 1;
  const year = (date || today()).slice(0, 4);
  const prefix = `LC/${year}/`;
  const used = (db.records['stock.landed.cost'] ?? [])
    .filter((r) => (r.company_id ?? 1) === cid && r.name?.startsWith(prefix))
    .map((r) => {
      const tail = r.name.slice(prefix.length);
      return /^\d+$/.test(tail) ? Number(tail) : NaN;
    })
    .filter(Number.isSafeInteger);
  const mark = db.numbering?.['stock.landed.cost']?.[`${cid}:${prefix}`] ?? 0;
  const seqNum = Math.max(0, mark, ...used) + 1;
  return `${prefix}${String(seqNum).padStart(4, '0')}`;
}

function transferProductIds(db, rec) {
  const ids = new Set();
  for (const pickingId of selectedPickingIds(rec)) {
    const picking = read(db, 'stock.picking', pickingId);
    for (const move of picking?.move_ids ?? []) {
      const p = read(db, 'product', move.product_id);
      if (p?.type === 'goods') ids.add(p.id);
    }
  }
  return ids;
}

function costProductExpenseAccount(db, product, companyId) {
  const propId = productProperty(db, product, 'property_account_expense_id', companyId);
  const propAcc = propId ? read(db, 'account.account', propId) : null;
  if (propAcc && propAcc.active !== false && accountInCompany(propAcc, companyId)) return propAcc.id;
  return resolveStockAccount(db, product, 'cogs', companyId).account ?? null;
}

function onchangeCostLine(line, key, db, record) {
  if (key !== 'product_id' || !line.product_id) return line;
  const product = read(db, 'product', line.product_id);
  if (!product) return line;
  const companyId = record?.company_id ?? 1;
  const allowed = transferProductIds(db, record);
  const applyOn = allowed.size
    ? (product.landed_cost_on_product_ids ?? []).filter((pid) => allowed.has(pid))
    : [...(product.landed_cost_on_product_ids ?? [])];
  return {
    ...line,
    name: product.name || line.name || 'Freight',
    split_method: product.split_method_landed_cost || 'equal',
    amount: Number(product.cost) || 0,
    account_id: costProductExpenseAccount(db, product, companyId),
    apply_on_product_ids: applyOn,
  };
}

function normalizeAdjustmentLines(lines) {
  if (!Array.isArray(lines)) return lines;
  return lines.map((l) => ({
    ...l,
    final_cost: round((Number(l.former_cost) || 0) + (Number(l.additional_landed_cost) || 0)),
  }));
}

function landedCostGuard(db, before, after) {
  if (before?.state === 'done' && after?.state === 'cancel') {
    return 'Validated landed costs cannot be cancelled, but you could create negative landed costs to reverse them';
  }
  if (before?.state === 'done' && PROTECTED_FIELDS.some((key) => stableValue(before[key]) !== stableValue(after[key]))) {
    return 'Posted landed costs cannot be changed';
  }
  if (before?.state === 'cancel' && PROTECTED_FIELDS.some((key) => stableValue(before[key]) !== stableValue(after[key]))) {
    return 'Cancelled landed costs cannot be changed';
  }
  const compId = after.company_id ?? 1;
  if (after.journal_id) {
    const j = read(db, 'account.journal', after.journal_id);
    if (!j || (j.company_id && j.company_id !== compId)) return 'Select a journal belonging to this company';
    if (before?.journal_id !== after.journal_id && (j.type !== 'general' || j.active === false)) return 'Select an active general journal belonging to this company';
  }
  for (const pid of selectedPickingIds(after)) {
    const p = read(db, 'stock.picking', pid);
    if (!p || (p.company_id ?? 1) !== compId) return 'Select transfers belonging to this company';
  }
  if (after.bill_id) {
    const b = read(db, 'account.move', after.bill_id);
    if (!b || (b.company_id ?? 1) !== compId) return 'Select a vendor bill belonging to this company';
  }
  for (const line of after.cost_lines ?? []) {
    if (line.product_id) {
      const prod = read(db, 'product', line.product_id);
      if (!prod || (prod.company_id && prod.company_id !== compId)) return 'Select a product belonging to this company';
    }
    if (line.account_id) {
      const acc = read(db, 'account.account', line.account_id);
      if (!acc || !accountInCompany(acc, compId)) return 'Select an account belonging to this company';
    }
    for (const pid of line.apply_on_product_ids ?? []) {
      const prod = read(db, 'product', pid);
      if (!prod || (prod.company_id && prod.company_id !== compId)) return 'Select a product belonging to this company';
    }
  }
  return null;
}

export function computeLandedCost(db, lc) {
  if (lc.state !== 'draft') throw new Error('Only draft landed costs can be computed');
  return write(db, 'stock.landed.cost', lc.id, buildValuationAdjustmentLines(db, lc));
}

export function cancelLandedCost(db, lc) {
  if (lc.state === 'done') {
    throw new Error('Validated landed costs cannot be cancelled, but you could create negative landed costs to reverse them');
  }
  if (lc.state === 'cancel') return db;
  return write(db, 'stock.landed.cost', lc.id, { state: 'cancel' });
}

/** Allocate each cost line to receipt-specific layers, recognizing the consumed share as expense. */
export function applyLandedCost(db, lc) {
  if (lc.state === 'done') throw new Error('These landed costs are already posted');
  if (lc.state === 'cancel') throw new Error('Cancelled landed costs cannot be validated');
  const targets = resolveTargets(db, lc, { splitLots: true });
  const targetByKey = new Map(targets.map((t) => [t.key, t]));
  let adjLines = lc.valuation_adjustment_lines ?? [];
  if (!adjLines.length) {
    adjLines = buildValuationAdjustmentLines(db, lc).valuation_adjustment_lines;
  } else {
    validateAdjustmentLines(lc, targets);
  }
  let total = 0;
  const bill = lc.bill_id && read(db, 'account.move', lc.bill_id);
  const sources = new Set();
  for (const [costIdx, cost] of (lc.cost_lines ?? []).entries()) {
    const { recognized, recognizedAccount } = resolveBillLineSource(db, lc, cost, bill, sources);
    const amount = Number(cost.amount);
    if (!Number.isFinite(amount)) throw new Error('Enter a valid cost amount');
    total = round(total + amount);
    const applyIds = cost.apply_on_product_ids ?? [];
    const matched = applyIds.length ? targets.filter((t) => applyIds.includes(t.product.id)) : targets;
    if (!matched.length) throw new Error('Nothing to allocate');
    const adjByKey = new Map(adjLines.filter((l) => l.cost_line_index === costIdx)
      .map((l) => [`${l.picking_id}:${l.product_id}:${l.lot_id ?? ''}`, round(Number(l.additional_landed_cost) || 0)]));
    const shares = matched.map((t) => adjByKey.get(t.key) ?? 0);
    const recognizedShares = !recognized ? matched.map(() => 0)
      : round(amount) === round(recognized) ? shares
        : (amount && shares.every((s) => s * amount >= 0) && shares.some((s) => s !== 0))
          ? allocateCents(recognized, shares.map((s) => Math.abs(s)))
          : allocateCents(recognized, splitWeights(matched, cost.split_method || 'quantity'));
    for (const [i, target] of matched.entries()) {
      const share = shares[i];
      const group = targetByKey.get(target.key);
      group.amount = round(group.amount + share);
      group.costs.push({ amount: share, recognized: recognizedShares[i], recognized_account_id: recognizedAccount, account_id: cost.account_id });
    }
  }
  if (!total && !targets.some((g) => g.costs.some((c) => c.amount || c.recognized))) throw new Error('Nothing to allocate');
  let next = db;
  const entryIds = [];
  for (const group of targets) next = applyTargetGroup(next, lc, group, entryIds);
  return write(next, 'stock.landed.cost', lc.id, {
    state: 'done',
    amount_total: total,
    valuation_adjustment_lines: normalizeAdjustmentLines(adjLines),
    account_move_ids: [...new Set(entryIds)],
  });
}

const costLineFields = {
  product_id: {
    type: 'many2one', relation: 'product', label: 'Product',
    domain: (p, r) => Boolean(p.landed_cost_ok) && (!p.company_id || !r?.company_id || p.company_id === r.company_id),
  },
  name: { type: 'char', label: 'Description' },
  account_id: { type: 'many2one', relation: 'account.account', label: 'Account' },
  apply_on_product_ids: {
    type: 'many2many', relation: 'product', label: 'Apply On', widget: 'many2many_tags',
    domain: (p, row, db) => transferProductIds(db, row).has(p.id),
  },
  split_method: { type: 'selection', label: 'Split Method', options: LANDED_SPLIT_METHODS },
  amount: { type: 'monetary', label: 'Cost' },
  source_bill_line: { type: 'integer', label: 'Bill Line Index (starting at 0)' },
  source_bill_amount: { type: 'monetary', label: 'Bill Line Amount', readonly: true, hidden: true },
  source_bill_account_id: { type: 'many2one', relation: 'account.account', label: 'Bill Line Account', readonly: true, hidden: true },
};

export const landedCostModels = {
  'stock.landed.cost': {
    label: 'Landed Costs',
    fields: {
      name: { type: 'char', label: 'Reference', required: true },
      picking_id: { type: 'many2one', relation: 'stock.picking', label: 'Receipt', hideWhen: (r) => !r?.picking_id }, // older records; new ones use Transfers
      picking_ids: {
        type: 'many2many', relation: 'stock.picking', label: 'Transfers', widget: 'many2many_tags',
        domain: (p, r) => p.state === 'done' && p.picking_type === 'incoming' && (p.company_id ?? 1) === (r?.company_id ?? 1),
      },
      bill_id: { type: 'many2one', relation: 'account.move', label: 'Vendor Bill', readonly: true, hideWhen: (r) => !r?.bill_id },
      account_move_ids: { type: 'many2many', relation: 'account.move', label: 'Journal Entries', widget: 'many2many_tags', readonly: true, hideWhen: (r) => !(r?.account_move_ids?.length) },
      source_warning: { type: 'text', label: 'Bill Source Warning', readonly: true, hideWhen: (r) => !r?.source_warning },
      date: { type: 'date', label: 'Date' },
      journal_id: {
        type: 'many2one', relation: 'account.journal', label: 'Journal',
        domain: (j, r) => j.type === 'general' && j.active !== false && (!j.company_id || j.company_id === (r?.company_id ?? 1)),
      },
      cost_lines: {
        type: 'one2many',
        label: 'Additional Costs',
        columnsFor: (record) => Object.entries(costLineFields).filter(([key]) => key !== 'source_bill_line' || record?.bill_id),
        fields: costLineFields,
        newLine: () => ({ product_id: null, name: 'Freight', amount: 0, split_method: 'equal', apply_on_product_ids: [] }),
        onchange: onchangeCostLine,
      },
      amount_total: { type: 'monetary', label: 'Total', readonly: true },
      valuation_adjustment_lines: {
        type: 'one2many',
        label: 'Valuation Adjustments',
        noAdd: true,
        noDelete: true,
        fields: {
          cost_line_index: { type: 'integer', label: 'Cost Line Index', hidden: true },
          cost_line_name: { type: 'char', label: 'Cost Line', readonly: true },
          picking_id: { type: 'many2one', relation: 'stock.picking', label: 'Transfer', readonly: true },
          product_id: { type: 'many2one', relation: 'product', label: 'Product', readonly: true },
          lot_id: {
            type: 'many2one', relation: 'stock.lot', label: 'Lot/Serial Number', readonly: true,
            hideWhen: (l, db) => !l?.lot_id && !(db && l?.product_id && read(db, 'product', l.product_id)?.lot_valuated),
          },
          weight: { type: 'float', label: 'Weight', readonly: true, optional: 'hide' },
          volume: { type: 'float', label: 'Volume', readonly: true, optional: 'hide' },
          quantity: { type: 'float', label: 'Quantity', readonly: true },
          former_cost: { type: 'monetary', label: 'Original Value', readonly: true },
          additional_landed_cost: { type: 'monetary', label: 'Additional Landed Cost' },
          final_cost: { type: 'monetary', label: 'New Value', readonly: true },
        },
        onchange: (line, key) => (key === 'additional_landed_cost'
          ? { ...line, final_cost: round((Number(line.former_cost) || 0) + (Number(line.additional_landed_cost) || 0)) }
          : line),
      },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['done', 'Posted'], ['cancel', 'Cancelled']] },
    },
    defaults: () => ({ date: today(), state: 'draft', cost_lines: [], valuation_adjustment_lines: [], account_move_ids: [] }),
    prepareCreate: (db, vals) => {
      const compId = vals?.company_id ?? getActiveCompany() ?? 1;
      const nextVals = { ...vals };
      if (nextVals.name == null || String(nextVals.name).trim() === '') {
        nextVals.name = nextLandedCostName(db, compId, nextVals.date);
      }
      if (nextVals.journal_id == null) {
        const lcJournal = read(db, 'res.company', compId)?.lc_journal_id;
        if (lcJournal) nextVals.journal_id = lcJournal;
      }
      if (nextVals.valuation_adjustment_lines) {
        nextVals.valuation_adjustment_lines = normalizeAdjustmentLines(nextVals.valuation_adjustment_lines);
      }
      return { db, vals: nextVals };
    },
    prepareWrite: (db, vals) => ({
      db,
      vals: vals?.valuation_adjustment_lines
        ? { ...vals, valuation_adjustment_lines: normalizeAdjustmentLines(vals.valuation_adjustment_lines) }
        : vals,
    }),
    guard: landedCostGuard,
    protectDelete: (db, r) => (r.state === 'done' ? 'Posted landed costs cannot be deleted' : null),
    kanban: { title: 'name', lines: ['picking_ids', 'amount_total'], badge: 'state' },
    list: ['date', 'name', 'picking_ids', 'amount_total', 'state'],
    form: {
      statusbar: 'state',
      lockedWhen: (r) => r.state === 'done' || r.state === 'cancel',
      buttons: [
        { label: 'Validate', primary: true, when: (r) => r.state === 'draft', run: (db, r) => ({ db: applyLandedCost(db, r) }) },
        { label: 'Compute', when: (r) => r.state === 'draft', run: (db, r) => ({ db: computeLandedCost(db, r) }) },
        { label: 'Cancel', when: (r) => r.state === 'draft', run: (db, r) => ({ db: cancelLandedCost(db, r) }) },
      ],
      smart: [
        { label: 'Transfers', model: 'stock.picking', field: 'id', ids: (db, r) => selectedPickingIds(r), target: 'inventory/transfers' },
        {
          label: 'Journal Entries',
          when: (r) => (r.account_move_ids ?? []).length > 0,
          value: (db, r) => (r.account_move_ids ?? []).length,
          target: (r) => {
            const ids = r.account_move_ids ?? [];
            return ids.length === 1 ? `accounting/entries/${ids[0]}` : `accounting/entries?view=list&rel=id:${ids.join(',')}`;
          },
        },
        { label: 'Vendor Bill', when: (r) => Boolean(r.bill_id), value: () => '', target: (r) => `accounting/bills/${r.bill_id}` },
      ],
      title: 'name',
      groups: [['picking_id', 'picking_ids', 'journal_id', 'bill_id', 'account_move_ids'], ['date', 'amount_total'], ['source_warning']],
      tabs: [
        { label: 'Additional Costs', fields: ['cost_lines'] },
        { label: 'Valuation Adjustments', fields: ['valuation_adjustment_lines'] },
      ],
      chatter: true,
    },
  },
};
