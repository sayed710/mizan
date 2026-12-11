// Regression tests for the accounting settings review round: every finding below failed before its fix.
import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { createCompany } from './models/company.js';
import { installCompanyChartTemplate } from './models/chart-template.js';
import { mapTax } from './models/taxes.js';
import { taxReturnBoxes } from './models/taxExport.js';
import { postMove } from './models/accounting.js';
import { batchSendSummary, runSendMoves, sendMovesWizard } from './models/invoiceSend.js';
import { seed } from './seed.js';
import { applyDiff, assignIds, diffDb } from './sync.js';
import { handleApi } from '../server/api.js';
import { applyDigitizedBill } from '../server/digitized-store.js';
import { createDigitizedBill, finishDigitizedBill } from '../server/integrations.js';
import { uploadMoves } from './views/uploadMoves.js';
import { find, setupDom } from './test-support/dom.js';
import { MIGRATIONS, SCHEMA_VERSION } from './migrations.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

/** A company with its own chart, so a package switch never touches the seeded company. */
function companyWithChart(name, template = 'eg') {
  const created = createCompany(seed(), { name, chart_template: template });
  return { db: created.db, companyId: created.id };
}

/** The tax names a package installs, for one company. */
const packageTaxes = (db, companyId) => search(db, 'account.tax')
  .filter((t) => (t.company_id ?? 1) === companyId);

test('Finding 1: a generic company write of chart_template installs the package accounting configuration', () => {
  const { db, companyId } = companyWithChart('Generic Write Co');
  // A plain write is the API path: it must not leave the label ahead of the configuration it describes.
  const next = write(db, 'res.company', companyId, { chart_template: 'sa' });
  const company = read(next, 'res.company', companyId);
  assert.equal(company.chart_template, 'sa');
  assert.equal(company.tax_return_template, 'sa_vat', 'the package tax return template is installed');
  assert.equal(company.invoice_qr, 'zatca', 'the package payment QR format is installed');
  assert.equal(read(next, 'account.tax', company.account_sale_tax_id).amount, 15, 'the package VAT replaces the default tax');
  assert.equal(read(next, 'account.tax', company.account_purchase_tax_id).amount, 15);
  assert.ok(company.domestic_fiscal_position_id, 'the package fiscal position is installed');
  // The installed accounts and taxes belong to the company, not to the seeded one.
  assert.ok(search(next, 'account.tax').some((t) => t.company_id === companyId && t.name === 'VAT 15%'));
});

test('Finding 1: a generic API company PATCH installs the package accounting configuration', () => {
  const { db, companyId } = companyWithChart('Api Patch Co');
  const result = handleApi({
    db,
    method: 'PATCH',
    path: `/api/v1/res.company/${companyId}`,
    query: new URLSearchParams(),
    body: { chart_template: 'sa' },
    user: { name: 'Admin', isAdmin: true },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const saved = result.db;
  const company = read(saved, 'res.company', companyId);
  assert.equal(company.chart_template, 'sa');
  assert.equal(company.tax_return_template, 'sa_vat');
  assert.equal(company.invoice_qr, 'zatca');
  assert.equal(read(saved, 'account.tax', company.account_sale_tax_id).amount, 15);
  // The saved database carries the installed taxes, not only the label.
  assert.ok(search(saved, 'account.tax').some((t) => t.company_id === companyId && t.name === 'VAT 15%'));
});

test('Finding 1: a raw diff changing only chart_template without installing the package is rejected', () => {
  const { db, companyId } = companyWithChart('Raw Diff Co', 'eg');
  const tampered = {
    ...db,
    records: {
      ...db.records,
      'res.company': db.records['res.company'].map((c) => (c.id === companyId ? { ...c, chart_template: 'sa' } : c)),
    },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, tampered), { isAdmin: true }),
    /localization|tax|chart/i,
  );
});

