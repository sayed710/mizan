# Purchase gap audit against Odoo 20 (2026-12-14)

Read-only audit. No code was changed.

## Why Purchase comes next

- No written order of modules was found in the repo or in the laptop session.
- The accounting close notes left two items "for the Inventory/Purchase apps": the unit on PO lines and the quantity on done transfers. Both came from purchase flows.
- Purchase feeds Accounting more directly than any other module. It drives vendor bills, bill control (3-way matching), stock interim accounts and price differences, the purchase lock date and the month-end accruals.
- Inventory is the natural next step after Purchase. It is larger, and a separate audit should cover it.

## Method and sources

- **Odoo side:** Odoo's public source on GitHub, branch `20.0`. Only field names, states, menus and button labels were read, and no code was copied.
  - `addons/purchase/models/purchase_order.py`, `purchase_order_line.py`, `res_config_settings.py`, `product.py`, `res_partner.py`
  - `addons/purchase/views/purchase_views.xml`, `addons/purchase/report/purchase_report.py` and `purchase_report_views.xml`
  - `addons/purchase_stock/models/purchase_order.py`, `purchase_order_line.py`, `res_config_settings.py`
  - `addons/purchase_requisition/models/purchase_requisition.py`
- **Mizan side:** the merged runtime models from `src/models/index.js`, read on `origin/main` 8bbced2.
  - Purchase models: `purchase.order`, `product.supplierinfo`, `purchase.requisition`, `stock.picking`, `product`.
  - The Purchase app menus.
  - Searches over `src/` and `server/`.
- **Labels:** each item is marked equivalent, out of scope, or a real gap.
  - "Real gap" means Odoo 20 has it and no field, button or logic for it was found in Mizan.
  - Before building any item, open it in a live Odoo 20 to confirm the behaviour.

## Already equivalent

