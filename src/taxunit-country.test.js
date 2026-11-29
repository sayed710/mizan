import test from 'node:test';
import assert from 'node:assert/strict';

import { seed } from './seed.js';
import { create, read, write } from './orm.js';
import { models } from './models/index.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { importCsvRows } from './csv.js';

function createCompany(db, vals) {
  const res = create(db, 'res.company', vals);
  return { db: res.db, id: res.id, record: read(res.db, 'res.company', res.id) };
}

function setupDb() {
  let db = seed();
  const egp = (db.records['res.currency'] ?? []).find((c) => c.name === 'EGP');
  const aed = (db.records['res.currency'] ?? []).find((c) => c.name === 'AED');
  const eg = (db.records['res.country'] ?? []).find((c) => c.code === 'EG');
  const ae = (db.records['res.country'] ?? []).find((c) => c.code === 'AE');

  let r;
  r = createCompany(db, { name: 'Main EG', country: 'EG', currency_id: egp.id });
  db = r.db;
  const c1 = r.record;

  r = createCompany(db, { name: 'Branch Egypt', country: 'Egypt', currency_id: egp.id });
  db = r.db;
  const c2 = r.record;

  r = createCompany(db, { name: 'Branch UAE', country: 'UAE', currency_id: aed.id });
  db = r.db;
  const c3 = r.record;

  r = createCompany(db, { name: 'Branch UAE 2', country: 'AE', currency_id: aed.id });
  db = r.db;
  const c4 = r.record;

  r = createCompany(db, { name: 'Historic 1', country: 'Atlantis', currency_id: egp.id });
  db = r.db;
  const h1 = r.record;

  r = createCompany(db, { name: 'Historic 2', country: 'atlantis', currency_id: egp.id });
  db = r.db;
  const h2 = r.record;

  return { db, eg, ae, c1, c2, c3, c4, h1, h2 };
}

test('tax unit country_id syncs legacy country and matches member codes/names/aliases', () => {
  const { db: base, eg, c1, c2 } = setupDb();
  const res = create(base, 'account.tax.unit', {
    name: 'EG Unit',
    country_id: eg.id,
    country: 'Conflicting Legacy',
    main_company_id: c1.id,
    company_ids: [c1.id, c2.id],
  });
  const unit = read(res.db, 'account.tax.unit', res.id);
  assert.equal(unit.country_id, eg.id);
  assert.equal(unit.country, eg.name);
  assert.equal(models['account.tax.unit'].fields.country.hidden, true);
  assert.ok(models['account.tax.unit'].list.includes('country'));
});

test('older client sending only country resolves country_id and rejects invalid country_id', () => {
  const { eg, ae, c3, c4, h1, h2 } = setupDb();
  const { db: baseWithEg, id: unitId } = (() => {
    const { db, c1, c2 } = setupDb();
    return create(db, 'account.tax.unit', {
      name: 'Legacy EG Unit',
      country: 'eg',
      main_company_id: c1.id,
      company_ids: [c1.id, c2.id],
    });
  })();
  const created = read(baseWithEg, 'account.tax.unit', unitId);
  assert.equal(created.country_id, eg.id);

  const dbHistoric = write(baseWithEg, 'account.tax.unit', unitId, {
    country: 'Atlantis',
    main_company_id: h1.id,
    company_ids: [h1.id, h2.id],
  });
  const updatedHistoric = read(dbHistoric, 'account.tax.unit', unitId);
  assert.equal(updatedHistoric.country_id, null);
  assert.equal(updatedHistoric.country, 'Atlantis');
  assert.equal(updatedHistoric.legacy_country, 'Atlantis');
  assert.equal(models['account.tax.unit'].fields.legacy_country.hideWhen(updatedHistoric), false);

  assert.throws(
    () => write(dbHistoric, 'account.tax.unit', unitId, { country_id: 999999 }),
    /Selected country does not exist/,
  );

  assert.throws(
    () =>
      write(dbHistoric, 'account.tax.unit', unitId, {
        country: 'UAE',
        main_company_id: h1.id,
        company_ids: [h1.id, h2.id],
      }),
    /All companies in a tax unit must have the same country/,
  );

  const dbUae = write(dbHistoric, 'account.tax.unit', unitId, {
    country: 'UAE',
    main_company_id: c3.id,
    company_ids: [c3.id, c4.id],
  });
  const updatedUae = read(dbUae, 'account.tax.unit', unitId);
  assert.equal(updatedUae.country_id, ae.id);
  assert.equal(models['account.tax.unit'].fields.legacy_country.hideWhen(updatedUae), true);
});

// ---------------------------------------------------------------------------
// Migration tests: migrateTaxUnitCountryReference (version 85)
// ---------------------------------------------------------------------------

test('migrate resolves alias/name country text into country_id on tax units at schema_version 84', () => {
  const base = seed();
  const ae = (base.records['res.country'] ?? []).find((c) => c.code === 'AE');
  assert.ok(ae, 'AE country must exist in seed');

  // Build a pre-migration snapshot: schema_version 84, raw account.tax.unit rows
  // with a resolvable alias ("UAE") and no country_id yet.
  const preDb = {
    ...base,
    schema_version: 84,
    records: {
      ...base.records,
      'account.tax.unit': [
        { id: 1, name: 'UAE Alias Unit', country: 'UAE', country_id: null, main_company_id: 1, company_ids: [1] },
      ],
    },
  };

  const migrated = migrate(preDb, SCHEMA_VERSION);

  const unit = (migrated.records['account.tax.unit'] ?? []).find((u) => u.id === 1);
  assert.ok(unit, 'unit must survive migration');
  assert.equal(unit.country_id, ae.id, 'alias "UAE" must resolve to AE country_id');
  assert.equal(migrated.schema_version, SCHEMA_VERSION);
});

