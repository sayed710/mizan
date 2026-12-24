// MOD-008: a record the form shows as locked (form.lockedWhen) stays locked on the server, not only in the form.
// For non-admin users, the editable fields of a locked record cannot change; workflow fields (status, links and
// amounts that buttons set, which the form shows read-only or not at all) still can.
import { isVerifiedReopenBoard } from './assets.js';
import { isCompanylessBudget } from './analyticplus.js';
import { linesAddedByBill } from './purchase-links.js';
import { isDoneCorrection } from './picking-correct-done.js';
import { linesAddedByDelivery } from './sales.js';

const groupFields = (items = []) => items.flatMap((item) => {
  if (typeof item === 'string') return [item];
  if (item && Array.isArray(item.fields)) return item.fields;
  if (item && typeof item.field === 'string') return [item.field];
  return [];
});

/** Fields a user can type into on the form: its title, groups and tabs, minus read-only, computed and hidden ones. */
export function editableFields(model, record = {}, db) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const groups = typeof model.form?.groups === 'function' ? model.form.groups(record, db) : model.form?.groups;
  const tabs = typeof model.form?.tabs === 'function' ? model.form.tabs(record, db) : model.form?.tabs;
  const tabFields = (t) => [
    ...groupFields(list(t?.fields)),
    ...list(t?.groups).flatMap((g) => groupFields(Array.isArray(g) ? g : list(g?.fields))),
    ...groupFields(list(t?.aside)),
  ];
  const listed = [
    model.form?.title,
    ...list(groups).flatMap((g) => groupFields(Array.isArray(g) ? g : list(g?.fields))),
    ...list(tabs).flatMap(tabFields),
  ].filter((f) => typeof f === 'string');
  return [...new Set(listed)].filter((name) => {
    const f = model.fields?.[name];
    return f && typed(f, record, db) && !['state', 'stage', 'stage_id'].includes(name) && name !== model.form.statusbar;
  });
}

const typed = (f, record, db) => !(typeof f.readonly === 'function' ? f.readonly(record, db) : f.readonly) && !f.compute && !f.hidden;

/** A field's user-entered content: for lines, only their editable columns (buttons maintain the others, e.g. qty_invoiced). */
function content(field, value) {
  if (field.type !== 'one2many' || !Array.isArray(value) || !field.fields) return value ?? null;
  const columns = Object.entries(field.fields).filter(([, f]) => typed(f)).map(([k]) => k);
  return value.map((line) => Object.fromEntries(columns.map((k) => [k, line?.[k] ?? null])));
}

const same = (field, a, b) => JSON.stringify(content(field, a)) === JSON.stringify(content(field, b));

// Fields that workflow buttons fill in on records the form already shows as locked.
const MAINTAINED = {
  'hr.expense.sheet': ['accounting_date', 'manager_id'], // set when the report is approved and posted
  'sign.request': ['field_values'], // populated by the signer workflow; request configuration stays locked
  'documents.document': ['locked_by'], // Lock / Unlock
  'mailing.mailing': ['ab_testing_winner_selection'], // the A/B winner is chosen after sending
  'account.move': ['ref', 'to_check'], // the reference and the review flag stay editable on posted entries
  'account.payment': ['memo'], // memo stays editable on posted payments
  'account.batch.payment': ['replacement_date', 'replacement_identifier', 'replacement_sequence', 'replacement_sepa_file'],
  'account.bank.statement.line': ['move_id', 'payment_id'], // validated unreconciliation clears the matched links
  'account.asset': ['depreciation_ids'], // Set to Running may rebuild missing pending lines when reopening
  'account.budget': ['company_id'], // assigning a valid company to an existing companyless locked budget
};

