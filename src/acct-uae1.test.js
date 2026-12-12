import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { postAutoPostMoves, postMove, resetMove } from './models/accounting.js';
import { reverseEntry } from './models/pay.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { chartTemplateInvariantError } from './models/chart-template.js';
import { countryIdFor, stateIdFor } from './models/country.js';
import { taxBoxItems, taxReturnBoxes, taxReturnToCsv, taxReturnToXml } from './models/taxExport.js';
import { taxAccounts, taxReport, validateTaxReturnPeriod } from './models/finance.js';
import { diffDb, applyDiff } from './sync.js';
import { migrate } from './migrations.js';
import { refreshReturnChecks } from './models/taxreturn.js';

const golden = JSON.parse(readFileSync(new URL('./fixtures/odoo-parity/uae.json', import.meta.url), 'utf8'));

/** Role of an Odoo golden account code, so Mizan's own codes can be compared. */
const ODOO_ROLE = { '150100': 'receivable', '230100': 'payable', '220200': 'output', '151100': 'input', '151102': 'rc_input', '500100': 'income', '400100': 'expense' };

function uaeCompany() {
  let db = seed();
  const aed = db.records['res.currency'].find((c) => c.name === 'AED');
  db = write(db, 'res.currency', aed.id, { active: true });
  const ae = countryIdFor(db, 'AE');
  const res = createCompany(db, { name: 'Parity UAE LLC', chart_template: 'ae', currency_id: aed.id, country_id: ae, state_id: stateIdFor(db, 'DU', ae) });
  db = res.db;
  const co = res.id;
  const code = (c) => search(db, 'account.account').find((a) => a.company_id === co && a.code === c)?.id;
  const company = read(db, 'res.company', co);
  const roles = {
    [company.account_default_receivable_id]: 'receivable', [company.account_default_payable_id]: 'payable',
    [code('251000')]: 'output', [code('131000')]: 'input', [code('131300')]: 'rc_input',
  };
  const tax = (use, name) => search(db, 'account.tax').find((t) => t.company_id === co && t.type_tax_use === use && t.name === name).id;
  const partner = (vals) => { const r = create(db, 'res.partner', vals); db = r.db; return r.id; };
  const us = countryIdFor(db, 'US');
  const p = {
    cust: partner({ name: 'UAE Cust Dubai', is_company: true, country_id: ae }),
    custAZ: partner({ name: 'UAE Cust Abu Dhabi', is_company: true, country_id: ae }),
    custX: partner({ name: 'Export Cust US', is_company: true, country_id: us }),
    vend: partner({ name: 'UAE Vendor', is_company: true, country_id: ae }),
    vendX: partner({ name: 'Foreign Service Vendor', is_company: true, country_id: us }),
  };
  return { get db() { return db; }, set db(v) { db = v; }, co, roles, tax, p, company };
}

function invoice(ctx, move_type, partner_id, date, price_unit, taxId) {
  const line = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'UAE Service', qty: 1, price_unit, tax_ids: [taxId] }, 'tax_ids', ctx.db, { move_type, company_id: ctx.co },
  );
  const r = create(ctx.db, 'account.move', { move_type, partner_id, invoice_date: date, date, company_id: ctx.co, invoice_line_ids: [line] });
  return { id: r.id, db: r.db };
}

const CASES = {
  U1: ['out_invoice', 'cust', ['sale', '5% DU']],
  U2: ['out_invoice', 'custAZ', ['sale', '5% AZ']],
  U3: ['out_invoice', 'custX', ['sale', '0%']],
  U4: ['out_invoice', 'cust', ['sale', '0% EX']],
  U5: ['in_invoice', 'vend', ['purchase', '5%']],
  U6: ['in_invoice', 'vendX', ['purchase', '5% R C']],
  U7: ['out_refund', 'cust', ['sale', '5% DU']],
  U8: ['out_invoice', 'cust', ['sale', 'Out of Scope']],
  U9: ['out_invoice', 'cust', ['sale', '0% EXT']],
};

function postAll(ctx) {
  const ids = {};
  for (const [key, [type, who, [use, name]]] of Object.entries(CASES)) {
    const g = golden.moves[key];
    const r = invoice(ctx, type, ctx.p[who], g.date, g.amount_untaxed, ctx.tax(use, name));
    ctx.db = postMove(r.db, r.id);
    ids[key] = r.id;
  }
  return ids;
}

