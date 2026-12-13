import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { translate } from './i18n.js';
import { postMove } from './models/accounting.js';
import { createCompany } from './models/company.js';
import {
  followUpEmail,
  followUpLevel,
  followUpLetter,
  followUps,
  processFollowUps,
  runFollowUps,
} from './models/finance.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';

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
  assert.equal(
    search(branch.db, 'mail.template').filter((t) => t.model === 'res.partner').length,
    3,
    'follow-up templates are reused rather than duplicated across companies',
  );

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

test('migration 106 upgrades an untouched 2-level database and preserves partner level references', () => {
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

test('migration 106 skips edited follow-up levels and only upgrades untouched companies', () => {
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

test('migration 106 keeps follow-up levels for companies that shared the old unscoped defaults', () => {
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
