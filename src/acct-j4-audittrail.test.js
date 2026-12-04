import './models/index.js';
import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import { create, postNote, read, write, formatTrackingChange } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { accountId } from './models/ledger.js';
import { createCompany } from './models/company.js';
import { models } from './registry.js';
import { AUDIT_MODELS, collectAuditTrailRows, auditTrailToCsv, isAuditedPartner } from './models/auditTrail.js';
import { auditedPartnerIds } from './models/auditRules.js';
import { find, setupDom } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const setup = () => {
  const db = seed();
  const cash = accountId(db, '101501');
  const sales = accountId(db, '400000');
  return { db, cash, sales };
};
const nameOf = (db, id) => db.records['account.account'].find((a) => a.id === id).name;

test('invoice lines are matched by their declared line_id, never by position', () => {
  const { db, sales } = setup();
  const oldLines = [
    { line_id: 'a', account_id: sales, name: 'Desk', qty: 1, price_unit: 100 },
    { line_id: 'b', account_id: sales, name: 'Chair', qty: 2, price_unit: 50 },
  ];
  // Reordered: b first, a edited, new line c; position must not matter.
  const newLines = [
    { line_id: 'c', account_id: sales, name: 'Lamp', qty: 1, price_unit: 5 },
    { line_id: 'b', account_id: sales, name: 'Chair', qty: 2, price_unit: 50 },
    { line_id: 'a', account_id: sales, name: 'Desk', qty: 1, price_unit: 150 },
  ];
  const r = formatTrackingChange(db, 'account.move', 'invoice_line_ids', oldLines, newLines);
  assert.match(r.body, /added \(.*Lamp.*\)/);
  assert.match(r.body, /changed \[Desk\] Unit Price 100 → 150/);
  assert.ok(!r.body.includes('[Chair]'));
  assert.ok(!r.body.includes('[a]'));
  assert.ok(!r.body.includes('removed'));
  assert.notEqual(r.new_value, 'updated');
  const removed = formatTrackingChange(db, 'account.move', 'invoice_line_ids', oldLines, [oldLines[0]]);
  assert.match(removed.body, /removed \(.*Chair.*\)/);
  assert.deepEqual(formatTrackingChange(db, 'account.move', 'invoice_line_ids', oldLines, newLines), r);
});

test('account many2one change resolves display names', () => {
  const { db, cash, sales } = setup();
  const r = formatTrackingChange(db, 'account.move', 'invoice_line_ids',
    [{ line_id: 'a', account_id: cash, qty: 1 }], [{ line_id: 'a', account_id: sales, qty: 1 }]);
  assert.ok(r.body.includes(`${nameOf(db, cash)} → ${nameOf(db, sales)}`));
});

test('audit trail rows show line details and CSV exports them', () => {
  const { db, cash, sales } = setup();
  const oldLines = [{ line_id: 'a', account_id: sales, name: 'Desk', qty: 1, price_unit: 100 }];
  const newLines = [{ line_id: 'a', account_id: sales, name: 'Desk', qty: 1, price_unit: 200 }];
  const created = create(db, 'account.move', { move_type: 'entry', date: '2026-01-05', line_ids: [] });
  const log = [{ id: 'e1', model: 'account.move', res_id: created.id, action: 'write', actor: 'Admin', at: '2026-01-05T10:00:00Z', changes: { invoice_line_ids: [oldLines, newLines] } }];
  const rows = collectAuditTrailRows(created.db, created.db, null, log);
  assert.equal(rows.length, 1);
  assert.match(rows[0].body, /Unit Price 100 → 200/);
  assert.match(auditTrailToCsv(rows), /Unit Price 200/);
  void cash;
});

test('scalar tracking output is unchanged', () => {
  const { db } = setup();
  assert.equal(formatTrackingChange(db, 'account.move', 'ref', 'x', 'y').body, 'Reference: x → y');
  assert.equal(formatTrackingChange(db, 'account.move', 'line_ids', [], [{ foo: 1 }]).new_value, 'updated');
});