export function withLocks(models) {
  return Object.fromEntries(Object.entries(models).map(([name, model]) => {
    const locked = model.form?.lockedWhen;
    if (!locked) return [name, model];
    return [name, {
      ...model,
      guard: (db, before, r, ctx, vals) => {
        // The model's own rule speaks first (it gives the more specific message, e.g. "Reopen the fiscal year…").
        const own = model.guard?.(db, before, r, ctx, vals);
        if (own) return own;
        // Enforced for non-admin users on the server (applyDiff passes ctx); administrators may correct records.
        if (ctx?.isAdmin !== false || !before || !locked(before, db)) return null;
        const isReopeningAsset = name === 'account.asset'
          && before.state === 'close'
          && ['open', 'paused'].includes(r.state)
          && isVerifiedReopenBoard(before, r, db);
        const isCompanylessBudgetRecord = name === 'account.budget' && isCompanylessBudget(db, before);
        const maintained = (name === 'sign.request' && before.state !== 'sent')
          || (name === 'hr.expense.sheet' && before.state === r.state)
          || (name === 'account.asset' && !isReopeningAsset)
          || (name === 'account.budget' && !isCompanylessBudgetRecord)
          ? [] : MAINTAINED[name] ?? [];
        const isInvoiceReset = name === 'account.move'
          && before.state === 'posted' && r.state === 'draft'
          && ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(before.move_type)
          && (r.line_ids ?? []).length === 0;
        // A field the form leaves editable on the locked record (form.unlockedFields) is not refused here either.
        const unlocked = typeof model.form.unlockedFields === 'function' ? model.form.unlockedFields(before, db) ?? [] : model.form.unlockedFields ?? [];
        // Deleting a purchase agreement sets its quotations' link to null (Odoo: requisition_id has no ondelete), confirmed
        // and cancelled ones included; that clear is accepted on a locked quotation only when this same save deletes the
        // agreement it pointed at (the delete itself is still checked: company, state, rights). The agreement must exist in
        // the stored database: asking to delete an id that is already gone deletes nothing, so it cannot clear a stale link.
        const deletedAgreements = ctx?.deleting?.['purchase.requisition'];
        const isAgreementUnlink = name === 'purchase.order' && before.requisition_id != null && (r.requisition_id ?? null) === null
          && Array.isArray(deletedAgreements) && deletedAgreements.includes(before.requisition_id)
          && (ctx?.originalDb?.records?.['purchase.requisition'] ?? []).some((x) => x.id === before.requisition_id);
        const fields = editableFields(model, before, db).filter((f) => !maintained.includes(f) && !unlocked.includes(f)
          && !(name === 'account.move' && f === 'line_ids' && (ctx?.verifiedBankRewrite || isInvoiceReset))
          && !(name === 'stock.picking' && f === 'move_ids' && isDoneCorrection(db, before, r, ctx))
          && !(isAgreementUnlink && f === 'requisition_id')
          // Set to Quotation clears a cancelled order's signature (sale-order-control.js checks that it is cleared).
          && !(name === 'sale.order' && f === 'signature' && before.state === 'cancel' && r.state === 'draft'));
        // A vendor bill added to an unlocked confirmed order appends its lines (purchase-bill-link.js): the approved ones
        // before them still may not change.
        // A confirmed sales order likewise gains the lines of products its deliveries added (sales.js).
        const appended = (name === 'purchase.order' && linesAddedByBill(db, before, r))
          || (name === 'sale.order' && before.state === 'sale' && linesAddedByDelivery(db, before, r));
        const proposed = appended ? { ...r, order_line: r.order_line.slice(0, before.order_line?.length ?? 0) } : r;
        const changed = fields.filter((f) => !same(model.fields[f], before[f], proposed[f]));
        if (name === 'sign.request' && before.state !== 'sent') {
          for (const f of ['signature', 'sign_date', 'signer_ids', 'field_values']) {
            if (JSON.stringify(before[f] ?? null) !== JSON.stringify(r[f] ?? null) && !changed.includes(f)) changed.push(f);
          }
        }
        return changed.length ? `This record is locked: ${changed.map((f) => model.fields[f].label ?? f).join(', ')} cannot change` : null;
      },
    }];
  }));
}
