import './models/index.js';
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { inflateSync } from 'node:zlib';
import { setupDom, find } from './test-support/dom.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { creditNote, payMove, postMove } from './models/accounting.js';
import { createCompany } from './models/company.js';
import { upsertCurrencyRate } from './models/currency.js';
import { appliedValue, creditWarning, journalCards, taxBaseTotal, taxClosingSpec, taxReport, taxesByGrid, taxesByTax, validateTaxReturnPeriod } from './models/finance.js';
import { invoiceConversionDate, invoiceCurrencyRate, journalItems } from './models/ledger.js';
import { companyAmount, companySum } from './models/money.js';
import { taxBoxItems } from './models/taxExport.js';
import { invoiceKpis } from './dashboardKpis.js';
import { menusFor, models } from './models/index.js';
import { taxSnapshot } from './models/taxes.js';
import { translate } from './i18n.js';
import { generateInvoicePdf } from '../server/invoicePdf.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const classOf = (node) => props(node)?.className ?? node?.className ?? '';
const hasClass = (node, cls) => typeof classOf(node) === 'string' && classOf(node).split(/\s+/).includes(cls);
const leafFor = (sectionLabel, key) => {
  const top = menusFor('accounting').find((m) => m.label === sectionLabel);
  const direct = top.children.find((c) => c.key === key);
  if (direct) return direct;
  for (const child of top.children) {
    const nested = child.children?.find((c) => c.key === key);
    if (nested) return nested;
  }
  return null;
};

function setupCurrencyFixture() {
  let db = seed();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  db = upsertCurrencyRate(db, eur.id, { date: '2026-01-01', rate: 0.8 });
  db = upsertCurrencyRate(db, eur.id, { date: '2026-02-01', rate: 0.5 });
  const partner = search(db, 'res.partner').find((p) => p.customer_rank > 0) ?? search(db, 'res.partner')[0];
  const vendor = search(db, 'res.partner').find((p) => p.supplier_rank > 0) ?? search(db, 'res.partner')[0];
  const product = search(db, 'product')[0];
  const saleTax = read(db, 'account.tax', read(db, 'res.company', 1).account_sale_tax_id);
  const purchaseTax = read(db, 'account.tax', read(db, 'res.company', 1).account_purchase_tax_id);
  return { db, eur, partner, vendor, product, saleTax, purchaseTax };
}

function inspectPdfText(pdfBuffer) {
  const raw = pdfBuffer.toString('latin1');
  const cmaps = new Map();
  const pageFontRefs = {};
  const contentStreams = [];
  for (const m of raw.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g)) {
    const objId = m[1];
    const body = m[2];
    if (body.includes('/Font <<')) {
      for (const fm of body.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) pageFontRefs[fm[1]] = fm[2];
    }
    if (body.includes('/ToUnicode')) {
      const um = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(body);
      if (um) pageFontRefs[`obj_${objId}`] = um[1];
    }
    if (!body.includes('stream\n') || !body.includes('\nendstream')) continue;
    const objStart = pdfBuffer.indexOf(Buffer.from(m[0].slice(0, 40), 'latin1'));
    const rawStart = pdfBuffer.indexOf(Buffer.from('stream\n', 'latin1'), objStart) + 7;
    const rawEnd = pdfBuffer.indexOf(Buffer.from('\nendstream', 'latin1'), rawStart);
    let data = pdfBuffer.subarray(rawStart, rawEnd);
    if (body.includes('/FlateDecode')) data = inflateSync(data);
    const txt = data.toString('latin1');
    if (txt.includes('begincmap')) {
      const cmap = new Map();
      for (const rm of txt.matchAll(/<([0-9a-f]+)>\s+<([0-9a-f]+)>\s+\[([^\]]+)\]/gi)) {
        let cid = parseInt(rm[1], 16);
        for (const gm of rm[3].matchAll(/<([0-9a-f]*)>/gi)) {
          let u = '';
          for (let i = 0; i < gm[1].length; i += 4) u += String.fromCodePoint(parseInt(gm[1].slice(i, i + 4), 16));
          cmap.set(cid.toString(16).padStart(4, '0').toLowerCase(), u);
          cid++;
        }
      }
      for (const bm of txt.matchAll(/beginbfchar([\s\S]*?)endbfchar/gi)) {
        for (const pm of bm[1].matchAll(/<([0-9a-f]+)>\s+<([0-9a-f]*)>/gi)) {
          let u = '';
          for (let i = 0; i < pm[2].length; i += 4) u += String.fromCodePoint(parseInt(pm[2].slice(i, i + 4), 16));
          cmap.set(pm[1].toLowerCase(), u);
        }
      }
      cmaps.set(objId, cmap);
    } else if (txt.includes('BT') && txt.includes('TJ')) {
      contentStreams.push(txt);
    }
  }
  const chunks = [];
  for (const stream of contentStreams) {
    let activeFont = null;
    for (const token of stream.matchAll(/\/(F\d+)\s+[\d.]+\s+Tf|<([0-9a-f]+)>|\[([^\]]+)\]\s*TJ/gi)) {
      if (token[1]) activeFont = token[1];
      else {
        const fontObj = pageFontRefs[activeFont];
        const cmap = cmaps.get(pageFontRefs[`obj_${fontObj}`]);
        const hexParts = token[3] ? [...token[3].matchAll(/<([0-9a-f]+)>/gi)].map((x) => x[1]) : [token[2]];
        let decoded = '';
        for (const hex of hexParts) {
          for (let i = 0; i < hex.length; i += 4) {
            decoded += cmap?.get(hex.slice(i, i + 4).toLowerCase()) ?? '';
          }
        }
        if (decoded) chunks.push(decoded);
      }
    }
  }
  return chunks.join(' ');
}

