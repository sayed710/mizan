import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import { find, setupDom } from './test-support/dom.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { purchaseAccrualAccount } from './models/purchase-accrual.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const collect = (node, predicate, out = []) => {
  if (!node) return out;
  if (predicate(node)) out.push(node);
  for (const child of node.childNodes ?? []) collect(child, predicate, out);
  return out;
};

test('Accounting settings set the company Bills to Receive and Billed Not Received accounts used when the category has none', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { Settings, validateCompanySettingWrite } = await import('./views/Settings.jsx');
  await initStore();
  let db = seed();
  const mk = (vals) => { const r = create(db, 'account.account', vals); db = r.db; return r.id; };
  const btr = mk({ code: '211500', name: 'Bills to Receive', account_type: 'liability_current' });
  const bnr = mk({ code: '131500', name: 'Billed Not Received', account_type: 'asset_current' });
  const expense = search(db, 'account.account').find((a) => a.account_type === 'expense' && a.active !== false);
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => {
    await commit(db);
    root.render(React.createElement(Settings));
  });
  try {
    const block = find(host, (n) => props(n)?.['data-block'] === 'default_accounts');
    assert.ok(block, 'Default Accounts block renders');
    for (const [id, account] of [['account_bills_to_receive_id', btr], ['account_billed_not_received_id', bnr]]) {
      const control = find(block, (n) => props(n)?.id === id);
      assert.ok(control, `#${id} is in Default Accounts`);
      const options = collect(control, (n) => n.tagName === 'OPTION').map((o) => String(props(o)?.value));
      assert.ok(options.includes(String(account)), `${id} offers balance sheet accounts`);
      assert.ok(!options.includes(String(expense.id)), `${id} does not offer expense accounts`);
      await React.act(async () => props(control).onChange({ target: { value: String(account) } }));
    }
    const company = read(getDb(), 'res.company', 1);
    assert.deepEqual([company.account_bills_to_receive_id, company.account_billed_not_received_id], [btr, bnr]);
    assert.equal(validateCompanySettingWrite(getDb(), company, { account_bills_to_receive_id: expense.id }), 'Select an active balance sheet Bills to Receive Account belonging to this company');
    assert.equal(validateCompanySettingWrite(getDb(), company, { account_billed_not_received_id: bnr }), null);
    // A product whose category sets no accrual account uses the company's.
    const product = create(getDb(), 'product', { name: 'Toner', type: 'service' });
    const saved = read(product.db, 'product', product.id);
    assert.equal(purchaseAccrualAccount(product.db, saved, 'bills_to_receive', 1), btr);
    assert.equal(purchaseAccrualAccount(product.db, saved, 'billed_not_received', 1), bnr);
    assert.equal(write(product.db, 'res.company', 1, { account_billed_not_received_id: null }).records['res.company'].find((c) => c.id === 1).account_billed_not_received_id, null);
  } finally {
    await React.act(async () => root.unmount());
  }
});
