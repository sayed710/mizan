import { create, getActiveCompany, read } from '../orm.js';
import { pad } from './common.js';
import { moveQuantStock, transferQuants } from './quant.js';
import { arrivalOrder } from './location-strategy.js';
import { arrivedWith, heldQty, reserveArrivals, validatePicking } from './picking.js';

const roundQty = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;

/** Active (positive-quantity) quants sitting in `packageId`. */
export function packageQuants(db, packageId) {
  if (!packageId) return [];
  return (db.records['stock.quant'] ?? []).filter(
    (q) => q.package_id === packageId && (Number(q.quantity) || 0) > 1e-8,
  );
}

/** Whether a package may receive new goods: no stock, and no old free-text contents that stock would hide. */
export const isEmptyPackage = (db, pkg) => !packageQuants(db, pkg.id).length && !(pkg.content ?? []).some((l) => l.product_id);

/** Current internal location of a stocked package, or null when empty. */
export function packageLocationId(db, pkg) {
  const qs = packageQuants(db, pkg?.id);
  return qs.length ? (qs[0].location_id ?? null) : null;
}

/** Owning company of a package, derived from its quants or package type when set. */
export function packageCompanyId(db, pkg) {
  const qs = packageQuants(db, pkg?.id);
  if (qs.length) return qs[0].company_id ?? pkg?.company_id ?? 1;
  if (pkg?.package_type_id) {
    const ptype = read(db, 'stock.package.type', pkg.package_type_id);
    if (ptype) return ptype.company_id ?? pkg?.company_id ?? 1;
  }
  return pkg?.company_id ?? 1;
}

/** Return merged [{ product_id, qty }] contents for a package. */
export function packageContents(db, packageId) {
  const pkg = read(db, 'stock.quant.package', packageId);
  if (!pkg) throw new Error(`Package ${packageId} not found`);
  const qs = packageQuants(db, packageId);
  const totals = new Map();
  if (qs.length) {
    for (const q of qs) {
      if (!q.product_id) continue;
      totals.set(q.product_id, (totals.get(q.product_id) || 0) + (Number(q.quantity) || 0));
    }
  } else {
    for (const line of pkg.content || []) {
      if (!line.product_id) continue;
      totals.set(line.product_id, (totals.get(line.product_id) || 0) + (Number(line.qty) || 0));
    }
  }
  return Array.from(totals, ([product_id, qty]) => ({ product_id, qty }));
}

function packageQuantLines(db, pkg) {
  return packageQuants(db, pkg?.id).map((q) => ({
    product_id: q.product_id,
    lot_id: q.lot_id || null,
    quantity: roundQty(q.quantity),
  }));
}

function packageContentDescription(db, pkg) {
  const qs = packageQuants(db, pkg?.id);
  if (qs.length) {
    return qs.map((q) => {
      const prod = read(db, 'product', q.product_id)?.name ?? `#${q.product_id}`;
      const lot = q.lot_id ? read(db, 'stock.lot', q.lot_id)?.name : null;
      return `${prod}${lot ? ` [${lot}]` : ''} (${roundQty(q.quantity)})`;
    }).join(', ');
  }
  if (pkg?.content?.length) {
    return pkg.content
      .filter((l) => l.product_id)
      .map((l) => `${read(db, 'product', l.product_id)?.name ?? `#${l.product_id}`} (${roundQty(l.qty)})`)
      .join(', ');
  }
  return '';
}

function packageBaseWeight(db, pkg) {
  const ptype = pkg?.package_type_id ? read(db, 'stock.package.type', pkg.package_type_id) : null;
  return Number(ptype?.base_weight) || 0;
}

/** Weight computed from contained quant product weights plus package type base_weight. */
export function packageWeight(db, pkg) {
  const qs = packageQuants(db, pkg?.id);
  if (!qs.length && !pkg?.package_type_id && Number(pkg?.weight) > 0) return roundQty(pkg.weight);
  const contentWeight = qs.reduce((s, q) => {
    const pw = Number(read(db, 'product', q.product_id)?.weight) || 0;
    return s + (Number(q.quantity) || 0) * pw;
  }, 0);
  return roundQty(contentWeight + packageBaseWeight(db, pkg));
}

function packageWeightWarning(db, pkg) {
  const ptype = pkg?.package_type_id ? read(db, 'stock.package.type', pkg.package_type_id) : null;
  const max = Number(ptype?.max_weight) || 0;
  if (max <= 0) return '';
  const w = packageWeight(db, pkg);
  return w > max + 1e-8 ? `Overweight: ${w} kg exceeds max weight ${max} kg` : '';
}

/** Generate the next unused package reference in `companyId` (PACK0000001 or `<sequence_code>0000001`). */
export function nextPackageName(db, companyId, packageTypeId = null) {
  const company = companyId ?? 1;
  const ptype = packageTypeId ? read(db, 'stock.package.type', packageTypeId) : null;
  const prefix = String(ptype?.sequence_code ?? '').trim() || 'PACK';
  const existing = new Set(
    (db.records['stock.quant.package'] ?? [])
      .filter((p) => (p.company_id ?? 1) === company)
      .map((p) => p.name)
      .filter(Boolean),
  );
  let maxNum = 0;
  for (const name of existing) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (/^\d+$/.test(suffix)) maxNum = Math.max(maxNum, Number(suffix));
  }
  let n = maxNum + 1;
  while (existing.has(`${prefix}${pad(n, 7)}`)) n += 1;
  return `${prefix}${pad(n, 7)}`;
}

