import { read } from '../orm.js';
import { today } from './common.js';
import { reconcileLedgerItems } from './glReconcile.js';
import { reconciledJournalItems } from './ledger.js';
import { registerSaleInterimReconcile } from './saleInterimHooks.js';
import { fromCustomer, toCustomer } from './return-chain.js';

/** Match posted invoice cost lines with valuation entries for the same sale and product. */
export function reconcileSaleInterim(db, saleId) {
  const order = saleId && read(db, 'sale.order', saleId);
  if (!order || !read(db, 'res.company', order.company_id ?? 1)?.anglo_saxon_accounting) return db;
  let next = db;
  const invoices = (db.records['account.move'] ?? []).filter((move) => move.sale_id === saleId && move.state === 'posted' && ['out_invoice', 'out_refund'].includes(move.move_type));
  for (const invoice of invoices) for (const [index, item] of (invoice.line_ids ?? []).entries()) {
    if (item.display_type !== 'cogs' || item.cogs_role !== 'interim') continue;
    const source = (invoice.invoice_line_ids ?? []).find((line) => (line.line_id ?? line.id) === item.cogs_origin_id);
    if (!source) continue;
    const orderIndex = (order.order_line ?? []).findIndex((line) => line.product_id === source.product_id
      && ((source.sale_line_key && source.sale_line_key === line.sale_line_key) || (source.sale_line_id && source.sale_line_id === line.id) || (source.sale_line_ids ?? []).includes(line.id)));
    const layers = (next.records['stock.valuation.layer'] ?? []).filter((layer) => {
      const pick = layer.picking_id && read(next, 'stock.picking', layer.picking_id);
      const original = pick?.return_of && read(next, 'stock.picking', pick.return_of);
      return layer.move_id && layer.product_id === source.product_id && (layer.company_id ?? 1) === (invoice.company_id ?? 1)
        && pick?.state === 'done' && (pick.sale_id ?? original?.sale_id) === saleId
        && ((toCustomer(next, pick) && (layer.kind === 'out' || layer.kind === 'in')) || (original && fromCustomer(next, pick) && layer.kind === 'in'))
        && (orderIndex < 0 || layer.so_line == null || layer.so_line === orderIndex);
    });
    for (const layer of layers) {
      const delivery = read(next, 'account.move', layer.move_id);
      const otherIndex = (delivery?.line_ids ?? []).findIndex((line) => line.account_id === item.account_id
        && ((Number(line.debit) || 0) - (Number(line.credit) || 0)) * ((Number(item.debit) || 0) - (Number(item.credit) || 0)) < 0);
      if (otherIndex < 0) continue;
      const account = read(next, 'account.account', item.account_id);
      if (!account?.reconcile) continue;
      const left = reconciledJournalItems(next, read(next, 'account.move', invoice.id))[index];
      const right = reconciledJournalItems(next, delivery)[otherIndex];
      if (left?.reconciled || right?.reconciled || !Number(left?.amount_residual) || !Number(right?.amount_residual)) continue;
      next = reconcileLedgerItems(next, [{ move_id: invoice.id, line_index: index }, { move_id: delivery.id, line_index: otherIndex }], { date: today() });
    }
  }
  return next;
}

registerSaleInterimReconcile(reconcileSaleInterim);