async function mountView(renderElement, initialDb) {
  const prevStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => { mem.clear(); },
  };
  setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  await initStore();
  await commit(initialDb);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => root.render(renderElement(React)));
  return {
    React,
    host,
    getDb,
    commit,
    render: async (el) => React.act(async () => root.render(el(React))),
    done: async () => {
      await React.act(async () => root.unmount());
      globalThis.localStorage = prevStorage;
    },
  };
}

test('invoice_currency_rate defaults from company currency rate on invoice date and recomputes when date or currency changes', () => {
  const { db, eur, partner, product } = setupCurrencyFixture();
  const created = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    currency_id: eur.id,
    invoice_date: '2026-01-15',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 80, tax: 0 }],
  });
  let inv = read(created.db, 'account.move', created.id);
  assert.equal(inv.invoice_currency_rate, 0.8);
  assert.equal(inv.taxable_supply_date ?? null, null);

  const febDb = write(created.db, 'account.move', created.id, { invoice_date: '2026-02-10' });
  inv = read(febDb, 'account.move', created.id);
  assert.equal(inv.invoice_currency_rate, 0.5);

  const companyCurrId = read(febDb, 'res.company', 1).currency_id;
  const homeDb = write(febDb, 'account.move', created.id, { currency_id: companyCurrId });
  assert.equal(read(homeDb, 'account.move', created.id).invoice_currency_rate, 1);

  const backEurDb = write(homeDb, 'account.move', created.id, { currency_id: eur.id });
  assert.equal(read(backEurDb, 'account.move', created.id).invoice_currency_rate, 0.5);
});

test('manual invoice_currency_rate override on draft controls all company-currency move line amounts and posted invoices keep their rate', () => {
  const { db, eur, partner, product, saleTax } = setupCurrencyFixture();
  const term = create(db, 'account.payment.term', {
    name: '2% 10 Days',
    early_discount: true,
    discount_percent: 2,
    discount_days: 10,
    discount_tax_computation: 'included',
    line_ids: [{ value: 100, value_type: 'percent', nb_days: 30, delay_type: 'days_after' }],
  });
  const snap = taxSnapshot(saleTax, term.db);
  const inv = create(term.db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    currency_id: eur.id,
    invoice_date: '2026-01-15',
    invoice_payment_term_id: term.id,
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 100, ...snap }],
  });
  assert.equal(read(inv.db, 'account.move', inv.id).invoice_currency_rate, 0.8);

  // Override rate on draft to 0.4 (1 USD = 0.4 EUR, so 100 EUR = 250 USD, 14% tax = 35 USD, total = 285 USD)
  const overriddenDb = write(inv.db, 'account.move', inv.id, { invoice_currency_rate: 0.4 });
  const draft = read(overriddenDb, 'account.move', inv.id);
  assert.equal(draft.invoice_currency_rate, 0.4);
  assert.equal(draft.amount_tax_signed, 35);
  assert.equal(draft.amount_total_signed, 285);

  const postedDb = postMove(overriddenDb, inv.id);
  const posted = read(postedDb, 'account.move', inv.id);
  assert.equal(posted.invoice_currency_rate, 0.4);

  const arLine = posted.line_ids.find((l) => l.debit > 0);
  const incomeLine = posted.line_ids.find((l) => Array.isArray(l.invoice_sources) && l.invoice_sources.length > 0);
  const taxLine = posted.line_ids.find((l) => l.tax_id === saleTax.id);
  assert.equal(arLine.debit, 285);
  assert.equal(arLine.amount_currency, 114);
  assert.equal(arLine.discount_balance, 5.7);
  assert.equal(incomeLine.credit, 250);
  assert.equal(incomeLine.amount_currency, -100);
  assert.equal(incomeLine.invoice_sources[0].amount, 250);
  assert.equal(taxLine.credit, 35);
  assert.equal(taxLine.tax_base, 250);
  assert.equal(taxLine.amount_currency, -14);

  // Updating res.currency rates afterwards must not alter the posted invoice's rate or amounts.
  const laterRateDb = upsertCurrencyRate(postedDb, eur.id, { date: '2026-01-15', rate: 0.9 });
  const stillPosted = read(laterRateDb, 'account.move', inv.id);
  assert.equal(stillPosted.invoice_currency_rate, 0.4);
  assert.equal(invoiceCurrencyRate(laterRateDb, stillPosted), 0.4);

  // Guard refuses editing invoice_currency_rate on a posted move (diff-verifiable).
  const forged = {
    ...laterRateDb,
    records: {
      ...laterRateDb.records,
      'account.move': laterRateDb.records['account.move'].map((m) => (m.id === inv.id ? { ...m, invoice_currency_rate: 0.9 } : m)),
    },
  };
  assert.throws(() => applyDiff(laterRateDb, diffDb(laterRateDb, forged), { isAdmin: true }), /Posted entries cannot be edited/);

  // Guard refuses non-positive rates on draft, non-1 rate on company currency, and rate on journal entries (diff-verifiable).
  const zeroRate = {
    ...overriddenDb,
    records: {
      ...overriddenDb.records,
      'account.move': overriddenDb.records['account.move'].map((m) => (m.id === inv.id ? { ...m, invoice_currency_rate: 0 } : m)),
    },
  };
  assert.throws(() => applyDiff(overriddenDb, diffDb(overriddenDb, zeroRate), { isAdmin: true }), /strictly positive/);

  const companyCurrInv = create(overriddenDb, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    invoice_date: '2026-01-15',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 100, tax: 0 }],
  });
  const forgedCompanyRate = {
    ...companyCurrInv.db,
    records: {
      ...companyCurrInv.db.records,
      'account.move': companyCurrInv.db.records['account.move'].map((m) => (m.id === companyCurrInv.id ? { ...m, invoice_currency_rate: 2 } : m)),
    },
  };
  assert.throws(() => applyDiff(companyCurrInv.db, diffDb(companyCurrInv.db, forgedCompanyRate), { isAdmin: true }), /must be 1/);

  const miscEntry = create(overriddenDb, 'account.move', {
    move_type: 'entry',
    date: '2026-01-15',
    line_ids: [],
  });
  const forgedEntryRate = {
    ...miscEntry.db,
    records: {
      ...miscEntry.db.records,
      'account.move': miscEntry.db.records['account.move'].map((m) => (m.id === miscEntry.id ? { ...m, invoice_currency_rate: 0.8 } : m)),
    },
  };
  assert.throws(() => applyDiff(miscEntry.db, diffDb(miscEntry.db, forgedEntryRate), { isAdmin: true }), /only valid on invoices/);
});

