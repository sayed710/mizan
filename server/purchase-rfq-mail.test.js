import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { create, read, write } from '../src/orm.js';
import { seed } from '../src/seed.js';
import { sendDocument } from './mail.js';

/** Minimal SMTP server accepting every message; collects the message lines it received. */
function fakeSmtp() {
  const seen = [];
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.write('220 fake\r\n');
    let inData = false;
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString();
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) { if (line === '.') { inData = false; s.write('250 queued\r\n'); } else seen.push(line); continue; }
        if (line.startsWith('EHLO')) s.write('250 fake\r\n');
        else if (line.startsWith('MAIL') || line.startsWith('RCPT')) s.write('250 ok\r\n');
        else if (line === 'DATA') { inData = true; s.write('354 go\r\n'); } else if (line === 'QUIT') { s.write('221 bye\r\n'); s.end(); }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, cfg: { host: '127.0.0.1', port: server.address().port, from: 'erp@mizan.example' } })));
}

const admin = { name: 'Admin', isAdmin: true };
const lineText = (seen) => seen.filter((l) => l.startsWith('- Desk lamp'));

/** A vendor with an email, a lamp priced 9 XTS by that vendor, and an RFQ (state `state`) whose lamp line is pending at 7. */
function pendingRfq(state) {
  let db = seed();
  const vendor = create(db, 'res.partner', { name: 'Lamp Vendor', email: 'vendor@example.com' });
  const lamp = create(vendor.db, 'product', { name: 'Desk lamp', type: 'goods', purchase_method: 'receive', cost: 40 });
  const xts = create(lamp.db, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [] });
  db = create(xts.db, 'product.supplierinfo', { partner_id: vendor.id, product_id: lamp.id, price: 9, min_qty: 1, currency_id: xts.id }).db;
  const rfq = create(db, 'purchase.order', { partner_id: vendor.id, date_order: '2026-12-01', state, order_line: [{ product_id: lamp.id, qty: 2, price_unit: 7, technical_price_unit: 7, price_pending: true, tax: 0 }] });
  return { db: rfq.db, id: rfq.id, xts: xts.id };
}

for (const state of ['draft', 'sent']) {
  test(`emailing an RFQ (${state}) reprices its pending lines first: refused while the rate is missing, then sent with the stored price`, async () => {
    const { server, seen, cfg } = await fakeSmtp();
    try {
      let { db, id, xts } = pendingRfq(state);
      const refused = await sendDocument(cfg, db, admin, { model: 'purchase.order', id });
      assert.deepEqual([refused.status, refused.body.error], [400, 'No XTS exchange rate is configured']);
      assert.equal(seen.length, 0, 'nothing is delivered');

      db = write(db, 'res.currency', xts, { rate_ids: [{ date: '2026-01-01', rate: 2 }] });
      const out = await sendDocument(cfg, db, admin, { model: 'purchase.order', id });
      assert.equal(out.status, 200);
      const [line] = read(out.db, 'purchase.order', id).order_line;
      assert.deepEqual([read(out.db, 'purchase.order', id).state, line.price_unit, line.price_pending], ['sent', 4.5, undefined]);
      const delivered = lineText(seen);
      assert.equal(delivered.length, 1);
      assert.match(delivered[0], /×2\s+\S*4\.50/, 'the vendor reads the stored price');
      assert.doesNotMatch(delivered[0], /7\.00/, 'not the out-of-date one');
    } finally {
      server.close();
    }
  });
}