test('identities the line schema does not declare are ignored, so journal items match by value', () => {
  const { db, cash, sales } = setup();
  // The server drops undeclared fields, so client and server must describe journal items the same way.
  const oldLines = [
    { line_identity: 'lid-1', account_id: cash, name: 'Deposit', debit: 50, credit: 0 },
    { id: 99, account_id: sales, name: 'Revenue', debit: 0, credit: 50 },
  ];
  const newLines = [
    { id: 99, account_id: sales, name: 'Revenue', debit: 0, credit: 50 },
    { line_identity: 'other', account_id: cash, name: 'Deposit', debit: 75, credit: 0 },
  ];
  const r = formatTrackingChange(db, 'account.move', 'line_ids', oldLines, newLines);
  const { line_identity: _a, ...plainOld } = oldLines[0];
  const { line_identity: _b, ...plainNew } = newLines[1];
  assert.deepEqual(r, formatTrackingChange(db, 'account.move', 'line_ids', [plainOld, oldLines[1]], [newLines[0], plainNew]));
  assert.match(r.body, /removed \(.*Debit 50.*\)/);
  assert.match(r.body, /added \(.*Debit 75.*\)/);
  assert.ok(!r.body.includes('Revenue'));
});

test('invoice_line_ids tracks quantity, price, taxes and labels', () => {
  const { db, sales } = setup();
  const tax = db.records['account.tax'][0];
  const oldLines = [
    { line_id: 'invl-1', account_id: sales, name: 'Widget', qty: 2, price_unit: 100, tax_id: tax.id, tax_ids: [tax.id] },
  ];
  const newLines = [
    { line_id: 'invl-1', account_id: sales, name: 'Super Widget', qty: 3, price_unit: 120, tax_id: tax.id, tax_ids: [tax.id] },
  ];
  const r = formatTrackingChange(db, 'account.move', 'invoice_line_ids', oldLines, newLines);
  assert.match(r.body, /changed \[Widget\]/);
  assert.match(r.body, /Label Widget → Super Widget/);
  assert.match(r.body, /Quantity 2 → 3/);
  assert.match(r.body, /Price 100 → 120/);
  // Unchanged tax fields should not appear
  assert.ok(!r.body.includes('Tax'));
});

test('deterministic formatting: line order in input does not affect output', () => {
  const { db, cash, sales } = setup();
  const oldLines = [
    { line_id: 'l1', account_id: cash, name: 'A', qty: 10 },
    { line_id: 'l2', account_id: sales, name: 'B', qty: 10 },
    { line_id: 'l3', account_id: cash, name: 'C', qty: 20 },
  ];
  const newOrder1 = [
    { line_id: 'l3', account_id: cash, name: 'C', qty: 25 },
    { line_id: 'l1', account_id: cash, name: 'A', qty: 15 },
    { line_id: 'l4', account_id: sales, name: 'D', qty: 30 },
  ];
  const newOrder2 = [
    { line_id: 'l4', account_id: sales, name: 'D', qty: 30 },
    { line_id: 'l1', account_id: cash, name: 'A', qty: 15 },
    { line_id: 'l3', account_id: cash, name: 'C', qty: 25 },
  ];
  const r1 = formatTrackingChange(db, 'account.move', 'invoice_line_ids', oldLines, newOrder1);
  const r2 = formatTrackingChange(db, 'account.move', 'invoice_line_ids', oldLines, newOrder2);
  assert.deepEqual(r1, r2);
  assert.ok(r1.body.indexOf('added') < r1.body.indexOf('removed'));
  assert.ok(r1.body.indexOf('removed') < r1.body.indexOf('changed'));
});

