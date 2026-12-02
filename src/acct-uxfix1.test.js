import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { find, setupDom } from './test-support/dom.js';
import { create, read, write } from './orm.js';
import { apps, findLeaf } from './models/index.js';
import { defaultTaxRepartitionLines } from './models/taxes.js';
import { accountId } from './models/ledger.js';
import { seed } from './seed.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

function collect(node, predicate, out = []) {
  if (!node) return out;
  if (predicate(node)) out.push(node);
  for (const child of node.childNodes ?? []) collect(child, predicate, out);
  return out;
}

function hasParent(root, target, predicate) {
  let found = false;
  const walk = (node, ancestors) => {
    if (!node || found) return;
    if (node === target) {
      found = ancestors.some(predicate);
      return;
    }
    const next = [...ancestors, node];
    for (const child of node.childNodes ?? []) walk(child, next);
  };
  walk(root, []);
  return found;
}

async function renderSettings(setupDb) {
  const { makeEl } = setupDom();
  const prevConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');
  await initStore();
  const initialDb = setupDb ? setupDb(seed()) : seed();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => {
    await commit(initialDb);
    root.render(React.createElement(Settings));
  });
  return {
    React,
    host,
    getDb,
    control: (id) => find(host, (n) => props(n)?.id === id),
    cleanup: async () => {
      await React.act(async () => root.unmount());
      globalThis.confirm = prevConfirm;
    },
  };
}

async function mountForm({ db: initialDb, id, leaf, base }) {
  const prevStorage = globalThis.localStorage;
  const prevLocation = globalThis.location;
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => { mem.clear(); },
  };
  setupDom();
  globalThis.location = { hash: `${base}/${id}` };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  const { FormView } = await import('./views/FormView.jsx');
  await store.initStore();
  await store.commit(initialDb);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => root.render(React.createElement(FormView, {
    leaf,
    id,
    base,
    params: new URLSearchParams('view=form'),
  })));
  return {
    React,
    host,
    control: (ctrlId) => find(host, (n) => props(n)?.id === ctrlId),
    done: async () => {
      await React.act(async () => root.unmount());
      globalThis.localStorage = prevStorage;
      globalThis.location = prevLocation;
    },
  };
}

test('UX-1: refused Cash Basis write renders a dismissible on-screen role=alert at top of settings sheet', async () => {
  const ctx = await renderSettings((base) => {
    let db = write(base, 'res.company', 1, { tax_exigibility: true });
    const taxAcc = accountId(db, '251000');
    db = create(db, 'account.tax', {
      name: 'Cash Basis Sale 15%',
      type_tax_use: 'sale',
      amount: 15,
      amount_type: 'percent',
      tax_exigibility: 'on_payment',
      cash_basis_transition_account_id: accountId(db, '251100'),
      company_id: 1,
      ...defaultTaxRepartitionLines(taxAcc),
    }).db;
    return db;
  });
  try {
    const toggle = ctx.control('tax_exigibility');
    assert.ok(toggle, 'Cash Basis checkbox renders');
    assert.equal(props(toggle).checked, true);

    await ctx.React.act(async () => {
      props(toggle).onChange({ target: { checked: false } });
    });

    assert.equal(read(ctx.getDb(), 'res.company', 1).tax_exigibility, true, 'Refused write keeps Cash Basis enabled');

    const sheet = find(ctx.host, (n) => String(props(n)?.className ?? '').includes('settings-sheet'));
    assert.ok(sheet, 'settings-sheet exists');
    const alert = find(sheet, (n) => props(n)?.role === 'alert');
    assert.ok(alert, 'Refused write shows a role=alert inside settings-sheet');
    assert.ok(String(props(alert)?.className ?? '').includes('settings-alert'), 'Alert uses settings-alert class');
    assert.match(alert.textContent ?? '', /Disable or change cash-basis taxes before turning off Cash Basis/);

    const status = find(ctx.host, (n) => props(n)?.role === 'status');
    assert.equal(status, null, 'Refused write is not relegated to bottom role=status');

    // Alert is dismissible via its Close button.
    const closeBtn = find(alert, (n) => n.tagName === 'BUTTON' && props(n)?.['aria-label'] === 'Close');
    assert.ok(closeBtn, 'Alert has a Close button');
    await ctx.React.act(async () => props(closeBtn).onClick());
    assert.equal(find(sheet, (n) => props(n)?.role === 'alert'), null, 'Dismissing closes the alert');

    const settingsSrc = fs.readFileSync(new URL('./views/Settings.jsx', import.meta.url), 'utf8');
    const sheetIdx = settingsSrc.indexOf('className="sheet settings-sheet"');
    const alertIdx = settingsSrc.indexOf('className="alert settings-alert"', sheetIdx);
    const companyFieldIdx = settingsSrc.indexOf('htmlFor="company"', sheetIdx);
    assert.ok(alertIdx > sheetIdx && alertIdx < companyFieldIdx, 'Alert is placed at the top of settings-sheet before the settings fields');

    const viewsCss = fs.readFileSync(new URL('./views.css', import.meta.url), 'utf8');
    assert.match(viewsCss, /\.settings-sheet\s*\{[^}]*overflow:\s*visible;/);
    assert.match(viewsCss, /\.settings-alert\s*\{[^}]*position:\s*sticky;/);
  } finally {
    await ctx.cleanup();
  }
});