/** Sorted [role, debit, credit] lines of a move; product lines are 'income' / 'expense'. */
function roleLines(ctx, move) {
  return move.line_ids.filter((l) => (l.debit || 0) || (l.credit || 0)).map((l) => {
    const acc = read(ctx.db, 'account.account', l.account_id);
    const role = ctx.roles[l.account_id] ?? (acc.account_type.startsWith('income') ? 'income' : acc.account_type.startsWith('expense') ? 'expense' : acc.code);
    return [role, l.debit || 0, l.credit || 0];
  }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

const PERIOD = (co) => ({ from: '2026-01-01', to: '2026-01-31', company_id: co });

test('UAE-1: ae chart installs the FTA tax set with VAT201 grids and the ae_vat return template', () => {
  const ctx = uaeCompany();
  assert.equal(ctx.company.chart_template, 'ae');
  assert.equal(ctx.company.tax_return_template, 'ae_vat');
  assert.equal(read(ctx.db, 'account.tax', ctx.company.account_sale_tax_id).name, '5% DU');
  assert.equal(read(ctx.db, 'account.tax', ctx.company.account_purchase_tax_id).name, '5%');
  const names = search(ctx.db, 'account.tax').filter((t) => t.company_id === ctx.co && t.active !== false).map((t) => `${t.type_tax_use}|${t.name}`).sort();
  const expected = golden.taxes.map(([name, use]) => `${use}|${name}`).sort();
  assert.deepEqual(names, expected);
  const rc = read(ctx.db, 'account.tax', ctx.tax('purchase', '5% R C'));
  assert.deepEqual(rc.invoice_repartition_line_ids.filter((r) => r.repartition_type === 'tax').map((r) => r.factor_percent), [100, -100]);
  assert.equal(search(ctx.db, 'res.country.state').filter((s) => s.country_id === countryIdFor(ctx.db, 'AE')).length, 7);
});

test('UAE-1: U1-U9 entries and the January 2026 VAT201 equal Odoo 20', () => {
  const ctx = uaeCompany();
  const ids = postAll(ctx);
  for (const [key, id] of Object.entries(ids)) {
    const move = read(ctx.db, 'account.move', id);
    const g = golden.moves[key];
    assert.equal(move.amount_total, g.amount_total, `${key} total`);
    assert.equal(move.amount_tax, g.amount_tax, `${key} tax`);
    const want = g.lines.map(([codeOdoo, , d, c]) => [ODOO_ROLE[codeOdoo], d, c]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    assert.deepEqual(roleLines(ctx, move), want, `${key} lines`);
  }
  const { boxes, totals } = taxReturnBoxes(ctx.db, PERIOD(ctx.co));
  const byCode = Object.fromEntries(boxes.map((b) => [b.code, b]));
  for (const [label, amount, vat] of golden.vat201_2026_01.lines) {
    const code = label.split('.')[0];
    assert.equal(byCode[code].base, amount ?? 0, `box ${code} amount`);
    assert.equal(byCode[code].tax, vat ?? 0, `box ${code} VAT`);
  }
  assert.equal(totals.payable, byCode['14'].tax);
  const drill = taxBoxItems(ctx.db, PERIOD(ctx.co), '1b');
  assert.equal(drill.base, 800);
  assert.equal(drill.tax, 40);
  assert.equal(taxBoxItems(ctx.db, PERIOD(ctx.co), '3').tax, 60);
});

test('UAE-1: drafts, reset-to-draft and the other company stay out of the VAT201', () => {
  const ctx = uaeCompany();
  const draft = invoice(ctx, 'out_invoice', ctx.p.cust, '2026-01-11', 1000, ctx.tax('sale', '5% DU'));
  ctx.db = draft.db;
  const posted = invoice(ctx, 'out_invoice', ctx.p.cust, '2026-01-12', 2000, ctx.tax('sale', '5% DU'));
  ctx.db = postMove(posted.db, posted.id);
  // Egypt company 1 sale in the same month must not reach the UAE return.
  const egVat = read(ctx.db, 'res.company', 1).account_sale_tax_id;
  const eg = invoice({ db: ctx.db, co: 1 }, 'out_invoice', 1, '2026-01-12', 500, egVat);
  ctx.db = postMove(eg.db, eg.id);
  const box = (code) => taxReturnBoxes(ctx.db, PERIOD(ctx.co)).boxes.find((b) => b.code === code);
  assert.deepEqual([box('1b').base, box('1b').tax], [2000, 100]);
  assert.equal(taxReport(ctx.db, PERIOD(1)).output, 70);
  assert.equal(taxReport(ctx.db, PERIOD(ctx.co)).output, 100);
  const reset = resetMove(ctx.db, posted.id);
  const resetDb = reset?.db ?? reset;
  assert.deepEqual([taxReturnBoxes(resetDb, PERIOD(ctx.co)).boxes.find((b) => b.code === '1b').base], [0]);
});

test('UAE-1: posting through sync is accepted and a reverse-charge credit note nets boxes 3 and 10', () => {
  const ctx = uaeCompany();
  const bill = invoice(ctx, 'in_invoice', ctx.p.vendX, '2026-01-18', 1200, ctx.tax('purchase', '5% R C'));
  const before = bill.db;
  const after = postMove(bill.db, bill.id);
  assert.doesNotThrow(() => applyDiff(before, diffDb(before, after), { isAdmin: true }));
  ctx.db = after;
  const refund = invoice(ctx, 'in_refund', ctx.p.vendX, '2026-01-25', 200, ctx.tax('purchase', '5% R C'));
  ctx.db = postMove(refund.db, refund.id);
  const byCode = Object.fromEntries(taxReturnBoxes(ctx.db, PERIOD(ctx.co)).boxes.map((b) => [b.code, b]));
  assert.deepEqual([byCode['3'].base, byCode['3'].tax, byCode['10'].base, byCode['10'].tax, byCode['14'].tax], [1000, 50, 1000, 50, 0]);
});

test('UAE-1: choosing the UAE package activates AED as the company currency', () => {
  let db = seed();
  const created = createCompany(db, { name: 'Dubai Branch', chart_template: 'ae' });
  db = created.db;
  const aed = db.records['res.currency'].find((c) => c.name === 'AED');
  assert.equal(aed.active, true);
  assert.equal(read(db, 'res.company', created.id).currency_id, aed.id);
  const plain = createCompany(db, { name: 'Plain Co' });
  const switched = write(plain.db, 'res.company', plain.id, { chart_template: 'ae' });
  const after = read(switched, 'res.company', plain.id);
  assert.deepEqual([after.chart_template, after.tax_return_template, after.currency_id], ['ae', 'ae_vat', aed.id]);
  assert.doesNotThrow(() => applyDiff(plain.db, diffDb(plain.db, switched), { isAdmin: true }));
});

test('UAE-1: migration 106 adds the emirates to an existing database', () => {
  const db = seed();
  const ae = countryIdFor(db, 'AE');
  const stripped = { ...db, schema_version: 105, records: { ...db.records, 'res.country.state': db.records['res.country.state'].filter((s) => s.country_id !== ae) } };
  const migrated = migrate(stripped);
  assert.equal(migrated.records['res.country.state'].filter((s) => s.country_id === ae).length, 7);
});

/** Posted manual entry of the UAE company: lines are [account id, debit, credit, extra fields]. */
function manualEntry(ctx, date, lines) {
  const journal = search(ctx.db, 'account.journal').find((j) => j.company_id === ctx.co && j.type === 'general');
  const r = create(ctx.db, 'account.move', {
    move_type: 'entry', date, company_id: ctx.co, journal_id: journal.id,
    line_ids: lines.map(([account_id, debit, credit, extra = {}]) => ({ account_id, debit, credit, name: 'Manual VAT', ...extra })),
  });
  ctx.db = postMove(r.db, r.id);
  return r.id;
}
const accountId = (ctx, code) => search(ctx.db, 'account.account').find((a) => a.company_id === ctx.co && a.code === code).id;
const gridTag = (ctx, key) => search(ctx.db, 'account.account.tag').find((t) => t.grid_key === key).id;
const boxesOf = (db, co) => Object.fromEntries(taxReturnBoxes(db, PERIOD(co)).boxes.map((b) => [b.code, b]));

test('UAE-1 review: reverse-charge exports report gross output and input; totals drill into their journal items', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const xml = taxReturnToXml(ctx.db, { ...PERIOD(ctx.co), name: 'VAT201 Jan' });
  assert.match(xml, /output="115\.00" input="100\.00" payable="15\.00"/);
  for (const code of ['8', '11', '12', '13', '14']) {
    const box = boxesOf(ctx.db, ctx.co)[code];
    const drill = taxBoxItems(ctx.db, PERIOD(ctx.co), code);
    assert.deepEqual([drill.base, drill.tax], [box.base, box.tax], `box ${code} drill-down`);
    assert.ok(drill.items.length > 0, `box ${code} has items`);
  }
});

test('UAE-1 review: booked VAT on no VAT201 box is reported and blocks the XML export', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  // A plain tax booked to the output VAT account without VAT201 grids.
  manualEntry(ctx, '2026-01-28', [[accountId(ctx, '121000'), 105, 0], [accountId(ctx, '251000'), 0, 5, { tax_side: 'sale', tax_name: 'Custom 5%' }], [accountId(ctx, '410000') ?? accountId(ctx, '400000'), 0, 100]]);
  const { totals } = taxReturnBoxes(ctx.db, PERIOD(ctx.co));
  assert.equal(totals.unreported, 5);
  assert.throws(() => taxReturnToXml(ctx.db, { ...PERIOD(ctx.co), name: 'VAT201 Jan' }), /on no return box/);
});

test('UAE-1 review: the Adjustment column reads manual items and changes tax due; output VAT keeps its side', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const output = accountId(ctx, '251000');
  assert.equal(taxAccounts(ctx.db, ctx.co).purchase.has(output), false, 'reverse-charge output rows keep the account on the sales side');
  // Bad-debt relief of 10 VAT in Dubai: debit output VAT, tagged with the 1b adjustment grid.
  manualEntry(ctx, '2026-01-29', [[output, 10, 0, { tax_tag_ids: [gridTag(ctx, 'VAT201 1b Adjustment')] }], [accountId(ctx, '121000'), 0, 10]]);
  const box = boxesOf(ctx.db, ctx.co);
  assert.deepEqual([box['1b'].tax, box['1b'].adjustment, box['8'].adjustment, box['12'].tax, box['14'].tax], [40, -10, -10, 105, 5]);
  assert.equal(taxReturnBoxes(ctx.db, PERIOD(ctx.co)).totals.unreported, 0, 'the manual output adjustment stays in the tax stream');
  assert.equal(taxBoxItems(ctx.db, PERIOD(ctx.co), '1b').adjustment, -10);
  assert.match(taxReturnToCsv(ctx.db, PERIOD(ctx.co)).split('\n')[0], /Adjustment/);
});

