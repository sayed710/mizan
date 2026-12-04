import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { seed } from './seed.js';
import { create, read, search, setActiveCompany, write, unlink } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { ACCOUNTING_CONFIG, apps, findLeaf, menusFor, models, modelsForApps, readOnlyForApps, targetOf } from './models/index.js';
import { createCompany } from './models/company.js';
import { setupDom } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const textOf = (node) => (node?.nodeType === 3 ? node.nodeValue : (node?.childNodes ?? []).map(textOf).join(''));
const findAll = (node, pred, acc = []) => {
  if (!node) return acc;
  if (pred(node)) acc.push(node);
  for (const child of node.childNodes ?? []) findAll(child, pred, acc);
  return acc;
};

test('Configuration > Accounting > Checks menu opens account.return.check.template while Vendors > Checks remains unchanged', () => {
  const accounting = apps.find((a) => a.id === 'accounting');
  assert.ok(accounting, 'Accounting app exists');

  const configMenu = menusFor('accounting').find((m) => m.label === 'Configuration');
  const accountingSub = configMenu?.children?.find((m) => m.label === 'Accounting');
  const checksConfigLeaf = accountingSub?.children?.find((m) => m.label === 'Checks');
  assert.ok(checksConfigLeaf, 'Configuration > Accounting > Checks menu entry exists');
  assert.equal(checksConfigLeaf.model, 'account.return.check.template');
  assert.equal(checksConfigLeaf.key, 'return-checks');
  assert.equal(targetOf('account.return.check.template'), '#/accounting/return-checks');
  assert.equal(findLeaf(accounting, 'return-checks')?.model, 'account.return.check.template');

  const vendorsMenu = menusFor('accounting').find((m) => m.label === 'Vendors');
  const vendorChecksLeaf = vendorsMenu?.children?.find((m) => m.key === 'checks');
  assert.ok(vendorChecksLeaf, 'Vendors > Checks report entry still exists');
  assert.equal(vendorChecksLeaf.label, 'Checks');
  assert.equal(vendorChecksLeaf.type, 'report');
  assert.equal(vendorChecksLeaf.report, 'checks');
  assert.equal(findLeaf(accounting, 'checks')?.report, 'checks');
});

test('account.return.check.template exposes Odoo list columns and renders list view', async () => {
  const def = models['account.return.check.template'];
  assert.ok(def, 'account.return.check.template model is registered');
  assert.equal(def.label, 'Check Templates');
  assert.deepEqual(def.list, ['name', 'return_type', 'cycle']);
  assert.equal(def.fields.name.label, 'Title');
  assert.equal(def.fields.return_type.label, 'Tax Return/Audit');
  assert.equal(def.fields.cycle.label, 'Cycle');
  assert.equal(def.fields.code.label, 'Code');
  assert.equal(def.fields.type.label, 'Type');
  assert.equal(def.fields.model.label, 'Model');
  assert.equal(def.fields.domain.label, 'Domain');
  assert.equal(def.fields.description.label, 'Description');

  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  const { initStore, commit } = await import('./store.js');
  const { ActionView } = await import('./views/ActionView.jsx');
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');

  await initStore();
  let db = seed();
  const returnType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1);
  assert.ok(returnType);
  const created = create(db, 'account.return.check.template', {
    name: 'Empty Suspense accounts',
    code: 'empty_suspense',
    return_type: returnType.id,
    cycle: 'treasury_and_financing',
    type: 'automate',
    model: 'account.move.line',
    description: 'Verify suspense accounts have zero balance at closing.',
  });
  db = created.db;
  commit(db);

  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    const leaf = findLeaf(apps.find((a) => a.id === 'accounting'), 'return-checks');
    await React.act(async () => {
      root.render(React.createElement(ActionView, {
        leaf,
        base: '#/accounting/return-checks',
        params: new URLSearchParams(),
      }));
    });
    const headers = findAll(host, (n) => n.tagName === 'TH').map((th) => textOf(th).trim());
    assert.ok(headers.some((h) => h.includes('Title')), `Expected Title header in ${headers.join(', ')}`);
    assert.ok(headers.some((h) => h.includes('Tax Return/Audit')), `Expected Tax Return/Audit header in ${headers.join(', ')}`);
    assert.ok(headers.some((h) => h.includes('Cycle')), `Expected Cycle header in ${headers.join(', ')}`);
    const bodyText = textOf(host);
    assert.ok(bodyText.includes('Empty Suspense accounts'));
    assert.ok(bodyText.includes(returnType.name));
    assert.ok(bodyText.includes('Treasury and Financing'));
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('account.return.check.template enforces company scoping', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Branch Co', currency_id: read(db, 'res.company', 1).currency_id });
  db = c2.db;

  const rt1 = search(db, 'account.return.type').find((t) => t.company_id === 1);
  const rt2 = search(db, 'account.return.type').find((t) => t.company_id === c2.id);
  assert.ok(rt1 && rt2);

  const tpl1 = create(db, 'account.return.check.template', {
    name: 'Co1 Check',
    return_type: rt1.id,
    cycle: 'regulatory_compliance',
    company_id: 1,
  });
  db = tpl1.db;

  const tpl2 = create(db, 'account.return.check.template', {
    name: 'Co2 Check',
    return_type: rt2.id,
    cycle: 'equity',
    company_id: c2.id,
  });
  db = tpl2.db;

  assert.throws(
    () => create(db, 'account.return.check.template', {
      name: 'Cross-company link',
      return_type: rt2.id,
      company_id: 1,
    }),
    /Return type must belong to the check template company/,
  );

  try {
    setActiveCompany(1);
    assert.deepEqual(search(db, 'account.return.check.template').map((r) => r.id), [tpl1.id]);
    setActiveCompany(c2.id);
    assert.deepEqual(search(db, 'account.return.check.template').map((r) => r.id), [tpl2.id]);
  } finally {
    setActiveCompany(null);
  }

  const writeCo2FromCo1Scope = write(db, 'account.return.check.template', tpl2.id, { name: 'Foreign edit' });
  assert.throws(
    () => applyDiff(db, diffDb(db, writeCo2FromCo1Scope), { isAdmin: true, companies: new Set([1]) }),
    /No access to this company's account\.return\.check\.template records/,
  );
});

