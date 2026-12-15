// Purchase order layout on bills (Odoo purchase): the order's sections, subsections and notes carried onto a vendor
// bill around the billed lines. Shared by the order's Create Bill and the bill's purchase order autofill; kept free of
// model imports so accounting.js can use it.
import { taxSnapshot } from './taxes.js';

const SECTIONS = ['line_section', 'line_subsection'];
export const isDisplayLine = (l) => Boolean(l?.display_type);

/** A section or note of the order as a bill line; it keeps its order line, as Odoo's _prepare_account_move_line does. */
const billDisplayLine = (l) => ({ display_type: l.display_type, name: l.name ?? '', product_id: null, qty: 0, price_unit: 0, discount: 0, tax_ids: [], ...taxSnapshot(null), ...(l.id != null ? { purchase_line_id: l.id } : {}) });

/**
 * Odoo's bill layout: a section (or subsection) is carried just before the first billed line under it, and a note
 * before the next billed line; sections with nothing billed under them stay on the order.
 */
export function withOrderSections(order, billLines) {
  const byPurchaseLine = new Map(billLines.filter((l) => l.purchase_line_id != null).map((l) => [l.purchase_line_id, l]));
  const out = [];
  const used = new Set();
  let section = null;
  let notes = [];
  for (const line of order.order_line ?? []) {
    if (SECTIONS.includes(line.display_type)) { section = line; notes = []; continue; }
    if (line.display_type === 'line_note') { notes.push(line); continue; }
    const billed = byPurchaseLine.get(line.id);
    if (!billed) continue;
    if (section) out.push(billDisplayLine(section));
    out.push(...notes.map(billDisplayLine), billed);
    used.add(billed);
    section = null;
    notes = [];
  }
  return [...out, ...billLines.filter((l) => !used.has(l))];
}
