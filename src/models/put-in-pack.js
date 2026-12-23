import { create, getActiveCompany, read, write } from '../orm.js';
import { inventoryFeature } from './inventory-features.js';
import { lineDestination } from './putaway.js';
import { effectivePickingType } from './stock-location.js';
import { packageLabelLink } from './stock-print.js';
import {
  isContainerPackage, isEmptyPackageTree, outermostAncestorId, packageLocationId,
} from './package-tree.js';
import {
  freeUnusedContainers, pickingShippingMetric, plannedPackagesFromMoves,
  removeFromPackage, transferPackageIds,
} from './package-ops.js';

const roundQty = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;
const MAX_SPLIT_PACKAGES = 1000;
const isEntered = (l) => l.quantity != null && l.quantity !== '';
const hasExplicitDone = (l) => isEntered(l) && Number(l.quantity) > 1e-8;

/** Compute shipping weight of a transfer from its unpacked lines and outermost packages. */
export const pickingShippingWeight = (db, picking) => pickingShippingMetric(db, picking, 'weight');

/** Compute shipping volume (m3) of a transfer from its unpacked lines and outermost packages. */
export const pickingShippingVolume = (db, picking) => pickingShippingMetric(db, picking, 'volume');

function looseLinesToPack(moves) {
  const unpacked = moves.filter((m) => !m.result_package_id);
  const anyExplicit = unpacked.some(hasExplicitDone);
  return { unpacked, anyExplicit, toPack: anyExplicit ? unpacked.filter(hasExplicitDone) : unpacked.filter((m) => !isEntered(m)) };
}

function isEligibleDestPackage(db, picking, pkg) {
  const company = picking.company_id ?? 1;
  if (!pkg || (pkg.company_id ?? 1) !== company) return false;
  if (isEmptyPackageTree(db, pkg)) return true;
  if (transferPackageIds(db, picking).includes(pkg.id)) return true;
  const destLocs = new Set([picking.location_dest_id, ...(picking.move_ids ?? []).map((m) => m.location_dest_id)].filter(Boolean));
  return isContainerPackage(db, pkg.id) && destLocs.has(packageLocationId(db, pkg));
}

function resolveOrCreateDestPkg(db, picking, company, package_id, package_type_id) {
  if (!package_id) {
    const created = create(db, 'stock.quant.package', { company_id: company, ...(package_type_id ? { package_type_id } : {}) });
    return { db: created.db, id: created.id };
  }
  const pkg = read(db, 'stock.quant.package', package_id);
  if (!pkg || (pkg.company_id ?? 1) !== company) throw new Error('Package must belong to the same company');
  if (!isEligibleDestPackage(db, picking, pkg)) {
    throw new Error('Select an empty package or one already used as destination by this transfer');
  }
  return { db, id: package_id };
}

function packIntoContainer(db, picking, { package_type_id = null, package_id = null }) {
  const company = picking.company_id ?? 1;
  const moves = picking.move_ids ?? [];
  const hasExplicit = moves.some(hasExplicitDone);
  const targets = hasExplicit ? moves.filter(hasExplicitDone) : moves.filter((m) => !isEntered(m));
  if (!targets.length) throw new Error('Enter the done quantities to pack');
  const scopeIds = new Set(plannedPackagesFromMoves(db, moves));
  const resolved = resolveOrCreateDestPkg(db, picking, company, package_id, package_type_id);
  let next = resolved.db;
  const outerIds = new Set(targets.map((m) => outermostAncestorId(next, m.result_package_id, 'package_dest_id')).filter(Boolean));
  for (const oid of outerIds) {
    if (oid !== resolved.id) next = write(next, 'stock.quant.package', oid, { package_dest_id: resolved.id });
  }
  return freeUnusedContainers(next, scopeIds);
}

