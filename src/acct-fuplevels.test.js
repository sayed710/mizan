import './models/index.js';
import { register } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './registry.js';
import { seed } from './seed.js';
import { translate } from './i18n.js';
import { postMove } from './models/accounting.js';
import { createCompany, lazyRestrictedRecords } from './models/company.js';
import { writableModelsForApps } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { handleApi } from '../server/api.js';
import { sendFollowUp } from '../server/mail.js';
import {
  followUpEmail,
  followUpLevel,
  followUpLetter,
  followUps,
  logManualFollowUp,
  openManualFollowUp,
  partnerFollowUp,
  processFollowUps,
  runFollowUps,
} from './models/finance.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

function makeOverdueInvoice(db, { partnerId, companyId = 1, dueDate, amount = 250 }) {
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: companyId,
    partner_id: partnerId,
    invoice_date: '2026-01-01',
    invoice_date_due: dueDate,
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: amount, tax: 0 }],
  });
  return { db: postMove(inv.db, inv.id), id: inv.id };
}

function summarizeCompanyLevels(db, companyId) {
  return search(db, 'account.followup.level')
    .filter((l) => (l.company_id ?? 1) === companyId)
    .sort((a, b) => a.delay - b.delay)
    .map((l) => ({
      delay: l.display_delay,
      timing: l.reminder_timing,
      send_email: l.send_email,
      send_sms: l.send_sms,
      templateName: l.mail_template_id ? read(db, 'mail.template', l.mail_template_id)?.name ?? null : null,
      templateModel: l.mail_template_id ? read(db, 'mail.template', l.mail_template_id)?.model ?? null : null,
    }));
}

const EXPECTED_LEVEL_SUMMARY = [
  { delay: 7, timing: 'after', send_email: true, send_sms: false, templateName: 'Kind Reminder', templateModel: 'res.partner' },
  { delay: 15, timing: 'after', send_email: true, send_sms: false, templateName: 'Second Reminder', templateModel: 'res.partner' },
  { delay: 30, timing: 'after', send_email: true, send_sms: false, templateName: 'Last Reminder', templateModel: 'res.partner' },
];

test('main company and newly created companies seed the three Odoo-parity follow-up levels linked to mail templates', () => {
  const base = seed();
  assert.deepEqual(summarizeCompanyLevels(base, 1), EXPECTED_LEVEL_SUMMARY);

  const mainTemplates = search(base, 'mail.template').filter((t) => t.model === 'res.partner');
  assert.deepEqual(
    mainTemplates.map((t) => t.name).sort(),
    ['Kind Reminder', 'Last Reminder', 'Second Reminder'],
  );
  for (const name of ['Kind Reminder', 'Second Reminder', 'Last Reminder']) {
    assert.notEqual(translate(name, 'ar'), name, `${name} must have an Arabic translation`);
  }

  const branch = createCompany(base, { name: 'Second Branch Co' });
  assert.deepEqual(summarizeCompanyLevels(branch.db, branch.id), EXPECTED_LEVEL_SUMMARY);
  assert.deepEqual(summarizeCompanyLevels(branch.db, 1), EXPECTED_LEVEL_SUMMARY);
  const partnerTemplates = search(branch.db, 'mail.template').filter((t) => t.model === 'res.partner');
  assert.equal(partnerTemplates.length, 6, 'each company gets its own copy of the three follow-up templates');
  assert.equal(partnerTemplates.filter((t) => t.company_id === 1).length, 3);
  assert.equal(partnerTemplates.filter((t) => t.company_id === branch.id).length, 3);
  for (const level of search(branch.db, 'account.followup.level')) {
    assert.equal(read(branch.db, 'mail.template', level.mail_template_id)?.company_id, level.company_id);
  }

  // Editing or deleting a level in company 2 does not bleed into company 1 or vice versa.
  const branch7 = search(branch.db, 'account.followup.level').find((l) => l.company_id === branch.id && l.display_delay === 7);
  const editedDb = write(branch.db, 'account.followup.level', branch7.id, { display_delay: 10 });
  assert.equal(
    followUpLevel(editedDb, { oldest: '2026-01-01', company_id: 1 }, '2026-01-09')?.display_delay,
    7,
  );
  assert.equal(
    followUpLevel(editedDb, { oldest: '2026-01-01', company_id: branch.id }, '2026-01-09'),
    undefined,
  );
});