test('UAE-1 review: renamed grids keep counting; another country\'s same-named tag never does', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const tag = gridTag(ctx, 'VAT201 1b Base');
  ctx.db = write(ctx.db, 'account.account.tag', tag, { name: 'Dubai sales (renamed)' });
  const r = create(ctx.db, 'account.account.tag', { name: 'VAT201 1b Base', applicability: 'taxes', country_id: countryIdFor(ctx.db, 'EG') });
  ctx.db = r.db;
  assert.equal(boxesOf(ctx.db, ctx.co)['1b'].base, 800);
});

test('UAE-1 review: export position zero-rates emirate sales; default sale tax follows the company emirate', () => {
  let db = seed();
  const ae = countryIdFor(db, 'AE');
  const res = createCompany(db, { name: 'Sharjah Trading', chart_template: 'ae', country_id: ae, state_id: stateIdFor(db, 'SH', ae) });
  db = res.db;
  const company = read(db, 'res.company', res.id);
  assert.equal(read(db, 'account.tax', company.account_sale_tax_id).name, '5% SH');
  assert.equal(read(db, 'res.partner', company.partner_id).state_id, stateIdFor(db, 'SH', ae));
  const zeroEx = search(db, 'account.tax').find((t) => t.company_id === res.id && t.name === '0% EX');
  const exportFp = search(db, 'account.fiscal.position').find((fp) => fp.company_id === res.id && fp.name === 'Export');
  assert.ok(zeroEx.fiscal_position_ids.includes(exportFp.id));
  assert.deepEqual(zeroEx.original_tax_ids.map((id) => read(db, 'account.tax', id).name).sort(), ['5% AJ', '5% AZ', '5% DU', '5% FU', '5% RK', '5% SH', '5% UQ']);
});

