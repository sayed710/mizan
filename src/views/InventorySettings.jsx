import { SettingRow } from './Settings.jsx';
import { t } from '../i18n.js';
import { commit, getDb } from '../store.js';
import { applyInventoryFeatureSettings, inventoryFeature } from '../models/inventory-features.js';
import { SHIPPING_POLICIES, STOCK_CONFIRMATION_TYPES } from '../models/common.js';
import { ANNUAL_MONTH_OPTIONS } from '../models/inventory-schedule.js';

/** Inventory configuration blocks rendered inside Settings after Purchase. */
export function InventorySection({ db, company, readOnly, onWriteCompany, onError }) {
  const toggleFeature = (key, checked) => {
    try {
      onError?.(null);
      commit(applyInventoryFeatureSettings(getDb(), { [key]: checked }));
    } catch (e) {
      onError?.(t(e.message));
    }
  };
  const lotsOn = inventoryFeature(db, 'group_stock_production_lot');
  const hasLandedProduct = (db.records?.product ?? []).some((p) => p.landed_cost_ok && p.active !== false && (!p.company_id || p.company_id === company?.id));
  const generalJournals = (db.records?.['account.journal'] ?? []).filter((j) => j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === company?.id));
  // Odoo offers the SMS templates of transfers; none chosen sends the default message (Odoo's own template).
  const smsTemplates = (db.records?.['sms.template'] ?? []).filter((tpl) => tpl.model === 'stock.picking' && (!tpl.company_id || tpl.company_id === company?.id));
  const monthVal = company?.annual_inventory_month === undefined ? '12' : (company.annual_inventory_month ?? '');
  return (
    <section className="settings-inventory" aria-label={t('Inventory')}>
      <h2>{t('Inventory')}</h2>
      <div className="settings-block" data-block="inventory_operations">
        <h3>{t('Operations')}</h3>
        <SettingRow id="group_stock_tracking_lot" label="Packages" description="Put your products in packs (e.g. parcels, boxes) and track them">
          <input id="group_stock_tracking_lot" type="checkbox" checked={inventoryFeature(db, 'group_stock_tracking_lot')} disabled={readOnly}
            onChange={(e) => toggleFeature('group_stock_tracking_lot', e.target.checked)} />
        </SettingRow>
        <SettingRow id="group_stock_picking_batch" label="Batch & Wave Transfers" description="Organize and process transfers in batches or waves">
          <input id="group_stock_picking_batch" type="checkbox" checked={inventoryFeature(db, 'group_stock_picking_batch')} disabled={readOnly}
            onChange={(e) => toggleFeature('group_stock_picking_batch', e.target.checked)} />
        </SettingRow>
        <SettingRow id="group_warning_stock" label="Partner-Specific Instructions" description="Display instructions tailored to the customer or vendor on inventory operations.">
          <input id="group_warning_stock" type="checkbox" checked={inventoryFeature(db, 'group_warning_stock')} disabled={readOnly}
            onChange={(e) => toggleFeature('group_warning_stock', e.target.checked)} />
        </SettingRow>
        <SettingRow id="picking_policy" label="Shipping Policy" description="When to start shipping">
          <select id="picking_policy" disabled={readOnly || !company} value={company?.picking_policy || 'direct'}
            onChange={(e) => onWriteCompany({ picking_policy: e.target.value })}>
            {SHIPPING_POLICIES.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
          </select>
        </SettingRow>
        <SettingRow id="annual_inventory_day" label="Annual Inventory Date" description="By default, next physical inventory will be scheduled at this date">
          <div className="row">
            <input id="annual_inventory_day" type="number" min="0" max="31" step="1" disabled={readOnly || !company}
              value={company?.annual_inventory_day ?? 31}
              onChange={(e) => onWriteCompany({ annual_inventory_day: e.target.value === '' ? null : Number(e.target.value) })} />
            <select id="annual_inventory_month" aria-label={t('Annual Inventory Month')} disabled={readOnly || !company}
              value={monthVal}
              onChange={(e) => onWriteCompany({ annual_inventory_month: e.target.value })}>
              <option value="">—</option>
              {ANNUAL_MONTH_OPTIONS.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
            </select>
          </div>
        </SettingRow>
      </div>
      <div className="settings-block" data-block="inventory_shipping">
        <h3>{t('Shipping')}</h3>
        <SettingRow id="stock_move_email_validation" label="Confirmation Email" description="Send an automatic confirmation email when Delivery Orders are done">
          <input id="stock_move_email_validation" type="checkbox" checked={Boolean(company?.stock_move_email_validation)} disabled={readOnly || !company}
            onChange={(e) => onWriteCompany({ stock_move_email_validation: e.target.checked })} />
        </SettingRow>
        <SettingRow id="stock_text_confirmation" label="Text Confirmation" description="Send an automatic confirmation Text Message when Delivery Orders are done">
          <input id="stock_text_confirmation" type="checkbox" checked={Boolean(company?.stock_text_confirmation)} disabled={readOnly || !company}
            onChange={(e) => onWriteCompany({ stock_text_confirmation: e.target.checked })} />
          {company?.stock_text_confirmation && (
            <div className="row">
              <select id="stock_confirmation_type" aria-label={t('Confirmation Type')} disabled={readOnly} value={company.stock_confirmation_type || 'sms'}
                onChange={(e) => onWriteCompany({ stock_confirmation_type: e.target.value })}>
                {STOCK_CONFIRMATION_TYPES.map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
              </select>
              <select id="stock_sms_confirmation_template_id" aria-label={t('SMS Template')} disabled={readOnly} value={company.stock_sms_confirmation_template_id ?? ''}
                onChange={(e) => onWriteCompany({ stock_sms_confirmation_template_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">{t('Delivery: Send by SMS Text Message')}</option>
                {smsTemplates.map((tpl) => <option key={tpl.id} value={tpl.id}>{tpl.name}</option>)}
              </select>
            </div>
          )}
        </SettingRow>
      </div>
      <div className="settings-block" data-block="inventory_traceability">
        <h3>{t('Traceability')}</h3>
        <SettingRow id="group_stock_production_lot" label="Lots & Serial Numbers" description="Track products by lots or unique serial numbers">
          <input id="group_stock_production_lot" type="checkbox" checked={lotsOn} disabled={readOnly}
            onChange={(e) => toggleFeature('group_stock_production_lot', e.target.checked)} />
        </SettingRow>
        {lotsOn && (
          <SettingRow id="module_product_expiry" label="Expiration Dates" description="Set expiration dates on lots & serial numbers">
            <input id="module_product_expiry" type="checkbox" checked={inventoryFeature(db, 'module_product_expiry')} disabled={readOnly}
              onChange={(e) => toggleFeature('module_product_expiry', e.target.checked)} />
          </SettingRow>
        )}
        {lotsOn && (
          <SettingRow id="group_lot_on_delivery_slip" label="Display Lots & Serial Numbers on Delivery Slips" description="Lots & Serial numbers will appear on the delivery slip">
            <input id="group_lot_on_delivery_slip" type="checkbox" checked={inventoryFeature(db, 'group_lot_on_delivery_slip')} disabled={readOnly}
              onChange={(e) => toggleFeature('group_lot_on_delivery_slip', e.target.checked)} />
          </SettingRow>
        )}
        {lotsOn && (
          <SettingRow id="group_lot_on_invoice" label="Display Lots & Serial Numbers on Invoices" description="Lots & Serial numbers will appear on the invoice">
            <input id="group_lot_on_invoice" type="checkbox" checked={inventoryFeature(db, 'group_lot_on_invoice')} disabled={readOnly}
              onChange={(e) => toggleFeature('group_lot_on_invoice', e.target.checked)} />
          </SettingRow>
        )}
        <SettingRow id="group_stock_tracking_owner" label="Consignment" description="Set owner on stored products">
          <input id="group_stock_tracking_owner" type="checkbox" checked={inventoryFeature(db, 'group_stock_tracking_owner')} disabled={readOnly}
            onChange={(e) => toggleFeature('group_stock_tracking_owner', e.target.checked)} />
        </SettingRow>
      </div>
      <div className="settings-block" data-block="inventory_warehouse">
        <h3>{t('Warehouse')}</h3>
        <SettingRow id="group_stock_multi_locations" label="Storage Locations" description="Track product location in your warehouse">
          <input id="group_stock_multi_locations" type="checkbox" checked={inventoryFeature(db, 'group_stock_multi_locations')} disabled={readOnly}
            onChange={(e) => toggleFeature('group_stock_multi_locations', e.target.checked)} />
        </SettingRow>
        <SettingRow id="group_stock_adv_location" label="Multi-Step Routes" description="Use your own routes to manage complex warehouse flows">
          <input id="group_stock_adv_location" type="checkbox" checked={inventoryFeature(db, 'group_stock_adv_location')} disabled={readOnly}
            onChange={(e) => toggleFeature('group_stock_adv_location', e.target.checked)} />
        </SettingRow>
      </div>
      <div className="settings-block" data-block="inventory_scheduling">
        <h3>{t('Advanced Scheduling')}</h3>
        <SettingRow id="horizon_days" label="Replenishment Horizon" description="Number of days of demand covered when generating replenishment suggestions">
          <input id="horizon_days" type="number" min="0" step="1" placeholder="365" disabled={readOnly || !company}
            value={company?.horizon_days ?? ''}
            onChange={(e) => onWriteCompany({ horizon_days: e.target.value === '' ? null : Number(e.target.value) })} />
        </SettingRow>
        <SettingRow id="days_to_purchase" label="Days to Purchase" description="Number of days for a vendor to receive a Request for Quotation before order deadline">
          <input id="days_to_purchase" type="number" min="0" step="1" disabled={readOnly || !company}
            value={company?.days_to_purchase ?? 0}
            onChange={(e) => onWriteCompany({ days_to_purchase: e.target.value === '' ? null : Number(e.target.value) })} />
        </SettingRow>
        <SettingRow id="use_security_lead" label="Security Lead Time for Sales" description="Schedule deliveries earlier to avoid delays">
          <input id="use_security_lead" type="checkbox" checked={Boolean(company?.use_security_lead)} disabled={readOnly || !company}
            onChange={(e) => onWriteCompany(e.target.checked ? { use_security_lead: true } : { use_security_lead: false, security_lead: 0 })} />
          {company?.use_security_lead && (
            <label className="row" htmlFor="security_lead">
              {t('Move forward expected delivery dates by')}
              <input id="security_lead" type="number" min="0" step="1" disabled={readOnly}
                value={company?.security_lead ?? 0}
                onChange={(e) => onWriteCompany({ security_lead: e.target.value === '' ? 0 : Number(e.target.value) })} />
              {t('days')}
            </label>
          )}
        </SettingRow>
      </div>
      {hasLandedProduct && (
        <div className="settings-block" data-block="inventory_valuation_landed">
          <h3>{t('Valuation')}</h3>
          <SettingRow id="lc_journal_id" label="Default Landed Cost Journal" description="Default journal used for landed cost entries.">
            <select id="lc_journal_id" disabled={readOnly || !company} value={company?.lc_journal_id ?? ''}
              onChange={(e) => onWriteCompany({ lc_journal_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">{t('Stock Journal')}</option>
              {generalJournals.map((j) => <option key={j.id} value={j.id}>{j.name || j.code}</option>)}
            </select>
          </SettingRow>
        </div>
      )}
    </section>
  );
}