test('migrate leaves unknown country text intact (no country_id set)', () => {
  const base = seed();

  const preDb = {
    ...base,
    schema_version: 84,
    records: {
      ...base.records,
      'account.tax.unit': [
        { id: 2, name: 'Mystery Unit', country: 'Atlantis', country_id: null, main_company_id: 1, company_ids: [1] },
      ],
    },
  };

  const migrated = migrate(preDb, SCHEMA_VERSION);

  const unit = (migrated.records['account.tax.unit'] ?? []).find((u) => u.id === 2);
  assert.ok(unit, 'unit must survive migration');
  assert.equal(unit.country_id, null, 'unknown country text must not set country_id');
  assert.equal(unit.country, 'Atlantis', 'unknown country text must be preserved verbatim');
});

test('migrate preserves already-set country_id even when legacy country text conflicts', () => {
  const base = seed();
  const ae = (base.records['res.country'] ?? []).find((c) => c.code === 'AE');
  const eg = (base.records['res.country'] ?? []).find((c) => c.code === 'EG');
  assert.ok(ae && eg, 'AE and EG countries must exist in seed');

  // country_id already points to AE; country text says Egypt — migration must not overwrite.
  const preDb = {
    ...base,
    schema_version: 84,
    records: {
      ...base.records,
      'account.tax.unit': [
        { id: 3, name: 'Conflict Unit', country: 'Egypt', country_id: ae.id, main_company_id: 1, company_ids: [1] },
      ],
    },
  };

  const migrated = migrate(preDb, SCHEMA_VERSION);

  const unit = (migrated.records['account.tax.unit'] ?? []).find((u) => u.id === 3);
  assert.ok(unit, 'unit must survive migration');
  assert.equal(unit.country_id, ae.id, 'pre-existing country_id must be preserved');
});

test('migrate does not mutate the input database object', () => {
  const base = seed();

  const preDb = {
    ...base,
    schema_version: 84,
    records: {
      ...base.records,
      'account.tax.unit': [
        { id: 4, name: 'Immutable Unit', country: 'UAE', country_id: null, main_company_id: 1, company_ids: [1] },
      ],
    },
  };

  const originalUnit = preDb.records['account.tax.unit'][0];
  migrate(preDb, SCHEMA_VERSION);

  // Input row must be unchanged
  assert.equal(originalUnit.country_id, null, 'input row country_id must not be mutated');
  assert.equal(preDb.schema_version, 84, 'input schema_version must not be mutated');
});

test('migrate called twice on the same pre-migration db produces equal results', () => {
  const base = seed();

  const preDb = {
    ...base,
    schema_version: 84,
    records: {
      ...base.records,
      'account.tax.unit': [
        { id: 5, name: 'Idempotent Unit', country: 'UAE', country_id: null, main_company_id: 1, company_ids: [1] },
        { id: 6, name: 'Unknown Idem', country: 'Atlantis', country_id: null, main_company_id: 1, company_ids: [1] },
      ],
    },
  };

  const first = migrate(preDb, SCHEMA_VERSION);
  const second = migrate(preDb, SCHEMA_VERSION);

  assert.deepEqual(
    first.records['account.tax.unit'],
    second.records['account.tax.unit'],
    'repeated migrate calls must produce identical unit records',
  );
  assert.equal(first.schema_version, second.schema_version);
});

test('importCsvRows creates tax unit rows with resolved country_id from country name', () => {
  const { db, eg, c1, c2 } = setupDb();
  const defaults = { main_company_id: c1.id, company_ids: [c1.id, c2.id] };

  const result = importCsvRows(db, 'account.tax.unit', defaults, [
    ['Name', 'Country'],
    ['Imported Country', eg.name],
  ]);

  assert.ok(!result.errors || result.errors.length === 0, 'expected no import errors');

  const rows = result.db.records['account.tax.unit'] ?? [];
  const imported = rows.find((r) => r.name === 'Imported Country');
  assert.ok(imported, 'imported row must exist');
  assert.equal(imported.country_id, eg.id, 'country_id must match Egypt numeric id');
  assert.equal(imported.country, eg.name, 'readable country must match Egypt name');

  const result2 = importCsvRows(db, 'account.tax.unit', defaults, [
    ['Name', 'country_id'],
    ['Imported ID', String(eg.id)],
  ]);

  assert.ok(!result2.errors || result2.errors.length === 0, 'expected no import errors for country_id column');

  const rows2 = result2.db.records['account.tax.unit'] ?? [];
  const imported2 = rows2.find((r) => r.name === 'Imported ID');
  assert.ok(imported2, 'imported row with country_id column must exist');
  assert.equal(imported2.country_id, eg.id, 'country_id must match Egypt numeric id when imported by id');
  assert.equal(imported2.country, eg.name, 'readable country must match Egypt name when imported by id');
});
