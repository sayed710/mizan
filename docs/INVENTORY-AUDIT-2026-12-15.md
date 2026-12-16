# Inventory gap audit against Odoo 20 (2026-12-15)

Read-only audit. No code was changed.

## Why Inventory comes next

- The Purchase audit (docs/PURCHASE-AUDIT-2026-12-14.md) named Inventory as the next step after Purchase.
- Inventory feeds Accounting directly: the stock valuation account, the interim (input/output) accounts, COGS, price differences, landed costs, inventory losses and the periodic inventory closing.
- Three open problems found during the Purchase work sit in Inventory code: the transfer Cancel button, the sync check of stock valuation, and the vendor minimum in reordering rules.

## Method and sources

- **Odoo side:** Odoo's public source on GitHub, branch `20.0`, downloaded to `/tmp/odoo20-inv`. Only field names, selections, method names, menus and button conditions were read. No code was copied.
  - `addons/stock/models/`: `stock_picking.py`, `stock_move.py`, `stock_move_line.py`, `stock_quant.py`, `stock_location.py`, `stock_warehouse.py`, `stock_picking_type.py`, `stock_rule.py`, `stock_orderpoint.py`, `stock_lot.py`, `stock_package.py`, `stock_package_type.py`, `stock_picking_batch.py`, `stock_storage_category.py`, `product_strategy.py`, `product.py`, `res_company.py`, `res_config_settings.py`
  - `addons/stock/wizard/` and `addons/stock/report/` (replenishment info, request count, inventory conflict, put in pack, forecasted, traceability), `addons/stock/views/stock_picking_views.xml` and `stock_menu_views.xml`
  - `addons/stock_account/models/` (`product.py`, `product_value.py`, `stock_move.py`, `stock_location.py`, `stock_lot.py`, `stock_quant.py`, `res_company.py`) and `report/` (`stock_avco_audit_report.py`, `account_stock_valuation_report.py`)
  - `addons/stock_landed_costs/models/`, `addons/product_expiry/models/`, `addons/stock_dropshipping/models/`, `addons/purchase_stock/models/` (`stock.py`, `product.py`), `addons/uom/models/uom_uom.py`, `addons/product/models/product_template.py`
- **Mizan side:** clean checkout of `origin/main` 8bbced2 at `/home/user/w-inv-audit`.
  - Stock models: `stock.picking` and `product` (`src/models/sales.js`), `picking.js`, `warehouse.js`, `routes.js` (routes, locations, landed costs, replenish job), `orderpoint.js`, `quant.js`, `valuation.js` (layers, counts), `inventory-closing.js`, `angloSaxon.js`, `logistics.js` (lots, carriers), `batch.js` (batches, packages), `mrp.js` (scrap), `uom.js`, `productconfig.js`, `stock-location.js`, `src/syncStockValuation.js`, the Inventory menus in `src/models/index.js`.
  - The six open Purchase branches (`origin/claude/purchase-pkg2..6-*`, `origin/claude/project-thread-ozh9xw`), read by `git diff origin/main...<branch>`.
- **Structural note:** Mizan has no `stock.move` / `stock.move.line` models. Moves are embedded as `move_ids` lines on the transfer (product, demand `qty`, done `quantity`, `lot_name`). Valuation uses `stock.valuation.layer` (Odoo 17 style), while Odoo 20 keeps the value on `stock.move` (`value`, `remaining_qty`, `remaining_value`) and the cost history in `product.value`. The items below keep Mizan's structure and add the missing behaviour. They do not propose a rewrite.
- **Labels:** each item is marked equivalent, out of scope, or a real gap.
  - "Real gap" means Odoo 20 has it and no field, button or logic for it was found in Mizan.
  - Before building any item, open it in a live Odoo 20 to confirm the behaviour. The points that most need it are listed under "Needs live check".

## Already equivalent