test('anonymous lines match by signature and leftovers show as added/removed', () => {
  const { db, cash, sales } = setup();
  const oldLines = [
    { account_id: cash, name: 'Common', debit: 10, credit: 0 },
    { account_id: sales, name: 'Old Unique', debit: 0, credit: 10 },
  ];
  const newLines = [
    { account_id: sales, name: 'New Unique', debit: 0, credit: 20 },
    { account_id: cash, name: 'Common', debit: 10, credit: 0 },
  ];
  const r = formatTrackingChange(db, 'account.move', 'line_ids', oldLines, newLines);
  assert.match(r.body, /added \(.*New Unique.*\)/);
  assert.match(r.body, /removed \(.*Old Unique.*\)/);
  assert.ok(!r.body.includes('Common'));
});

test('local write with company audit_trail generates structured tracking message in audit trail', () => {
  const { db: seededDb, cash } = setup();
  let db = write(seededDb, 'res.company', 1, { audit_trail: true });
  const inv = create(db, 'account.move', {
    move_type: 'entry',
    company_id: 1,
    date: '2026-02-01',
    line_ids: [{ line_id: 'item-1', account_id: cash, name: 'Item 1', debit: 50, credit: 0 }],
  });
  db = inv.db;
  const updated = write(db, 'account.move', inv.id, {
    line_ids: [
      { line_id: 'item-1', account_id: cash, name: 'Item 1', debit: 150, credit: 0 },
      { line_id: 'item-2', account_id: cash, name: 'Item 2', debit: 25, credit: 0 },
    ],
  });
  const rows = collectAuditTrailRows(updated, updated, null, null);
  const moveRows = rows.filter((r) => r.res_id === inv.id && r.field === 'Journal Items');
  assert.equal(moveRows.length, 1);
  // Journal items have no declared identity, so an edited item reads as removed and added.
  assert.match(moveRows[0].body, /removed \(.*Item 1.*Debit 50.*\)/);
  assert.match(moveRows[0].body, /added \(.*Item 1.*Debit 150.*\)/);
  assert.match(moveRows[0].body, /added \(.*Item 2.*\)/);
  assert.match(moveRows[0].newValue, /Debit 150/);
  assert.match(auditTrailToCsv(rows), /Debit 150/);
});

test('cleared taxes and fields outside the old display list are described', () => {
  const { db, sales } = setup();
  const tax = db.records['account.tax'][0];
  const cleared = formatTrackingChange(db, 'account.move', 'invoice_line_ids',
    [{ line_id: 'a', account_id: sales, name: 'Desk', tax_ids: [tax.id] }], [{ line_id: 'a', account_id: sales, name: 'Desk', tax_ids: [] }]);
  assert.match(cleared.body, new RegExp(`Taxes ${tax.name} → —`));
  const partner = db.records['res.partner'][0];
  const moved = formatTrackingChange(db, 'account.move', 'line_ids',
    [{ account_id: sales, name: 'X', debit: 5, credit: 0 }], [{ account_id: sales, name: 'X', debit: 5, credit: 0, partner_id: partner.id }]);
  assert.ok(moved.body.includes(`Partner ${partner.name}`));
});

test('a synced journal item edit keeps its audit field and old/new values, even with client-only line ids', () => {
  const { db: base, cash, sales } = setup();
  const db = write(base, 'res.company', 1, { audit_trail: true });
  const move = create(db, 'account.move', { move_type: 'entry', company_id: 1, date: '2026-02-01', line_ids: [{ account_id: cash, name: 'A', debit: 50, credit: 0 }, { account_id: sales, name: 'A', debit: 0, credit: 50 }] });
  const server = applyDiff(db, diffDb(db, move.db), { isAdmin: true });
  const stored = read(server, 'account.move', move.id);
  const edited = write(server, 'account.move', move.id, { line_ids: stored.line_ids.map((l, i) => ({ ...l, line_id: `client-${i}`, debit: l.debit ? 80 : 0, credit: l.credit ? 80 : 0 })) });
  const after = applyDiff(server, diffDb(server, edited), { isAdmin: true });
  const msg = (after.messages ?? []).filter((m) => m.model === 'account.move' && m.res_id === move.id && m.field === 'line_ids').at(-1);
  assert.ok(msg, 'the tracking message keeps its field');
  assert.match(msg.old_value, /Debit 50/);
  assert.match(msg.new_value, /Debit 80/);
});

