import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seed } from '../src/seed.js';
import { read, write } from '../src/orm.js';
import { currentActor } from '../src/models/actor.js';
import { handleApi } from './api.js';

// Odoo stock product.template responsible_id defaults to the creating user (env.uid). The server never sets a
// process-wide actor, so the REST create passes the authenticated caller's login for its own request (Qodo, PR #472).
const post = (db, user, body) => handleApi({ db, method: 'POST', path: '/api/v1/product', query: new URLSearchParams(), body, user });

test('a product created through the API gets the authenticated caller as Responsible', () => {
  const db = write(write(seed(), 'hr.employee', 2, { user_login: 'mona' }), 'hr.employee', 3, { user_login: 'omar' });
  const mona = { name: 'Mona', login: 'mona', isAdmin: true };
  const omar = { name: 'Omar', login: 'omar', isAdmin: true };
  const first = post(db, mona, { name: 'Milk', type: 'goods' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.responsible_id, 2);
  assert.equal(read(first.db, 'product', first.body.id).responsible_id, 2);
  // Each request is its own creator: nothing is left behind for the next caller or for the process.
  const second = post(first.db, omar, { name: 'Cheese', type: 'goods' });
  assert.equal(second.body.responsible_id, 3);
  assert.equal(currentActor(), null);
  // An explicit Responsible, or an explicit none, is kept.
  assert.equal(post(db, mona, { name: 'Butter', type: 'goods', responsible_id: 3 }).body.responsible_id, 3);
  assert.equal(post(db, mona, { name: 'Eggs', type: 'goods', responsible_id: null }).body.responsible_id ?? null, null);
  // A caller with no linked employee leaves it empty (the expiry alert then goes to the administrator, as in Odoo).
  const nobody = post(db, { name: 'Bot', login: 'bot', isAdmin: true }, { name: 'Honey', type: 'goods' });
  assert.equal(nobody.status, 201);
  assert.equal(nobody.body.responsible_id ?? null, null);
});
