// Model registry + application menus. Every view is rendered from these definitions.
import { read } from '../orm.js';
import { inventoryFeature, visibleMenus } from './inventory-features.js';
import { statementUrl } from '../statementNavigation.js';
import { registerModels } from '../registry.js';
import { crmModels } from './crm.js';
import { salesModels } from './sales.js';
import { accountingModels, creditNoteView, journalEntriesView, partnerCreateBillAction, partnerCreateInvoiceAction, partnerMenuActions, partnerRegisterPaymentAction, purchaseInvoiceView, salesInvoiceView, vendorRefundView } from './accounting.js';
import { assetModels } from './assets.js';
import { taxModels } from './taxes.js';
import { payModels, customerPaymentView, vendorPaymentView } from './pay.js';
import { elearningModels } from './elearning.js';
import { surveyModels } from './surveys.js';
import { smsModels } from './sms.js';
import { automationModels } from './automation.js';
import { socialModels } from './social.js';
import { spreadsheetModels } from './spreadsheet.js';
import { loanModels } from './loans.js';
import { mrpModels } from './mrp.js';
import { crmTeamModels } from './crmteams.js';
import { projectPlusModels } from './projectplus.js';
import { fsmModels } from './fsm.js';
import { fleetPlusModels } from './fleetplus.js';
import { qualityPlusModels } from './qualityplus.js';
import { maintPlusModels } from './maintplus.js';
import { timesheetPlusModels } from './timesheetplus.js';
import { eventsPlusModels } from './eventsplus.js';
import { recruitPlusModels } from './recruitplus.js';
import { rentalPlusModels } from './rentalplus.js';
import { loyaltyModels } from './loyalty.js';
import { approvalsPlusModels } from './approvalsplus.js';
import { posPlusModels } from './posplus.js';
import { planningPlusModels } from './planningplus.js';
import { signPlusModels } from './signplus.js';
import { analyticPlusModels, isProfitLossAnalyticItem } from './analyticplus.js';
import { appraisalPlusModels } from './appraisalplus.js';
import { workorderModels } from './workorder.js';
import { expensePlusModels } from './expenseplus.js';
import { purchasePlusModels } from './purchaseplus.js';
import { subscriptionPlusModels } from './subscriptionplus.js';
import { valuationModels } from './valuation.js';
import { attendancePlusModels } from './attendanceplus.js';
import { skillsPlusModels } from './skillsplus.js';
import { closingModels } from './closing.js';
import { websitePlusModels } from './websiteplus.js';
import { repairPlusModels } from './repairplus.js';
import { billControlModels } from './billcontrol.js';
import { purchaseReceiptModels } from './purchase-receipts.js';
import { purchaseOrderLineModels } from './purchase-order-lines.js';
import { purchaseAccountingModels } from './purchaseaccounting.js';
import { pickingActionModels } from './picking-actions.js';
import { linkBillButton } from './purchase-bill-link.js';
import { frontdeskPlusModels } from './frontdeskplus.js';
import { quotePlusModels } from './quoteplus.js';
import { uomModels } from './uom.js';
import { reconcileModels } from './reconcile.js';
import { workModels } from './work.js';
import { moreModels } from './more.js';
import { mailModels } from './mail.js';
import { payrollModels } from './payroll.js';
import { extraModels } from './extra.js';
import { mailingModels } from './mailing.js';
import { apps2Models } from './apps2.js';
import { apps3Models } from './apps3.js';
import { bankModels } from './bank.js';
import { bankStatementModels } from './bankstatement.js';
import { onlineSyncModels } from './onlineSync.js';
import { pricelistModels } from './pricelist.js';
import { apps4Models } from './apps4.js';
import { logisticsModels } from './logistics.js';
import { routeModels } from './routes.js';
import { stockRuleModels } from './stock-rules.js';
import { landedCostModels } from './landed-costs.js';
import { financeModels, isFollowUpSmsDiff, postponeFollowUp, postponeFollowUpWizardSpec, unpostponeFollowUp } from './finance.js';
import { currencyModels } from './currency.js';
import { batchModels, extendPickingForBatch } from './batch.js';
import { extendBatchForWave, extendPickingForWave } from './wave.js';
import { packageModels } from './package.js';
import { extendPickingForPackages } from './put-in-pack.js';
import { lotExpiryModels } from './lot-expiry.js';
import { lotSequenceModels } from './lot-sequence.js';
import { putawayModels, extendPickingForPutaway } from './putaway-models.js';
import { lotTraceModels } from './lot-trace.js';
import { scrapModels, extendPickingForScrap } from './scrap.js';
import { termModels } from './terms.js';
import { deferredModels } from './deferred.js';
import { paymentModels } from './payments.js';
import { helpdeskModels } from './helpdesk.js';
import { leaveGuard, timeoffModels } from './timeoff.js';
import { posModels } from './pos.js';
import { knowledgeModels } from './knowledge.js';
import { livechatModels } from './livechat.js';
import { lunchModels } from './lunch.js';
import { ecommerceModels } from './ecommerce.js';
import { blogModels } from './blog.js';
import { appointmentModels } from './appointments.js';
import { whatsappModels } from './whatsapp.js';
import { appOpen } from '../access.js';
import { today } from './common.js';
import { companyModels, withCompany } from './company.js';
import { withLocks } from './locks.js';
import { composeModels } from './compose.js';
import { warehouseModels } from './warehouse.js';
import { quantModels } from './quant.js';
import { extendPickingForLineNotes, extendProductForInventoryInfo } from './product-inventory-info.js';
import { extendProductForProductionLocation, extendProductionForLocation } from './production-location.js';
import { extendQuantForRelocate } from './quant-relocate.js';
import { consolidationModels } from './consolidation.js';
import { documentsPlusModels } from './documentsplus.js';
import { isAuditReturn, taxReturnModels } from './taxreturn.js';
import { auditReportModels } from './auditreport.js';
import { resBankModels } from './resbank.js';
import { partnerBankModels } from './partnerbank.js';
import { financialBudgetModels } from './financial-budget.js';
import { calendarModels } from './calendar.js';
import { declareWorkflowFields } from './workflowFields.js';
import { appAnalyses } from './analysis.js';
import { orderpointModels } from './orderpoint.js';
import { productConfigModels } from './productconfig.js';
import { configurableReportModels } from './configurableReports.js';
import { setReportLineActionOptions } from './reportRecords.js';
import { invoiceReportModels } from './invoiceReport.js';
import { glReconcileModels } from './glReconcile.js';
import { paymentMethodModels } from './paymentmethod.js';
import { lockExceptionModels } from './lockexception.js';
import { countryGroupModels } from './countrygroup.js';
import { countryModels } from './country.js';
import { extendLotForValuation, valuationChangeModels } from './valuation-changes.js';
import { physicalInventoryModels } from './physical-inventory.js';
import { locationFieldModels } from './location-fields.js';
import { pickingTypeModels } from './picking-type.js';
import { productionWarehouseModels } from './production-warehouse.js';
import { exportModels } from './exports.js';
import { purchaseOrderControlModels } from './purchase-order-control.js';
import { extendSaleOrderControl } from './sale-order-control.js';
import { purchaseReportModels } from './purchaseReport.js';
import { saleReportModels } from './saleReport.js';
import { movesAnalysisModels } from './moves-analysis.js';
import { purchaseVendorModels } from './purchaseVendor.js';
import { printLabelsButton, printLabelsListAction } from './labels.js';
import { productQuantityModels } from './stock-forecast-report.js';
import { extendProductForReplenish } from './product-replenish.js';
import { extendLotForProperties, extendProductForLotProperties } from './lot-properties.js';
import { productStockFigureModels, stockReportView } from './product-stock-figures.js';
import {
  extendPickingForCorrections, extendPurchaseOrderForDeadlines, extendSaleOrderForDeadlines,
} from './picking-corrections.js';
import { extendPickingForValueAdjustment, valuationAdjustmentsMenu } from './valuation-adjustments.js';
import { extendPickingForCorrectDone } from './picking-correct-done.js';
import { viewDiagramButton } from './stock-rules-report.js';
import { extendPickingForAvailability } from './picking-availability.js';
import { extendPickingForAllocation } from './allocation.js';

// Generic entry menus search like Journal Entries, not like invoices.
const entriesSearch = Object.fromEntries(['searchFields', 'filters', 'groupBys', 'groupByLabels'].filter((k) => k in journalEntriesView).map((k) => [k, journalEntriesView[k]]));

export { today } from './common.js';

