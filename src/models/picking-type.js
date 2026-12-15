// Operation types (Odoo stock.picking.type): one per warehouse step (Receipts, Storage, Quality Control, Internal
// Transfers, Pick, Pack, Delivery Orders) plus a company Dropship type. A transfer's operation type sets its
// `picking_type` code, which the rest of Mizan still reads, so transfers stored without an operation type keep working.
// Extends warehouse.js stock.warehouse and stock.picking (which spreads sales.js stock.picking).
import { create, getActiveCompany, read, write } from '../orm.js';
import { today } from './common.js';
import { pickingActionModels } from './picking-actions.js';
import { mainWarehouse, warehouseModels } from './warehouse.js';
import { externalLocationId } from './stock-location.js';
import { locationWarehouseId } from './location-fields.js';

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
    in_type_id: { default_location_src_id: externalLocationId(db, 'supplier', company) ?? null, default_location_dest_id: input, barcode: `${code}IN` },
    qc_type_id: { active: wh.reception_steps === 'three_steps' && on, default_location_src_id: wh.wh_input_stock_loc_id, default_location_dest_id: wh.wh_qc_stock_loc_id, barcode: `${code}QC` },
    store_type_id: { active: wh.reception_steps !== 'one_step' && on, default_location_src_id: wh.reception_steps === 'two_steps' ? wh.wh_input_stock_loc_id : wh.wh_qc_stock_loc_id, default_location_dest_id: wh.lot_stock_id, barcode: `${code}STOR` },
    int_type_id: { default_location_src_id: wh.lot_stock_id, default_location_dest_id: wh.lot_stock_id, barcode: `${code}INT` },
    pick_type_id: { active: wh.delivery_steps !== 'ship_only' && on, default_location_src_id: wh.lot_stock_id, default_location_dest_id: wh.delivery_steps === 'pick_ship' ? output : wh.wh_pack_stock_loc_id, barcode: `${code}PICK` },
    pack_type_id: { active: wh.delivery_steps === 'pick_pack_ship' && on, default_location_src_id: wh.wh_pack_stock_loc_id, default_location_dest_id: output, barcode: `${code}PACK` },
    out_type_id: { default_location_src_id: output, default_location_dest_id: externalLocationId(db, 'customer', company) ?? null, barcode: `${code}OUT` },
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
      use_create_lots: code === 'incoming', use_existing_lots: code !== 'incoming', active: true, ...values[field],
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

/** The warehouse a transfer belongs to: its own, the one holding its locations, else the company's main warehouse. */
function transferWarehouse(db, vals, company) {
  const own = vals.warehouse_id && read(db, 'stock.warehouse', vals.warehouse_id);
  if (own) return (own.company_id ?? 1) === company ? own : null;
  const order = vals.picking_type === 'incoming' ? [vals.location_dest_id, vals.location_id] : [vals.location_id, vals.location_dest_id];
  for (const id of order) {
    const wh = read(db, 'stock.warehouse', locationWarehouseId(db, read(db, 'stock.location', id)));
    if (wh && (wh.company_id ?? 1) === company) return wh;
  }
  return mainWarehouse(db, company) ?? null;
}

/** Which of a warehouse's operation types a transfer is, from its code and locations. */
function warehouseTypeField(wh, code, src, dest) {
  if (code === 'incoming') return 'in_type_id';
  if (code === 'outgoing') return 'out_type_id';
  if (src === wh.lot_stock_id && src && [wh.wh_pack_stock_loc_id, wh.wh_output_stock_loc_id].includes(dest)) return 'pick_type_id';
  if (src && src === wh.wh_pack_stock_loc_id && dest === wh.wh_output_stock_loc_id) return 'pack_type_id';
  if (src && src === wh.wh_input_stock_loc_id && dest === wh.wh_qc_stock_loc_id) return 'qc_type_id';
  if (src && [wh.wh_input_stock_loc_id, wh.wh_qc_stock_loc_id].includes(src) && dest === wh.lot_stock_id) return 'store_type_id';
  return 'int_type_id';
}

/**
 * The operation type for a new transfer's values. With `ensure`, a warehouse or company without operation types yet
 * gets them first (returns the new db). Returns { db, id } with id null when there is no warehouse to take it from.
 */
