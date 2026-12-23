// Operation types (Odoo stock.picking.type): one per warehouse step (Receipts, Storage, Quality Control, Internal
// Transfers, Pick, Pack, Delivery Orders) plus a company Dropship type. A transfer's operation type sets its
// `picking_type` code, which the rest of Mizan still reads, so transfers stored without an operation type keep working.
// Extends warehouse.js stock.warehouse and stock.picking (which spreads sales.js stock.picking).
import { create, getActiveCompany, nextId, read, write } from '../orm.js';
import { SHIPPING_POLICIES, pad, today } from './common.js';
import { pickingActionModels } from './picking-actions.js';
import { warehouseModels } from './warehouse.js';
import { externalLocationId, nextPickingName, resolvePickingTypeId, showAllocationReport, transferWarehouse, transitEdgeCode, warehouseTypeField } from './stock-location.js';
export { showAllocationReport };
import { transitTransferError } from './resupply.js';
import { autoBatchOrWave } from './wave.js';
import { inventoryFeature } from './inventory-features.js';
import { AUTO_PRINT_DEFAULTS, LOT_LABEL_FORMATS, PACKAGE_LABEL_FORMATS, PRODUCT_LABEL_FORMATS } from './stock-print.js';

const m2o = (relation, label, extra = {}) => ({ type: 'many2one', relation, label, ...extra });
const CODES = [['incoming', 'Receipt'], ['outgoing', 'Delivery'], ['internal', 'Internal Transfer'], ['dropship', 'Dropship']];
const ACTIVE = ['draft', 'waiting', 'ready'];
const OPEN = ['waiting', 'ready'];

/** Warehouse links in Odoo's sequence order: field, name, code, sequence prefix, sequence offset. */
export const WAREHOUSE_TYPES = [
  ['in_type_id', 'Receipts', 'incoming', 'IN', 1, 'In Type'],
  ['qc_type_id', 'Quality Control', 'internal', 'QC', 2, 'Quality Control Type'],
  ['store_type_id', 'Storage', 'internal', 'STOR', 3, 'Storage Type'],
  ['int_type_id', 'Internal Transfers', 'internal', 'INT', 4, 'Internal Type'],
  ['pick_type_id', 'Pick', 'internal', 'PICK', 5, 'Pick Type'],
  ['pack_type_id', 'Pack', 'internal', 'PACK', 6, 'Pack Type'],
  ['out_type_id', 'Delivery Orders', 'outgoing', 'OUT', 7, 'Out Type'],
];

const types = (db) => db.records['stock.picking.type'] ?? [];
/** Odoo shows the Hardware tab for receipts, deliveries and internal transfers only. */
const noHardware = (r) => !['incoming', 'outgoing', 'internal'].includes(r?.code);
const pickings = (db) => db.records['stock.picking'] ?? [];

/**
 * Values Odoo keeps in step with the warehouse (stock.warehouse._get_picking_type_update_values): default locations,
 * which steps are active, and the barcode.
 */
function updateValues(db, wh) {
  const company = wh.company_id ?? 1;
  const input = wh.reception_steps === 'one_step' ? wh.lot_stock_id : wh.wh_input_stock_loc_id;
  const output = wh.delivery_steps === 'ship_only' ? wh.lot_stock_id : wh.wh_output_stock_loc_id;
  const on = wh.active !== false;
  const code = String(wh.code ?? '').replace(/ /g, '').toUpperCase();
  return {
    in_type_id: { active: on, default_location_src_id: externalLocationId(db, 'supplier', company) ?? null, default_location_dest_id: input, barcode: `${code}IN` },
    qc_type_id: { active: wh.reception_steps === 'three_steps' && on, default_location_src_id: wh.wh_input_stock_loc_id, default_location_dest_id: wh.wh_qc_stock_loc_id, barcode: `${code}QC` },
    store_type_id: { active: wh.reception_steps !== 'one_step' && on, default_location_src_id: wh.reception_steps === 'two_steps' ? wh.wh_input_stock_loc_id : wh.wh_qc_stock_loc_id, default_location_dest_id: wh.lot_stock_id, barcode: `${code}STOR` },
    int_type_id: { active: on, default_location_src_id: wh.lot_stock_id, default_location_dest_id: wh.lot_stock_id, barcode: `${code}INT` },
    pick_type_id: { active: wh.delivery_steps !== 'ship_only' && on, default_location_src_id: wh.lot_stock_id, default_location_dest_id: wh.delivery_steps === 'pick_ship' ? output : wh.wh_pack_stock_loc_id, barcode: `${code}PICK` },
    pack_type_id: { active: wh.delivery_steps === 'pick_pack_ship' && on, default_location_src_id: wh.wh_pack_stock_loc_id, default_location_dest_id: output, barcode: `${code}PACK` },
    out_type_id: { active: on, default_location_src_id: output, default_location_dest_id: externalLocationId(db, 'customer', company) ?? null, barcode: `${code}OUT` },
  };
}

