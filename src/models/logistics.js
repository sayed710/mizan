// Delivery methods, lots & serial numbers, phone calls, IoT devices.
import { create, getActiveCompany, getPropertyCompany, read, search, write } from '../orm.js';
import { amounts, commercialPartnerId, companyRoundingMethod, today } from './common.js';
import { documentCurrency, round, roundCurrency } from '../money.js';
import { rateAt, toCompany } from './currency.js';
import { isSectionOrNote, productTax } from './taxes.js';
import { lineToStockQty } from './uom.js';
import { effectivePickingType } from './stock-location.js';
import { lotAvgCost, lotTotalValue, notLotValuated } from './lot-valuation.js';
import { peekSequence, productLotSequence } from './lot-sequence.js';

let lotReceiptDate = null;
/** Run `fn` with `date` as the receipt date used when creating new lots for expiring products. */
export function withLotReceiptDate(date, fn) {
  const prev = lotReceiptDate;
  lotReceiptDate = date || null;
  try { return fn(); } finally { lotReceiptDate = prev; }
}
/** Receipt date currently active during transfer validation, or null outside it. */
export const getLotReceiptDate = () => lotReceiptDate;


/** Total weight (kg) of an order's goods, each line counted in its product's unit (Odoo _get_estimated_weight). */
export const orderWeight = (db, lines = []) => round(lines.reduce((sum, line) => {
  const product = read(db, 'product', line.product_id);
  if (!product || line.is_delivery || isSectionOrNote(line) || ['service', 'combo'].includes(product.type) || !(Number(line.qty) > 0)) return sum;
  return sum + lineToStockQty(db, line, product, { round: false }) * (Number(product.weight) || 0);
}, 0));

const shippingService = (db) => search(db, 'product', { includeArchived: true }).find((p) => p.default_code === 'SHIP');

/** The carrier's own delivery product; a carrier without one uses the service with reference SHIP. */
export const deliveryProduct = (db, carrier) => (carrier?.product_id ? read(db, 'product', carrier.product_id) : shippingService(db));

/** Whether a sale line is shipping: marked, or unmarked on the SHIP service (older and website orders). */
const shippingLineTest = (db) => {
  const ship = shippingService(db);
  return (line) => Boolean(line.is_delivery) || Boolean(ship && line.product_id === ship.id);
};

/**
 * Whether the order reaches the carrier's free-delivery amount: its tax-included total without shipping lines, in
 * company currency. Odoo 20 does not offer it on rule-based methods.
 */
export function freeDelivery(db, carrier, order) {
  if (carrier.delivery_type === 'rules' || !(carrier.free_over > 0)) return false;
  const isShipping = shippingLineTest(db);
  const { total } = amounts((order.order_line ?? []).filter((l) => !isShipping(l)), documentCurrency(db, order), { roundingMethod: companyRoundingMethod(db, order.company_id) });
  return toCompany(db, order.currency_id, total, order.date_order || today(), order.company_id) >= carrier.free_over;
}

/** A carrier's company-currency price in the order's currency. */
const inOrderCurrency = (db, order, price) => (order.currency_id
  ? roundCurrency(price * rateAt(db, order.currency_id, order.date_order || today(), order.company_id), documentCurrency(db, order))
  : price);

/**
 * Shipping price for an order with a carrier: fixed price (free from `free_over`), or the first weight rule that fits.
 * API carriers are priced by the server.
 */
export function shippingPrice(db, carrier, order) {
  if (freeDelivery(db, carrier, order)) return 0;
  if (carrier.delivery_type === 'fixed') return inOrderCurrency(db, order, Number(carrier.fixed_price) || 0);
  if (carrier.delivery_type === 'rules') {
    const w = orderWeight(db, order.order_line);
    const rule = [...(carrier.rules ?? [])].sort((a, b) => a.max_weight - b.max_weight).find((r) => w <= r.max_weight);
    if (!rule) throw new Error(`No ${carrier.name} rule covers ${w} kg`);
    return inOrderCurrency(db, order, Number(rule.price) || 0);
  }
  throw new Error('This carrier is priced through its API (server integration)');
}