test('taxable_supply_date drives currency conversion and tax report period selection instead of invoice_date', () => {
  const { db: base, eur, partner, vendor, product, saleTax, purchaseTax } = setupCurrencyFixture();
  const tag = create(base, 'account.account.tag', { name: 'Output VAT Grid', applicability: 'taxes' });
  const taggedSaleTax = create(tag.db, 'account.tax', {
    name: 'Tagged VAT 14%',
    type_tax_use: 'sale',
    amount: 14,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: saleTax.invoice_repartition_line_ids.find((r) => r.repartition_type === 'tax')?.account_id, tag_ids: [tag.id] },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: saleTax.refund_repartition_line_ids.find((r) => r.repartition_type === 'tax')?.account_id, tag_ids: [tag.id] },
    ],
  });
  const db = taggedSaleTax.db;
  const activeSaleTax = read(db, 'account.tax', taggedSaleTax.id);
  const saleSnap = taxSnapshot(activeSaleTax, db);
  const purchaseSnap = taxSnapshot(purchaseTax, db);

  // Customer invoice dated in Feb (rate 0.5) with taxable_supply_date in Jan (rate 0.8)
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    currency_id: eur.id,
    invoice_date: '2026-02-10',
    taxable_supply_date: '2026-01-20',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 80, ...saleSnap }],
  });
  let draftInv = read(inv.db, 'account.move', inv.id);
  assert.equal(invoiceConversionDate(draftInv), '2026-01-20');
  assert.equal(draftInv.invoice_currency_rate, 0.8);

  // Vendor bill dated in Jan (rate 0.8) with taxable_supply_date in Feb (rate 0.5)
  const bill = create(inv.db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: vendor.id,
    currency_id: eur.id,
    invoice_date: '2026-01-25',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 50, ...purchaseSnap }],
  });
  assert.equal(read(bill.db, 'account.move', bill.id).invoice_currency_rate, 0.8);
  const billUpdated = write(bill.db, 'account.move', bill.id, { taxable_supply_date: '2026-02-05' });
  assert.equal(read(billUpdated, 'account.move', bill.id).invoice_currency_rate, 0.5);

  let postedDb = postMove(billUpdated, inv.id);
  postedDb = postMove(postedDb, bill.id);

  // Conversion amounts:
  // Invoice: 80 EUR at 0.8 = 100 USD base, 14% VAT = 14 USD output tax
  // Bill: 50 EUR at 0.5 = 100 USD base, 14% VAT = 14 USD input tax
  const postedInv = read(postedDb, 'account.move', inv.id);
  const postedBill = read(postedDb, 'account.move', bill.id);
  assert.equal(postedInv.line_ids.find((l) => l.tax_id === activeSaleTax.id && !l.tax_grid_base).credit, 14);
  assert.equal(postedBill.line_ids.find((l) => l.tax_id === purchaseTax.id && !l.tax_grid_base).debit, 14);

  // Tax report period selection uses taxable_supply_date instead of invoice_date:
  // Jan 2026 includes the Feb-dated invoice (taxable_supply_date 2026-01-20) and excludes the Jan-dated bill (taxable_supply_date 2026-02-05).
  const janPeriod = { from: '2026-01-01', to: '2026-01-31', company_id: 1 };
  const febPeriod = { from: '2026-02-01', to: '2026-02-28', company_id: 1 };

  const janReport = taxReport(postedDb, janPeriod);
  const febReport = taxReport(postedDb, febPeriod);
  assert.equal(janReport.output, 14);
  assert.equal(janReport.input, 0);
  assert.equal(febReport.output, 0);
  assert.equal(febReport.input, 14);

  // taxesByTax, taxesByGrid, and taxBaseTotal follow the same period selection:
  assert.equal(taxesByTax(postedDb, janPeriod).find((r) => r.side === 'sale')?.tax, 14);
  assert.equal(taxesByTax(postedDb, janPeriod).some((r) => r.side === 'purchase'), false);
  assert.equal(taxesByTax(postedDb, febPeriod).find((r) => r.side === 'purchase')?.tax, 14);
  assert.equal(taxesByTax(postedDb, febPeriod).some((r) => r.side === 'sale'), false);
  assert.equal(taxBaseTotal(postedDb, janPeriod, (i) => i.side === 'sale'), 100);
  assert.equal(taxBaseTotal(postedDb, febPeriod, (i) => i.side === 'purchase'), 100);
  assert.ok(taxesByGrid(postedDb, janPeriod).some((g) => g.id === tag.id && g.tax === 14));
  assert.equal(taxesByGrid(postedDb, febPeriod).some((g) => g.id === tag.id), false);

  // validateTaxReturnPeriod & taxClosingSpec also respect taxable_supply_date:
  const returnType = search(postedDb, 'account.return.type').find((rt) => (rt.company_id ?? 1) === 1);
  if (returnType) {
    const retCheck = validateTaxReturnPeriod(postedDb, { date_from: '2026-01-01', date_to: '2026-01-31', company_id: 1 });
    assert.equal(retCheck.output, 14);
    assert.equal(retCheck.input, 0);
    const closing = taxClosingSpec(postedDb, { id: 999, type_id: returnType.id, date_from: '2026-01-01', date_to: '2026-01-31', company_id: 1, state: 'draft' });
    assert.equal(closing.payable, 14);
  }
});