/** Model modules in composition order: a later module's definition of a model replaces (and should extend) an earlier one. */
export const MODEL_MODULES = { exportModels, configurableReportModels, crmModels, salesModels, accountingModels, invoiceReportModels, glReconcileModels, workModels, moreModels, mailModels, payrollModels, extraModels, mailingModels, apps2Models, apps3Models, bankModels, bankStatementModels, onlineSyncModels, pricelistModels, apps4Models, logisticsModels, routeModels, landedCostModels, financeModels, currencyModels, batchModels, termModels, deferredModels, paymentModels, helpdeskModels, timeoffModels, posModels, assetModels, reconcileModels, taxModels, payModels, elearningModels, surveyModels, smsModels, automationModels, socialModels, spreadsheetModels, loanModels, mrpModels, crmTeamModels, projectPlusModels, fsmModels, fleetPlusModels, qualityPlusModels, maintPlusModels, eventsPlusModels, recruitPlusModels, rentalPlusModels, loyaltyModels, approvalsPlusModels, posPlusModels, planningPlusModels, signPlusModels, documentsPlusModels, analyticPlusModels, timesheetPlusModels, appraisalPlusModels, workorderModels, expensePlusModels, purchasePlusModels, subscriptionPlusModels, valuationModels, attendancePlusModels, skillsPlusModels, closingModels, websitePlusModels, repairPlusModels, billControlModels, frontdeskPlusModels, uomModels, knowledgeModels, lunchModels, livechatModels, ecommerceModels, quotePlusModels, blogModels, appointmentModels, whatsappModels, companyModels, warehouseModels, consolidationModels, quantModels, calendarModels, orderpointModels, productConfigModels, taxReturnModels, auditReportModels, resBankModels, partnerBankModels, financialBudgetModels, lockExceptionModels, paymentMethodModels, countryGroupModels };
MODEL_MODULES.countryModels = countryModels;
MODEL_MODULES.purchaseReceiptModels = purchaseReceiptModels;
MODEL_MODULES.purchaseOrderControlModels = purchaseOrderControlModels;
MODEL_MODULES.purchaseReportModels = purchaseReportModels;
MODEL_MODULES.saleReportModels = saleReportModels;
MODEL_MODULES.movesAnalysisModels = movesAnalysisModels;
MODEL_MODULES.purchaseVendorModels = purchaseVendorModels;
MODEL_MODULES.purchaseOrderLineModels = purchaseOrderLineModels;
// Last of the purchase.order chain (purchase-accounting link).
MODEL_MODULES.purchaseAccountingModels = purchaseAccountingModels;
MODEL_MODULES.valuationChangeModels = valuationChangeModels;
MODEL_MODULES.pickingActionModels = pickingActionModels;
MODEL_MODULES.physicalInventoryModels = physicalInventoryModels;
MODEL_MODULES.locationFieldModels = locationFieldModels; // stock.location and product.category (valuation-changes.js)
MODEL_MODULES.pickingTypeModels = pickingTypeModels; // stock.warehouse (warehouse.js), stock.picking (picking-actions.js)
MODEL_MODULES.stockRuleModels = stockRuleModels; // stock.rule; stock.route (routes.js), stock.warehouse (picking-type.js)
MODEL_MODULES.productionWarehouseModels = productionWarehouseModels; // mrp.production (workorder.js)
MODEL_MODULES.lotSequenceModels = lotSequenceModels;
MODEL_MODULES.lotExpiryModels = lotExpiryModels;
MODEL_MODULES.packageModels = packageModels;
MODEL_MODULES.lotTraceModels = lotTraceModels;
MODEL_MODULES.lotValuationModels = {
  get 'stock.lot'() { return extendLotForProperties(extendLotForValuation(lotTraceModels['stock.lot'])); },
};
MODEL_MODULES.scrapModels = scrapModels;
MODEL_MODULES.batchExtensionModels = {
  get 'stock.picking.batch'() { return extendBatchForWave(batchModels['stock.picking.batch']); },
};
MODEL_MODULES.putawayModels = putawayModels;
MODEL_MODULES.pickingExtensionModels = {
  get 'stock.picking'() { return extendPickingForPutaway(extendPickingForWave(extendPickingForPackages(extendPickingForBatch(extendPickingForScrap(lotExpiryModels['stock.picking']))))); },
};
MODEL_MODULES.pickingCorrectionModels = {
  get 'stock.picking'() { return extendPickingForValueAdjustment(extendPickingForCorrectDone(extendPickingForCorrections(MODEL_MODULES.pickingExtensionModels['stock.picking']))); },
  get 'sale.order'() { return extendSaleOrderForDeadlines(quotePlusModels['sale.order']); },
  get 'purchase.order'() { return extendPurchaseOrderForDeadlines(purchaseAccountingModels['purchase.order']); },
};
MODEL_MODULES.saleOrderControlModels = {
  get 'sale.order'() { return extendSaleOrderControl(MODEL_MODULES.pickingCorrectionModels['sale.order']); },
};
MODEL_MODULES.productQuantityModels = {
  get product() { return extendProductForLotProperties(extendProductForReplenish(productQuantityModels.product)); },
};
MODEL_MODULES.inventoryInfoModels = {
  get product() { return extendProductForInventoryInfo(MODEL_MODULES.productQuantityModels.product); },
  get 'stock.picking'() { return extendPickingForLineNotes(MODEL_MODULES.pickingCorrectionModels['stock.picking']); },
};
MODEL_MODULES.productionLocationModels = {
  get product() { return extendProductForProductionLocation(MODEL_MODULES.inventoryInfoModels.product); },
  get 'mrp.production'() { return extendProductionForLocation(productionWarehouseModels['mrp.production']); },
};
MODEL_MODULES.quantRelocateModels = { get 'stock.quant'() { return extendQuantForRelocate(quantModels['stock.quant']); } };
MODEL_MODULES.productStockFigureModels = productStockFigureModels(MODEL_MODULES.productionLocationModels);
// Last of the stock.picking chain: product availability of deliveries and internal transfers.
MODEL_MODULES.pickingAvailabilityModels = {
  get 'stock.picking'() { return extendPickingForAllocation(extendPickingForAvailability(MODEL_MODULES.inventoryInfoModels['stock.picking'])); },
};
export const models = registerModels(withLocks(withCompany(composeModels(MODEL_MODULES))));

// Added here: it needs the finished purchase.order, which itself builds on accounting.js.
models['account.move'].form.buttons.push(linkBillButton);
for (const m of ['product', 'stock.lot', 'stock.location', 'stock.picking', 'stock.quant.package']) {
  const extra = m === 'stock.picking'
    ? { when: (r) => (r.move_ids ?? []).length > 0 }
    : m === 'stock.quant.package'
      ? { when: (_r, db) => inventoryFeature(db, 'group_stock_tracking_lot') }
      : {};
  models[m].form = { ...models[m].form, buttons: [...(models[m].form?.buttons ?? []), printLabelsButton(m, extra)] };
  models[m].listActions = [...(models[m].listActions ?? []), printLabelsListAction(m)];
}
// The product form's View Diagram opens the Stock Rules Report (Odoo action_open_routes_diagram).
models.product.form = { ...models.product.form, buttons: [...(models.product.form?.buttons ?? []), viewDiagramButton()] };

// A button's `when` is its precondition, not just whether it is shown: every caller (a stale form, a double click,
// a server action) runs through this check, so a hidden transition cannot run.
// The record is judged as stored, so a stale copy cannot pass for its old state.
for (const [name, model] of Object.entries(models)) {
  for (const b of model.form?.buttons ?? []) {
    if (!b.when || !b.run || b.run.checked) continue;
    const run = b.run;
    b.run = Object.assign((db, rec, ...rest) => {
      const current = (rec?.id && read(db, name, rec.id)) || rec;
      if (!b.when(current, db)) throw new Error((typeof b.unavailable === 'function' ? b.unavailable(current, db) : b.unavailable) || `${b.label} is not available for this record in its current state`);
      return run(db, current, ...rest);
    }, { checked: true });
  }
}
models['hr.leave'].guard = leaveGuard;
declareWorkflowFields(models);

const partnerListActions = [partnerCreateInvoiceAction, partnerCreateBillAction, partnerRegisterPaymentAction];
models['res.partner'].listActions = partnerListActions;
models['res.partner'].menuActions = partnerMenuActions;

// Views that need their own spec are offered only when the model has one (a missing kanban spec used to crash the screen).
const SPEC_VIEWS = ['kanban', 'calendar', 'gantt'];
export const viewsOf = (model) => {
  const def = models[model];
  const views = (def.views ?? ['kanban', 'list']).filter((v) => !SPEC_VIEWS.includes(v) || def[v]);
  return views.length ? views : ['list'];
};

const customers = {
  key: 'customers',
  label: 'Customers',
  model: 'res.partner',
  optionalList: ['followup_status', 'followup_next_action_date', 'last_reminder', 'followup_line_id', 'followup_reminder_type'],
  listActions: [
    {
      label: 'Customer Statement', requiresSelection: true,
      run: (db, ids) => ({ go: statementUrl(ids, { companyId: db.settings?.current_company_id ?? 1 }) }),
    },
    {
      label: 'Process follow-ups',
      requiresSelection: true,
      app: 'accounting',
      when: (db, user) => appOpen(db, user, 'accounting'),
      // Executed by ActionView through runBatchFollowUpsAction (server email delivery and commit); there is no `run`.
      batchFollowUp: true,
    },
    {
      label: 'Postpone',
      requiresSelection: true,
      app: 'accounting',
      when: (db, user) => appOpen(db, user, 'accounting'),
      wizard: () => postponeFollowUpWizardSpec(),
      run: (db, ids, values) => ({ db: postponeFollowUp(db, ids, values.date, { companyId: db.settings?.current_company_id ?? 1 }) }),
    },
    {
      label: 'Unpostpone',
      requiresSelection: true,
      app: 'accounting',
      when: (db, user) => appOpen(db, user, 'accounting'),
      run: (db, ids) => ({ db: unpostponeFollowUp(db, ids, { companyId: db.settings?.current_company_id ?? 1, at: today() }) }),
    },
    partnerCreateInvoiceAction,
    partnerRegisterPaymentAction,
  ],
};
const vendors = {
  key: 'vendors',
  label: 'Vendors',
  model: 'res.partner',
  defaults: { supplier_rank: 1 },
  listActions: [partnerCreateBillAction, partnerRegisterPaymentAction],
};
const products = { key: 'products', label: 'Products', model: 'product' };

/** The adjustment a physical count booked: a stock move in Odoo, so it is not listed with the receipts and deliveries. */
const isAppliedCount = (r) => r.origin === 'Physical Inventory' && r.state === 'done';

/**
 * A menu leaf is { key, label, model, view?, domain?, defaults? } or { key, label, type } for custom pages.
 * Top-level menus may group leaves under `children`.
 */