test('UAE-1 review: switching to UAE archives the previous package taxes and rejects clashing or unfit records', () => {
  let db = seed();
  const plain = createCompany(db, { name: 'Switch Co', chart_template: 'eg' });
  db = write(plain.db, 'res.company', plain.id, { chart_template: 'ae' });
  const active = search(db, 'account.tax').filter((t) => t.company_id === plain.id && t.active !== false).map((t) => t.name);
  assert.ok(!active.includes('VAT 14%') && !active.includes('Stamp Duty'), 'Egyptian taxes archived');
  assert.ok(active.includes('5% DU'));
  // Same-name purchase tax with a different setup.
  const other = createCompany(db, { name: 'Clash Co', chart_template: 'eg' });
  let clashDb = create(other.db, 'account.tax', { name: '5%', type_tax_use: 'purchase', amount: 5, amount_type: 'percent', company_id: other.id }).db;
  assert.throws(() => write(clashDb, 'res.company', other.id, { chart_template: 'ae' }), /already exists with a different setup/);
  // Code 131300 held by an expense account.
  const third = createCompany(other.db, { name: 'Code Co', chart_template: 'eg' });
  clashDb = create(third.db, 'account.account', { code: '131300', name: 'Misc expense', account_type: 'expense', company_id: third.id }).db;
  assert.throws(() => write(clashDb, 'res.company', third.id, { chart_template: 'ae' }), /must be an active current asset/);
});

test('UAE-1 review: switching keeps the currency of branches and of companies with draft entries', () => {
  let db = seed();
  const parent = createCompany(db, { name: 'Parent EG', chart_template: 'eg' });
  const branch = createCompany(parent.db, { name: 'Branch', chart_template: 'eg', parent_id: parent.id });
  db = branch.db;
  const egp = read(db, 'res.company', branch.id).currency_id;
  db = write(db, 'res.company', branch.id, { chart_template: 'ae' });
  assert.equal(read(db, 'res.company', branch.id).currency_id, egp);
  const solo = createCompany(db, { name: 'Draft Co', chart_template: 'eg' });
  db = solo.db;
  const ctx = { db, co: solo.id };
  const draft = invoice(ctx, 'out_invoice', 1, '2026-01-05', 100, read(db, 'res.company', solo.id).account_sale_tax_id);
  db = write(draft.db, 'res.company', solo.id, { chart_template: 'ae' });
  assert.equal(read(db, 'res.company', solo.id).currency_id, egp);
});

test('UAE-1 review: a VAT201 scope with companies in different currencies is rejected', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const egp = ctx.db.records['res.currency'].find((c) => c.name === 'EGP');
  const ae = countryIdFor(ctx.db, 'AE');
  const other = createCompany(ctx.db, { name: 'UAE in EGP', chart_template: 'ae', currency_id: egp.id, country_id: ae });
  const octx = { db: other.db, co: other.id };
  const inv = invoice(octx, 'out_invoice', ctx.p.cust, '2026-01-10', 100, read(other.db, 'res.company', other.id).account_sale_tax_id);
  const db = postMove(inv.db, inv.id);
  assert.throws(() => taxReturnBoxes(db, { date_from: '2026-01-01', date_to: '2026-01-31', company_id: null, tax_return_template: 'ae_vat' }), /different currencies/);
  assert.equal(taxReturnBoxes(db, PERIOD(ctx.co)).boxes.find((b) => b.code === '14').tax, 15);
});

test('UAE-1 review 2: grid keys survive sync; non-Dubai companies switch through the server guard', () => {
  let db = seed();
  const ae = countryIdFor(db, 'AE');
  const co = createCompany(db, { name: 'Abu Dhabi Co', chart_template: 'eg', country_id: ae, state_id: stateIdFor(db, 'AZ', ae) });
  const switched = write(co.db, 'res.company', co.id, { chart_template: 'ae' });
  assert.equal(read(switched, 'account.tax', read(switched, 'res.company', co.id).account_sale_tax_id).name, '5% AZ');
  const synced = applyDiff(co.db, diffDb(co.db, switched), { isAdmin: true });
  const syncedDb = synced.db ?? synced;
  const keyed = search(syncedDb, 'account.account.tag').filter((t) => t.grid_key?.startsWith('VAT201 '));
  assert.ok(keyed.length >= 30, 'installed grid tags keep their grid_key through applyDiff');
});

test('UAE-1 review 2: adjustments pass return review; gross reverse-charge omissions block the export', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const output = accountId(ctx, '251000');
  manualEntry(ctx, '2026-01-29', [[output, 10, 0, { tax_tag_ids: [gridTag(ctx, 'VAT201 1b Adjustment')] }], [accountId(ctx, '121000'), 0, 10]]);
  assert.doesNotThrow(() => validateTaxReturnPeriod(ctx.db, { date_from: '2026-01-01', date_to: '2026-01-31', company_id: ctx.co }));
  // A reverse charge typed by hand without VAT201 grids: output and input cancel in the net payable.
  manualEntry(ctx, '2026-01-30', [
    [accountId(ctx, '131300'), 30, 0, { tax_side: 'purchase', tax_name: 'Manual RC' }],
    [output, 0, 30, { tax_side: 'sale', tax_name: 'Manual RC' }],
  ]);
  assert.equal(taxReturnBoxes(ctx.db, PERIOD(ctx.co)).totals.unreported, 60);
  assert.throws(() => taxReturnToXml(ctx.db, { ...PERIOD(ctx.co), name: 'VAT201 Jan' }), /on no return box/);
});

test('UAE-1 review 2: a Domestic-filtered VAT201 keeps domestic adjustments', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const fp = create(ctx.db, 'account.fiscal.position', { name: 'KSA VAT', company_id: ctx.co, foreign_vat: 'SA300000000000003', country_id: countryIdFor(ctx.db, 'SA') });
  ctx.db = fp.db;
  manualEntry(ctx, '2026-01-29', [[accountId(ctx, '251000'), 10, 0, { tax_tag_ids: [gridTag(ctx, 'VAT201 1b Adjustment')] }], [accountId(ctx, '121000'), 0, 10]]);
  const domestic = taxReturnBoxes(ctx.db, { ...PERIOD(ctx.co), fiscalPositionId: 'domestic' }).boxes.find((b) => b.code === '1b');
  assert.equal(domestic.adjustment, -10);
});