test('sending a follow-up uses the linked mail template when set and falls back to level message when unset', async () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Delta Builders', email: 'delta@example.test', customer_rank: 1 });
  const inv = makeOverdueInvoice(partner.db, { partnerId: partner.id, dueDate: '2026-01-10', amount: 300 });
  db = inv.db;

  // At 2026-01-18 (8 days overdue -> 7-day level -> Kind Reminder).
  const letter7 = followUpLetter(db, partner.id, 1, '2026-01-18');
  assert.equal(letter7.level.display_delay, 7);
  const tplKind = read(db, 'mail.template', letter7.level.mail_template_id);
  assert.equal(tplKind.name, 'Kind Reminder');
  assert.equal(letter7.subject, 'Payment reminder for Delta Builders');
  assert.match(letter7.message, /^Dear Delta Builders,/);

  const email7 = followUpEmail(db, letter7.reminder, letter7.level, read(db, 'res.partner', partner.id));
  assert.equal(email7.subject, 'Payment reminder for Delta Builders');
  assert.match(email7.text, /^Dear Delta Builders,/);

  // Scheduled run delivers rendered Kind Reminder template at 8 days overdue.
  const delivered = [];
  const afterRun = runFollowUps(db, '2026-01-18', (msg) => {
    delivered.push(msg);
    return { status: 'sent' };
  });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].subject, 'Payment reminder for Delta Builders');
  assert.match(delivered[0].text, /Dear Delta Builders,/);

  // Batch processing at 16 days overdue uses Second Reminder.
  const batch15 = await processFollowUps(afterRun, [partner.id], {
    companyId: 1,
    at: '2026-01-26',
    deliverEmail: (msg) => {
      delivered.push(msg);
      return { status: 'sent' };
    },
  });
  assert.equal(batch15.summary.emailed, 1);
  assert.equal(delivered[1].subject, 'Second payment reminder for Delta Builders');
  assert.match(delivered[1].text, /Dear Delta Builders,/);

  // Clearing mail_template_id and setting inline message falls back to inline message + level display name.
  const level30 = search(batch15.db, 'account.followup.level').find((l) => l.company_id === 1 && l.display_delay === 30);
  const customDb = write(batch15.db, 'account.followup.level', level30.id, {
    mail_template_id: null,
    message: 'Custom fallback message for overdue account.',
  });
  const reminder30 = followUps(customDb, '2026-02-10').find((f) => f.partner_id === partner.id);
  const email30 = followUpEmail(customDb, reminder30, level30 ? read(customDb, 'account.followup.level', level30.id) : null, read(customDb, 'res.partner', partner.id));
  assert.equal(email30.subject, '30 days after');
  assert.match(email30.text, /^Custom fallback message for overdue account\./);
});

function buildLegacyUntouchedLevelPair(companyId = 1, startId = 1) {
  return [
    {
      id: startId,
      company_id: companyId,
      display_delay: 15,
      reminder_timing: 'after',
      delay: 15,
      send_email: true,
      send_sms: false,
      print_letter: false,
      join_invoices: true,
      auto_execute: true,
      create_activity: false,
      activity_default_responsible_type: 'followup',
      channel: 'email',
      message: 'Friendly reminder: please settle the amount below.',
    },
    {
      id: startId + 1,
      company_id: companyId,
      display_delay: 30,
      reminder_timing: 'after',
      delay: 30,
      send_email: true,
      send_sms: false,
      print_letter: false,
      join_invoices: true,
      auto_execute: true,
      create_activity: false,
      activity_default_responsible_type: 'followup',
      channel: 'email',
      message: 'Your account is overdue; please pay within 7 days.',
    },
  ];
}

