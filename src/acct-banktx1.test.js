import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { postMove } from './models/accounting.js';
import { candidates, reconcileWith, unreconcile } from './models/bank.js';
import { autoReconcile as batchAutoReconcile, mapStatementPartner } from './models/reconcile.js';
import { importStatement } from './models/statements.js';
import { syncOnlineConnection } from './models/onlineSync.js';
import { fromCsv, importCsvRows } from './csv.js';
import { applyDiff, diffDb } from './sync.js';
import { find, setupDom } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { display } = await import('./ui.jsx');
const { List } = await import('./views/List.jsx');

const LINE = 'account.bank.statement.line';
const runBtn = (db, id, label) => models[LINE].form.buttons.find((b) => b.label === label).run(db, read(db, LINE, id)).db;
const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

function findTextNodes(node, text) {
  if (!node) return false;
  if (node.textContent && node.textContent.includes(text)) return true;
  return (node.childNodes ?? []).some((c) => findTextNodes(c, text));
}

async function mountLineForm(initialDb, id) {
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
  const { FormView } = await import('./views/FormView.jsx');
  await initStore();
  await commit(initialDb);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const leaf = { key: 'bank', label: 'Bank Transactions', model: LINE };
  await React.act(async () => root.render(React.createElement(FormView, { leaf, id, base: '#/accounting/bank', params: new URLSearchParams() })));
  return {
    React,
    host,
    getDb,
    done: async () => {
      await React.act(async () => root.unmount());
      globalThis.localStorage = prevStorage;
    },
  };
}

test('BANKTX1-1: partner_name is shown on list/form, filled by CSV/OFX/CAMT/onlineSync imports, and matches partners when partner_id is empty', async () => {
  let db = seed();
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const sara = search(db, 'res.partner').find((p) => /sara hassan/i.test(p.name));
  assert.ok(sara, 'Seeded partner Sara Hassan must exist');

  // Create an open invoice for Sara Hassan of 333.00
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: sara.id,
    company_id: 1,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 333, tax: 0 }],
  });
  db = postMove(invRes.db, invRes.id);

  // 1) OFX import fills partner_name from <NAME> while leaving partner_id empty when no bank account matches
  const ofx = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260602<TRNAMT>333.00<FITID>BTX-OFX-1<NAME>  sara hassan  <MEMO>Wire payment</MEMO></STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const ofxRes = importStatement(db, 'june.ofx', ofx, { journal_id: journal.id });
  db = ofxRes.db;
  const ofxLine = search(db, LINE).find((l) => l.unique_import_id === 'BTX-OFX-1');
  assert.equal(ofxLine.partner_name, 'sara hassan');
  assert.equal(ofxLine.partner_id ?? null, null);

  // candidates() narrows to Sara Hassan via partner_name when partner_id is empty
  const matchedCandidates = candidates(db, ofxLine);
  assert.ok(matchedCandidates.some((m) => m.id === invRes.id));
  assert.ok(matchedCandidates.every((m) => m.partner_id === sara.id));

  // Reconcile button resolves partner_id from partner_name and settles Sara's invoice
  db = runBtn(db, ofxLine.id, 'Reconcile');
  const reconciledOfx = read(db, LINE, ofxLine.id);
  assert.equal(reconciledOfx.partner_id, sara.id);
  assert.equal(reconciledOfx.state, 'reconciled');
  assert.equal(read(db, 'account.move', invRes.id).amount_residual, 0);

  // 2) CAMT.053 import fills partner_name from Dbtr/Cdtr > Nm and batch autoReconcile maps partner_id
  const camt = `<Document><BkToCstmrStmt><Stmt><Ntry>
<Amt Ccy="USD">150.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><BookgDt><Dt>2026-06-03</Dt></BookgDt>
<AcctSvcrRef>BTX-CAMT-1</AcctSvcrRef>
<NtryDtls><TxDtls><RltdPties><Dbtr><Nm>${sara.name}</Nm></Dbtr></RltdPties><RmtInf><Ustrd>CAMT inflow</Ustrd></RmtInf></TxDtls></NtryDtls>
</Ntry></Stmt></BkToCstmrStmt></Document>`;
  const camtRes = importStatement(db, 'june.xml', camt, { journal_id: journal.id });
  db = camtRes.db;
  const camtLine = search(db, LINE).find((l) => l.unique_import_id === 'BTX-CAMT-1');
  assert.equal(camtLine.partner_name, sara.name);
  assert.equal(camtLine.partner_id ?? null, null);
  const mappedDb = mapStatementPartner(db, camtLine);
  assert.equal(read(mappedDb, LINE, camtLine.id).partner_id, sara.id);

  // 3) CSV import fills partner_name from 'Partner Name' column and batchAutoReconcile uses it
  const csvRows = fromCsv(`Date,Label,Partner Name,Amount\n2026-06-04,CSV Payment,${sara.name},200`);
  const csvRes = importCsvRows(db, LINE, { journal_id: journal.id }, csvRows, models[LINE].listLabels);
  db = csvRes.db;
  const csvLine = search(db, LINE).find((l) => l.payment_ref === 'CSV Payment');
  assert.equal(csvLine.partner_name, sara.name);
  const inv2Res = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: sara.id,
    company_id: 1,
    invoice_date: '2026-06-04',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 200, tax: 0 }],
  });
  db = postMove(inv2Res.db, inv2Res.id);
  const rule = create(db, 'account.reconcile.model', {
    name: 'Auto Match Partner Name',
    sequence: -50,
    rule_type: 'matching_rule',
    trigger: 'auto_reconcile',
    match_partner: true,
    line_ids: [],
  });
  db = batchAutoReconcile(rule.db, { lineIds: [csvLine.id] });
  assert.equal(read(db, LINE, csvLine.id).partner_id, sara.id);
  assert.equal(read(db, LINE, csvLine.id).state, 'reconciled');

  // 4) Online sync passes partner_name
  const linkRes = create(db, 'account.online.link', {
    name: 'Feed Conn',
    provider: 'demo',
    demo_transactions: {
      'ACC-BTX': {
        '': {
          transactions: [{ unique_import_id: 'SYNC-BTX-1', date: '2026-06-05', amount: 45, payment_ref: 'Feed wire', partner_name: 'Feed Counterparty' }],
          nextCursor: 'c1',
        },
      },
    },
    account_ids: [{ name: 'Checking', account_number: 'ACC-BTX', journal_id: journal.id }],
  });
  db = syncOnlineConnection(linkRes.db, linkRes.id).db;
  const syncedLine = search(db, LINE).find((l) => l.unique_import_id === 'SYNC-BTX-1');
  assert.equal(syncedLine.partner_name, 'Feed Counterparty');

  // 5) Shown on list and form
  const listHtml = renderToStaticMarkup(createElement(List, {
    db, model: LINE, records: [syncedLine], open: () => {}, selected: new Set(), setSelected: () => {}, groupBy: [], listLabels: models[LINE].listLabels,
  }));
  assert.match(listHtml, /Partner Name/);
  assert.match(listHtml, /Feed Counterparty/);

  const formCtx = await mountLineForm(db, syncedLine.id);
  try {
    const partnerNameInput = find(formCtx.host, (n) => n.tagName === 'INPUT' && props(n)?.id === 'f-partner_name');
    assert.ok(partnerNameInput, 'partner_name input must be rendered on transaction form');
    assert.equal(props(partnerNameInput).value, 'Feed Counterparty');
  } finally {
    await formCtx.done();
  }
});