const allApps = [
  {
    id: 'discuss', name: 'Discuss', color: ['#f97316', '#db2777'],
    menus: [
      { key: 'channels', label: 'Channels', type: 'discuss' },
      { key: 'activities', label: 'Activities', model: 'mail.activity' },
    ],
  },
  {
    id: 'crm', name: 'CRM', color: ['#14b8a6', '#0e7490'],
    menus: [
      { label: 'Sales', children: [
        { key: 'pipeline', label: 'My Pipeline', model: 'crm.lead', domain: (r) => r.type !== 'lead' },
        { key: 'leads', label: 'Leads', model: 'crm.lead', domain: (r) => r.type === 'lead', defaults: { type: 'lead' } },
        { key: 'quotations', label: 'Quotations', model: 'sale.order' },
        customers,
      ] },
      { label: 'Reporting', children: [
        { key: 'analysis', label: 'Pipeline Analysis', model: 'crm.lead', view: 'graph', domain: (r) => r.type !== 'lead' },
        { key: 'forecast', label: 'Forecast', model: 'crm.lead', view: 'pivot', domain: (r) => r.type !== 'lead', groupBy: ['date_deadline', 'stage_id'], defaultFilters: ['upcoming'] },
      ] },
      { label: 'Configuration', children: [
        { key: 'stages', label: 'Stages', model: 'crm.stage' },
        { key: 'teams', label: 'Sales Teams', model: 'crm.team' },
        { key: 'lost-reasons', label: 'Lost Reasons', model: 'crm.lost.reason' },
      ] },
    ],
  },
  {
    id: 'sales', name: 'Sales', color: ['#f59e0b', '#dc2626'],
    menus: [
      { label: 'Orders', children: [
        { key: 'quotations', label: 'Quotations', model: 'sale.order' },
        { key: 'orders', label: 'Orders', model: 'sale.order', domain: (r) => r.state === 'sale' },
        customers,
      ] },
      { key: 'to-invoice', label: 'To Invoice', model: 'sale.order', domain: (r) => r.state === 'sale' && r.invoice_status === 'to_invoice' },
      { label: 'Products', children: [products, { key: 'pricelists', label: 'Pricelists', model: 'product.pricelist' }, { key: 'quote-templates', label: 'Quotation Templates', model: 'sale.order.template' }, { key: 'loyalty', label: 'Discount & Loyalty', model: 'loyalty.program' }, { key: 'cards', label: 'Coupons & Cards', model: 'loyalty.card' }] },
      { key: 'marketplaces', label: 'Marketplaces', model: 'marketplace.connector' },
      { label: 'Configuration', children: [{ key: 'attributes', label: 'Attributes', model: 'product.attribute' }, { key: 'attribute-values', label: 'Attribute Values', model: 'product.attribute.value' }, { key: 'product-categories', label: 'Product Categories', model: 'product.category' }, { key: 'product-tags', label: 'Product Tags', model: 'product.tag' }, { key: 'combo-choices', label: 'Combo Choices', model: 'product.combo' }] },
      { label: 'Reporting', children: [
        { key: 'report', label: 'Sales', model: 'sale.report', domain: (r) => r.state !== 'cancel' },
        { key: 'report-salespersons', label: 'Salespersons', model: 'sale.report', domain: (r) => r.state !== 'cancel', groupBy: ['user'] },
        { key: 'report-products', label: 'Products', model: 'sale.report', domain: (r) => r.state !== 'cancel', groupBy: ['product_id'] },
        { key: 'report-customers', label: 'Customers', model: 'sale.report', domain: (r) => r.state !== 'cancel', groupBy: ['partner_id'] },
      ] },
    ],
  },
  {
    id: 'accounting', name: 'Accounting', color: ['#ec4899', '#7c3aed'],
    menus: [
      { key: 'dashboard', label: 'Dashboard', type: 'dashboard' },
      { label: 'Customers', children: [
        {
          key: 'invoices',
          label: 'Invoices',
          model: 'account.move',
          domain: (r) => r.move_type === 'out_invoice',
          defaults: { move_type: 'out_invoice' },
          ...salesInvoiceView,
          emptyHelp: {
            title: 'Create a customer invoice',
            text: 'Create invoices, register payments and keep track of the discussions with your customers.',
          },
        },
        {
          key: 'credit-notes',
          label: 'Credit Notes',
          model: 'account.move',
          domain: (r) => r.move_type === 'out_refund',
          defaults: { move_type: 'out_refund' },
          ...creditNoteView,
        },
        { key: 'payments', label: 'Payments', model: 'account.payment', domain: (r) => r.partner_type === 'customer', defaults: { partner_type: 'customer', payment_type: 'inbound' }, ...customerPaymentView },
        {
          key: 'customer-products',
          label: 'Products',
          model: 'product',
          defaultFilters: ['sale_ok'],
          defaults: { sale_ok: true },
          list: ['name', 'default_code', 'tag_ids', 'barcode', 'company_id', 'list_price', 'taxes_id', 'cost', 'qty_available', 'categ_id', 'type', 'uom_id'],
          listFields: { cost: { optional: 'hide' } },
        },
        { ...customers, defaultFilters: ['customers'], defaults: { customer_rank: 1 } },
        { key: 'follow-ups', label: 'Follow-up Reports', type: 'report', report: 'followups' },
      ] },
      { label: 'Vendors', children: [
        {
          key: 'bills',
          label: 'Bills',
          model: 'account.move',
          domain: (r) => r.move_type === 'in_invoice',
          defaults: { move_type: 'in_invoice' },
          ...purchaseInvoiceView,
          emptyHelp: {
            title: 'Create a vendor bill',
            text: 'Create invoices, register payments and keep track of the discussions with your vendors.',
          },
        },
        {
          key: 'refunds',
          label: 'Refunds',
          model: 'account.move',
          domain: (r) => r.move_type === 'in_refund',
          defaults: { move_type: 'in_refund' },
          ...vendorRefundView,
        },
        { key: 'vendor-payments', label: 'Payments', model: 'account.payment', domain: (r) => r.partner_type === 'supplier', defaults: { partner_type: 'supplier', payment_type: 'outbound' }, ...vendorPaymentView },
        { key: 'checks', label: 'Checks', type: 'report', report: 'checks' },
        {
          key: 'vendor-products',
          label: 'Products',
          model: 'product',
          defaultFilters: ['purchase_ok'],
          defaults: { purchase_ok: true },
          list: ['name', 'default_code', 'tag_ids', 'barcode', 'company_id', 'list_price', 'cost', 'supplier_taxes_id', 'qty_available', 'categ_id', 'type', 'uom_id'],
          listFields: { list_price: { optional: 'hide' } },
        },
        { ...vendors, defaultFilters: ['vendors'], defaults: { supplier_rank: 1 } },
      ] },
      { label: 'Accounting', children: [
                { label: 'Transactions', children: [
          { key: 'entries', label: 'Journal Entries', model: 'account.move', ...journalEntriesView },
          { key: 'analytic-items', label: 'Analytic Items', model: 'account.analytic.line',
            list: ['date', 'name', 'account_id', 'plan_id', 'ref', 'general_account', 'move_id', 'product_id', 'partner_id', 'unit_amount', 'product_uom_id', 'company_id', 'amount'],
            listFields: { account_id: { optional: 'show' }, plan_id: { optional: 'show' }, ref: { optional: 'hide' }, general_account: { optional: 'hide' }, move_id: { optional: 'show' }, product_id: { optional: 'hide' }, partner_id: { optional: 'hide' }, unit_amount: { optional: 'hide' }, product_uom_id: { optional: 'hide' }, company_id: { optional: 'show' }, amount: { optional: 'show' } },
            listLabels: { unit_amount: 'Quantity', general_account: 'Financial Account', move_id: 'Journal Entry' },
            groupBy: ['account_id'], groupBys: ['date', 'account_id', 'plan_id', 'general_account', 'category', 'product_id', 'partner_id'],
            // As Odoo 20 (account_analytic_line_views.xml:59,95-99; live evidence E187): opens on "P&L Accounts", which
            // hides balance sheet items (an accrual's 'Accrued total'); removing the filter shows every item. The
            // analytic account's Gross Margin button (?rel=) opens unfiltered, as Odoo's account_analytic_line_action,
            // so its list adds up to the balance the button shows.
            filters: [...(models['account.analytic.line'].filters ?? []), [{ id: 'profit_loss_accounts', label: 'P&L Accounts', fn: (r, db) => isProfitLossAnalyticItem(db, r) }]],
            defaultFilters: ['profit_loss_accounts'], relDefaultFilters: [],
            defaults: { category: 'other', employee_id: null, unit_amount: 0 },
            form: {
              title: 'name',
              groups: [
                ['account_id', 'date', 'company_id'],
                ['amount', 'ref', 'partner_id', { field: 'unit_amount', label: 'Quantity' }, 'product_id', 'product_uom_id'],
                ['move_id', 'general_account', 'legacy_general_account', 'category'],
                ['employee_id', 'project_id', 'task_id'],
                ['billable', 'so_id', 'so_line_index', 'invoiced'],
                ['validated', 'validated_by', 'validated_on', 'timer_start'],
              ],
              chatter: true,
            },
          },
          { key: 'bank', label: 'Bank Transactions', model: 'account.bank.statement.line' },
          { key: 'statements', label: 'Bank Statements', model: 'account.bank.statement' },
          { key: 'batch-payments', label: 'Batch Payments', model: 'account.batch.payment' },
          { key: 'misc', label: 'Miscellaneous Entries', model: 'account.move', ...entriesSearch, domain: (r) => r.move_type === 'entry', defaults: { move_type: 'entry' } },
        ] },
                { label: 'Assets & Liabilities', children: [
          { key: 'assets', label: 'Assets', model: 'account.asset' },
          { key: 'loans', label: 'Loans', model: 'account.loan' },
          { key: 'consolidations', label: 'Consolidations', model: 'consolidation.chart' },
          { key: 'consolidation-periods', label: 'Consolidation Periods', model: 'consolidation.period' },
        ] },
                { label: 'Closing', children: [
          { key: 'reconcile', label: 'Reconcile', type: 'bankReconcile' },
          { key: 'tax-returns', label: 'Tax Returns', model: 'account.return', domain: (r, db) => !isAuditReturn(r, db) },
          { key: 'lock-dates', label: 'Lock Dates…', type: 'lockDates' },
          { key: 'secure-entries', label: 'Secure Entries', model: 'account.secure.entries.wizard' },
        ] },
      ] },
      { label: 'Review', children: [
        { label: 'Control', children: [
          { key: 'journal-items', label: 'Journal Items', type: 'report', report: 'journalItems' },
          { key: 'to-check', label: 'To Check', model: 'account.bank.statement.line', domain: (r) => r.state === 'to_check', defaults: { state: 'to_check' }, groupBy: ['journal_id'] },
          { key: 'unreconciled', label: 'Unreconciled', type: 'report', report: 'unreconciledItems', reviewMode: 'unreconciled' },
          {
            key: 'draft-entries',
            label: 'Draft Entries',
            model: 'account.move',
            ...entriesSearch,
            listActions: journalEntriesView.listActions.filter((a) => a.label === 'Mark as reviewed'),
            domain: (r) => r.state === 'draft',
            defaults: { state: 'draft' },
          },
          { key: 'audit-trail', label: 'Audit Trail', type: 'report', report: 'audit' },
          { key: 'journal-audit', label: 'Journal Audit', type: 'report', report: 'journalAudit' },
          { key: 'inalterability-check', label: 'Data Inalterability Check', type: 'report', report: 'inalterability' },
        ] },
                { label: 'Audit', children: [
          {
            key: 'working-files',
            label: 'Working Files',
            model: 'account.return',
            domain: (r, db) => isAuditReturn(r, db),
            defaultFilters: ['ongoing', 'paused'],
            defaults: { audit_status: 'ongoing' },
          },
          { key: 'annual-report', label: 'Annual Report', model: 'audit.report' },
        ] },
                { label: 'Inventory', children: [
          { key: 'inventory-valuation', label: 'Inventory Valuation', type: 'report', report: 'valuation' },
        ] },
                { label: 'Regularization Entries', children: [
          { key: 'unrealized-currencies', label: 'Unrealized Currencies', type: 'report', report: 'unrealizedCurrencies' },
          { key: 'deferred-revenue-report', label: 'Deferred Revenues', type: 'report', report: 'deferredRevenue' },
          { key: 'deferred-expense-report', label: 'Deferred Expenses', type: 'report', report: 'deferredExpense' },
        ] },
                { label: 'Sales', children: [
          { key: 'invoices-to-be-issued', label: 'Invoices To Be Issued', type: 'report', report: 'invoicesToBeIssued' },
          { key: 'invoiced-not-delivered', label: 'Invoiced Not Delivered', type: 'report', report: 'invoicedNotDelivered' },
        ] },
      ] },
      { label: 'Reporting', children: [
                { label: 'Statement Reports', children: [
          { key: 'cash-flow', label: 'Cash Flow Statement', type: 'report', report: 'cashflow' },
          { key: 'pnl', label: 'Profit and Loss', type: 'report', report: 'pnl' },
          { key: 'balance-sheet', label: 'Balance Sheet', type: 'report', report: 'balance' },
          { key: 'depreciation-schedule', label: 'Depreciation Schedule', type: 'report', report: 'depreciation' },
        ] },
                { label: 'Ledgers', children: [
          { key: 'general-ledger', label: 'General Ledger', type: 'report', report: 'ledger' },
          { key: 'trial-balance', label: 'Trial Balance', type: 'report', report: 'trial' },
        ] },
                { label: 'Partner Reports', children: [
          { key: 'partner-ledger', label: 'Partner Ledger', type: 'report', report: 'partnerReceivable' },
          { key: 'customer-statement', label: 'Customer Statement', type: 'report', report: 'customerStatement' },
          { key: 'aged-receivable', label: 'Aged Receivable', type: 'report', report: 'agedReceivable' },
          { key: 'aged-payable', label: 'Aged Payable', type: 'report', report: 'agedPayable' },
          { key: 'follow-ups', label: 'Follow-up Reports', type: 'report', report: 'followups' },
        ] },
                { label: 'Taxes & Fiscal', children: [
          { key: 'tax-report', label: 'Tax Report', type: 'report', report: 'tax' },
          { key: 'fiscal-report', label: 'Fiscal Report', type: 'report', report: 'fiscal' },
        ] },
                { label: 'Management', children: [
          { key: 'invoice-analysis', label: 'Invoice Analysis', model: 'account.invoice.report', view: 'pivot' },
          { key: 'loans-analysis', label: 'Loans Analysis', type: 'report', report: 'loansAnalysis' },
          { key: 'cashflow-analysis', label: 'Cashflow Analysis', type: 'report', report: 'cashflowAnalysis' },
          { key: 'analytic-report', label: 'Analytic Report', type: 'report', report: 'analytic' },
          { key: 'executive-summary', label: 'Executive Summary', type: 'report', report: 'executive' },
          { key: 'budget-report', label: 'Budget vs Actual', type: 'report', report: 'budget' },
        ] },
      ] },
      { label: 'Configuration', children: [
        { key: 'deferred-revenues', label: 'Deferred Revenues', model: 'account.deferral', domain: (r) => r.kind === 'revenue', defaults: { kind: 'revenue' }, hidden: true },
        { key: 'deferred-expenses', label: 'Deferred Expenses', model: 'account.deferral', domain: (r) => r.kind === 'expense', defaults: { kind: 'expense' }, hidden: true },
        { key: 'deferrals', label: 'Deferrals', model: 'account.deferral', hidden: true },
        { key: 'settings', label: 'Settings', type: 'settings' },
                { label: 'Invoicing', children: [
          { key: 'payment-terms', label: 'Payment Terms', model: 'account.payment.term' },
          { key: 'incoterms', label: 'Incoterms', model: 'account.incoterm' },
          { key: 'product-categories', label: 'Product Categories', model: 'product.category' },
        ] },
                { label: 'Accounting', children: [
          { key: 'accounting-reports', label: 'Accounting Reports', model: 'account.report' },
          { key: 'report-snapshots', label: 'Report Snapshots', model: 'account.report.snapshot' },
          { key: 'report-snapshot-view', label: 'Report Snapshots', type: 'report', report: 'snapshot', hidden: true },
          { key: 'accounting-report-lines', label: 'Accounting Report Lines', model: 'account.report.line', hidden: true },
          { key: 'accounting-report-expressions', label: 'Accounting Report Expressions', model: 'account.report.expression', hidden: true },
          { key: 'accounting-report-columns', label: 'Accounting Report Columns', model: 'account.report.column', hidden: true },
          { key: 'report-filters', label: 'Saved Report Filters', model: 'account.report.filter', hidden: true },
          { key: 'horizontal-groups', label: 'Horizontal Groups', model: 'account.report.horizontal.group' },
          { key: 'configurable-report-view', label: 'Accounting Report', type: 'report', report: 'configurable', hidden: true },
          { key: 'accounts', label: 'Chart of Accounts', model: 'account.account', includeInactiveParents: true },
          { key: 'account-groups', label: 'Account Groups', model: 'account.group' },
          { key: 'taxes', label: 'Taxes', model: 'account.tax', view: 'list', defaultFilters: ['sale', 'purchase'], includeArchived: true },
          { key: 'tax-groups', label: 'Tax Groups', model: 'account.tax.group' },
          { key: 'journals', label: 'Journals', model: 'account.journal', view: 'list' },
          { key: 'multi-ledger', label: 'Multi-Ledger', model: 'account.journal.group' },
          { key: 'currencies', label: 'Currencies', model: 'res.currency' },
          { key: 'fiscal-positions', label: 'Fiscal Positions', model: 'account.fiscal.position', view: 'list' },
          { key: 'country-groups', label: 'Country Groups', model: 'res.country.group' },
          { key: 'fiscal-categories', label: 'Fiscal Categories', model: 'account.fiscal.category' },
          { key: 'account-fiscal-rates', label: 'Fiscal Rates', model: 'account.account.fiscal.rate', hidden: true },
          { key: 'tax-units', label: 'Tax Units', model: 'account.tax.unit' },
          { key: 'cash-roundings', label: 'Rounding Methods', model: 'account.cash.rounding' },
          { key: 'fiscal-years', label: 'Fiscal Years', model: 'account.fiscal.year' },
          { key: 'asset-groups', label: 'Asset Groups', model: 'account.asset.group' },
          { key: 'depreciation-models', label: 'Depreciation Models', model: 'account.asset.model' },
          { key: 'account-tags', label: 'Account Tags', model: 'account.account.tag' },
          { key: 'return-types', label: 'Return Types', model: 'account.return.type' },
          { key: 'return-checks', label: 'Checks', model: 'account.return.check.template' },
          { key: 'budgets', label: 'Budgets', model: 'account.budget' },
          { key: 'financial-budgets', label: 'Financial Budgets', model: 'account.report.budget' },
          { key: 'reconcile-models', label: 'Reconciliation Models', model: 'account.reconcile.model', listLabels: { match_journal_ids: 'Journals' } },
          { key: 'followup-levels', label: 'Invoice Reminders', model: 'account.followup.level' },
          { key: 'banks', label: 'Banks', model: 'res.bank' },
          { key: 'bank-accounts', label: 'Bank Accounts', model: 'res.partner.bank' },
        ] },
                { label: 'Analytic Accounting', children: [
          { key: 'analytic-distribution-models', label: 'Analytic Distribution Models', model: 'account.analytic.distribution.model' },
          { key: 'analytic', label: 'Analytic Accounts', model: 'account.analytic.account' },
          { key: 'analytic-plans', label: 'Analytic Plans', model: 'account.analytic.plan' },
        ] },
        { label: 'Payments', children: [
          { key: 'payment-providers', label: 'Payment Providers', model: 'payment.provider' },
          { key: 'payment-methods', label: 'Payment Methods', model: 'payment.method' },
        ] },
        { key: 'online-sync', label: 'Online Synchronization', model: 'account.online.link' },
      ] },
    ],
  },
  {
    id: 'purchase', name: 'Purchase', color: ['#64748b', '#0f766e'],
    menus: [
      { label: 'Orders', children: [
        { key: 'rfq', label: 'Requests for Quotation', model: 'purchase.order' },
        { key: 'po', label: 'Purchase Orders', model: 'purchase.order', domain: (r) => r.state === 'purchase' },
        { key: 'agreements', label: 'Purchase Agreements', model: 'purchase.requisition' },
        vendors,
      ] },
      { label: 'Products', children: [products] },
      { label: 'Reporting', children: [{ key: 'report', label: 'Purchase', model: 'purchase.report', view: 'graph' }] },
      { label: 'Configuration', children: [
        { key: 'settings', label: 'Settings', type: 'settings', block: 'vendor_bills' },
        { key: 'vendor-pricelists', label: 'Vendor Pricelists', model: 'product.supplierinfo' },
        { label: 'Products', children: [
          { key: 'attributes', label: 'Attributes', model: 'product.attribute' },
          { key: 'product-categories', label: 'Product Categories', model: 'product.category' },
          { key: 'uoms', label: 'Units & Packagings', model: 'uom.uom' },
          { key: 'packagings', label: 'Packagings', model: 'product.packaging' },
        ] },
      ] },
    ],
  },
  {
    id: 'inventory', name: 'Inventory', color: ['#a855f7', '#be185d'],
    menus: [
      { key: 'overview', label: 'Overview', type: 'report', report: 'inventoryOverview' },
      { label: 'Operations', children: [
        { key: 'transfers', label: 'Transfers', model: 'stock.picking' },
        { key: 'replenishment', label: 'Replenishment', model: 'stock.warehouse.orderpoint' },
        { key: 'scrap', label: 'Scrap', model: 'stock.scrap' },
        { key: 'receipts', label: 'Receipts', model: 'stock.picking', domain: (r) => r.picking_type === 'incoming' && !isAppliedCount(r), defaults: { picking_type: 'incoming' } },
        { key: 'deliveries', label: 'Deliveries', model: 'stock.picking', domain: (r) => r.picking_type === 'outgoing' && !isAppliedCount(r), defaults: { picking_type: 'outgoing' } },
        { key: 'internal', label: 'Internal', model: 'stock.picking', domain: (r) => r.picking_type === 'internal', defaults: { picking_type: 'internal' } },
        { key: 'physical-inventory', label: 'Physical Inventory', model: 'stock.quant' },
        { key: 'inventory-counts', label: 'Inventory Counts', model: 'stock.inventory.count', domain: (r) => !r.sheet_id },
      ] },
      { key: 'products', label: 'Products', model: 'product' },
      { key: 'stock', label: 'Stock', model: 'product', view: 'list', ...stockReportView },
      { key: 'lots', label: 'Lots/Serial Numbers', model: 'stock.lot', feature: 'group_stock_production_lot' },
      { key: 'batches', label: 'Batch Transfers', model: 'stock.picking.batch', feature: 'group_stock_picking_batch', domain: (r) => !r.is_wave, defaults: { is_wave: false } },
      { key: 'waves', label: 'Wave Transfers', model: 'stock.picking.batch', feature: 'group_stock_picking_batch', domain: (r) => Boolean(r.is_wave), defaults: { is_wave: true } },
      { key: 'packages', label: 'Packages', model: 'stock.quant.package', feature: 'group_stock_tracking_lot' },
      { key: 'landed', label: 'Landed Costs', model: 'stock.landed.cost' },
      { key: 'valuation', label: 'Inventory Valuation', model: 'stock.valuation.layer', filters: [[{ id: 'remaining', label: 'Remaining', fn: (r) => r.remaining_qty > 1e-8 }]] },
      { label: 'Configuration', children: [{ key: 'settings', label: 'Settings', type: 'settings', block: 'inventory_operations' }, { key: 'attributes', label: 'Attributes', model: 'product.attribute' }, { key: 'attribute-values', label: 'Attribute Values', model: 'product.attribute.value' }, { key: 'product-categories', label: 'Product Categories', model: 'product.category' }, { key: 'product-tags', label: 'Product Tags', model: 'product.tag' }, { key: 'scrap-reason-tags', label: 'Scrap Reason Tags', model: 'stock.scrap.reason.tag' }, { key: 'package-types', label: 'Package Types', model: 'stock.package.type' }, { key: 'carriers', label: 'Delivery Methods', model: 'delivery.carrier' }, { key: 'warehouses', label: 'Warehouses', model: 'stock.warehouse' }, { key: 'operation-types', label: 'Operation Types', model: 'stock.picking.type' }, { key: 'locations', label: 'Locations', model: 'stock.location', feature: 'group_stock_multi_locations' }, { key: 'storage-categories', label: 'Storage Categories', model: 'stock.storage.category', feature: 'group_stock_multi_locations' }, { key: 'putaway-rules', label: 'Putaway Rules', model: 'stock.putaway.rule', feature: 'group_stock_multi_locations' }, { key: 'routes', label: 'Routes', model: 'stock.route', feature: 'group_stock_adv_location' }, { key: 'rules', label: 'Rules', model: 'stock.rule', feature: 'group_stock_adv_location' }, { key: 'uom-categories', label: 'UoM Categories', model: 'uom.category' }, { key: 'uoms', label: 'Units of Measure', model: 'uom.uom' }, { key: 'packagings', label: 'Packagings', model: 'product.packaging' }] },
      { label: 'Reporting', children: [
        { key: 'moves-history', label: 'Moves History', type: 'report', report: 'inventoryMoves' },
        { key: 'moves-analysis', label: 'Moves Analysis', model: 'stock.move.analysis', view: 'pivot' },
        { key: 'stock-by-location', label: 'Locations', type: 'report', report: 'stockByLocation', feature: 'group_stock_multi_locations' },
        { key: 'report', label: 'Stock', model: 'product', view: 'pivot', domain: (r) => r.type === 'goods' },
        { key: 'valuation-report', label: 'Valuation', type: 'report', report: 'valuation' },
        valuationAdjustmentsMenu,
        { key: 'unit-cost-history', label: 'Unit Cost History', type: 'report', report: 'unitCostHistory', hidden: true },
        { key: 'forecast', label: 'Forecasted', type: 'report', report: 'forecastReport', hidden: true },
        { key: 'stock-rules', label: 'Stock Rules Report', type: 'report', report: 'stockRulesReport', hidden: true },
        { key: 'allocation', label: 'Allocation', type: 'report', report: 'allocation', hidden: true },
      ] },
    ],
  },
  {
    id: 'contacts', name: 'Contacts', color: ['#6366f1', '#4338ca'],
    menus: [
      { key: 'contacts', label: 'Contacts', model: 'res.partner' },
      { key: 'bank-accounts', label: 'Bank Accounts', model: 'res.partner.bank' },
      { label: 'Configuration', children: [
        { key: 'tags', label: 'Tags', model: 'res.partner.category' },
        { key: 'industries', label: 'Industries', model: 'res.partner.industry' },
        { key: 'banks', label: 'Banks', model: 'res.bank' },
      ] },
    ],
  },
  { id: 'calendar', name: 'Calendar', color: ['#0ea5e9', '#1d4ed8'], menus: [{ key: 'meetings', label: 'Meetings', model: 'calendar.event' }] },
  {
    id: 'project', name: 'Project', color: ['#22c55e', '#15803d'],
    menus: [
      { key: 'projects', label: 'Projects', model: 'project.project' },
      { key: 'tasks', label: 'All Tasks', model: 'project.task' },
      { key: 'milestones', label: 'Milestones', model: 'project.milestone' },
      { key: 'updates', label: 'Project Updates', model: 'project.update' },
      { key: 'recurring', label: 'Recurring Tasks', model: 'project.recurrence' },
      { key: 'report', label: 'Reporting', model: 'project.task', view: 'pivot' },
      { label: 'Configuration', children: [
        { key: 'stages', label: 'Task Stages', model: 'project.task.type' },
        { key: 'tags', label: 'Tags', model: 'project.tags' },
      ] },
    ],
  },
  {
    id: 'helpdesk', name: 'Helpdesk', color: ['#f97316', '#b91c1c'],
    menus: [
      { key: 'tickets', label: 'Tickets', model: 'helpdesk.ticket' },
      { key: 'report', label: 'Reporting', model: 'helpdesk.ticket', view: 'graph' },
      { label: 'Configuration', children: [{ key: 'teams', label: 'Helpdesk Teams', model: 'helpdesk.team' }, { key: 'sla', label: 'SLA Policies', model: 'helpdesk.sla' }] },
    ],
  },
  {
    id: 'employees', name: 'Employees', color: ['#06b6d4', '#4f46e5'],
    menus: [
      { key: 'employees', label: 'Employees', model: 'hr.employee' },
      { key: 'departments', label: 'Departments', model: 'hr.department' },
      { label: 'Configuration', children: [
        { key: 'calendars', label: 'Working Schedules', model: 'resource.calendar' },
        { key: 'public-holidays', label: 'Public Holidays', model: 'resource.calendar.leaves' },
      ] },
    ],
  },
  {
    id: 'manufacturing', name: 'Manufacturing', color: ['#10b981', '#0e7490'],
    menus: [
      { key: 'orders', label: 'Manufacturing Orders', model: 'mrp.production' },
      { key: 'workorders', label: 'Work Orders', model: 'mrp.workorder' },
      { key: 'boms', label: 'Bills of Materials', model: 'mrp.bom' },
      { key: 'workcenters', label: 'Work Centers', model: 'mrp.workcenter' },
      { key: 'unbuild', label: 'Unbuild Orders', model: 'mrp.unbuild' },
      { key: 'scrap', label: 'Scrap Orders', model: 'stock.scrap' },
      { key: 'products', label: 'Products', model: 'product' },
    ],
  },
  { id: 'kitchen', name: 'Kitchen Display', color: ['#f97316', '#b91c1c'], menus: [{ key: 'display', label: 'Kitchen Display', type: 'kitchen' }] },
  {
    id: 'pos', name: 'Point of Sale', color: ['#fbbf24', '#ea580c'],
    menus: [
      { key: 'register', label: 'Register', type: 'pos' },
      { key: 'orders', label: 'Orders', model: 'pos.order' },
      { key: 'sessions', label: 'Sessions', model: 'pos.session' },
      { key: 'report', label: 'Reporting', model: 'pos.order', view: 'graph' },
      { label: 'Configuration', children: [
        { key: 'pos-config', label: 'Point of Sale', model: 'pos.config' },
        { key: 'payment-methods', label: 'Payment Methods', model: 'pos.payment.method' },
        { key: 'pos-categories', label: 'PoS Product Categories', model: 'pos.category' },
        { key: 'presets', label: 'Presets', model: 'pos.preset' },
        { key: 'cash-roundings', label: 'Rounding Methods', model: 'account.cash.rounding' },
        { key: 'floors', label: 'Floors', model: 'restaurant.floor' },
      ] },
    ],
  },
  {
    id: 'expenses', name: 'Expenses', color: ['#38bdf8', '#7c3aed'],
    menus: [
      { key: 'mine', label: 'My Expenses', model: 'hr.expense' },
      { key: 'sheets', label: 'My Reports', model: 'hr.expense.sheet' },
      { key: 'sheets-to-approve', label: 'Reports to Approve', model: 'hr.expense.sheet', domain: (r) => r.state === 'submit' },
      { key: 'to-approve', label: 'To Approve', model: 'hr.expense', domain: (r) => r.state === 'submitted' },
      { key: 'report', label: 'Reporting', model: 'hr.expense', view: 'pivot' },
    ],
  },
  {
    id: 'timeoff', name: 'Time Off', color: ['#f472b6', '#0284c7'],
    menus: [
      { key: 'leaves', label: 'My Time Off', model: 'hr.leave' },
      { key: 'to-approve', label: 'To Approve', model: 'hr.leave', view: 'list', domain: (r) => r.state === 'confirm' },
      { key: 'allocations', label: 'Allocations', model: 'hr.leave.allocation' },
      { key: 'report', label: 'Reporting', model: 'hr.leave', view: 'pivot' },
      { label: 'Configuration', children: [
        { key: 'types', label: 'Time Off Types', model: 'hr.work.entry.type' },
        { key: 'public-holidays', label: 'Public Holidays', model: 'resource.calendar.leaves' },
      ] },
    ],
  },
  {
    id: 'recruitment', name: 'Recruitment', color: ['#2dd4bf', '#4338ca'],
    menus: [
      { key: 'jobs', label: 'Job Positions', model: 'hr.job' },
      { key: 'applications', label: 'Applications', model: 'hr.applicant' },
    ],
  },
  {
    id: 'timesheets', name: 'Timesheets', color: ['#0f766e', '#1e3a8a'],
    menus: [
      { key: 'timesheets', label: 'My Timesheets', model: 'account.analytic.line', domain: (r) => !r.move_id && (r.category ?? 'timesheet') === 'timesheet' },
      { key: 'to-validate', label: 'To Validate', model: 'account.analytic.line', domain: (r) => !r.move_id && (r.category ?? 'timesheet') === 'timesheet' && !r.validated },
      { key: 'report', label: 'Reporting', model: 'account.analytic.line', view: 'pivot', domain: (r) => !r.move_id && (r.category ?? 'timesheet') === 'timesheet' },
    ],
  },
  {
    id: 'events', name: 'Events', color: ['#fb7185', '#f59e0b'],
    menus: [
      { key: 'events', label: 'Events', model: 'event.event' },
      { key: 'attendees', label: 'Attendees', model: 'event.registration' },
      { key: 'talks', label: 'Talks', model: 'event.track' },
      { label: 'Exhibitors', children: [{ key: 'sponsors', label: 'Sponsors', model: 'event.sponsor' }, { key: 'booths', label: 'Booths', model: 'event.booth' }] },
      { key: 'questions', label: 'Questions', model: 'event.question' },
    ],
  },
  {
    id: 'subscriptions', name: 'Subscriptions', color: ['#f97316', '#16a34a'],
    menus: [
      { key: 'subscriptions', label: 'Subscriptions', model: 'sale.subscription' },
      { key: 'report', label: 'Reporting', model: 'sale.subscription', view: 'pivot' },
      { label: 'Configuration', children: [{ key: 'plans', label: 'Recurring Plans', model: 'sale.subscription.plan' }] },
    ],
  },
  {
    id: 'payroll', name: 'Payroll', color: ['#a3e635', '#0f766e'],
    menus: [
      { key: 'batches', label: 'Payslip Batches', model: 'hr.payslip.run' },
      { key: 'payslips', label: 'Payslips', model: 'hr.payslip' },
      { key: 'contracts', label: 'Contracts', model: 'hr.contract' },
      { label: 'Configuration', children: [{ key: 'structures', label: 'Salary Structures', model: 'hr.payroll.structure' }, { key: 'input-types', label: 'Other Input Types', model: 'hr.payslip.input.type' }] },
      { key: 'report', label: 'Reporting', model: 'hr.payslip', view: 'pivot' },
    ],
  },
  {
    id: 'marketing', name: 'Email Marketing', color: ['#8b5cf6', '#2563eb'],
    menus: [
      { key: 'mailings', label: 'Mailings', model: 'mailing.mailing' },
      { label: 'Recipients', children: [
        { key: 'lists', label: 'Mailing Lists', model: 'mailing.list' },
        { key: 'contacts', label: 'Mailing Contacts', model: 'mailing.contact' },
        { key: 'blacklist', label: 'Blacklist', model: 'mail.blacklist' },
      ] },
      { label: 'Reporting', children: [{ key: 'traces', label: 'Mailing Traces', model: 'mailing.trace' }] },
    ],
  },
  { id: 'sign', name: 'Sign', color: ['#0ea5e9', '#0f172a'], menus: [{ key: 'documents', label: 'Documents to Sign', model: 'sign.request' }, { key: 'templates', label: 'Templates', model: 'sign.template' }] },
  { id: 'documents', name: 'Documents', color: ['#f59e0b', '#be123c'], menus: [{ key: 'all', label: 'Documents', model: 'documents.document' }, { key: 'requests', label: 'Request Document', model: 'documents.document', domain: (r) => r.is_request, defaults: { is_request: true } }, { label: 'Configuration', children: [{ key: 'folders', label: 'Workspaces', model: 'documents.folder' }, { key: 'workflow-actions', label: 'Workflow Actions', model: 'documents.workflow.rule' }, { key: 'tags', label: 'Tags', model: 'documents.tag' }, { key: 'shares', label: 'Share Links', model: 'documents.share' }] }] },
  {
    id: 'planning', name: 'Planning', color: ['#facc15', '#0d9488'],
    menus: [
      { key: 'schedule', label: 'Schedule', model: 'planning.slot' },
      { key: 'report', label: 'Reporting', model: 'planning.slot', view: 'pivot' },
      { label: 'Configuration', children: [{ key: 'templates', label: 'Shift Templates', model: 'planning.template' }] },
    ],
  },
  {
    id: 'rental', name: 'Rental', color: ['#ef4444', '#7c2d12'],
    menus: [
      { key: 'orders', label: 'Rental Orders', model: 'sale.rental' },
      { key: 'schedule', label: 'Schedule', model: 'sale.rental', view: 'gantt' },
      { key: 'deposits', label: 'Security Deposits', model: 'rental.deposit' },
      { key: 'report', label: 'Reporting', model: 'sale.rental', view: 'pivot' },
      { label: 'Configuration', children: [{ key: 'pricing', label: 'Rental Pricing', model: 'rental.pricing' }] },
    ],
  },
  {
    id: 'appointments', name: 'Appointments', color: ['#22d3ee', '#7c3aed'],
    menus: [
      { key: 'bookings', label: 'Bookings', model: 'appointment.booking' },
      { key: 'types', label: 'Appointment Types', model: 'appointment.type' },
      { key: 'report', label: 'Reporting', model: 'appointment.booking', view: 'pivot' },
    ],
  },
  {
    id: 'website', name: 'Website', color: ['#14b8a6', '#2563eb'],
    menus: [
      { key: 'site', label: 'Site', type: 'website' },
      { key: 'pages', label: 'Pages', model: 'website.page' },
      { key: 'menus', label: 'Menus', model: 'website.menu' },
      { key: 'redirects', label: 'Redirects', model: 'website.redirect' },
      { key: 'snippets', label: 'Building Blocks', model: 'website.snippet' },
      { label: 'eCommerce', children: [
        { key: 'shop_products', label: 'Products', model: 'product', view: 'kanban', domain: (r) => r.sale_ok !== false, defaults: { sale_ok: true, is_published: true } },
        { key: 'shop_categories', label: 'Product Categories', model: 'product.public.category' },
        { key: 'providers', label: 'Payment Providers', model: 'payment.provider' },
        { key: 'orders', label: 'Orders', model: 'sale.order', domain: (r) => r.source === 'website' },
      ] },
      { label: 'Blog', children: [
        { key: 'blog_posts', label: 'Posts', model: 'blog.post' },
        { key: 'blogs', label: 'Blogs', model: 'blog.blog' },
      ] },
      { label: 'Forum', children: [
        { key: 'forum_posts', label: 'Posts', model: 'forum.post' },
        { key: 'forums', label: 'Forums', model: 'forum.forum' },
      ] },
    ],
  },
  { id: 'barcode', name: 'Barcode', color: ['#334155', '#0f172a'], menus: [{ key: 'scan', label: 'Inventory Count', type: 'barcode' }] },
  { id: 'shopfloor', name: 'Shop Floor', color: ['#0891b2', '#065f46'], menus: [{ key: 'operations', label: 'Operations', type: 'shopfloor' }] },
  { id: 'dashboards', name: 'Dashboards', color: ['#6366f1', '#db2777'], menus: [{ key: 'overview', label: 'Overview', type: 'overview' }] },
  {
    id: 'maintenance', name: 'Maintenance', color: ['#f59e0b', '#475569'],
    menus: [
      { key: 'requests', label: 'Maintenance Requests', model: 'maintenance.request' },
      { key: 'equipment', label: 'Equipment', model: 'maintenance.equipment' },
    ],
  },
  {
    id: 'quality', name: 'Quality', color: ['#22c55e', '#1e40af'],
    menus: [
      { key: 'points', label: 'Control Points', model: 'quality.point' },
      { key: 'checks', label: 'Quality Checks', model: 'quality.check' },
      { key: 'alerts', label: 'Quality Alerts', model: 'quality.alert' },
    ],
  },
  {
    id: 'fleet', name: 'Fleet', color: ['#64748b', '#0ea5e9'],
    menus: [
      { key: 'vehicles', label: 'Vehicles', model: 'fleet.vehicle' },
      { key: 'services', label: 'Services', model: 'fleet.service' },
      { key: 'contracts', label: 'Contracts', model: 'fleet.contract' },
      { key: 'odometer', label: 'Odometer', model: 'fleet.odometer' },
      { key: 'fuel', label: 'Fuel Logs', model: 'fleet.fuel.log' },
    ],
  },
  {
    id: 'attendances', name: 'Attendances', color: ['#10b981', '#f97316'],
    menus: [
      { key: 'kiosk', label: 'Kiosk Mode', type: 'kiosk' },
      { key: 'attendances', label: 'Attendances', model: 'hr.attendance' },
      { key: 'overtime', label: 'Overtime to Approve', model: 'hr.attendance', domain: (r) => r.overtime_status === 'to_approve' },
      { label: 'Configuration', children: [{ key: 'overtime-rules', label: 'Overtime Rules', model: 'hr.attendance.overtime.rule' }] },
    ],
  },
  { id: 'appraisals', name: 'Appraisals', color: ['#e879f9', '#4f46e5'], menus: [{ key: 'appraisals', label: 'Appraisals', model: 'hr.appraisal' }, { key: 'goals', label: 'Goals', model: 'hr.appraisal.goal' }, { label: 'Configuration', children: [{ key: 'templates', label: 'Appraisal Templates', model: 'hr.appraisal.template' }] }] },
  {
    id: 'surveys', name: 'Surveys', color: ['#06b6d4', '#ea580c'],
    menus: [
      { key: 'surveys', label: 'Surveys', model: 'survey.survey' },
      { key: 'take', label: 'Take a Survey', type: 'surveytake' },
      { key: 'answers', label: 'Participations', model: 'survey.answer' },
      { key: 'results', label: 'Results', type: 'surveyresults' },
    ],
  },
  {
    id: 'lunch', name: 'Lunch', color: ['#fb923c', '#16a34a'],
    menus: [
      { key: 'orders', label: 'My Orders', model: 'lunch.order' },
      { key: 'products', label: 'Products', model: 'lunch.product', view: 'kanban' },
      { label: 'Manager', children: [
        { key: 'today', label: "Today's Orders", model: 'lunch.order', view: 'list', domain: (r) => r.date === today() },
        { key: 'vendors', label: 'Vendors', model: 'lunch.supplier' },
        { key: 'cashmoves', label: 'Cash Moves', model: 'lunch.cashmove' },
        { key: 'accounts', label: 'Control Accounts', model: 'lunch.cashmove', view: 'pivot' },
        { key: 'alerts', label: 'Alerts', model: 'lunch.alert' },
      ] },
    ],
  },
  { id: 'approvals', name: 'Approvals', color: ['#84cc16', '#0f766e'], menus: [{ key: 'requests', label: 'Approvals', model: 'approval.request' }, { label: 'Configuration', children: [{ key: 'approval-types', label: 'Approval Types', model: 'approval.category' }] }] },
  { id: 'repairs', name: 'Repairs', color: ['#78716c', '#dc2626'], menus: [{ key: 'orders', label: 'Repair Orders', model: 'repair.order' }] },
  { id: 'fieldservice', name: 'Field Service', color: ['#0d9488', '#ca8a04'], menus: [{ key: 'tasks', label: 'Field Service Tasks', model: 'fsm.task' }] },
  { id: 'frontdesk', name: 'Frontdesk', color: ['#a78bfa', '#0369a1'], menus: [{ key: 'visitors', label: 'Visitors', model: 'frontdesk.visitor' }, { label: 'Configuration', children: [{ key: 'stations', label: 'Stations', model: 'frontdesk.station' }] }] },
  { id: 'elearning', name: 'eLearning', color: ['#f43f5e', '#1d4ed8'], menus: [{ key: 'courses', label: 'Courses', model: 'slide.channel' }, { key: 'attendees', label: 'Attendees', model: 'slide.channel.partner' }] },
  {
    id: 'livechat', name: 'Live Chat', color: ['#38bdf8', '#7c3aed'],
    menus: [
      { key: 'sessions', label: 'Sessions', model: 'livechat.session' },
      { label: 'Configuration', children: [
        { key: 'channels', label: 'Channels', model: 'livechat.channel' },
        { key: 'canned', label: 'Canned Responses', model: 'livechat.canned' },
        { key: 'chatbots', label: 'Chatbots', model: 'livechat.chatbot' },
      ] },
      { key: 'report', label: 'Report', model: 'livechat.session', view: 'pivot' },
    ],
  },
  { id: 'sms', name: 'SMS Marketing', color: ['#a855f7', '#f43f5e'], menus: [{ key: 'campaigns', label: 'SMS Campaigns', model: 'sms.campaign', domain: (r) => !r.followup_sms && !r.delivery_picking_id }, { key: 'traces', label: 'SMS Traces', model: 'sms.trace' }, { key: 'blacklist', label: 'Blacklisted Numbers', model: 'phone.blacklist' }] },
  {
    id: 'whatsapp', name: 'WhatsApp', color: ['#22c55e', '#0f766e'],
    menus: [
      { key: 'messages', label: 'Messages', model: 'whatsapp.message' },
      { key: 'templates', label: 'Templates', model: 'whatsapp.template' },
      { key: 'conversations', label: 'Conversations', model: 'whatsapp.message', view: 'list', groupBy: ['phone'] },
    ],
  },
  { id: 'social', name: 'Social Marketing', color: ['#3b82f6', '#ec4899'], menus: [{ key: 'posts', label: 'Posts', model: 'social.post' }, { key: 'accounts', label: 'Social Accounts', model: 'social.account' }] },
  { id: 'automation', name: 'Marketing Automation', color: ['#f97316', '#4f46e5'], menus: [{ key: 'campaigns', label: 'Campaigns', model: 'marketing.campaign' }, { key: 'participants', label: 'Participants', model: 'marketing.participant' }] },
  { id: 'plm', name: 'PLM', color: ['#16a34a', '#334155'], menus: [{ key: 'changes', label: 'Engineering Changes', model: 'mrp.eco' }, { key: 'boms', label: 'Bills of Materials', model: 'mrp.bom' }] },
  {
    id: 'rooms', name: 'Meeting Rooms', color: ['#0891b2', '#a21caf'],
    menus: [{ key: 'bookings', label: 'Room Bookings', model: 'room.booking' }, { key: 'rooms', label: 'Meeting Rooms', model: 'room.room' }],
  },
  { id: 'referral', name: 'Referrals', color: ['#facc15', '#9333ea'], menus: [{ key: 'referrals', label: 'Referrals', model: 'hr.referral' }, { label: 'Configuration', children: [{ key: 'rewards', label: 'Rewards', model: 'hr.referral.reward' }] }] },
  { id: 'skills', name: 'Skills', color: ['#14b8a6', '#9333ea'], menus: [{ key: 'employee-skills', label: 'Employee Skills', model: 'hr.employee.skill' }, { key: 'resume', label: 'Resume', model: 'hr.resume.line' }, { key: 'skills', label: 'Skills', model: 'hr.skill' }, { label: 'Configuration', children: [{ key: 'skill-types', label: 'Skill Types', model: 'hr.skill.type' }] }] },
  { id: 'esg', name: 'ESG', color: ['#22c55e', '#15803d'], menus: [{ key: 'emissions', label: 'Emissions', model: 'esg.emission' }, { key: 'report', label: 'Carbon Footprint', model: 'esg.emission', view: 'pivot' }] },
  {
    id: 'equity', name: 'Equity', color: ['#0f766e', '#a16207'],
    menus: [{ key: 'captable', label: 'Cap Table', type: 'captable' }, { key: 'transactions', label: 'Transactions', model: 'equity.transaction' }],
  },
  { id: 'recycle', name: 'Data Recycle', color: ['#65a30d', '#334155'], menus: [{ key: 'rules', label: 'Recycle Rules', model: 'data.recycle' }] },
  { id: 'phone', name: 'Phone', color: ['#22c55e', '#0369a1'], menus: [{ key: 'calls', label: 'Calls', model: 'phone.call' }] },
  { id: 'iot', name: 'IoT', color: ['#475569', '#0ea5e9'], menus: [{ key: 'devices', label: 'IoT Devices', model: 'iot.device' }] },
  { id: 'studio', name: 'Studio', color: ['#0ea5e9', '#9333ea'], menus: [{ key: 'fields', label: 'Custom Fields', type: 'studio' }] },
  { id: 'apps', name: 'Apps', color: ['#ef4444', '#3b82f6'], menus: [{ key: 'store', label: 'Apps', type: 'appstore' }] },
  { id: 'todo', name: 'To-do', color: ['#14b8a6', '#334155'], menus: [{ key: 'tasks', label: 'To-do', model: 'todo.task' }] },
  { id: 'spreadsheet', name: 'Spreadsheet', color: ['#16a34a', '#0f766e'], menus: [{ key: 'sheet', label: 'Spreadsheet', type: 'spreadsheet' }, { key: 'all', label: 'All Spreadsheets', model: 'spreadsheet.document' }] },
  { id: 'knowledge', name: 'Knowledge', color: ['#e11d48', '#7e22ce'], menus: [{ key: 'articles', label: 'Articles', type: 'knowledge' }, { key: 'all', label: 'All Articles', model: 'knowledge.article' }] },
  { id: 'settings', name: 'Settings', color: ['#94a3b8', '#475569'], menus: [
    { key: 'general', label: 'General Settings', type: 'settings' },
    { key: 'companies', label: 'Companies', model: 'res.company' },
    { label: 'Technical', children: [
      { label: 'Email', children: [{ key: 'mail-templates', label: 'Email Templates', model: 'mail.template' }] },
      { key: 'sms-templates', label: 'SMS Templates', model: 'sms.template' },
      { key: 'activity-types', label: 'Activity Types', model: 'mail.activity.type' },
      { key: 'sequences', label: 'Sequences', model: 'ir.sequence' },
    ] },
  ] },
];