test('account.account tag_ids server-log write resolves past/current, archived, missing #id, and empty side', () => {
  const { db: base, cash } = setup();
  const t1 = create(base, 'account.account.tag', { name: 'Operating' });
  const t2 = create(t1.db, 'account.account.tag', { name: 'Archived Tag', active: false });
  const db = t2.db;
  const serverLog = [
    {
      id: 901,
      model: 'account.account',
      res_id: cash,
      action: 'write',
      changes: { tag_ids: [[t1.id, t2.id], [999999]] },
      actor: 'admin',
      at: '2026-02-10T10:00:00Z',
    },
    {
      id: 902,
      model: 'account.account',
      res_id: cash,
      action: 'write',
      changes: { tag_ids: [null, [t1.id]] },
      actor: 'admin',
      at: '2026-02-11T10:00:00Z',
    },
  ];
  const rows = collectAuditTrailRows(db, db, null, serverLog);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].author, 'admin');
  assert.equal(rows[0].date, '2026-02-10T10:00:00Z');
  assert.equal(rows[0].oldValue, 'Operating, Archived Tag');
  assert.equal(rows[0].newValue, '#999999');
  assert.equal(rows[0].body, 'Tags: Operating, Archived Tag → #999999');
  assert.equal(rows[1].author, 'admin');
  assert.equal(rows[1].date, '2026-02-11T10:00:00Z');
  assert.equal(rows[1].oldValue, '—');
  assert.equal(rows[1].newValue, 'Operating');
  assert.equal(rows[1].body, 'Tags: — → Operating');
  const csv = auditTrailToCsv(rows);
  assert.match(csv, /Operating, Archived Tag/);
  assert.match(csv, /#999999/);
});