test('UAE-1 review 2: a same-named tax that computes differently is not adopted', () => {
  let db = seed();
  const co = createCompany(db, { name: 'Round Trip Co', chart_template: 'ae' });
  db = write(co.db, 'res.company', co.id, { chart_template: 'eg' });
  const purchase5 = db.records['account.tax'].find((t) => t.company_id === co.id && t.type_tax_use === 'purchase' && t.name === '5%');
  assert.equal(purchase5.active, false, 'UAE taxes archived on leaving the package');
  assert.doesNotThrow(() => write(db, 'res.company', co.id, { chart_template: 'ae' }), 'an unchanged archived UAE tax is reused');
  db = write(db, 'account.tax', purchase5.id, { amount_type: 'division' });
  assert.throws(() => write(db, 'res.company', co.id, { chart_template: 'ae' }), /already exists with a different setup/);
});

test('UAE-1 review 3: a base-only grid does not report booked VAT; grid keys are fixed', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  manualEntry(ctx, '2026-01-29', [[accountId(ctx, '251000'), 0, 7, { tax_tag_ids: [gridTag(ctx, 'VAT201 1b Base')] }], [accountId(ctx, '121000'), 7, 0]]);
  assert.equal(taxReturnBoxes(ctx.db, PERIOD(ctx.co)).totals.unreported, 7);
  const tag = gridTag(ctx, 'VAT201 1b Tax');
  assert.throws(() => write(ctx.db, 'account.account.tag', tag, { grid_key: 'VAT201 1a Tax' }), /cannot be changed/);
  const plain = create(ctx.db, 'account.account.tag', { name: 'Plain tag', applicability: 'taxes' });
  assert.throws(() => write(plain.db, 'account.account.tag', plain.id, { grid_key: 'VAT201 1b Tax' }), /must match the tag name/);
});

test('UAE-1 review 3: the chart invariant wants the company emirate tax; reused taxes must keep closing rows', () => {
  let db = seed();
  const ae = countryIdFor(db, 'AE');
  const co = createCompany(db, { name: 'Sharjah Switch', chart_template: 'eg', country_id: ae, state_id: stateIdFor(db, 'SH', ae) });
  db = write(co.db, 'res.company', co.id, { chart_template: 'ae' });
  const company = read(db, 'res.company', co.id);
  const dubai = search(db, 'account.tax').find((t) => t.company_id === co.id && t.name === '5% DU').id;
  const before = { ...company, chart_template: 'eg' };
  assert.match(chartTemplateInvariantError(db, { ...company, account_sale_tax_id: dubai }, before), /package sales tax/);
  assert.equal(chartTemplateInvariantError(db, company, before), null);
  // A UAE tax whose rows were taken out of the closing is not silently reused.
  db = write(db, 'res.company', co.id, { chart_template: 'eg' });
  const purchase5 = db.records['account.tax'].find((t) => t.company_id === co.id && t.type_tax_use === 'purchase' && t.name === '5%');
  db = write(db, 'account.tax', purchase5.id, { invoice_repartition_line_ids: purchase5.invoice_repartition_line_ids.map((r) => ({ ...r, use_in_tax_closing: false })) });
  assert.throws(() => write(db, 'res.company', co.id, { chart_template: 'ae' }), /already exists with a different setup/);
});

test('UAE-1 review 4: 5% EX ONLY books the whole customs VAT to Customs, outside VAT closing and the VAT201', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const exOnly = read(ctx.db, 'account.tax', ctx.tax('purchase', '5% EX ONLY'));
  assert.deepEqual([exOnly.amount_type, Number(exOnly.amount), exOnly.price_include_override, exOnly.include_base_amount], ['division', 100, 'tax_included', true]);
  const customs = search(ctx.db, 'account.account').find((a) => a.company_id === ctx.co && a.code === '420400');
  assert.equal(customs.account_type, 'expense');
  const before = taxReturnBoxes(ctx.db, PERIOD(ctx.co));
  const bill = invoice(ctx, 'in_invoice', ctx.p.vendX, '2026-01-25', 500, exOnly.id);
  ctx.db = postMove(bill.db, bill.id);
  const move = read(ctx.db, 'account.move', bill.id);
  const taxLine = move.line_ids.find((l) => l.account_id === customs.id);
  assert.equal(taxLine.debit, 500);
  assert.equal(taxLine.use_in_tax_closing ?? false, false);
  assert.equal(move.line_ids.reduce((s, l) => s + (Number(l.credit) || 0), 0), 500);
  const after = taxReturnBoxes(ctx.db, PERIOD(ctx.co));
  assert.deepEqual(after.boxes.map((b) => [b.code, b.base, b.tax]), before.boxes.map((b) => [b.code, b.base, b.tax]));
  assert.equal(after.totals.unreported, 0);
  // Odoo only accepts a 100% division tax when it is included in the price, and alone on its line.
  assert.throws(() => write(ctx.db, 'account.tax', exOnly.id, { price_include_override: 'tax_excluded' }), /below 100%/);
});

test('UAE-1 review 5: only cost tax is exempt from the box check; adjustment grids do not report booked tax', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  // Output VAT on a liability account with closing disabled and no grid still needs a box.
  const vat = accountId(ctx, '251000');
  const hidden = create(ctx.db, 'account.tax', {
    name: 'Hidden 5%', type_tax_use: 'sale', amount: 5, amount_type: 'percent', company_id: ctx.co,
    invoice_repartition_line_ids: [{ repartition_type: 'base', factor_percent: 100 }, { repartition_type: 'tax', factor_percent: 100, account_id: vat, use_in_tax_closing: false }],
    refund_repartition_line_ids: [{ repartition_type: 'base', factor_percent: 100 }, { repartition_type: 'tax', factor_percent: 100, account_id: vat, use_in_tax_closing: false }],
  });
  ctx.db = hidden.db;
  const inv = invoice(ctx, 'out_invoice', ctx.p.cust, '2026-01-26', 200, hidden.id);
  ctx.db = postMove(inv.db, inv.id);
  assert.equal(taxReturnBoxes(ctx.db, PERIOD(ctx.co)).totals.unreported, 10);
  // A booked tax item tagged only with an adjustment grid reaches no box either.
  const ctx2 = uaeCompany();
  postAll(ctx2);
  manualEntry(ctx2, '2026-01-27', [
    [accountId(ctx2, '251000'), 0, 4, { tax_name: '5% DU', tax_side: 'sale', tax_tag_ids: [gridTag(ctx2, 'VAT201 1b Adjustment')] }],
    [accountId(ctx2, '121000'), 4, 0],
  ]);
  assert.equal(taxReturnBoxes(ctx2.db, PERIOD(ctx2.co)).totals.unreported, 4);
});