const same = (a, b) => (a ?? null) === (b ?? null);

/**
 * Create the warehouse's missing operation types (Odoo _create_or_update_sequences_and_picking_types) and, with
 * `update`, bring the existing ones in step with its steps. Needs the warehouse locations; idempotent.
 */
export function ensureWarehousePickingTypes(db, warehouseId, { update = true } = {}) {
  const wh = read(db, 'stock.warehouse', warehouseId);
  if (!wh?.lot_stock_id) return db;
  const company = wh.company_id ?? 1;
  const values = updateValues(db, wh);
  let next = db;
  const links = {};
  const created = {};
  const top = Math.max(0, ...types(db).map((t) => Number(t.sequence) || 0));
  for (const [field, name, code, prefix, offset] of WAREHOUSE_TYPES) {
    const existing = wh[field] && read(next, 'stock.picking.type', wh[field]);
    if (existing) {
      // Without `update`, only blanks are filled (a partner location created after the type).
      const changes = Object.fromEntries(Object.entries(values[field]).filter(([k, v]) => !same(existing[k], v) && (update || (existing[k] == null && v != null))));
      if (Object.keys(changes).length) next = write(next, 'stock.picking.type', existing.id, changes);
      continue;
    }
    const res = create(next, 'stock.picking.type', {
      name, code, sequence: top + offset, sequence_code: `${wh.code}/${prefix}/`, warehouse_id: wh.id, company_id: company,
      use_create_lots: code === 'incoming', use_existing_lots: code !== 'incoming',
      auto_show_allocation_report: field === 'in_type_id', active: true, ...values[field],
    });
    next = res.db;
    links[field] = res.id;
    created[field] = res.id;
  }
  if (!Object.keys(links).length) return next;
  next = write(next, 'stock.warehouse', wh.id, links);
  // Receipts and deliveries return to each other (Odoo sets return_picking_type_id on the new pair).
  const current = read(next, 'stock.warehouse', wh.id);
  if (created.out_type_id) next = write(next, 'stock.picking.type', created.out_type_id, { return_picking_type_id: current.in_type_id ?? null });
  if (created.in_type_id) next = write(next, 'stock.picking.type', created.in_type_id, { return_picking_type_id: current.out_type_id ?? null });
  return next;
}

/** The company's Dropship operation type, created on first use (stock_dropshipping _create_dropship_picking_type). */
export function ensureDropshipType(db, company) {
  const found = types(db).find((t) => t.code === 'dropship' && !t.warehouse_id && (t.company_id ?? 1) === company);
  if (found) return { db, id: found.id };
  return create(db, 'stock.picking.type', {
    name: 'Dropship', code: 'dropship', sequence_code: 'DS/', company_id: company, warehouse_id: null, use_create_lots: true, use_existing_lots: false,
    default_location_src_id: externalLocationId(db, 'supplier', company) ?? null, default_location_dest_id: externalLocationId(db, 'customer', company) ?? null,
  });
}

/**
 * The operation type for a new transfer's values. With `ensure`, a warehouse or company without operation types yet
 * gets them first (returns the new db). Returns { db, id } with id null when there is no warehouse to take it from.
 */
export function resolvePickingType(db, vals, { ensure = false, activeOnly = false } = {}) {
  const id = resolvePickingTypeId(db, vals, { activeOnly });
  if (id || !ensure) return { db, id };
  const code = vals.picking_type ?? 'outgoing';
  const company = vals.company_id ?? getActiveCompany() ?? 1;
  if (code === 'dropship') {
    const any = types(db).find((t) => t.code === 'dropship' && !t.warehouse_id && (t.company_id ?? 1) === company);
    if (any) return { db, id: !activeOnly || any.active !== false ? any.id : null };
    return ensureDropshipType(db, company);
  }
  const wh = transferWarehouse(db, vals, company, { activeOnly });
  if (!wh?.lot_stock_id) return { db, id: null };
  const expectedCode = transitEdgeCode(db, vals) ?? code;
  const field = warehouseTypeField(wh, expectedCode, vals.location_id ?? null, vals.location_dest_id ?? null);
  if (wh[field]) return { db, id: null };
  const next = ensureWarehousePickingTypes(db, wh.id, { update: false });
  const ensuredId = read(next, 'stock.warehouse', wh.id)?.[field] ?? null;
  const ensured = ensuredId && read(next, 'stock.picking.type', ensuredId);
  return { db: next, id: !activeOnly || ensured?.active !== false ? ensuredId : null };
}

