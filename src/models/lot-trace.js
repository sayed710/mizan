// Lot traceability (Odoo stock.traceability.report): oldest-first upstream and downstream history on the lot form.
// Extends lot-expiry.js stock.lot.
import { read } from '../orm.js';
import { lotExpiryModels } from './lot-expiry.js';
import { defaultStockLocationId } from './stock-location.js';
import { lineDestination } from './putaway.js';
import { moProductionLocation } from './production-location.js';
import { lotRecallButton } from './lot-recall.js';

const matchesLot = (lot, item) => item?.product_id === lot.product_id
  && (item.lot_id === lot.id || (Boolean(item.lot_name) && item.lot_name === lot.name));

function locationLabel(db, id) {
  const loc = id ? read(db, 'stock.location', id) : null;
  return loc?.complete_name ?? loc?.name ?? '';
}

function findLot(db, productId, company, item) {
  const lots = db.records['stock.lot'] ?? [];
  if (item.lot_id) return lots.find((l) => l.id === item.lot_id) ?? null;
  if (!item.lot_name) return null;
  return lots.find((l) => l.product_id === productId && (l.company_id ?? 1) === company && l.name === item.lot_name) ?? null;
}

/**
 * Pure traceability history for `lotId`: done transfers, manufacturing orders (consumed / produced) and scraps,
 * sorted oldest first with upstream component origins and downstream finished lots where Mizan stores lots on them.
 */
export function lotTraceability(db, lotId) {
  if (!lotId) return [];
  const root = read(db, 'stock.lot', lotId);
  if (!root) return [];
  const company = root.company_id ?? 1;
  const pickings = (db.records['stock.picking'] ?? []).filter((p) => p.state === 'done' && (p.company_id ?? 1) === company);
  const scraps = (db.records['stock.scrap'] ?? []).filter((s) => s.state === 'done' && (s.company_id ?? 1) === company);
  const mos = (db.records['mrp.production'] ?? []).filter((mo) => mo.state === 'done' && (mo.company_id ?? 1) === company);
  const scrapPickingIds = new Set(scraps.map((s) => s.scrap_picking_id).filter(Boolean));
  // Each order's own production location (Odoo `production_location_id`).
  const prodLocName = (mo) => {
    const prodLoc = moProductionLocation(db, mo);
    return prodLoc ? (prodLoc.complete_name ?? prodLoc.name) : 'Production';
  };
  const stockLocName = locationLabel(db, defaultStockLocationId(db, company)) || 'Stock';

  const walk = (lot, scope, depth, visited) => {
    if (!lot || visited.has(lot.id)) return [];
    const seen = new Set(visited);
    seen.add(lot.id);
    const out = [];

    for (const p of pickings) {
      if (scrapPickingIds.has(p.id)) continue;
      if (scope === 'upstream' && !['incoming', 'internal'].includes(p.picking_type)) continue;
      if (scope === 'downstream' && !['outgoing', 'internal'].includes(p.picking_type)) continue;
      const phase = p.picking_type === 'incoming' ? 0 : p.picking_type === 'internal' ? 1 : 2;
      const partner = p.partner_id ? (read(db, 'res.partner', p.partner_id)?.name ?? '') : '';
      const date = p.date_done || p.scheduled_date || '';
      const document = p.name || p.origin || '';
      for (const m of p.move_ids ?? []) {
        if (!matchesLot(lot, m)) continue;
        const from = locationLabel(db, m.location_id ?? p.location_id);
        const to = locationLabel(db, lineDestination(p, m));
        out.push({ date, document, from, to, quantity: Number(m.quantity ?? m.qty) || 0, partner, _depth: depth, _phase: phase, _id: p.id });
      }
    }

    for (const mo of mos) {
      const date = mo.date_finished || mo.date_start || '';
      const document = mo.name || '';
      if (scope !== 'downstream' && matchesLot(lot, { product_id: mo.product_id, lot_id: mo.lot_id, lot_name: mo.lot_name })) {
        for (const raw of mo.move_raw ?? []) {
          const compLot = findLot(db, raw.product_id, company, raw);
          if (compLot) out.push(...walk(compLot, 'upstream', depth - 1, seen));
        }
        out.push({
          date, document, from: prodLocName(mo), to: stockLocName,
          quantity: Number(mo.qty_producing ?? mo.product_qty) || 0, partner: '',
          _depth: depth, _phase: 0, _id: mo.id,
        });
      }
      if (scope !== 'upstream') {
        const consumed = (mo.move_raw ?? []).filter((raw) => matchesLot(lot, raw));
        for (const raw of consumed) {
          out.push({
            date, document, from: stockLocName, to: prodLocName(mo),
            quantity: Number(raw.consumed ?? raw.to_consume) || 0, partner: '',
            _depth: depth, _phase: 2, _id: mo.id,
          });
        }
        if (consumed.length) {
          const finLot = findLot(db, mo.product_id, company, { lot_id: mo.lot_id, lot_name: mo.lot_name });
          if (finLot) out.push(...walk(finLot, 'downstream', depth + 1, seen));
        }
      }
    }

    if (scope !== 'upstream') {
      for (const s of scraps) {
        if (!matchesLot(lot, s)) continue;
        const sp = s.scrap_picking_id ? read(db, 'stock.picking', s.scrap_picking_id) : null;
        out.push({
          date: s.date_done || '',
          document: s.name || '',
          from: locationLabel(db, s.location_id ?? sp?.location_id),
          to: locationLabel(db, s.scrap_location_id ?? sp?.location_dest_id) || 'Scrap',
          quantity: Number(s.scrap_qty) || 0,
          partner: '',
          _depth: depth,
          _phase: 2,
          _id: s.scrap_picking_id ?? s.id,
        });
      }
    }
    return out;
  };

  return walk(root, 'all', 0, new Set())
    .sort((a, b) => (a.date || '').localeCompare(b.date || '') || a._depth - b._depth || a._phase - b._phase || a._id - b._id)
    .map(({ _depth, _phase, _id, ...row }) => row);
}

export const lotTraceModels = {
  get 'stock.lot'() {
    const base = lotExpiryModels['stock.lot'];
    return {
      ...base,
      fields: {
        ...base.fields,
        traceability_lines: {
          type: 'one2many',
          label: 'Traceability',
          readonly: true,
          lazy: true,
          fields: {
            date: { type: 'date', label: 'Date', readonly: true },
            document: { type: 'char', label: 'Document', readonly: true },
            from: { type: 'char', label: 'From', readonly: true },
            to: { type: 'char', label: 'To', readonly: true },
            quantity: { type: 'float', label: 'Quantity', readonly: true },
            partner: { type: 'char', label: 'Partner', readonly: true },
          },
          compute: (r, db) => lotTraceability(db, r.id),
        },
      },
      form: {
        ...base.form,
        tabs: [...(base.form.tabs ?? []), { label: 'Traceability', fields: ['traceability_lines'], readonly: true }],
        // Odoo 20: Transfers button > select the delivery lines > Actions > Send email (the product recall template).
        buttons: [...(base.form.buttons ?? []), lotRecallButton],
      },
    };
  },
};