// Home-screen order: communication, sales, finance, services, supply chain, HR, settings.
const ORDER = ['discuss', 'calendar', 'appointments', 'todo', 'knowledge', 'contacts', 'crm', 'sales', 'dashboards', 'subscriptions', 'rental',
  'pos', 'kitchen', 'accounting', 'documents', 'spreadsheet', 'project', 'timesheets', 'planning', 'helpdesk', 'website', 'marketing', 'events', 'purchase', 'inventory',
  'manufacturing', 'shopfloor', 'barcode', 'quality', 'maintenance', 'repairs', 'fieldservice', 'sign', 'employees', 'attendances',
  'recruitment', 'timeoff', 'appraisals', 'payroll', 'expenses', 'fleet', 'lunch', 'approvals', 'frontdesk', 'surveys', 'elearning', 'livechat', 'whatsapp', 'sms', 'social', 'automation', 'plm', 'rooms', 'referral', 'skills', 'esg', 'equity', 'recycle', 'phone', 'iot', 'studio', 'apps', 'settings'];

/** App-store category and one-line summary. */
export const APP_INFO = {
  discuss: ['Productivity', 'Chat, channels and activities'], calendar: ['Productivity', 'Schedule meetings'], appointments: ['Productivity', 'Let people book time with you'],
  todo: ['Productivity', 'Organize your work'], knowledge: ['Productivity', 'Centralize your knowledge'], contacts: ['Sales', 'Centralize your address book'],
  crm: ['Sales', 'Track leads and close opportunities'], sales: ['Sales', 'From quotations to invoices'], dashboards: ['Productivity', 'Key figures across apps'],
  subscriptions: ['Sales', 'Recurring revenue and renewals'], rental: ['Sales', 'Rental contracts, pickups and returns'], pos: ['Sales', 'Shop checkout and payments'], kitchen: ['Sales', 'Send POS orders to the kitchen screen'],
  accounting: ['Accounting', 'Invoices, payments and financial reports'], documents: ['Productivity', 'Collect and organize documents'], spreadsheet: ['Productivity', 'Spreadsheets on live business data'],
  project: ['Services', 'Tasks and projects'], timesheets: ['Services', 'Track time on tasks'], planning: ['Services', 'Employee schedules'],
  helpdesk: ['Services', 'Solve customer tickets'], website: ['Website', 'Website builder and online shop'], marketing: ['Marketing', 'Design, send and track emails'],
  events: ['Marketing', 'Organize events and registrations'], purchase: ['Supply Chain', 'Purchase orders and vendor bills'], inventory: ['Supply Chain', 'Stock and logistics'],
  manufacturing: ['Supply Chain', 'Manufacturing orders and BoMs'], shopfloor: ['Supply Chain', 'Operator workstation'], barcode: ['Supply Chain', 'Scan and count stock'],
  quality: ['Supply Chain', 'Control the quality of your products'], maintenance: ['Supply Chain', 'Equipment and maintenance requests'], repairs: ['Supply Chain', 'Repair damaged products'],
  fieldservice: ['Services', 'Plan on-site interventions'], sign: ['Productivity', 'Electronic signatures'], employees: ['Human Resources', 'Employee directory'],
  attendances: ['Human Resources', 'Track employee attendance'], recruitment: ['Human Resources', 'Recruitment pipeline'], timeoff: ['Human Resources', 'Leave requests'],
  appraisals: ['Human Resources', 'Assess your employees'], payroll: ['Human Resources', 'Payslips and salary entries'], expenses: ['Human Resources', 'Employee expenses'],
  fleet: ['Human Resources', 'Vehicles and their costs'], lunch: ['Human Resources', 'Lunch orders'], approvals: ['Human Resources', 'Approval requests'],
  frontdesk: ['Productivity', 'Visitor management'], studio: ['Customizations', 'Add fields to any app without code'],
  phone: ['Productivity', 'Click-to-call and call log'], iot: ['Administration', 'Connect scales, sensors and devices'],
  equity: ['Accounting', 'Shareholders and cap table'], recycle: ['Administration', 'Archive old records automatically'],
  livechat: ['Website', 'Chat with your website visitors'], sms: ['Marketing', 'Design, send and track SMS'], whatsapp: ['Marketing', 'Templates and conversations on WhatsApp'], social: ['Marketing', 'Manage your social media posts'],
  automation: ['Marketing', 'Automated multi-step campaigns'], plm: ['Supply Chain', 'Engineering change orders'], rooms: ['Productivity', 'Book meeting rooms'],
  referral: ['Human Resources', 'Employees refer candidates'], skills: ['Human Resources', 'Employee skills and levels'], esg: ['ESG', 'Measure your carbon footprint'], surveys: ['Marketing', 'Create and run surveys'], elearning: ['Website', 'Online courses'],
};
// Read-only analyses get an "Analysis" menu in their app (see analysis.js).
const withAnalyses = (app) => {
  const own = appAnalyses.filter((a) => a.app === app.id);
  if (!own.length) return app;
  return { ...app, menus: [...app.menus, { label: 'Analysis', children: own.map((a) => ({ key: a.key, label: a.label, type: 'analysis', analysis: a.key })) }] };
};
export const apps = [...allApps].map(withAnalyses).sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));