test('Review 1: non-admin sync cannot install a chart template or bypass CONTROL_FIELDS via ctx flags', () => {
  const { db, companyId } = companyWithChart('NonAdmin Chart Co', 'eg');

  const viaWrite = write(db, 'res.company', companyId, { chart_template: 'sa' });
  assert.throws(
    () => applyDiff(db, diffDb(db, viaWrite), { isAdmin: false }),
    /Only administrators/i,
  );

  const viaInstaller = installCompanyChartTemplate(db, companyId, 'sa').db;
  assert.throws(
    () => applyDiff(db, diffDb(db, viaInstaller), { isAdmin: false }),
    /Only administrators/i,
  );

  // Forged internal ctx flags never bypass companyGuard.
  assert.throws(
    () => write(db, 'res.company', companyId, { chart_template: 'sa' }, { chartInstalled: true }),
    /Only administrators/i,
  );
  assert.throws(
    () => write(db, 'res.company', companyId, { lock_date: '2026-01-01' }, { chartInstalled: true }),
    /Only administrators/i,
  );

  const apiDenied = handleApi({
    db,
    method: 'PATCH',
    path: `/api/v1/res.company/${companyId}`,
    query: new URLSearchParams(),
    body: { chart_template: 'sa' },
    user: { name: 'Clerk', isAdmin: false },
  });
  assert.equal(apiDenied.status, 400);
  assert.match(apiDenied.body.error, /Only administrators/i);
});

test('Review 2: onCompanyWrite and applyDiff do not re-run or double-install chart template without ctx flags', () => {
  const { db, companyId } = companyWithChart('No Double Install Co', 'eg');
  const allCompanyTaxes = (d) => (d.records['account.tax'] ?? []).filter((t) => (t.company_id ?? 1) === companyId);
  const taxCountBefore = allCompanyTaxes(db).length;
  const taxSeqBefore = db.seq['account.tax'] ?? 0;

  // Direct installCompanyChartTemplate calls write(res.company) internally without ctx flags;
  // onCompanyWrite must see the package is already installed and not re-install.
  const direct = installCompanyChartTemplate(db, companyId, 'sa').db;
  const viaWrite = write(db, 'res.company', companyId, { chart_template: 'sa' });
  const synced = applyDiff(db, diffDb(db, viaWrite), { isAdmin: true });

  // SA adds 4 new taxes (VAT 15% sale/purchase/included/cash basis) once, never twice,
  // and keeps 6 active taxes (VAT 15% x4 + 0% Exports + 0% Imports).
  assert.equal(allCompanyTaxes(direct).length, taxCountBefore + 4);
  assert.equal(allCompanyTaxes(viaWrite).length, taxCountBefore + 4);
  assert.equal(allCompanyTaxes(synced).length, taxCountBefore + 4);
  assert.equal(packageTaxes(direct, companyId).length, 6);
  assert.equal(packageTaxes(viaWrite, companyId).length, 6);
  assert.equal(packageTaxes(synced, companyId).length, 6);
  assert.equal(direct.seq['account.tax'], taxSeqBefore + 4);
  assert.equal(viaWrite.seq['account.tax'], taxSeqBefore + 4);
  assert.equal(synced.seq['account.tax'], taxSeqBefore + 4);
  assert.deepEqual(read(synced, 'res.company', companyId), read(direct, 'res.company', companyId));
  assert.deepEqual(allCompanyTaxes(synced), allCompanyTaxes(direct));

  // Subsequent writes after sync do not re-run package installation or clobber user overrides.
  const customized = write(synced, 'res.company', companyId, { invoice_qr: 'epc' });
  const afterUnrelated = write(customized, 'res.company', companyId, { phone: '+2010000000', chart_template: 'sa' });
  assert.equal(read(afterUnrelated, 'res.company', companyId).invoice_qr, 'epc');
  assert.equal(afterUnrelated.seq['account.tax'], taxSeqBefore + 4);
});