test('delivery_date defaults from latest done sale order picking and prints on PDF only when set', async () => {
  const { db: base, partner, vendor, product } = setupCurrencyFixture();
  const so = create(base, 'sale.order', {
    partner_id: partner.id,
    state: 'sale',
    order_line: [{ product_id: product.id, name: product.name, qty: 2, price_unit: 50 }],
  });
  // Pickings: two done outgoing pickings (latest = 2026-03-18), one ready picking (later scheduled_date ignored), one done incoming return ignored.
  let db = create(so.db, 'stock.picking', {
    sale_id: so.id,
    picking_type: 'outgoing',
    state: 'done',
    date_done: '2026-03-10',
    partner_id: partner.id,
  }).db;
  db = create(db, 'stock.picking', {
    sale_id: so.id,
    picking_type: 'outgoing',
    state: 'done',
    date_done: '2026-03-18',
    partner_id: partner.id,
  }).db;
  db = create(db, 'stock.picking', {
    sale_id: so.id,
    picking_type: 'outgoing',
    state: 'ready',
    scheduled_date: '2026-03-25',
    partner_id: partner.id,
  }).db;
  db = create(db, 'stock.picking', {
    sale_id: so.id,
    picking_type: 'incoming',
    state: 'done',
    date_done: '2026-03-29',
    partner_id: partner.id,
  }).db;
  // Dropship returns (return_of set) keep picking_type 'dropship' and must not be treated as delivery dates.
  db = create(db, 'stock.picking', {
    sale_id: so.id,
    picking_type: 'dropship',
    state: 'done',
    date_done: '2026-03-30',
    return_of: 1,
    partner_id: partner.id,
  }).db;

  const invWithPickings = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    sale_id: so.id,
    invoice_date: '2026-03-20',
    invoice_line_ids: [{ product_id: product.id, qty: 2, price_unit: 50, tax: 0 }],
  });
  assert.equal(read(invWithPickings.db, 'account.move', invWithPickings.id).delivery_date, '2026-03-18');

  const standaloneInv = create(invWithPickings.db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    invoice_date: '2026-03-20',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 50, tax: 0 }],
  });
  assert.equal(read(standaloneInv.db, 'account.move', standaloneInv.id).delivery_date ?? null, null);

  const postedWithDelivery = postMove(standaloneInv.db, invWithPickings.id);
  const postedWithoutDelivery = postMove(postedWithDelivery, standaloneInv.id);

  // Credit note preserves delivery_date from the customer invoice and prints it when set.
  const cn = creditNote(postedWithoutDelivery, read(postedWithoutDelivery, 'account.move', invWithPickings.id), { method: 'refund', date: '2026-03-21' });
  assert.equal(read(cn.db, 'account.move', cn.id).delivery_date, '2026-03-18');

  // Guard blocks delivery_date on vendor bills, invalid dates, and edits on posted invoices.
  assert.throws(() => create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: vendor.id,
    delivery_date: '2026-03-18',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 50, tax: 0 }],
  }), /only valid on customer invoices/);
  const forgedPostedDelivery = {
    ...postedWithoutDelivery,
    records: {
      ...postedWithoutDelivery.records,
      'account.move': postedWithoutDelivery.records['account.move'].map((m) => (m.id === invWithPickings.id ? { ...m, delivery_date: '2026-03-25' } : m)),
    },
  };
  assert.throws(() => applyDiff(postedWithoutDelivery, diffDb(postedWithoutDelivery, forgedPostedDelivery), { isAdmin: true }), /Posted entries cannot be edited/);

  const { PrintDoc } = await import('./views/PrintDoc.jsx');
  const ctxWith = await mountView(
    (React) => React.createElement(PrintDoc, { model: 'account.move', id: invWithPickings.id }),
    postedWithoutDelivery,
  );
  try {
    assert.match(ctxWith.host.textContent, /Delivery Date/);
    assert.match(ctxWith.host.textContent, /Mar 18, 2026/);
  } finally {
    await ctxWith.done();
  }

  const ctxWithout = await mountView(
    (React) => React.createElement(PrintDoc, { model: 'account.move', id: standaloneInv.id }),
    postedWithoutDelivery,
  );
  try {
    assert.doesNotMatch(ctxWithout.host.textContent, /Delivery Date/);
  } finally {
    await ctxWithout.done();
  }

  // Server PDF generator prints Delivery Date when set and omits when empty.
  const pdfWith = inspectPdfText(await generateInvoicePdf(postedWithoutDelivery, read(postedWithoutDelivery, 'account.move', invWithPickings.id), { lang: 'en' }));
  assert.ok(pdfWith.includes('Delivery Date') && pdfWith.includes('2026-03-18'));
  const pdfWithout = inspectPdfText(await generateInvoicePdf(postedWithoutDelivery, read(postedWithoutDelivery, 'account.move', standaloneInv.id), { lang: 'en' }));
  assert.ok(!pdfWithout.includes('Delivery Date'));
});