test('migration 107 upgrades an untouched 2-level database and preserves partner level references', () => {
  const base = seed();
  const oldLevels = buildLegacyUntouchedLevelPair(1, 10);
  const legacyDb = {
    ...base,
    schema_version: 105,
    seq: { ...base.seq, 'mail.template': 10, 'account.followup.level': 11 },
    records: {
      ...base.records,
      'mail.template': (base.records['mail.template'] ?? []).filter((t) => t.model !== 'res.partner'),
      'account.followup.level': oldLevels,
    },
  };

  const migrated = migrate(legacyDb);
  assert.equal(migrated.schema_version, SCHEMA_VERSION);
  assert.deepEqual(summarizeCompanyLevels(migrated, 1), EXPECTED_LEVEL_SUMMARY);

  const level15 = read(migrated, 'account.followup.level', 10);
  const level30 = read(migrated, 'account.followup.level', 11);
  assert.equal(level15.display_delay, 15);
  assert.equal(read(migrated, 'mail.template', level15.mail_template_id)?.name, 'Second Reminder');
  assert.equal(level30.display_delay, 30);
  assert.equal(read(migrated, 'mail.template', level30.mail_template_id)?.name, 'Last Reminder');

  // Idempotent on subsequent migrate calls.
  assert.equal(migrate(migrated), migrated);
});

test('migration 107 skips edited follow-up levels and only upgrades untouched companies', () => {
  const base = seed();
  const editedVariants = [
    // Modified message text
    buildLegacyUntouchedLevelPair(1, 1).map((l, i) => (i === 0 ? { ...l, message: 'User customized reminder text' } : l)),
    // Modified delay
    buildLegacyUntouchedLevelPair(1, 1).map((l, i) => (i === 0 ? { ...l, display_delay: 10, delay: 10 } : l)),
    // Enabled SMS
    buildLegacyUntouchedLevelPair(1, 1).map((l, i) => (i === 1 ? { ...l, send_sms: true } : l)),
    // Deleted one level
    [buildLegacyUntouchedLevelPair(1, 1)[0]],
    // Added a third level
    [
      ...buildLegacyUntouchedLevelPair(1, 1),
      {
        id: 3,
        company_id: 1,
        display_delay: 45,
        reminder_timing: 'after',
        delay: 45,
        send_email: true,
        send_sms: false,
        create_activity: false,
        activity_default_responsible_type: 'followup',
        channel: 'email',
        message: 'Extra custom level',
      },
    ],
  ];

  for (const variant of editedVariants) {
    const legacy = {
      ...base,
      schema_version: 105,
      seq: { ...base.seq, 'mail.template': 10, 'account.followup.level': 10 },
      records: {
        ...base.records,
        'mail.template': (base.records['mail.template'] ?? []).filter((t) => t.model !== 'res.partner'),
        'account.followup.level': variant,
      },
    };
    const migrated = migrate(legacy);
    assert.equal(migrated.schema_version, SCHEMA_VERSION);
    assert.deepEqual(migrated.records['account.followup.level'], variant);
    assert.equal(
      (migrated.records['mail.template'] ?? []).filter((t) => t.model === 'res.partner').length,
      0,
      'edited-only database must not gain new follow-up templates',
    );
  }

  // Multi-company: company 1 edited, company 2 untouched -> only company 2 upgraded.
  const multiCompany = {
    ...base,
    schema_version: 105,
    seq: { ...base.seq, 'res.company': 2, 'mail.template': 10, 'account.followup.level': 23 },
    records: {
      ...base.records,
      'res.company': [...base.records['res.company'], { id: 2, name: 'Untouched Co', currency_id: 1 }],
      'mail.template': (base.records['mail.template'] ?? []).filter((t) => t.model !== 'res.partner'),
      'account.followup.level': [
        ...buildLegacyUntouchedLevelPair(1, 20).map((l, i) => (i === 0 ? { ...l, message: 'Custom Co1 message' } : l)),
        ...buildLegacyUntouchedLevelPair(2, 22),
      ],
    },
  };
  const multiMigrated = migrate(multiCompany);
  assert.deepEqual(summarizeCompanyLevels(multiMigrated, 2), EXPECTED_LEVEL_SUMMARY);
  const co1Levels = multiMigrated.records['account.followup.level'].filter((l) => l.company_id === 1);
  assert.equal(co1Levels.length, 2);
  assert.equal(co1Levels[0].message, 'Custom Co1 message');
  assert.equal(co1Levels[0].mail_template_id ?? null, null);
});