/**
 * A contact's default delivery method in a company. Odoo declares it company_dependent, so each company keeps its own:
 * one `delivery_carrier_lines` row per company (a row without a company is company 1's).
 */
const partnerCarrierId = (partner, companyId) => (partner?.delivery_carrier_lines ?? []).find((l) => (l.company_id ?? 1) === companyId)?.carrier_id ?? null;
const propertyCompany = (db) => getPropertyCompany() ?? db?.settings?.current_company_id ?? 1;

/** A write of the per-company field becomes a change of the current company's row; the field itself is never stored. */
function storePartnerCarrier(db, vals, before) {
  if (!vals || !('property_delivery_carrier_id' in vals)) return vals;
  const { property_delivery_carrier_id: carrierId, ...rest } = vals;
  const companyId = propertyCompany(db);
  const others = (rest.delivery_carrier_lines ?? before?.delivery_carrier_lines ?? []).filter((l) => (l.company_id ?? 1) !== companyId);
  return { ...rest, delivery_carrier_lines: carrierId ? [...others, { company_id: companyId, carrier_id: carrierId }] : others };
}

/** The order's delivery method, else the default of its delivery address or of that contact's company. */
export function orderCarrier(db, order) {
  if (order.carrier_id) return read(db, 'delivery.carrier', order.carrier_id) ?? null;
  const partnerId = order.partner_shipping_id ?? order.partner_id;
  for (const id of [partnerId, commercialPartnerId(db, partnerId)]) {
    const carrier = read(db, 'delivery.carrier', partnerCarrierId(read(db, 'res.partner', id), order.company_id ?? 1));
    if (carrier && (!carrier.company_id || carrier.company_id === (order.company_id ?? 1))) return carrier;
  }
  return null;
}

/**
 * Add the carrier's shipping line to a quotation, in place of the one it has (Odoo set_delivery_line: an invoiced
 * shipping line stays, and an order with only invoiced ones is refused). The line takes the delivery product's taxes
 * through the order's fiscal position, as the website's does.
 */
export function addShipping(db, order, carrier, price) {
  if (carrier.company_id && carrier.company_id !== (order.company_id ?? 1)) throw new Error('This delivery method belongs to another company');
  const product = deliveryProduct(db, carrier);
  if (!product) throw new Error('Create a service product with reference SHIP for shipping lines');
  const isShipping = shippingLineTest(db);
  const lines = order.order_line ?? [];
  const current = lines.filter(isShipping);
  if (current.length && current.every((l) => Number(l.qty_invoiced) > 0)) throw new Error('You cannot update the shipping cost: the shipping line is already invoiced');
  const tax = productTax(db, product, 'sale', order.fiscal_position_id, order.company_id) ?? { tax: 0 };
  const line = { product_id: product.id, qty: 1, price_unit: round(price), discount: 0, ...tax, is_delivery: true };
  return write(db, 'sale.order', order.id, { carrier_id: carrier.id, order_line: [...lines.filter((l) => !isShipping(l) || Number(l.qty_invoiced) > 0), line] });
}

/** The shipping-line marker and the contact's delivery method, on models other modules define. */
export function declareDeliveryFields(models) {
  const extend = (name, fields, form = models[name].form) => { models[name] = { ...models[name], fields: { ...models[name].fields, ...fields }, form }; };
  // Invoice lines copy their order line, so they declare the marker too (the server drops undeclared fields).
  for (const [name, key] of [['sale.order', 'order_line'], ['account.move', 'invoice_line_ids']]) {
    const lines = models[name].fields[key];
    extend(name, { [key]: { ...lines, fields: { ...lines.fields, is_delivery: { type: 'boolean', label: 'Is a Delivery', readonly: true, hidden: true } } } });
  }
  const { form, prepareCreate, prepareWrite } = models['res.partner'];
  extend('res.partner', {
    // Shown and edited for the current company, stored in delivery_carrier_lines only (as Supplier Currency is).
    property_delivery_carrier_id: {
      type: 'many2one', relation: 'delivery.carrier', label: 'Delivery Method', help: 'Used in sales orders.', editable: true,
      compute: (r, db) => partnerCarrierId(r, propertyCompany(db)),
      domain: (carrier, partner, db) => !carrier.company_id || carrier.company_id === propertyCompany(db),
    },
    delivery_carrier_lines: {
      type: 'one2many', label: 'Delivery Method', hidden: true,
      // Sync merges edits row by company: users changing different companies' values do not conflict.
      mergeKey: (line) => line?.company_id ?? 1,
      fields: {
        company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
        carrier_id: { type: 'many2one', relation: 'delivery.carrier', label: 'Delivery Method' },
      },
    },
  }, {
    ...form,
    tabs: form.tabs.map((tab) => ({ ...tab, ...(tab.groups ? { groups: tab.groups.map((g) => (g.title === 'Sales' ? { ...g, fields: [...g.fields, 'property_delivery_carrier_id'] } : g)) } : {}) })),
  });
  const storing = (prepare) => (db, vals, before) => {
    const prepared = prepare?.(db, vals, before) ?? { db, vals };
    return { ...prepared, vals: storePartnerCarrier(prepared.db, prepared.vals, before) };
  };
  models['res.partner'] = { ...models['res.partner'], prepareCreate: storing(prepareCreate), prepareWrite: storing(prepareWrite) };
}