test('FormView shows invoice_currency_rate next to currency on foreign drafts, hides for company currency, and renders Arabic translations', async () => {
  const { db, eur, partner, product } = setupCurrencyFixture();
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    invoice_date: '2026-01-15',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 100, tax: 0 }],
  });

  const { FormView } = await import('./views/FormView.jsx');
  const leaf = leafFor('Customers', 'invoices');
  const ctx = await mountView(
    (React) => React.createElement(FormView, {
      leaf,
      id: String(inv.id),
      base: `#/accounting/${leaf.key}`,
      params: new URLSearchParams('view=form'),
    }),
    inv.db,
  );
  try {
    // Company currency invoice hides invoice_currency_rate
    assert.equal(find(ctx.host, (n) => n.tagName === 'INPUT' && props(n)?.id === 'f-invoice_currency_rate'), null);
    assert.ok(find(ctx.host, (n) => n.tagName === 'INPUT' && props(n)?.id === 'f-taxable_supply_date'), 'taxable_supply_date is visible on invoice form');

    // Switch currency to EUR -> invoice_currency_rate appears next to currency_id with help text
    const currSelect = find(ctx.host, (n) => n.tagName === 'SELECT' && props(n)?.id === 'f-currency_id');
    await ctx.React.act(async () => props(currSelect).onChange({ target: { value: String(eur.id) } }));

    const rateInput = find(ctx.host, (n) => n.tagName === 'INPUT' && props(n)?.id === 'f-invoice_currency_rate');
    assert.ok(rateInput, 'invoice_currency_rate appears next to currency_id for foreign currency');
    assert.equal(props(rateInput)?.value, 0.8);
    assert.ok(ctx.host.textContent.includes('Currency rate from company currency to document currency.'));
    assert.ok(find(ctx.host, (n) => hasClass(n, 'field-inline') && find(n, (c) => props(c)?.id === 'f-currency_id') && find(n, (c) => props(c)?.id === 'f-invoice_currency_rate')));

    // Edit rate in the draft FormView and save
    await ctx.React.act(async () => props(rateInput).onChange({ target: { value: '0.4' } }));
    const saveBtn = find(ctx.host, (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'Save');
    await ctx.React.act(async () => props(saveBtn).onClick());
    assert.equal(read(ctx.getDb(), 'account.move', inv.id).invoice_currency_rate, 0.4);

    // Post the invoice -> rate remains visible next to currency, becomes readonly, and keeps 0.4.
    const postedDb = postMove(ctx.getDb(), inv.id);
    await ctx.React.act(async () => { await ctx.commit(postedDb); });
    await ctx.render((React) => React.createElement(FormView, {
      leaf,
      id: String(inv.id),
      base: `#/accounting/${leaf.key}`,
      params: new URLSearchParams('view=form'),
    }));
    assert.equal(find(ctx.host, (n) => n.tagName === 'INPUT' && props(n)?.id === 'f-invoice_currency_rate'), null);
    assert.ok(ctx.host.textContent.includes('0.400000'));
  } finally {
    await ctx.done();
  }

  // Arabic translations for all new labels, help text, and validation messages
  assert.equal(translate(models['account.move'].fields.delivery_date.label, 'ar'), 'تاريخ التسليم');
  assert.equal(translate(models['account.move'].fields.taxable_supply_date.label, 'ar'), 'تاريخ التوريد الخاضع للضريبة');
  assert.equal(translate(models['account.move'].fields.invoice_currency_rate.label, 'ar'), 'سعر الصرف');
  assert.equal(translate(models['account.move'].fields.invoice_currency_rate.help, 'ar'), 'سعر الصرف من عملة الشركة إلى عملة المستند.');
  assert.notEqual(translate('Currency rate is only valid on invoices and vendor bills', 'ar'), 'Currency rate is only valid on invoices and vendor bills');
});

