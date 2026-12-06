import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { setupDom, find } from './test-support/dom.js';
import { create, read, search, unlink, updateSettings, write } from './orm.js';
import { seed } from './seed.js';
import { menusFor, models } from './models/index.js';
import { createCompany } from './models/company.js';
import { accountId, postEntry } from './models/ledger.js';
import { trialBalance } from './models/reports.js';
import { consolidate } from './models/consolidation.js';
import { actionRecords } from './companyView.js';
import { duplicateValues } from './duplicate.js';
import { applyDiff, diffDb } from './sync.js';
import { translate } from './i18n.js';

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
    assert.deepEqual(singleTabs, ['Accounting']);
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
    assert.deepEqual(tabs, ['Accounting', 'Consolidation']);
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
    assert.deepEqual(newTabs, ['Accounting', 'Consolidation']);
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