test('Finding 2: leaving the Saudi package clears the ZATCA QR and keeps an independent EPC choice', () => {
  const { db, companyId } = companyWithChart('QR Switch Co', 'sa');
  const saDb = installCompanyChartTemplate(db, companyId, 'sa').db;
  assert.equal(read(saDb, 'res.company', companyId).invoice_qr, 'zatca', 'the Saudi package installs ZATCA');

  // Switching to Egypt drops the ZATCA format the package installed.
  const egDb = installCompanyChartTemplate(saDb, companyId, 'eg').db;
  assert.equal(read(egDb, 'res.company', companyId).invoice_qr, null, 'the ZATCA format is cleared with the package');
  assert.equal(read(egDb, 'res.company', companyId).chart_template, 'eg');

  // A QR format the user chose for another reason survives the switch.
  const epcDb = write(egDb, 'res.company', companyId, { invoice_qr: 'epc' });
  const genericDb = installCompanyChartTemplate(epcDb, companyId, 'generic_coa').db;
  assert.equal(read(genericDb, 'res.company', companyId).invoice_qr, 'epc', 'an independent QR choice is preserved');
});

test('Finding 2: a printed invoice after leaving the Saudi package carries no ZATCA QR', async () => {
  const { invoiceQrPayload, invoiceQrSettingsForCompany } = await import('./models/qr.js');
  const { db, companyId } = companyWithChart('QR Print Co', 'sa');
  const saDb = installCompanyChartTemplate(db, companyId, 'sa').db;
  const egDb = installCompanyChartTemplate(saDb, companyId, 'eg').db;

  const company = read(egDb, 'res.company', companyId);
  const inv = create(egDb, 'account.move', {
    company_id: companyId,
    move_type: 'out_invoice',
    partner_id: 3,
    invoice_line_ids: [{ name: 'Consulting', qty: 1, price_unit: 100, tax_id: company.account_sale_tax_id, tax: 14 }],
  });
  const posted = postMove(inv.db, inv.id);
  const move = read(posted, 'account.move', inv.id);
  const settings = invoiceQrSettingsForCompany(posted, read(posted, 'res.company', companyId));
  assert.equal(settings.invoice_qr, null, 'the company has no QR format any more');
  assert.equal(invoiceQrPayload(settings, read(posted, 'res.company', companyId), move), null, 'the printed invoice carries no QR');

  // Switching directly from sa to generic_coa also clears ZATCA QR and prints no QR.
  const genericSwitch = companyWithChart('QR Generic Co', 'sa');
  const genericDb = installCompanyChartTemplate(
    installCompanyChartTemplate(genericSwitch.db, genericSwitch.companyId, 'sa').db,
    genericSwitch.companyId,
    'generic_coa',
  ).db;
  const genericCo = read(genericDb, 'res.company', genericSwitch.companyId);
  assert.equal(genericCo.invoice_qr, null, 'switching from sa to generic_coa clears ZATCA QR');
  const inv2 = create(genericDb, 'account.move', {
    company_id: genericSwitch.companyId,
    move_type: 'out_invoice',
    partner_id: 3,
    invoice_line_ids: [{ name: 'Consulting', qty: 1, price_unit: 100, tax_id: genericCo.account_sale_tax_id, tax: 15 }],
  });
  const posted2 = postMove(inv2.db, inv2.id);
  const settings2 = invoiceQrSettingsForCompany(posted2, read(posted2, 'res.company', genericSwitch.companyId));
  assert.equal(settings2.invoice_qr, null);
  assert.equal(invoiceQrPayload(settings2, read(posted2, 'res.company', genericSwitch.companyId), read(posted2, 'account.move', inv2.id)), null);
});