test('postMove recomputes invoice_currency_rate for today when invoice_date is empty, and keeps stored rate when invoice_date is set', () => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-15T12:00:00Z') });
  try {
    const { db: baseDb, eur, partner, product } = setupCurrencyFixture();
    const db = upsertCurrencyRate(baseDb, eur.id, { date: '2026-01-15', rate: 0.8 });
    // Draft created on day X (2026-01-15, rate 0.8) with empty invoice_date
    const emptyDateInv = create(db, 'account.move', {
      move_type: 'out_invoice',
      partner_id: partner.id,
      currency_id: eur.id,
      invoice_date: null,
      invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 100, tax: 0 }],
    });
    assert.equal(read(emptyDateInv.db, 'account.move', emptyDateInv.id).invoice_date, null);
    assert.equal(read(emptyDateInv.db, 'account.move', emptyDateInv.id).invoice_currency_rate, 0.8);

    // Draft created on day X with explicit invoice_date and manual rate 0.4
    const datedInv = create(emptyDateInv.db, 'account.move', {
      move_type: 'out_invoice',
      partner_id: partner.id,
      currency_id: eur.id,
      invoice_date: '2026-01-15',
      invoice_currency_rate: 0.4,
      invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 100, tax: 0 }],
    });

    // Advance clock to day Y (2026-02-10, rate 0.5) and post both
    mock.timers.setTime(new Date('2026-02-10T12:00:00Z').getTime());
    let postedDb = postMove(datedInv.db, emptyDateInv.id);
    const postedEmptyDate = read(postedDb, 'account.move', emptyDateInv.id);
    assert.equal(postedEmptyDate.invoice_date, '2026-02-10');
    assert.equal(postedEmptyDate.invoice_currency_rate, 0.5);
    assert.equal(postedEmptyDate.line_ids.find((l) => l.debit > 0).debit, 200);
    assert.equal(postedEmptyDate.line_ids.find((l) => l.credit > 0).credit, 200);

    postedDb = postMove(postedDb, datedInv.id);
    const postedDated = read(postedDb, 'account.move', datedInv.id);
    assert.equal(postedDated.invoice_date, '2026-01-15');
    assert.equal(postedDated.invoice_currency_rate, 0.4);
    assert.equal(postedDated.line_ids.find((l) => l.debit > 0).debit, 250);
  } finally {
    mock.timers.reset();
  }
});

test('prepareWrite recomputes invoice_currency_rate on currency_id/invoice_date change and keeps manual rate when written alone', () => {
  const { db, eur, partner, product } = setupCurrencyFixture();
  const companyCurrId = read(db, 'res.company', 1).currency_id;

  // (b) Write currency_id to company currency on a draft with a foreign rate -> succeeds and rate becomes 1
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    currency_id: eur.id,
    invoice_date: '2026-01-15',
    invoice_currency_rate: 0.4,
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 100, tax: 0 }],
  });
  const switchedToCompany = write(inv.db, 'account.move', inv.id, { currency_id: companyCurrId });
  assert.equal(read(switchedToCompany, 'account.move', inv.id).invoice_currency_rate, 1);

  // Switch back to EUR, then test unconfigured foreign currency sets rate to null
  const unconfigured = create(switchedToCompany, 'res.currency', { name: 'ZZZ', symbol: 'Z', rounding: 0.01, active: true });
  const backEur = write(unconfigured.db, 'account.move', inv.id, { currency_id: eur.id });
  assert.equal(read(backEur, 'account.move', inv.id).invoice_currency_rate, 0.8);
  const toUnconfigured = write(backEur, 'account.move', inv.id, { currency_id: unconfigured.id });
  assert.equal(read(toUnconfigured, 'account.move', inv.id).invoice_currency_rate, null);

  // (c) Write invoice_date on a draft -> rate follows; a manual rate written alone is kept
  const manualOnly = write(inv.db, 'account.move', inv.id, { invoice_currency_rate: 0.4 });
  assert.equal(read(manualOnly, 'account.move', inv.id).invoice_currency_rate, 0.4);

  // Writing unchanged invoice_date does not clobber manual rate
  const unchangedDate = write(manualOnly, 'account.move', inv.id, { invoice_date: '2026-01-15' });
  assert.equal(read(unchangedDate, 'account.move', inv.id).invoice_currency_rate, 0.4);

  // Writing a changed invoice_date recomputes the rate, overriding the manual value
  const changedDate = write(unchangedDate, 'account.move', inv.id, { invoice_date: '2026-02-10' });
  assert.equal(read(changedDate, 'account.move', inv.id).invoice_currency_rate, 0.5);
});