test('migration 107 keeps follow-up levels for companies that shared the old unscoped defaults', () => {
  const base = seed();
  // Old seeds stored the two default levels without a company, so every company used them.
  const shared = buildLegacyUntouchedLevelPair(1, 30).map(({ company_id: _c, ...l }) => l);
  const legacy = {
    ...base,
    schema_version: 105,
    seq: { ...base.seq, 'res.company': 2, 'mail.template': 10, 'account.followup.level': 31 },
    records: {
      ...base.records,
      'res.company': [...base.records['res.company'].filter((c) => c.id === 1), { id: 2, name: 'Second Co', currency_id: 1 }],
      'mail.template': (base.records['mail.template'] ?? []).filter((t) => t.model !== 'res.partner'),
      'account.followup.level': shared,
    },
  };
  const migrated = migrate(legacy);
  assert.deepEqual(summarizeCompanyLevels(migrated, 1), EXPECTED_LEVEL_SUMMARY);
  assert.deepEqual(summarizeCompanyLevels(migrated, 2), EXPECTED_LEVEL_SUMMARY);
  const level = followUpLevel(migrated, { oldest: '2026-01-01', company_id: 2 }, '2026-01-20');
  assert.equal(level?.company_id, 2, 'second company still gets its 15-day reminder level');
  assert.equal(level?.display_delay, 15);
});

test('Finding 1: migration 107 preserves custom main-company schedules for branches without levels and keeps empty schedules disabled', () => {
  const base = seed();
  const customMainLevels = [
    {
      id: 40,
      company_id: 1,
      display_delay: 10,
      reminder_timing: 'after',
      delay: 10,
      send_email: true,
      send_sms: false,
      print_letter: false,
      join_invoices: true,
      auto_execute: true,
      create_activity: false,
      activity_default_responsible_type: 'followup',
      channel: 'email',
      message: 'Custom main schedule 10d',
    },
    {
      id: 41,
      company_id: 1,
      display_delay: 25,
      reminder_timing: 'after',
      delay: 25,
      send_email: true,
      send_sms: false,
      print_letter: false,
      join_invoices: true,
      auto_execute: true,
      create_activity: false,
      activity_default_responsible_type: 'followup',
      channel: 'email',
      message: 'Custom main schedule 25d',
    },
  ];
  const branch = createCompany(base, { name: 'Branch Without Levels', parent_id: 1, currency_id: 1 });
  const partner = create(branch.db, 'res.partner', { name: 'Branch Custom Customer', email: 'branch-custom@example.test', customer_rank: 1 });
  const branchInv = makeOverdueInvoice(partner.db, { partnerId: partner.id, companyId: branch.id, dueDate: '2026-01-01', amount: 150 });
  const legacyWithBranch = {
    ...branchInv.db,
    schema_version: 105,
    seq: { ...branchInv.db.seq, 'mail.template': 10, 'account.followup.level': 41 },
    records: {
      ...branchInv.db.records,
      'mail.template': (branchInv.db.records['mail.template'] ?? []).filter((t) => t.model !== 'res.partner'),
      'account.followup.level': customMainLevels,
    },
  };

  const migrated = migrate(legacyWithBranch);
  const branchLevels = migrated.records['account.followup.level'].filter((l) => l.company_id === branch.id).sort((a, b) => a.delay - b.delay);
  assert.deepEqual(branchLevels.map((l) => [l.display_delay, l.message]), [
    [10, 'Custom main schedule 10d'],
    [25, 'Custom main schedule 25d'],
  ]);
  assert.equal((migrated.records['mail.template'] ?? []).filter((t) => t.model === 'res.partner').length, 0);

  const sent = [];
  runFollowUps(migrated, '2026-01-15', (msg) => { sent.push(msg); return { status: 'sent' }; });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Custom main schedule 10d/);

  // A database with no levels at all must not gain levels after upgrade.
  const emptyLegacy = {
    ...base,
    schema_version: 105,
    records: {
      ...base.records,
      'res.company': [...base.records['res.company'].filter((c) => c.id === 1), { id: 2, name: 'Empty Branch', currency_id: 1 }],
      'mail.template': (base.records['mail.template'] ?? []).filter((t) => t.model !== 'res.partner'),
      'account.followup.level': [],
    },
  };
  const migratedEmpty = migrate(emptyLegacy);
  assert.equal((migratedEmpty.records['account.followup.level'] ?? []).length, 0);
});

