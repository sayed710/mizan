// Scrap orders (Odoo stock.scrap): reason tags, transfer Scrap/Scraps actions, lot/location stock checks, and replenishment.
import { create, getActiveCompany, read, setActiveCompany, write } from '../orm.js';
import { pad, today } from './common.js';
import { round as round2 } from '../money.js';
import { applyLots, checkTrackedLine } from './logistics.js';
import { isPeriodicValuation } from './productconfig-helpers.js';
import { defaultStockLocationId, locationWarehouseId, mainWarehouse, scrapLocationId } from './stock-location.js';
import { deliver, moveValued } from './valuation.js';
import { lineDestination } from './putaway.js';
import { childLocationIds } from './location-strategy.js';
import { freeTakenReservations } from './free-reservation.js';
import { moveQuantStock } from './quant.js';
import { consigned, consignmentOn, ownerError, sameOwner } from './consignment.js';
import { stockUnitName } from './line-unit.js';

function lotByName(db, productId, name, company) {
  if (!productId || !name) return null;
  return (db.records['stock.lot'] ?? [])
    .find((l) => l.product_id === productId && l.name === name && (l.company_id ?? 1) === company) ?? null;
}

/** Odoo's Insufficient Quantity To Scrap warning, with what the location holds. */
export const insufficientScrapMessage = (product, qty, available, location) => `${product.name}: Insufficient Quantity To Scrap. The scrap of ${qty} is more than the ${available} at ${location.complete_name || location.name}. Scrap anyway?`;

/** Default source location for a scrap linked to `picking`, else the company's warehouse stock location. */
export function scrapSourceLocationId(db, picking, company = 1, line = null) {
  if (picking) {
    const destLoc = line ? lineDestination(picking, line) : (picking.move_ids?.length ? lineDestination(picking, picking.move_ids[0]) : picking.location_dest_id);
    const destInternal = read(db, 'stock.location', destLoc)?.usage === 'internal';
    if (picking.picking_type === 'incoming' && destInternal) return destLoc;
    if (picking.picking_type === 'internal' && picking.state === 'done' && destInternal) return destLoc;
    if (read(db, 'stock.location', picking.location_id)?.usage === 'internal') return picking.location_id;
  }
  return defaultStockLocationId(db, company);
}

/** The transfer's line for a product, at a place that still holds it; without a place when all its goods have moved on. */
function scrapLine(db, picking, productId) {
  const lines = (picking?.move_ids ?? []).filter((m) => m.product_id === productId);
  const product = read(db, 'product', productId);
  if (!product || picking?.state !== 'done') return lines[0] ?? null;
  const company = picking.company_id ?? 1;
  const held = lines.find((m) => availableAtLocation(db, product, lineDestination(picking, m), m.lot_name ? lotByName(db, productId, m.lot_name, company) : null, company) > 1e-8);
  return held ?? { ...lines[0], location_dest_id: null };
}

function resolveScrapLot(db, product, scrap, company) {
  if (!product?.tracking || product.tracking === 'none') return { lot: null, lotName: '' };
  const byId = scrap.lot_id ? read(db, 'stock.lot', scrap.lot_id) : null;
  const lotName = scrap.lot_name || byId?.name || '';
  const lot = byId && byId.product_id === product.id && (byId.company_id ?? 1) === company && (!scrap.lot_name || byId.name === scrap.lot_name)
    ? byId
    : lotByName(db, product.id, lotName, company);
  return { lot, lotName };
}

/**
 * Stock of the scrap's owner at a place (Odoo stock.scrap check_available_qty, strict on owner_id): without an owner only
 * stock without one, with an owner (the company's own contact included) only that owner's.
 */
function availableAtLocation(db, product, source, lot, company, owner = null) {
  const quants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === product.id);
  if (!quants.length) {
    return !owner && source === defaultStockLocationId(db, company) ? (Number(product.qty_available) || 0) : 0;
  }
  const places = childLocationIds(db, source);
  return quants
    .filter((q) => (q.company_id ?? 1) === company && places.has(q.location_id) && (!lot || q.lot_id === lot.id) && sameOwner(q.owner_id, owner))
    .reduce((sum, q) => sum + (Number(q.quantity) || 0), 0);
}

