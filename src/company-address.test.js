import test from 'node:test';
import assert from 'node:assert/strict';

import { seed } from './seed.js';
import { create, read, write } from './orm.js';

function setup() {
  const db = seed();
  const egp = db.records['res.currency'].find((c) => c.name === 'EGP');
  const country = (code) => db.records['res.country'].find((c) => c.code === code);
  const stateOf = (code) => db.records['res.country.state'].find((s) => s.country_id === country(code).id);
  return { db, egp, eg: country('EG'), sa: country('SA'), egState: stateOf('EG'), saState: stateOf('SA') };
}

test('company country_id change re-checks tax unit country compatibility', () => {
  const { db: base, egp, eg, sa } = setup();
  const c1 = create(base, 'res.company', { name: 'Unit EG 1', country_id: eg.id, currency_id: egp.id });
  const c2 = create(c1.db, 'res.company', { name: 'Unit EG 2', country_id: eg.id, currency_id: egp.id });
  const unit = create(c2.db, 'account.tax.unit', { name: 'EG Unit', country_id: eg.id, main_company_id: c1.id, company_ids: [c1.id, c2.id] });
  assert.throws(() => write(unit.db, 'res.company', c2.id, { country_id: sa.id }), /All companies in a tax unit must have the same country/);
  // A company outside any tax unit can still move country.
  const lone = create(unit.db, 'res.company', { name: 'Lone EG', country_id: eg.id, currency_id: egp.id });
  const moved = write(lone.db, 'res.company', lone.id, { country_id: sa.id });
  assert.equal(read(moved, 'res.company', lone.id).country_id, sa.id);
});

test('company address rejects nonexistent countries and states', () => {
  const { db: base, egp, eg, egState } = setup();
  const c = create(base, 'res.company', { name: 'Addr Co', country_id: eg.id, state_id: egState.id, currency_id: egp.id });
  assert.throws(() => write(c.db, 'res.company', c.id, { country_id: 999999 }), /Selected country does not exist/);
  assert.throws(() => write(c.db, 'res.company', c.id, { state_id: 999999 }), /Selected state does not exist/);
  assert.throws(() => create(base, 'res.company', { name: 'Bad Country Co', country_id: 999999, currency_id: egp.id }), /Selected country does not exist/);
  assert.throws(() => create(base, 'res.company', { name: 'Bad State Co', country_id: eg.id, state_id: 999999, currency_id: egp.id }), /Selected state does not exist/);
});

test('company address rejects a state of another country when both are given', () => {
  const { db: base, egp, eg, sa, egState, saState } = setup();
  assert.throws(() => create(base, 'res.company', { name: 'Mixed Co', country_id: eg.id, state_id: saState.id, currency_id: egp.id }), /Select a state belonging to the selected country/);
  const c = create(base, 'res.company', { name: 'Addr Co', country_id: eg.id, state_id: egState.id, currency_id: egp.id });
  assert.throws(() => write(c.db, 'res.company', c.id, { country_id: sa.id, state_id: egState.id }), /Select a state belonging to the selected country/);
});

test('changing only the company country clears a state of the old country (Odoo partner onchange)', () => {
  const { db: base, egp, eg, sa, egState } = setup();
  const c = create(base, 'res.company', { name: 'Addr Co', country_id: eg.id, state_id: egState.id, currency_id: egp.id });
  const moved = read(write(c.db, 'res.company', c.id, { country_id: sa.id }), 'res.company', c.id);
  assert.equal(moved.country_id, sa.id);
  assert.equal(moved.state_id, null);
  const cleared = read(write(c.db, 'res.company', c.id, { country_id: null }), 'res.company', c.id);
  assert.equal(cleared.state_id, null);
  // Keeping the same country keeps the state.
  const same = read(write(c.db, 'res.company', c.id, { country_id: eg.id, name: 'Addr Co 2' }), 'res.company', c.id);
  assert.equal(same.state_id, egState.id);
});

test('choosing only a company state sets its country (Odoo res.company._onchange_state)', () => {
  const { db: base, egp, eg, saState } = setup();
  const c = create(base, 'res.company', { name: 'Addr Co', country_id: eg.id, currency_id: egp.id });
  const after = read(write(c.db, 'res.company', c.id, { state_id: saState.id }), 'res.company', c.id);
  assert.equal(after.state_id, saState.id);
  assert.equal(after.country_id, saState.country_id);
});

test('a state-only change that moves the country is checked against the tax unit', () => {
  const { db: base, egp, eg, saState } = setup();
  const c1 = create(base, 'res.company', { name: 'Unit EG 1', country_id: eg.id, currency_id: egp.id });
  const c2 = create(c1.db, 'res.company', { name: 'Unit EG 2', country_id: eg.id, currency_id: egp.id });
  const unit = create(c2.db, 'account.tax.unit', { name: 'EG Unit', country_id: eg.id, main_company_id: c1.id, company_ids: [c1.id, c2.id] });
  assert.throws(() => write(unit.db, 'res.company', c2.id, { state_id: saState.id }), /All companies in a tax unit must have the same country/);
});
