import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, search } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { setCompanies } from './models/company.js';
import { purchaseReportLines } from './models/purchaseReport.js';
import { createCompanyWithDefaultInvoiceJournals } from './test-support/accounting-company.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { display } = await import('./ui.jsx');
const { List, visibleListColumns } = await import('./views/List.jsx');
const { Pie } = await import('./views/Graph.jsx');
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');

/** Two companies, USD (current) and EUR: one order each, consolidated into USD. */
function twoCurrencies() {
  const p = create(seed(), 'product', { name: 'Analysis widget', type: 'goods', purchase_method: 'receive', cost: 10, uom_id: 1, categ_id: 1 });
  const eur = search(p.db, 'res.currency').find((c) => c.name === 'EUR');
  const co = createCompanyWithDefaultInvoiceJournals(p.db, { name: 'EUR Purchases Co', currency_id: eur.id });
  const home = create(co.db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: p.id, qty: 1, price_unit: 100, tax: 0 }] });
  const away = create(home.db, 'purchase.order', { partner_id: 7, company_id: co.id, order_line: [{ product_id: p.id, qty: 2, price_unit: 45, tax: 0 }] });
  const db = setCompanies(away.db, { current: 1, allowed: [1, co.id] });
  return { db, eur, co, rows: purchaseReportLines(db).filter((r) => [home.id, away.id].includes(r.order_id)) };
}

const render = (db, records, groupBy = []) => renderToStaticMarkup(createElement(List, { db, model: 'purchase.report', records, open: () => {}, selected: new Set(), setSelected: () => {}, groupBy }));
// Cell text for assertions: keep only the text runs between tags (nothing is stripped, so no markup can remain).
const textOf = (cell) => [...`>${cell}<`.matchAll(/>([^<>]*)</g)].map((m) => m[1]).join('').replace(/[‎‏⁦-⁩]/g, '').trim();
const cells = (html) => [...html.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => textOf(m[1]));

test('purchase analysis list shows consolidated amounts in the report currency and totals them without converting again', () => {
  const { db, rows } = twoCurrencies();
  const field = models['purchase.report'].fields.price_total;
  const [home, away] = rows;
  assert.equal(away.company_id !== home.company_id, true);
  // The EUR company's row is labelled in the reporting currency it holds, exactly like the home row.
  assert.equal(display(db, field, away.price_total, away), display(db, field, 100, home));
  const { cols } = visibleListColumns(models['purchase.report'], db, {});
  const at = cols.indexOf('price_total');
  assert.ok(at >= 0);
  const footer = cells(render(db, rows).match(/<tfoot>[\s\S]*?<\/tfoot>/)[0]);
  assert.match(footer[at + 1], /200\.00/, 'the footer adds the consolidated amounts: 100 + 100');
  const group = cells(render(db, rows, ['partner_id']).match(/<tr[^>]*class="group-row"[^>]*>[\s\S]*?<\/tr>/)[0]);
  assert.match(group[at], /200\.00/, 'so does the group subtotal');
});

test('purchase analysis list shows a dash for unavailable totals, also without a configured currency', () => {
  const { db, rows, eur } = twoCurrencies();
  const { cols } = visibleListColumns(models['purchase.report'], db, {});
  const at = cols.indexOf('price_total');
  // No rate to consolidate the EUR company: its amounts are unavailable, so the total is too.
  const noRate = { ...db, records: { ...db.records, 'res.currency': db.records['res.currency'].map((c) => (c.id === eur.id ? { ...c, rate_ids: [] } : c)) } };
  const unrated = purchaseReportLines(noRate).filter((r) => rows.some((x) => x.id === r.id));
  assert.equal(cells(render(noRate, unrated).match(/<tfoot>[\s\S]*?<\/tfoot>/)[0])[at + 1], '—');
  // No company currency at all: rendering must not fail, and the totals are a dash.
  const bare = { ...noRate, records: { ...noRate.records, 'res.company': noRate.records['res.company'].map((c) => ({ ...c, currency_id: null })) } };
  const bareRows = purchaseReportLines(bare).filter((r) => rows.some((x) => x.id === r.id));
  assert.equal(cells(render(bare, bareRows).match(/<tfoot>[\s\S]*?<\/tfoot>/)[0])[at + 1], '—');
});

test('purchase analysis pie shows no shares when a group is unavailable; the data table keeps every value', () => {
  const data = [{ key: 1, label: 'Known vendor', value: 100 }, { key: 2, label: 'Unrated vendor', value: null }];
  const fmt = (v) => (v == null ? '—' : String(v));
  const strict = renderToStaticMarkup(createElement(Pie, { data, fmt, complete: true }));
  assert.doesNotMatch(strict, /100%/);
  assert.match(strict, /Shares cannot be shown/);
  // Measures that do not need every row (counts, averages) keep their pie.
  assert.match(renderToStaticMarkup(createElement(Pie, { data, fmt })), /Known vendor/);
  // The report's amounts are complete-data measures, so its graph passes `complete` to the pie.
  assert.equal(models['purchase.report'].fields.untaxed_total.unavailableIfNull, true);
  assert.equal(models['purchase.report'].fields.price_total.unavailableIfNull, true);
});