test('UAE-1 review 5: manual customs entries and direct duties stay out of VAT201 checks', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const before = taxReturnBoxes(ctx.db, PERIOD(ctx.co));
  const exOnly = ctx.tax('purchase', '5% EX ONLY');
  const customs = accountId(ctx, '420400');
  const journal = search(ctx.db, 'account.journal').find((j) => j.company_id === ctx.co && j.type === 'general');
  const entry = {
    move_type: 'entry', date: '2026-01-28', company_id: ctx.co, journal_id: journal.id,
    line_ids: [{ account_id: customs, debit: 300, credit: 0, tax_ids: [exOnly] }, { account_id: accountId(ctx, '121000'), debit: 0, credit: 300 }],
  };
  const draft = { ...entry, ...models['account.move'].onchange(entry, 'line_ids', ctx.db) };
  const taxLine = draft.line_ids.find((l) => l.tax_repartition_line_id != null || l.tax_id === exOnly && !l.tax_ids?.length);
  assert.equal(taxLine.use_in_tax_closing, false);
  const r = create(ctx.db, 'account.move', draft);
  ctx.db = postMove(r.db, r.id);
  // A customs duty booked straight to the Customs account, with no tax.
  manualEntry(ctx, '2026-01-29', [[customs, 80, 0], [accountId(ctx, '121000'), 0, 80]]);
  const after = taxReturnBoxes(ctx.db, PERIOD(ctx.co));
  assert.deepEqual(after.boxes.map((b) => [b.code, b.base, b.tax]), before.boxes.map((b) => [b.code, b.base, b.tax]));
  assert.equal(after.totals.unreported, 0);
  assert.doesNotThrow(() => validateTaxReturnPeriod(ctx.db, { date_from: '2026-01-01', date_to: '2026-01-31', company_id: ctx.co }));
});

test('UAE-1 review 5: a synced review of an incomplete VAT201 return is rejected', () => {
  const ctx = uaeCompany();
  postAll(ctx);
  const type = search(ctx.db, 'account.return.type').find((t) => (t.company_id ?? 1) === ctx.co) ?? search(ctx.db, 'account.return.type')[0];
  const ret = create(ctx.db, 'account.return', { type_id: type.id, company_id: ctx.co, date_from: '2026-01-01', date_to: '2026-01-31', state: 'new' });
  ctx.db = ret.db;
  // Booked VAT tagged only with a base grid passes the anomaly checks but reaches no box.
  manualEntry(ctx, '2026-01-30', [[accountId(ctx, '251000'), 0, 6, { tax_name: '5% DU', tax_side: 'sale', tax_tag_ids: [gridTag(ctx, 'VAT201 1b Base')] }], [accountId(ctx, '121000'), 6, 0]]);
  // Review every anomaly check, so only box completeness can stop the synced transition.
  ctx.db = refreshReturnChecks(ctx.db, ret.id);
  const reviewedChecks = read(ctx.db, 'account.return', ret.id).checks.map((c) => ({ ...c, review_status: 'reviewed' }));
  ctx.db = write(ctx.db, 'account.return', ret.id, { checks: reviewedChecks });
  assert.throws(() => write(ctx.db, 'account.return', ret.id, { state: 'reviewed' }), /is on no return box/);
});

test('UAE-1 review 5: a 100% division tax needs its own inclusion and 100% repartition', () => {
  const ctx = uaeCompany();
  const exOnly = ctx.tax('purchase', '5% EX ONLY');
  assert.throws(() => write(ctx.db, 'account.tax', exOnly, { price_include_override: null }), /below 100%/);
  const rows = read(ctx.db, 'account.tax', exOnly).invoice_repartition_line_ids;
  const offset = [...rows, { repartition_type: 'tax', factor_percent: -100, account_id: accountId(ctx, '251000') }];
  assert.throws(() => write(ctx.db, 'account.tax', exOnly, { invoice_repartition_line_ids: offset }), /exactly 100% of the price/);
  // The company price default no longer matters once the tax carries its own inclusion.
  ctx.db = write(ctx.db, 'res.company', ctx.co, { account_price_include: 'tax_excluded' });
  const bill = invoice(ctx, 'in_invoice', ctx.p.vendX, '2026-01-25', 120, exOnly);
  const move = read(bill.db, 'account.move', bill.id);
  assert.equal(move.amount_total, 120);
});

test('UAE-1 review 6: recomputing a full-price entry keeps its gross with offsetting splits', () => {
  const ctx = uaeCompany();
  const customs = accountId(ctx, '420400');
  const other = accountId(ctx, '121000');
  const split = create(ctx.db, 'account.tax', {
    name: 'Split customs', type_tax_use: 'purchase', amount: 100, amount_type: 'division', price_include_override: 'tax_included', company_id: ctx.co,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 150, account_id: customs },
      { repartition_type: 'tax', factor_percent: -50, account_id: accountId(ctx, '131000') },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 150, account_id: customs },
      { repartition_type: 'tax', factor_percent: -50, account_id: accountId(ctx, '131000') },
    ],
  });
  ctx.db = split.db;
  const journal = search(ctx.db, 'account.journal').find((j) => j.company_id === ctx.co && j.type === 'general');
  const entry = {
    move_type: 'entry', date: '2026-01-28', company_id: ctx.co, journal_id: journal.id,
    line_ids: [{ account_id: customs, debit: 100, credit: 0, tax_ids: [split.id] }, { account_id: other, debit: 0, credit: 100 }],
  };
  const first = { ...entry, ...models['account.move'].onchange(entry, 'line_ids', ctx.db) };
  const again = { ...first, ...models['account.move'].onchange(first, 'line_ids', ctx.db) };
  const net = (m) => m.line_ids.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
  assert.equal(net(first), 0);
  assert.equal(net(again), 0);
  const r = create(ctx.db, 'account.move', again);
  assert.doesNotThrow(() => postMove(r.db, r.id));
});