- **Warehouses and multi-step flows:** receive in 1, 2 or 3 steps and deliver in 1, 2 or 3 steps (`reception_steps`, `delivery_steps`), with Input, Quality Control, Packing Zone and Output locations. Chained transfers wait for the step before them, and a backorder of a routed step gets its own later steps.
- **Transfer basics:** draft → waiting → ready → done, with Mark as Todo, Check Availability, Validate, the backorder question on partial quantities, source document, scheduled and effective dates, priority, carrier and tracking reference, the Late and Backorders filters, and calendar and kanban views.
- **Reservation:** quantities are reserved per company, location and lot, together with the components of manufacturing orders.
- **Returns:** a return is linked to the original transfer and order, limited to what is left to return, and valued at the cost of the original delivery.
- **Procurement:** make-to-order Buy and Manufacture, dropship (vendor → customer), and route choice by sale line, package, product or category.
- **Reordering rules:** min/max, manual To Order, Auto/Manual trigger, Snooze, Automate, Order (RFQ per vendor, merged into a draft RFQ, or an MO), a scheduler job for Auto rules, and one rule per product, location and company.
- **Lots and serial numbers:** tracking by lot or serial, unique per product and company, quantity 1 per serial, a lot required on tracked lines, and lots on quants.
- **Quants and counting:** quants per company, location and lot, reserved and available quantity, counted quantity, Request a Count, and Apply with a lock-date check and a guard for stock that moved after the count.
- **Scrap:** scrap orders with a scrap location and valuation.
- **Valuation:** Standard, AVCO and FIFO; perpetual vs periodic per company or category (`inventory_valuation`), with periodic inventory closing entries (`inventory_period`, `account_stock_journal_id`, scheduled closings); variance on standard-cost receipts; anglo-saxon COGS at invoice; interim account reconciliation; valuation at a date by company, warehouse, location, category or product, compared with the general ledger; opening stock; the Revalue button.
- **Landed costs:** split by quantity, equal, value, weight or volume; created from a vendor bill; periodic and perpetual; the share already consumed goes to expense.
- **Multi-company:** company on warehouses, locations, quants, lots, transfers and reordering rules, with company checks on reservation, validation and valuation.
- **Units:** order-line units are converted to the stock unit; there is a purchase unit and a packaging list.
- **Batch transfers (basic):** draft, in progress, done and cancel, one operation type per batch, validated in line order.

## Out of scope for now

- **Odoo 20 valuation data model** (`stock.move.value`, `product.value` as the only history, no valuation layers). Mizan's layers give the same results. The gaps below add the missing behaviour on top of the layers.
- **Odoo 20 units without categories, with packagings as units** (`uom.uom.relative_uom_id`, `product.template.uom_ids` "Packagings"). Mizan keeps Odoo 17 unit categories and `product.packaging` (see E132). Changing this touches every module.
- **Barcode app, GS1 lot barcodes, signature on delivery, transport management (`module_stock_fleet`), stock references (`stock.reference`) and transfer properties.** These are not needed for the accounting close.
- **Consignment (`owner_id`, `group_stock_tracking_owner`).** This is rare in the target market. It can come with package 6 if wanted.
- **Allocation report and CMR waybill (`stock_allocation_report`, `report_picking_cmr`).**
- **Carrier pricing details (`delivery` rules with conditions and margins).** These belong to a Sales/Delivery audit.

## Real gaps, grouped into packages

The packages are ordered with the most accounting-relevant one first. Each can be one PR. The file each item changes is named, so that the packages can run in parallel.

### Package 1: valuation (most tied to the close)

