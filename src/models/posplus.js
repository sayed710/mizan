// Restaurant bills, split tenders and POS loyalty.
import { create, nextSequence, read, search, write } from '../orm.js';
import { amounts, today } from './common.js';
import { moreModels } from './more.js';
import { openSession, payOrder, posOrderTotal, refundOrder, tendersOf, posPaymentMethods, resolvePosConfigAndPreset, orderCompany, resolvePosOrderCheckout } from './pos.js';
import { applicablePrograms, applyCode, rewardState, earnPoints, confirmProgramUsage, giftCardPay } from './loyalty.js';
import { companyCurrencyRecord, findCompanyCurrencyRecord, round, roundCurrency } from '../money.js';
import { companyFilter } from './company.js';
import { cashRoundingApplies, cashRoundingError, configuredAccount } from './configured-account.js';

const baseOrder = moreModels['pos.order'];
const methodOptions = [['cash', 'Cash'], ['bank', 'Bank / Card']];
const discountsOf = (lines) => round(lines.filter((l) => !l.payment_rounding && !l.is_tip).reduce((s, l) => s + (l.price_unit < 0 ? -amounts([l]).total : amounts([{ ...l, discount: 0 }]).total - amounts([l]).total), 0));
const paymentsField = {
  type: 'one2many', label: 'Payments',
  fields: { method: { type: 'selection', label: 'Method', options: methodOptions }, payment_method_id: { type: 'many2one', relation: 'pos.payment.method', label: 'Payment Method' }, amount: { type: 'monetary', label: 'Amount' } },
  newLine: () => ({ method: 'cash', amount: 0 }),
};

function draftOrder(db, id) {
  const order = read(db, 'pos.order', id);
  if (!order || order.state !== 'draft') throw new Error('Select a draft order');
  return order;
}

function tableAt(db, key, configId) {
  const separator = String(key).indexOf(':');
  const floor = read(db, 'restaurant.floor', Number(String(key).slice(0, separator)));
  const table = floor?.table_ids?.find((t) => t.name === String(key).slice(separator + 1));
  if (separator < 0 || !table || floor.config_id !== configId) throw new Error('Select a table in this point of sale');
  return table;
}

/** Open a free table without booking stock or money. */
export function openTableOrder(db, { configId, floorId, tableName, customerCount = 1 }) {
  if (!read(db, 'pos.config', configId)?.module_restaurant) throw new Error('Enable restaurant mode first');
  const key = `${floorId}:${tableName}`;
  tableAt(db, key, configId);
  if (!Number.isInteger(customerCount) || customerCount < 1) throw new Error('Enter a positive whole number of guests');
  if (search(db, 'pos.order').some((o) => o.table_id === key && o.state === 'draft')) throw new Error('This table already has a draft order');
  const cfg = configId ? read(db, 'pos.config', configId) : null;
  return create(db, 'pos.order', { config_id: configId, company_id: cfg?.company_id ?? 1, table_id: key, customer_count: customerCount, state: 'draft' });
}

/** Show tables, aggregating draft split bills and guests. */
export function tableStatus(db, floorId) {
  const floor = read(db, 'restaurant.floor', floorId);
  if (!floor) throw new Error('Floor not found');
  return (floor.table_ids ?? []).map((table) => {
    const orders = search(db, 'pos.order').filter((o) => o.state === 'draft' && o.table_id === `${floorId}:${table.name}`);
    return { table: table.name, seats: table.seats, orderId: orders[0]?.id ?? null, total: round(orders.reduce((s, o) => s + o.amount_total, 0)), guests: orders.reduce((s, o) => s + (o.customer_count || 0), 0) };
  });
}

/** Move a draft bill to a free table in the same configuration. */
export function transferTable(db, orderId, toTableKey) {
  const order = draftOrder(db, orderId);
  tableAt(db, toTableKey, order.config_id);
  if (search(db, 'pos.order').some((o) => o.id !== orderId && o.table_id === toTableKey && o.state === 'draft')) throw new Error('Destination table already has a draft order');
  return write(db, 'pos.order', orderId, { table_id: toTableKey });
}

/** Combine compatible draft bills and cancel the source. */
export function mergeTables(db, fromOrderId, intoOrderId) {
  const from = draftOrder(db, fromOrderId);
  const into = draftOrder(db, intoOrderId);
  if (from.id === into.id || from.config_id !== into.config_id || from.partner_id !== into.partner_id) throw new Error('Select two different orders with the same point of sale and customer');
  if (from.loyalty_applied || into.loyalty_applied) throw new Error('Merge bills before applying loyalty');
  const next = write(db, 'pos.order', into.id, { lines: [...into.lines, ...from.lines], customer_count: into.customer_count + from.customer_count, tip_amount: round(into.tip_amount + from.tip_amount), note: [into.note, from.note].filter(Boolean).join('\n') });
  return write(next, 'pos.order', from.id, { state: 'cancel' });
}