test('BANKTX1-2: transaction_details (Json, readonly) stores raw row on CSV/OFX/CAMT/onlineSync imports and renders read-only on form', async () => {
  let db = seed();
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);

  assert.equal(models[LINE].fields.transaction_details.type, 'json');
  assert.equal(models[LINE].fields.transaction_details.readonly, true);

  // OFX import
  const ofx = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260610<TRNAMT>-75.50<FITID>TD-OFX-1<REFNUM>REF-99<NAME>Cloud Host<MEMO>Server June</MEMO></STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  db = importStatement(db, 'td.ofx', ofx, { journal_id: journal.id }).db;
  const ofxLine = search(db, LINE).find((l) => l.unique_import_id === 'TD-OFX-1');
  assert.equal(ofxLine.transaction_details.FITID, 'TD-OFX-1');
  assert.equal(ofxLine.transaction_details.NAME, 'Cloud Host');
  assert.equal(ofxLine.transaction_details.REFNUM, 'REF-99');

  // CAMT import
  const camt = `<Document><BkToCstmrStmt><Stmt><Ntry>
<Amt Ccy="USD">90.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><BookgDt><Dt>2026-06-11</Dt></BookgDt>
<AcctSvcrRef>TD-CAMT-1</AcctSvcrRef><NtryRef>N-11</NtryRef>
<NtryDtls><TxDtls><RltdPties><Dbtr><Nm>Client Co</Nm></Dbtr></RltdPties><RmtInf><Ustrd>Inv 11</Ustrd></RmtInf></TxDtls></NtryDtls>
</Ntry></Stmt></BkToCstmrStmt></Document>`;
  db = importStatement(db, 'td.xml', camt, { journal_id: journal.id }).db;
  const camtLine = search(db, LINE).find((l) => l.unique_import_id === 'TD-CAMT-1');
  assert.equal(camtLine.transaction_details.AcctSvcrRef, 'TD-CAMT-1');
  assert.equal(camtLine.transaction_details.Ccy, 'USD');
  assert.equal(camtLine.transaction_details.Nm, 'Client Co');

  // CSV import
  const csvRows = fromCsv('Date,Label,Amount,Custom Note\n2026-06-12,CSV Row,50,Raw Extra');
  db = importCsvRows(db, LINE, { journal_id: journal.id }, csvRows, models[LINE].listLabels).db;
  const csvLine = search(db, LINE).find((l) => l.payment_ref === 'CSV Row');
  assert.equal(csvLine.unique_import_id ?? null, null);
  assert.equal(csvLine.import_source, 'csv');
  assert.deepEqual(csvLine.transaction_details, { Date: '2026-06-12', Label: 'CSV Row', Amount: '50', 'Custom Note': 'Raw Extra' });

  // QIF import
  const qif = `!Type:Bank\nD06/13/2026\nT42.25\nPQIF Vendor\nMQIF Memo\nNREF-13\n^\n`;
  const qifFirst = importStatement(db, 'td.qif', qif, { journal_id: journal.id });
  db = qifFirst.db;
  const qifLine = search(db, LINE).find((l) => l.payment_ref === 'QIF Vendor - QIF Memo');
  assert.equal(qifLine.unique_import_id ?? null, null);
  assert.equal(qifLine.import_source, 'qif');
  assert.deepEqual(qifLine.transaction_details, { date: '2026-06-13', amount: 42.25, payee: 'QIF Vendor', memo: 'QIF Memo', ref: 'REF-13' });
  // Re-importing QIF deduplicates by (date, payment_ref, amount) when unique_import_id is null
  assert.equal(importStatement(db, 'td-dup.qif', qif, { journal_id: journal.id }).count, 0);

  // Online sync import
  const syncLinkRes = create(db, 'account.online.link', {
    name: 'TD Feed',
    provider: 'demo',
    demo_transactions: {
      'ACC-TD': {
        '': {
          transactions: [{ unique_import_id: 'TD-SYNC-1', date: '2026-06-14', amount: 88, payment_ref: 'Sync TD', extra_code: 'X9' }],
          nextCursor: 'c1',
        },
      },
    },
    account_ids: [{ name: 'Checking', account_number: 'ACC-TD', journal_id: journal.id }],
  });
  db = syncOnlineConnection(syncLinkRes.db, syncLinkRes.id).db;
  const syncLine = search(db, LINE).find((l) => l.unique_import_id === 'TD-SYNC-1');
  assert.equal(syncLine.import_source, 'online');
  assert.equal(syncLine.transaction_details.extra_code, 'X9');

  // Form renders transaction_details read-only (no input/textarea for f-transaction_details, displays JSON content)
  const formCtx = await mountLineForm(db, ofxLine.id);
  try {
    assert.equal(find(formCtx.host, (n) => ['INPUT', 'TEXTAREA'].includes(n.tagName) && props(n)?.id === 'f-transaction_details'), null);
    assert.ok(findTextNodes(formCtx.host, 'Transaction Details'));
    assert.ok(findTextNodes(formCtx.host, 'TD-OFX-1'));
    assert.ok(findTextNodes(formCtx.host, 'Cloud Host'));
  } finally {
    await formCtx.done();
  }
});

