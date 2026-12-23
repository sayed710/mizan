import { getActiveCompany, read } from '../orm.js';
import { pad, today } from './common.js';
import { arrivedWith, reserveArrivals, validatePicking } from './picking.js';
import {
  isEmptyPackageTree, packageCompanyId as packageCompanyIdTree, packageCompleteName,
  packageContentDescriptionTree, packageContentsTree, packageDirectChildren,
  packageLocationId as packageLocationIdTree, packageQuantLinesTree, packageSubtreeQuants,
  packageTreeGuard, packageVolumeTree, packageWeightTree, packageWeightWarningTree,
} from './package-tree.js';
import {
  movePackageTree, packagePickingIdsTree, reservedTransferForPackageTree, unpackPackageTree,
} from './package-move.js';

/** Active (positive-quantity) quants sitting in `packageId` or any nested child package. */
export const packageQuants = (db, packageId) => packageSubtreeQuants(db, packageId);

/** Whether a package may receive new goods: no stock anywhere in subtree, no children, and no legacy contents. */
export const isEmptyPackage = (db, pkg) => isEmptyPackageTree(db, pkg);

/** Current internal location of a stocked package (whole subtree), or null when empty. */
export const packageLocationId = (db, pkg) => packageLocationIdTree(db, pkg);

/** Owning company of a package, derived from subtree quants or package type when set. */
export const packageCompanyId = (db, pkg) => packageCompanyIdTree(db, pkg);

/** Return merged [{ product_id, qty }] contents across `packageId` and any nested packages. */
export const packageContents = (db, packageId) => packageContentsTree(db, packageId);

const packageQuantLines = (db, pkg) => packageQuantLinesTree(db, pkg);

const packageContentDescription = (db, pkg) => packageContentDescriptionTree(db, pkg);

/** Weight computed from contained subtree quant product weights plus all subtree package type base_weight values. */
export const packageWeight = (db, pkg) => packageWeightTree(db, pkg);

const packageWeightWarning = (db, pkg) => packageWeightWarningTree(db, pkg);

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

/** Transfers in the same company that used `pkg` or its contained packages. */
export const packagePickingIds = (db, pkg) => packagePickingIdsTree(db, pkg);

/** First ready outgoing/internal transfer reserving content in `pkg` or its contained packages. */
export const reservedTransferForPackage = (db, pkg) => reservedTransferForPackageTree(db, pkg);

function assertPackageCompanyAccess(pkg) {
  const active = getActiveCompany();
  if (active && active !== (pkg.company_id ?? 1)) throw new Error('Package is not accessible in this company');
}

/** Unpack container (frees inner packages) or inner package (makes loose goods loose). */
export const unpackPackage = (db, pkg) => unpackPackageTree(db, pkg, assertPackageCompanyAccess);