test('UX-2: Sale Warnings description uses the same settings-block and setting-desc structure as its neighbours', async () => {
  const ctx = await renderSettings();
  try {
    const saleWarnRow = find(ctx.host, (n) => props(n)?.['data-setting'] === 'group_warning_sale');
    const purchWarnRow = find(ctx.host, (n) => props(n)?.['data-setting'] === 'group_warning_purchase');
    assert.ok(saleWarnRow, 'Sale Warnings row renders');
    assert.ok(purchWarnRow, 'Vendor Warnings neighbour row renders');

    const saleDesc = find(saleWarnRow, (n) => n.tagName === 'P' && String(props(n)?.className ?? '').includes('setting-desc'));
    const purchDesc = find(purchWarnRow, (n) => n.tagName === 'P' && String(props(n)?.className ?? '').includes('setting-desc'));
    assert.ok(saleDesc, 'Sale Warnings renders p.setting-desc');
    assert.equal(props(saleDesc)?.className, props(purchDesc)?.className, 'Sale Warnings description class matches neighbour');
    assert.equal(props(saleDesc)?.style, undefined, 'Sale Warnings description has no inline style');
    assert.equal(saleDesc.textContent, 'Show customer and product warnings on quotations, sales orders, and customer invoices.');

    assert.equal(
      hasParent(ctx.host, saleWarnRow, (p) => String(props(p)?.className ?? '').split(/\s+/).includes('settings-block')),
      true,
      'Sale Warnings row sits inside a .settings-block container like its neighbours',
    );
  } finally {
    await ctx.cleanup();
  }
});