/**
 * Write off a quantity at a location (and lot), book loss valuation, and create a draft replenishment if requested.
 * Scrapping more than the location holds asks first, as Odoo's Insufficient Quantity warning
 * (`stock.warn.insufficient.qty.scrap`); scrapped anyway, the stock goes negative. `confirmInsufficient` answers it
 * (true: scrap anyway, false: keep the draft); without it the user is asked, and where no one can be asked
 * (no browser prompt) the scrap is refused.
 */
export function validateScrap(db, scrap, date = today(), { confirmInsufficient } = {}) {
  if (scrap.state === 'done') throw new Error('This scrap is already done');
  const product = read(db, 'product', scrap.product_id);
  const qty = Number(scrap.scrap_qty) || 0;
  if (!product) throw new Error('Choose a product to scrap');
  if (!Number.isFinite(qty) || !(qty > 0)) throw new Error('The quantity to scrap must be positive and finite');
  const company = scrap.company_id ?? 1;
  const owner = scrap.owner_id || null;
  const badOwner = ownerError(db, owner);
  if (badOwner) throw new Error(badOwner);
  const previousCompany = getActiveCompany();
  if (previousCompany && previousCompany !== company) throw new Error('Scrap is not accessible in this company');
  setActiveCompany(company);
  try {
    const picking = scrap.picking_id ? read(db, 'stock.picking', scrap.picking_id) : null;
    const source = scrap.location_id ?? scrapSourceLocationId(db, picking, company);
    const location = read(db, 'stock.location', source);
    if (!location || location.usage !== 'internal' || (location.company_id ?? 1) !== company) {
      throw new Error('Select an internal location in the same company');
    }
    const { lot, lotName } = resolveScrapLot(db, product, scrap, company);
    if (['lot', 'serial'].includes(product.tracking)) {
      checkTrackedLine(product, { qty, lot_name: lotName });
      if (!lot) throw new Error(`Lot ${lotName} of ${product.name} is not in stock`);
    }
    if (product.type === 'goods') {
      const available = availableAtLocation(db, product, source, lot, company, owner);
      if (available < qty - 1e-8) {
        // Without the browser's prompt nobody can answer the warning, so only an explicit answer scraps anyway.
        if (confirmInsufficient === undefined && typeof confirm !== 'function') {
          throw new Error(`Only ${available} ${product.name} in stock at ${location.complete_name || location.name}`);
        }
        const ok = confirmInsufficient ?? confirm(insufficientScrapMessage(product, qty, available, location));
        if (!ok) return db;
      }
    }
    let next = db;
    let destId = scrap.scrap_location_id ?? scrapLocationId(next, company);
    if (scrap.scrap_location_id) {
      const dest = read(next, 'stock.location', destId);
      if (!dest || dest.usage !== 'inventory' || (dest.company_id ?? 1) !== company) {
        throw new Error('Select a scrap location in the same company');
      }
    } else if (!destId) {
      const created = create(next, 'stock.location', { name: 'Scrap', usage: 'inventory', company_id: company });
      next = created.db;
      destId = created.id;
    }
    const move = create(next, 'stock.picking', {
      picking_type: 'internal',
      state: 'done',
      date_done: date,
      origin: scrap.name,
      company_id: company,
      location_id: source,
      location_dest_id: destId,
      move_ids: [{ product_id: product.id, qty, lot_name: lotName, ...(lot ? { lot_id: lot.id } : {}), ...(owner ? { owner_id: owner } : {}) }],
    });
    next = applyLots(move.db, read(move.db, 'stock.picking', move.id), -1);
    const stockLine = { location_id: source, company_id: company, lot_name: lotName, ...(lot ? { lot_id: lot.id } : {}), ...(owner ? { owner_id: owner } : {}) };
    // Goods owned by another partner leave their owner's quant with no valuation (stock_account _should_exclude_for_valuation).
    const unvalued = consigned(next, owner, company);
    const automated = product.type === 'goods' && !unvalued && !isPeriodicValuation(next, product, company);
    const out = automated
      ? deliver(next, product.id, qty, { date, reference: `Scrap ${scrap.name}: ${product.name}`, counterpart_role: 'price_difference', pickingId: move.id, stockLine })
      : null;
    const value = unvalued ? 0 : out?.value ?? round2(qty * (Number(product.lot_valuated && lot ? lot.cost : product.cost) || 0));
    next = out?.db ?? (unvalued ? moveQuantStock(next, [{ ...stockLine, product_id: product.id, qty }], -1) : moveValued(next, [{ product_id: product.id, qty }], -1, { stockLine, pickingId: move.id }));
    const moveId = out ? next.records['stock.valuation.layer'].at(-1).move_id ?? null : null;
    next = write(next, 'stock.scrap', scrap.id, {
      state: 'done',
      date_done: date,
      scrap_value: value,
      move_id: moveId,
      location_id: source,
      scrap_location_id: destId,
      lot_id: lot?.id ?? null,
      lot_name: lotName,
      picking_id: scrap.picking_id ?? move.id,
      scrap_picking_id: move.id,
    });
    // Stock scrapped from under a reservation is given back by its holders, the transfer it was scrapped from first
    // (Odoo's scrap is a move of that transfer).
    next = freeTakenReservations(db, next, { company, first: scrap.picking_id ?? null });
    if (scrap.should_replenish) {
      const whId = locationWarehouseId(next, read(next, 'stock.location', source)) ?? mainWarehouse(next, company)?.id;
      const wh = whId ? read(next, 'stock.warehouse', whId) : null;
      const whStock = wh?.lot_stock_id ?? defaultStockLocationId(next, company);
      if (whStock && whStock !== source) {
        next = create(next, 'stock.picking', {
          company_id: company,
          picking_type: 'internal',
          state: 'draft',
          origin: scrap.name,
          location_id: whStock,
          location_dest_id: source,
          move_ids: [{ product_id: product.id, qty }],
        }).db;
      }
    }
    return next;
  } finally {
    setActiveCompany(previousCompany);
  }
}

