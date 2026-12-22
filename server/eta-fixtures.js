// Shared by the ETA tests: an Egyptian company with one customer and one product, posted through the sync guards.
import { seed } from '../src/seed.js';
import { create, search, write } from '../src/orm.js';
import { applyDiff, diffDb } from '../src/sync.js';
import { postMove } from '../src/models/accounting.js';
import { models } from '../src/models/index.js';
import { createCompany } from '../src/models/company.js';
import { countryIdFor } from '../src/models/country.js';

export function egSetup(base = seed()) {
  let db = base;
  const egp = db.records['res.currency'].find((c) => c.name === 'EGP');
  db = write(db, 'res.currency', egp.id, { active: true });
  const eg = countryIdFor(db, 'EG');
  const res = createCompany(db, {
    name: 'Cairo Trading SAE', vat: '123456789', chart_template: 'eg', currency_id: egp.id, country: 'Egypt',
    street: 'Tahrir St', city: 'Nasr City', eta_activity_code: '4620', eta_branch_id: '0', eta_governate: 'Cairo', eta_building_number: '12',
  });
  db = res.db;
  const co = res.id;
  const state = (db.records['res.country.state'] ?? []).find((s) => s.country_id === eg);
  const make = (model, vals) => {
    const r = create(db, model, vals);
    db = r.db;
    return r.id;
  };
  const buyer = make('res.partner', {
    name: 'Giza Retail LLC', is_company: true, vat: '987654321', country_id: eg,
    state_id: state?.id ?? null, city: 'Dokki', street: 'Nile St', eta_building_number: '5',
  });
  const product = make('product', {
    name: 'Laptop', default_code: 'LP-1', eta_item_type: 'EGS', eta_item_code: 'EG-123456789-LP1', company_id: co,
  });
  const tax = (use, name) => search(db, 'account.tax')
    .find((t) => t.company_id === co && t.type_tax_use === use && t.name === name && t.active !== false).id;
  return { get db() { return db; }, set db(v) { db = v; }, co, eg, egp, buyer, product, tax, make };
}

export function postInvoice(ctx, lines = [{ qty: 2, price_unit: 500 }], extra = {}) {
  const prepared = lines.map(({ taxName = 'VAT 14%', ...line }) => models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Laptop', product_id: ctx.product, qty: 1, ...line, tax_ids: [ctx.tax('sale', taxName)] },
    'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co, currency_id: extra.currency_id ?? null },
  ));
  const before = ctx.db;
  const r = create(before, 'account.move', {
    move_type: 'out_invoice', partner_id: ctx.buyer, invoice_date: '2026-03-10', date: '2026-03-10',
    company_id: ctx.co, invoice_line_ids: prepared, ...extra,
  });
  const posted = postMove(r.db, r.id);
  ctx.db = applyDiff(before, diffDb(before, posted), { isAdmin: true, author: 'Accountant' });
  return r.id;
}

export const baseEnv = (overrides = {}) => ({
  MIZAN_ETA_CLIENT_ID: 'eta-client-id-secret',
  MIZAN_ETA_CLIENT_SECRET: 'eta-client-secret-value',
  MIZAN_ETA_TAXPAYER_ID: '123456789',
  MIZAN_ETA_SIGNER_URL: 'http://127.0.0.1:18080/sign',
  ...overrides,
});

export function makeStore(ctx, { isAdmin = true } = {}) {
  return {
    get: () => ctx.db,
    commit: (next) => {
      // Run through applyDiff so moveGuard and field rules are enforced like server/index.js.
      ctx.db = applyDiff(ctx.db, diffDb(ctx.db, next), { isAdmin, author: 'Accountant' });
    },
  };
}