/** Move selected quantities to a separate draft bill at the same table. */
export function splitBill(db, orderId, lineSelections) {
  const order = draftOrder(db, orderId);
  if (order.loyalty_applied) throw new Error('Split bills before applying loyalty');
  const selected = new Map();
  for (const { index, qty } of lineSelections) {
    if (!Number.isInteger(index) || !order.lines[index] || !Number.isFinite(qty) || qty <= 0) throw new Error('Select valid lines and positive quantities');
    selected.set(index, (selected.get(index) ?? 0) + qty);
    if (selected.get(index) > order.lines[index].qty) throw new Error('Selected quantity exceeds the line quantity');
  }
  if (!selected.size) throw new Error('Select at least one line');
  const lines = order.lines.flatMap((l, i) => selected.has(i) ? [{ ...l, qty: selected.get(i) }] : []);
  const remaining = order.lines.map((l, i) => ({ ...l, qty: l.qty - (selected.get(i) ?? 0) })).filter((l) => l.qty > 0);
  const tip = round(amounts(lines.filter((l) => l.is_tip)).total);
  const next = write(db, 'pos.order', orderId, { lines: remaining, tip_amount: round(order.tip_amount - tip) });
  const out = create(next, 'pos.order', {
    config_id: order.config_id,
    company_id: order.company_id ?? 1,
    table_id: order.table_id,
    customer_count: 0,
    partner_id: order.partner_id,
    note: order.note,
    state: 'draft',
    lines,
    tip_amount: tip,
    ...(order.preset_id ? { preset_id: order.preset_id } : {}),
  });
  return { db: out.db, newOrderId: out.id };
}

/** Replace the tip with one untaxed tip line. */
export function addTip(db, orderId, amount) {
  const order = draftOrder(db, orderId);
  const session = openSession(db);
  const resolvedConfigId = order.config_id ?? session?.config_id ?? search(db, 'pos.config')[0]?.id;
  const config = resolvedConfigId ? read(db, 'pos.config', resolvedConfigId) : null;
  if (!Number.isFinite(amount) || amount < 0) throw new Error('Enter a non-negative tip');
  const productId = config?.iface_tipproduct ? config.tip_product_id : null;
  if (productId && !read(db, 'product', productId)) throw new Error('Tip product not found');
  const tip = round(amount);
  return write(db, 'pos.order', orderId, { tip_amount: tip, lines: [...order.lines.filter((l) => !l.is_tip), ...(tip ? [{ product_id: productId ?? null, name: 'Tip', qty: 1, price_unit: tip, tax: 0, discount: 0, is_tip: true }] : [])] });
}

/** Apply automatic POS promotions or one code once per draft bill. */
export function applyLoyaltyToOrder(db, orderId, code) {
  const order = draftOrder(db, orderId);
  const session = openSession(db);
  const resolvedConfigId = order.config_id ?? session?.config_id ?? search(db, 'pos.config')[0]?.id;
  if (!read(db, 'pos.config', resolvedConfigId)?.loyalty_enabled) throw new Error('Enable loyalty for this point of sale');
  if (order.loyalty_applied) throw new Error('Loyalty has already been applied to this bill');
  // Programs and cards are matched to the bill's company, which the bill itself may not store.
  const scoped = { ...order, company_id: orderCompany(db, { ...order, config_id: resolvedConfigId }) };
  let lines;
  let uses;
  if (code) {
    const applied = applyCode(db, scoped, code, { channel: 'pos' });
    lines = applied.lines;
    const program = read(db, 'loyalty.program', applied.programId);
    const gift = program.program_type === 'gift_card';
    const spent = !applied.card ? 0 : gift ? round(amounts(order.lines).total - amounts(lines).total) : applied.pointsSpent;
    uses = [{ programId: program.id, ...(applied.card ? { cardCode: applied.card.code } : {}), gift, spent }];
  } else {
    // Programs are picked and recomputed as of the bill's date.
    const date = order.date_order ?? today();
    const programs = applicablePrograms(db, scoped, { date, channel: 'pos' }).filter((p) => p.trigger !== 'with_code' && ['promotion', 'buy_x_get_y'].includes(p.program_type));
    const state = rewardState(db, { ...scoped, order_line: order.lines }, { uses: [], added: programs.map((p) => ({ programId: p.id, auto: true, marked: true })), date, channel: 'pos' });
    lines = state.lines;
    uses = state.uses.map((use) => ({ programId: use.programId }));
  }
  return write(db, 'pos.order', orderId, { lines, loyalty_applied: true, loyalty_uses: uses });
}

