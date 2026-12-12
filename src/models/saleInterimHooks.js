let reconcile = (db) => db;

export function registerSaleInterimReconcile(callback) {
  reconcile = callback;
}

export function reconcileSaleInterim(db, saleId) {
  return reconcile(db, saleId);
}
