import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { postMove, registerPayment } from './models/accounting.js';
import { seed } from './seed.js';

const BLOCKED = /transition account still holds unpaid cash basis tax/;

function cashBasisInvoice() {
  let db = seed();
  const tax = search(db, 'account.tax').find((t) => t.tax_exigibility === 'on_payment' && t.type_tax_use === 'sale' && (t.company_id ?? 1) === 1);
  const spare = create(db, 'account.account', { name: 'New Transition', code: '251199', account_type: 'liability_current', company_id: 1 });
  db = spare.db;
  const line = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Service', qty: 1, price_unit: 1000, tax_ids: [tax.id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 },
  );
  const inv = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_date: '2026-12-01', date: '2026-12-01', company_id: 1, invoice_line_ids: [line] });
  db = postMove(inv.db, inv.id);
  return { db, tax, spare: spare.id, invoice: inv.id };
}

test('a cash basis tax keeps its transition account while unpaid tax sits on it', () => {
  const { db, tax, spare } = cashBasisInvoice();
  assert.throws(() => write(db, 'account.tax', tax.id, { cash_basis_transition_account_id: spare }), BLOCKED);
});

test('once the invoice is paid its transition account is clear and can change', () => {
  const { db: posted, tax, spare, invoice } = cashBasisInvoice();
  const bank = search(posted, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const paid = registerPayment(posted, read(posted, 'account.move', invoice), { amount: '1140', date: '2026-12-05', journal_id: bank.id });
  const db = paid.db ?? paid;
  const changed = write(db, 'account.tax', tax.id, { cash_basis_transition_account_id: spare });
  assert.equal(read(changed, 'account.tax', tax.id).cash_basis_transition_account_id, spare);
});