/** Transfers in the same company that used `pkg` (as source, destination, or legacy picking_id). */
export function packagePickingIds(db, pkg) {
  if (!pkg?.id) return [];
  const company = pkg.company_id ?? 1;
  const ids = (db.records['stock.picking'] ?? [])
    .filter((p) => (p.company_id ?? 1) === company && (
      p.id === pkg.picking_id
      || (p.move_ids ?? []).some((m) => m.package_id === pkg.id || m.result_package_id === pkg.id)
    ))
    .map((p) => p.id);
  return [...new Set(ids)];
}

/** First ready outgoing/internal transfer reserving content in `pkg`, if any. */
export function reservedTransferForPackage(db, pkg) {
  if (!pkg?.id) return null;
  const company = pkg.company_id ?? 1;
  return (db.records['stock.picking'] ?? []).find((p) => (
    (p.company_id ?? 1) === company
    && ['outgoing', 'internal'].includes(p.picking_type)
    && ['waiting', 'ready'].includes(p.state)
    && (p.move_ids ?? []).some((m) => m.package_id === pkg.id && heldQty(p, m) > 0)
  )) ?? null;
}

function assertPackageCompanyAccess(pkg) {
  const active = getActiveCompany();
  if (active && active !== (pkg.company_id ?? 1)) throw new Error('Package is not accessible in this company');
}

/** Unpack all contents of `pkg` into loose stock at the same location. */
export function unpackPackage(db, pkg) {
  assertPackageCompanyAccess(pkg);
  const qs = packageQuants(db, pkg.id);
  const blocker = reservedTransferForPackage(db, pkg);
  if (blocker) throw new Error(`Package ${pkg.name} has reserved stock for transfer ${blocker.name}`);
  if (!qs.length) return db;
  const company = pkg.company_id ?? 1;
  let next = db;
  for (const q of qs) {
    const locId = q.location_id;
    const lotId = q.lot_id || null;
    const qty = Number(q.quantity) || 0;
    next = moveQuantStock(next, [{ product_id: q.product_id, location_id: locId, lot_id: lotId, package_id: pkg.id, company_id: q.company_id ?? company, qty }], -1);
    next = moveQuantStock(next, [{ product_id: q.product_id, location_id: locId, lot_id: lotId, package_id: null, company_id: q.company_id ?? company, qty, arrival_order: arrivalOrder(q) }], 1);
  }
  return next;
}