/** Pay using method-specific settlements, returning cash overpayment as change. */
export function payWithMethods(db, orderId, payments) {
  const order = draftOrder(db, orderId);
  const currency = companyCurrencyRecord(db, orderCompany(db, order));
  const roundMoney = (value) => roundCurrency(value, currency);
  const unrounded = amounts(order.lines, currency).total;
  if (!order.lines.length || !Number.isFinite(unrounded) || unrounded < 0) throw new Error('The bill must have a non-negative total and at least one line');
  const session = openSession(db);
  if (!session) throw new Error('Open a session first');
  const orderComp = orderCompany(db, order);
  if ((session.company_id ?? 1) !== orderComp) {
    throw new Error('POS session company does not match the order company');
  }
  if (session.config_id && order.config_id && session.config_id !== order.config_id) {
    throw new Error('POS configuration does not match the session');
  }
  const { config, resolvedConfigId, effectivePresetId } = resolvePosConfigAndPreset(db, {
    session,
    config_id: order.config_id,
    preset_id: order.preset_id,
    lines: order.lines,
    partner_id: order.partner_id,
  });
  const total = posOrderTotal(db, order.lines, { configId: resolvedConfigId, payments }).roundedTotal;
  const byMethod = { cash: 0, bank: 0 };
  const enabledMethods = posPaymentMethods(db, resolvedConfigId);
  const resolved = [];
  for (const payment of payments) {
    const legacyMethod = payment.method === 'card' ? 'bank' : payment.method;
    if (!Number.isFinite(payment.amount) || payment.amount <= 0 || (payment.payment_method_id == null && !['cash', 'bank'].includes(legacyMethod))) throw new Error('Select a valid payment method and positive amount');
    const match = payment.payment_method_id != null
      ? enabledMethods.find((m) => String(m.id) === String(payment.payment_method_id))
      : enabledMethods.find((m) => m.type === legacyMethod || m.name?.toLowerCase() === payment.method?.toLowerCase());
    if (!match || !['cash', 'bank'].includes(match.type)) throw new Error('Payment method is not enabled');
    const method = match.type;
    byMethod[method] = roundMoney(byMethod[method] + payment.amount);
    resolved.push({ payment_method_id: match.id, method, amount: roundMoney(payment.amount) });
  }
  const change = roundMoney(byMethod.cash + byMethod.bank - total);
  if (change < 0) throw new Error('Payments must cover the order total');
  if (change > byMethod.cash) throw new Error('Only cash may exceed the order total');
  byMethod.cash = roundMoney(byMethod.cash - change);

  // One settlement with the whole bill, its money split by method (FLOW-017: quantities are never split).
  let remainingChange = change;
  const tenders = resolved.map((p) => {
    const deduction = p.method === 'cash' ? Math.min(p.amount, remainingChange) : 0;
    remainingChange = roundMoney(remainingChange - deduction);
    return { ...p, amount: roundMoney(p.amount - deduction) };
  }).filter((p) => p.amount > 0);
  const primaryMethodId = resolved[0]?.payment_method_id ?? enabledMethods.find((m) => m.type === 'cash')?.id ?? enabledMethods[0]?.id ?? 'cash';

  // Validate checkout preconditions BEFORE executing any loyalty or gift card writes
  resolvePosOrderCheckout(db, {
    lines: order.lines,
    ...(tenders.length ? { payments: tenders } : { method: primaryMethodId }),
    partner_id: order.partner_id,
    config_id: resolvedConfigId,
    preset_id: effectivePresetId,
  });

  let next = db;
  let points = 0;
  let recorded = [];
  if (config?.loyalty_enabled) {
    const uses = new Map((order.loyalty_uses ?? []).map((u) => [u.programId, u]));
    for (const p of applicablePrograms(next, { ...order, company_id: orderComp }, { channel: 'pos' }).filter((p) => order.partner_id && p.program_type === 'loyalty' && p.trigger !== 'with_code')) uses.set(p.id, uses.get(p.id) ?? { programId: p.id });
    for (const use of uses.values()) {
      const program = read(next, 'loyalty.program', use.programId);
      const earned = order.partner_id ? earnPoints(next, program, order.lines, total) : 0;
      if (use.gift) {
        const paid = giftCardPay(next, use.cardCode, use.spent);
        if (paid.used !== use.spent) throw new Error('Gift card balance has changed; reapply the code');
        next = paid.db;
      }
      next = confirmProgramUsage(next, program.id, { cardCode: use.gift ? undefined : use.cardCode, pointsSpent: use.spent, pointsEarned: earned, partnerId: order.partner_id });
      points += earned;
      // Kept per program: the server counts them only toward that program's cards.
      recorded = [...recorded, { ...use, earned }];
    }
  }

  const paid = payOrder(next, {
    lines: order.lines,
    ...(tenders.length ? { payments: tenders } : { method: primaryMethodId }),
    partner_id: order.partner_id,
    config_id: resolvedConfigId,
    preset_id: effectivePresetId,
  });
  next = write(paid.db, 'pos.order', paid.id, { settlement_of: orderId, tip_amount: order.tip_amount, discount_total: discountsOf(order.lines) });
  next = write(next, 'pos.order', orderId, {
    state: 'paid',
    session_id: null,
    payment_ids: resolved,
    change,
    loyalty_points_earned: round(points),
    ...(recorded.length ? { loyalty_uses: recorded } : {}),
    ...(order.config_id ? {} : { config_id: resolvedConfigId }),
  });
  return { db: next, change, id: paid.id, name: paid.name, total: paid.total };
}