test('Finding 7: switching the fiscal localization package remaps the zero-rated taxes to the new VAT', () => {
  const { db, companyId } = companyWithChart('Package Switch Co', 'eg');
  const egCompany = read(db, 'res.company', companyId);
  const egVat = egCompany.account_sale_tax_id;
  const exportTax = packageTaxes(db, companyId).find((t) => t.name === '0% Exports');
  assert.deepEqual(exportTax.original_tax_ids, [egVat], 'the export tax replaces the Egyptian VAT');

  const saDb = installCompanyChartTemplate(db, companyId, 'sa').db;
  const saCompany = read(saDb, 'res.company', companyId);
  const saVat = saCompany.account_sale_tax_id;
  assert.notEqual(saVat, egVat, 'the Saudi VAT is a new tax');
  assert.equal(read(saDb, 'account.tax', saVat).amount, 15);

  // The Export fiscal position replaces the new VAT on export invoices.
  const exportFp = search(saDb, 'account.fiscal.position').find((fp) => fp.name === 'Export' && fp.company_id === companyId);
  assert.deepEqual(mapTax(saDb, exportFp.id, saVat), [exportTax.id], 'the export tax replaces the new VAT');
  const importTax = packageTaxes(saDb, companyId).find((t) => t.name === '0% Imports');
  assert.deepEqual(importTax.original_tax_ids, [saCompany.account_purchase_tax_id], 'the import tax replaces the new purchase VAT');

  // Switching back restores the Egyptian mapping.
  const egDb = installCompanyChartTemplate(saDb, companyId, 'eg').db;
  const backCompany = read(egDb, 'res.company', companyId);
  assert.equal(read(egDb, 'account.tax', backCompany.account_sale_tax_id).amount, 14);
  const backFp = search(egDb, 'account.fiscal.position').find((fp) => fp.name === 'Export' && fp.company_id === companyId);
  assert.deepEqual(mapTax(egDb, backFp.id, backCompany.account_sale_tax_id), [exportTax.id], 'the export tax replaces the VAT again');
});

test('Finding 7: switching the fiscal localization package archives the taxes the new package does not define', () => {
  const { db, companyId } = companyWithChart('Archive Co', 'eg');
  // A tax the user created must survive the switch.
  const custom = create(db, 'account.tax', {
    name: 'Withholding 5%', type_tax_use: 'sale', amount: 5, amount_type: 'percent', tax_exigibility: 'on_invoice', active: true, company_id: companyId,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: [] },
      { repartition_type: 'tax', factor_percent: 100, account_id: null, tag_ids: [] },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: [] },
      { repartition_type: 'tax', factor_percent: 100, account_id: null, tag_ids: [] },
    ],
  });
  const egVat = read(custom.db, 'res.company', companyId).account_sale_tax_id;

  const saDb = installCompanyChartTemplate(custom.db, companyId, 'sa').db;
  assert.equal(read(saDb, 'account.tax', egVat).active, false, 'the previous VAT is archived');
  const stamp = packageTaxes(saDb, companyId).find((t) => t.name === 'Stamp Duty');
  assert.ok(!stamp || stamp.active === false, 'the stamp duty of the previous package is archived');
  assert.equal(packageTaxes(saDb, companyId).some((t) => t.name === 'VAT 14%'), false, 'the old VAT is not selectable any more');
  assert.equal(packageTaxes(saDb, companyId).some((t) => t.name === 'VAT 14% Included'), false);
  assert.equal(packageTaxes(saDb, companyId).some((t) => t.name === 'VAT 14% (Cash Basis)'), false);
  assert.equal(read(saDb, 'account.tax', custom.id).active, true, 'a tax the user created is not archived');
  assert.equal(packageTaxes(saDb, companyId).some((t) => t.name === 'Withholding 5%'), true);
});