/** A transfer's operation type: its own, or for one stored before operation types existed, the one it would get now. */
export function pickingTypeOf(db, picking) {
  return picking.picking_type_id ?? resolvePickingType(db, picking).id;
}

/** Overview counts of open transfers by operation type (Odoo stock.picking.type._compute_picking_count). */
function countPickings(db, type, test) {
  return pickings(db).filter((p) => ACTIVE.includes(p.state) && (p.company_id ?? 1) === (type.company_id ?? 1) && test(p) && pickingTypeOf(db, p) === type.id).length;
}
const late = (p) => OPEN.includes(p.state) && !!p.scheduled_date && p.scheduled_date < today();
const count = (label, test) => ({ type: 'integer', label, readonly: true, lazy: true, compute: (r, db) => countPickings(db, r, test) });

function pickingTypeGuard(db, before, r) {
  if (before && (before.company_id ?? 1) !== (r.company_id ?? 1)) return 'Changing the company of this record is forbidden at this point, you should rather archive it and create a new one.';
  const company = r.company_id ?? 1;
  const wh = r.warehouse_id && read(db, 'stock.warehouse', r.warehouse_id);
  if (r.warehouse_id && (!wh || (wh.company_id ?? 1) !== company)) return 'Select a warehouse in the operation type company';
  if (r.active !== false && wh?.active === false) return 'Operation types of an archived warehouse cannot be active';
  for (const w of db.records['stock.warehouse'] ?? []) {
    for (const [field, , expectedCode] of WAREHOUSE_TYPES) {
      if (w[field] !== r.id) continue;
      if (r.warehouse_id !== w.id) return 'Operation type warehouse must match the warehouse that links to it';
      if ((w.company_id ?? 1) !== company) return 'Select a warehouse in the operation type company';
      if (r.code !== expectedCode) return 'The type of operation cannot change while a warehouse links to it';
    }
  }
  for (const key of ['default_location_src_id', 'default_location_dest_id']) {
    const loc = r[key] && read(db, 'stock.location', r[key]);
    if (r[key] && (!loc || (loc.company_id ?? 1) !== company)) return 'Select locations in the operation type company';
  }
  const back = r.return_picking_type_id && read(db, 'stock.picking.type', r.return_picking_type_id);
  if (r.return_picking_type_id && (!back || (back.company_id ?? 1) !== company)) return 'Select a return operation type in the same company';
  if (!CODES.some(([c]) => c === r.code)) return 'Select a type of operation';
  if (!['at_confirm', 'manual', 'by_date'].includes(r.reservation_method ?? 'at_confirm') || !['ask', 'always', 'never'].includes(r.create_backorder ?? 'ask')) return 'Select a valid reservation method and backorder policy';
  for (const [key, options] of [['product_label_format', PRODUCT_LABEL_FORMATS], ['lot_label_format', LOT_LABEL_FORMATS], ['package_label_to_print', PACKAGE_LABEL_FORMATS]]) {
    if (r[key] != null && r[key] !== '' && !options.some(([value]) => value === r[key])) return 'Select a valid label format to auto-print';
  }
  for (const key of ['batch_max_pickings', 'batch_max_lines']) {
    if (r[key] != null && r[key] !== '' && (!Number.isInteger(Number(r[key])) || Number(r[key]) < 0)) {
      return 'Batch limits must be nonnegative integers';
    }
  }
  if (r.auto_batch && r.wave_group_by_category && !(r.wave_category_ids?.length)) {
    return 'Select at least one product category for automatic wave grouping';
  }
  if (r.auto_batch && r.wave_group_by_location && !(r.wave_location_ids?.length)) {
    return 'Select at least one location for automatic wave grouping';
  }
  for (const catId of r.wave_category_ids ?? []) {
    if (!read(db, 'product.category', catId)) return 'Select existing product categories';
  }
  for (const locId of r.wave_location_ids ?? []) {
    const loc = read(db, 'stock.location', locId);
    if (!loc || loc.usage !== 'internal' || (loc.company_id ?? 1) !== company) {
      return 'Wave grouping locations must be internal locations in the operation type company';
    }
  }
  if (before && before.code !== r.code && pickings(db).some((p) => p.picking_type_id === r.id)) return 'The type of operation cannot change once transfers use this operation type';
  return null;
}

/** Default locations for a type picked by hand (Odoo _compute_default_location_src_id / _dest_id). */
function codeDefaults(db, r) {
  const wh = r.warehouse_id && read(db, 'stock.warehouse', r.warehouse_id);
  const company = r.company_id ?? 1;
  const stock = wh?.lot_stock_id ?? null;
  return {
    default_location_src_id: r.code === 'incoming' || r.code === 'dropship' ? externalLocationId(db, 'supplier', company) ?? null : stock,
    default_location_dest_id: r.code === 'outgoing' || r.code === 'dropship' ? externalLocationId(db, 'customer', company) ?? null : stock,
    ...(r.code === 'incoming' ? { use_create_lots: true } : {}),
    ...(r.code === 'outgoing' ? { use_existing_lots: true } : {}),
  };
}

