import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { setupDom, find } from './test-support/dom.js';
import { seed } from './seed.js';
import { accountId } from './models/ledger.js';
import { startSession } from './models/pos.js';
import { read } from './orm.js';
register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

test('POS payment blocks repeated clicks and renders the authoritative server receipt total', async () => {
  const saved = { fetch: globalThis.fetch, setInterval: globalThis.setInterval };
  const { makeEl } = setupDom();
  globalThis.location = { hash: '' };
  globalThis.setInterval = (...args) => { const timer = saved.setInterval(...args); timer.unref(); return timer; };
  const db = startSession(seed(), 0).db;
  let calls = 0, finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  const response = (data) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (url, opts) => {
    if (url === '/api/session') return response({ name: 'Admin', isAdmin: true });
    if (url === '/api/db') return response(db);
    if (url === '/api/pos/pay') {
      calls++;
      assert.ok(JSON.parse(opts.body).request_key);
      await waiting;
      return response({ id: 999, name: 'POS/server', total: 123.45, receipt_lines: [{ product_name: 'Test Product', qty: 2, tax_receipt_label: 'VAT-A' }] });
    }
    throw new Error(`Unexpected request ${url}`);
  };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore } = await import('./store.js');
  await initStore();
  const { Pos } = await import('./views/Pos.jsx');
  const host = makeEl('div'); host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(Pos)));
    const tile = find(host, (n) => Object.keys(n).some((k) => k.startsWith('__reactProps$')) && props(n).className === 'pos-tile');
    await React.act(async () => props(tile).onClick());
    const cash = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Cash');
    await React.act(async () => props(cash).onClick());
    const validate = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Validate');
    let first, second;
    await React.act(async () => { first = props(validate).onClick(); second = props(validate).onClick(); });
    assert.equal(props(validate).disabled, true);
    finish();
    await React.act(async () => { await Promise.all([first, second]); });
    assert.equal(calls, 1);
    assert.ok(find(host, (n) => n.textContent?.includes('123.45')), 'receipt shows the server total rather than the pre-request cart calculation');
    assert.ok(find(host, (n) => n.textContent?.includes('Test Product')), 'receipt shows the synthetic receipt line product name');
    assert.ok(find(host, (n) => n.textContent?.includes('VAT-A')), 'receipt shows the synthetic receipt line tax receipt label');
  } finally {
    finish();
    await React.act(async () => root.unmount());
    Object.assign(globalThis, saved);
  }
});