test('Finding 3: mixed-company batch Send wizard never preselects or emails invoices from an email-disabled company', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Opted Out Co' });
  db = write(c2.db, 'res.company', c2.id, { invoice_send_by_email: false });
  db = write(db, 'res.company', 1, { invoice_send_by_email: true });

  const p1 = create(db, 'res.partner', { name: 'Enabled Customer', email: 'enabled@example.com' });
  const p2 = create(p1.db, 'res.partner', { name: 'Disabled Customer', email: 'disabled@example.com' });
  db = p2.db;

  const invEnabled = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: p1.id,
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(invEnabled.db, invEnabled.id);

  const invDisabled = create(db, 'account.move', {
    company_id: c2.id,
    move_type: 'out_invoice',
    partner_id: p2.id,
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 200, tax: 0 }],
  });
  db = postMove(invDisabled.db, invDisabled.id);

  const spec = sendMovesWizard(db, [invEnabled.id, invDisabled.id]);
  assert.equal(spec.wizardModel, 'account.move.send.batch.wizard');
  const emailDefault = spec.fields.find((f) => f.name === 'email').default;
  const downloadDefault = spec.fields.find((f) => f.name === 'download').default;

  const summary = batchSendSummary(db, [read(db, 'account.move', invEnabled.id), read(db, 'account.move', invDisabled.id)]);
  assert.equal(summary.email, 1);
  assert.equal(summary.download, 1);

  const out = runSendMoves(db, [invEnabled.id, invDisabled.id], { email: emailDefault, download: downloadDefault, live: true });
  assert.deepEqual(out.emailIds, [invEnabled.id], 'only the email-enabled company invoice is emailed');
  assert.equal(Object.hasOwn(out.emailPayloads, invDisabled.id), false, 'opted-out company invoice receives no email payload');
});