test('UAE-1 review 7: clearing an included-tax journal line drops its old tax split', () => {
  const ctx = uaeCompany();
  const included = create(ctx.db, 'account.tax', {
    name: 'Included 10%', type_tax_use: 'purchase', amount: 10, amount_type: 'percent', price_include_override: 'tax_included', company_id: ctx.co,
  });
  ctx.db = included.db;
  const expense = accountId(ctx, '420400');
  const journal = search(ctx.db, 'account.journal').find((j) => j.company_id === ctx.co && j.type === 'general');
  const entry = {
    move_type: 'entry', date: '2026-01-28', company_id: ctx.co, journal_id: journal.id,
    line_ids: [{ account_id: expense, debit: 110, credit: 0, tax_ids: [included.id] }, { account_id: accountId(ctx, '121000'), debit: 0, credit: 110 }],
  };
  const first = { ...entry, ...models['account.move'].onchange(entry, 'line_ids', ctx.db) };
  const cleared = { ...first, line_ids: first.line_ids.map((l) => (l.tax_ids?.length ? { ...l, debit: 0, credit: 0 } : l.tax_id ? l : { ...l, credit: 0 })) };
  const again = { ...cleared, ...models['account.move'].onchange(cleared, 'line_ids', ctx.db) };
  assert.deepEqual(again.line_ids.filter((l) => (Number(l.debit) || 0) || (Number(l.credit) || 0)), []);
});

test('UAE-1 review 8: lines the tax computation zeroed keep their split on save and post', () => {
  const ctx = uaeCompany();
  const expense = accountId(ctx, '420400');
  const levy = create(ctx.db, 'account.tax', { name: 'Included levy', type_tax_use: 'purchase', amount: 50, amount_type: 'fixed', price_include_override: 'tax_included', company_id: ctx.co });
  ctx.db = levy.db;
  const group = create(ctx.db, 'account.tax', {
    name: 'Customs group', type_tax_use: 'purchase', amount: 0, amount_type: 'group', company_id: ctx.co, children_tax_ids: [ctx.tax('purchase', '5% EX ONLY')],
  });
  ctx.db = group.db;
  const journal = search(ctx.db, 'account.journal').find((j) => j.company_id === ctx.co && j.type === 'general');
  for (const [taxId, amount] of [[levy.id, 50], [group.id, 70]]) {
    const entry = {
      move_type: 'entry', date: '2026-01-28', company_id: ctx.co, journal_id: journal.id,
      line_ids: [{ account_id: expense, debit: amount, credit: 0, tax_ids: [taxId] }, { account_id: accountId(ctx, '121000'), debit: 0, credit: amount }],
    };
    const first = { ...entry, ...models['account.move'].onchange(entry, 'line_ids', ctx.db) };
    const again = { ...first, ...models['account.move'].onchange(first, 'line_ids', ctx.db) };
    const debits = (m) => m.line_ids.reduce((s, l) => s + (Number(l.debit) || 0), 0);
    assert.equal(debits(first), amount);
    assert.equal(debits(again), amount);
    const r = create(ctx.db, 'account.move', again);
    const posted = postMove(r.db, r.id);
    assert.equal(debits(read(posted, 'account.move', r.id)), amount);
  }
});

test('UAE-1 review 9: a scheduled storno reversal of a customs entry posts as the negated source', () => {
  const ctx = uaeCompany();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { account_storno: true });
  const customs = accountId(ctx, '420400');
  const journal = search(ctx.db, 'account.journal').find((j) => j.company_id === ctx.co && j.type === 'general');
  const entry = {
    move_type: 'entry', date: '2026-01-28', company_id: ctx.co, journal_id: journal.id,
    line_ids: [{ account_id: customs, debit: 300, credit: 0, tax_ids: [ctx.tax('purchase', '5% EX ONLY')] }, { account_id: accountId(ctx, '121000'), debit: 0, credit: 300 }],
  };
  const r = create(ctx.db, 'account.move', { ...entry, ...models['account.move'].onchange(entry, 'line_ids', ctx.db) });
  ctx.db = postMove(r.db, r.id);
  ctx.db = reverseEntry(ctx.db, read(ctx.db, 'account.move', r.id), { date: '2026-02-05', scheduled: true }).db;
  ctx.db = postAutoPostMoves(ctx.db, '2026-02-05');
  const reversal = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === r.id);
  assert.equal(reversal.state, 'posted');
  const cols = (m) => m.line_ids.map((l) => [l.account_id, Number(l.debit) || 0, Number(l.credit) || 0]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  assert.deepEqual(cols(reversal), cols(read(ctx.db, 'account.move', r.id)).map(([a, d, c]) => [a, -d || 0, -c || 0]).sort((a, b) => a[0] - b[0] || a[1] - b[1]));
  const meta = (m) => m.line_ids.map((l) => JSON.stringify([l.account_id, l.tax_id ?? null, [...(l.tax_tag_ids ?? [])].sort(), l.use_in_tax_closing ?? null])).sort();
  assert.deepEqual(meta(reversal), meta(read(ctx.db, 'account.move', r.id)));
});