test('server-backed receipt for a rounded checkout displays the authoritative rounded total', async () => {
  const saved = { fetch: globalThis.fetch, setInterval: globalThis.setInterval };
  const { makeEl } = setupDom();
  globalThis.location = { hash: '' };
  globalThis.setInterval = (...args) => { const timer = saved.setInterval(...args); timer.unref(); return timer; };

  let db = seed();
  const cfg1 = (db.records['pos.config'] ?? [])[0];
  const rounding = { id: 99, profit_account_id: accountId(db, '450000'), loss_account_id: accountId(db, '690000'), name: 'Half Up 0.05', rounding: 0.05, rounding_method: 'HALF-UP', strategy: 'add_invoice_line' };
  db = {
    ...db,
    records: {
      ...db.records,
      'account.cash.rounding': [...(db.records['account.cash.rounding'] ?? []), rounding],
      'pos.config': db.records['pos.config'].map((c) => c.id === cfg1.id ? { ...c, cash_rounding: true, rounding_method_id: rounding.id, only_round_cash_method: false } : c),
      product: db.records.product.map((p) => p.id === 1 ? { ...p, list_price: 10.02, sale_tax: 0, tax_id: null } : p),
    },
  };
  db = startSession(db, 0, cfg1.id).db;
  let checkout;

  const response = (data) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (url, opts) => {
    if (url === '/api/session') return response({ name: 'Admin', isAdmin: true });
    if (url === '/api/db') return response(db);
    if (url === '/api/pos/pay') {
      const body = JSON.parse(opts.body);
      const { runPosting } = await import('../server/posting.js');
      const out = runPosting(db, null, '/api/pos/pay', body);
      checkout = { ...out, request: body };
      return response(out.body);
    }
    throw new Error(`Unexpected request ${url}`);
  };

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore } = await import('./store.js');
  await initStore();
  const { Pos } = await import('./views/Pos.jsx');
  const host = makeEl('div'); host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(Pos)));
    const tile = find(host, (n) => Object.keys(n).some((k) => k.startsWith('__reactProps$')) && props(n).className === 'pos-tile');
    await React.act(async () => props(tile).onClick());
    const cash = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Cash');
    await React.act(async () => props(cash).onClick());
    const validate = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Validate');
    await React.act(async () => { await props(validate).onClick(); });

    const order = read(checkout.db, 'pos.order', checkout.body.id);
    assert.equal(order.amount_total, 10.02);
    assert.equal(order.rounding_difference, -0.02);
    assert.equal(order.payment_ids[0].amount, 10);
    assert.equal(checkout.body.total, 10, 'response matches the amount collected');
    const { runPosting } = await import('../server/posting.js');
    const retry = runPosting(checkout.db, null, '/api/pos/pay', checkout.request);
    assert.equal(retry.body.total, 10, 'idempotent retry returns the same payable total');
    assert.equal(retry.body.id, checkout.body.id);
    assert.ok(find(host, (n) => n.textContent?.includes('10.00')), 'receipt displays the authoritative rounded payable total');
    assert.ok(!find(host, (n) => n.textContent?.includes('10.02')), 'receipt does not display the unrounded line total');
  } finally {
    await React.act(async () => root.unmount());
    Object.assign(globalThis, saved);
  }
});
const props = (node) => node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

test('barcode count is single-flight, freezes scans and distinguishes saved counts from refresh failure', async () => {
  const saved = { fetch: globalThis.fetch, setInterval: globalThis.setInterval };
  const { makeEl } = setupDom();
  globalThis.location = { hash: '', reload() {} };
  globalThis.setInterval = (...args) => { const timer = saved.setInterval(...args); timer.unref(); return timer; };
  const db = seed();
  const products = db.records.product.filter((p) => p.type === 'goods').slice(0, 2);
  let calls = 0, failRefresh = false, finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (url) => {
    if (url === '/api/session') return response({ name: 'Admin', isAdmin: true });
    if (url === '/api/db') return response(failRefresh ? { error: 'Refresh unavailable' } : db, failRefresh ? 503 : 200);
    if (url === '/api/barcode/count') { calls++; await waiting; return response({ message: 'Count applied' }); }
    throw new Error(`Unexpected request ${url}`);
  };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore } = await import('./store.js');
  await initStore();
  const { Barcode } = await import('./views/Pages.jsx');
  const host = makeEl('div'); host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(Barcode)));
    const input = find(host, (n) => n.tagName === 'INPUT');
    await React.act(async () => props(input).onChange({ target: { value: products[0].default_code } }));
    await React.act(async () => props(input).onKeyDown({ key: 'Enter' }));
    const apply = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Apply Count');
    let first, second;
    await React.act(async () => {
      first = props(apply).onClick();
      second = props(apply).onClick();
    });
    assert.equal(calls, 1, 'rapid double submit must produce one mutation');
    assert.equal(props(input).disabled, true, 'a second scan cannot replace the in-flight product');
    failRefresh = true;
    finish();
    await React.act(async () => { await Promise.all([first, second]); });
    assert.equal(calls, 1, 'the queued callback must not issue a duplicate count after the first completes');
    assert.ok(find(host, (n) => n.textContent?.includes('Stock of')));
    assert.ok(find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Reload'), 'saved-with-refresh-failure offers recovery, not another count');
  } finally {
    finish();
    await React.act(async () => root.unmount());
    Object.assign(globalThis, saved);
  }
});