/** Create and validate an internal transfer moving the whole `pkg` to `locationDestId`. */
export function movePackage(db, pkg, locationDestId) {
  assertPackageCompanyAccess(pkg);
  const qs = packageQuants(db, pkg.id);
  if (!qs.length) throw new Error('Cannot move an empty package');
  const blocker = reservedTransferForPackage(db, pkg);
  if (blocker) throw new Error(`Package ${pkg.name} has reserved stock for transfer ${blocker.name}`);
  const company = pkg.company_id ?? 1;
  const dest = read(db, 'stock.location', locationDestId);
  if (!dest || dest.usage !== 'internal' || (dest.company_id ?? 1) !== company) {
    throw new Error('Select an internal location in the same company');
  }
  const srcLocId = qs[0].location_id;
  if (srcLocId === dest.id) throw new Error('The package is already in this location');
  const move_ids = qs.map((q) => {
    const lot = q.lot_id ? read(db, 'stock.lot', q.lot_id) : null;
    return {
      product_id: q.product_id,
      qty: q.quantity,
      quantity: q.quantity,
      lot_id: q.lot_id || null,
      lot_name: lot?.name || '',
      package_id: pkg.id,
      result_package_id: pkg.id,
    };
  });
  const created = create(db, 'stock.picking', {
    company_id: company,
    picking_type: 'internal',
    location_id: srcLocId,
    location_dest_id: dest.id,
    origin: `Move ${pkg.name}`,
    state: 'ready',
    move_ids,
  });
  const picking = read(created.db, 'stock.picking', created.id);
  const { db: moved } = validatePicking(created.db, picking, {
    apply: (d, p) => transferQuants(d, p),
  });
  return reserveArrivals(moved, company, arrivedWith(picking, move_ids));
}

const movePackageWizard = (db, pkg) => {
  const company = pkg.company_id ?? 1;
  return {
    title: 'Move Package',
    fields: [
      {
        name: 'location_dest_id',
        type: 'many2one',
        relation: 'stock.location',
        label: 'Destination Location',
        required: true,
        domain: (loc) => loc.usage === 'internal' && (loc.company_id ?? 1) === company,
      },
    ],
    defaults: () => ({ location_dest_id: null }),
  };
};