/** Create a draft scrap prefilled from a ready or done transfer and navigate to it. */
export function openPickingScrap(db, picking) {
  if (!['ready', 'done'].includes(picking.state)) throw new Error('Only ready or done transfers can be scrapped');
  const company = picking.company_id ?? getActiveCompany() ?? 1;
  const line = (picking.move_ids ?? [])[0] ?? null;
  const product = line?.product_id ? read(db, 'product', line.product_id) : null;
  const tracked = product && ['lot', 'serial'].includes(product.tracking);
  const lotName = tracked ? (line.lot_name || '') : '';
  const lotId = tracked ? (line.lot_id ?? lotByName(db, product.id, lotName, company)?.id ?? null) : null;
  const scrapLocId = scrapLocationId(db, company);
  const res = create(db, 'stock.scrap', {
    company_id: company,
    picking_id: picking.id,
    origin: picking.name,
    location_id: scrapSourceLocationId(db, picking, company, line),
    ...(scrapLocId ? { scrap_location_id: scrapLocId } : {}),
    ...(line?.product_id ? { product_id: line.product_id, scrap_qty: Number(line.qty) || 1, lot_name: lotName, lot_id: lotId } : {}),
  });
  return { db: res.db, go: `#/inventory/scrap/${res.id}` };
}

const IMMUTABLE_DONE_KEYS = [
  'name', 'state', 'company_id', 'product_id', 'scrap_qty', 'lot_id', 'lot_name', 'owner_id', 'location_id',
  'scrap_location_id', 'origin', 'picking_id', 'scrap_picking_id', 'production_id', 'reason',
  'scrap_reason_tag_ids', 'should_replenish', 'scrap_value', 'move_id', 'date_done',
];

