// Reserve and Unreserve one product of a transfer (the Forecasted page's row buttons); its other products keep what they hold.
import { read, write } from '../orm.js';
import { applyPackageReservation, clearTransferPlannedLinks, isReusablePackage } from './package-ops.js';
import { defaultStockLocationId } from './stock-location.js';
import { releasedLine, unreservePicking } from './picking-actions.js';
import { autoQuantity, heldQty, isGoods, joinHeld, partlyHeld, releasePlaces, reservePicking, reserveMoveLines, shippingPolicy, typedDone, wholePackages } from './picking.js';

const EPS = 1e-8;
const OPEN = ['waiting', 'ready'];
const RESERVING = ['outgoing', 'internal'];
const inFull = (l, held) => held >= (Number(l.qty) || 0) - EPS;

function openTransfer(db, id) {
  const r = read(db, 'stock.picking', id);
  if (!r || !OPEN.includes(r.state) || !RESERVING.includes(r.picking_type)) throw new Error('Only open transfers can be reserved');
  return r;
}

/** A line that says itself how much it holds, so that a transfer can hold some of its lines and not the others. */
function withHeld(db, l, held) {
  if (partlyHeld(l) || !isGoods(db, l)) return l;
  // A typed quantity held in full carries its whole demand (picking.js reserveMoveLines).
  return typedDone(l) ? { ...l, auto_qty: held } : { ...l, quantity: held, auto_qty: held };
}

/** Lines of a transfer that holds everything need no marks: ready alone says so. */
const unmarked = (line) => {
  const { auto_qty: _held, ...l } = line;
  if (!autoQuantity(line)) return l;
  const { quantity: _quantity, ...rest } = l;
  return rest;
};

/** The packages that all the lines together take whole, and the lines with those going out in their own package and no others. */
function packaged(db, r, marked) {
  const company = r.company_id ?? 1;
  const whole = wholePackages(db, marked.map((l) => ({ ...l, qty: heldQty({ state: 'ready' }, l) })), r.location_id ?? defaultStockLocationId(db, company), company);
  const lines = marked.map((l) => {
    if (!l.package_id || isReusablePackage(db, l.package_id)) return l;
    if (whole.has(l.package_id)) return l.result_package_id ? l : { ...l, result_package_id: l.package_id };
    return l.result_package_id === l.package_id ? { ...l, result_package_id: null } : l;
  });
  return { whole, lines };
}

/** The state and lines of a transfer from lines that each say what they hold. */
function settled(db, picking, marked) {
  const goods = marked.filter((l) => isGoods(db, l) && Number(l.qty) > 0);
  if (goods.every((l) => inFull(l, partlyHeld(l) ? Number(l.auto_qty) : 0))) return { state: 'ready', move_ids: marked.map(unmarked) };
  return { state: shippingPolicy(db, picking) === 'one' ? 'waiting' : 'ready', move_ids: marked };
}

/** Reserve what is free for one product of a transfer. */
export function reserveProduct(db, pickingId, productId) {
  const r = openTransfer(db, pickingId);
  const lines = r.move_ids ?? [];
  const own = lines.filter((l) => l.product_id === productId);
  if (lines.every((l) => l.product_id === productId)) return reservePicking(db, r);
  const found = reserveMoveLines(db, { ...r, move_ids: own });
  if (!found.move_ids.some((l) => heldQty({ state: 'ready' }, l) > EPS) || !('whole' in found)) throw new Error('There is no free stock to reserve for this product');
  const now = found.move_ids.map((l) => withHeld(db, l, Number(l.qty) || 0));
  const first = lines.findIndex((l) => l.product_id === productId);
  const marked = lines.flatMap((l, i) => (i === first ? now : l.product_id === productId ? [] : [withHeld(db, l, heldQty(r, l))]));
  const { whole, lines: kept } = packaged(db, r, marked);
  return applyPackageReservation(write(db, 'stock.picking', r.id, settled(db, r, kept)), r.id, lines, whole);
}

/** Give back what one product of a transfer holds. */
export function unreserveProduct(db, pickingId, productId) {
  const r = openTransfer(db, pickingId);
  const lines = r.move_ids ?? [];
  if (!lines.some((l) => l.product_id !== productId && isGoods(db, l) && heldQty(r, l) > EPS)) return unreservePicking(db, r);
  const released = joinHeld(releasePlaces(lines.filter((l) => l.product_id === productId).map(releasedLine))).map((l) => withHeld(db, l, 0));
  const first = lines.findIndex((l) => l.product_id === productId);
  const { lines: move_ids } = packaged(db, r, lines.flatMap((l, i) => (i === first ? released : l.product_id === productId ? [] : [withHeld(db, l, heldQty(r, l))])));
  const next = write(db, 'stock.picking', r.id, { state: shippingPolicy(db, r) === 'one' ? 'waiting' : 'ready', move_ids });
  return clearTransferPlannedLinks(next, r, move_ids);
}