export const leavesOf = (app) => {
  const walk = (items) => (items ?? []).flatMap((m) => (m.children ? walk(m.children) : [m]));
  return walk(app?.menus);
};

{
  const accountingApp = apps.find((a) => a.id === 'accounting');
  const accountingOptions = leavesOf(accountingApp)
    .filter((l) => l && !l.hidden && l.key)
    .map((l) => [`#/accounting/${l.key}`, l.label]);
  const allRoutes = apps.flatMap((a) => leavesOf(a)
    .filter((l) => l && !l.hidden && l.key)
    .map((l) => `#/${a.id}/${l.key}`));
  setReportLineActionOptions(accountingOptions, allRoutes);
}

const SHARED = ['ir.exports', 'mail.activity', 'mail.activity.type', 'discuss.channel', 'res.partner', 'res.partner.category', 'res.partner.industry', 'product'];
/** Accounting, HR and company records: only an app that shows them in its menus (or owns them below) may change them. */
const PROTECTED = ['account.move', 'account.payment', 'account.payment.method', 'account.payment.method.line', 'account.account', 'account.account.fiscal.rate', 'account.audit.account.status', 'account.journal', 'account.tax', 'account.fiscal.position',
  'account.bank.statement.line', 'account.bank.statement', 'account.online.link', 'account.online.account', 'account.partial.reconcile', 'payment.transaction', 'hr.employee', 'hr.contract', 'hr.payslip', 'hr.payslip.run', 'res.company', 'sms.campaign', 'sms.trace', 'stock.storage.category', 'stock.putaway.rule'];
