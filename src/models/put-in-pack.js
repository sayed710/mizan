import { create, getActiveCompany, read, write } from '../orm.js';
import { inventoryFeature } from './inventory-features.js';
import { isEmptyPackage, packageWeight } from './package.js';

const roundQty = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;
const lineWeightQty = (l) => (l.quantity == null || l.quantity === '' ? (Number(l.qty) || 0) : (Number(l.quantity) || 0));
const isEntered = (l) => l.quantity != null && l.quantity !== '';
const hasExplicitDone = (l) => isEntered(l) && Number(l.quantity) > 1e-8;

/** Compute shipping weight of a transfer from its unpacked and packed lines. */
export function pickingShippingWeight(db, picking) {
  if (!picking) return 0;
  const moves = picking.move_ids ?? [];
  let looseWeight = 0;
  const packed = new Map();
  for (const m of moves) {
    if (!m.product_id) continue;
    const qty = lineWeightQty(m);
    const pw = Number(read(db, 'product', m.product_id)?.weight) || 0;
    if (m.result_package_id) {
      // Until the transfer is done, what the package already holds (these goods included) is counted from its stock below.
      const inStock = picking.state !== 'done' && m.package_id === m.result_package_id;
      packed.set(m.result_package_id, (packed.get(m.result_package_id) ?? 0) + (inStock ? 0 : qty * pw));
    } else {
      looseWeight += qty * pw;
    }
  }
  let packedWeight = 0;
  for (const [pkgId, contentWeight] of packed.entries()) {
    const pkg = read(db, 'stock.quant.package', pkgId);
    if (pkg && pkg.shipping_weight != null && pkg.shipping_weight !== '') {
      packedWeight += Number(pkg.shipping_weight) || 0;
    } else {
      const ptype = pkg?.package_type_id ? read(db, 'stock.package.type', pkg.package_type_id) : null;
      packedWeight += contentWeight + (picking.state === 'done' ? Number(ptype?.base_weight) || 0 : packageWeight(db, pkg));
    }
  }
  return roundQty(looseWeight + packedWeight);
}

/** Pack done (or all remaining unpacked) move lines of `picking` into an existing or new package. */
export function putInPack(db, picking, { package_type_id = null, package_id = null } = {}) {
  const company = picking.company_id ?? 1;
  const active = getActiveCompany();
  if (active && active !== company) throw new Error('Transfer is not accessible in this company');
  if (['done', 'cancel'].includes(picking.state)) throw new Error('Cannot pack a done or cancelled transfer');
  const moves = picking.move_ids ?? [];
  if (!moves.length) throw new Error('Cannot pack a transfer with no lines');
  if (!moves.some((m) => !m.result_package_id)) throw new Error('All lines are already packed');

  if (package_type_id) {
    const ptype = read(db, 'stock.package.type', package_type_id);
    if (!ptype || (ptype.company_id ?? 1) !== company) throw new Error('Package type must belong to the same company');
  }

  const anyExplicit = moves.some((m) => !m.result_package_id && hasExplicitDone(m));
  // An entered zero means nothing was done: such a line is never packed.
  if (!anyExplicit && !moves.some((m) => !m.result_package_id && !isEntered(m))) throw new Error('Enter the done quantities to pack');

  let nextDb = db;
  let destPkgId = package_id || null;
  if (destPkgId) {
    const pkg = read(nextDb, 'stock.quant.package', destPkgId);
    if (!pkg || (pkg.company_id ?? 1) !== company) throw new Error('Package must belong to the same company');
    const eligible = isEmptyPackage(nextDb, pkg)
      || moves.some((m) => m.result_package_id === pkg.id);
    if (!eligible) throw new Error('Select an empty package or one already used as destination by this transfer');
  } else {
    const created = create(nextDb, 'stock.quant.package', {
      company_id: company,
      ...(package_type_id ? { package_type_id } : {}),
    });
    nextDb = created.db;
    destPkgId = created.id;
  }

  const nextMoves = [];
  for (const m of moves) {
    if (m.result_package_id) {
      nextMoves.push(m);
      continue;
    }
    const demand = Number(m.qty) || 0;
    if (anyExplicit) {
      if (!hasExplicitDone(m)) {
        nextMoves.push(m);
        continue;
      }
      const done = Number(m.quantity) || 0;
      if (done < demand - 1e-8) {
        nextMoves.push({ ...m, qty: roundQty(done), quantity: roundQty(done), result_package_id: destPkgId });
        const { result_package_id: _rp, ...restLine } = m;
        nextMoves.push({ ...restLine, qty: roundQty(demand - done), quantity: 0 });
      } else {
        nextMoves.push({ ...m, quantity: roundQty(done), result_package_id: destPkgId });
      }
    } else if (isEntered(m)) {
      nextMoves.push(m);
    } else {
      nextMoves.push({ ...m, quantity: roundQty(demand), result_package_id: destPkgId });
    }
  }
  return write(nextDb, 'stock.picking', picking.id, { move_ids: nextMoves });
}