export const packageModels = {
  'stock.package.type': {
    label: 'Package Types',
    fields: {
      name: { type: 'char', label: 'Package Type', required: true },
      sequence: { type: 'integer', label: 'Sequence' },
      sequence_code: { type: 'char', label: 'Sequence Prefix' },
      height: { type: 'float', label: 'Height (cm)' },
      width: { type: 'float', label: 'Width (cm)' },
      packaging_length: { type: 'float', label: 'Length (cm)' },
      base_weight: { type: 'float', label: 'Weight (kg)' },
      max_weight: { type: 'float', label: 'Max Weight (kg)' },
      barcode: { type: 'char', label: 'Barcode' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
    },
    defaults: () => ({
      name: '',
      sequence: 10,
      sequence_code: '',
      height: 0,
      width: 0,
      packaging_length: 0,
      base_weight: 0,
      max_weight: 0,
      barcode: '',
    }),
    list: ['sequence', 'name', 'sequence_code', 'base_weight', 'max_weight', 'barcode'],
    form: {
      title: 'name',
      groups: [
        ['name', 'sequence', 'sequence_code', 'barcode', 'company_id'],
        ['height', 'width', 'packaging_length', 'base_weight', 'max_weight'],
      ],
    },
  },
  'stock.quant.package': {
    label: 'Packages',
    fields: {
      name: { type: 'char', label: 'Package Reference', required: true },
      package_type_id: { type: 'many2one', relation: 'stock.package.type', label: 'Package Type' },
      route_id: { type: 'many2one', relation: 'stock.route', label: 'Route' },
      location_id: { type: 'many2one', relation: 'stock.location', label: 'Location', readonly: true, compute: (r, db) => packageLocationId(db, r) },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true, compute: (r, db) => packageCompanyId(db, r) },
      shipping_weight: { type: 'float', label: 'Shipping Weight (kg)' },
      weight: { type: 'float', label: 'Weight (kg)', readonly: true, compute: (r, db) => packageWeight(db, r) },
      weight_warning: { type: 'char', label: 'Weight Warning', readonly: true, compute: (r, db) => packageWeightWarning(db, r) },
      content_description: { type: 'char', label: 'Contents', readonly: true, compute: (r, db) => packageContentDescription(db, r) },
      quant_ids: {
        type: 'one2many',
        label: 'Contents',
        readonly: true,
        compute: (r, db) => packageQuantLines(db, r),
        fields: {
          product_id: { type: 'many2one', relation: 'product', label: 'Product' },
          lot_id: { type: 'many2one', relation: 'stock.lot', label: 'Lot/Serial Number' },
          quantity: { type: 'float', label: 'Quantity' },
        },
      },
      package_type: {
        type: 'selection',
        label: 'Legacy Package Type',
        readonly: true,
        options: [
          ['box', 'Box'],
          ['pallet', 'Pallet'],
          ['crate', 'Crate'],
        ],
      },
      picking_id: { type: 'many2one', relation: 'stock.picking', label: 'Transfer', readonly: true },
      content: {
        type: 'one2many',
        label: 'Legacy Content',
        readonly: true,
        fields: {
          product_id: { type: 'many2one', relation: 'product', label: 'Product' },
          qty: { type: 'float', label: 'Quantity' },
        },
      },
    },
    defaults: () => ({
      name: '',
      package_type_id: null,
      route_id: null,
      shipping_weight: null,
      content: [],
      picking_id: null,
    }),
    createDefaults: (db, vals = {}) => {
      const company = vals.company_id ?? getActiveCompany() ?? 1;
      return {
        company_id: company,
        name: vals.name || nextPackageName(db, company, vals.package_type_id ?? null),
        ...(vals.weight != null ? { weight: vals.weight } : {}),
      };
    },
    prepareCreate: (db, vals) => {
      const { quant_ids: _q, location_id: _l, content_description: _cd, weight_warning: _ww, ...rest } = vals;
      return { db, vals: rest };
    },
    prepareWrite: (db, vals) => {
      const { quant_ids: _q, location_id: _l, content_description: _cd, weight_warning: _ww, ...rest } = vals;
      return { db, vals: rest };
    },
    guard: (db, before, after) => {
      const company = after.company_id ?? 1;
      if (after.package_type_id) {
        const ptype = read(db, 'stock.package.type', after.package_type_id);
        if (ptype && (ptype.company_id ?? 1) !== company) {
          return 'Package type must belong to the same company';
        }
      }
      const dup = (db.records['stock.quant.package'] ?? []).some(
        (p) => p.id !== after.id && (p.company_id ?? 1) === company && p.name === after.name,
      );
      if (dup) return 'Package reference must be unique per company';
      if (before) {
        const stored = (r, key) => JSON.stringify(r[key]?.length === 0 ? null : r[key] ?? null);
        if (['package_type', 'picking_id', 'content', 'weight'].some((key) => stored(before, key) !== stored(after, key))) return 'Legacy package fields cannot be edited';
      }
      return null;
    },
    protectDelete: (db, r) => (
      packageQuants(db, r.id).length ? 'Cannot delete a package that contains stock' : null
    ),
    kanban: { title: 'name', lines: ['package_type_id', 'location_id', 'weight'], badge: 'package_type_id' },
    list: ['name', 'package_type_id', 'location_id', 'content_description', 'weight', 'shipping_weight', 'company_id'],
    form: {
      title: 'name',
      groups: [
        ['package_type_id', 'location_id', 'company_id', 'route_id'],
        ['weight', 'shipping_weight', 'weight_warning'],
      ],
      tabs: [{ label: 'Contents', fields: ['quant_ids'] }],
      smart: [
        {
          label: 'Transfers',
          model: 'stock.picking',
          target: 'inventory/transfers',
          field: 'id',
          ids: (db, r) => packagePickingIds(db, r),
        },
      ],
      buttons: [
        {
          label: 'Unpack',
          when: (r, db) => packageQuants(db, r?.id).length > 0,
          run: (db, r) => ({ db: unpackPackage(db, r) }),
        },
        {
          label: 'Move',
          wizard: movePackageWizard,
          run: (db, r, values) => ({ db: movePackage(db, r, values?.location_dest_id) }),
        },
        { label: 'Print', run: (db, r) => ({ db, go: `#/print/stock.quant.package/${r.id}` }) },
      ],
      chatter: true,
    },
  },
};