function compatibleEndpoint(db, locId, code, side) {
  const usage = locId ? read(db, 'stock.location', locId)?.usage : null;
  if (!usage) return false;
  if (side === 'src') return code === 'incoming' || code === 'dropship' ? !['internal', 'customer'].includes(usage) : usage === 'internal';
  return code === 'outgoing' || code === 'dropship' ? !['internal', 'supplier'].includes(usage) : usage === 'internal';
}

function draftTypeDefaults(db, r, prevType, nextType) {
  if (!nextType || (r.state && r.state !== 'draft')) return {};
  const out = {};
  if (nextType.default_location_src_id && (r.location_id === prevType?.default_location_src_id || !compatibleEndpoint(db, r.location_id, nextType.code, 'src'))) {
    out.location_id = nextType.default_location_src_id;
  }
  if (nextType.default_location_dest_id && (r.location_dest_id === prevType?.default_location_dest_id || !compatibleEndpoint(db, r.location_dest_id, nextType.code, 'dest'))) {
    out.location_dest_id = nextType.default_location_dest_id;
  }
  return out;
}

export const pickingTypeModels = {
  'stock.picking.type': {
    label: 'Operation Types',
    views: ['list', 'kanban'],
    fields: {
      name: { type: 'char', label: 'Operation Type', required: true },
      display_name: { type: 'char', label: 'Operation Type', readonly: true, hidden: true, compute: (r, db) => {
        const wh = r.warehouse_id && read(db, 'stock.warehouse', r.warehouse_id);
        return wh ? `${wh.name}: ${r.name}` : r.name;
      } },
      code: { type: 'selection', label: 'Type of Operation', required: true, options: CODES },
      sequence: { type: 'integer', label: 'Sequence', help: "Used to order the 'All Operations' kanban view" },
      sequence_code: { type: 'char', label: 'Sequence Prefix' },
      warehouse_id: m2o('stock.warehouse', 'Warehouse'),
      company_id: m2o('res.company', 'Company', { required: true }),
      active: { type: 'boolean', label: 'Active' },
      color: { type: 'integer', label: 'Color' },
      barcode: { type: 'char', label: 'Barcode' },
      default_location_src_id: m2o('stock.location', 'Source Location', { help: 'This is the default source location when this operation is manually created. However, it is possible to change it afterwards or that the routes use another one by default.' }),
      default_location_dest_id: m2o('stock.location', 'Destination Location', { help: 'This is the default destination location when this operation is manually created. However, it is possible to change it afterwards or that the routes use another one by default.' }),
      return_picking_type_id: m2o('stock.picking.type', 'Operation Type for Returns'),
      use_create_lots: { type: 'boolean', label: 'Create New Lots/Serial Numbers', help: 'If this is checked only, it will suppose you want to create new Lots/Serial Numbers, so you can provide them in a text field. ' },
      use_existing_lots: { type: 'boolean', label: 'Use Existing Lots/Serial Numbers', help: 'If this is checked, you will be able to choose the Lots/Serial Numbers. You can also decide to not put lots in this operation type.  This means it will create stock with no lot or not put a restriction on the lot taken. ' },
      reservation_method: { type: 'selection', label: 'Reservation Method', options: [['at_confirm', 'At Confirmation'], ['manual', 'Manually'], ['by_date', 'Before scheduled date']], help: 'How products in transfers of this operation type should be reserved.', hideWhen: (r) => r?.code === 'incoming' },
      reservation_days_before: { type: 'integer', label: 'Days', help: 'Maximum number of days before scheduled date that products should be reserved.', hideWhen: (r) => r?.reservation_method !== 'by_date' },
      reservation_days_before_priority: { type: 'integer', label: 'Days when starred', help: 'Maximum number of days before scheduled date that priority picking products should be reserved.', hideWhen: (r) => r?.reservation_method !== 'by_date' },
      move_type: { type: 'selection', label: 'Shipping Policy', options: SHIPPING_POLICIES, hideWhen: (r) => r?.code === 'incoming', help: 'It specifies goods to be transferred partially or all at once' },
      create_backorder: { type: 'selection', label: 'Create Backorder', options: [['ask', 'Ask'], ['always', 'Always'], ['never', 'Never']], help: 'When validating a transfer:\n * Ask: users are asked to choose if they want to make a backorder for remaining products\n * Always: a backorder is automatically created for the remaining products\n * Never: remaining products are cancelled' },
      show_entire_packs: { type: 'boolean', label: 'Move Entire Packages', help: 'If ticked, packages to move will be directly displayed in Barcode instead of the products they contain' },
      auto_show_allocation_report: { type: 'boolean', label: 'Show Allocation', help: 'If ticked, the Allocation button is shown on transfers of this operation type to assign goods to waiting deliveries.', hideWhen: (r) => !['incoming', 'internal'].includes(r?.code) },
      auto_batch: { type: 'boolean', label: 'Automatic Batches', help: 'Automatically put pickings into batches as they are confirmed when possible.' },
      batch_group_by_partner: { type: 'boolean', label: 'Contact', hideWhen: (r) => !r?.auto_batch },
      batch_group_by_destination: { type: 'boolean', label: 'Destination Country', hideWhen: (r) => !r?.auto_batch },
      batch_group_by_src_loc: { type: 'boolean', label: 'Source Location', hideWhen: (r) => !r?.auto_batch },
      batch_group_by_dest_loc: { type: 'boolean', label: 'Destination Location', hideWhen: (r) => !r?.auto_batch },
      batch_auto_confirm: { type: 'boolean', label: 'Auto-confirm', help: 'Automatic batches and waves start in progress instead of draft.', hideWhen: (r) => !r?.auto_batch },
      wave_group_by_product: { type: 'boolean', label: 'Product', help: 'Group transfer lines into waves by product.', hideWhen: (r) => !r?.auto_batch },
      wave_group_by_category: { type: 'boolean', label: 'Product Category', help: 'Group transfer lines into waves by product category. Only the selected categories are grouped.', hideWhen: (r) => !r?.auto_batch },
      wave_category_ids: { type: 'many2many', relation: 'product.category', label: 'Categories', widget: 'many2many_tags', hideWhen: (r) => !r?.auto_batch || !r?.wave_group_by_category },
      wave_group_by_location: { type: 'boolean', label: 'Location', help: 'Group transfer lines into waves by source location. Only stock in the selected locations is grouped.', hideWhen: (r) => !r?.auto_batch },
      wave_location_ids: { type: 'many2many', relation: 'stock.location', label: 'Locations', widget: 'many2many_tags', domain: (loc, r) => loc.usage === 'internal' && (loc.company_id ?? 1) === (r?.company_id ?? 1), hideWhen: (r) => !r?.auto_batch || !r?.wave_group_by_location },
      batch_max_pickings: { type: 'integer', label: 'Maximum Transfers per Batch', hideWhen: (r) => !r?.auto_batch },
      batch_max_lines: { type: 'integer', label: 'Maximum Lines per Batch', hideWhen: (r) => !r?.auto_batch },
      // Hardware tab: what validation (and Put in Pack) prints by itself (Odoo auto_print_* fields).
      auto_print_delivery_slip: { type: 'boolean', label: 'Delivery Slip', help: 'If this checkbox is ticked, Odoo will automatically print the delivery slip of a picking when it is validated.', hideWhen: noHardware },
      auto_print_return_slip: { type: 'boolean', label: 'Return Slip', help: 'If this checkbox is ticked, Odoo will automatically print the return slip of a picking when it is validated.', hideWhen: noHardware },
      auto_print_product_labels: { type: 'boolean', label: 'Product Labels', help: 'If this checkbox is ticked, Odoo will automatically print the product labels of a picking when it is validated.', hideWhen: noHardware },
      product_label_format: { type: 'selection', label: 'Product Label Format to auto-print', options: PRODUCT_LABEL_FORMATS, hideWhen: (r) => noHardware(r) || !r?.auto_print_product_labels },
      auto_print_lot_labels: { type: 'boolean', label: 'Lot/SN Labels', help: 'If this checkbox is ticked, Odoo will automatically print the lot/SN labels of a picking when it is validated.', hideWhen: (r, db) => noHardware(r) || !inventoryFeature(db, 'group_stock_production_lot') },
      lot_label_format: { type: 'selection', label: 'Lot Label Format to auto-print', options: LOT_LABEL_FORMATS, hideWhen: (r, db) => noHardware(r) || !r?.auto_print_lot_labels || !inventoryFeature(db, 'group_stock_production_lot') },
      auto_print_packages: { type: 'boolean', label: 'Package Content', help: 'If this checkbox is ticked, Odoo will automatically print the packages and their contents of a picking when it is validated.', hideWhen: (r, db) => noHardware(r) || !inventoryFeature(db, 'group_stock_tracking_lot') },
      auto_print_package_label: { type: 'boolean', label: 'Package Label', help: 'If this checkbox is ticked, Odoo will automatically print the package label when "Put in Pack" button is used.', hideWhen: (r, db) => noHardware(r) || !inventoryFeature(db, 'group_stock_tracking_lot') },
      package_label_to_print: { type: 'selection', label: 'Print label as:', options: PACKAGE_LABEL_FORMATS, hideWhen: (r, db) => noHardware(r) || !r?.auto_print_package_label || !inventoryFeature(db, 'group_stock_tracking_lot') },
      auto_print_reception_report: { type: 'boolean', label: 'Reception Report', help: 'If this checkbox is ticked, Mizan will automatically print the transfer operations when validated, if goods are allocated to it.', hideWhen: (r, db) => noHardware(r) || !showAllocationReport(db, r) },
      auto_print_reception_report_labels: { type: 'boolean', label: 'Reception Report Labels', help: 'If this checkbox is ticked, Mizan will automatically print the allocation labels when validated, if goods are allocated to it.', hideWhen: (r, db) => noHardware(r) || !showAllocationReport(db, r) },
      count_picking_draft: count('Draft', (p) => p.state === 'draft'),
      count_picking_ready: count('Ready', (p) => p.state === 'ready'),
      count_picking_waiting: count('Waiting', (p) => p.state === 'waiting'),
      count_picking_late: count('Late', late),
      count_picking_backorders: count('Back Orders', (p) => OPEN.includes(p.state) && !!p.backorder_id),
      count_picking: count('To Process', (p) => OPEN.includes(p.state)),
    },
    defaults: () => ({ code: 'incoming', active: true, sequence: 10, reservation_method: 'at_confirm', reservation_days_before: 0, reservation_days_before_priority: 0,
      create_backorder: 'ask', use_create_lots: true, use_existing_lots: true, show_entire_packs: false, auto_show_allocation_report: false, auto_batch: false, batch_group_by_partner: false, batch_group_by_destination: false, batch_group_by_src_loc: false, batch_group_by_dest_loc: false, batch_auto_confirm: true, wave_group_by_product: false, wave_group_by_category: false, wave_category_ids: [], wave_group_by_location: false, wave_location_ids: [], batch_max_pickings: 0, batch_max_lines: 0, color: 0,
      auto_print_delivery_slip: false, auto_print_return_slip: false, auto_print_product_labels: false, auto_print_lot_labels: false, auto_print_packages: false, auto_print_package_label: false, auto_print_reception_report: false, auto_print_reception_report_labels: false, ...AUTO_PRINT_DEFAULTS }),
    prepareCreate: (db, vals) => ({ db, vals: vals?.move_type ? vals : { ...vals, move_type: read(db, 'res.company', vals?.company_id ?? 1)?.picking_policy || 'direct' } }),
    onchange: (r, key, db) => (key === 'code' || key === 'warehouse_id' ? codeDefaults(db, r) : {}),
    guard: pickingTypeGuard,
    protectDelete: (db, r) => (pickings(db).some((p) => p.picking_type_id === r.id) || (db.records['stock.warehouse'] ?? []).some((w) => WAREHOUSE_TYPES.some(([f]) => w[f] === r.id))
      ? 'Operation types used by transfers or warehouses cannot be deleted; archive them instead' : null),
    filters: [[{ id: 'receipts', label: 'Receipts', fn: (r) => r.code === 'incoming' }, { id: 'deliveries', label: 'Deliveries', fn: (r) => r.code === 'outgoing' }, { id: 'internal', label: 'Internal', fn: (r) => r.code === 'internal' }]],
    groupBys: ['warehouse_id', 'code'],
    searchFields: ['name', 'warehouse_id'],
    kanban: { title: 'display_name', lines: ['code', 'count_picking_ready', 'count_picking_waiting', 'count_picking_late', 'count_picking_backorders'] },
    list: ['sequence', 'name', 'warehouse_id', 'code', 'count_picking_ready', 'count_picking_waiting', 'count_picking_late', 'count_picking_backorders', 'company_id'],
    form: {
      title: 'name',
      groups: [['code', 'sequence_code', 'warehouse_id', 'company_id'], ['default_location_src_id', 'default_location_dest_id', 'return_picking_type_id', 'barcode', 'active']],
      tabs: [
        { label: 'General', fields: ['reservation_method', 'reservation_days_before', 'reservation_days_before_priority', 'move_type', 'create_backorder', 'use_create_lots', 'use_existing_lots', 'show_entire_packs', 'auto_show_allocation_report', 'auto_batch', 'batch_group_by_partner', 'batch_group_by_destination', 'batch_group_by_src_loc', 'batch_group_by_dest_loc', 'batch_auto_confirm', 'wave_group_by_product', 'wave_group_by_category', 'wave_category_ids', 'wave_group_by_location', 'wave_location_ids', 'batch_max_pickings', 'batch_max_lines'] },
        { label: 'Hardware', when: (r) => !noHardware(r), fields: ['auto_print_delivery_slip', 'auto_print_return_slip', 'auto_print_product_labels', 'product_label_format', 'auto_print_lot_labels', 'lot_label_format', 'auto_print_packages', 'auto_print_package_label', 'package_label_to_print', 'auto_print_reception_report', 'auto_print_reception_report_labels'] },
        { label: 'Overview', fields: ['count_picking_draft', 'count_picking_ready', 'count_picking_waiting', 'count_picking_late', 'count_picking_backorders', 'count_picking'] },
      ],
    },
  },

  get 'stock.warehouse'() {
    const base = warehouseModels['stock.warehouse'];
    // Any change to the steps, locations or archive state keeps the operation types in step (and creates missing ones).
    const sync = (db, after, before) => {
      const changed = !before || ['code', 'reception_steps', 'delivery_steps', 'active', 'lot_stock_id', 'wh_input_stock_loc_id', 'wh_qc_stock_loc_id', 'wh_pack_stock_loc_id', 'wh_output_stock_loc_id'].some((k) => !same(before[k], after[k]));
      return changed || WAREHOUSE_TYPES.some(([f]) => !after[f]) ? ensureWarehousePickingTypes(db, after.id, { update: changed }) : db;
    };
    return {
      ...base,
      fields: { ...base.fields, ...Object.fromEntries(WAREHOUSE_TYPES.map(([field, , , , , label]) => [field, m2o('stock.picking.type', label, { readonly: true })])) },
      guard: (db, before, r, ctx, vals) => {
        const err = base.guard?.(db, before, r, ctx, vals);
        if (err) return err;
        const seenIds = new Set();
        for (const [field, , expectedCode] of WAREHOUSE_TYPES) {
          const typeId = r[field];
          if (!typeId) {
            if (before?.[field]) return 'Warehouse operation type links cannot be cleared';
            continue;
          }
          if (seenIds.has(typeId)) return 'Each warehouse operation type link must be distinct';
          seenIds.add(typeId);
          const type = read(db, 'stock.picking.type', typeId);
          if (!type) return 'Select an existing operation type';
          if ((type.company_id ?? 1) !== (r.company_id ?? 1)) return 'Select an operation type in the warehouse company';
          if (type.warehouse_id !== r.id) return 'Select an operation type belonging to this warehouse';
          if (type.code !== expectedCode) return 'Select an operation type matching this warehouse step';
        }
        return null;
      },
      onCreate: (db, after, before, vals) => sync(base.onCreate?.(db, after, before, vals) ?? db, after, null),
      onWrite: (db, after, before, vals) => sync(base.onWrite?.(db, after, before, vals) ?? db, after, before),
      form: {
        ...base.form,
        smart: [...(base.form.smart ?? []), { label: 'Operation Types', model: 'stock.picking.type', field: 'warehouse_id', target: 'inventory/operation-types' }],
        tabs: [...(base.form.tabs ?? []), { label: 'Technical Information', fields: WAREHOUSE_TYPES.map(([field]) => field) }],
      },
    };
  },

  get 'stock.picking'() {
    const base = pickingActionModels['stock.picking'];
    return {
      ...base,
      fields: {
        ...base.fields,
        picking_type: { ...base.fields.picking_type, label: 'Type of Operation' },
        picking_type_id: m2o('stock.picking.type', 'Operation Type', { domain: (t, r, db) => t.active !== false && (t.company_id ?? 1) === (r?.company_id ?? getActiveCompany() ?? 1) && (!db || !t.warehouse_id || read(db, 'stock.warehouse', t.warehouse_id)?.active !== false) }),
      },
      // New transfers take their warehouse's operation type; one given explicitly sets the type of operation.
      // Either way the type's default locations fill the ones left empty.
      // Transfers recorded already done (scrap, inventory counts) have no operation type, as their Odoo moves have none.
      prepareCreate: (db, vals) => {
        const prepared = base.prepareCreate?.(db, vals);
        let next = prepared?.db ?? db;
        let v = prepared?.vals ?? vals ?? {};
        const explicitType = Boolean(v.picking_type_id);
        let type = explicitType ? read(next, 'stock.picking.type', v.picking_type_id) : null;
        if (!explicitType && v.state !== 'done') {
          const res = resolvePickingType(next, v, { ensure: true, activeOnly: true });
          next = res.db;
          if (res.id) {
            v = { ...v, picking_type_id: res.id };
            type = read(next, 'stock.picking.type', res.id);
          }
        }
        // A backorder or return of a transfer stored without locations stays without them, as its original.
        const fillLocations = explicitType || !(v.backorder_id || v.return_of);
        if (type) {
          v = {
            ...v,
            ...(!v.picking_type ? { picking_type: type.code } : {}),
            ...(fillLocations && v.location_id == null && type.default_location_src_id ? { location_id: type.default_location_src_id } : {}),
            ...(fillLocations && v.location_dest_id == null && type.default_location_dest_id ? { location_dest_id: type.default_location_dest_id } : {}),
          };
        }
        // A delivery ships as its order asks, any other transfer as its operation type does.
        if (!v.move_type && v.state !== 'done') {
          const order = v.sale_id && !v.return_of && v.picking_type === 'outgoing' ? read(next, 'sale.order', v.sale_id) : null;
          v = { ...v, move_type: order?.picking_policy || type?.move_type || 'direct' };
        }
        // Numbered here, not in the defaults: a new form would save a default name over the operation type's number.
        if (!v.name) {
          v = { ...v, name: type?.sequence_code?.trim() ? nextPickingName(next, type.sequence_code) : `WH/${pad(nextId(next, 'stock.picking'))}` };
        }
        return { db: next, vals: v };
      },
      onchange: (r, key, db, ctx) => {
        const out = { ...base.onchange?.(r, key, db, ctx) };
        const prevType = ctx?.previous?.picking_type_id ? read(db, 'stock.picking.type', ctx.previous.picking_type_id) : null;
        if (key === 'picking_type_id') {
          const type = read(db, 'stock.picking.type', r.picking_type_id);
          if (type) {
            out.picking_type = type.code;
            if (!r.state || r.state === 'draft') out.move_type = type.move_type || 'direct';
            Object.assign(out, draftTypeDefaults(db, r, prevType, type));
          }
        } else if (key === 'picking_type' && (!r.picking_type_id || read(db, 'stock.picking.type', r.picking_type_id)?.code !== r.picking_type)) {
          const resolvedId = resolvePickingType(db, { ...r, picking_type_id: null }, { activeOnly: true }).id ?? null;
          out.picking_type_id = resolvedId;
          const nextType = resolvedId ? read(db, 'stock.picking.type', resolvedId) : null;
          Object.assign(out, draftTypeDefaults(db, r, prevType, nextType));
        }
        return out;
      },
      guard: (db, before, r, ctx, vals) => {
        const error = base.guard?.(db, before, r, ctx, vals);
        if (error) return error;
        const transitErr = transitTransferError(db, r);
        if (transitErr) return transitErr;
        if (before?.state === 'done' && (before.picking_type_id ?? null) !== (r.picking_type_id ?? null)) {
          return 'Completed transfers cannot be changed; create a return instead';
        }
        if (!r.picking_type_id) return null;
        const type = read(db, 'stock.picking.type', r.picking_type_id);
        if (!type) return 'Select an existing operation type';
        if ((type.company_id ?? 1) !== (r.company_id ?? 1)) return 'Select an operation type of the transfer company';
        const expectedCode = transitEdgeCode(db, r) ?? r.picking_type;
        if (type.code !== expectedCode) return 'The operation type does not match the type of operation of the transfer';
        const typeChanged = !before || (before.picking_type_id ?? null) !== (r.picking_type_id ?? null);
        const wh = type.warehouse_id && read(db, 'stock.warehouse', type.warehouse_id);
        const hasBackorderOrigin = (origId) => {
          const seen = new Set();
          for (let cur = origId; cur && !seen.has(cur);) {
            seen.add(cur);
            const orig = read(db, 'stock.picking', cur);
            if (!orig) return false;
            if (orig.backorder_id) return true;
            cur = orig.move_orig_picking_id;
          }
          return false;
        };
        const backorderChain = !before && (
          (r.backorder_id && read(db, 'stock.picking', r.backorder_id)?.picking_type_id === r.picking_type_id)
          || (r.move_orig_picking_id && hasBackorderOrigin(r.move_orig_picking_id))
        );
        if (typeChanged && !backorderChain && (type.active === false || wh?.active === false)) {
          return 'Select an active operation type';
        }
        return null;
      },
      groupBys: [...(base.groupBys ?? []), 'picking_type_id'],
      onCreate: (db, after, before, vals) => {
        const next = base.onCreate?.(db, after, before, vals) ?? db;
        return after.state === 'ready' ? autoBatchOrWave(next, after) : next;
      },
      onWrite: (db, after, before, vals) => {
        const next = base.onWrite?.(db, after, before, vals) ?? db;
        return before?.state !== 'ready' && after.state === 'ready' ? autoBatchOrWave(next, after) : next;
      },
      form: { ...base.form, groups: base.form.groups.map((g, i) => (i === 0 ? g.flatMap((f) => (f === 'picking_type' ? ['picking_type_id', 'picking_type'] : [f])) : g)) },
    };
  },
};