const putInPackWizard = (db, picking) => {
  const company = picking.company_id ?? 1;
  return {
    title: 'Put in Pack',
    fields: [
      {
        name: 'package_type_id',
        type: 'many2one',
        relation: 'stock.package.type',
        label: 'Package Type',
        domain: (pt) => (pt.company_id ?? 1) === company,
      },
      {
        name: 'package_id',
        type: 'many2one',
        relation: 'stock.quant.package',
        label: 'Destination Package',
        domain: (pkg) => (
          (pkg.company_id ?? 1) === company
          && (isEmptyPackage(db, pkg)
            || (picking.move_ids ?? []).some((m) => m.result_package_id === pkg.id))
        ),
      },
    ],
    defaults: () => ({ package_type_id: null, package_id: null }),
  };
};

/** Extend `stock.picking` with Put in Pack, shipping weight, and package company validation. */
export function extendPickingForPackages(pickingDef) {
  const baseGuard = pickingDef.guard;
  const groups = pickingDef.form?.groups ? pickingDef.form.groups.map((g, i) => (i === 0 ? [...g, 'shipping_weight'] : g)) : pickingDef.form?.groups;
  const baseButtons = pickingDef.form?.buttons ?? [];
  const cancelIdx = baseButtons.findIndex((b) => b.label === 'Cancel');
  const putInPackBtn = {
    label: 'Put in Pack',
    when: (r, db) => inventoryFeature(db, 'group_stock_tracking_lot') && !['done', 'cancel'].includes(r?.state) && (r?.move_ids?.length ?? 0) > 0,
    wizard: putInPackWizard,
    run: (db, r, values) => ({ db: putInPack(db, r, values ?? {}) }),
  };
  const buttons = cancelIdx >= 0
    ? [...baseButtons.slice(0, cancelIdx), putInPackBtn, ...baseButtons.slice(cancelIdx)]
    : [...baseButtons, putInPackBtn];
  return {
    ...pickingDef,
    fields: {
      ...pickingDef.fields,
      shipping_weight: {
        type: 'float',
        label: 'Shipping Weight (kg)',
        readonly: true,
        hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_tracking_lot') && !r?.shipping_weight,
        compute: (r, db) => pickingShippingWeight(db, r),
      },
    },
    guard: (db, before, after, ctx, vals) => {
      const company = after.company_id ?? 1;
      for (const m of after.move_ids ?? []) {
        for (const key of ['package_id', 'result_package_id']) {
          if (!m[key]) continue;
          const pkg = read(db, 'stock.quant.package', m[key]);
          // A past transfer may name a package deleted since.
          if (!pkg && !(before?.move_ids ?? []).some((l) => l[key] === m[key])) return 'The package does not exist';
          if (pkg && (pkg.company_id ?? 1) !== company) {
            return 'Package must belong to the same company';
          }
        }
      }
      return baseGuard ? baseGuard(db, before, after, ctx, vals) : null;
    },
    form: {
      ...pickingDef.form,
      groups,
      buttons,
    },
  };
}