test('Finding 2: all-company followUps matches company-scoped upcoming invoices and attachments when another company has a longer before-due lead time', () => {
  const base = seed();
  const branch = createCompany(base, { name: 'Long Lead Branch', currency_id: base.records['res.company'][0].currency_id });
  let db = branch.db;
  // Company 1 has a 5-day before-due level; Company 2 has a 30-day before-due level.
  db = {
    ...db,
    records: {
      ...db.records,
      'account.followup.level': [
        {
          id: 901, company_id: 1, display_delay: 5, reminder_timing: 'before', delay: -5,
          send_email: true, join_invoices: true, auto_execute: true, channel: 'email', message: 'Due in 5 days',
        },
        {
          id: 902, company_id: branch.id, display_delay: 30, reminder_timing: 'before', delay: -30,
          send_email: true, join_invoices: true, auto_execute: true, channel: 'email', message: 'Due in 30 days',
        },
      ],
    },
  };
  const partner = create(db, 'res.partner', { name: 'Early Reminder Customer', email: 'early@example.test', customer_rank: 1 });
  const inv3d = makeOverdueInvoice(partner.db, { partnerId: partner.id, companyId: 1, dueDate: '2026-02-04', amount: 100 });
  const inv20d = makeOverdueInvoice(inv3d.db, { partnerId: partner.id, companyId: 1, dueDate: '2026-02-21', amount: 200 });
  db = inv20d.db;

  const at = '2026-02-01';
  const scoped = followUps(db, at, { companyId: 1 }).find((f) => f.partner_id === partner.id);
  const allComp = followUps(db, at).find((f) => f.partner_id === partner.id);
  assert.ok(scoped && allComp);
  assert.deepEqual(allComp.invoices.map((i) => i.id), [inv3d.id]);
  assert.deepEqual(allComp.invoices.map((i) => i.id), scoped.invoices.map((i) => i.id));

  const lvl = followUpLevel(db, scoped, at);
  assert.deepEqual(
    followUpEmail(db, allComp, lvl, read(db, 'res.partner', partner.id)).invoiceIds,
    followUpEmail(db, scoped, lvl, read(db, 'res.partner', partner.id)).invoiceIds,
  );
  const delivered = [];
  runFollowUps(db, at, (msg) => { delivered.push(msg); return { status: 'sent' }; });
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].invoiceIds, [inv3d.id]);
});