test('UAE-1 review 10: a storno reversal whose tax grids were changed does not post with them', () => {
  const ctx = uaeCompany();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { account_storno: true });
  const customs = accountId(ctx, '420400');
  const journal = search(ctx.db, 'account.journal').find((j) => j.company_id === ctx.co && j.type === 'general');
  const entry = {
    move_type: 'entry', date: '2026-01-28', company_id: ctx.co, journal_id: journal.id,
    line_ids: [{ account_id: customs, debit: 300, credit: 0, tax_ids: [ctx.tax('purchase', '5% EX ONLY')] }, { account_id: accountId(ctx, '121000'), debit: 0, credit: 300 }],
  };
  const r = create(ctx.db, 'account.move', { ...entry, ...models['account.move'].onchange(entry, 'line_ids', ctx.db) });
  ctx.db = postMove(r.db, r.id);
  const rev = reverseEntry(ctx.db, read(ctx.db, 'account.move', r.id), { date: '2026-02-05', scheduled: true });
  const wrongGrid = gridTag(ctx, 'VAT201 9 Tax');
  const draft = read(rev.db, 'account.move', rev.id);
  ctx.db = write(rev.db, 'account.move', rev.id, {
    line_ids: draft.line_ids.map((l) => (l.tax_id != null && !l.tax_ids?.length ? { ...l, tax_tag_ids: [wrongGrid] } : l)),
  });
  ctx.db = postAutoPostMoves(ctx.db, '2026-02-05', { onError: () => {} });
  const posted = (ctx.db.records['account.move'] ?? []).filter((m) => m.state === 'posted' && m.reversed_entry_id === r.id);
  assert.ok(!posted.some((m) => m.line_ids.some((l) => (l.tax_tag_ids ?? []).includes(wrongGrid))));
});

/** Post `lines` as a manual entry, schedule its storno reversal, apply `tamper` to the draft lines, auto-post; returns the reversal. */
function stornoOf(ctx, lines, tamper = (l) => l) {
  ctx.db = write(ctx.db, 'res.company', ctx.co, { account_storno: true });
  const id = manualEntry(ctx, '2026-01-28', lines);
  const rev = reverseEntry(ctx.db, read(ctx.db, 'account.move', id), { date: '2026-01-30', scheduled: true });
  const draft = read(rev.db, 'account.move', rev.id);
  const tampered = draft.line_ids.map(tamper);
  ctx.db = JSON.stringify(tampered) === JSON.stringify(draft.line_ids) ? rev.db : write(rev.db, 'account.move', rev.id, { line_ids: tampered });
  ctx.db = postAutoPostMoves(ctx.db, '2026-01-30', { onError: () => {} });
  return read(ctx.db, 'account.move', rev.id);
}

test('UAE-1 review 11: storno reversals keep VAT201 tax flags and adjustment boxes of their source', () => {
  // A taxed VAT line: an unedited reversal cancels its box; a changed zero-tax flag cannot post.
  const vatLine = (ctx) => [[accountId(ctx, '251000'), 0, 5, { tax_name: '5% DU', tax_side: 'sale', tax_tag_ids: [gridTag(ctx, 'VAT201 1b Tax')] }], [accountId(ctx, '121000'), 5, 0]];
  let ctx = uaeCompany();
  assert.equal(stornoOf(ctx, vatLine(ctx)).state, 'posted');
  assert.equal(boxesOf(ctx.db, ctx.co)['1b'].tax, 0);
  ctx = uaeCompany();
  assert.notEqual(stornoOf(ctx, vatLine(ctx), (l) => (l.tax_name ? { ...l, tax_zero: true } : l)).state, 'posted');
  // A manual adjustment: unchanged it reverses in its own box; with another adjustment grid it cannot post.
  const adjustment = (ctx) => [[accountId(ctx, '251000'), 7, 0, { tax_tag_ids: [gridTag(ctx, 'VAT201 1b Adjustment')] }], [accountId(ctx, '121000'), 0, 7]];
  ctx = uaeCompany();
  assert.equal(stornoOf(ctx, adjustment(ctx)).state, 'posted');
  assert.equal(boxesOf(ctx.db, ctx.co)['1b'].adjustment, 0);
  ctx = uaeCompany();
  const other = gridTag(ctx, 'VAT201 1a Adjustment');
  assert.notEqual(stornoOf(ctx, adjustment(ctx), (l) => ((l.tax_tag_ids ?? []).length ? { ...l, tax_tag_ids: [other] } : l)).state, 'posted');
  assert.throws(() => postMove(ctx.db, search(ctx.db, 'account.move').find((m) => m.is_storno && m.state === 'draft').id), /must keep the taxes and tax grids/);
});

test('UAE-1 review 12: storno reversals keep line classification and base-line taxes', () => {
  const vatLine = (ctx) => [[accountId(ctx, '251000'), 0, 5, { tax_name: '5% DU', tax_side: 'sale', tax_tag_ids: [gridTag(ctx, 'VAT201 1b Tax')] }], [accountId(ctx, '121000'), 5, 0]];
  let ctx = uaeCompany();
  // Reclassifying a reversal line as COGS is refused (on the entry itself, and by the storno mirror check).
  assert.throws(() => stornoOf(ctx, vatLine(ctx), (l) => (l.tax_name ? { ...l, display_type: 'cogs' } : l)), /COGS lines|must keep the taxes/);
  assert.ok(!(ctx.db.records['account.move'] ?? []).some((m) => m.is_storno && m.state === 'posted'));
  // A taxed manual entry: unedited, the reversal nets the base to zero; with another base-line tax it cannot post.
  const taxed = (ctx) => [[accountId(ctx, '420400'), 100, 0, { tax_ids: [ctx.tax('purchase', '5%')] }], [accountId(ctx, '121000'), 0, 105]];
  ctx = uaeCompany();
  assert.equal(stornoOf(ctx, taxed(ctx)).state, 'posted');
  assert.equal(boxesOf(ctx.db, ctx.co)['9'].base, 0);
  ctx = uaeCompany();
  const other = ctx.tax('purchase', '5% R C');
  assert.notEqual(stornoOf(ctx, taxed(ctx), (l) => ((l.tax_ids ?? []).length ? { ...l, tax_ids: [other] } : l)).state, 'posted');
});
