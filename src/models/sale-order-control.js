// Sales order control, as Odoo's sale app has it. The server checks every change from the records alone (sync.js passes
// `ctx`; local writes do not), so a modified client cannot skip what the buttons do.
import { read } from '../orm.js';
import { lineToStockQty } from './uom.js';

const confirmed = (state) => state === 'sale' || state === 'done';
/** Odoo's action_quotation_sent, action_confirm, action_cancel and action_draft. */
const NEXT = { draft: ['sent', 'sale', 'cancel'], sent: ['draft', 'sale', 'cancel'], sale: ['cancel'], done: ['cancel'], cancel: ['draft'] };

const TRANSITION_ERROR = 'This status change is not allowed for a sales order';
const NO_DELIVERY_ERROR = 'Confirm this order with its Confirm button: its goods have no delivery.';
const DELETE_ERROR = 'You can not delete a sent quotation or a confirmed sales order. You must first cancel it.';

/**
 * Whether goods still to be delivered have no new delivery or dropship order covering them: what Confirm makes in the
 * same change, so a state written by hand does not confirm an order that never ships.
 */
function lacksDelivery(db, originalDb, r) {
  const left = new Map();
  const add = (map, id, qty) => map.set(id, (map.get(id) ?? 0) + qty);
  for (const l of r.order_line ?? []) {
    const product = l.display_type ? null : read(db, 'product', l.product_id);
    if (product?.type !== 'goods') continue;
    const qty = (Number(l.qty) || 0) - (Number(l.qty_delivered) || 0);
    if (qty > 1e-9) add(left, l.product_id, lineToStockQty(db, { ...l, qty }, product));
  }
  if (!left.size) return false;
  const made = (model) => {
    const old = new Set((originalDb.records[model] ?? []).map((x) => x.id));
    return (db.records[model] ?? []).filter((x) => x.sale_id === r.id && x.state !== 'cancel' && !old.has(x.id));
  };
  const covered = new Map();
  for (const p of made('stock.picking')) for (const m of p.move_ids ?? []) add(covered, m.product_id, Number(m.qty) || 0);
  for (const po of made('purchase.order').filter((x) => x.dropship_partner_id)) {
    for (const l of po.order_line ?? []) {
      const product = read(db, 'product', l.product_id);
      if (product) add(covered, l.product_id, lineToStockQty(db, l, product));
    }
  }
  return [...left].some(([id, qty]) => (covered.get(id) ?? 0) < qty - 1e-6);
}

function transitionError(db, before, r, ctx) {
  const from = before?.state ?? 'draft';
  if (before && r.state !== from && !NEXT[from]?.includes(r.state)) return TRANSITION_ERROR;
  if (confirmed(r.state) && !confirmed(before?.state) && lacksDelivery(db, ctx.originalDb ?? db, r)) return NO_DELIVERY_ERROR;
  return null;
}

export function extendSaleOrderControl(base) {
  return {
    ...base,
    guard: (db, before, r, ctx, vals) => base.guard?.(db, before, r, ctx, vals) ?? (ctx ? transitionError(db, before, r, ctx) : null),
    // Odoo _unlink_except_draft_or_cancel.
    protectDelete: (db, r, ...rest) => base.protectDelete?.(db, r, ...rest) ?? (['draft', 'cancel'].includes(r.state ?? 'draft') ? null : DELETE_ERROR),
  };
}