/** Check the common requirements for a tracked transfer line. */
export function checkTrackedLine(product, line) {
  if (!product?.tracking || product.tracking === 'none') return;
  if (!line.lot_name) throw new Error(`${product.name} is tracked: enter a lot/serial number`);
  if (product.tracking === 'serial' && Number(line.qty) !== 1) throw new Error(`${product.name}: one line per serial number (quantity 1)`);
}

/**
 * Whether the transfer's operation type lets it create or reuse `lot`. A lot name typed where lots may be created is
 * also accepted when the lot already exists (a second receipt of the same lot), as Odoo takes the existing one.
 */
export function checkLotPermission(db, picking, lot, sign) {
  const type = effectivePickingType(db, picking);
  if (!type) return;
  if (!lot) {
    if (sign >= 0 && !type.use_create_lots) throw new Error('This operation type does not allow creating new lots/serial numbers');
    return;
  }
  const mayCreate = type.use_create_lots && ['incoming', 'dropship'].includes(type.code ?? picking.picking_type);
  if (!type.use_existing_lots && !mayCreate && !picking.return_of) throw new Error('This operation type does not allow using existing lots/serial numbers');
}

/** Whether `partnerId` may be listed as a customer of a lot in `company`: a shared contact or one of that company. */
const lotCustomerFits = (db, partnerId, company) => {
  const partner = read(db, 'res.partner', partnerId);
  return Boolean(partner) && (!partner.company_id || partner.company_id === company);
};

/**
 * Odoo stock.move.line._action_done: a lot leaving on a delivery, or shipped on a dropship, records the partner as a
 * customer. Odoo's transfers only carry partners of their company (check_company), so a contact of another company is
 * never recorded.
 */
export function addLotCustomer(db, lotId, partnerId) {
  const lot = lotId ? read(db, 'stock.lot', lotId) : null;
  if (!lot || !partnerId) return db;
  const partners = lot.partner_ids ?? [];
  if (partners.includes(partnerId) || !lotCustomerFits(db, partnerId, lot.company_id ?? 1)) return db;
  return write(db, 'stock.lot', lot.id, { partner_ids: [...partners, partnerId] });
}

/**
 * Validate lots on a transfer: tracked products need a lot/serial per line; serials are unique units.
 * Incoming creates/raises lots, outgoing lowers them. Returns the new db.
 */