Files: `src/syncStockValuation.js`, `src/models/valuation.js`, `src/models/productconfig.js`, a new `src/models/landed-costs.js` (moved out of `routes.js`, which PRs #411, #412 and #414 change), and a new `src/models/valuation-reports.js`.

1. **Known problem (b): a single sync that changes a confirmed PO's price, then confirms and validates its receipt is refused with "Stock valuation of transfer … does not match the server computation".**
   - Cause, from reading the code: `syncedStockValuationError` (`syncStockValuation.js:91-101`) replays the validation on the server's data from before the diff (`original`). Only the transfer and its quality checks are seeded from the client's diff.
   - The receipt is priced from the PO line (`sales.js:689`, `read(d, 'purchase.order', …)`), so the replay uses the old price, or a PO that is not yet confirmed, while the client used the new one.
   - Fix: seed the replay with the diff's non-valuation records (`purchase.order`, `product` cost, posted bills and their `stock_allocations`), and keep only the valuation outputs (`stock.valuation.layer`, the entries they post) compared against the server's computation.
2. **Changing Cost revalues the stock.**
   - Odoo: `product.product.write` with `standard_price` calls `_change_standard_price`, which records a `product.value` (old/new cost, quantity, old/new value, description "Cost update from … to …"). Measured on Odoo 20 (2026-12-16): FIFO stock is revalued too, every unit at the new cost.
   - Mizan: the `cost` field on `product` (`sales.js` product form, `valuation.js` product getter) can be edited freely. Only the Revalue button (`valuation.js` `revalue`) moves the remaining layer values. Route a cost edit on a standard or AVCO product with stock through `revalue`, or block the edit.
3. **Changing the costing method corrects the valuation.**
   - Odoo: `product.category.write` with `property_cost_method` calls `_correct_inventory_valuation` and `_update_standard_price` for the products of the category (E151).
   - Mizan: `productconfig.js` lets `property_cost_method` (category) and `cost_method` (product) change while stock exists. The remaining layer values are then read with the new method in `valuation.js consume`. Revalue on the change, or refuse the change while stock exists, as Mizan already does for `inventory_valuation` (`productconfig-helpers.js valuationTransitionError`).
4. **Inventory-loss account on locations (`stock.location.valuation_account_id`).**
   - Odoo uses the source or destination location's account as the counterpart of moves to or from scrap and inventory-loss locations (`stock_account/models/stock_move.py:302-308`, E152).
   - Mizan books scrap and inventory adjustments against the price-difference account (`valuation.js:158`, default role `'price_difference'`; scrap in `mrp.js validateScrap`). Add the field to `stock.location` (a `valuation.js` extension, as `stock_account` does in Odoo) and use it.
5. **Valuation Adjustments history and manual move value.**
   - Odoo: `product.value` (menu Reporting > Valuation Adjustments: date, product, lot, old/new cost, old/new value, `account_move_id`), and Adjust Valuation on a move (`stock.move.value_manual`, `action_adjust_valuation`).
   - Mizan: `revalue` writes a `kind: 'revaluation'` layer with no reason, old cost or user. Add these fields and a list.
6. **AVCO audit report (`stock.avco.report`).** Per product, each move with added quantity and value, running total quantity, total value and AVCO, plus a justification. Mizan has no running AVCO view. New file: `valuation-reports.js`.
7. **Landed cost details.**
   - Compute button (`compute_landed_cost`) with `valuation_adjustment_lines`: move, quantity, weight, volume, `former_cost`, `additional_landed_cost`, `final_cost`.
   - `product_id` on the cost lines, with the product's default split method (`split_method_landed_cost`).
   - `button_cancel` for drafts (state `cancel`).
   - `apply_on_product_ids`.
   - Odoo's "By Current Cost" (`by_current_cost_price`) next to Mizan's "By Value".
   - The default journal setting `lc_journal_id`.
   - Mizan: `routes.js` `stock.landed.cost`, `applyLandedCost`. Move these to `landed-costs.js` first (E153).
8. **Valuation by lot/serial (`product.template.lot_valuated`, `stock.lot.avg_cost`, `total_value`, `standard_price`).** Mizan values per product only. This is larger. Build it after items 1 to 7.
9. **Negative stock.** Mizan refuses to deliver more than the stock on hand (`valuation.js:254`, "Not enough stock to deliver", and `quant.js moveQuantStock`). Odoo can leave a negative quant and value it. Decide after the live check.

### Package 2: transfer lifecycle

Files: `src/models/picking.js`, the button wrapper in `src/models/warehouse.js:262-266`, and a new `src/models/picking-actions.js` for the new buttons. Keep `sales.js` (the `stock.picking` definition) to a one-line hook, because PRs #409 and #411 change it.

1. **Known problem (a): the Cancel button throws "b.run is not a function".**
   - Confirmed with `node` against the composed models: `models['stock.picking']` Cancel has `run` as a function that throws `TypeError: b.run is not a function`.
   - Cause: `sales.js:756` defines Cancel with `vals: { state: 'cancel' }` and no `run`. `warehouse.js:262-266` wraps every button other than Validate in a `run` that calls `b.run(db, r)`.
   - Fix: wrap only buttons that have `run`. Then give Cancel Odoo's `action_cancel` (E147):
     - Unreserve.
     - Cancel the moves.
     - When `propagate_cancel` is set and every sibling is cancelled, cancel the waiting next step. Otherwise release the next step to make-to-stock.
     - Remove the transfer from its batch when the batch has other open transfers.
     - Set `is_locked`.
   - Today a cancelled first step leaves its later steps waiting forever (`warehouse.js successors`).
2. **Unreserve (`do_unreserve`).** Mizan has no way to release a ready transfer's reservation except Cancel.
3. **Return flow.**
   - Odoo 20: Return creates a return transfer with all moves (`_create_return`). The return then offers Return All / Clear (`action_return_all`, `action_clear_return`, shown while it is a draft) and Exchange (`action_exchange`, shown on a return instead of Return) (E149).
   - Mizan (`picking.js returnPicking`): the return takes everything left at once, with no Exchange. Returning a return is refused (`picking.js:184`).
4. **Lock / Unlock a done transfer (`is_locked`, `action_toggle_is_locked`).** This allows correcting done quantities. Mizan refuses every change to a done transfer (`sales.js` guard). A correction must then also correct valuation, so it depends on package 1.
5. **Shipping policy and states.**
   - Shipping policy: `move_type` (As soon as possible / When all products are ready), defaulted from the operation type and the company `picking_policy`.
   - States: Odoo separates "Waiting Another Operation" (`waiting`) from "Waiting" (`confirmed`, waiting for availability). Mizan uses one `waiting` state for both (`sales.js` state options).
6. **Deadline, responsible and split.** `date_deadline` and `has_deadline_issue` (Is late), `user_id` (Responsible), and `action_split_transfer`.
7. **Done quantity above demand.** Mizan refuses it on routed and internal steps (`warehouse.js:177`) and on sales deliveries (`sales.js overDeliveryError`). Odoo accepts extra quantity on a move. Live check first.

### Package 3: operation types, locations and routes

Files: new `src/models/picking-type.js`, new `src/models/location-strategy.js`, new `src/models/stock-rules.js`, the `stock.warehouse` fields in `warehouse.js`, and the `stock.location` definition (moved out of `routes.js`). Reservation order needs a one-line call from `picking.js quantReservationMap`. Agree that line with package 2.

1. **Operation types (`stock.picking.type`).** These replace the `picking_type` selection (incoming / outgoing / internal / dropship).
   - `name`, `code`, `sequence_code`, `warehouse_id`, `default_location_src_id`, `default_location_dest_id`, `return_picking_type_id`.
   - `use_create_lots`, `use_existing_lots`, `reservation_method` (at_confirm / manual / by_date, `reservation_days_before`), `create_backorder` (ask / always / never), `show_entire_packs`, `auto_batch`.
   - The counts behind the Inventory overview: `count_picking_ready`, `count_picking_waiting`, `count_picking_late`, `count_picking_backorders`.
   - Warehouse links: `in_type_id`, `out_type_id`, `int_type_id`, `pick_type_id`, `pack_type_id`.
2. **Location fields and types.**
   - Usages `supplier`, `customer` and `production`: Mizan creates Vendors and Customers as `view` locations (`warehouse.js ensureExternalLocations`, `routes.js` usage options).
   - `active`, `company_id` on the form, `complete_name`, `replenish_location`, and the company `scrap_location_id`.
3. **Putaway rules (`stock.putaway.rule`: product or category → `location_in_id` / `location_out_id`, `sublocation`, `storage_category_id`) and storage categories (`stock.storage.category`: `max_weight`, `capacity_ids`, `allow_new_product`).**
4. **Removal strategies (`product.removal`: FIFO, LIFO, FEFO, closest, least packages; `stock.location.removal_strategy_id`, `product.category.removal_strategy_id`).**
   - Mizan has a `removal_strategy` field on categories (`productconfig.js:55`) that nothing reads.
   - Reservation takes quants in id order (`picking.js quantReservationMap`).
5. **Rule-based routes (`stock.rule`).**
   - Odoo fields: `action` (pull / push / pull_push, plus buy and manufacture), `location_src_id`, `location_dest_id`, `procure_method`, `picking_type_id`, `delay`, `propagate_cancel`, `auto`. Warehouse `route_ids`.
   - Mizan routes are product-level actions (`routes.js routeAction`) and fixed warehouse paths (`warehouse.js planTransfers`).
   - Also clean up the double route fields on `product` (`route` selection and `route_id`) into `route_ids`.
6. **Transit and resupply.** Company `internal_transit_location_id`, and warehouse `resupply_wh_ids` with resupply routes through transit. Mizan's inter-warehouse resupply (`warehouse.js resupplyTransfer`) is one direct internal transfer.
7. **Product inventory fields:** `responsible_id`, `description_pickingin`, `description_pickingout`, `property_stock_inventory`, `property_stock_production`.

### Package 4: replenishment (build after PRs #412 and #414 are merged)

Files: `src/models/orderpoint.js`, and the replenish job in `routes.js` only if needed.

1. **Known problem (c): `computeQtyToOrder` raises To Order to the vendor minimum (`orderpoint.js:97-109`, `needed = Math.max(needed, vendorMin)`).**
   - Odoo computes `max(min, max) - forecast` and only rounds it up to the "Multiple" (`_get_qty_to_order`, `_get_multiple_rounded_qty`). It never reads `min_qty` (E135 live, E143, E146).
   - Remove the raise. Keep the retry vendor pick of `orderOrderpoints`, which PRs #412/#414 already align with Odoo's `_pick_supplier`.
2. **"Multiple" (`replenishment_uom_id`).**
   - Odoo: editable, limited to `allowed_replenishment_uom_ids`. For Buy rules without one, the selected vendor line's unit is used (`purchase_stock` `_get_replenishment_multiple_alternative`, E146).
   - Mizan: the field is a read-only copy of the product unit, and quantities are always rounded to the smallest `product.packaging` (`orderpoint.js computeQtyToOrder`).
3. **Quantity in progress.**
   - Odoo adds draft, sent and to-approve RFQ quantities to the forecast (`_quantity_in_progress`, `_get_quantity_in_progress`, E148). After Order, To Order drops to 0.
   - Mizan's `getForecast` counts only transfers and MOs. To Order stays positive until the RFQ is confirmed.
4. **Lead times and horizon.** `lead_days`, `lead_horizon_date`, `days_to_order`, company `horizon_days`, the forecast up to the horizon date, and a computed `deadline_date`. In Mizan, `deadline_date` is a plain field that nothing fills.
5. **Replenishment report suggestions.** Manual rules are created for products whose forecast is negative (`_get_orderpoint_action`), and processed ones are removed (`_unlink_processed_orderpoints`).
6. **Min/max from demand.** `daily_demand`, `min_max_based_on` (Last 7 days … Last year quarter, Custom Demand), `min_max_based_on_factor`, `_get_daily_demand`, and the computed `product_max_qty`. The fields exist in Mizan with fewer options, and nothing uses them.
7. **Vendor and route on the rule; replenish wizards.**
   - `supplier_id`, the vendor column `show_supplier`, and `route_id` as a `stock.route` (Mizan uses a Buy/Manufacture selection).
   - The product Replenish wizard (`product.replenish`) and Replenishment Information (`stock.replenishment.info`).

### Package 5: lots, expiry, packages, batches and scrap

Files: `src/models/logistics.js` (lots), new `src/models/lot-expiry.js`, `src/models/batch.js`, and the scrap part of `src/models/mrp.js`.

1. **Expiration dates (`product_expiry`).**
   - Product: `use_expiration_date`, `expiration_time`, `use_time`, `removal_time`, `alert_time`.
   - Lot: `use_date`, `removal_date`, `alert_date`, `product_expiry_alert`.
   - FEFO (with package 3 item 4).
   - Mizan lots have only `expiration_date` and `expired` (E154).
2. **Lot details and serial generation.** `ref`, `note`, `partner_ids` / `delivery_ids`, `lot_properties`, serial generation on a move (`next_serial`, `lot_sequence_id`, `serial_prefix_format`), and per operation type `use_create_lots` / `use_existing_lots`.
3. **Traceability report (`stock.traceability.report`: upstream and downstream by lot).**
4. **Real packages.** Today `stock.quant.package` is a free-text content list (`batch.js`).
   - Quants in a package (`stock.quant.package_id`) and Put in Pack (`action_put_in_pack`).
   - Package types (`stock.package.type`: dimensions, `base_weight`, `max_weight`, barcode).
   - Package `location_id`, moving entire packs (`show_entire_packs`), and `shipping_weight`.
5. **Batches and waves.**
   - `batch_id` on the transfer, `user_id`, `picking_type_id`.
   - Add to batch (`stock.picking.to.batch`) and waves (`is_wave`, `stock.add.to.wave`).
   - Automatic batching (`auto_batch`, `batch_group_by_*`, `batch_max_lines`).
   - Batch Validate should go through the backorder question per transfer.
6. **Scrap.**
   - Odoo 20 scraps a stock move (`stock.move.is_scrap`, `action_scrap`, E155). There is a Scrap action on the transfer and a Scraps smart button (`has_scrap_move`).
   - Reason tags (`stock.scrap.reason.tag`), Should Replenish (`should_replenish_scrapped`), and the insufficient-quantity warning (`stock.warn.insufficient.qty.scrap`).
   - Mizan has a standalone `stock.scrap` with a free-text reason (`mrp.js`).

### Package 6: physical inventory

Files: `src/models/quant.js`, plus the Inventory menu entries in `src/models/index.js`. Leave `valuation.js applyCount` unchanged until package 1 is merged.

1. **One counting flow.** Odoo counts only on quants (Physical Inventory). Mizan has three ways in: quants (`quant.js`), `stock.inventory.count` (`valuation.js`, menu Inventory Counts) and the product Update Quantity button (`sales.js`). Keep the quant flow and send the other two through it.
2. **Apply with a reason and an accounting date.** `stock.inventory.adjustment.name` (reference "Quantity Updated"), and `stock_account`'s `accounting_date` on the quant and in the wizard.
3. **Set, Apply All and conflicts.**
   - Set (`action_set_inventory_quantity`: counted = on hand) and Apply All.
   - The conflict wizard (`stock.inventory.conflict`) offers to keep the counted or the new quantity when stock moved after the count. Mizan refuses with "Stock changed since this count was recorded".
   - `stock.inventory.warning`.
4. **Cyclic and annual counts.** Location `cyclic_inventory_frequency`, `last_inventory_date`, `next_inventory_date`; company `annual_inventory_month` / `annual_inventory_day`; quant `last_count_date` and `is_outdated`.
5. **Quant details.** `in_date`, `warehouse_id`, `package_id` (with package 5), and Relocate (`stock.quant.relocate`).

### Package 7: reporting, documents and settings

Files: new `src/models/inventory-reports.js`, the Inventory block of `src/models/index.js` (PR #413 changes the Purchase block of the same file), an Inventory section in `src/views/Settings.jsx` (also changed by #410, #411, #413 and #409), and `src/views/PrintDoc.jsx`.

1. **Moves History and Moves Analysis.** Done move lines (date, reference, product, lot, from, to, quantity, unit) and a pivot/graph of moves. Mizan has no move model, so this would be a computed report over `stock.picking.move_ids`.
2. **Forecasted report and forecast fields.**
   - `report.stock.quantity` / `stock.forecasted`: on hand, incoming and outgoing by date and warehouse.
   - Product `virtual_available`, `free_qty`, `incoming_qty`, `outgoing_qty`, and the Forecasted smart button.
   - The reordering-rule "Forecast Report" button now opens the stock pivot (`orderpoint.js`).
3. **Stock report by location** (quants grouped by location, lot and package). Today the Stock report is a pivot of `product.qty_available`.
4. **Printed documents.** Delivery Slip (`report_deliveryslip`), Picking Operations, Return Slip, and lot, location, package and product labels. Mizan has no print for transfers.
5. **Inventory Overview.** An operation-type kanban with Ready / Waiting / Late / Backorders counts. Depends on package 3 item 1.
6. **Inventory settings section.**
   - `group_stock_production_lot`, `group_stock_tracking_lot`, `group_stock_multi_locations`, `group_stock_adv_location`, `group_stock_picking_batch`, `module_product_expiry`.
   - `group_warning_stock` (stock warnings on partners and products).
   - `horizon_days`, `picking_policy`, `annual_inventory_month/day`, `lc_journal_id`.
   - Mizan shows only the valuation block inside the Accounting settings.
7. **Delivery confirmation by email or SMS** (`stock_move_email_validation`, `stock_mail_confirmation_template_id`, `stock_sms`).

## Overlaps with the open Purchase PRs

- **#411 (purchase-pkg3-receipts):**
  - Changes `warehouse.js validateWarehousePicking` (move dates of later steps and backorders), `picking.js` (backorder `scheduled_date` from move dates), `workflowFields.js` (move `date`), `routes.js` (`vendorLine`, `supplierInCompany`) and `orderpoint.js`.
  - Adds PO `warehouse_id` "Deliver To" and `propagateCancel` (a PO cancel releases or cancels the sale's waiting delivery moves).
  - Package 2 item 1 (Cancel) changes another hunk of `warehouse.js` and must cancel transfers with the same `propagate_cancel` rule. Build it on top of #411.
  - Package 2 item 6 (deadline) and package 3 item 1 (operation types, warehouse `in_type_id`) must keep #411's move dates and Deliver To.
- **#412 (purchase-pkg4-order-lines) and #414 (purchase-pkg6-agreements):**
  - Both rewrite the vendor-minimum part of `computeQtyToOrder` and the vendor pick of `orderOrderpoints`. #412 limits the raise to Buy rules (E143). #414 adds blanket-order eligibility and prices a retry-picked line at 0 (E134).
  - Package 4 item 1 (known problem c) edits the same lines. Build package 4 only after both are merged, as one follow-up that drops the raise.
  - Both also change `routes.js` and `uom.js`. That is why package 1 moves landed costs out of `routes.js` and package 3 puts new route code in new files.
- **#413 (purchase-pkg5-reporting):** changes `index.js` menus (a Purchase Configuration menu with Units & Packagings / Packagings), `Settings.jsx`, `List.jsx`, `Graph.jsx` and `orm.js`. Package 7 changes the Inventory block of `index.js` and `Settings.jsx`. Rebase it after #413. Product categories and packagings now show in both apps, so keep the same keys.
- **#409 (project-thread-ozh9xw, accruals):** changes `sales.js`, `accounting.js` and `company.js`. Accruals read received quantities. They do not conflict with package 1, as long as package 1 keeps its changes out of the `stock.picking` Validate button in `sales.js`.
- **#410 (purchase-pkg2-order-control):** no Inventory overlap (`purchase-order-control.js`, `locks.js`, `Settings.jsx` only).

## Needs live check

1. Cancel the first step of a 2-step receipt and a 3-step delivery: are the later steps cancelled (rule `propagate_cancel`), or do they stay as make-to-stock?
2. On a validated return: is Return replaced by Exchange, and can a return itself be returned?
3. Validate a receipt and a delivery with done quantity above the demand: is it accepted, and what does the SO's or PO's delivered/received quantity show?
4. Validate a delivery with more than the stock on hand: does the quant go negative, and how is it valued?
5. Change Cost on a Standard and on an AVCO product with stock, in perpetual valuation: is a journal entry posted at once, or only at the closing? What does Valuation Adjustments show?
6. Scrap and inventory adjustment with no account on the scrap/inventory location, in perpetual valuation: which accounts move, and when?
7. Change a category's costing method from FIFO to AVCO with stock: which entries or product values appear?
8. A landed cost on a receipt that is already partly delivered: where does the delivered share go in Odoo 20?
9. Replenishment: To Order right after Order creates the RFQ (expected 0), and rounding to a vendor line in Dozens with no Multiple set.
10. Reservation: does a delivery reserve at confirmation by default (`reservation_method` at_confirm), and which lot does FEFO pick when a removal date has passed?

## What to build first

Package 1, items 1 to 4, together with package 2, item 1:

- **Known problem (b), sync replay:** small, and it blocks real use of foreign or edited POs.
- **Cost edit and costing-method change revalue the stock:** these keep the valuation account equal to the stock value, which the inventory closing relies on.
- **Inventory-loss account on locations:** scrap and counts stop landing on the price-difference account.
- **Known problem (a), Cancel:** a two-line fix for the crash. The full `action_cancel` behaviour follows in the same PR, built on #411.

After that comes package 4, item 1 (known problem c), as soon as #412 and #414 are merged. Packages 3, 5, 6 and 7 can then run in parallel, because they touch separate files.

Each package would be its own PR with lifecycle tests: receipt (full, partial, multi-step), delivery, return, cancel, scrap, count, landed cost, a revaluation at a past date, sync replay and two companies.