test('Finding 4: disabling bill digitization while extraction is running blocks both finishDigitizedBill and createDigitizedBill', async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  try {
    // 1. finishDigitizedBill (existing draft bill)
    let db = write(seed(), 'res.company', 1, { extract_in_invoice_digitalization_mode: 'auto_send' });
    const bill = create(db, 'account.move', { move_type: 'in_invoice', company_id: 1, state: 'draft' });
    db = bill.db;
    let base = db;
    const store = {
      get: () => { base = db; return db; },
      commit: (next) => { db = next; },
      commitDigitizedBill: (next, id) => { db = applyDigitizedBill(db, base, next, id, { isAdmin: true }); },
    };

    globalThis.fetch = async () => {
      // Simulate an admin disabling digitization while extraction is in flight.
      db = write(db, 'res.company', 1, { extract_in_invoice_digitalization_mode: 'no_send' });
      return new Response(JSON.stringify({
        content: [{ type: 'tool_use', input: { vendor: 'Test Vendor', reference: 'B-1', invoice_date: '2026-01-10', lines: [{ description: 'Item', quantity: 1, unit_price: 50, tax_percent: 0 }] } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    await assert.rejects(
      () => finishDigitizedBill(store, { id: bill.id, draft_only: true, file: { name: 'bill.pdf', type: 'application/pdf', data: 'AQI=' } }),
      /Bill digitization is disabled/,
    );
    assert.equal(read(db, 'account.move', bill.id).digitized_document ?? false, false, 'draft bill was not digitized');

    // 2. createDigitizedBill (new bill)
    db = write(seed(), 'res.company', 1, { extract_in_invoice_digitalization_mode: 'auto_send' });
    const countBefore = search(db, 'account.move').length;
    globalThis.fetch = async () => {
      db = write(db, 'res.company', 1, { extract_in_invoice_digitalization_mode: 'no_send' });
      return new Response(JSON.stringify({
        content: [{ type: 'tool_use', input: { vendor: 'Test Vendor 2', reference: 'B-2', invoice_date: '2026-01-11', lines: [{ description: 'Item', quantity: 1, unit_price: 75, tax_percent: 0 }] } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    await assert.rejects(
      () => createDigitizedBill(store, { company_id: 1, file: { name: 'bill2.pdf', type: 'application/pdf', data: 'AQI=' } }),
      /Bill digitization is disabled/,
    );
    assert.equal(search(db, 'account.move').length, countBefore, 'no digitized bill was created after disabling');
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = oldKey;
  }
});

test('Finding 5: switching to manual_send while upload commit is pending prevents automatic digitization', async () => {
  let db = write(seed(), 'res.company', 1, { extract_in_invoice_digitalization_mode: 'auto_send' });
  let digitizedCalls = 0;
  const pdfFile = { name: 'pending-bill.pdf', type: 'application/pdf', size: 2, data: 'data:application/pdf;base64,AQI=' };

  const res = await uploadMoves([pdfFile], { moveType: 'in_invoice', companyId: 1 }, {
    getDb: () => db,
    commit: async (next) => {
      const assigned = assignIds(db, diffDb(db, next));
      db = applyDiff(db, assigned.diff, { isAdmin: true });
      // Admin switches company digitization mode to on-demand while the upload commit is resolving.
      db = write(db, 'res.company', 1, { extract_in_invoice_digitalization_mode: 'manual_send' });
      return { ok: true, remapped: assigned.remapped };
    },
    ai: true,
    digitize: async () => {
      digitizedCalls += 1;
      return { ok: true };
    },
  });

  assert.equal(res.ids.length, 1);
  assert.deepEqual(res.errors, []);
  assert.equal(digitizedCalls, 0, 'automatic digitization must not run once mode changed to manual_send');
});

test('Finding 6: bank feeds status ignores online_sync journals without a linked syncable online account', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');

  await initStore();
  let db = seed();
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  // Mark journal as online_sync WITHOUT any account.online.account linked to it.
  db = write(db, 'account.journal', bankJournal.id, { bank_statements_source: 'online_sync' });
  const link = create(db, 'account.online.link', {
    name: 'Connected Link',
    provider: 'demo',
    state: 'connected',
    company_id: 1,
  });
  db = link.db;

  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const propsOf = (n) => n?.[Object.keys(n).find((k) => k.startsWith('__reactProps$'))];

  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(Settings));
    });
    const statusEl = find(host, (n) => propsOf(n)?.id === 'bank_feeds');
    assert.ok(statusEl, 'bank_feeds status renders');
    assert.match(statusEl.textContent, /0 journal\(s\) synced/, 'unsyncable journal without linked online account is not counted');

    // Now link an active online account to that journal -> counts 1 synced journal.
    const linked = create(db, 'account.online.account', {
      name: 'Main Bank Account',
      link_id: link.id,
      journal_id: bankJournal.id,
      company_id: 1,
    });
    await React.act(async () => {
      await commit(linked.db);
    });
    assert.match(find(host, (n) => propsOf(n)?.id === 'bank_feeds').textContent, /1 journal\(s\) synced/);

    // Disconnecting the link drops syncable count back to 0.
    const disconnected = write(linked.db, 'account.online.link', link.id, { state: 'disconnected' });
    await React.act(async () => {
      await commit(disconnected);
    });
    assert.match(find(host, (n) => propsOf(n)?.id === 'bank_feeds').textContent, /0 journal\(s\) synced/);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('Finding 8: migration versions are strictly consecutive with no skipped version 92', () => {
  MIGRATIONS.forEach((m, i) => {
    assert.equal(m.version, i + 1, `migration ${m.name} should have consecutive version ${i + 1}`);
  });
  assert.equal(SCHEMA_VERSION, 101);
});

test('Qodo: combined chart_template and tax_return_template update uses the installed localization values', () => {
  const { db, companyId } = companyWithChart('Combined Switch Co', 'eg');
  const before = read(db, 'res.company', companyId);
  const domesticFp = search(db, 'account.fiscal.position').find((fp) => fp.name === 'Domestic' && fp.company_id === companyId);
  const exportFp = search(db, 'account.fiscal.position').find((fp) => fp.name === 'Export' && fp.company_id === companyId);

  // Combined ORM write carrying conflicting package-owned fields must install the SA package values.
  const written = write(db, 'res.company', companyId, {
    chart_template: 'sa',
    tax_return_template: 'eg_vat',
    account_sale_tax_id: before.account_sale_tax_id,
    account_purchase_tax_id: before.account_purchase_tax_id,
    domestic_fiscal_position_id: exportFp.id,
    invoice_qr: 'epc',
  });
  const afterWrite = read(written, 'res.company', companyId);
  assert.equal(afterWrite.chart_template, 'sa');
  assert.equal(afterWrite.tax_return_template, 'sa_vat');
  assert.equal(afterWrite.invoice_qr, 'zatca');
  assert.equal(afterWrite.domestic_fiscal_position_id, domesticFp.id);
  assert.equal(read(written, 'account.tax', afterWrite.account_sale_tax_id).amount, 15);
  assert.equal(read(written, 'account.tax', afterWrite.account_purchase_tax_id).amount, 15);
  assert.equal(taxReturnBoxes(written, { from: '2026-01-01', to: '2026-12-31', company_id: companyId }).template, 'sa_vat');

  // Sync round-trip verifies the guard/invariant on the resulting diff without ctx flags.
  const synced = applyDiff(db, diffDb(db, written), { isAdmin: true });
  assert.equal(read(synced, 'res.company', companyId).tax_return_template, 'sa_vat');

  // Combined API PATCH with conflicting tax_return_template and package-owned fields installs SA values.
  const apiRes = handleApi({
    db,
    method: 'PATCH',
    path: `/api/v1/res.company/${companyId}`,
    query: new URLSearchParams(),
    body: {
      chart_template: 'sa',
      tax_return_template: 'eg_vat',
      account_sale_tax_id: before.account_sale_tax_id,
      account_purchase_tax_id: before.account_purchase_tax_id,
      domestic_fiscal_position_id: exportFp.id,
      invoice_qr: 'epc',
    },
    user: { name: 'Admin', isAdmin: true },
  });
  assert.equal(apiRes.status, 200, JSON.stringify(apiRes.body));
  const apiCo = read(apiRes.db, 'res.company', companyId);
  assert.equal(apiCo.chart_template, 'sa');
  assert.equal(apiCo.tax_return_template, 'sa_vat');
  assert.equal(apiCo.invoice_qr, 'zatca');
  assert.equal(apiCo.domestic_fiscal_position_id, domesticFp.id);
  assert.equal(read(apiRes.db, 'account.tax', apiCo.account_sale_tax_id).amount, 15);
  assert.equal(read(apiRes.db, 'account.tax', apiCo.account_purchase_tax_id).amount, 15);
  assert.equal(taxReturnBoxes(apiRes.db, { from: '2026-01-01', to: '2026-12-31', company_id: companyId }).template, 'sa_vat');

  // Switching back to EG while supplying conflicting SA values installs EG values and clears ZATCA QR.
  const backRes = handleApi({
    db: apiRes.db,
    method: 'PATCH',
    path: `/api/v1/res.company/${companyId}`,
    query: new URLSearchParams(),
    body: {
      chart_template: 'eg',
      tax_return_template: 'sa_vat',
      invoice_qr: 'zatca',
    },
    user: { name: 'Admin', isAdmin: true },
  });
  assert.equal(backRes.status, 200, JSON.stringify(backRes.body));
  const backCo = read(backRes.db, 'res.company', companyId);
  assert.equal(backCo.chart_template, 'eg');
  assert.equal(backCo.tax_return_template, 'eg_vat');
  assert.equal(backCo.invoice_qr, null);
  assert.equal(taxReturnBoxes(backRes.db, { from: '2026-01-01', to: '2026-12-31', company_id: companyId }).template, 'eg_vat');

  // Raw diff tampering remains rejected by chartTemplateInvariantError.
  const tampered = {
    ...db,
    records: {
      ...db.records,
      'res.company': db.records['res.company'].map((c) => (c.id === companyId ? { ...c, chart_template: 'sa', tax_return_template: 'eg_vat' } : c)),
    },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, tampered), { isAdmin: true }),
    /tax return template/i,
  );
});