test('UX-3: warning text fields show visible labels and warning placeholder when enabled and stay hidden when off', async () => {
  const base = seed();
  const partnerId = base.records['res.partner'][0].id;
  const productId = base.records.product.find((p) => !p.variant_of).id;
  const partnerLeaf = findLeaf(apps.find((a) => a.id === 'accounting'), 'customers');
  const productLeaf = findLeaf(apps.find((a) => a.id === 'sales'), 'products');
  assert.ok(partnerLeaf && productLeaf);

  // Off state: all three warning fields remain hidden.
  const dbOff = { ...base, settings: { ...base.settings, group_warning_sale: false, group_warning_purchase: false } };
  const partnerOff = await mountForm({ db: dbOff, id: partnerId, leaf: partnerLeaf, base: '#/accounting/customers' });
  try {
    const tabs = collect(partnerOff.host, (n) => n.tagName === 'BUTTON' && props(n)?.role === 'tab');
    const spTab = tabs.find((b) => b.textContent === 'Sales & Purchase');
    assert.ok(spTab);
    await partnerOff.React.act(async () => props(spTab).onClick());
    assert.equal(partnerOff.control('f-sale_warn_msg'), null, 'sale_warn_msg hidden when group_warning_sale is off');
    assert.equal(partnerOff.control('f-purchase_warn_msg'), null, 'purchase_warn_msg hidden when group_warning_purchase is off');
    assert.equal(find(partnerOff.host, (n) => n.tagName === 'LABEL' && props(n)?.htmlFor === 'f-sale_warn_msg'), null);
    assert.equal(find(partnerOff.host, (n) => n.tagName === 'LABEL' && props(n)?.htmlFor === 'f-purchase_warn_msg'), null);
  } finally {
    await partnerOff.done();
  }

  const productOff = await mountForm({ db: dbOff, id: productId, leaf: productLeaf, base: '#/sales/products' });
  try {
    assert.equal(productOff.control('f-sale_line_warn_msg'), null, 'sale_line_warn_msg hidden when group_warning_sale is off');
    assert.equal(find(productOff.host, (n) => n.tagName === 'LABEL' && props(n)?.htmlFor === 'f-sale_line_warn_msg'), null);
  } finally {
    await productOff.done();
  }

  // On state: visible <label> and fitting warning placeholder render on all three fields.
  const dbOn = { ...base, settings: { ...base.settings, group_warning_sale: true, group_warning_purchase: true } };
  const partnerOn = await mountForm({ db: dbOn, id: partnerId, leaf: partnerLeaf, base: '#/accounting/customers' });
  try {
    const tabs = collect(partnerOn.host, (n) => n.tagName === 'BUTTON' && props(n)?.role === 'tab');
    const spTab = tabs.find((b) => b.textContent === 'Sales & Purchase');
    await partnerOn.React.act(async () => props(spTab).onClick());

    const saleInput = partnerOn.control('f-sale_warn_msg');
    const saleLabel = find(partnerOn.host, (n) => n.tagName === 'LABEL' && props(n)?.htmlFor === 'f-sale_warn_msg');
    assert.ok(saleInput && saleInput.tagName === 'TEXTAREA', 'sale_warn_msg textarea renders');
    assert.ok(saleLabel, 'sale_warn_msg renders a visible <label>');
    assert.equal(saleLabel.textContent, 'Warning on Sales Orders and Customer Invoices');
    assert.equal(props(saleInput).placeholder, 'Type a warning message…');

    const purchInput = partnerOn.control('f-purchase_warn_msg');
    const purchLabel = find(partnerOn.host, (n) => n.tagName === 'LABEL' && props(n)?.htmlFor === 'f-purchase_warn_msg');
    assert.ok(purchInput && purchInput.tagName === 'TEXTAREA', 'purchase_warn_msg textarea renders');
    assert.ok(purchLabel, 'purchase_warn_msg renders a visible <label>');
    assert.equal(purchLabel.textContent, 'Warning on Purchase Orders and Bills');
    assert.equal(props(purchInput).placeholder, 'Type a warning message…');
  } finally {
    await partnerOn.done();
  }

  const productOn = await mountForm({ db: dbOn, id: productId, leaf: productLeaf, base: '#/sales/products' });
  try {
    const lineWarnInput = productOn.control('f-sale_line_warn_msg');
    const lineWarnLabel = find(productOn.host, (n) => n.tagName === 'LABEL' && props(n)?.htmlFor === 'f-sale_line_warn_msg');
    assert.ok(lineWarnInput && lineWarnInput.tagName === 'TEXTAREA', 'sale_line_warn_msg textarea renders');
    assert.ok(lineWarnLabel, 'sale_line_warn_msg renders a visible <label>');
    assert.equal(lineWarnLabel.textContent, 'Warning on Sales Orders and Customer Invoices');
    assert.equal(props(lineWarnInput).placeholder, 'Type a warning message…');
  } finally {
    await productOn.done();
  }
});

test('uxfix1 i18n: Arabic translations exist for warning placeholder, warning labels, close, cash-basis refusal, and rollback notices', async () => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (k === 'mizan-lang' ? 'ar' : null), setItem() {} };
  try {
    const { t } = await import(`./i18n.js?uxfix1-ar=${Date.now()}`);
    for (const key of [
      'Type a warning message…',
      'Warning on Sales Orders and Customer Invoices',
      'Warning on Purchase Orders and Bills',
      'Disable or change cash-basis taxes before turning off Cash Basis',
      'Close',
      'Subsequent edits were not saved.',
      'Showing the last saved data; please redo any edits made since.',
    ]) {
      const translated = t(key);
      assert.ok(translated && translated !== key, `Missing Arabic translation for: ${key}`);
    }
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

async function renderServerSettings(baseDb, onDiff) {
  const original = {
    fetch: globalThis.fetch,
    document: globalThis.document,
    window: globalThis.window,
    alert: globalThis.alert,
    confirm: globalThis.confirm,
    setInterval: globalThis.setInterval,
  };
  const alerts = [];
  const { makeEl } = setupDom();
  globalThis.alert = (msg) => alerts.push(msg);
  globalThis.confirm = () => true;
  globalThis.setInterval = () => 0;

  const reply = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-mizan-epoch': '1' },
  });

  globalThis.fetch = async (url, opts) => {
    if (url === '/api/session') return reply({ name: 'Admin', isAdmin: true });
    if (url === '/api/db') return reply(baseDb);
    if (url === '/api/users' || url === '/api/keys') return reply([]);
    if (url === '/api/diff') return onDiff(JSON.parse(opts.body), reply);
    throw new Error(`Unexpected request ${url}`);
  };

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, getDb } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(Settings));
  });
  return {
    React,
    host,
    alerts,
    getDb,
    control: (id) => find(host, (n) => props(n)?.id === id),
    cleanup: async () => {
      await React.act(async () => root.unmount());
      Object.assign(globalThis, original);
      await initStore();
    },
  };
}