test('Finding 3: follow-up templates are company-isolated for restricted accounting users while unrelated templates stay shared', () => {
  const base = seed();
  const branch = createCompany(base, { name: 'Isolated Branch', currency_id: base.records['res.company'][0].currency_id });
  const p1 = create(branch.db, 'res.partner', { name: 'Co1 Customer', email: 'co1@example.test', customer_rank: 1 });
  const p2 = create(p1.db, 'res.partner', { name: 'Co2 Customer', email: 'co2@example.test', customer_rank: 1 });
  let db = makeOverdueInvoice(p2.db, { partnerId: p1.id, companyId: 1, dueDate: '2026-01-01', amount: 100 }).db;
  db = makeOverdueInvoice(db, { partnerId: p2.id, companyId: branch.id, dueDate: '2026-01-01', amount: 200 }).db;

  const co1KindTpl = search(db, 'mail.template').find((t) => t.company_id === 1 && t.code === 'followup_kind_reminder');
  const co2KindTpl = search(db, 'mail.template').find((t) => t.company_id === branch.id && t.code === 'followup_kind_reminder');
  assert.ok(co1KindTpl && co2KindTpl && co1KindTpl.id !== co2KindTpl.id);

  // Restricted user for branch cannot see company 1's template in snapshot and cannot edit it via applyDiff.
  const restricted = lazyRestrictedRecords(db, new Set([branch.id]));
  assert.equal(restricted['mail.template'].some((t) => t.id === co1KindTpl.id), false);
  assert.equal(restricted['mail.template'].some((t) => t.id === co2KindTpl.id), true);
  const sharedInvoiceTpl = search(db, 'mail.template').find((t) => t.model === 'account.move' && t.company_id == null);
  assert.ok(sharedInvoiceTpl, 'unrelated shared mail template exists');
  assert.equal(restricted['mail.template'].some((t) => t.id === sharedInvoiceTpl.id), true, 'unrelated templates remain shared');

  const acctAllowed = writableModelsForApps(['accounting']);
  const forgedCo1Tpl = write(db, 'mail.template', co1KindTpl.id, { subject: 'Hacked Co1' });
  assert.throws(
    () => applyDiff(db, diffDb(db, forgedCo1Tpl), { allowed: acctAllowed, isAdmin: false, companies: new Set([branch.id]) }),
    /No access to this company's mail\.template records/,
  );

  // Branch user cannot un-scope their own company's template or link a level to company 1's template.
  const clearedScope = write(db, 'mail.template', co2KindTpl.id, { company_id: null });
  assert.throws(
    () => applyDiff(db, diffDb(db, clearedScope), { allowed: acctAllowed, isAdmin: false, companies: new Set([branch.id]) }),
    /Company-owned templates cannot be made shared/,
  );
  const branchLvl = search(db, 'account.followup.level').find((l) => l.company_id === branch.id && l.display_delay === 7);
  assert.throws(
    () => write(db, 'account.followup.level', branchLvl.id, { mail_template_id: co1KindTpl.id }),
    /Content Template must belong to this company or be shared/,
  );

  // Editing branch's own template via authorized diff affects only branch reminders, never company 1.
  const editedBranch = write(db, 'mail.template', co2KindTpl.id, { subject: 'Branch Custom {{ object.name }}', body: 'Branch custom body.' });
  const saved = applyDiff(db, diffDb(db, editedBranch), { allowed: acctAllowed, isAdmin: false, companies: new Set([branch.id]) });
  const delivered = [];
  runFollowUps(saved, '2026-01-10', (msg) => { delivered.push(msg); return { status: 'sent' }; });
  const msg1 = delivered.find((m) => m.to === 'co1@example.test');
  const msg2 = delivered.find((m) => m.to === 'co2@example.test');
  assert.equal(msg1.subject, 'Payment reminder for Co1 Customer');
  assert.equal(msg2.subject, 'Branch Custom Co2 Customer');
  assert.match(msg2.text, /^Branch custom body\./);
});

test('Finding 4: migration 107 remaps branch partner level references to the branch migrated level while preserving progress', () => {
  const base = seed();
  const shared = buildLegacyUntouchedLevelPair(1, 30).map(({ company_id: _c, ...l }) => l);
  const partner = create(base, 'res.partner', {
    name: 'Migrated Branch Customer',
    email: 'migrated-branch@example.test',
    followup_lines: [{
      company_id: 2,
      followup_level: 30,
      followup_last_level: 30,
      followup_activity_level: 30,
      followup_level_delay: 15,
      followup_date: '2026-01-20',
      followup_oldest_date: '2026-01-01',
      followup_delivery_state: 'sent',
      followup_delivery_outcome: 'sent',
      followup_channel: 'email',
      followup_next_action_date: '2026-02-04',
    }],
  });
  const legacy = {
    ...partner.db,
    schema_version: 105,
    seq: { ...partner.db.seq, 'res.company': 2, 'mail.template': 10, 'account.followup.level': 31 },
    records: {
      ...partner.db.records,
      'res.company': [...partner.db.records['res.company'].filter((c) => c.id === 1), { id: 2, name: 'Second Co', currency_id: 1 }],
      'mail.template': (partner.db.records['mail.template'] ?? []).filter((t) => t.model !== 'res.partner'),
      'account.followup.level': shared,
    },
  };

  const migrated = migrate(legacy);
  const branch15 = migrated.records['account.followup.level'].find((l) => l.company_id === 2 && l.display_delay === 15);
  assert.ok(branch15 && branch15.id !== 30);
  const prog = partnerFollowUp(read(migrated, 'res.partner', partner.id), 2);
  assert.equal(prog.followup_level, branch15.id);
  assert.equal(prog.followup_last_level, branch15.id);
  assert.equal(prog.followup_activity_level, branch15.id);
  assert.equal(prog.followup_date, '2026-01-20');
  assert.equal(prog.followup_level_delay, 15);
  assert.equal(prog.followup_delivery_state, 'sent');
  assert.equal(prog.followup_next_action_date, '2026-02-04');

  const branchDbView = { ...migrated, settings: { ...migrated.settings, current_company_id: 2 } };
  assert.equal(read(branchDbView, 'res.partner', partner.id).followup_line_id, branch15.id);
});