export function resolvePickingType(db, vals, { ensure = false } = {}) {
  const code = vals.picking_type ?? 'outgoing';
  const company = vals.company_id ?? getActiveCompany() ?? 1;
  if (code === 'dropship') return ensure ? ensureDropshipType(db, company) : { db, id: types(db).find((t) => t.code === 'dropship' && !t.warehouse_id && (t.company_id ?? 1) === company)?.id ?? null };
  // A return takes the original operation type's return type (Odoo stock.return.picking).
  const original = vals.return_of && read(db, 'stock.picking', vals.return_of);
  const back = original?.picking_type_id && read(db, 'stock.picking.type', read(db, 'stock.picking.type', original.picking_type_id)?.return_picking_type_id);
  if (back && back.code === code && (back.company_id ?? 1) === company) return { db, id: back.id };
  let wh = transferWarehouse(db, vals, company);
  if (!wh?.lot_stock_id) return { db, id: null };
  let next = db;
  const field = warehouseTypeField(wh, code, vals.location_id ?? null, vals.location_dest_id ?? null);
  if (!wh[field] && ensure) {
    next = ensureWarehousePickingTypes(db, wh.id, { update: false });
    wh = read(next, 'stock.warehouse', wh.id);
  }
  return { db: next, id: wh[field] ?? null };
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
  for (const key of ['default_location_src_id', 'default_location_dest_id']) {
    const loc = r[key] && read(db, 'stock.location', r[key]);
    if (r[key] && (!loc || (loc.company_id ?? 1) !== company)) return 'Select locations in the operation type company';
  }
  const back = r.return_picking_type_id && read(db, 'stock.picking.type', r.return_picking_type_id);
  if (r.return_picking_type_id && (!back || (back.company_id ?? 1) !== company)) return 'Select a return operation type in the same company';
  if (!CODES.some(([c]) => c === r.code)) return 'Select a type of operation';
  if (!['at_confirm', 'manual', 'by_date'].includes(r.reservation_method ?? 'at_confirm') || !['ask', 'always', 'never'].includes(r.create_backorder ?? 'ask')) return 'Select a valid reservation method and backorder policy';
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
      create_backorder: { type: 'selection', label: 'Create Backorder', options: [['ask', 'Ask'], ['always', 'Always'], ['never', 'Never']], help: 'When validating a transfer:\n * Ask: users are asked to choose if they want to make a backorder for remaining products\n * Always: a backorder is automatically created for the remaining products\n * Never: remaining products are cancelled' },
      show_entire_packs: { type: 'boolean', label: 'Move Entire Packages', help: 'If ticked, packages to move will be directly displayed in Barcode instead of the products they contain' },
      auto_batch: { type: 'boolean', label: 'Automatic Batches', help: 'Automatically put pickings into batches as they are confirmed when possible.' },
      count_picking_draft: count('Draft', (p) => p.state === 'draft'),
      count_picking_ready: count('Ready', (p) => p.state === 'ready'),
      count_picking_waiting: count('Waiting', (p) => p.state === 'waiting'),
      count_picking_late: count('Late', late),
      count_picking_backorders: count('Back Orders', (p) => OPEN.includes(p.state) && !!p.backorder_id),
      count_picking: count('To Process', (p) => OPEN.includes(p.state)),
    },
    defaults: () => ({ code: 'incoming', active: true, sequence: 10, reservation_method: 'at_confirm', reservation_days_before: 0, reservation_days_before_priority: 0,
      create_backorder: 'ask', use_create_lots: true, use_existing_lots: true, show_entire_packs: false, auto_batch: false, color: 0 }),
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
        { label: 'General', fields: ['reservation_method', 'reservation_days_before', 'reservation_days_before_priority', 'create_backorder', 'use_create_lots', 'use_existing_lots', 'show_entire_packs', 'auto_batch'] },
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
        picking_type_id: m2o('stock.picking.type', 'Operation Type', { domain: (t, r) => t.active !== false && (t.company_id ?? 1) === (r?.company_id ?? getActiveCompany() ?? 1) }),
      },
      // New transfers take their warehouse's operation type; one given explicitly sets the type of operation.
      // Transfers recorded already done (scrap, inventory counts) have no operation type, as their Odoo moves have none.
      prepareCreate: (db, vals) => {
        const prepared = base.prepareCreate?.(db, vals);
        let next = prepared?.db ?? db;
        let v = prepared?.vals ?? vals ?? {};
        if (v.picking_type_id) {
          const type = read(next, 'stock.picking.type', v.picking_type_id);
          if (type && !v.picking_type) v = { ...v, picking_type: type.code };
        } else if (v.state !== 'done') {
          const res = resolvePickingType(next, v, { ensure: true });
          next = res.db;
          if (res.id) v = { ...v, picking_type_id: res.id };
        }
        return { db: next, vals: v };
      },
      onchange: (r, key, db, ctx) => {
        const out = { ...base.onchange?.(r, key, db, ctx) };
        if (key === 'picking_type_id') {
          const type = read(db, 'stock.picking.type', r.picking_type_id);
          if (type) {
            out.picking_type = type.code;
            if (!r.state || r.state === 'draft') {
              if (type.default_location_src_id) out.location_id = type.default_location_src_id;
              if (type.default_location_dest_id) out.location_dest_id = type.default_location_dest_id;
            }
          }
        } else if (key === 'picking_type' && r.picking_type_id && read(db, 'stock.picking.type', r.picking_type_id)?.code !== r.picking_type) {
          out.picking_type_id = resolvePickingType(db, { ...r, picking_type_id: null }).id ?? null;
        }
        return out;
      },
      guard: (db, before, r, ctx, vals) => {
        const error = base.guard?.(db, before, r, ctx, vals);
        if (error || !r.picking_type_id) return error ?? null;
        if (before?.state === 'done' && before.picking_type_id && before.picking_type_id !== r.picking_type_id) return 'Completed transfers cannot be changed; create a return instead';
        const type = read(db, 'stock.picking.type', r.picking_type_id);
        if (!type) return 'Select an existing operation type';
        if ((type.company_id ?? 1) !== (r.company_id ?? 1)) return 'Select an operation type of the transfer company';
        if (type.code !== r.picking_type) return 'The operation type does not match the type of operation of the transfer';
        return null;
      },
      groupBys: [...(base.groupBys ?? []), 'picking_type_id'],
      form: { ...base.form, groups: base.form.groups.map((g, i) => (i === 0 ? g.flatMap((f) => (f === 'picking_type' ? ['picking_type_id', 'picking_type'] : [f])) : g)) },
    };
  },
};