export const scrapModels = {
  'stock.scrap.reason.tag': {
    label: 'Scrap Reason Tags',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      sequence: { type: 'integer', label: 'Sequence' },
      color: { type: 'integer', label: 'Color' },
    },
    defaults: () => ({ sequence: 10, color: 0 }),
    list: ['name', 'sequence', 'color'],
    form: { title: 'name', groups: [['sequence', 'color']] },
  },

  'stock.scrap': {
    label: 'Scrap Orders',
    fields: {
      name: { type: 'char', label: 'Reference', readonly: true },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
      scrap_qty: { type: 'float', label: 'Quantity', suffix: (r, db) => stockUnitName(db, r?.product_id) },
      lot_id: {
        type: 'many2one',
        relation: 'stock.lot',
        label: 'Lot/Serial Number',
        domain: (l, r) => (!r?.product_id || l.product_id === r.product_id) && (l.company_id ?? 1) === (r?.company_id ?? 1),
        hideWhen: (r, db) => !['lot', 'serial'].includes(read(db, 'product', r?.product_id)?.tracking),
      },
      lot_name: {
        type: 'char',
        label: 'Lot/Serial Number',
        hideWhen: (r, db) => !['lot', 'serial'].includes(read(db, 'product', r?.product_id)?.tracking),
      },
      // Odoo stock.scrap owner_id (Consignment): whose stock the scrap takes; without one, only stock without an owner.
      owner_id: { type: 'many2one', relation: 'res.partner', label: 'Owner', hideWhen: (r, db) => !consignmentOn(db) && !r?.owner_id },
      location_id: {
        type: 'many2one',
        relation: 'stock.location',
        label: 'Source Location',
        domain: (l, r) => l.usage === 'internal' && (l.company_id ?? 1) === (r?.company_id ?? 1),
      },
      scrap_location_id: {
        type: 'many2one',
        relation: 'stock.location',
        label: 'Scrap Location',
        domain: (l, r) => l.usage === 'inventory' && (l.company_id ?? 1) === (r?.company_id ?? 1),
      },
      origin: { type: 'char', label: 'Source Document' },
      picking_id: { type: 'many2one', relation: 'stock.picking', label: 'Transfer' },
      scrap_picking_id: { type: 'many2one', relation: 'stock.picking', label: 'Scrap Movement', readonly: true },
      production_id: { type: 'many2one', relation: 'mrp.production', label: 'Manufacturing Order' },
      scrap_reason_tag_ids: { type: 'many2many', relation: 'stock.scrap.reason.tag', label: 'Scrap Reason', widget: 'many2many_tags' },
      reason: { type: 'char', label: 'Legacy Reason', readonly: true, hideWhen: (r) => !r?.reason },
      should_replenish: { type: 'boolean', label: 'Replenish Quantities' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true },
      scrap_value: { type: 'monetary', label: 'Value', readonly: true },
      move_id: { type: 'many2one', relation: 'account.move', label: 'Journal Entry', readonly: true },
      date_done: { type: 'date', label: 'Date', readonly: true },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['done', 'Done']] },
    },
    defaults: (id) => ({ name: `SP/${pad(id)}`, scrap_qty: 1, state: 'draft', scrap_reason_tag_ids: [], should_replenish: false }),
    prepareCreate: (db, vals = {}) => {
      const company = vals.company_id ?? getActiveCompany() ?? 1;
      let next = db;
      let scrapLocId = vals.scrap_location_id;
      if (scrapLocId === undefined) {
        scrapLocId = scrapLocationId(next, company);
        if (!scrapLocId) {
          const created = create(next, 'stock.location', { name: 'Scrap', usage: 'inventory', company_id: company });
          next = created.db;
          scrapLocId = created.id;
        }
      }
      return { db: next, vals: { ...vals, scrap_location_id: scrapLocId } };
    },
    createDefaults: (db, vals = {}) => {
      const company = vals.company_id ?? getActiveCompany() ?? 1;
      const picking = vals.picking_id ? read(db, 'stock.picking', vals.picking_id) : null;
      const lot = vals.lot_id ? read(db, 'stock.lot', vals.lot_id) : null;
      const byName = !vals.lot_id && vals.lot_name && vals.product_id ? lotByName(db, vals.product_id, vals.lot_name, company) : null;
      const line = scrapLine(db, picking, vals.product_id ?? picking?.move_ids?.[0]?.product_id);
      return {
        ...(vals.location_id === undefined ? { location_id: scrapSourceLocationId(db, picking, company, line) } : {}),
        ...(vals.scrap_location_id === undefined ? { scrap_location_id: scrapLocationId(db, company) } : {}),
        ...(lot && vals.lot_name === undefined ? { lot_name: lot.name } : {}),
        ...(byName && vals.lot_id === undefined ? { lot_id: byName.id } : {}),
      };
    },
    onchange: (r, key, db) => {
      const company = r.company_id ?? 1;
      if (key === 'picking_id' && r.picking_id) {
        const p = read(db, 'stock.picking', r.picking_id);
        const from = scrapLine(db, p, r.product_id ?? p?.move_ids?.[0]?.product_id);
        const line = r.product_id ? null : from;
        const lot = line?.lot_name ? lotByName(db, line.product_id, line.lot_name, company) : null;
        return {
          location_id: scrapSourceLocationId(db, p, company, from ?? p?.move_ids?.[0]),
          origin: p?.name || r.origin || '',
          ...(line?.product_id ? {
            product_id: line.product_id,
            scrap_qty: Number(line.qty) || 1,
            lot_name: line.lot_name || '',
            lot_id: line.lot_id ?? lot?.id ?? null,
          } : {}),
        };
      }
      if (key === 'lot_id') {
        const lot = r.lot_id ? read(db, 'stock.lot', r.lot_id) : null;
        return { lot_name: lot?.name ?? '' };
      }
      if (key === 'lot_name') {
        const lot = r.lot_name && r.product_id ? lotByName(db, r.product_id, r.lot_name, company) : null;
        return { lot_id: lot?.id ?? null };
      }
      if (key === 'product_id') {
        const p = r.picking_id ? read(db, 'stock.picking', r.picking_id) : null;
        const line = scrapLine(db, p, r.product_id);
        if (line) {
          const lot = line.lot_name ? lotByName(db, r.product_id, line.lot_name, company) : null;
          return { location_id: scrapSourceLocationId(db, p, company, line), scrap_qty: Number(line.qty) || 1, lot_name: line.lot_name || '', lot_id: line.lot_id ?? lot?.id ?? null };
        }
        return { lot_id: null, lot_name: '' };
      }
      return {};
    },
    protectDelete: (db, r) => (r.state === 'done' ? 'Completed scrap orders cannot be deleted' : null),
    guard: (db, before, r) => (before?.state === 'done'
      && IMMUTABLE_DONE_KEYS.some((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(r[key] ?? null))
      ? 'Completed scrap orders cannot be changed' : ownerError(db, r?.owner_id)),
    groupBys: ['product_id', 'state'],
    kanban: { title: 'name', lines: ['product_id', 'scrap_qty', 'scrap_reason_tag_ids'], badge: 'state' },
    list: ['date_done', 'name', 'product_id', 'scrap_qty', 'scrap_value', 'origin', 'state'],
    form: {
      statusbar: 'state',
      lockedWhen: (r) => r.state === 'done',
      buttons: [{ label: 'Validate', primary: true, when: (r) => r.state === 'draft', run: (db, r) => ({ db: validateScrap(db, r) }) }],
      title: 'name',
      groups: [
        ['product_id', 'scrap_qty', 'lot_id', 'owner_id', 'location_id', 'scrap_location_id', 'scrap_reason_tag_ids', 'reason', 'should_replenish'],
        ['origin', 'picking_id', 'scrap_picking_id', 'production_id', 'company_id', 'scrap_value', 'move_id', 'date_done'],
      ],
      chatter: true,
    },
  },
};

/** Add the Scraps smart button to `stock.picking` (shown when the transfer has scraps). */
export function extendPickingForScrap(base) {
  return {
    ...base,
    form: {
      ...base.form,
      smart: [
        ...(base.form.smart ?? []),
        {
          label: 'Scraps',
          model: 'stock.scrap',
          field: 'picking_id',
          target: 'inventory/scrap',
          when: (r, db) => Boolean(r?.id) && (db.records['stock.scrap'] ?? []).some((s) => s.picking_id === r.id),
        },
      ],
    },
  };
}