function splitLineByPackageSize(db, line, { anyExplicit, package_size, package_id, company, package_type_id, restLine }) {
  const demand = Number(line.qty) || 0;
  const packQty = anyExplicit ? (Number(line.quantity) || 0) : demand;
  const size = roundQty(package_size);
  if (!(size > 0) || size > packQty + 1e-8) {
    throw new Error('Package size must be greater than zero and not exceed the initial quantity.');
  }
  if (!package_id && packQty / size > MAX_SPLIT_PACKAGES) throw new Error('This package size makes more than 1,000 packages. Choose a larger one.');
  let next = db;
  const out = [];
  if (package_id) {
    const chunk = Math.min(size, packQty);
    out.push({ ...line, qty: roundQty(chunk), quantity: roundQty(chunk), result_package_id: package_id });
    if (packQty - chunk > 1e-8) {
      const { result_package_id: _rp, ...loose } = line;
      out.push({ ...loose, qty: roundQty(packQty - chunk), quantity: anyExplicit ? roundQty(packQty - chunk) : line.quantity });
    }
  } else {
    let left = packQty;
    while (left > 1e-8) {
      const chunk = Math.min(size, left);
      const created = create(next, 'stock.quant.package', { company_id: company, ...(package_type_id ? { package_type_id } : {}) });
      next = created.db;
      out.push({ ...line, qty: roundQty(chunk), quantity: roundQty(chunk), result_package_id: created.id });
      left = roundQty(left - chunk);
    }
  }
  if (anyExplicit && demand - packQty > 1e-8) out.push({ ...restLine, qty: roundQty(demand - packQty), quantity: 0 });
  return { db: next, lines: out };
}

/** Where the loose lines Put in Pack would pack are going, each place once, in line order. */
export function packDestinations(picking) {
  const { unpacked, toPack } = looseLinesToPack(picking?.move_ids ?? []);
  return unpacked.length ? [...new Set(toPack.map((m) => lineDestination(picking, m)).filter(Boolean))] : [];
}

/**
 * Pack loose move lines (or place already-packed packages into a container) of `picking`. Lines going to different
 * places cannot share a package: `location_dest_id` (Odoo's stock.package.destination wizard) sends them all to the
 * one chosen among their destinations first.
 */
export function putInPack(db, picking, { package_type_id = null, package_id = null, package_size = null, location_dest_id = null } = {}) {
  if (location_dest_id) {
    const places = packDestinations(picking);
    if (places.length > 1) {
      if (!places.includes(location_dest_id)) throw new Error('Choose one of the destinations of the products to pack');
      const { toPack } = looseLinesToPack(picking.move_ids ?? []);
      const moving = new Set(toPack);
      picking = { ...picking, move_ids: picking.move_ids.map((m) => (moving.has(m) ? { ...m, location_dest_id } : m)) };
    }
  }
  const company = picking.company_id ?? 1;
  const active = getActiveCompany();
  if (active && active !== company) throw new Error('Transfer is not accessible in this company');
  if (['done', 'cancel'].includes(picking.state)) throw new Error('Cannot pack a done or cancelled transfer');
  const moves = picking.move_ids ?? [];
  if (!moves.length) throw new Error('Cannot pack a transfer with no lines');
  if (package_type_id) {
    const ptype = read(db, 'stock.package.type', package_type_id);
    if (!ptype || (ptype.company_id ?? 1) !== company) throw new Error('Package type must belong to the same company');
  }
  const { unpacked, anyExplicit, toPack } = looseLinesToPack(moves);
  if (!unpacked.length) return packIntoContainer(db, picking, { package_type_id, package_id });
  if (!toPack.length) throw new Error('Enter the done quantities to pack');

  let nextDb = db;
  let destPkgId = package_id || null;
  const useSplit = toPack.length === 1 && package_size != null && package_size !== '';
  if (destPkgId) {
    destPkgId = resolveOrCreateDestPkg(nextDb, picking, company, destPkgId, package_type_id).id;
  } else if (!useSplit) {
    const created = create(nextDb, 'stock.quant.package', { company_id: company, ...(package_type_id ? { package_type_id } : {}) });
    nextDb = created.db;
    destPkgId = created.id;
  }

  const nextMoves = [];
  for (const m of moves) {
    if (m.result_package_id) { nextMoves.push(m); continue; }
    const { result_package_id: _rp, ...restLine } = m;
    if (anyExplicit && !hasExplicitDone(m)) { nextMoves.push(m); continue; }
    if (!anyExplicit && isEntered(m)) { nextMoves.push(m); continue; }
    if (useSplit && m === toPack[0]) {
      const split = splitLineByPackageSize(nextDb, m, { anyExplicit, package_size, package_id: destPkgId, company, package_type_id, restLine });
      nextDb = split.db;
      nextMoves.push(...split.lines);
      continue;
    }
    const demand = Number(m.qty) || 0;
    const done = anyExplicit ? (Number(m.quantity) || 0) : demand;
    if (anyExplicit && done < demand - 1e-8) {
      nextMoves.push({ ...m, qty: roundQty(done), quantity: roundQty(done), result_package_id: destPkgId });
      nextMoves.push({ ...restLine, qty: roundQty(demand - done), quantity: 0 });
    } else {
      nextMoves.push({ ...m, quantity: roundQty(done), result_package_id: destPkgId });
    }
  }
  return write(nextDb, 'stock.picking', picking.id, { move_ids: nextMoves });
}