/** Report session settlements and refunds, excluding unbooked drafts. */
export function zReport(db, sessionId) {
  if (!read(db, 'pos.session', sessionId)) throw new Error('Session not found');
  const orders = search(db, 'pos.order').filter((o) => o.session_id === sessionId && ['paid', 'refunded', 'refund'].includes(o.state));
  const report = { orders: orders.length, refunds: 0, byMethod: { cash: 0, bank: 0 }, taxes: 0, tips: 0, discounts: 0, total: 0 };
  for (const order of orders) {
    const sign = order.state === 'refund' ? -1 : 1;
    const totals = amounts(order.lines);
    if (sign < 0) report.refunds++;
    for (const tender of tendersOf(order, db)) report.byMethod[tender.method === 'cash' ? 'cash' : 'bank'] += sign * tender.amount;
    report.taxes += sign * totals.tax;
    const source = order.refund_of ? read(db, 'pos.order', order.refund_of) : order;
    report.tips += sign * (source?.settlement_of ? source.tip_amount : amounts(order.lines.filter((l) => l.is_tip)).total);
    report.discounts += sign * (source?.settlement_of ? source.discount_total : discountsOf(order.lines));
    report.total += sign * totals.total;
  }
  return { ...report, byMethod: { cash: round(report.byMethod.cash), bank: round(report.byMethod.bank) }, taxes: round(report.taxes), tips: round(report.tips), discounts: round(report.discounts), total: round(report.total) };
}

export function refundBill(db, order) {
  if (!order) throw new Error('Order not found');
  const session = openSession(db);
  if (!session) throw new Error('Open a session first');
  if (order.state !== 'paid') throw new Error('Only paid orders can be refunded');
  const orderComp = orderCompany(db, order);
  if ((session.company_id ?? 1) !== orderComp) {
    throw new Error('POS session company does not match the order company');
  }
  if (session.config_id && order.config_id && session.config_id !== order.config_id) {
    throw new Error('POS configuration does not match the session');
  }
  const settlements = search(db, 'pos.order').filter((o) => o.settlement_of === order.id);
  if (!settlements.length) return refundOrder(db, order).db;
  for (const settlement of settlements) {
    if (settlement.state !== 'paid') throw new Error('Only paid orders can be refunded');
    if (search(db, 'pos.order').some((o) => o.refund_of === settlement.id)) throw new Error('This order was already refunded');
    const sComp = orderCompany(db, settlement);
    if ((session.company_id ?? 1) !== sComp) {
      throw new Error('POS session company does not match the order company');
    }
    if (session.config_id && settlement.config_id && session.config_id !== settlement.config_id) {
      throw new Error('POS configuration does not match the session');
    }
  }
  let next = db;
  for (const settlement of settlements) next = refundOrder(next, settlement).db;
  return write(next, 'pos.order', order.id, { state: 'refunded' });
}

const floorOf = (order) => String(order.table_id ?? '').split(':')[0];
/** The draft bill at another table of the same floor, for merging. */
function draftAt(db, order, tableName) {
  const target = search(db, 'pos.order').find((o) => o.id !== order.id && o.state === 'draft' && o.table_id === `${floorOf(order)}:${tableName}`);
  if (!target) throw new Error('No draft bill at that table');
  return target;
}
/** "1x2, 3" -> [{ index: 0, qty: 2 }, { index: 2, qty: 1 }] (line numbers start at 1). */
export const parseSplit = (text) => String(text).split(',').map((part) => part.trim()).filter(Boolean).map((part) => {
  const [line, qty = '1'] = part.split(/x|\*/i).map((n) => n.trim());
  return { index: Number(line) - 1, qty: Number(qty) };
});