test('BANKTX1-3: foreign currency constraints match Odoo verbatim (including via applyDiff), create drops journal currency, and reconciliation settles foreign invoice fully', () => {
  let db = seed();
  const usd = search(db, 'res.currency').find((c) => c.name === 'USD');
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8 }] });
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const partner = search(db, 'res.partner')[0];

  // 1) On create, foreign_currency_id equal to journal currency is dropped
  const droppedRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-01',
    payment_ref: 'Same Currency Drop',
    amount: 100,
    foreign_currency_id: usd.id,
    amount_currency: 100,
  });
  const dropped = read(droppedRes.db, LINE, droppedRes.id);
  assert.equal(dropped.foreign_currency_id, null);
  assert.equal(dropped.amount_currency, 0);

  // 2) Constraint 1: foreign_currency_id == journal currency on write & applyDiff
  assert.throws(
    () => write(droppedRes.db, LINE, droppedRes.id, { foreign_currency_id: usd.id, amount_currency: 100 }),
    (err) => err.message === `The foreign currency must be different than the journal one: ${usd.name}`,
  );
  const forgedSameCurr = {
    ...droppedRes.db,
    records: {
      ...droppedRes.db.records,
      [LINE]: [...droppedRes.db.records[LINE], { ...dropped, id: 99901, bank_move_id: null, open_amount: 100, foreign_currency_id: usd.id, amount_currency: 100 }],
    },
  };
  assert.throws(
    () => applyDiff(droppedRes.db, diffDb(droppedRes.db, forgedSameCurr), { isAdmin: true }),
    (err) => err.message === `The foreign currency must be different than the journal one: ${usd.name}`,
  );

  // 3) Constraint 2: amount_currency without foreign_currency_id on create, write & applyDiff
  const msgNoCurr = "You can't provide an amount in foreign currency without specifying a foreign currency.";
  assert.throws(
    () => create(db, LINE, { journal_id: journal.id, date: '2026-06-01', payment_ref: 'No FX Curr', amount: 100, amount_currency: 80 }),
    (err) => err.message === msgNoCurr,
  );
  assert.throws(
    () => write(droppedRes.db, LINE, droppedRes.id, { amount_currency: 80 }),
    (err) => err.message === msgNoCurr,
  );
  const forgedNoCurr = {
    ...droppedRes.db,
    records: {
      ...droppedRes.db.records,
      [LINE]: [...droppedRes.db.records[LINE], { ...dropped, id: 99902, bank_move_id: null, open_amount: 100, foreign_currency_id: null, amount_currency: 80 }],
    },
  };
  assert.throws(
    () => applyDiff(droppedRes.db, diffDb(droppedRes.db, forgedNoCurr), { isAdmin: true }),
    (err) => err.message === msgNoCurr,
  );

  // 4) Constraint 3: foreign_currency_id without amount_currency on create, write & applyDiff
  const msgNoAmt = "You can't provide a foreign currency without specifying an amount in 'Amount in Currency' field.";
  assert.throws(
    () => create(db, LINE, { journal_id: journal.id, date: '2026-06-01', payment_ref: 'No FX Amt', amount: 100, foreign_currency_id: eur.id }),
    (err) => err.message === msgNoAmt,
  );
  assert.throws(
    () => write(droppedRes.db, LINE, droppedRes.id, { foreign_currency_id: eur.id, amount_currency: 0 }),
    (err) => err.message === msgNoAmt,
  );
  const forgedNoAmt = {
    ...droppedRes.db,
    records: {
      ...droppedRes.db.records,
      [LINE]: [...droppedRes.db.records[LINE], { ...dropped, id: 99903, bank_move_id: null, open_amount: 100, foreign_currency_id: eur.id, amount_currency: 0 }],
    },
  };
  assert.throws(
    () => applyDiff(droppedRes.db, diffDb(droppedRes.db, forgedNoAmt), { isAdmin: true }),
    (err) => err.message === msgNoAmt,
  );

  // 5) Reconciling a foreign-currency USD-journal transaction against an EUR invoice using amount_currency settles it fully
  // Invoice: 100 EUR (booked at 0.8 EUR/USD = 125 USD). Bank transaction: 120 USD received, foreign_currency_id = EUR, amount_currency = 100 EUR.
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    company_id: 1,
    currency_id: eur.id,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(invRes.db, invRes.id);

  const fxLineRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-05',
    payment_ref: 'EUR Customer Wire',
    partner_id: partner.id,
    amount: 120,
    foreign_currency_id: eur.id,
    amount_currency: 100,
  });
  db = fxLineRes.db;
  const fxLineBefore = read(db, LINE, fxLineRes.id);
  assert.match(display(db, models[LINE].fields.amount_currency, fxLineBefore.amount_currency, fxLineBefore), /€/);

  // Initial booked entry carries EUR amount_currency on the suspense counterpart line
  const initialMove = read(db, 'account.move', fxLineBefore.bank_move_id);
  const suspenseLine = initialMove.line_ids.find((l) => l.account_id === journal.suspense_account_id);
  assert.equal(suspenseLine.currency_id, eur.id);
  assert.equal(suspenseLine.amount_currency, -100);
  assert.equal(suspenseLine.credit, 120);

  // Reconcile automatically (uses amount_currency = 100 EUR against 100 EUR invoice despite 120 vs 125 USD difference)
  const reconciledDb = runBtn(db, fxLineRes.id, 'Reconcile');
  const reconciledLine = read(reconciledDb, LINE, fxLineRes.id);
  assert.equal(reconciledLine.state, 'reconciled');
  assert.equal(reconciledLine.open_amount, 0);
  assert.equal(reconciledLine.move_id, invRes.id);

  const paidInvoice = read(reconciledDb, 'account.move', invRes.id);
  assert.equal(paidInvoice.amount_residual, 0);
  assert.equal(paidInvoice.payment_state, 'paid');

  // Booked entry counterpart line carries foreign currency_id and amount_currency
  const finalMove = read(reconciledDb, 'account.move', reconciledLine.bank_move_id);
  const receivableLine = finalMove.line_ids.find((l) => l.credit === 125);
  assert.ok(receivableLine, 'Receivable counterpart line exists');
  assert.equal(receivableLine.currency_id, eur.id);
  assert.equal(receivableLine.amount_currency, -100);

  // Diff-verifiable via applyDiff
  const synced = applyDiff(db, diffDb(db, reconciledDb), { isAdmin: true });
  assert.equal(read(synced, LINE, fxLineRes.id).state, 'reconciled');
  assert.equal(read(synced, 'account.move', invRes.id).amount_residual, 0);

  // Unreconcile restores suspense line with foreign currency & invoice residual
  const unrecDb = unreconcile(synced, read(synced, LINE, fxLineRes.id)).db;
  const restoredLine = read(unrecDb, LINE, fxLineRes.id);
  assert.equal(restoredLine.state, 'to_check');
  assert.equal(restoredLine.open_amount, 120);
  assert.equal(read(unrecDb, 'account.move', invRes.id).amount_residual, 100);
  const restoredMove = read(unrecDb, 'account.move', restoredLine.bank_move_id);
  const restoredSuspense = restoredMove.line_ids.find((l) => l.account_id === journal.suspense_account_id);
  assert.equal(restoredSuspense.currency_id, eur.id);
  assert.equal(restoredSuspense.amount_currency, -100);

  // Also test reconcileWith directly on an outbound EUR bill
  const billRes = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: partner.id,
    company_id: 1,
    currency_id: eur.id,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 50, tax: 0 }],
  });
  db = postMove(billRes.db, billRes.id);
  const outLineRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-05',
    payment_ref: 'EUR Vendor Payment',
    partner_id: partner.id,
    amount: -60,
    foreign_currency_id: eur.id,
    amount_currency: -50,
  });
  const outRec = reconcileWith(outLineRes.db, read(outLineRes.db, LINE, outLineRes.id), billRes.id);
  assert.equal(read(outRec, LINE, outLineRes.id).state, 'reconciled');
  assert.equal(read(outRec, 'account.move', billRes.id).amount_residual, 0);
  const outMove = read(outRec, 'account.move', read(outRec, LINE, outLineRes.id).bank_move_id);
  const payableLine = outMove.line_ids.find((l) => l.debit === 62.5);
  assert.equal(payableLine.currency_id, eur.id);
  assert.equal(payableLine.amount_currency, 50);
});