const putInPackWizard = (db, picking) => {
  const company = picking.company_id ?? 1;
  const { unpacked, anyExplicit, toPack } = looseLinesToPack(picking.move_ids ?? []);
  const single = unpacked.length > 0 && toPack.length === 1 ? toPack[0] : null;
  const defSize = single ? (anyExplicit ? (Number(single.quantity) || 0) : (Number(single.qty) || 0)) : null;
  // Odoo asks first where products going to different places should all go (stock.package.destination).
  const places = packDestinations(picking);
  const destination = places.length > 1 ? [
    { name: 'destination_warning', type: 'alerts', label: 'Choose destination location', default: [{ code: 'destinations', level: 'warning', message: 'You are trying to put products going to different locations into the same package' }] },
    { name: 'location_dest_id', type: 'many2one', relation: 'stock.location', label: 'Where do you want to send the products?', required: true, default: places[0], domain: (loc) => places.includes(loc.id) },
  ] : [];
  return {
    title: 'Put in Pack',
    fields: [
      ...destination,
      { name: 'package_type_id', type: 'many2one', relation: 'stock.package.type', label: 'Package Type', domain: (pt) => (pt.company_id ?? 1) === company },
      { name: 'package_id', type: 'many2one', relation: 'stock.quant.package', label: 'Destination Package', domain: (pkg) => isEligibleDestPackage(db, picking, pkg) },
      ...(single ? [{ name: 'package_size', type: 'float', label: 'Package Size', default: defSize }] : []),
    ],
    defaults: () => ({ package_type_id: null, package_id: null, ...(places.length > 1 ? { location_dest_id: places[0] } : {}), ...(single ? { package_size: defSize } : {}) }),
  };
};

/** The packages Put in Pack filled with loose lines: those its lines now go into that they did not before. */
function packedPackageIds(before, after, values) {
  if (!(before.move_ids ?? []).some((m) => !m.result_package_id)) return [];
  const had = new Set((before.move_ids ?? []).map((m) => m.result_package_id).filter(Boolean));
  const ids = new Set((after?.move_ids ?? []).map((m) => m.result_package_id).filter((id) => id && !had.has(id)));
  if (values?.package_id && (after?.move_ids ?? []).some((m) => m.result_package_id === values.package_id)) ids.add(values.package_id);
  return [...ids];
}

/**
 * Put in Pack from the form. An operation type that auto-prints the package label opens the label page of the
 * packages just filled (Odoo stock.move.line _post_put_in_pack_hook; placing packages in a container prints none).
 */
export function runPutInPack(db, picking, values = {}) {
  const next = putInPack(db, picking, values ?? {});
  const type = effectivePickingType(db, picking);
  if (!type?.auto_print_package_label) return { db: next };
  const ids = packedPackageIds(picking, read(next, 'stock.picking', picking.id), values);
  return ids.length ? { db: next, go: packageLabelLink(ids, type.package_label_to_print) } : { db: next };
}

const removeFromPackageWizard = (db, picking) => {
  const ids = new Set(transferPackageIds(db, picking));
  return {
    title: 'Remove from Package',
    fields: [
      { name: 'package_id', type: 'many2one', relation: 'stock.quant.package', label: 'Package', required: true, domain: (pkg) => ids.has(pkg.id) },
    ],
    defaults: () => ({ package_id: [...ids][0] ?? null }),
  };
};

