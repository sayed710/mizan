import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { setupDom, find } from './test-support/dom.js';
import { create, read, search, unlink, updateSettings, write } from './orm.js';
import { seed } from './seed.js';
import { menusFor, models } from './models/index.js';
import { createCompany } from './models/company.js';
import { accountsShareCompanyWithHierarchy } from './models/account-company.js';
import { accountId, postEntry } from './models/ledger.js';
import { trialBalance } from './models/reports.js';
import { consolidate } from './models/consolidation.js';
import { actionRecords } from './companyView.js';
import { duplicateValues } from './duplicate.js';
import { applyDiff, diffDb } from './sync.js';
import { translate } from './i18n.js';
import { restrictRecords } from './models/company.js';
import { evaluateStoredReport } from './models/reportEngine.js';
import { configurableReport } from './models/configurableReports.js';
import { journalAuditExportRows } from './models/journal_audit_export.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const classOf = (node) => props(node)?.className ?? node?.className ?? '';
const hasClass = (node, cls) => typeof classOf(node) === 'string' && classOf(node).split(/\s+/).includes(cls);
const allFind = (root, pred, out = []) => {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const child of root.childNodes ?? []) allFind(child, pred, out);
  return out;
};

const findLeafByKey = (items, key) => {
  for (const item of items) {
    if (item.key === key) return item;
    if (item.children) {
      const found = findLeafByKey(item.children, key);
      if (found) return found;
    }
  }
  return null;
};

const accountsLeaf = () => findLeafByKey(menusFor('accounting'), 'accounts');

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
  const origCreate = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    const el = origCreate(tag);
    el.insertBefore = (child, before) => {
      const idx = before ? el.childNodes.indexOf(before) : -1;
      if (idx >= 0) el.childNodes.splice(idx, 0, child);
      else el.childNodes.push(child);
      child.parentNode = el;
      if (child.tagName === 'OPTION') el.options.push(child);
      return child;
    };
    return el;
  };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  await commit(initialDb);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const flush = async () => {
    await new Promise((r) => setTimeout(r, 20));
  };
  await React.act(async () => root.render(renderElement(React)));
  await flush();
  return {
    React,
    host,
    async click(el) {
      await React.act(async () => {
        props(el).onClick();
      });
      await React.act(async () => flush());
    },
    flush: async () => {
      await React.act(async () => flush());
    },
    async done() {
      await React.act(async () => root.unmount());
      globalThis.localStorage = prevStorage;
    },
  };
}

function setupTwoCompanies() {
  let db = seed();
  const c2Res = createCompany(db, { name: 'Beta Co' });
  db = c2Res.db;
  return { db, c2Id: c2Res.id };
}

test('per-company account codes resolve per active company, fallback cleanly, and compute placeholder_code', () => {
  let { db, c2Id } = setupTwoCompanies();
  const created = create(db, 'account.account', {
    code: '651000',
    name: 'Shared Operations',
    account_type: 'expense',
    company_ids: [1, c2Id],
  });
  db = created.db;

  // Company 1 has explicit code '651000'; company 2 has no explicit code yet -> falls back on .code and shows placeholder_code.
  const inC1 = read(db, 'account.account', created.id);
  assert.equal(inC1.code, '651000');
  assert.equal(inC1.placeholder_code, '651000');

  const dbC2 = updateSettings(db, { current_company_id: c2Id });
  const c1Name = read(db, 'res.company', 1).name;
  const inC2Fallback = read(dbC2, 'account.account', created.id);
  assert.equal(inC2Fallback.code, '651000');
  assert.equal(inC2Fallback.placeholder_code, `651000 (${c1Name})`);

  // Setting an explicit code while company 2 is active preserves company 1's code.
  const dbWithC2Code = write(dbC2, 'account.account', created.id, { code: '751000' });
  assert.equal(read(dbWithC2Code, 'account.account', created.id).code, '751000');
  assert.equal(read(dbWithC2Code, 'account.account', created.id).placeholder_code, '751000');
  const dbBackC1 = updateSettings(dbWithC2Code, { current_company_id: 1 });
  assert.equal(read(dbBackC1, 'account.account', created.id).code, '651000');
  assert.equal(read(dbBackC1, 'account.account', created.id).placeholder_code, '651000');

  // Callers like accountId and trialBalance resolve company-specific codes accurately.
  assert.equal(accountId(dbWithC2Code, '651000', 1), created.id);
  assert.equal(accountId(dbWithC2Code, '751000', c2Id), created.id);
  const c2Cash = accountId(dbWithC2Code, '101401', c2Id);
  const posted = postEntry(dbWithC2Code, {
    journal: 'MISC',
    company: c2Id,
    date: '2026-06-15',
    lines: [
      { account_id: created.id, debit: 50, credit: 0 },
      { account_id: c2Cash, debit: 0, credit: 50 },
    ],
  }).db;
  const tb = trialBalance(posted, { company_id: c2Id });
  const sharedRow = tb.rows.find((r) => r.account.id === created.id);
  assert.equal(sharedRow?.account.code, '751000');

  // Consolidation report also resolves per-company codes.
  const cChart = create(posted, 'consolidation.chart', {
    name: 'Group',
    currency_id: read(posted, 'res.company', 1).currency_id,
    company_ids: [{ company_id: 1, ownership: 100, method: 'full' }, { company_id: c2Id, ownership: 100, method: 'full' }],
    account_ids: [
      { code: 'G751', name: 'Ops', account_type: 'expense', source_codes: '751000' },
      { code: 'G101', name: 'Cash', account_type: 'asset_cash', source_codes: '101401' },
    ],
  });
  const period = create(cChart.db, 'consolidation.period', {
    chart_id: cChart.id,
    name: '2026',
    date_from: '2026-01-01',
    date_to: '2026-12-31',
    rate_ids: [
      { company_id: 1, rate_closing: 1, rate_avg: 1 },
      { company_id: c2Id, rate_closing: 1, rate_avg: 1 },
    ],
  });
  const consRes = consolidate(period.db, period.id);
  assert.equal(consRes.lines.find((r) => r.group_code === 'G751')?.total, 50);
});