export const categoryCompleteName = (db, r) => {
  const names = [];
  const seen = new Set();
  for (let category = r; category && !seen.has(category.id); category = (db?.records['pos.category'] ?? []).find((c) => c.id === category.parent_id)) {
    seen.add(category.id);
    names.unshift(category.name ?? '');
  }
  return names.join(' / ');
};

export { posPaymentMethods } from './pos.js';

export function posCategories(db, configId) {
  return (search(db, 'pos.category') ?? []).filter((c) => c.active !== false && (!c.pos_config_ids?.length || c.pos_config_ids.includes(configId)));
}

export function posCategoryDescendants(categories, categoryId) {
  const ids = new Set([categoryId]);
  const addChildren = (pid) => {
    for (const c of categories) {
      if (c.parent_id === pid && !ids.has(c.id)) {
        ids.add(c.id);
        addChildren(c.id);
      }
    }
  };
  addChildren(categoryId);
  return ids;
}

export function posProducts(db, { configId = null, selectedCatId = null, query = '' } = {}) {
  const config = configId ? read(db, 'pos.config', configId) : null;
  const configCompId = config?.company_id ?? (db?.settings?.current_company_id ?? 1);
  const categories = posCategories(db, configId);
  const activeCatIds = selectedCatId ? posCategoryDescendants(categories, selectedCatId) : null;
  const currentCat = selectedCatId ? read(db, 'pos.category', selectedCatId) : null;
  const baseProducts = companyFilter(db, (db?.records?.product ?? []).filter((p) => p.type !== 'combo' && p.active !== false && p.available_in_pos !== false && p.sale_ok !== false));
  const products = baseProducts.filter((p) => p.company_id == null || p.company_id === configCompId);
  return products.filter((p) => {
    if (query && !p.name?.toLowerCase().includes(query.toLowerCase())) return false;
    if (!selectedCatId) return true;
    return (p.pos_categ_ids ?? []).some((id) => activeCatIds.has(id)) || p.categ === currentCat?.name;
  });
}