test('non-admin and non-accounting users cannot edit account.return.check.template through sync', () => {
  let db = seed();
  assert.ok(ACCOUNTING_CONFIG.includes('account.return.check.template'));

  const created = create(db, 'account.return.check.template', {
    name: 'Draft Entries',
    cycle: 'regulatory_compliance',
    type: 'automate',
  });
  const afterCreateDiff = diffDb(db, created.db);

  // Non-admin accounting user cannot create
  const acctReadOnly = readOnlyForApps(['accounting']);
  const acctAllowed = modelsForApps(['accounting']);
  assert.throws(
    () => applyDiff(db, afterCreateDiff, { isAdmin: false, allowed: acctAllowed, readOnly: acctReadOnly }),
    /Only administrators can modify return check templates/,
  );

  // Non-accounting user is rejected by app access and ACCOUNTING_CONFIG read-only guard
  const salesReadOnly = readOnlyForApps(['sales']);
  const salesAllowed = modelsForApps(['sales']);
  assert.throws(
    () => applyDiff(db, afterCreateDiff, { isAdmin: false, allowed: salesAllowed, readOnly: salesReadOnly }),
    /No access to account\.return\.check\.template/,
  );
  assert.throws(
    () => applyDiff(db, afterCreateDiff, { isAdmin: false, readOnly: salesReadOnly }),
    /Only Accounting users can change Check Templates/,
  );

  // Admin creates, updates, and deletes successfully
  db = applyDiff(db, afterCreateDiff, { isAdmin: true });
  assert.equal(read(db, 'account.return.check.template', created.id)?.name, 'Draft Entries');

  const updatedDb = write(db, 'account.return.check.template', created.id, { name: 'Posted Entries Only' });
  const updateDiff = diffDb(db, updatedDb);
  assert.throws(
    () => applyDiff(db, updateDiff, { isAdmin: false, allowed: acctAllowed, readOnly: acctReadOnly }),
    /Only administrators can modify return check templates/,
  );
  db = applyDiff(db, updateDiff, { isAdmin: true });
  assert.equal(read(db, 'account.return.check.template', created.id)?.name, 'Posted Entries Only');

  const deletedDb = unlink(db, 'account.return.check.template', [created.id]);
  const deleteDiff = diffDb(db, deletedDb);
  assert.throws(
    () => applyDiff(db, deleteDiff, { isAdmin: false, allowed: acctAllowed, readOnly: acctReadOnly }),
    /Only administrators can delete return check templates/,
  );
  db = applyDiff(db, deleteDiff, { isAdmin: true });
  assert.equal(read(db, 'account.return.check.template', created.id), undefined);
});