test('BANKTX1-4: Arabic translations exist for every new label and constraint message', async () => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (k === 'mizan-lang' ? 'ar' : null), setItem() {} };
  try {
    const { t } = await import(`./i18n.js?banktx1=${Date.now()}`);
    for (const msg of [
      'Partner Name',
      'Transaction Details',
      'Import Origin',
      'Foreign Currency',
      'Amount in Currency',
      'The foreign currency must be different than the journal one: USD',
      "You can't provide an amount in foreign currency without specifying a foreign currency.",
      "You can't provide a foreign currency without specifying an amount in 'Amount in Currency' field.",
      'Transaction details cannot be changed after creation',
      'Transaction details may only be set on import or online synchronization',
      'Import origin cannot be changed after creation',
      'Import origin is only set with imported transaction details',
    ]) {
      const tr = t(msg);
      assert.notEqual(tr, msg, `Missing Arabic translation for: ${msg}`);
      assert.match(tr, /[\u0600-\u06FF]/);
    }
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

test('BANKTX1-5: partial payment match keeps transaction-currency suspense when journal currency differs', async () => {
  let db = seed();
  const usd = search(db, 'res.currency').find((c) => c.name === 'USD');
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8 }] });
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  // Set journal currency to USD explicitly
  db = write(db, 'account.journal', journal.id, { currency_id: usd.id });
  const partner = search(db, 'res.partner')[0];

  // Create an invoice in USD (company currency) for 120 USD
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    company_id: 1,
    currency_id: usd.id,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 120, tax: 0 }],
  });
  db = postMove(invRes.db, invRes.id);

  // Create a payment for 60 USD (partial) on the invoice using payMove
  // This creates a posted payment with move_id for exactly 60 USD
  const { payMove } = await import('./models/accounting.js');
  const payDb = payMove(db, invRes.id, 60, '2026-06-05');
  db = payDb;

  // Get the created payment
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === invRes.id);
  assert.ok(payment, 'Payment should be created');
  assert.equal(payment.state, 'posted');

  // Bank transaction: 120 USD received, foreign_currency_id = EUR, amount_currency = 100 EUR
  // This creates a transaction in USD journal with EUR transaction currency
  // At booked rate: 120 USD / 100 EUR = 1.2 USD/EUR
  const fxLineRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-05',
    payment_ref: 'Partial EUR Payment',
    partner_id: partner.id,
    amount: 120,
    foreign_currency_id: eur.id,
    amount_currency: 100,
  });
  db = fxLineRes.db;

  // Match the partial payment (60 USD out of 120 USD)
  const line = read(db, LINE, fxLineRes.id);
  const lineWithPayment = write(db, LINE, line.id, { payment_ids: [payment.id] });
  db = lineWithPayment;
  const matchRes = runBtn(db, fxLineRes.id, 'Match Payment');
  db = matchRes;

  const matchedLine = read(db, LINE, fxLineRes.id);
  assert.equal(matchedLine.state, 'to_check');
  assert.ok(matchedLine.open_amount > 0, 'Should have remaining open amount');

  // The remaining suspense should be in transaction currency (EUR), not journal currency (USD)
  const bankMove = read(db, 'account.move', matchedLine.bank_move_id);
  const suspenseLine = bankMove.line_ids.find((l) => l.account_id === journal.suspense_account_id);
  assert.ok(suspenseLine, 'Suspense line should exist');
  assert.equal(suspenseLine.currency_id, eur.id, 'Suspense should be in transaction currency (EUR)');
  assert.ok(suspenseLine.amount_currency < 0, 'Suspense amount_currency should be negative for incoming');
});