test('Finding 5: creating res.company directly via ORM, REST API, or sync provisions default follow-up levels and templates', () => {
  const base = seed();

  // 1. Direct ORM create (model form path)
  const ormCreated = create(base, 'res.company', { name: 'ORM Direct Co', currency_id: 1 });
  assert.deepEqual(summarizeCompanyLevels(ormCreated.db, ormCreated.id), EXPECTED_LEVEL_SUMMARY);
  assert.equal(search(ormCreated.db, 'mail.template').filter((t) => t.model === 'res.partner' && t.company_id === ormCreated.id).length, 3);

  // 2. REST API POST /api/v1/res.company
  const apiRes = handleApi({
    method: 'POST',
    path: '/api/v1/res.company',
    query: new URLSearchParams(),
    body: { name: 'REST API Co', currency_id: 1 },
    db: base,
    user: { name: 'Admin', isAdmin: true },
  });
  assert.equal(apiRes.status, 201);
  assert.deepEqual(summarizeCompanyLevels(apiRes.db, apiRes.body.id), EXPECTED_LEVEL_SUMMARY);
  assert.equal(search(apiRes.db, 'mail.template').filter((t) => t.model === 'res.partner' && t.company_id === apiRes.body.id).length, 3);

  // 3. Raw sync applyDiff creating res.company without pre-seeded levels
  const newCompanyId = (base.seq['res.company'] ?? 1) + 1;
  const synced = applyDiff(base, {
    upserts: { 'res.company': [{ id: newCompanyId, name: 'Sync Direct Co', currency_id: 1 }] },
    deletes: {},
  }, { isAdmin: true });
  assert.deepEqual(summarizeCompanyLevels(synced, newCompanyId), EXPECTED_LEVEL_SUMMARY);
  assert.equal(search(synced, 'mail.template').filter((t) => t.model === 'res.partner' && t.company_id === newCompanyId).length, 3);
});

test('Finding 6: reminder notes record rendered content on verified sends, omit unverified template body on manual confirmations, and mail-app draft uses followUpEmail', async () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Note Verification Co', email: 'notes@example.test', phone: '+201001234567', customer_rank: 1 });
  db = makeOverdueInvoice(partner.db, { partnerId: partner.id, dueDate: '2026-01-01', amount: 250 }).db;
  const at = '2026-01-20';

  const newPartnerNote = (beforeDb, afterDb) => afterDb.messages
    .slice(beforeDb.messages.length)
    .find((m) => m.model === 'res.partner' && m.res_id === partner.id)?.body;

  // Manual phone confirmation must NOT claim email template body was sent.
  const afterPhone = logManualFollowUp(db, partner.id, at, { companyId: 1, channel: 'phone' });
  const phoneNote = newPartnerNote(db, afterPhone);
  assert.match(phoneNote, /sent by phone/);
  assert.doesNotMatch(phoneNote, /Our records indicate/);

  // Manual email confirmation without verified server payload must NOT claim template body was sent.
  const afterManualEmail = logManualFollowUp(db, partner.id, at, { companyId: 1, channel: 'email' });
  const manualEmailNote = newPartnerNote(db, afterManualEmail);
  assert.match(manualEmailNote, /sent by email/);
  assert.doesNotMatch(manualEmailNote, /Our records indicate/);

  // Open Reminder in Mail App uses followUpEmail draft in Reports.jsx and openManualFollowUp.
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { FollowUps } = await import('./views/Reports.jsx');
  const html = renderToStaticMarkup(React.createElement('table', null, React.createElement(FollowUps, { db, companyId: 1, period: { to: at } })));
  const mailtoMatch = html.match(/href="(mailto:[^"]+)"/);
  assert.ok(mailtoMatch);
  const mailtoHref = mailtoMatch[1].replace(/&amp;/g, '&');
  assert.ok(mailtoHref.includes(encodeURIComponent('Second payment reminder for Note Verification Co')));
  assert.ok(mailtoHref.includes(encodeURIComponent('Our records indicate')));

  const opened = openManualFollowUp(db, partner.id, at, { companyId: 1 });
  assert.match(newPartnerNote(db, opened), /Our records indicate/);

  // Server send (sendFollowUp) and automatic run (runFollowUps) DO record the actual template content.
  const serverRes = await sendFollowUp(
    { smtpHost: 'localhost' },
    db,
    { name: 'Admin', isAdmin: true },
    { partnerId: partner.id, companyId: 1, at },
    async () => {},
  );
  assert.match(newPartnerNote(db, serverRes.db), /Our records indicate/);

  const autoRes = runFollowUps(db, at, () => ({ status: 'sent' }));
  assert.match(newPartnerNote(db, autoRes), /Our records indicate/);
});