test('res.partner audit trail covers used and line-referenced partners when audit_trail is active, excludes unused/unaudited partners, and rejects message tampering via sync', () => {
  const { db: base, cash, sales } = setup();
  const headerPartner = create(base, 'res.partner', { name: 'Header Partner Old' });
  const linePartner = create(headerPartner.db, 'res.partner', { name: 'Line Partner Old' });
  const unusedPartner = create(linePartner.db, 'res.partner', { name: 'Unused Partner Old' });

  // 1. With audit_trail off, editing a used partner produces no res.partner audit rows.
  const moveOff = create(unusedPartner.db, 'account.move', {
    move_type: 'entry',
    company_id: 1,
    partner_id: headerPartner.id,
    date: '2026-03-01',
    line_ids: [
      { account_id: cash, partner_id: linePartner.id, name: 'Debit', debit: 100, credit: 0 },
      { account_id: sales, name: 'Credit', debit: 0, credit: 100 },
    ],
  });
  let offDb = write(moveOff.db, 'res.partner', headerPartner.id, { name: 'Header Partner Mid' });
  offDb = write(offDb, 'res.partner', unusedPartner.id, { name: 'Unused Partner Mid' });
  assert.equal(isAuditedPartner(offDb, headerPartner.id), false);
  assert.equal(models['res.partner'].audited(offDb, read(offDb, 'res.partner', headerPartner.id)), false);
  assert.equal(collectAuditTrailRows(offDb, offDb, null, null, { model: 'res.partner' }).length, 0);

  // 2. Enable audit_trail on company 1: referenced partners become audited, unused does not.
  let db = write(offDb, 'res.company', 1, { audit_trail: true });
  assert.ok(AUDIT_MODELS.includes('res.partner'));
  assert.equal(isAuditedPartner(db, headerPartner.id), true);
  assert.equal(isAuditedPartner(db, linePartner.id), true);
  assert.equal(isAuditedPartner(db, unusedPartner.id), false);
  assert.equal(models['res.partner'].audited(db, read(db, 'res.partner', headerPartner.id)), true);
  assert.equal(models['res.partner'].audited(db, read(db, 'res.partner', unusedPartner.id)), false);

  db = write(db, 'res.partner', headerPartner.id, { name: 'Header Partner New' });
  db = write(db, 'res.partner', linePartner.id, { name: 'Line Partner New' });
  db = write(db, 'res.partner', unusedPartner.id, { name: 'Unused Partner New' });

  const partnerRows = collectAuditTrailRows(db, db, null, null, { model: 'res.partner' });
  assert.ok(partnerRows.some((r) => r.model === 'res.partner' && r.res_id === headerPartner.id && r.fieldKey === 'name' && r.oldValue === 'Header Partner Mid' && r.newValue === 'Header Partner New'));
  assert.ok(partnerRows.some((r) => r.model === 'res.partner' && r.res_id === linePartner.id && r.fieldKey === 'name' && r.oldValue === 'Line Partner Old' && r.newValue === 'Line Partner New'));
  assert.ok(!partnerRows.some((r) => r.res_id === unusedPartner.id), 'Unused partner must not appear in audit trail rows');

  // 3. CSV export includes audited partner rows and excludes unused partner.
  const csv = auditTrailToCsv(partnerRows);
  assert.match(csv, /Header Partner New/);
  assert.match(csv, /Line Partner New/);
  assert.doesNotMatch(csv, /Unused Partner/);

  // 4. Server log rows drop res.partner entries that fail isAuditedPartner.
  const serverLog = [
    { id: 1001, model: 'res.partner', res_id: headerPartner.id, action: 'write', actor: 'Admin', at: '2026-03-02T10:00:00Z', changes: { name: ['Header Partner Mid', 'Header Partner New'] } },
    { id: 1002, model: 'res.partner', res_id: unusedPartner.id, action: 'write', actor: 'Admin', at: '2026-03-02T10:01:00Z', changes: { name: ['Unused Partner Mid', 'Unused Partner New'] } },
  ];
  const serverPartnerRows = collectAuditTrailRows(db, db, null, serverLog, { model: 'res.partner' });
  assert.equal(serverPartnerRows.length, 1);
  assert.equal(serverPartnerRows[0].res_id, headerPartner.id);

  // 5. diffDb + applyDiff removing a protected partner tracking message is rejected (even for admin),
  // while a colliding incoming id in d.messages leaves the stored protected message unchanged and applies the rest of the diff.
  const protectedMsg = db.messages.find((m) => m.model === 'res.partner' && m.res_id === headerPartner.id && m.field === 'name');
  assert.ok(protectedMsg);
  const withoutProtected = { ...db, messages: db.messages.filter((m) => m.id !== protectedMsg.id) };
  assert.throws(() => applyDiff(db, diffDb(db, withoutProtected), { isAdmin: false }), /audited partners/i);
  assert.throws(() => applyDiff(db, diffDb(db, withoutProtected), { isAdmin: true }), /audited partners/i);

  const otherPartnerNote = {
    id: 'msg-collision-extra-note',
    model: 'res.partner',
    res_id: headerPartner.id,
    kind: 'note',
    body: 'Offline sync note alongside colliding id',
    author: 'Admin',
    date: '2026-03-03T10:00:00Z',
  };
  const updatedHeaderPartner = { ...read(db, 'res.partner', headerPartner.id), phone: '555-0199' };
  const afterCollision = applyDiff(db, {
    upserts: { 'res.partner': [updatedHeaderPartner] },
    messages: [{ ...protectedMsg, body: 'Tampered' }, otherPartnerNote],
  }, { isAdmin: true });
  const storedAfterCollision = afterCollision.messages.find((m) => m.id === protectedMsg.id);
  assert.deepEqual(storedAfterCollision, protectedMsg);
  assert.equal(read(afterCollision, 'res.partner', headerPartner.id).phone, '555-0199');
  assert.ok(afterCollision.messages.some((m) => m.id === otherPartnerNote.id && m.body === otherPartnerNote.body));

  // Ordinary notes on an audited partner and tracking messages on an unused partner remain removable.
  const withNote = postNote(db, 'res.partner', headerPartner.id, 'Regular partner note');
  const noteMsg = withNote.messages.at(-1);
  const withoutNote = { ...withNote, messages: withNote.messages.filter((m) => m.id !== noteMsg.id) };
  const afterNoteDelete = applyDiff(withNote, diffDb(withNote, withoutNote), { isAdmin: false });
  assert.ok(!afterNoteDelete.messages.some((m) => m.id === noteMsg.id));

  const unusedMsg = db.messages.find((m) => m.model === 'res.partner' && m.res_id === unusedPartner.id);
  assert.ok(unusedMsg);
  const withoutUnused = { ...db, messages: db.messages.filter((m) => m.id !== unusedMsg.id) };
  const afterUnusedDelete = applyDiff(db, diffDb(db, withoutUnused), { isAdmin: false });
  assert.ok(!afterUnusedDelete.messages.some((m) => m.id === unusedMsg.id));
});