function serverCompanyBaseDb(companyValues) {
  const base = seed();
  return write({
    ...base,
    records: {
      ...base.records,
      'account.tax': base.records['account.tax'].map((tax) =>
        tax.tax_exigibility === 'on_payment' ? { ...tax, active: false } : tax,
      ),
    },
  }, 'res.company', 1, companyValues);
}

test('UX-1 server refusal: quiet company refusal renders reason plus localized rollback/redo guidance without browser alert', async () => {
  const baseDb = serverCompanyBaseDb({ tax_exigibility: true });
  const ctx = await renderServerSettings(baseDb, (_diff, reply) => reply(
    { error: 'Disable or change cash-basis taxes before turning off Cash Basis' },
    400,
  ));
  try {
    const toggle = ctx.control('tax_exigibility');
    assert.equal(props(toggle).checked, true);

    await ctx.React.act(async () => {
      props(toggle).onChange({ target: { checked: false } });
    });

    assert.equal(read(ctx.getDb(), 'res.company', 1).tax_exigibility, true, 'Rolled back company setting');
    assert.equal(ctx.alerts.length, 0, 'Does not emit a browser alert');

    const sheet = find(ctx.host, (n) => String(props(n)?.className ?? '').includes('settings-sheet'));
    const alertEl = find(sheet, (n) => props(n)?.role === 'alert');
    assert.ok(alertEl, 'Renders on-screen role=alert');
    const text = alertEl.textContent ?? '';
    assert.match(text, /Disable or change cash-basis taxes before turning off Cash Basis/);
    assert.match(text, /Showing the last saved data; please redo any edits made since\./);
  } finally {
    await ctx.cleanup();
  }
});

test('UX-1 queued saves: refused company setting keeps specific refusal reason and marks subsequent edits unsaved', async () => {
  const baseDb = serverCompanyBaseDb({ tax_exigibility: true, three_way_matching: false });
  let releaseFirstDiff;
  const firstGate = new Promise((resolve) => { releaseFirstDiff = resolve; });
  let diffCalls = 0;

  const ctx = await renderServerSettings(baseDb, async (diff, reply) => {
    diffCalls += 1;
    if (diffCalls === 1) {
      await firstGate;
      return reply({ error: 'Disable or change cash-basis taxes before turning off Cash Basis' }, 400);
    }
    const updated = write(baseDb, 'res.company', 1, diff.upserts['res.company'][0]);
    return reply(updated, 200);
  });

  try {
    const cashToggle = ctx.control('tax_exigibility');
    const matchToggle = ctx.control('three_way_matching');
    assert.equal(props(cashToggle).checked, true);
    assert.equal(props(matchToggle).checked, false);

    // Trigger first company-setting edit (in-flight), then a second before the first settles.
    await ctx.React.act(async () => {
      props(cashToggle).onChange({ target: { checked: false } });
      props(matchToggle).onChange({ target: { checked: true } });
    });

    assert.equal(read(ctx.getDb(), 'res.company', 1).tax_exigibility, false, 'First optimistic edit applied');
    assert.equal(read(ctx.getDb(), 'res.company', 1).three_way_matching, true, 'Second optimistic edit applied');

    await ctx.React.act(async () => {
      releaseFirstDiff();
    });

    assert.equal(diffCalls, 1, 'Queued second edit is skipped instead of sent on top of failed generation');
    assert.equal(read(ctx.getDb(), 'res.company', 1).tax_exigibility, true, 'First edit rolled back');
    assert.equal(read(ctx.getDb(), 'res.company', 1).three_way_matching, false, 'Second edit rolled back');
    assert.equal(ctx.alerts.length, 0, 'Does not emit browser alerts');

    const sheet = find(ctx.host, (n) => String(props(n)?.className ?? '').includes('settings-sheet'));
    const alertEl = find(sheet, (n) => props(n)?.role === 'alert');
    assert.ok(alertEl, 'Renders on-screen role=alert');
    const text = alertEl.textContent ?? '';
    assert.match(text, /Disable or change cash-basis taxes before turning off Cash Basis/);
    assert.match(text, /Subsequent edits were not saved\./);
    assert.match(text, /Showing the last saved data; please redo any edits made since\./);
    assert.equal(text.includes('Could not save changes'), false, 'Generic skipped-save error does not overwrite refusal reason');

    // A subsequent valid edit after the failure sequence clears the alert and saves.
    await ctx.React.act(async () => {
      props(ctx.control('three_way_matching')).onChange({ target: { checked: true } });
    });
    assert.equal(diffCalls, 2);
    assert.equal(read(ctx.getDb(), 'res.company', 1).three_way_matching, true);
    assert.equal(find(sheet, (n) => props(n)?.role === 'alert'), null);
  } finally {
    releaseFirstDiff?.();
    await ctx.cleanup();
  }
});