test('BANKTX1-6: write-off on foreign-currency transaction with matching currencies uses booked ratio', async () => {
  let db = seed();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  // Rate: 1 USD = 0.8 EUR (1 EUR = 1.25 USD)
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8 }] });
  const partner = search(db, 'res.partner')[0];

  // Create an invoice in EUR (100 EUR = 125 USD at configured rate)
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    company_id: 1,
    currency_id: eur.id,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(invRes.db, invRes.id);

  // Bank transaction: 114 USD received, foreign_currency_id = EUR, amount_currency = 95 EUR
  // Booked at implied rate: 114 USD / 95 EUR = 1.2 USD/EUR (differs from configured 1.25)
  // This creates a statement line with booked company amount of 114 USD
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const fxLineRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-05',
    payment_ref: 'EUR Write-off Test',
    partner_id: partner.id,
    amount: 114,
    foreign_currency_id: eur.id,
    amount_currency: 95,
  });
  db = fxLineRes.db;

  // Get the booked statement amount (company currency)
  const { bookedStatementAmount } = await import('./models/ledger.js');
  const bookedTotal = bookedStatementAmount(db, read(db, LINE, fxLineRes.id));
  assert.equal(bookedTotal, 114, 'Booked total should be 114 USD');

  // Test settleWriteoff directly with acceptBookedRatio=true
  // This simulates what reconcileWith does when sameCurrency && foreign_currency_id
  const { settleWriteoff } = await import('./models/accounting.js');
  const writeoffAccount = search(db, 'account.account').find((a) => a.account_type === 'expense');
  assert.ok(writeoffAccount, 'Expense account must exist');

  // Write-off: 5 EUR in transaction currency
  // With acceptBookedRatio=true, companyAmount = 5 * 114/95 = 6 USD (booked ratio)
  // Without acceptBookedRatio, it would be 5 * 1.25 = 6.25 USD (configured rate)
  const writeoffDb = settleWriteoff(db, invRes.id, 5, 6, '2026-06-05', {
    accountId: writeoffAccount.id,
    label: 'FX Difference',
    journalId: journal.id,
    acceptBookedRatio: true,
  });

  // Verify the write-off move was created with correct company amount
  const writeoffMove = read(writeoffDb.db, 'account.move', writeoffDb.id);
  assert.ok(writeoffMove, 'Write-off move should exist');
  const writeoffLine = writeoffMove.line_ids.find((l) => l.name === 'FX Difference');
  assert.ok(writeoffLine, 'Write-off line should exist');
  // Company amount should be 6 USD (booked ratio), not 6.25 USD (configured rate)
  const companyAmount = Math.abs(Number(writeoffLine.debit || 0) - Number(writeoffLine.credit || 0));
  assert.equal(companyAmount, 6, 'Write-off company amount should use booked ratio (6 USD) not configured rate (6.25 USD)');
});

