import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import { find, setupDom } from './test-support/dom.js';
import { create, read } from './orm.js';
import { seed } from './seed.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

test('Inventory Settings offers Text Confirmation next to the Confirmation Email, with the transfer SMS templates', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');
  await initStore();
  const transferTpl = create(seed(), 'sms.template', { name: 'Shipped text', model: 'stock.picking', body: 'Shipped {{ object.origin }}' });
  const contactTpl = create(transferTpl.db, 'sms.template', { name: 'Hello contact', model: 'res.partner', body: 'Hello' });
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => { await commit(contactTpl.db); root.render(React.createElement(Settings)); });
  const control = (id) => find(host, (n) => props(n)?.id === id);
  const change = (id, target) => React.act(async () => props(control(id)).onChange({ target }));
  try {
    const shipping = find(host, (n) => props(n)?.['data-block'] === 'inventory_shipping');
    assert.ok(find(shipping, (n) => props(n)?.id === 'stock_text_confirmation'), 'in the Shipping block');
    assert.equal(props(control('stock_text_confirmation')).checked, false);
    assert.equal(control('stock_sms_confirmation_template_id'), null, 'the template shows once the setting is on');
    await change('stock_text_confirmation', { checked: true });
    assert.equal(read(getDb(), 'res.company', 1).stock_text_confirmation, true);
    assert.equal(props(control('stock_confirmation_type')).value, 'sms');
    const options = control('stock_sms_confirmation_template_id').childNodes.map((o) => props(o)?.value);
    assert.deepEqual(options, ['', transferTpl.id], 'only transfer templates, after the default message');
    await change('stock_sms_confirmation_template_id', { value: String(transferTpl.id) });
    assert.equal(read(getDb(), 'res.company', 1).stock_sms_confirmation_template_id, transferTpl.id);
    await change('stock_sms_confirmation_template_id', { value: '' });
    assert.equal(read(getDb(), 'res.company', 1).stock_sms_confirmation_template_id, null);
  } finally { await React.act(async () => root.unmount()); }
});