export function applyLots(db, picking, sign) {
  let next = db;
  for (const m of picking.move_ids ?? []) {
    const product = read(next, 'product', m.product_id);
    if (!product || !product.tracking || product.tracking === 'none') continue;
    checkTrackedLine(product, m);
    const company = picking.company_id ?? getActiveCompany() ?? 1;
    const lot = (next.records['stock.lot'] ?? []).find((l) => l.product_id === product.id && l.name === m.lot_name && (l.company_id ?? 1) === company);
    if (!lot) {
      if (sign < 0) throw new Error(`Lot ${m.lot_name} of ${product.name} is not in stock`);
      checkLotPermission(next, picking, null, sign);
      next = create(next, 'stock.lot', { name: m.lot_name, product_id: product.id, company_id: company, qty: Number(m.qty), expiration_date: m.expiration_date || null }).db;
    } else {
      const qty = (Number(lot.qty) || 0) + sign * Number(m.qty);
      // A lot may go negative like its quants (Odoo 20); a serial number holds one unit, so it cannot pass -1.
      if (product.tracking === 'serial' && qty < -1 - 1e-8) throw new Error(`Serial ${m.lot_name} is already out of stock`);
      if (product.tracking === 'serial' && qty > 1) throw new Error(`Serial ${m.lot_name} is already in stock`);
      checkLotPermission(next, picking, lot, sign);
      next = write(next, 'stock.lot', lot.id, { qty });
      if (sign < 0 && picking.picking_type === 'outgoing') next = addLotCustomer(next, lot.id, picking.partner_id);
    }
  }
  return next;
}