test('BANKTX1-7: transaction_details cannot be edited after creation', () => {
  let db = seed();
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);

  // Create a line via OFX import (sets transaction_details)
  const ofx = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
  <STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260610<TRNAMT>100.00<FITID>TD-EDIT-1<NAME>Test Partner<MEMO>Test</MEMO></STMTTRN>
  </BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  db = importStatement(db, 'td.ofx', ofx, { journal_id: journal.id }).db;
  const line = search(db, LINE).find((l) => l.unique_import_id === 'TD-EDIT-1');
  const originalDetails = { ...line.transaction_details };

  // Try to change transaction_details or import_source on write - should fail
  assert.throws(
    () => write(db, LINE, line.id, { transaction_details: { forged: 'data' } }),
    (err) => err.message === 'Transaction details cannot be changed after creation',
  );
  assert.throws(
    () => write(db, LINE, line.id, { import_source: 'csv' }),
    (err) => err.message === 'Import origin cannot be changed after creation',
  );

  // Plain user create with transaction_details (no unique_import_id or import_source) is rejected (directly and via applyDiff)
  assert.throws(
    () => create(db, LINE, { journal_id: journal.id, date: '2026-06-11', payment_ref: 'Manual', amount: 10, transaction_details: { forged: 1 } }),
    (err) => err.message === 'Transaction details may only be set on import or online synchronization',
  );
  const forgedDetailsDb = {
    ...db,
    records: {
      ...db.records,
      [LINE]: [...db.records[LINE], { ...line, id: 99911, bank_move_id: null, unique_import_id: null, import_source: null, transaction_details: { forged: 1 } }],
    },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, forgedDetailsDb), { isAdmin: true }),
    (err) => err.message === 'Transaction details may only be set on import or online synchronization',
  );

  // Setting import_source without transaction_details is rejected
  assert.throws(
    () => create(db, LINE, { journal_id: journal.id, date: '2026-06-11', payment_ref: 'Manual Source', amount: 10, import_source: 'csv' }),
    (err) => err.message === 'Import origin is only set with imported transaction details',
  );

  // Verify transaction_details unchanged
  const unchangedLine = read(db, LINE, line.id);
  assert.deepEqual(unchangedLine.transaction_details, originalDetails);

  // But creating a new line with transaction_details should work when unique_import_id is set (simulating import)
  const newLineRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-11',
    payment_ref: 'New Line',
    amount: 50,
    unique_import_id: 'SIMULATED-IMPORT-1',
    transaction_details: { custom: 'import data' },
  });
  const newLine = read(newLineRes.db, LINE, newLineRes.id);
  assert.deepEqual(newLine.transaction_details, { custom: 'import data' });
});