function pickingPackageGuard(db, before, after) {
  if (before?.state === 'done' && JSON.stringify(before.package_history_ids ?? []) !== JSON.stringify(after.package_history_ids ?? [])) {
    return 'Package history of a done transfer cannot be changed';
  }
  const company = after.company_id ?? 1;
  if (after.picking_type === 'internal') {
    for (const locId of [after.location_id, after.location_dest_id]) {
      const loc = locId ? read(db, 'stock.location', locId) : null;
      if (loc && loc.usage === 'internal' && loc.company_id != null && loc.company_id !== company) {
        return 'Locations on an internal transfer must belong to the same company';
      }
    }
  }
  for (const m of after.move_ids ?? []) {
    for (const key of ['package_id', 'result_package_id']) {
      if (!m[key]) continue;
      const pkg = read(db, 'stock.quant.package', m[key]);
      if (!pkg && !(before?.move_ids ?? []).some((l) => l[key] === m[key])) return 'The package does not exist';
      if (pkg && (pkg.company_id ?? 1) !== company) return 'Package must belong to the same company';
    }
  }
  return null;
}

/** Extend `stock.picking` with Put in Pack, Remove from Package, shipping weight/volume, and package history. */
export function extendPickingForPackages(pickingDef) {
  const baseGuard = pickingDef.guard;
  const groups = pickingDef.form?.groups ? pickingDef.form.groups.map((g, i) => (i === 0 ? [...g, 'shipping_weight', 'shipping_volume'] : g)) : pickingDef.form?.groups;
  const baseButtons = pickingDef.form?.buttons ?? [];
  const cancelIdx = baseButtons.findIndex((b) => b.label === 'Cancel');
  const putInPackBtn = {
    label: 'Put in Pack',
    when: (r, db) => inventoryFeature(db, 'group_stock_tracking_lot') && !['done', 'cancel'].includes(r?.state) && (r?.move_ids?.length ?? 0) > 0,
    wizard: putInPackWizard,
    run: (db, r, values) => runPutInPack(db, r, values ?? {}),
  };
  const removeBtn = {
    label: 'Remove from Package',
    when: (r, db) => inventoryFeature(db, 'group_stock_tracking_lot') && !['done', 'cancel'].includes(r?.state) && transferPackageIds(db, r).length > 0,
    wizard: removeFromPackageWizard,
    run: (db, r, values) => ({ db: removeFromPackage(db, r, values?.package_id) }),
  };
  const buttons = cancelIdx >= 0
    ? [...baseButtons.slice(0, cancelIdx), putInPackBtn, removeBtn, ...baseButtons.slice(cancelIdx)]
    : [...baseButtons, putInPackBtn, removeBtn];
  const smart = [...(pickingDef.form?.smart ?? []), {
    label: 'Packages',
    model: 'stock.quant.package',
    target: 'inventory/packages',
    field: 'id',
    when: (r, db) => inventoryFeature(db, 'group_stock_tracking_lot') || (r?.package_history_ids?.length ?? 0) > 0,
    ids: (db, r) => transferPackageIds(db, r),
  }];
  return {
    ...pickingDef,
    fields: {
      ...pickingDef.fields,
      shipping_weight: {
        type: 'float', label: 'Shipping Weight (kg)', readonly: true,
        hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_tracking_lot') && !r?.shipping_weight,
        compute: (r, db) => pickingShippingWeight(db, r),
      },
      shipping_volume: {
        type: 'float', label: 'Shipping Volume (m³)', readonly: true,
        hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_tracking_lot') && !r?.shipping_volume,
        compute: (r, db) => pickingShippingVolume(db, r),
      },
      package_history_ids: {
        type: 'one2many', label: 'Package History', readonly: true,
        fields: {
          package_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Package' },
          package_name: { type: 'char', label: 'Package Name' },
          location_id: { type: 'many2one', relation: 'stock.location', label: 'Source Location' },
          parent_orig_name: { type: 'char', label: 'Source Container' },
          location_dest_id: { type: 'many2one', relation: 'stock.location', label: 'Destination Location' },
          parent_dest_name: { type: 'char', label: 'Destination Container' },
          outermost_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Outermost Container' },
        },
      },
    },
    defaults: (id) => ({ ...(pickingDef.defaults ? pickingDef.defaults(id) : {}), package_history_ids: [] }),
    guard: (db, before, after, ctx, vals) => {
      const err = pickingPackageGuard(db, before, after);
      if (err) return err;
      return baseGuard ? baseGuard(db, before, after, ctx, vals) : null;
    },
    form: { ...pickingDef.form, groups, buttons, smart },
  };
}
