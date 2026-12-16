import { getActiveCompany } from '../orm.js';
import { currentCompany } from './company.js';
import { today } from './common.js';
import { effectivePickingType } from './stock-location.js';

function isOpenPicking(picking) {
  return picking.state === 'ready' || picking.state === 'waiting';
}

function activeCompanyWarehouses(db, companyId) {
  const byId = new Map();
  for (const w of db.records?.['stock.warehouse'] ?? []) {
    if ((w.company_id ?? 1) === companyId) byId.set(w.id, w);
  }
  return byId;
}

function emptyCard(type, warehouse) {
  const base = `#/inventory/transfers?view=list&rel=picking_type_id:${type.id}`;
  return {
    type,
    warehouseId: warehouse?.id ?? null,
    warehouseName: warehouse?.name ?? '',
    color: type.color ?? 0,
    ready: 0,
    waiting: 0,
    late: 0,
    backorders: 0,
    href: base,
    readyHref: `${base}&filter=ready`,
    waitingHref: `${base}&filter=waiting`,
    lateHref: `${base}&filter=late`,
    backordersHref: `${base}&filter=backorders`,
  };
}

function tallyTransfer(card, picking, refDate) {
  if (picking.state === 'ready') card.ready += 1;
  if (picking.state === 'waiting') card.waiting += 1;
  if (picking.scheduled_date && picking.scheduled_date < refDate) card.late += 1;
  if (picking.backorder_id) card.backorders += 1;
}

export function inventoryOverview(db, options = {}) {
  const cid = options.companyId ?? getActiveCompany() ?? currentCompany(db);
  const refDate = options.asOf ?? today();
  const warehouses = activeCompanyWarehouses(db, cid);
  const cards = new Map();

  for (const t of db.records?.['stock.picking.type'] ?? []) {
    if (t.active === false || (t.company_id ?? 1) !== cid) continue;
    const wh = t.warehouse_id ? warehouses.get(t.warehouse_id) : null;
    if (t.warehouse_id && (!wh || wh.active === false)) continue;
    cards.set(t.id, emptyCard(t, wh));
  }

  for (const picking of db.records?.['stock.picking'] ?? []) {
    if ((picking.company_id ?? 1) !== cid || !isOpenPicking(picking)) continue;
    const type = effectivePickingType(db, picking);
    const card = type ? cards.get(type.id) : null;
    if (card) tallyTransfer(card, picking, refDate);
  }

  return [...cards.values()].sort(
    (a, b) => (a.type.sequence ?? 10) - (b.type.sequence ?? 10) || a.type.id - b.type.id,
  );
}