test('intercompanyBill copies taxable_supply_date before computing buyer-specific rate and places bill in buyer taxable-date period', () => {
  const { db: base0, eur, product, saleTax } = setupCurrencyFixture();
  const sellerCompany = read(base0, 'res.company', 1);
  const buyerRes = createCompany(base0, {
    name: 'Buyer Co',
    currency_id: sellerCompany.currency_id,
    intercompany_rule: 'invoice_bill',
  });
  let db = buyerRes.db;
  const buyer = read(db, 'res.company', buyerRes.id);
  const buyerExpense = create(db, 'account.account', { name: 'Buyer Expense', code: 'BUY-EXP', account_type: 'expense', company_id: buyer.id });
  const buyerPurchaseJournal = create(buyerExpense.db, 'account.journal', {
    name: 'Buyer Purchases',
    code: 'BP',
    type: 'purchase',
    company_id: buyer.id,
    default_account_id: buyerExpense.id,
    invoice_sequence_prefix: 'BP/',
    invoice_sequence_next_number: 1,
  });
  db = write(buyerPurchaseJournal.db, 'res.company', buyer.id, { intercompany_journal_id: buyerPurchaseJournal.id });
  db = write(db, 'product', product.id, { property_account_expense_id: buyerExpense.id });
  // Buyer-specific EUR rate on Jan (0.4) vs seller's rate (0.8), and Feb rate (0.5)
  db = upsertCurrencyRate(db, eur.id, { date: '2026-01-01', rate: 0.4, companyId: buyer.id });
  db = upsertCurrencyRate(db, eur.id, { date: '2026-02-01', rate: 0.5, companyId: buyer.id });

  const saleSnap = taxSnapshot(saleTax, db);
  const inv = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: buyer.partner_id,
    currency_id: eur.id,
    invoice_date: '2026-02-10',
    taxable_supply_date: '2026-01-20',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 80, ...saleSnap }],
  });
  let postedDb = postMove(inv.db, inv.id);
  const source = read(postedDb, 'account.move', inv.id);
  const bill = read(postedDb, 'account.move', source.intercompany_move_id);

  assert.equal(bill.company_id, buyer.id);
  assert.equal(bill.taxable_supply_date, '2026-01-20');
  assert.equal(bill.invoice_date, '2026-02-10');
  assert.equal(bill.invoice_currency_rate, 0.4);

  postedDb = postMove(postedDb, bill.id);
  const janBuyerTax = taxReport(postedDb, { from: '2026-01-01', to: '2026-01-31', company_id: buyer.id });
  const febBuyerTax = taxReport(postedDb, { from: '2026-02-01', to: '2026-02-28', company_id: buyer.id });
  assert.ok(janBuyerTax.input > 0, 'buyer bill appears in taxable-date (Jan) tax report');
  assert.equal(febBuyerTax.input, 0, 'buyer bill is excluded from invoice-date (Feb) tax report');
});

test('clearing taxable_supply_date and delivery_date normalizes to null and never throws in creditWarning, docDate, or appliedValue', () => {
  const { db: base, eur, partner, product } = setupCurrencyFixture();
  const db = write(base, 'res.company', 1, { account_use_credit_limit: true, account_default_credit_limit: 50 });
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    currency_id: eur.id,
    invoice_date: '2026-01-15',
    taxable_supply_date: '2026-02-05',
    delivery_date: '2026-01-15',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 80, tax: 0 }],
  });
  assert.equal(read(inv.db, 'account.move', inv.id).invoice_currency_rate, 0.5);

  // Clear dates via '' -> prepareWrite normalizes '' to null and rate falls back to invoice_date (0.8)
  const clearedDb = write(inv.db, 'account.move', inv.id, { taxable_supply_date: '', delivery_date: '' });
  const cleared = read(clearedDb, 'account.move', inv.id);
  assert.equal(cleared.taxable_supply_date, null);
  assert.equal(cleared.delivery_date, null);
  assert.equal(cleared.invoice_currency_rate, 0.8);

  // Also test unsaved in-memory '' values on creditWarning and companyAmount (no throw, 80 EUR / 0.8 = 100 USD)
  const unsavedCleared = { ...cleared, taxable_supply_date: '', invoice_currency_rate: null };
  const warning = creditWarning(clearedDb, partner.id, 80, unsavedCleared);
  assert.match(warning, /100\.00/);
  assert.equal(companyAmount(clearedDb, unsavedCleared, 'amount_total'), 100);

  // Post and register a payment, verifying appliedValue handles '' without throwing
  const postedDb = postMove(clearedDb, inv.id);
  const paidDb = payMove(postedDb, inv.id, 80, '2026-01-20');
  const paidInv = read(paidDb, 'account.move', inv.id);
  assert.equal(paidInv.amount_residual, 0);
  const paymentRow = paidInv.payments[0];
  assert.equal(appliedValue(paidDb, { ...paidInv, taxable_supply_date: '' }, paymentRow), 100);
});

test('postMove sets empty delivery_date from saleOrderDeliveryDate when picking is completed after draft creation, keeping explicit dates', () => {
  const { db: base, partner, product } = setupCurrencyFixture();
  const so = create(base, 'sale.order', {
    partner_id: partner.id,
    state: 'sale',
    order_line: [{ product_id: product.id, name: product.name, qty: 2, price_unit: 50 }],
  });
  const picking = create(so.db, 'stock.picking', {
    sale_id: so.id,
    picking_type: 'outgoing',
    state: 'ready',
    scheduled_date: '2026-04-05',
    partner_id: partner.id,
  });

  // Draft invoice created before picking is done -> delivery_date is null
  const draftInv = create(picking.db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    sale_id: so.id,
    invoice_date: '2026-04-15',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 50, tax: 0 }],
  });
  assert.equal(read(draftInv.db, 'account.move', draftInv.id).delivery_date ?? null, null);

  // Also draft an invoice with an explicit delivery_date
  const explicitInv = create(draftInv.db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    sale_id: so.id,
    invoice_date: '2026-04-15',
    delivery_date: '2026-04-01',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 50, tax: 0 }],
  });

  // Complete the picking, then post both invoices
  let db = write(explicitInv.db, 'stock.picking', picking.id, { state: 'done', date_done: '2026-04-12' });
  db = postMove(db, draftInv.id);
  db = postMove(db, explicitInv.id);

  assert.equal(read(db, 'account.move', draftInv.id).delivery_date, '2026-04-12');
  assert.equal(read(db, 'account.move', explicitInv.id).delivery_date, '2026-04-01');
});