// The server sends its integration tokens to these URLs (server/integrations.js), so only administrators may point them.
export const logisticsModels = {
  'marketplace.connector': {
    label: 'Marketplace Connectors',
    fields: {
      name: { type: 'char', label: 'Connector', required: true },
      platform: { type: 'selection', label: 'Platform', options: [['amazon', 'Amazon'], ['noon', 'Noon'], ['shopee', 'Shopee'], ['lazada', 'Lazada'], ['tiktok', 'TikTok Shop'], ['jumia', 'Jumia'], ['custom', 'Custom feed']] },
      feed_url: { type: 'char', label: 'Orders Feed URL (https)' },
      last_sync: { type: 'char', label: 'Last Sync', readonly: true },
      last_count: { type: 'integer', label: 'Orders Imported Last Sync', readonly: true },
    },
    defaults: () => ({ platform: 'amazon' }),
    guard: (db, before, r, ctx) => (ctx?.isAdmin === false && (r.feed_url || '') !== (before?.feed_url || '') ? 'Only administrators can set the orders feed URL' : null),
    kanban: { title: 'name', lines: ['platform', 'last_sync', 'last_count'] },
    list: ['name', 'platform', 'last_sync', 'last_count'],
    form: {
      buttons: [{ label: 'Sync Orders', primary: true, server: '/api/integrations/marketplace-sync', requires: 'marketplace', run: () => { throw new Error('Order sync runs on the Mizan server (npm start)'); } }],
      title: 'name',
      smart: [{ label: 'Orders', model: 'sale.order', field: 'connector_id', target: 'sales/quotations' }],
      groups: [['platform', 'feed_url'], ['last_sync', 'last_count']],
      chatter: true,
    },
  },
  'delivery.carrier': {
    label: 'Delivery Methods',
    fields: {
      name: { type: 'char', label: 'Delivery Method', required: true },
      delivery_type: { type: 'selection', label: 'Provider', options: [['fixed', 'Fixed Price'], ['rules', 'Based on Rules'], ['api', 'Carrier API (DHL, FedEx, Aramex…)']] },
      fixed_price: { type: 'monetary', label: 'Fixed Price' },
      free_over: { type: 'monetary', label: 'Free if order amount is above', hideWhen: (r) => r.delivery_type === 'rules' },
      product_id: { type: 'many2one', relation: 'product', label: 'Delivery Product', domain: (p) => p.type === 'service' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
      carrier_description: { type: 'text', label: 'Description' },
      rules: {
        type: 'one2many',
        label: 'Pricing Rules',
        fields: { max_weight: { type: 'float', label: 'Up to (kg)' }, price: { type: 'monetary', label: 'Price' } },
        newLine: () => ({ max_weight: 10, price: 0 }),
      },
      api_url: { type: 'char', label: 'Rate API URL' },
      tracking_url: { type: 'char', label: 'Tracking URL ({ref})' },
    },
    defaults: () => ({ delivery_type: 'fixed', fixed_price: 0, free_over: 0, rules: [] }),
    guard: (db, before, r, ctx) => (ctx?.isAdmin === false && ((r.api_url || '') !== (before?.api_url || '') || (r.delivery_type === 'api' && before?.delivery_type !== 'api'))
      ? 'Only administrators can set up a carrier API' : null),
    kanban: { title: 'name', lines: ['delivery_type', 'fixed_price'] },
    list: ['name', 'delivery_type', 'fixed_price', 'free_over'],
    form: { title: 'name', groups: [['delivery_type', 'fixed_price', 'free_over'], ['api_url', 'tracking_url'], ['product_id', 'company_id', 'carrier_description']], tabs: [{ label: 'Pricing Rules', fields: ['rules'] }] },
  },

  'stock.lot': {
    label: 'Lots/Serial Numbers',
    fields: {
      name: { type: 'char', label: 'Lot/Serial Number', required: true },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
      qty: { type: 'float', label: 'On Hand', readonly: true },
      cost: { type: 'float', label: 'Cost', hideWhen: notLotValuated },
      avg_cost: { type: 'monetary', label: 'Average Cost', readonly: true, hideWhen: notLotValuated, compute: (r, db) => lotAvgCost(db, r) },
      total_value: { type: 'monetary', label: 'Total Value', readonly: true, hideWhen: notLotValuated, compute: (r, db) => lotTotalValue(db, r) },
      expiration_date: { type: 'date', label: 'Expiration Date' },
      expired: { type: 'boolean', label: 'Expired', compute: (r) => !!r.expiration_date && r.expiration_date < today() },
      // Odoo's ui_domain: contacts shared by every company or of the lot's company.
      partner_ids: { type: 'many2many', relation: 'res.partner', label: 'Customers', help: 'Customers this lot/serial number was delivered to', domain: (p, lot) => !p.company_id || p.company_id === (lot?.company_id ?? 1) },
    },
    defaults: () => ({ qty: 0, cost: 0, partner_ids: [] }),
    createDefaults: (db, vals = {}) => {
      const p = vals.product_id ? read(db, 'product', vals.product_id) : null;
      return p?.lot_valuated ? { cost: Number(p.cost) || 0 } : {};
    },
    // Odoo stock.lot._compute_name: a lot created without a name takes the next number of its product's sequence. A name
    // equal to that number (offered by the form) takes it too, so the sequence never offers it again.
    prepareCreate: (db, vals = {}) => {
      const product = vals?.product_id ? read(db, 'product', vals.product_id) : null;
      const seq = productLotSequence(db, product);
      if (!seq) return null;
      const offered = peekSequence(seq);
      const name = vals.name == null || String(vals.name).trim() === '' ? offered : vals.name;
      if (name !== offered) return null;
      const next = Number(seq.number_next_actual ?? 1) + (Number(seq.number_increment) || 1);
      return { db: write(db, 'ir.sequence', seq.id, { number_next_actual: next }), vals: { ...vals, name } };
    },
    onchange: (r, key, db) => {
      if (key !== 'product_id' || (r.name && String(r.name).trim())) return {};
      const seq = productLotSequence(db, r.product_id ? read(db, 'product', r.product_id) : null);
      return seq ? { name: peekSequence(seq) } : {};
    },
    onWrite: (db, after, before) => {
      // Odoo stock.lot.write: moving a lot to another company drops the customers that belong to a different company.
      if (!before || (before.company_id ?? 1) === (after.company_id ?? 1) || !(after.partner_ids ?? []).length) return db;
      const keep = after.partner_ids.filter((id) => {
        const partner = read(db, 'res.partner', id);
        return !partner?.company_id || partner.company_id === (after.company_id ?? 1);
      });
      return keep.length === after.partner_ids.length ? db : write(db, 'stock.lot', after.id, { partner_ids: keep });
    },
    guard: (db, before, lot) => {
      const company = lot.company_id ?? 1;
      if ((db.records['stock.lot'] ?? []).some((other) => other.id !== lot.id && (other.company_id ?? 1) === company && other.product_id === lot.product_id && other.name === lot.name)) return 'Lot name must be unique for this product and company';
      // A lot goes negative with its quants (Odoo 20 negative stock); a serial number by one unit at most.
      if (!Number.isFinite(Number(lot.qty))) return 'Lot quantity must be a number';
      if (read(db, 'product', lot.product_id)?.tracking === 'serial' && Number(lot.qty) < -1) return 'A serial number cannot be short by more than one unit';
      const kept = new Set(before?.partner_ids ?? []);
      if ((lot.partner_ids ?? []).some((id) => !kept.has(id) && !lotCustomerFits(db, id, company))) return 'Customers of a lot must be shared contacts or contacts of its company';
      if (lot.cost != null && (!Number.isFinite(Number(lot.cost)) || Number(lot.cost) < 0)) return 'Cost must be a nonnegative number';
      if (read(db, 'product', lot.product_id)?.tracking === 'serial' && Number(lot.qty) > 1) return 'A serial number cannot have more than one unit';
      if (before && ['name', 'product_id', 'company_id'].some((key) => (before[key] ?? null) !== (lot[key] ?? null)) && (db.records['stock.quant'] ?? []).some((q) => q.lot_id === lot.id)) return 'A lot in stock cannot change its identity';
      return null;
    },
    filters: [[{ id: 'in_stock', label: 'In Stock', fn: (r) => r.qty > 0 }, { id: 'expired', label: 'Expired', fn: (r) => r.expiration_date && r.expiration_date < today() }]],
    groupBys: ['product_id', 'expiration_date'],
    kanban: { title: 'name', lines: ['product_id', 'qty', 'expiration_date'] },
    list: ['name', 'product_id', 'qty', 'expiration_date', 'expired'],
    listDecoration: (r) => (r.expiration_date && r.expiration_date < today() ? 'danger' : null),
    views: ['list', 'kanban'],
    form: { title: 'name', groups: [['product_id', 'qty'], ['expiration_date', 'expired']], chatter: true },
  },

  'phone.call': {
    label: 'Calls',
    fields: {
      name: { type: 'char', label: 'Subject', required: true },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Contact' },
      phone: { type: 'char', label: 'Phone Number' },
      direction: { type: 'selection', label: 'Direction', options: [['out', 'Outgoing'], ['in', 'Incoming'], ['missed', 'Missed']] },
      date: { type: 'date', label: 'Date' },
      duration: { type: 'float', label: 'Duration (min)' },
      notes: { type: 'text', label: 'Notes' },
    },
    defaults: () => ({ direction: 'out', date: today(), duration: 0 }),
    onchange: (r, key, db) => (key === 'partner_id' && r.partner_id ? { phone: read(db, 'res.partner', r.partner_id)?.phone ?? '' } : {}),
    groupBys: ['direction', 'partner_id', 'date'],
    kanban: { groupBy: 'direction', title: 'name', lines: ['partner_id', 'phone', 'date'] },
    list: ['date', 'direction', 'partner_id', 'phone', 'name', 'duration'],
    views: ['list', 'kanban', 'calendar'],
    calendar: { date: 'date' },
    form: {
      buttons: [{ label: 'Call', primary: true, when: (r) => r.phone, run: (db, r) => { window.location.href = `tel:${String(r.phone).replace(/[^\d+]/g, '')}`; return { db }; } }],
      title: 'name',
      groups: [['partner_id', 'phone', 'direction'], ['date', 'duration']],
      tabs: [{ label: 'Notes', fields: ['notes'] }],
      chatter: true,
    },
  },

  'iot.device': {
    label: 'IoT Devices',
    fields: {
      name: { type: 'char', label: 'Device Name', required: true },
      device_type: { type: 'selection', label: 'Type', options: [['scale', 'Scale'], ['sensor', 'Sensor'], ['printer', 'Printer'], ['scanner', 'Scanner'], ['meter', 'Meter']] },
      location: { type: 'char', label: 'Location' },
      token_hash: { type: 'char', label: 'Token (hash)', readonly: true },
      last_value: { type: 'float', label: 'Last Value', readonly: true },
      unit: { type: 'char', label: 'Unit' },
      last_seen: { type: 'char', label: 'Last Seen', readonly: true },
    },
    defaults: () => ({ device_type: 'sensor' }),
    kanban: { title: 'name', lines: ['device_type', 'last_value', 'last_seen'] },
    list: ['name', 'device_type', 'location', 'last_value', 'unit', 'last_seen'],
    form: {
      buttons: [{ label: 'Generate Token', server: '/api/iot/token', requires: 'server', run: (db) => ({ db }) }],
      title: 'name',
      groups: [['device_type', 'location', 'unit'], ['last_value', 'last_seen', 'token_hash']],
      chatter: true,
    },
  },
};