- **RFQ and PO lifecycle:** draft → sent → purchase → cancel, with Send RFQ, Print, Confirm Order, Cancel, and Create Bill (only when billing status is "to invoice").
- **Billing status:** billing status follows the bill control policy (`purchase_method`: ordered vs received quantities, with services billed on ordered quantities). Bill control / 3-way matching and its settings row are in place.
- **Receipt on confirm:** confirming creates the receipt transfer. The receipt and its backorders update `qty_delivered` (received) on the PO lines.
- **Smart buttons:** Receipt and Bills.
- **Dropship:** vendor → customer, linked to the sales order.
- **Order fields:** fiscal position, payment terms, incoterm and incoterm location, source document, expected arrival.
- **Vendor pricelists (`product.supplierinfo`):** minimum quantity, unit, currency, lead days, validity dates and sequence. The Apply Vendor Prices button is there.
- **Purchase agreements:** blanket order and call for tenders, with New Quotation, Compare, Choose Alternative, Close, and ordered quantity per line.
- **Linked flows:** reordering rules and MTO create POs. There are inter-company PO ↔ SO links.
- **Approvals:** the Approvals app's purchase request can create a PO.
- **Controls:** vendor warnings (setting `group_warning_purchase`) and the purchase lock date.
- **Lines and amounts:** analytic distribution on lines, taxes, discount, the unit on the line (PR #407), and totals.

## Out of scope for now

- **Purchase Grid Entry (`module_purchase_product_matrix`):** a variant matrix for data entry. It is optional and adds no accounting effect.
- **Add from Catalog:** a UX shortcut. It can come with package 4.
- **Merge RFQs (`action_merge`):** only a convenience.
- **Vendor on-time rate (`on_time_rate`):** a statistic only. It can come with package 3 if wanted.

## Real gaps, grouped into packages

### Package 1: links to Accounting (most tied to the close)

1. **Currency on the PO form.** Odoo has `currency_id` on the order. Mizan's code already reads `order.currency_id` when it makes the bill and prices from vendor pricelists, but `purchase.order` has no visible currency field. A user therefore cannot raise a foreign-currency PO from the form.
2. **Accrued expense entries at a date.** Odoo builds a reversing entry from PO lines whose received and billed quantities differ (`accrual_move_ids`, "Bill to Receive" and "Prepaid Expense" filters, `qty_received_at_date` / `qty_invoiced_at_date`).
   - Mizan has the company's expense accrual account but no wizard or entry from POs.
   - Perpetual stock already sits on the interim account. The gap is mostly services and periodic stock.
3. **Filters on PO lines:** "Bill to Receive" (received, not billed) and "Prepaid Expense" (billed, not received). These are used at month-end.
4. **Down payment lines on a PO (`is_downpayment`).** Mizan has down payments on the sales side only.
5. **Bill count and the full bills list on the PO (`invoice_count` / `invoice_ids`).** Mizan has the Bills smart button. Check that it counts refunds too.

### Package 2: control of the order

1. **"To Approve" state and two-step approval above an amount.** Settings `po_order_approval` and `po_double_validation_amount`, with the Approve Order button.
2. **Lock confirmed orders.** Setting `lock_confirmed_po`, Lock / Unlock buttons and the `locked` field. Mizan locks the form after confirm, but there is no Unlock.
3. **Set to Draft for cancelled orders (`button_draft`).**
4. **Vendor Reference (`partner_ref`).** It is also useful for matching bills.
5. **Confirmation date (`date_approve`).** This is the order date in Odoo reports.
6. **Buyer (`user_id`) and Priority (urgent star).**
7. **Acknowledge (`acknowledged`).** It marks that the vendor accepted the order.

### Package 3: receiving status and dates

1. **Receipt status: pending / partial / full (`receipt_status`).** Mizan has only a yes/no "Received" flag.
2. **Receive button on the PO (`action_receive`).** It opens the receipt directly.
3. **Manual received quantity for service lines (`qty_received_method` manual, `qty_received_manual`).**
4. **Dates:** promised date, arrival date (`effective_date`), the "late" flag (`is_late`) and planned date per line.
5. **Deliver To / operation type (`picking_type_id`)** to pick the receiving warehouse, and the drop address (`dest_address_id`). Mizan always uses the default incoming type.
6. **Receipt reminder email to the vendor.** On the partner and the order: `receipt_reminder_email`, `reminder_date_before_receipt`, setting `group_send_reminder`.
7. **Propagate cancellation from PO lines to stock moves (`propagate_cancel`).**

### Package 4: order lines

1. **Section and note lines (`display_type`) on PO lines.** Mizan's line editor already supports them for invoices and sales.
2. **Line description (`name`).** It is free text on the line, shown on the RFQ and copied to the bill.
3. **Purchase warning per product (`purchase_line_warn_msg`).**
4. **Vendor chosen from pricelists on product change (`selected_seller_id`).** Check whether the product onchange already applies the best pricelist row or only the Apply Vendor Prices button does.

### Package 5: reporting and menus

1. **Purchase Analysis report (`purchase.report`).**
   - Measures: quantity ordered, received, billed and to be billed, average cost, days to confirm, days to receive, number of lines.
   - Groupings: product category, country and buyer.
   - Mizan's Reporting today is a graph of POs only.
2. **Configuration menu in the Purchase app.** Settings, vendor pricelists, product categories, attributes, units and packagings.
3. **Vendor fields on the partner.** Purchase currency (`property_purchase_currency_id`), buyer (`buyer_id`), vendor incoterm and location (`purchase_incoterm_id`, `purchase_incoterm_location`), and purchase order count.

### Package 6: purchase agreements, details

1. **Agreement fields:** unit on agreement lines, description, responsible user, archive (`active`), reference and section lines.
2. **Line subtotal (`price_subtotal`) and vendor pricelist rows created from a blanket order (`supplier_info_ids`).**

## What to build first

Package 1, items 1 to 3:

- **Currency field on the PO:** small, because the logic already reads it.
- **"Bill to Receive" / "Prepaid Expense" filters.**
- **Accrued expense entry at a date.**

These finish the purchase side of the month-end close that Accounting depends on. After that comes Package 2 (approval and lock), because it controls what reaches the bills.

Each package would be its own PR with lifecycle tests: RFQ, confirm, receipt (full and partial), bill, refund, foreign currency and sync replay.