test('reportingValue uses finite manual invoice_currency_rate so dashboard and list sums match posted journal amounts', () => {
  const { db: base, eur, partner, product } = setupCurrencyFixture();
  const beforeKpis = invoiceKpis(base, '2026-01', '2026-01-20');
  const beforeCard = journalCards(base, '2026-01-20').find((c) => c.kind === 'sale' && c.journal.code === 'INV');

  // res.currency rate on 2026-01-15 is 0.8 (125 USD), but manual invoice_currency_rate is 0.4 (250 USD)
  const inv = create(base, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    currency_id: eur.id,
    invoice_date: '2026-01-15',
    invoice_currency_rate: 0.4,
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 100, tax: 0 }],
  });
  const postedDb = postMove(inv.db, inv.id);
  const posted = read(postedDb, 'account.move', inv.id);
  const journalBooked = posted.line_ids.find((l) => l.debit > 0).debit;

  assert.equal(journalBooked, 250);
  assert.equal(companyAmount(postedDb, posted, 'amount_total', '2026-01-20'), journalBooked);
  assert.equal(companySum(postedDb, [posted], 'amount_total', '2026-01-20'), journalBooked);

  const afterKpis = invoiceKpis(postedDb, '2026-01', '2026-01-20');
  const afterCard = journalCards(postedDb, '2026-01-20').find((c) => c.kind === 'sale' && c.journal.code === 'INV');
  assert.equal(Math.round((afterKpis.invoicedThisMonth - beforeKpis.invoicedThisMonth) * 100) / 100, 250);
  assert.equal(Math.round((afterKpis.receivable - beforeKpis.receivable) * 100) / 100, 250);
  assert.equal(Math.round((afterCard.unpaidAmount - beforeCard.unpaidAmount) * 100) / 100, 250);

  // Without invoice_currency_rate, falls back to invoiceConversionDate (taxable_supply_date || invoice_date)
  assert.equal(companyAmount(postedDb, { ...posted, invoice_currency_rate: null, taxable_supply_date: '2026-02-05' }, 'amount_total', '2026-01-20'), 200);
});

test('tax-return detail rows show taxable_supply_date suffix when it differs from accounting date and keep Arabic translation', async () => {
  const { db: base, partner, product, saleTax } = setupCurrencyFixture();
  const saleSnap = taxSnapshot(saleTax, base);

  const diffInv = create(base, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    invoice_date: '2026-02-10',
    taxable_supply_date: '2026-01-20',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 100, ...saleSnap }],
  });
  const sameInv = create(diffInv.db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    invoice_date: '2026-01-15',
    invoice_line_ids: [{ product_id: product.id, qty: 1, price_unit: 50, ...saleSnap }],
  });
  let db = postMove(sameInv.db, diffInv.id);
  db = postMove(db, sameInv.id);

  // journalItems keeps accounting date unchanged
  const janItems = journalItems(db, { from: '2026-01-01', to: '2026-01-31', company_id: 1, useTaxableSupplyDate: true });
  const febByAccounting = journalItems(db, { from: '2026-02-01', to: '2026-02-28', company_id: 1 });
  const diffRow = janItems.find((l) => l.move_id === diffInv.id);
  assert.equal(diffRow.date, '2026-02-10');
  assert.equal(diffRow.taxable_supply_date, '2026-01-20');
  assert.ok(febByAccounting.some((l) => l.move_id === diffInv.id && l.date === '2026-02-10'));

  const boxDrill = taxBoxItems(db, { from: '2026-01-01', to: '2026-01-31', company_id: 1 }, 'TOTAL-OUT');
  assert.equal(boxDrill.items.find((it) => it.move_id === diffInv.id)?.taxable_supply_date, '2026-01-20');
  assert.equal(boxDrill.items.find((it) => it.move_id === sameInv.id)?.taxable_supply_date, null);

  const { Tax } = await import('./views/Reports.jsx');
  const ctx = await mountView(
    (React) => React.createElement(
      'table',
      null,
      React.createElement(Tax, {
        db,
        period: { from: '2026-01-01', to: '2026-01-31', company_id: 1 },
        companyId: 1,
        variant: 'generic',
      }),
    ),
    db,
  );
  try {
    const toggles = [];
    const walk = (node) => {
      if (!node) return;
      if (node.tagName === 'BUTTON' && hasClass(node, 'tax-drill-toggle')) toggles.push(node);
      for (const child of node.childNodes ?? []) walk(child);
    };
    walk(ctx.host);
    assert.ok(toggles.length >= 3);
    // Open TOTAL-OUT (toggles end with TOTAL-OUT, TOTAL-IN, PAYABLE)
    await ctx.React.act(async () => props(toggles.at(-3)).onClick());
    const drillTable = find(ctx.host, (n) => n.tagName === 'TR' && hasClass(n, 'tax-drill'));
    assert.ok(drillTable, 'tax drill detail row rendered');
    assert.match(drillTable.textContent, /2026-02-10/);
    assert.match(drillTable.textContent, /Taxable: 2026-01-20/);
    assert.doesNotMatch(drillTable.textContent, /Taxable: 2026-01-15/);
  } finally {
    await ctx.done();
  }

  const arLabel = translate('Taxable: {date}', 'ar', { date: '2026-01-20' });
  assert.ok(arLabel.includes('2026-01-20') && arLabel !== 'Taxable: 2026-01-20');
});