export const posPlusModels = {
  'pos.payment.method': {
    label: 'Payment Methods',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      sequence: { type: 'integer', label: 'Sequence' },
      type: { type: 'selection', label: 'Type', required: true, options: [['cash', 'Cash'], ['bank', 'Bank'], ['pay_later', 'Pay Later']] },
      journal_id: { type: 'many2one', relation: 'account.journal', label: 'Journal' },
      receivable_account_id: { type: 'many2one', relation: 'account.account', label: 'Receivable Account' },
      outstanding_account_id: { type: 'many2one', relation: 'account.account', label: 'Outstanding Account' },
      config_ids: { type: 'many2many', relation: 'pos.config', label: 'Points of Sale' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      active: { type: 'boolean', label: 'Active' },
    },
    defaults: () => ({ sequence: 10, type: 'cash', config_ids: [], active: true, company_id: 1 }),
    list: ['name', 'type', 'journal_id', 'company_id', 'active'],
    form: { title: 'name', groups: [['type', 'sequence', 'company_id'], ['journal_id', 'receivable_account_id', 'outstanding_account_id', 'active', 'config_ids']] },
  },
  'pos.category': {
    label: 'PoS Product Categories',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      parent_id: { type: 'many2one', relation: 'pos.category', label: 'Parent Category' },
      complete_name: { type: 'char', label: 'Complete Name', compute: (r, db) => categoryCompleteName(db, r) },
      sequence: { type: 'integer', label: 'Sequence' },
      color: { type: 'integer', label: 'Color' },
      pos_config_ids: { type: 'many2many', relation: 'pos.config', label: 'Points of Sale' },
      active: { type: 'boolean', label: 'Active' },
    },
    defaults: () => ({ sequence: 10, color: 0, pos_config_ids: [], active: true }),
    guard: (db, before, r) => {
      const visited = new Set([r.id]);
      for (let id = r.parent_id; id;) {
        if (visited.has(id)) return 'A category cannot be its own ancestor';
        visited.add(id);
        const parent = (db.records['pos.category'] ?? []).find((c) => c.id === id);
        if (!parent) return 'Select an existing parent category';
        id = parent.parent_id;
      }
      return null;
    },
    list: ['complete_name', 'sequence', 'active'],
    form: { title: 'name', groups: [['parent_id', 'sequence', 'color'], ['pos_config_ids', 'active']] },
  },
  'pos.preset': {
    label: 'Presets',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      pricelist_id: { type: 'many2one', relation: 'product.pricelist', label: 'Pricelist' },
      fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Fiscal Position' },
      identification: { type: 'selection', label: 'Identification', required: true, options: [['none', 'None'], ['address', 'Address'], ['name', 'Name']] },
      service_at: { type: 'selection', label: 'Service at', required: true, options: [['counter', 'Counter'], ['table', 'Table'], ['delivery', 'Delivery']] },
      color: { type: 'integer', label: 'Color' },
      is_return: { type: 'boolean', label: 'Is Return' },
    },
    defaults: () => ({ identification: 'none', service_at: 'counter', is_return: false, color: 0 }),
    list: ['name', 'identification', 'service_at', 'pricelist_id', 'fiscal_position_id', 'is_return'],
    form: { title: 'name', groups: [['identification', 'service_at', 'color'], ['pricelist_id', 'fiscal_position_id', 'is_return']] },
  },
  'account.cash.rounding': {
    label: 'Cash Roundings',
    guard: (db, before, after) => {
      const precision = Number(after.rounding);
      if (!Number.isFinite(precision) || precision <= 0) return 'Precision must be greater than zero';
      const company = after.company_id ?? db.settings?.current_company_id ?? 1;
      const owner = after.name || 'the cash rounding method';
      // Accounts become required when the method is created or its strategy/accounts change, so legacy methods stay archivable.
      const accountsTouched = !before || ['strategy', 'profit_account_id', 'loss_account_id'].some((f) => before[f] !== after[f]);
      for (const field of ['profit_account_id', 'loss_account_id']) {
        if (!after[field] && (after.strategy !== 'add_invoice_line' || !accountsTouched)) continue;
        try {
          configuredAccount(db, after[field], company, field === 'profit_account_id' ? 'profit' : 'loss', owner);
        } catch (error) {
          return error.message;
        }
      }
      return null;
    },
    fields: {
      name: { type: 'char', label: 'Name' },
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      active: { type: 'boolean', label: 'Active' },
      rounding: {
        type: 'float',
        label: 'Precision',
        required: true,
        digits: [2, 6],
        help: 'The smallest value used to round the total amount (e.g., 0.05 or 100).',
      },
      strategy: {
        type: 'selection',
        label: 'Strategy',
        required: true,
        help: 'Specify how the rounding difference is applied: add a rounding line or adjust the highest tax amount.',
        options: [['biggest_tax', 'Modify tax amount'], ['add_invoice_line', 'Add a rounding line']],
      },
      rounding_method: {
        type: 'selection',
        label: 'Method',
        required: true,
        help: 'The computation rule used to round values (e.g., UP, DOWN, or HALF-UP).',
        options: [['UP', 'Up'], ['DOWN', 'Down'], ['HALF-UP', 'Nearest']],
      },
      profit_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Profit Account',
      },
      loss_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Loss Account',
      },
      currency_ids: {
        type: 'many2many',
        relation: 'res.currency',
        label: 'Currency',
        widget: 'many2many_tags',
        optional: 'hide',
      },
      company_id: {
        type: 'many2one',
        relation: 'res.company',
        label: 'Company',
        multiCompanyOnly: true,
        placeholder: 'Visible to all',
      },
    },
    defaults: () => ({ name: 'Rounding', rounding: 0.05, rounding_method: 'HALF-UP', strategy: 'add_invoice_line', active: true, currency_ids: [] }),
    createDefaults: (db) => ({ sequence: nextSequence(db, 'account.cash.rounding') }),
    sort: (a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || (a.id ?? 0) - (b.id ?? 0),
    views: ['list'],
    searchFields: ['name'],
    filters: [[
      { id: 'active', label: 'Active', fn: (r) => r.active !== false },
      { id: 'inactive', label: 'Inactive', includeArchived: true, fn: (r) => r.active === false },
    ]],
    list: ['sequence', 'name', 'rounding', 'strategy', 'rounding_method', 'currency_ids'],
    listDecoration: (r) => (r.active === false ? 'muted' : ''),
    form: {
      title: 'name',
      titleLabel: 'Name',
      groups: (r) => [
        {
          title: 'Rounding',
          fields: [
            'rounding',
            'rounding_method',
            'strategy',
            ...(r?.strategy === 'add_invoice_line' ? ['profit_account_id', 'loss_account_id'] : []),
          ],
        },
        {
          title: 'Conditions',
          fields: ['currency_ids', 'company_id'],
        },
      ],
    },
  },
  'pos.config': {
    label: 'Point of Sale',
    guard: (db, before, after) => {
      const target = (c) => ({
        id: c.rounding_method_id,
        companyId: c.company_id ?? 1,
        currencyId: findCompanyCurrencyRecord(db, c.company_id ?? 1)?.id,
        enabled: Boolean(c.cash_rounding),
      });
      return cashRoundingError(db, target(after), before && target(before), { posOnly: true });
    },
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
      journal_id: { type: 'many2one', relation: 'account.journal', label: 'Journal' },
      module_restaurant: { type: 'boolean', label: 'Restaurant' },
      iface_tipproduct: { type: 'boolean', label: 'Tips' },
      tip_product_id: { type: 'many2one', relation: 'product', label: 'Tip Product' },
      payment_method_ids: { type: 'many2many', relation: 'pos.payment.method', label: 'Payment Methods' },
      loyalty_enabled: { type: 'boolean', label: 'Loyalty' },
      available_preset_ids: { type: 'many2many', relation: 'pos.preset', label: 'Presets' },
      default_preset_id: { type: 'many2one', relation: 'pos.preset', label: 'Default Preset' },
      cash_rounding: { type: 'boolean', label: 'Cash Rounding' },
      rounding_method_id: {
        type: 'many2one', relation: 'account.cash.rounding', label: 'Rounding Method',
        domain: (r, config, db) => r.active !== false && r.strategy === 'add_invoice_line' && cashRoundingApplies(r, config?.company_id ?? 1, findCompanyCurrencyRecord(db, config?.company_id ?? 1)?.id),
      },
      only_round_cash_method: { type: 'boolean', label: 'Only Round Cash' },
    },
    defaults: () => ({ company_id: 1, module_restaurant: false, iface_tipproduct: false, loyalty_enabled: false, available_preset_ids: [], cash_rounding: false, only_round_cash_method: false }),
    list: ['name', 'module_restaurant', 'loyalty_enabled', 'cash_rounding'],
    form: {
      title: 'name',
      groups: [['company_id', 'journal_id', 'module_restaurant', 'cash_rounding', 'rounding_method_id', 'only_round_cash_method']],
      tabs: [
        { label: 'Payments', fields: ['payment_method_ids', 'iface_tipproduct', 'tip_product_id'] },
        { label: 'Order Types', fields: ['available_preset_ids', 'default_preset_id'] },
        { label: 'Loyalty', fields: ['loyalty_enabled'] },
      ],
    },
  },
  'restaurant.floor': {
    label: 'Floors',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      config_id: { type: 'many2one', relation: 'pos.config', label: 'Point of Sale', required: true },
      table_ids: { type: 'one2many', label: 'Tables', fields: { name: { type: 'char', label: 'Table' }, seats: { type: 'integer', label: 'Seats' }, shape: { type: 'selection', label: 'Shape', options: [['square', 'Square'], ['round', 'Round']] } }, newLine: () => ({ name: '', seats: 2, shape: 'square' }) },
    },
    defaults: () => ({ table_ids: [] }),
    guard: (db, before, after) => new Set((after.table_ids ?? []).map((t) => t.name)).size !== (after.table_ids ?? []).length ? 'Table names must be unique within a floor' : null,
    list: ['name', 'config_id'],
    form: {
      title: 'name', groups: [['config_id']], tabs: [{ label: 'Tables', fields: ['table_ids'] }],
      buttons: [{
        label: 'Open Table', primary: true,
        ask: [{ label: 'Table' }, { label: 'Guests', type: 'number', default: () => '1' }],
        run: (db, r, [table, guests]) => { const res = openTableOrder(db, { configId: r.config_id, floorId: r.id, tableName: table, customerCount: guests }); return { db: res.db, go: `#/pos/orders/${res.id}` }; },
      }],
    },
  },
  'pos.order': {
    ...baseOrder,
    fields: {
      ...baseOrder.fields,
      payment_method_id: { type: 'many2one', relation: 'pos.payment.method', label: 'Payment Method' },
      accounting_entries: { type: 'one2many', label: 'Journal Entries', readonly: true, hidden: true, fields: { move_id: { type: 'integer', ref: 'account.move', label: 'Journal Entry' } } },
      preset_id: { type: 'many2one', relation: 'pos.preset', label: 'Preset' },
      preset_snapshot: { type: 'json', label: 'Preset Snapshot', readonly: true, hidden: true },
      receipt_snapshot: { type: 'json', label: 'Receipt Snapshot', readonly: true, hidden: true, copy: false },
      // Journal and accounts each tender (same position in payment_ids) was posted to, so a refund clears exactly those.
      tender_accounts: { type: 'json', label: 'Tender Accounts', readonly: true, hidden: true },
      fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Fiscal Position' },
      rounding_difference: { type: 'monetary', label: 'Rounding Difference', readonly: true, hidden: true },
      rounding_account_id: { type: 'many2one', relation: 'account.account', label: 'Rounding Account', readonly: true, hidden: true },
      return_layers: {
        type: 'one2many', label: 'Return Layers', readonly: true, hidden: true,
        fields: {
          index: { type: 'integer', label: 'Line Index' },
          layer_id: { type: 'many2one', relation: 'stock.valuation.layer', ref: 'stock.valuation.layer', label: 'Valuation Layer' },
        },
        newLine: () => ({ index: 0, layer_id: null }),
      },
      stock_costs: { type: 'json', label: 'Stock Costs', readonly: true, hidden: true },
      request_key: { type: 'char', label: 'Reference', readonly: true, hidden: true },
      request_fingerprint: { type: 'char', label: 'Reference', readonly: true, hidden: true },
      lines: { ...baseOrder.fields.lines, fields: { ...baseOrder.fields.lines.fields, name: { type: 'char', label: 'Description' }, is_tip: { type: 'boolean', label: 'Tip', hidden: true }, payment_rounding: { type: 'boolean', label: 'Payment Rounding', hidden: true } } },
      state: { ...baseOrder.fields.state, options: [['draft', 'Draft'], ...baseOrder.fields.state.options, ['cancel', 'Cancelled']] },
      config_id: { type: 'many2one', relation: 'pos.config', label: 'Point of Sale' },
      table_id: { type: 'char', label: 'Table' },
      customer_count: { type: 'integer', label: 'Guests' },
      note: { type: 'text', label: 'Note' },
      tip_amount: { type: 'monetary', label: 'Tip', readonly: true },
      payment_ids: paymentsField,
      loyalty_points_earned: { type: 'float', label: 'Points Earned', readonly: true },
      change: { type: 'monetary', label: 'Change', readonly: true },
      discount_total: { type: 'monetary', label: 'Settlement Discounts', hidden: true },
      settlement_of: { type: 'many2one', relation: 'pos.order', label: 'Restaurant Bill', hidden: true },
      loyalty_applied: { type: 'boolean', label: 'Loyalty Applied', hidden: true },
      loyalty_uses: {
        type: 'one2many', label: 'Applied Programs', hidden: true,
        fields: { programId: { type: 'many2one', relation: 'loyalty.program', label: 'Program' }, cardCode: { type: 'char', label: 'Code' }, gift: { type: 'boolean', label: 'Gift Card' }, spent: { type: 'float', label: 'Points Spent' } },
        newLine: () => ({ programId: null, cardCode: '', gift: false, spent: 0 }),
      },
    },
    defaults: (id) => ({ ...baseOrder.defaults(id), state: 'draft', partner_id: null, customer_count: 1, tip_amount: 0, payment_ids: [], loyalty_points_earned: 0, return_layers: [] }),
    form: {
      ...baseOrder.form,
      statusbar: 'state', lockedWhen: (r) => r.state !== 'draft',
      groups: [...baseOrder.form.groups, ['config_id', 'table_id', 'customer_count', 'tip_amount', 'loyalty_points_earned']],
      tabs: [...baseOrder.form.tabs, { label: 'Payments', fields: ['payment_ids'] }, { label: 'Notes', fields: ['note'] }],
      buttons: [
        { label: 'Pay', primary: true, server: '/api/op/pos.bill.pay', when: (r) => r.state === 'draft', run: (db, r) => payWithMethods(db, r.id, r.payment_ids) },
        { label: 'Apply Promotions', when: (r) => r.state === 'draft', run: (db, r) => ({ db: applyLoyaltyToOrder(db, r.id) }) },
        { label: 'Refund', server: '/api/op/pos.bill.refund', when: (r) => r.state === 'paid' && !r.settlement_of, run: (db, r) => ({ db: refundBill(db, r) }) },
        { label: 'Add Tip', when: (r) => r.state === 'draft', ask: [{ label: 'Tip amount', type: 'number', default: (r) => String(r.tip_amount ?? 0) }], run: (db, r, [amount]) => ({ db: addTip(db, r.id, amount) }) },
        { label: 'Transfer Table', when: (r) => r.state === 'draft' && r.table_id, ask: [{ label: 'Move to table' }], run: (db, r, [table]) => ({ db: transferTable(db, r.id, `${floorOf(r)}:${table}`) }) },
        {
          label: 'Merge Into Table', when: (r) => r.state === 'draft' && r.table_id, ask: [{ label: 'Merge this bill into the bill at table' }],
          run: (db, r, [table]) => { const into = draftAt(db, r, table); return { db: mergeTables(db, r.id, into.id), go: `#/pos/orders/${into.id}` }; },
        },
        {
          label: 'Split Bill', when: (r) => r.state === 'draft' && r.lines?.length > 1, ask: [{ label: 'Lines to move to a new bill, as line x quantity (for example 1x2, 3)' }],
          run: (db, r, [text]) => { const res = splitBill(db, r.id, parseSplit(text)); return { db: res.db, go: `#/pos/orders/${res.newOrderId}` }; },
        },
      ],
    },
  },
};
