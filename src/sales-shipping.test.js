import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, search } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';

const clerk = { isAdmin: false, author: 'Clerk' };
const boss = { isAdmin: true, author: 'Admin' };
// What a modified client sends: the write made without any guard, replayed by the server.
const forge = (db, model, id, vals) => diffDb(db, { ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...vals } : r)) } });
const carrier = (db, name) => search(db, 'delivery.carrier').find((c) => c.name === name);

test('only administrators point the carrier rate API', () => {
  const db = seed();
  const api = carrier(db, 'Aramex Express').id;
  const fixed = carrier(db, 'Standard Delivery').id;
  for (const [id, vals] of [[api, { api_url: 'https://attacker.example' }], [fixed, { delivery_type: 'api' }], [fixed, { api_url: 'https://attacker.example' }]]) {
    assert.throws(() => applyDiff(db, forge(db, 'delivery.carrier', id, vals), clerk), /Only administrators can set up a carrier API/);
    assert.ok(applyDiff(db, forge(db, 'delivery.carrier', id, vals), boss));
  }
  const added = create(db, 'delivery.carrier', { name: 'Mine', delivery_type: 'api', api_url: 'https://attacker.example' }).db;
  assert.throws(() => applyDiff(db, diffDb(db, added), clerk), /Only administrators can set up a carrier API/);
  // Other fields stay editable.
  assert.ok(applyDiff(db, forge(db, 'delivery.carrier', fixed, { fixed_price: 30 }), clerk));
});

test('only administrators set the marketplace feed URL', () => {
  const made = create(seed(), 'marketplace.connector', { name: 'Feed', feed_url: 'https://feed.example' });
  const { db, id } = made;
  assert.throws(() => applyDiff(db, forge(db, 'marketplace.connector', id, { feed_url: 'https://attacker.example' }), clerk), /Only administrators can set the orders feed URL/);
  assert.ok(applyDiff(db, forge(db, 'marketplace.connector', id, { feed_url: 'https://other.example' }), boss));
  const added = create(db, 'marketplace.connector', { name: 'Mine', feed_url: 'https://attacker.example' }).db;
  assert.throws(() => applyDiff(db, diffDb(db, added), clerk), /Only administrators can set the orders feed URL/);
  assert.ok(applyDiff(db, forge(db, 'marketplace.connector', id, { name: 'Renamed' }), clerk));
});