test('Audit Trail supports Restricted filter, Group By None/Date/Record, res.partner filter in Reports.jsx, and Arabic labels', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-15T12:00:00Z') });
  const prevStorage = globalThis.localStorage;
  try {
    const { makeEl } = setupDom();
    globalThis.location = { hash: '#/accounting' };
    const textOf = (node) => (node.nodeType === 3 ? node.nodeValue : (node.childNodes ?? []).map(textOf).join(''));
    const props = (node) => node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

    let db = seed();
    const branch = createCompany(db, { name: 'Unaudited Branch' });
    db = write(branch.db, 'res.company', 1, { audit_trail: true });
    db = { ...db, settings: { ...db.settings, current_company_id: 1, allowed_company_ids: [1, branch.id] } };

    const partner = create(db, 'res.partner', { name: 'Audited Co Partner' });
    const auditedMove = create(partner.db, 'account.move', {
      move_type: 'entry',
      company_id: 1,
      partner_id: partner.id,
      date: '2026-06-10',
      ref: 'AUDITED-MOVE-REF',
      line_ids: [],
    });
    const branchMove = create(auditedMove.db, 'account.move', {
      move_type: 'entry',
      company_id: branch.id,
      date: '2026-06-11',
      ref: 'UNAUDITED-BRANCH-REF',
      line_ids: [],
    });
    db = write(branchMove.db, 'res.partner', partner.id, { name: 'Audited Co Partner Renamed' });
    db = write(db, 'account.move', auditedMove.id, { ref: 'AUDITED-MOVE-UPDATED' });
    db = write(db, 'account.move', branchMove.id, { ref: 'UNAUDITED-BRANCH-UPDATED' });

    // 1. Restricted filter keeps only rows from audited companies (company 1 + audited partner).
    const allRows = collectAuditTrailRows(db, db, null, null);
    const restrictedRows = collectAuditTrailRows(db, db, null, null, { restricted: true });
    assert.ok(allRows.some((r) => r.model === 'account.move' && r.res_id === branchMove.id));
    assert.ok(!restrictedRows.some((r) => r.model === 'account.move' && r.res_id === branchMove.id));
    assert.ok(restrictedRows.some((r) => r.model === 'account.move' && r.res_id === auditedMove.id));
    assert.ok(restrictedRows.some((r) => r.model === 'res.partner' && r.res_id === partner.id));

    // 2. Group By Date and Record inside collectAuditTrailRows.
    const byDate = collectAuditTrailRows(db, db, null, null, { groupBy: 'date' });
    assert.equal(byDate.length, allRows.length);
    assert.ok(byDate.every((r) => r.groupKey === String(r.date).slice(0, 10) && r.groupLabel === r.groupKey));
    const byRecord = collectAuditTrailRows(db, db, null, null, { groupBy: 'record' });
    assert.equal(byRecord.length, allRows.length);
    assert.ok(byRecord.every((r) => r.groupKey === `${r.model}:${r.res_id}` && r.groupLabel === r.recordName));

    // 3. Reports.jsx UI: Updated Data header, Partners option, Restricted checkbox, Group By select.
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { initStore, commit } = await import('./store.js');
    await initStore();
    await React.act(async () => commit(db));
    const { Reports } = await import('./views/Reports.jsx');
    const host = makeEl('div');
    host.ownerDocument = globalThis.document;
    const root = createRoot(host);
    try {
      await React.act(async () => root.render(React.createElement(Reports, { leaf: { report: 'audit' } })));
      assert.match(textOf(host), /Updated Data/);
      assert.match(textOf(host), /UNAUDITED-BRANCH-UPDATED/);
      assert.match(textOf(host), /Audited Co Partner Renamed/);

      const modelSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Model');
      const partnerOption = find(modelSelect, (n) => n.tagName === 'OPTION' && props(n)?.value === 'res.partner');
      assert.ok(partnerOption, 'Model select includes res.partner option');
      assert.equal(textOf(partnerOption), 'Partners');

      const restrictedCheckbox = find(host, (n) => n.tagName === 'INPUT' && props(n)?.['aria-label'] === 'Restricted');
      assert.ok(restrictedCheckbox, 'Restricted filter checkbox rendered');
      await React.act(async () => props(restrictedCheckbox).onChange({ target: { checked: true } }));
      assert.doesNotMatch(textOf(host), /UNAUDITED-BRANCH-UPDATED/);
      assert.match(textOf(host), /AUDITED-MOVE-UPDATED/);

      await React.act(async () => props(modelSelect).onChange({ target: { value: 'res.partner' } }));
      assert.doesNotMatch(textOf(host), /AUDITED-MOVE-UPDATED/);
      assert.match(textOf(host), /Audited Co Partner Renamed/);

      const groupSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Group By');
      assert.ok(groupSelect, 'Group By select rendered');
      const groupValues = groupSelect.childNodes.map((o) => props(o)?.value);
      assert.deepEqual(groupValues, ['', 'date', 'record']);
      await React.act(async () => props(groupSelect).onChange({ target: { value: 'record' } }));
      assert.ok(find(host, (n) => n.tagName === 'TR' && props(n)?.className === 'rep-section'), 'Group header row rendered');
      await React.act(async () => props(groupSelect).onChange({ target: { value: 'date' } }));
      assert.ok(find(host, (n) => n.tagName === 'TR' && props(n)?.className === 'rep-section'), 'Date group header row rendered');
    } finally {
      await React.act(async () => root.unmount());
    }

    // 4. Arabic translations.
    globalThis.localStorage = { getItem: () => 'ar', setItem: () => {} };
    const { t: tAr } = await import(`./i18n.js?lang_ar_aud2=${Date.now()}`);
    assert.equal(tAr('Partners'), 'الشركاء');
    assert.equal(tAr('Restricted'), 'مقيّد');
    assert.equal(tAr('Updated Data'), 'البيانات المحدّثة');
    assert.notEqual(
      tAr('Tracking messages of audited partners cannot be edited or deleted'),
      'Tracking messages of audited partners cannot be edited or deleted',
    );
  } finally {
    globalThis.localStorage = prevStorage;
    t.mock.timers.reset();
  }
});