/** Protected models without their own menu, explicitly owned by an app. */
const OWNED_PROTECTED = { accounting: ['account.partial.reconcile', 'payment.transaction', 'account.payment.method', 'account.payment.method.line', 'account.account.fiscal.rate', 'account.audit.account.status'] };
const HR_OWNERS = ['hr.employee', 'hr.contract', 'hr.payslip', 'hr.payslip.run'];
/** Private employee fields, and the menu models whose users may see them. */
const PRIVATE_FIELDS = {
  'hr.employee': {
    ...Object.fromEntries(['wage', 'private_email', 'private_phone', 'private_address', 'birthday', 'place_of_birth', 'gender', 'marital', 'children',
      'nationality', 'identification_id', 'passport_id', 'visa_no', 'permit_no', 'visa_expire', 'bank_account', 'emergency_contact', 'emergency_phone',
      'departure_reason'].map((f) => [f, HR_OWNERS])),
    // ponytail: the attendance kiosk still checks PINs in the browser; move that check to the server.
    pin: [...HR_OWNERS, 'hr.attendance'],
    badge_id: [...HR_OWNERS, 'hr.attendance'],
  },
};

/** Accounting configuration: every app may read it (products and documents point to it), only Accounting users change it. */
export const ACCOUNTING_CONFIG = ['account.account', 'account.account.fiscal.rate', 'account.tax', 'account.journal', 'account.fiscal.position', 'account.fiscal.category', 'account.fiscal.year',
  'account.incoterm', 'account.tax.unit', 'account.account.tag', 'account.asset.model', 'account.asset.group', 'account.payment.method', 'account.payment.method.line', 'account.return.check.template', 'account.return.audit.cycle', 'payment.method', 'res.country.group'];

