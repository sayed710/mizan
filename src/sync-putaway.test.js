import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, setActiveCompany } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { applyDiff, diffDb } from './sync.js';

const KEEPER = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
const SALESPERSON = { isAdmin: false, author: 'Sales', apps: ['sales'], allowed: writableModelsForApps(['sales']), readOnly: readOnlyForApps(['sales']) };
const syncKeeper = (base, next, extra = {}) => applyDiff(base, diffDb(base, next), { ...KEEPER, ...extra });
const validate = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', id)).db;
const wh = (db, company = 1) => search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === company);

test('inventory-only user syncs placed receipt, putaway rule, and storage category via applyDiff; sales user blocked', () => {
  let base = ensureMainWarehouse(seed());
  const w = wh(base);
  const c1 = create(base, 'stock.location', { name: 'Bin 1', parent_id: w.lot_stock_id, usage: 'internal' });
  const prod = create(c1.db, 'product', { name: 'RealTime Good', type: 'goods', cost_method: 'fifo', valuation: 'real_time', cost: 12, qty_available: 0 });
  base = prod.db;

  const sc = create(base, 'stock.storage.category', { name: 'Keeper Cat', max_weight: 200 });
  const rule = create(sc.db, 'stock.putaway.rule', { location_in_id: w.lot_stock_id, location_out_id: c1.id, product_id: prod.id });
  const p = create(rule.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: w.lot_stock_id, move_ids: [{ product_id: prod.id, qty: 4 }] });
  const next = validate(p.db, p.id);

  // Sync through applyDiff as inventory-only user
  const synced = syncKeeper(base, next);
  const syncedPick = read(synced, 'stock.picking', p.id);
  assert.equal(syncedPick.move_ids[0].location_dest_id, c1.id);
  assert.ok(search(synced, 'stock.quant').some((q) => q.product_id === prod.id && q.location_id === c1.id && q.quantity === 4));

  // Sales-only user cannot create or modify putaway rules or storage categories
  const catNext = create(base, 'stock.storage.category', { name: 'Sales Cat' }).db;
  assert.throws(() => applyDiff(base, diffDb(base, catNext), SALESPERSON), /No access/);
  const ruleNext = create(base, 'stock.putaway.rule', { location_in_id: w.lot_stock_id, location_out_id: c1.id, product_id: prod.id }).db;
  assert.throws(() => applyDiff(base, diffDb(base, ruleNext), SALESPERSON), /No access/);
});

test('forged line destination outside transfer destination or in another company is refused by applyDiff', () => {
  let base = ensureMainWarehouse(seed());
  const w1 = wh(base, 1);
  const outside1 = create(base, 'stock.location', { name: 'Outside 1', parent_id: w1.view_location_id, usage: 'internal' });
  const c2 = createCompany(outside1.db, { name: 'Co 2' });
  setActiveCompany(c2.id);
  const loc2 = create(c2.db, 'stock.location', { name: 'Stock Co2', usage: 'internal', company_id: c2.id });
  setActiveCompany(1);
  base = loc2.db;

  const p = create(base, 'stock.picking', {
    company_id: 1, picking_type: 'incoming', state: 'ready', location_dest_id: w1.lot_stock_id,
    move_ids: [{ product_id: 7, qty: 2 }],
  });
  const baseWithPick = p.db;
  const pickRec = read(baseWithPick, 'stock.picking', p.id);

  // Forge line_dest outside transfer destination (same company)
  const forgedOutside = {
    ...baseWithPick,
    records: {
      ...baseWithPick.records,
      'stock.picking': baseWithPick.records['stock.picking'].map((r) => (r.id === p.id ? { ...pickRec, move_ids: [{ ...pickRec.move_ids[0], location_dest_id: outside1.id }] } : r)),
    },
  };
  assert.throws(() => applyDiff(baseWithPick, diffDb(baseWithPick, forgedOutside), { isAdmin: false, companies: new Set([1, c2.id]) }), /within the transfer destination|destination/i);

  // Forge line_dest in another company
  const forgedCo = {
    ...baseWithPick,
    records: {
      ...baseWithPick.records,
      'stock.picking': baseWithPick.records['stock.picking'].map((r) => (r.id === p.id ? { ...pickRec, move_ids: [{ ...pickRec.move_ids[0], location_dest_id: loc2.id }] } : r)),
    },
  };
  assert.throws(() => applyDiff(baseWithPick, diffDb(baseWithPick, forgedCo), { isAdmin: false, companies: new Set([1, c2.id]) }), /same company/i);

  // Inter-company storage category isolation: shared vs company-owned
  const sharedCat = create(base, 'stock.storage.category', { name: 'Shared Cat' });
  const ownedCat = create(sharedCat.db, 'stock.storage.category', { name: 'Co2 Cat', company_id: c2.id });
  assert.throws(() => create(ownedCat.db, 'stock.location', { name: 'BadLoc', parent_id: w1.lot_stock_id, storage_category_id: ownedCat.id, company_id: 1 }), /same company/i);
  assert.doesNotThrow(() => create(ownedCat.db, 'stock.location', { name: 'SharedLoc', parent_id: w1.lot_stock_id, storage_category_id: sharedCat.id, company_id: 1 }));

  // Forged rule outside location_in_id, company change, both product+category, or invalid category refused by applyDiff
  const nextRuleBadOut = {
    ...baseWithPick,
    records: {
      ...baseWithPick.records,
      'stock.putaway.rule': [{ id: 1, company_id: 1, sequence: 10, location_in_id: w1.lot_stock_id, location_out_id: outside1.id, product_id: 7, sublocation: 'no', package_type_ids: [], active: true }],
    },
  };
  assert.throws(() => applyDiff(baseWithPick, diffDb(baseWithPick, nextRuleBadOut), KEEPER), /inside|When product arrives in/i);

  const validRuleDb = create(baseWithPick, 'stock.putaway.rule', { location_in_id: w1.lot_stock_id, location_out_id: w1.lot_stock_id, product_id: 7 }).db;
  const r0 = read(validRuleDb, 'stock.putaway.rule', 1);
  const forgedCompanyChange = {
    ...validRuleDb,
    records: { ...validRuleDb.records, 'stock.putaway.rule': [{ ...r0, company_id: c2.id }] },
  };
  assert.throws(() => applyDiff(validRuleDb, diffDb(validRuleDb, forgedCompanyChange), { isAdmin: false, companies: new Set([1, c2.id]) }), /Company cannot be changed/);
});