test('auditedPartnerIds memoizes Set per (account.move, res.company) arrays across applyDiff and collectAuditTrailRows at scale', () => {
  const { db: base, cash, sales } = setup();
  const auditedPartner = create(base, 'res.partner', { name: 'Scale Audited Partner' });
  const linePartner = create(auditedPartner.db, 'res.partner', { name: 'Scale Line Partner' });
  const unusedPartner = create(linePartner.db, 'res.partner', { name: 'Scale Unused Partner' });
  let db = write(unusedPartner.db, 'res.company', 1, { audit_trail: true });

  const existingMoves = db.records['account.move'] ?? [];
  const nextMoveId = existingMoves.reduce((m, r) => Math.max(m, r.id ?? 0), 0) + 1;
  const bulkMoves = Array.from({ length: 2000 }, (_, i) => ({
    id: nextMoveId + i,
    name: `MISC/2026/${String(i + 1).padStart(5, '0')}`,
    move_type: 'entry',
    state: 'draft',
    company_id: 1,
    partner_id: i === 0 ? auditedPartner.id : null,
    date: '2026-04-01',
    line_ids: [
      { account_id: cash, partner_id: i === 1 ? linePartner.id : null, name: 'Debit', debit: 10, credit: 0 },
      { account_id: sales, name: 'Credit', debit: 0, credit: 10 },
    ],
  }));
  const bulkPartnerMessages = Array.from({ length: 500 }, (_, i) => ({
    id: `scale-partner-msg-${i}`,
    model: 'res.partner',
    res_id: i % 2 === 0 ? auditedPartner.id : linePartner.id,
    kind: 'tracking',
    field: 'name',
    old_value: `Old ${i}`,
    new_value: `New ${i}`,
    body: `Name: Old ${i} → New ${i}`,
    author: 'Admin',
    date: '2026-04-02T10:00:00Z',
    company_id: 1,
  }));

  db = {
    ...db,
    records: {
      ...db.records,
      'account.move': [...existingMoves, ...bulkMoves],
    },
    seq: { ...db.seq, 'account.move': nextMoveId + bulkMoves.length - 1 },
    messages: [...db.messages, ...bulkPartnerMessages],
  };

  const memoSet = auditedPartnerIds(db);
  assert.ok(memoSet instanceof Set);
  assert.equal(memoSet.has(auditedPartner.id), true);
  assert.equal(memoSet.has(linePartner.id), true);
  assert.equal(memoSet.has(unusedPartner.id), false);
  assert.equal(auditedPartnerIds(db), memoSet);
  assert.equal(auditedPartnerIds({ ...db, messages: [] }), memoSet);

  const rows = collectAuditTrailRows(db, db, null, null, { model: 'res.partner', restricted: true });
  assert.equal(rows.filter((r) => String(r.id).startsWith('scale-partner-msg-')).length, 500);
  assert.equal(auditedPartnerIds(db), memoSet);

  const note = {
    id: 'scale-partner-note-new',
    model: 'res.partner',
    res_id: auditedPartner.id,
    kind: 'note',
    body: 'Scale test note',
    author: 'Admin',
    date: '2026-04-03T10:00:00Z',
  };
  const synced = applyDiff(db, { messages: [note] }, { isAdmin: true });
  assert.ok(synced.messages.some((m) => m.id === note.id));
  assert.equal(auditedPartnerIds(db), memoSet);
  assert.equal(auditedPartnerIds(synced), memoSet);

  // Mutating/replacing either account.move or res.company produces a fresh memoized Set.
  const movedDb = create(db, 'account.move', {
    move_type: 'entry',
    company_id: 1,
    partner_id: unusedPartner.id,
    date: '2026-04-04',
    line_ids: [],
  }).db;
  const movedSet = auditedPartnerIds(movedDb);
  assert.notEqual(movedSet, memoSet);
  assert.equal(movedSet.has(unusedPartner.id), true);
  assert.equal(auditedPartnerIds(movedDb), movedSet);

  const branch = createCompany(db, { name: 'Second Audited Co' });
  const movedBranchDb = create(branch.db, 'account.move', {
    move_type: 'entry',
    company_id: branch.id,
    partner_id: unusedPartner.id,
    date: '2026-04-04',
    line_ids: [],
  }).db;
  const branchOffSet = auditedPartnerIds(movedBranchDb);
  assert.notEqual(branchOffSet, memoSet);
  assert.equal(branchOffSet.has(unusedPartner.id), false);
  assert.equal(auditedPartnerIds(movedBranchDb), branchOffSet);

  const enabledBranchDb = write(movedBranchDb, 'res.company', branch.id, { audit_trail: true });
  assert.equal(enabledBranchDb.records['account.move'], movedBranchDb.records['account.move']);
  const branchOnSet = auditedPartnerIds(enabledBranchDb);
  assert.notEqual(branchOnSet, branchOffSet);
  assert.equal(branchOnSet.has(unusedPartner.id), true);
  assert.equal(auditedPartnerIds(enabledBranchDb), branchOnSet);
});