test('BANKTX1-8: exact foreign currency matching and amount tolerance in company currency', async () => {
  let db = seed();
  const usd = search(db, 'res.currency').find((c) => c.name === 'USD');
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  // Rate: 1 EUR = 1.25 USD
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8 }] });
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  db = write(db, 'account.journal', journal.id, { currency_id: usd.id });
  const partner = search(db, 'res.partner')[0];

  // Create an invoice in EUR: 100 EUR = 125 USD
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    company_id: 1,
    currency_id: eur.id,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(invRes.db, invRes.id);

  // Bank transaction in USD journal with EUR transaction currency: 130 USD, 100 EUR
  // Exact match in EUR succeeds (100 == 100), so tolerance is not needed.
  const fxLineRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-05',
    payment_ref: 'Exact Match Test',
    partner_id: partner.id,
    amount: 130,
    foreign_currency_id: eur.id,
    amount_currency: 100,
  });
  db = fxLineRes.db;

  const { applyRule } = await import('./models/reconcile.js');

  // Rule with amount tolerance of 3 USD - exact match should succeed regardless of tolerance
  const rule = create(db, 'account.reconcile.model', {
    name: 'Amount Tolerance 3 USD',
    sequence: 10,
    rule_type: 'matching_rule',
    trigger: 'auto_reconcile',
    match_partner: true,
    payment_tolerance: 3,
    payment_tolerance_type: 'amount',
    line_ids: [],
  });
  db = rule.db;
  const resultDb = applyRule(db, read(db, 'account.reconcile.model', rule.id), read(db, LINE, fxLineRes.id));
  const resultLine = read(resultDb, LINE, fxLineRes.id);
  assert.equal(resultLine.state, 'reconciled', 'Exact match in foreign currency should succeed');

  // Now test tolerance behavior: create a line where exact match fails (101 EUR vs 100 EUR invoice)
  // but amount tolerance in company currency allows match with write-off account.
  const fxLineRes2 = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-06',
    payment_ref: 'Tolerance Test',
    partner_id: partner.id,
    amount: 130,
    foreign_currency_id: eur.id,
    amount_currency: 101,
  });
  db = fxLineRes2.db;

  // Need a write-off account for tolerance to fully reconcile
  const woAcc = search(db, 'account.account').find((a) => a.code === '690000');
  const rule2 = create(db, 'account.reconcile.model', {
    name: 'Amount Tolerance 5 USD with Write-off',
    sequence: 10,
    rule_type: 'matching_rule',
    trigger: 'auto_reconcile',
    match_partner: true,
    payment_tolerance: 5,
    payment_tolerance_type: 'amount',
    line_ids: [{ account_id: woAcc.id, amount_type: 'percentage', amount: 100, label: 'Rate Diff' }],
  });
  db = rule2.db;
  const resultDb2 = applyRule(db, read(db, 'account.reconcile.model', rule2.id), read(db, LINE, fxLineRes2.id));
  const resultLine2 = read(resultDb2, LINE, fxLineRes2.id);
  assert.equal(resultLine2.state, 'reconciled', 'Tolerance in company currency with write-off should fully reconcile');
});