/** Models a user restricted to `appIds` may read but not write (null when nothing is held back). */
export const readOnlyForApps = (appIds) => {
  const readonly = new Set(appIds.includes('accounting') ? [] : ACCOUNTING_CONFIG);
  if (!appIds.includes('settings')) readonly.add('mail.activity.type');
  return readonly.size ? readonly : null;
};

/** Models on the menus of `appIds`, plus the shared basics. */
export function menuModelsForApps(appIds) {
  const base = new Set(SHARED);
  for (const app of apps.filter((a) => appIds.includes(a.id))) {
    for (const leaf of leavesOf(app)) if (leaf.model) base.add(leaf.model);
  }
  return base;
}

/** Models a user restricted to `appIds` may write: the readable ones, minus accounting, HR and company records their apps don't show. */
/** Retail orders Accounting reads (never writes) for the FTA audit file, trimmed to what that file reports. */
const ACCOUNTING_AUDIT_READS = { 'pos.order': ['id', 'name', 'company_id', 'partner_id', 'refund_of', 'state', 'date_order', 'accounting_entries', 'lines'] };
const auditReadOnly = (appIds, model) => appIds.includes('accounting') && Object.hasOwn(ACCOUNTING_AUDIT_READS, model) && !menuModelsForApps(appIds).has(model);