test('Finding 7: Arabic contacts receive Arabic follow-up subjects and bodies with English fallback', async () => {
  const mailTplFields = models['mail.template'].fields;
  assert.equal(mailTplFields.subject_ar.hideWhen({ model: 'res.partner' }), false);
  assert.equal(mailTplFields.body_ar.hideWhen({ model: 'res.partner' }), false);

  let db = seed();
  const arPartner = create(db, 'res.partner', { name: 'شركة النيل', email: 'nile@example.test', lang: 'ar', customer_rank: 1 });
  const enPartner = create(arPartner.db, 'res.partner', { name: 'Nile Co', email: 'nile-en@example.test', lang: 'en', customer_rank: 1 });
  db = makeOverdueInvoice(enPartner.db, { partnerId: arPartner.id, dueDate: '2026-01-10', amount: 300 }).db;
  db = makeOverdueInvoice(db, { partnerId: enPartner.id, dueDate: '2026-01-10', amount: 300 }).db;

  const at = '2026-01-18'; // 8 days overdue -> Kind Reminder
  const arLetter = followUpLetter(db, arPartner.id, 1, at);
  assert.equal(arLetter.subject, 'تذكير بالدفع لـ شركة النيل');
  assert.match(arLetter.message, /^عزيزي شركة النيل،/);

  const enLetter = followUpLetter(db, enPartner.id, 1, at);
  assert.equal(enLetter.subject, 'Payment reminder for Nile Co');
  assert.match(enLetter.message, /^Dear Nile Co,/);

  const delivered = [];
  await processFollowUps(db, [arPartner.id, enPartner.id], {
    companyId: 1,
    at,
    deliverEmail: (msg) => { delivered.push(msg); return { status: 'sent' }; },
  });
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].subject, 'تذكير بالدفع لـ شركة النيل');
  assert.match(delivered[0].text, /^عزيزي شركة النيل،/);
  assert.equal(delivered[1].subject, 'Payment reminder for Nile Co');

  // Empty Arabic variant falls back to English.
  const clearedArDb = write(db, 'mail.template', arLetter.level.mail_template_id, { subject_ar: '', body_ar: '' });
  const fallbackLetter = followUpLetter(clearedArDb, arPartner.id, 1, at);
  assert.equal(fallbackLetter.subject, 'Payment reminder for شركة النيل');
  assert.match(fallbackLetter.message, /^Dear شركة النيل,/);
});

test('Finding 8: account.followup.level hides inline Email Message while a Content Template is linked', () => {
  const db = seed();
  const defaultLevel = search(db, 'account.followup.level').find((l) => l.company_id === 1 && l.display_delay === 7);
  const msgField = models['account.followup.level'].fields.message;
  assert.equal(Boolean(msgField.hideWhen(defaultLevel)), true);
  assert.equal(Boolean(msgField.hideWhen({ ...defaultLevel, mail_template_id: null })), false);
  assert.equal(Boolean(msgField.hideWhen({ ...defaultLevel, send_email: false, mail_template_id: null })), true);
});