test('BANKTX1-9: foreign payment with company-currency transaction on foreign journal validates against booked amount', async () => {
  let db = seed();
  const usd = search(db, 'res.currency').find((c) => c.name === 'USD');
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  // Rate: 1 EUR = 1.25 USD
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8 }] });
  const eurJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  db = write(db, 'account.journal', eurJournal.id, { currency_id: eur.id });
  const partner = search(db, 'res.partner')[0];

  // Create an invoice in USD
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    company_id: 1,
    currency_id: usd.id,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(invRes.db, invRes.id);

  // Bank transaction: EUR journal, but foreign_currency_id = USD (company currency), amount_currency = 100 USD
  // Booked amount: 100 USD (since foreign_currency_id is company currency)
  // At spot rate this would be 80 EUR, but booked at 100 USD
  const fxLineRes = create(db, LINE, {
    journal_id: eurJournal.id,
    date: '2026-06-05',
    payment_ref: 'USD on EUR Journal',
    partner_id: partner.id,
    amount: 80, // 80 EUR in journal currency
    foreign_currency_id: usd.id,
    amount_currency: 100, // 100 USD in company currency
  });
  db = fxLineRes.db;

  // Pay the invoice using this statement line - should not throw "Payment company amount does not match"
  const { payMove } = await import('./models/accounting.js');
  const paidDb = payMove(db, invRes.id, 100, '2026-06-05', { statementLineId: fxLineRes.id });

  // Verify the payment was created and the invoice is paid
  const paidInvoice = read(paidDb, 'account.move', invRes.id);
  assert.equal(paidInvoice.amount_residual, 0, 'Invoice should be fully paid');

  // The payment should be validated against the booked 100 USD, not spot conversion
  // (moveInvariant would have thrown if it used spot conversion 80 EUR -> 100 USD)
  const payment = search(paidDb, 'account.payment').find((p) => p.invoice_id === invRes.id);
  assert.ok(payment, 'Payment record should exist');
  assert.equal(payment.state, 'posted');
});

test('BANKTX1-10: archived currency does not block existing transaction operations', () => {
  let db = seed();
  const usd = search(db, 'res.currency').find((c) => c.name === 'USD');
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8 }] });
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  db = write(db, 'account.journal', journal.id, { currency_id: usd.id });
  const partner = search(db, 'res.partner')[0];

  // Create an invoice in EUR
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner.id,
    company_id: 1,
    currency_id: eur.id,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(invRes.db, invRes.id);

  // Bank transaction with EUR as foreign currency
  const fxLineRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-05',
    payment_ref: 'EUR Transaction',
    partner_id: partner.id,
    amount: 120,
    foreign_currency_id: eur.id,
    amount_currency: 100,
  });
  db = fxLineRes.db;

  // Archive EUR currency
  db = write(db, 'res.currency', eur.id, { active: false });

  // Operations on the existing line should still work (match, unreconcile, etc.)
  // Reconcile the line
  const reconciledDb = runBtn(db, fxLineRes.id, 'Reconcile');
  const reconciledLine = read(reconciledDb, LINE, fxLineRes.id);
  assert.equal(reconciledLine.state, 'reconciled');

  // Unreconcile should also work
  const unrecDb = unreconcile(reconciledDb, read(reconciledDb, LINE, fxLineRes.id)).db;
  const unrecLine = read(unrecDb, LINE, fxLineRes.id);
  assert.equal(unrecLine.state, 'to_check');

  // Changing partner should work
  const partner2 = search(db, 'res.partner').find((p) => p.id !== partner.id);
  const partnerChangeDb = write(unrecDb, LINE, unrecLine.id, { partner_id: partner2.id });
  const changedLine = read(partnerChangeDb, LINE, unrecLine.id);
  assert.equal(changedLine.partner_id, partner2.id);
});

test('BANKTX1-11: candidates does not filter by name-matched partner', () => {
  let db = seed();
  const usd = search(db, 'res.currency').find((c) => c.name === 'USD');
  const journal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  db = write(db, 'account.journal', journal.id, { currency_id: usd.id });
  const partners = search(db, 'res.partner');
  const partner1 = partners[0];
  const partner2 = partners[1];

  // Create invoices for two different partners
  const inv1Res = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner1.id,
    company_id: 1,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(inv1Res.db, inv1Res.id);

  const inv2Res = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: partner2.id,
    company_id: 1,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(inv2Res.db, inv2Res.id);

  // Bank transaction with partner_name matching partner1 but no partner_id
  const lineRes = create(db, LINE, {
    journal_id: journal.id,
    date: '2026-06-05',
    payment_ref: 'Name Match Test',
    amount: 100,
    partner_name: partner1.name,
  });
  db = lineRes.db;
  const line = read(db, LINE, lineRes.id);

  // candidates should return BOTH invoices (not filtered by name-matched partner)
  const cands = candidates(db, line);
  assert.ok(cands.some((m) => m.id === inv1Res.id), 'Should include partner1 invoice');
  assert.ok(cands.some((m) => m.id === inv2Res.id), 'Should include partner2 invoice (not hidden by name match)');

  // But partner1's invoice should be ranked first
  assert.equal(cands[0].id, inv1Res.id, 'Name-matched partner invoice should be ranked first');

  // If partner_id is set, only that partner's invoices should appear
  const lineWithPartner = write(db, LINE, line.id, { partner_id: partner2.id });
  const candsWithPartner = candidates(lineWithPartner, read(lineWithPartner, LINE, line.id));
  assert.ok(!candsWithPartner.some((m) => m.id === inv1Res.id), 'Should not include partner1 when partner_id is partner2');
  assert.ok(candsWithPartner.some((m) => m.id === inv2Res.id), 'Should include partner2');
});