export function writableModelsForApps(appIds) {
  const base = menuModelsForApps(appIds);
  if (base.has('account.online.link')) base.add('account.online.account');
  const owned = new Set(appIds.flatMap((id) => OWNED_PROTECTED[id] ?? []));
  return new Set([...modelsForApps(appIds)].filter((m) => !auditReadOnly(appIds, m) && (m !== 'mail.activity.type' || appIds.includes('settings')) && (base.has(m) || owned.has(m) || !PROTECTED.includes(m))));
}

/**
 * Whether `user` may write records of `model` as far as the model's own guard is concerned: a model marked
 * `adminOnly` (its guard refuses every user but an administrator) is the administrator's alone on the server.
 * Which apps a user may open decides the rest of the rights (see writableModelsForApps).
 */
export function canWriteModel(user, model, { server = false } = {}) {
  if (!models[model]?.adminOnly) return true;
  return !server || user?.isAdmin === true;
}

/** Whether `user` has edit rights on a parent model (e.g. to edit property definitions from a child form). */
export function canEditPropertyDefinitions(user, parentModel, { server = false } = {}) {
  if (!models[parentModel] || models[parentModel].readonly) return false;
  if (!canWriteModel(user, parentModel, { server })) return false;
  if (user && user.isAdmin !== true && Array.isArray(user.apps) && user.apps.length > 0) {
    return writableModelsForApps(user.apps).has(parentModel) && !readOnlyForApps(user.apps)?.has(parentModel);
  }
  return true;
}

/**
 * Models a user restricted to `appIds` may write for a specific diff: extends writable models
 * with narrowly scoped models (such as validated follow-up SMS campaigns/traces for accounting users).
 */
export function scopedWritableModels(appIds, diff, db) {
  const base = writableModelsForApps(appIds);
  if (appIds?.includes('accounting') && isFollowUpSmsDiff(diff, db)) {
    return new Set([...base, 'sms.campaign', 'sms.trace']);
  }
  return base;
}

/** `db` without the private employee fields the apps in `appIds` may not see. */
/** Redacts a user's snapshot; models they may only read for the Accounting audit file lose their chatter too. */
export function redactForApps(db, appIds, login = null) {
  const out = redactRecordsForApps(db, appIds, login);
  const auditOnly = new Set(appIds ? Object.keys(ACCOUNTING_AUDIT_READS).filter((model) => auditReadOnly(appIds, model)) : []);
  if (!auditOnly.size || !out.messages) return out;
  return { ...out, messages: out.messages.filter((m) => !auditOnly.has(m.model)) };
}

function redactRecordsForApps(db, appIds, login = null) {
  const base = menuModelsForApps(appIds);
  let records = db.records;
  for (const [model, fields] of Object.entries(PRIVATE_FIELDS)) {
    const hidden = Object.keys(fields).filter((f) => !fields[f].some((m) => base.has(m)));
    if (!hidden.length || !records[model]) continue;
    records = { ...records, [model]: records[model].map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !hidden.includes(k)))) };
  }
  if (!HR_OWNERS.some((model) => base.has(model)) && records['hr.employee']) {
    records = { ...records, 'hr.employee': records['hr.employee'].map((employee) => {
      if (login && employee.user_login === login) return employee;
      const { sign_signature: _signature, ...redacted } = employee;
      return redacted;
    }) };
  }
  if (!HR_OWNERS.some((model) => base.has(model)) && records['account.move']) {
    records = { ...records, 'account.move': records['account.move'].map((move) => {
      const company = (records['res.company'] ?? []).find((item) => item.id === (move.company_id ?? 1));
      if (move.state === 'posted' && ['out_invoice', 'out_refund'].includes(move.move_type) && company?.sign_invoice) return move;
      const { signing_signature: _signature, ...redacted } = move;
      return redacted;
    }) };
  }
  for (const [model, keep] of Object.entries(ACCOUNTING_AUDIT_READS)) {
    if (!appIds || !auditReadOnly(appIds, model) || !records[model]) continue;
    records = { ...records, [model]: records[model].map((r) => Object.fromEntries(keep.filter((k) => Object.hasOwn(r, k)).map((k) => [k, r[k]]))) };
  }
  if (appIds && !appIds.includes('sms') && appIds.includes('accounting')) {
    if (records['sms.campaign']) {
      const campaigns = records['sms.campaign'].filter((c) => Boolean(c.followup_sms));
      const campaignIds = new Set(campaigns.map((c) => c.id));
      records = {
        ...records,
        'sms.campaign': campaigns,
        ...(records['sms.trace'] ? { 'sms.trace': records['sms.trace'].filter((t) => campaignIds.has(t.campaign_id)) } : {}),
      };
      // Accounting users only see the follow-up SMS campaigns, so only their chatter.
      const traceIds = new Set((records['sms.trace'] ?? []).map((t) => t.id));
      const messages = (db.messages ?? []).filter((m) => (m.model === 'sms.campaign' ? campaignIds.has(m.res_id) : m.model === 'sms.trace' ? traceIds.has(m.res_id) : true));
      return { ...db, records, messages };
    }
  }
  return records === db.records ? db : { ...db, records };
}

/** Models a user restricted to `appIds` may read: their menus' models, related models, shared basics. */
export function modelsForApps(appIds) {
  const base = menuModelsForApps(appIds);
  const out = new Set(base);
  // Barcode counts update located stock through the same quantity path as inventory operations.
  if (appIds.includes('barcode')) out.add('stock.quant');
  if (appIds.includes('accounting')) {
    out.add('sms.campaign');
    out.add('sms.trace');
    for (const m of Object.keys(ACCOUNTING_AUDIT_READS)) out.add(m);
  }
  for (const id of appIds) for (const m of OWNED_PROTECTED[id] ?? []) out.add(m);
  for (const m of base) {
    for (const f of Object.values(models[m].fields)) {
      if (f.relation) out.add(f.relation);
      for (const sub of Object.values(f.fields ?? {})) if (sub.relation) out.add(sub.relation);
    }
  }
  // A transfer that becomes ready, done or cancelled also moves its batch, and packing creates packages.
  if (out.has('stock.picking')) out.add('stock.picking.batch').add('stock.quant.package');
  return out;
}

/** Models only uninstalled apps use (none of the installed apps reaches them); the REST API refuses them. */
export function uninstalledModels(uninstalled = []) {
  if (!uninstalled.length) return new Set();
  const reachable = modelsForApps(apps.map((a) => a.id).filter((id) => !uninstalled.includes(id)));
  return new Set(Object.keys(models).filter((m) => !reachable.has(m)));
}

/** "#/app/menu" of the first unfiltered menu showing `model` (used to open any record from anywhere). */
export function targetOf(model, uninstalled = []) {
  for (const app of apps) {
    if (uninstalled.includes(app.id)) continue;
    const leaf = leavesOf(app).find((l) => l.model === model && !l.domain);
    if (leaf) return `#/${app.id}/${leaf.key}`;
  }
  return '#/';
}
// A record-set action may contain customer and vendor payments together.
const allPaymentsAction = { key: 'all-payments', label: 'Payments', model: 'account.payment', ...customerPaymentView, listLabels: { ...customerPaymentView.listLabels, partner_id: 'Partner' } };
export const findLeaf = (app, key, db = null) => {
  const baseLeaf = (app?.id === 'accounting' && key === 'all-payments' ? allPaymentsAction : null)
    ?? leavesOf(app).find((l) => l.key === key)
    ?? leavesOf(app)[0];
  if (!db || !baseLeaf?.feature || inventoryFeature(db, baseLeaf.feature)) return baseLeaf;
  return leavesOf({ menus: visibleMenus(app?.menus, db, app?.id) })[0] ?? baseLeaf;
};
export const menusFor = (appId) => apps.find((a) => a.id === appId)?.menus ?? [];