test('per-company account code uniqueness enforces same-company, per-company mapping, and applyDiff', () => {
  let { db, c2Id } = setupTwoCompanies();

  const accA = create(db, 'account.account', {
    code: '660000',
    name: 'Acc A',
    account_type: 'expense',
    company_ids: [1, c2Id],
    code_by_company: { [String(1)]: '660000', [String(c2Id)]: '660200' },
  });
  db = accA.db;

  // Same code '660200' IS allowed in company 1 (different company), but refused in company 2.
  const c1Allowed = create(db, 'account.account', {
    code: '660200',
    name: 'Acc C1 Allowed',
    account_type: 'expense',
    company_ids: [1],
  });
  db = c1Allowed.db;

  assert.throws(() => create(db, 'account.account', {
    code: '660200',
    name: 'Acc B',
    account_type: 'expense',
    company_ids: [c2Id],
  }), /Account codes must be unique\. You can't create accounts with these duplicate codes: 660200/);

  // Same code '660000' in company 1 is also refused.
  assert.throws(() => create(db, 'account.account', {
    code: '660000',
    name: 'Acc C1 Clash',
    account_type: 'expense',
    company_ids: [1],
  }), /Account codes must be unique\. You can't create accounts with these duplicate codes: 660000/);

  // applyDiff also rejects duplicate per-company codes via diff-verifiable guard.
  const otherC2 = create(db, 'account.account', {
    code: '669900',
    name: 'Editable C2',
    account_type: 'expense',
    company_ids: [c2Id],
  });
  const beforeSync = otherC2.db;
  const tampered = {
    ...beforeSync,
    records: {
      ...beforeSync.records,
      'account.account': beforeSync.records['account.account'].map((a) => (
        a.id === otherC2.id ? { ...a, code: '660200', code_by_company: { [String(c2Id)]: '660200' } } : a
      )),
    },
  };
  assert.throws(
    () => applyDiff(beforeSync, diffDb(beforeSync, tampered), { isAdmin: true }),
    /Account codes must be unique\. You can't create accounts with these duplicate codes: 660200/,
  );
});

test('Consolidation tab visibility, sorting by sequence/name, new defaults, and placeholder UI rendering', async () => {
  // Single company -> Consolidation tab hidden, display_mapping_tab = false.
  let dbSingle = seed();
  const cashId = accountId(dbSingle, '101401', 1);
  assert.equal(read(dbSingle, 'account.account', cashId).display_mapping_tab, false);

  const { FormView } = await import('./views/FormView.jsx');
  const { List } = await import('./views/List.jsx');
  const leaf = accountsLeaf();

  const ctxSingle = await mountView(
    (React) => React.createElement(FormView, { leaf, id: String(cashId), base: '#/accounting/accounts', params: new URLSearchParams() }),
    dbSingle,
  );
  try {
    const singleTabs = allFind(ctxSingle.host, (n) => n.tagName === 'BUTTON' && props(n)?.role === 'tab').map((b) => b.textContent.trim());
    assert.deepEqual(singleTabs, ['Accounting', 'Fiscal Rates', 'Budget Items']);
  } finally {
    await ctxSingle.done();
  }

  // Multiple companies -> Consolidation tab shown, sorted by (sequence, name).
  let { db, c2Id } = setupTwoCompanies();
  db = write(db, 'res.company', 1, { sequence: 20 });
  db = write(db, 'res.company', c2Id, { sequence: 5 });
  const shared = create(db, 'account.account', {
    code: '652000',
    name: 'Placeholder Account',
    account_type: 'expense',
    company_ids: [1, c2Id],
  });
  db = shared.db;

  const dbInC2 = updateSettings(db, { current_company_id: c2Id });
  const recInC2 = read(dbInC2, 'account.account', shared.id);
  assert.equal(recInC2.display_mapping_tab, true);
  assert.deepEqual(recInC2.code_mapping_ids, [
    { company_id: c2Id, code: '' },
    { company_id: 1, code: '652000' },
  ]);

  // FormView on existing account in Company 2 displays placeholder_code and Consolidation tab.
  const ctxForm = await mountView(
    (React) => React.createElement(FormView, { leaf, id: String(shared.id), base: '#/accounting/accounts', params: new URLSearchParams() }),
    dbInC2,
  );
  try {
    const tabs = allFind(ctxForm.host, (n) => n.tagName === 'BUTTON' && props(n)?.role === 'tab').map((b) => b.textContent.trim());
    assert.deepEqual(tabs, ['Accounting', 'Consolidation', 'Fiscal Rates', 'Budget Items']);
    const codeInput = find(ctxForm.host, (n) => props(n)?.id === 'f-code');
    assert.ok(codeInput);
    assert.equal(props(codeInput).value, '');
    assert.equal(props(codeInput).placeholder, `652000 (${read(db, 'res.company', 1).name})`);

    // Switching to Consolidation tab renders company mapping rows without Add a line / Delete buttons.
    const mappingBtn = allFind(ctxForm.host, (n) => n.tagName === 'BUTTON' && props(n)?.role === 'tab')
      .find((b) => b.textContent.trim() === 'Consolidation');
    await ctxForm.click(mappingBtn);
    const linesTable = find(ctxForm.host, (n) => hasClass(n, 'lines'));
    assert.ok(linesTable);
    const mappingInputs = allFind(linesTable, (n) => n.tagName === 'INPUT');
    assert.equal(mappingInputs.length, 2);
    assert.equal(allFind(ctxForm.host, (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'Add a line').length, 0);
  } finally {
    await ctxForm.done();
  }

  // New account form defaults one mapping row per company.
  const ctxNew = await mountView(
    (React) => React.createElement(FormView, { leaf, id: 'new', base: '#/accounting/accounts', params: new URLSearchParams() }),
    dbInC2,
  );
  try {
    const newTabs = allFind(ctxNew.host, (n) => n.tagName === 'BUTTON' && props(n)?.role === 'tab').map((b) => b.textContent.trim());
    assert.deepEqual(newTabs, ['Accounting', 'Consolidation', 'Fiscal Rates', 'Budget Items']);
    const mappingBtn = allFind(ctxNew.host, (n) => n.tagName === 'BUTTON' && props(n)?.role === 'tab')
      .find((b) => b.textContent.trim() === 'Consolidation');
    await ctxNew.click(mappingBtn);
    const linesTable = find(ctxNew.host, (n) => hasClass(n, 'lines'));
    assert.ok(linesTable);
    const rows = allFind(find(linesTable, (n) => n.tagName === 'TBODY'), (n) => n.tagName === 'TR');
    assert.equal(rows.length, 2);
  } finally {
    await ctxNew.done();
  }

  // Editing code_mapping_ids writes per-company codes accurately.
  const updated = write(db, 'account.account', shared.id, {
    code_mapping_ids: [{ company_id: 1, code: '652100' }, { company_id: c2Id, code: '752100' }],
  });
  assert.equal(read(updated, 'account.account', shared.id).code, '652100');
  assert.equal(read(updateSettings(updated, { current_company_id: c2Id }), 'account.account', shared.id).code, '752100');

  // List renders muted placeholder_code when active company has no explicit code.
  const ctxList = await mountView(
    (React) => React.createElement(List, {
      db: dbInC2,
      model: 'account.account',
      records: [read(dbInC2, 'account.account', shared.id)],
      open: () => {},
      selected: new Set(),
      setSelected: () => {},
      groupBy: [],
      selectable: false,
    }),
    dbInC2,
  );
  try {
    const muted = find(ctxList.host, (n) => hasClass(n, 'muted'));
    assert.ok(muted);
    assert.equal(muted.textContent.trim(), `652000 (${read(db, 'res.company', 1).name})`);
  } finally {
    await ctxList.done();
  }
});

test('duplicating an account across companies assigns fresh unused codes per company', () => {
  let { db, c2Id } = setupTwoCompanies();
  const src = create(db, 'account.account', {
    code: '655000',
    name: 'Multi Code Copy',
    account_type: 'expense',
    company_ids: [1, c2Id],
    code_by_company: { [String(1)]: '655000', [String(c2Id)]: '755000' },
  });
  db = src.db;
  // Occupy 755001 in company 2 so copy skips to 755002 for c2!
  db = create(db, 'account.account', {
    code: '755001',
    name: 'Blocker',
    account_type: 'expense',
    company_ids: [c2Id],
  }).db;

  const dupVals = duplicateValues('account.account', read(db, 'account.account', src.id), db);
  const copy = create(db, 'account.account', dupVals);
  db = copy.db;
  assert.equal(read(db, 'account.account', copy.id).code, '655001');
  assert.equal(read(updateSettings(db, { current_company_id: c2Id }), 'account.account', copy.id).code, '755002');
});

test('parent_id enforces company consistency, cycle prevention (including applyDiff), and delete restrict', () => {
  let { db, c2Id } = setupTwoCompanies();
  const rootC1 = create(db, 'account.account', { code: '689000', name: 'Root Expense', account_type: 'expense', company_ids: [1] });
  db = rootC1.db;
  const childC1 = create(db, 'account.account', { code: '689100', name: 'Child Expense', account_type: 'expense', company_ids: [1], parent_id: rootC1.id });
  db = childC1.db;
  const grandC1 = create(db, 'account.account', { code: '689110', name: 'Grandchild Expense', account_type: 'expense', company_ids: [1], parent_id: childC1.id });
  db = grandC1.db;
  const c2Only = create(db, 'account.account', { code: '689000', name: 'Other Co Root', account_type: 'expense', company_ids: [c2Id] });
  db = c2Only.db;

  // Self-parent refused.
  assert.throws(() => write(db, 'account.account', rootC1.id, { parent_id: rootC1.id }), /cannot be its own parent/i);

  // Cycle refused directly and via applyDiff.
  assert.throws(() => write(db, 'account.account', rootC1.id, { parent_id: grandC1.id }), /cannot contain a cycle/i);
  const cyclic = {
    ...db,
    records: {
      ...db.records,
      'account.account': db.records['account.account'].map((a) => (a.id === rootC1.id ? { ...a, parent_id: grandC1.id } : a)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, cyclic), { isAdmin: true }), /cannot contain a cycle/i);

  // Parent in another company refused directly and via applyDiff.
  assert.throws(
    () => create(db, 'account.account', { code: '680200', name: 'Wrong Co Child', account_type: 'expense', company_ids: [c2Id], parent_id: rootC1.id }),
    /must belong to the same company/i,
  );
  const crossCo = {
    ...db,
    records: {
      ...db.records,
      'account.account': db.records['account.account'].map((a) => (a.id === c2Only.id ? { ...a, parent_id: rootC1.id } : a)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, crossCo), { isAdmin: true }), /must belong to the same company/i);

  // Shared parent covering a child company is valid.
  const sharedParent = create(db, 'account.account', { code: '685000', name: 'Shared Parent', account_type: 'expense', company_ids: [1, c2Id] });
  db = sharedParent.db;
  db = write(db, 'account.account', c2Only.id, { parent_id: sharedParent.id });
  // Unlinking c2 from sharedParent while c2Only still points to it is refused.
  assert.throws(() => write(db, 'account.account', sharedParent.id, { company_ids: [1] }), /child account references it/i);

  // Deleting an account that has children is refused directly and via applyDiff.
  assert.throws(() => unlink(db, 'account.account', [rootC1.id]), /has child accounts and cannot be deleted/);
  const deletedParentOnly = {
    ...db,
    records: {
      ...db.records,
      'account.account': db.records['account.account'].filter((a) => a.id !== rootC1.id),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, deletedParentOnly), { isAdmin: true }), /has child accounts and cannot be deleted/);

  // Deleting all descendants and parent together succeeds.
  const afterBulkDelete = unlink(db, 'account.account', [grandC1.id, childC1.id, rootC1.id]);
  assert.equal(read(afterBulkDelete, 'account.account', rootC1.id), undefined);
});

test('hierarchy paths, ordering, indentation depth, and inactive parents with active children', async () => {
  let db = seed();
  const rootA = create(db, 'account.account', { code: '9000', name: 'Parent Nine', account_type: 'expense', company_ids: [1], active: false });
  db = rootA.db;
  // Child has code '9500' which is > '900000' lexicographically unless sorted segment-by-segment on code_path!
  const childA = create(db, 'account.account', { code: '9500', name: 'Child Nine', account_type: 'expense', company_ids: [1], parent_id: rootA.id, active: true });
  db = childA.db;
  const sibling = create(db, 'account.account', { code: '900000', name: 'Sibling Flat', account_type: 'expense', company_ids: [1], active: true });
  db = sibling.db;
  const deadArchived = create(db, 'account.account', { code: '9100', name: 'Dead Archived', account_type: 'expense', company_ids: [1], active: false });
  db = deadArchived.db;

  const rRoot = read(db, 'account.account', rootA.id);
  const rChild = read(db, 'account.account', childA.id);
  const rSibling = read(db, 'account.account', sibling.id);
  assert.equal(rRoot.code_path, '9000');
  assert.equal(rRoot.name_path, 'Parent Nine');
  assert.equal(rRoot.parent_path, `${rootA.id}/`);
  assert.equal(rChild.code_path, '9000 / 9500');
  assert.equal(rChild.name_path, 'Parent Nine / Child Nine');
  assert.equal(rChild.parent_path, `${rootA.id}/${childA.id}/`);

  // Search by code_path and sort using account.account.sort.
  const matched = search(db, 'account.account', { includeInactiveParents: true }).filter((a) => String(a.code_path).startsWith('9000'));
  const sortedIds = [...matched].sort(models['account.account'].sort).map((a) => a.id);
  assert.deepEqual(sortedIds, [rootA.id, childA.id, sibling.id]);

  // Inactive parent with active child stays visible when using Chart of Accounts menu leaf, while inactive root without active children stays hidden.
  const leaf = accountsLeaf();
  const visible = actionRecords(db, leaf, { archived: false });
  assert.ok(visible.some((a) => a.id === rootA.id), 'inactive parent with active child stays visible');
  assert.ok(!visible.some((a) => a.id === deadArchived.id), 'inactive account with no active children stays hidden');

  // List UI sets data-depth=1 and inline indent padding on child row.
  const { List } = await import('./views/List.jsx');
  const ctx = await mountView(
    (React) => React.createElement(List, {
      db,
      model: 'account.account',
      records: [rRoot, rChild, rSibling],
      open: () => {},
      selected: new Set(),
      setSelected: () => {},
      groupBy: [],
      selectable: false,
    }),
    db,
  );
  try {
    const trs = allFind(ctx.host, (n) => n.tagName === 'TR' && props(n)?.['data-depth'] !== undefined);
    assert.deepEqual(trs.map((tr) => props(tr)['data-depth']), [0, 1, 0]);
    const childFirstCell = allFind(trs[1], (n) => n.tagName === 'TD')[0];
    assert.ok(props(childFirstCell).style?.paddingInlineStart);
  } finally {
    await ctx.done();
  }
});

test('Arabic translations cover new labels and error patterns', () => {
  assert.notEqual(translate('Consolidation', 'ar'), 'Consolidation');
  assert.notEqual(translate('Display code', 'ar'), 'Display code');
  assert.notEqual(translate('Parent Account', 'ar'), 'Parent Account');
  assert.notEqual(translate('Root account', 'ar'), 'Root account');
  assert.notEqual(translate('Parent account hierarchy cannot contain a cycle', 'ar'), 'Parent account hierarchy cannot contain a cycle');
  assert.notEqual(translate('Parent account must belong to the same company', 'ar'), 'Parent account must belong to the same company');
  assert.ok(translate("Account codes must be unique. You can't create accounts with these duplicate codes: 101000", 'ar').includes('101000'));
  assert.notEqual(translate("Account codes must be unique. You can't create accounts with these duplicate codes: 101000", 'ar'), "Account codes must be unique. You can't create accounts with these duplicate codes: 101000");
  assert.ok(translate('680000 Root has child accounts and cannot be deleted', 'ar').includes('680000 Root'));
  assert.notEqual(translate('680000 Root has child accounts and cannot be deleted', 'ar'), '680000 Root has child accounts and cannot be deleted');
});

test('limited-company user sync can edit own company code on shared account but cannot change foreign company code', () => {
  let { db, c2Id } = setupTwoCompanies();
  const shared = create(db, 'account.account', {
    code: '661000',
    name: 'Shared Security Account',
    account_type: 'expense',
    company_ids: [1, c2Id],
    code_by_company: { '1': '661000', [String(c2Id)]: '761000' },
  });
  db = shared.db;
  const onlyC1 = { companies: new Set([1]), isAdmin: false };

  // Editing company 1's own code on the shared account succeeds via sync.
  const clientDb = { ...db, records: restrictRecords(db, new Set([1])).records };
  const clientEdited = write(clientDb, 'account.account', shared.id, { code: '661100' });
  const synced = applyDiff(db, diffDb(clientDb, clientEdited), onlyC1);
  assert.equal(read(synced, 'account.account', shared.id).code, '661100');
  assert.equal(read(updateSettings(synced, { current_company_id: c2Id }), 'account.account', shared.id).code, '761000');

  // Tampering company 2's code via code_by_company is rejected.
  const tamperMap = {
    ...synced,
    records: {
      ...synced.records,
      'account.account': synced.records['account.account'].map((a) => (
        a.id === shared.id ? { ...a, code_by_company: { '1': '661100', [String(c2Id)]: '999999' } } : a
      )),
    },
  };
  assert.throws(() => applyDiff(synced, diffDb(synced, tamperMap), onlyC1), /No access to this company/);

  // Deleting company 2's key from code_by_company is rejected.
  const dropKey = {
    ...synced,
    records: {
      ...synced.records,
      'account.account': synced.records['account.account'].map((a) => (
        a.id === shared.id ? { ...a, code_by_company: { '1': '661100' } } : a
      )),
    },
  };
  assert.throws(() => applyDiff(synced, diffDb(synced, dropKey), onlyC1), /No access to this company/);

  // Raw invalid map touching company 2 is rejected as a company access error.
  const rawInvalid = {
    upserts: {
      'account.account': [{ ...read(synced, 'account.account', shared.id), code_by_company: { '1': '661100', [String(c2Id)]: '' } }],
    },
    deletes: {},
  };
  assert.throws(() => applyDiff(synced, rawInvalid, onlyC1), /No access to this company/);

  // Mapping-row submission targeting company 2 is rejected via client-sync and direct write, and raw computed code_mapping_ids in sync cannot alter stored codes.
  const clientMappingEdit = write(synced, 'account.account', shared.id, {
    code_mapping_ids: [{ company_id: 1, code: '661100' }, { company_id: c2Id, code: '999999' }],
  });
  assert.throws(() => applyDiff(synced, diffDb(synced, clientMappingEdit), onlyC1), /No access to this company/);
  const rawMappingDiff = {
    upserts: {
      'account.account': [{
        ...read(synced, 'account.account', shared.id),
        code_mapping_ids: [{ company_id: 1, code: '661100' }, { company_id: c2Id, code: '999999' }],
      }],
    },
    deletes: {},
  };
  const afterRawMapping = applyDiff(synced, rawMappingDiff, onlyC1);
  assert.equal(read(updateSettings(afterRawMapping, { current_company_id: c2Id }), 'account.account', shared.id).code, '761000');
  assert.throws(
    () => write(synced, 'account.account', shared.id, {
      code_mapping_ids: [{ company_id: 1, code: '661100' }, { company_id: c2Id, code: '999999' }],
    }, onlyC1),
    /No access to this company/,
  );

  // Creating a legacy-shared account with a mapping for company 2 is rejected for company-1-only user.
  assert.throws(
    () => create(synced, 'account.account', {
      code: '662000',
      name: 'Foreign Map Create',
      account_type: 'expense',
      company_ids: [],
      code_by_company: { [String(c2Id)]: '762000' },
    }, onlyC1),
    /No access to this company/,
  );
});

test('stored reports and journal audit export use each company account code when another company is active', () => {
  let { db, c2Id } = setupTwoCompanies();
  db = updateSettings(db, { current_company_id: 1, allowed_company_ids: [1, c2Id] });
  const shared = create(db, 'account.account', {
    code: '671000',
    name: 'Cross-Company Expense',
    account_type: 'expense',
    company_ids: [1, c2Id],
    code_by_company: { '1': '671000', [String(c2Id)]: '771000' },
  });
  db = shared.db;

  const c1Cash = accountId(db, '101401', 1);
  const c2Cash = accountId(db, '101401', c2Id);
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: '2026-06-10',
    lines: [
      { account_id: shared.id, debit: 45, credit: 0 },
      { account_id: c1Cash, debit: 0, credit: 45 },
    ],
  }).db;
  db = postEntry(db, {
    journal: 'MISC',
    company: c2Id,
    date: '2026-06-15',
    lines: [
      { account_id: shared.id, debit: 120, credit: 0 },
      { account_id: c2Cash, debit: 0, credit: 120 },
    ],
  }).db;

  // Stored report evaluated for non-active company c2Id while company 1 is active.
  const rep = create(db, 'account.report', { name: 'Scoped Code Test', company_id: c2Id });
  db = rep.db;
  const lCodeC2 = create(db, 'account.report.line', { report_id: rep.id, company_id: c2Id, name: 'Code 771', code: 'C771', sequence: 1, foldable: true });
  db = lCodeC2.db;
  const lDomC2 = create(db, 'account.report.line', { report_id: rep.id, company_id: c2Id, name: 'Dom 771', code: 'D771', sequence: 2, foldable: true });
  db = lDomC2.db;
  const lCodeC1 = create(db, 'account.report.line', { report_id: rep.id, company_id: c2Id, name: 'Code 671', code: 'C671', sequence: 3 });
  db = lCodeC1.db;
  const lDomC1 = create(db, 'account.report.line', { report_id: rep.id, company_id: c2Id, name: 'Dom 671', code: 'D671', sequence: 4 });
  db = lDomC1.db;
  db = create(db, 'account.report.expression', { report_line_id: lCodeC2.id, company_id: c2Id, label: 'balance', engine: 'account_codes', formula: '771', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.expression', { report_line_id: lDomC2.id, company_id: c2Id, label: 'balance', engine: 'domain', formula: '[["account_selector","=","771"]]', subformula: 'sum', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.expression', { report_line_id: lCodeC1.id, company_id: c2Id, label: 'balance', engine: 'account_codes', formula: '671', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.expression', { report_line_id: lDomC1.id, company_id: c2Id, label: 'balance', engine: 'domain', formula: '[["account_selector","=","671"]]', subformula: 'sum', date_scope: 'strict_range' }).db;

  const report = read(db, 'account.report', rep.id);
  const period = { from: '2026-06-01', to: '2026-06-30' };
  const evaluated = evaluateStoredReport(db, report, period, { companyIds: [c2Id] });
  const byCode = new Map(evaluated.map((r) => [r.code, r.expressions.balance]));
  assert.equal(byCode.get('C771'), 120);
  assert.equal(byCode.get('D771'), 120);
  assert.equal(byCode.get('C671'), 0);
  assert.equal(byCode.get('D671'), 0);

  const conf = configurableReport(db, report, period, null, { companyIds: [c2Id] });
  const c771Row = conf.rows.find((r) => r.code === 'C771');
  assert.equal(c771Row?.accountRows?.[0]?.account.code, '771000');

  // Journal audit export resolves the Account column code per move.company_id.
  const { rows: exportRows } = journalAuditExportRows(db, { period, companyId: 'all' });
  const accountCols = exportRows.map((r) => r[6]).filter((v) => typeof v === 'string' && v.includes('Cross-Company Expense'));
  assert.ok(accountCols.includes('671000 Cross-Company Expense'), `expected company 1 code in export, got ${JSON.stringify(accountCols)}`);
  assert.ok(accountCols.includes('771000 Cross-Company Expense'), `expected company 2 code in export, got ${JSON.stringify(accountCols)}`);
});

test('writing code on a company-2 account while company 1 is active checks company-2 uniqueness without stray map', () => {
  let { db, c2Id } = setupTwoCompanies();
  db = updateSettings(db, { current_company_id: 1, allowed_company_ids: [1, c2Id] });

  const takenC2 = create(db, 'account.account', {
    code: '681000',
    name: 'Taken In C2',
    account_type: 'expense',
    company_ids: [c2Id],
  });
  db = takenC2.db;

  const targetC2 = create(db, 'account.account', {
    code: '682000',
    name: 'Target In C2',
    account_type: 'expense',
    company_ids: [c2Id],
  });
  db = targetC2.db;

  // Writing a duplicate company-2 code while company 1 is active must be rejected.
  assert.throws(
    () => write(db, 'account.account', targetC2.id, { code: '681000' }),
    /Account codes must be unique\. You can't create accounts with these duplicate codes: 681000/,
  );

  // Writing a valid new code while company 1 is active does not create a stray company-1 map entry.
  const updated = write(db, 'account.account', targetC2.id, { code: '683000' });
  const rawAfter = updated.records['account.account'].find((a) => a.id === targetC2.id);
  assert.equal(rawAfter.code, '683000');
  assert.equal(rawAfter.code_by_company, undefined);

  // If the company-2 account already has a code_by_company map, writing { code } while company 1 is active still keys to company 2.
  const mappedC2 = create(updated, 'account.account', {
    code: '684000',
    name: 'Mapped In C2',
    account_type: 'expense',
    company_ids: [c2Id],
    code_by_company: { [String(c2Id)]: '684000' },
  });
  assert.throws(
    () => write(mappedC2.db, 'account.account', mappedC2.id, { code: '681000' }),
    /Account codes must be unique\. You can't create accounts with these duplicate codes: 681000/,
  );
});

test('uniqueness guard rejects two legacy-shared accounts with different fallback codes and the same mapped code', () => {
  let { db, c2Id } = setupTwoCompanies();
  const sharedA = create(db, 'account.account', {
    code: '691000',
    name: 'Legacy Shared A',
    account_type: 'expense',
    company_ids: [],
    code_by_company: { [String(c2Id)]: '791000' },
  });
  db = sharedA.db;

  assert.throws(
    () => create(db, 'account.account', {
      code: '692000',
      name: 'Legacy Shared B',
      account_type: 'expense',
      company_ids: [],
      code_by_company: { [String(c2Id)]: '791000' },
    }),
    /Account codes must be unique\. You can't create accounts with these duplicate codes: 791000/,
  );

  const sharedC = create(db, 'account.account', {
    code: '693000',
    name: 'Legacy Shared C',
    account_type: 'expense',
    company_ids: [],
    code_by_company: { [String(c2Id)]: '792000' },
  });
  assert.equal(read(updateSettings(sharedC.db, { current_company_id: c2Id }), 'account.account', sharedC.id).code, '792000');
});

test('duplicating an account across parent and child companies keeps distinct unused codes per company', () => {
  let db = seed();
  const childCo = createCompany(db, { name: 'Subsidiary Co', parent_id: 1 });
  db = childCo.db;
  const c2Id = childCo.id;

  const src = create(db, 'account.account', {
    code: '655000',
    name: 'Parent-Child Mapped',
    account_type: 'expense',
    company_ids: [1, c2Id],
    code_by_company: { '1': '655000', [String(c2Id)]: '755000' },
  });
  db = src.db;
  db = create(db, 'account.account', {
    code: '755001',
    name: 'Occupied In Child Co',
    account_type: 'expense',
    company_ids: [c2Id],
  }).db;

  const dupVals = duplicateValues('account.account', read(db, 'account.account', src.id), db);
  const copy = create(db, 'account.account', dupVals);
  db = copy.db;

  assert.equal(read(db, 'account.account', copy.id).code, '655001');
  assert.equal(read(updateSettings(db, { current_company_id: c2Id }), 'account.account', copy.id).code, '755002');
});

test('parent account requires coverage of every child company and blocks unlinking one company from parent', () => {
  let { db, c2Id } = setupTwoCompanies();
  const branchCo = createCompany(db, { name: 'Branch Of Main', parent_id: 1 });
  db = branchCo.db;
  const c3Id = branchCo.id;

  const parentBoth = create(db, 'account.account', {
    code: '685000',
    name: 'Parent Both',
    account_type: 'expense',
    company_ids: [1, c2Id],
  });
  db = parentBoth.db;

  const parentOnlyMain = create(db, 'account.account', {
    code: '686000',
    name: 'Parent Main Only',
    account_type: 'expense',
    company_ids: [1],
  });
  db = parentOnlyMain.db;

  // Assigning a single-company parent to a multi-company child spanning an uncovered company is refused.
  assert.throws(
    () => create(db, 'account.account', {
      code: '685100',
      name: 'Multi Child',
      account_type: 'expense',
      company_ids: [1, c2Id],
      parent_id: parentOnlyMain.id,
    }),
    /Parent account must belong to the same company/i,
  );

  // Assigning a parent covering every child company succeeds, and unlinking one company from the parent is refused.
  const multiChild = create(db, 'account.account', {
    code: '685100',
    name: 'Multi Child',
    account_type: 'expense',
    company_ids: [1, c2Id],
    parent_id: parentBoth.id,
  });
  db = multiChild.db;
  assert.throws(
    () => write(db, 'account.account', parentBoth.id, { company_ids: [1] }),
    /child account references it/i,
  );

  // Ancestor company coverage: parent in [1] covers child in [1, branch-of-1], but not [c2Id, branch-of-1].
  const branchChild = create(db, 'account.account', {
    code: '686100',
    name: 'Branch Hierarchy Child',
    account_type: 'expense',
    company_ids: [1, c3Id],
    parent_id: parentOnlyMain.id,
  });
  assert.equal(read(branchChild.db, 'account.account', branchChild.id).parent_id, parentOnlyMain.id);
  assert.throws(
    () => create(branchChild.db, 'account.account', {
      code: '686200',
      name: 'Partial Uncovered Child',
      account_type: 'expense',
      company_ids: [c2Id, c3Id],
      parent_id: parentOnlyMain.id,
    }),
    /Parent account must belong to the same company/i,
  );
});

test('journal audit export resolves move company from journal when move.company_id is omitted', () => {
  let db = seed();
  if (!search(db, 'res.currency').some((c) => c.name === 'EUR')) {
    db = create(db, 'res.currency', { name: 'EUR', symbol: '€', rate: 0.9 }).db;
  }
  const eurId = search(db, 'res.currency').find((c) => c.name === 'EUR').id;
  const c1CurrId = read(db, 'res.company', 1).currency_id;
  const c2Res = createCompany(db, { name: 'Euro Branch', currency_id: eurId });
  db = c2Res.db;
  const c2Id = c2Res.id;
  const c2Journal = search(db, 'account.journal').find((j) => j.company_id === c2Id && j.type === 'general');
  const shared = create(db, 'account.account', {
    code: '672000',
    name: 'Mapped Export Expense',
    account_type: 'expense',
    company_ids: [1, c2Id],
    code_by_company: { '1': '672000', [String(c2Id)]: '772000' },
  });
  db = shared.db;
  const c2Cash = accountId(db, '101401', c2Id);

  const nextMoveId = (db.seq['account.move'] ?? 0) + 1;
  const moveWithoutCompany = {
    id: nextMoveId,
    name: 'MISC/C2/NOCID',
    move_type: 'entry',
    state: 'posted',
    journal_id: c2Journal.id,
    date: '2026-07-10',
    line_ids: [
      { account_id: shared.id, name: 'Eur Line', debit: 85, credit: 0, currency_id: eurId, amount_currency: 85 },
      { account_id: c2Cash, name: 'Usd Line', debit: 0, credit: 85, currency_id: c1CurrId, amount_currency: -95 },
    ],
  };
  db = {
    ...db,
    seq: { ...db.seq, 'account.move': nextMoveId },
    records: { ...db.records, 'account.move': [...db.records['account.move'], moveWithoutCompany] },
  };

  const { rows } = journalAuditExportRows(db, { period: { from: '2026-07-01', to: '2026-07-31' }, companyId: 'all' });
  const eurRow = rows.find((r) => r[4] === 'MISC/C2/NOCID' && r[7] === 'Eur Line');
  const usdRow = rows.find((r) => r[4] === 'MISC/C2/NOCID' && r[7] === 'Usd Line');
  assert.equal(eurRow?.[6], '772000 Mapped Export Expense');
  assert.equal(eurRow?.[8], '');
  assert.equal(usdRow?.[8], '-$95.00');
});

test('non-code edits on older multi-company accounts without code map succeed for limited-company users', () => {
  let { db, c2Id } = setupTwoCompanies();
  const nextAccId = Math.max(0, ...(db.records['account.account'] ?? []).map((a) => a.id)) + 1;
  const olderMulti = {
    id: nextAccId,
    code: '663000',
    name: 'Legacy Multi Account',
    account_type: 'asset_current',
    company_ids: [c2Id, 1],
    company_id: c2Id,
    reconcile: false,
    active: true,
    tax_ids: [],
  };
  db = {
    ...db,
    seq: { ...db.seq, 'account.account': nextAccId },
    records: { ...db.records, 'account.account': [...db.records['account.account'], olderMulti] },
  };

  const onlyC1 = { companies: new Set([1]), isAdmin: false };
  const directEdited = write(db, 'account.account', nextAccId, { reconcile: true }, onlyC1);
  assert.equal(read(directEdited, 'account.account', nextAccId).reconcile, true);
  assert.equal(directEdited.records['account.account'].find((a) => a.id === nextAccId).code_by_company, undefined);

  const clientDb = { ...db, records: restrictRecords(db, new Set([1])).records };
  const clientEdited = write(clientDb, 'account.account', nextAccId, { reconcile: true });
  const synced = applyDiff(db, diffDb(clientDb, clientEdited), onlyC1);
  assert.equal(read(synced, 'account.account', nextAccId).reconcile, true);
  assert.equal(synced.records['account.account'].find((a) => a.id === nextAccId).code_by_company, undefined);
});

test('duplicating with subsidiary listed before root keeps inherited code unless subsidiary collides and preserves explicit mappings', () => {
  let db = seed();
  const childCo = createCompany(db, { name: 'Sub First', parent_id: 1 });
  db = childCo.db;
  const subId = childCo.id;

  const inheritedSrc = create(db, 'account.account', {
    code: '656000',
    name: 'Sub First Inherited',
    account_type: 'expense',
    company_ids: [subId, 1],
    code_by_company: { '1': '656000' },
  });
  db = inheritedSrc.db;

  const inheritedDup = duplicateValues('account.account', read(db, 'account.account', inheritedSrc.id), db);
  assert.deepEqual(inheritedDup.code_by_company, { '1': '656001' });
  const inheritedCopy = create(db, 'account.account', inheritedDup);
  assert.equal(read(updateSettings(inheritedCopy.db, { current_company_id: subId }), 'account.account', inheritedCopy.id).code, '656001');

  // When the inherited root code collides in the subsidiary, generate a direct subsidiary code only on collision.
  const dbWithCollision = create(db, 'account.account', {
    code: '656001',
    name: 'Sub Collision',
    account_type: 'expense',
    company_ids: [subId],
  }).db;
  const collisionDup = duplicateValues('account.account', read(dbWithCollision, 'account.account', inheritedSrc.id), dbWithCollision);
  assert.deepEqual(collisionDup.code_by_company, { '1': '656001', [String(subId)]: '656002' });

  // Explicit subsidiary mapping is preserved even when the subsidiary is listed first.
  const explicitSrc = create(db, 'account.account', {
    code: '657000',
    name: 'Sub First Explicit',
    account_type: 'expense',
    company_ids: [subId, 1],
    code_by_company: { '1': '657000', [String(subId)]: '757000' },
  });
  const explicitDup = duplicateValues('account.account', read(explicitSrc.db, 'account.account', explicitSrc.id), explicitSrc.db);
  assert.deepEqual(explicitDup.code_by_company, { '1': '657001', [String(subId)]: '757001' });
});

test('legacy-shared child cannot take a restricted parent and blocks restricting a legacy-shared parent', () => {
  let { db } = setupTwoCompanies();
  const restrictedParent = create(db, 'account.account', {
    code: '687000',
    name: 'Restricted Parent',
    account_type: 'expense',
    company_ids: [1],
  });
  db = restrictedParent.db;
  const sharedParent = create(db, 'account.account', {
    code: '688000',
    name: 'Legacy Shared Parent',
    account_type: 'expense',
    company_ids: [],
  });
  db = sharedParent.db;
  const sharedChild = create(db, 'account.account', {
    code: '688100',
    name: 'Legacy Shared Child',
    account_type: 'expense',
    company_ids: [],
    parent_id: sharedParent.id,
  });
  db = sharedChild.db;

  const rRestricted = read(db, 'account.account', restrictedParent.id);
  const rSharedParent = read(db, 'account.account', sharedParent.id);
  const rSharedChild = read(db, 'account.account', sharedChild.id);
  assert.equal(accountsShareCompanyWithHierarchy(db, rSharedParent, rSharedChild), true);
  assert.equal(accountsShareCompanyWithHierarchy(db, rRestricted, rSharedChild), false);

  const parentDomain = models['account.account'].fields.parent_id.domain;
  assert.equal(parentDomain(rSharedParent, rSharedChild, db), true);
  assert.equal(parentDomain(rRestricted, rSharedChild, db), false);

  // Parent guard rejects restricted parent for legacy-shared child via create, write, and applyDiff.
  assert.throws(
    () => create(db, 'account.account', {
      code: '687100',
      name: 'Invalid Shared Child',
      account_type: 'expense',
      company_ids: [],
      parent_id: restrictedParent.id,
    }),
    /Parent account must belong to the same company/i,
  );
  assert.throws(
    () => write(db, 'account.account', sharedChild.id, { parent_id: restrictedParent.id }),
    /Parent account must belong to the same company/i,
  );
  const crossParentDiff = {
    upserts: {
      'account.account': [{ ...rSharedChild, parent_id: restrictedParent.id }],
    },
  };
  assert.throws(() => applyDiff(db, crossParentDiff, { isAdmin: true }), /Parent account must belong to the same company/i);

  // Parent company-reduction guard rejects narrowing a legacy-shared parent when a legacy-shared child points to it.
  assert.throws(
    () => write(db, 'account.account', sharedParent.id, { company_ids: [1] }),
    /child account references it/i,
  );
  const reduceParentDiff = {
    upserts: {
      'account.account': [{ ...rSharedParent, company_ids: [1], company_id: 1 }],
    },
  };
  assert.throws(() => applyDiff(db, reduceParentDiff, { isAdmin: true }), /child account references it/i);
});