/** Create and validate an internal transfer moving the whole `pkg` (and its inner packages) to `locationDestId`. */
export const movePackage = (db, pkg, locationDestId) => movePackageTree(
  db, pkg, locationDestId, assertPackageCompanyAccess, validatePicking, reserveArrivals, arrivedWith,
);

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
      package_use: {
        type: 'selection',
        label: 'Package Use',
        options: [['disposable', 'Disposable Box'], ['reusable', 'Reusable Box']],
      },
      barcode: { type: 'char', label: 'Barcode' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
      // Odoo 20 stock.package.type route_ids: searched for the goods of a package of this type (stock.rule _get_rule).
      route_ids: {
        type: 'many2many', relation: 'stock.route', label: 'Routes', widget: 'many2many_tags',
        domain: (route) => route.package_type_selectable === true,
      },
    },
    defaults: () => ({
      name: '',
      sequence: 10,
      sequence_code: '',
      package_use: 'disposable',
      height: 0,
      width: 0,
      packaging_length: 0,
      base_weight: 0,
      max_weight: 0,
      barcode: '',
    }),
    list: ['sequence', 'name', 'sequence_code', 'package_use', 'base_weight', 'max_weight', 'barcode'],
    form: {
      title: 'name',
      groups: [
        ['name', 'sequence', 'sequence_code', 'package_use', 'barcode', 'company_id'],
        ['height', 'width', 'packaging_length', 'base_weight', 'max_weight', 'route_ids'],
      ],
    },
  },
  'stock.quant.package': {
    label: 'Packages',
    fields: {
      name: { type: 'char', label: 'Package Reference', required: true },
      complete_name: { type: 'char', label: 'Full Reference', readonly: true, compute: (r, db) => packageCompleteName(db, r) },
      parent_package_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Container' },
      package_dest_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Destination Container', readonly: true },
      package_type_id: { type: 'many2one', relation: 'stock.package.type', label: 'Package Type' },
      route_id: { type: 'many2one', relation: 'stock.route', label: 'Route' },
      pack_date: { type: 'date', label: 'Pack Date' },
      location_id: { type: 'many2one', relation: 'stock.location', label: 'Location', readonly: true, compute: (r, db) => packageLocationId(db, r) },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true, compute: (r, db) => packageCompanyId(db, r) },
      shipping_weight: { type: 'float', label: 'Shipping Weight (kg)' },
      weight: { type: 'float', label: 'Weight (kg)', readonly: true, compute: (r, db) => packageWeight(db, r) },
      shipping_volume: { type: 'float', label: 'Shipping Volume (m³)' },
      volume: { type: 'float', label: 'Volume (m³)', readonly: true, compute: (r, db) => packageVolumeTree(db, r) },
      weight_warning: { type: 'char', label: 'Weight Warning', readonly: true, compute: (r, db) => packageWeightWarning(db, r) },
      content_description: { type: 'char', label: 'Contents', readonly: true, compute: (r, db) => packageContentDescription(db, r) },
      quant_ids: {
        type: 'one2many',
        label: 'Contents',
        readonly: true,
        compute: (r, db) => packageQuantLines(db, r),
        fields: {
          package_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Package' },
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
      parent_package_id: null,
      package_dest_id: null,
      package_type_id: null,
      route_id: null,
      pack_date: today(),
      shipping_weight: null,
      shipping_volume: null,
      content: [],
      picking_id: null,
    }),
    createDefaults: (db, vals = {}) => {
      const company = vals.company_id ?? getActiveCompany() ?? 1;
      return {
        company_id: company,
        pack_date: vals.pack_date ?? today(),
        name: vals.name || nextPackageName(db, company, vals.package_type_id ?? null),
        ...(vals.weight != null ? { weight: vals.weight } : {}),
      };
    },
    prepareCreate: (db, vals) => {
      const { quant_ids: _q, location_id: _l, content_description: _cd, weight_warning: _ww, complete_name: _cn, volume: _vol, ...rest } = vals;
      return { db, vals: rest };
    },
    prepareWrite: (db, vals) => {
      const { quant_ids: _q, location_id: _l, content_description: _cd, weight_warning: _ww, complete_name: _cn, volume: _vol, ...rest } = vals;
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
      const treeErr = packageTreeGuard(db, after);
      if (treeErr) return treeErr;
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
      packageSubtreeQuants(db, r.id).length
        ? 'Cannot delete a package that contains stock'
        : packageDirectChildren(db, r.id).length
          ? 'Cannot delete a package that contains other packages'
          : null
    ),
    filters: [[{ id: 'main_packages', label: 'Main Packages', fn: (r) => !r.parent_package_id }]],
    kanban: { title: 'name', lines: ['package_type_id', 'location_id', 'weight'], badge: 'package_type_id' },
    list: ['name', 'parent_package_id', 'package_type_id', 'location_id', 'content_description', 'weight', 'company_id'],
    form: {
      title: 'name',
      groups: [
        ['package_type_id', 'parent_package_id', 'package_dest_id', 'location_id', 'company_id', 'route_id', 'pack_date'],
        ['weight', 'shipping_weight', 'weight_warning', 'volume', 'shipping_volume'],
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
          when: (r, db) => packageSubtreeQuants(db, r?.id).length > 0 || packageDirectChildren(db, r?.id).length > 0,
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
