// Replenishment Information dialog for orderpoint lead times, Min-Max suggestion, and vendor selection.
import { useEffect, useState } from 'react';
import { t } from '../i18n.js';
import { today } from '../models/common.js';
import { LEGACY_MIN_MAX_BASED_ON, MIN_MAX_BASED_ON_OPTIONS } from '../models/orderpoint-demand.js';
import {
  applySuggestionChange,
  computeOrderpointInfo,
  coverageTone,
  saveOrderpointInfo,
  selectOrderpointVendor,
} from '../models/orderpoint-info.js';
import { chooseResupply } from '../models/orderpoint-resupply.js';
import { models } from '../models/index.js';
import { display, formatDate } from '../ui.jsx';

const Line = ({ label, children }) => <div className="field"><span className="field-label">{t(label)}</span><span>{children}</span></div>;

function LeadTimeline({ db, info, draft, onChangeMinMax }) {
  const opFields = models['stock.warehouse.orderpoint'].fields;
  return (
    <div>
      {(info.ruleDelays ?? []).map((r, i) => <Line key={`delay-${i}`} label={`Delay on ${r.name}`}>+ {r.delay} {t('days')}</Line>)}
      {info.notFound > 0 && info.notFoundLabel && <Line label={info.notFoundLabel}>+ {info.notFound} {t('days')}</Line>}
      {info.isManufacture && <Line label="Manufacturing Lead Time">+ {info.manufactureLeadTime ?? info.leadDays} {t('days')}</Line>}
      {/* Odoo: with no vendor found, the buy rule's lead days stop at the 365 days (no days to purchase, no vendor lead time). */}
      {!info.isManufacture && !info.isResupply && info.notFoundLabel !== 'No Vendor Found' && <Line label="Days to Purchase">+ {info.daysToPurchase} {t('days')}</Line>}
      {!info.isResupply && <Line label="Order Deadline">{formatDate(info.orderDeadline)}</Line>}
      {!info.isManufacture && !info.isResupply && info.notFoundLabel !== 'No Vendor Found' && <Line label="Vendor Lead Time">+ {info.vendorLeadTime} {t('days')}</Line>}
      <Line label="Receipt Date">{formatDate(info.receiptDate)}</Line>
      <Line label="Time Horizon">+ {info.horizonDays} {t('days')}</Line>
      <Line label="Forecast at horizon date"><span dir="ltr">{display(db, opFields.qty_forecast, info.forecastAtHorizon, info.rule)}</span></Line>
      {[['min', 'Min'], ['max', 'Max']].map(([key, label]) => (
        <div className="field" key={key}>
          <label htmlFor={`rep-info-${key}`}>{t(label)}</label>
          <input id={`rep-info-${key}`} type="number" step="any" value={draft[key]} onChange={(e) => onChangeMinMax({ [key]: e.target.value })} />
        </div>
      ))}
      <Line label="To Order"><strong><span dir="ltr">{display(db, opFields.qty_to_order, info.toOrder, info.rule)}</span></strong></Line>
    </div>
  );
}

const BASED_ON_CHOICES = MIN_MAX_BASED_ON_OPTIONS.filter(([k]) => !LEGACY_MIN_MAX_BASED_ON.includes(k));

function SuggestionDays({ draft, leadDays, setDraft }) {
  if (!(Number(draft.demand) > 0)) return null;
  const tone = coverageTone(Number(draft.coverage) || 0, leadDays);
  return (
    <>
      <div className="field">
        <label htmlFor="rep-info-coverage">{t('Min')}</label>
        <div className="field-inline rep-info-inline">
          <input
            id="rep-info-coverage"
            type="number"
            step="any"
            aria-label={t('Coverage Days')}
            value={draft.coverage}
            onChange={(e) => setDraft((prev) => applySuggestionChange(prev, { coverage: e.target.value }))}
          />
          <span className={`badge badge-${tone}`}>{t('days')}</span>
        </div>
      </div>
      <div className="field">
        <label htmlFor="rep-info-frequency">{t('Max')}</label>
        <div className="field-inline rep-info-inline">
          <input
            id="rep-info-frequency"
            type="number"
            step="any"
            aria-label={t('Frequency Days')}
            value={draft.frequency}
            onChange={(e) => setDraft((prev) => applySuggestionChange(prev, { frequency: e.target.value }))}
          />
          <span>{t('days')}</span>
        </div>
      </div>
    </>
  );
}

function SuggestionPanel({ db, ruleId, info, draft, setDraft, at }) {
  const onPeriodOrFactor = (nextBasedOn, nextFactor) => {
    const preview = computeOrderpointInfo(db, ruleId, {
      at,
      draft: { ...draft, basedOn: nextBasedOn, factor: nextFactor },
    });
    setDraft((prev) => applySuggestionChange(
      { ...prev, basedOn: nextBasedOn, factor: nextFactor, demand: preview?.demand ?? prev.demand },
      {},
      { recalcDaysOnly: true },
    ));
  };

  return (
    <div>
      <h3>{t('Min - Max Suggestion')}</h3>
      <div className="field">
        <label htmlFor="rep-info-based">{t('Based on')}</label>
        <div className="field-inline rep-info-inline">
          <select id="rep-info-based" value={draft.basedOn} onChange={(e) => onPeriodOrFactor(e.target.value, draft.factor)}>
            {BASED_ON_CHOICES.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}
          </select>
          <span>×</span>
          <input type="number" step="any" aria-label={t('Factor %')} value={draft.factor}
            onChange={(e) => onPeriodOrFactor(draft.basedOn, e.target.value)} />
          <span>%</span>
        </div>
      </div>
      <div className="field">
        <label htmlFor="rep-info-demand">{t('Demand is')}</label>
        <div className="field-inline rep-info-inline">
          <input id="rep-info-demand" type="number" step="any" value={typeof draft.demand === 'string' ? draft.demand : Math.round(draft.demand * 100) / 100}
            onChange={(e) => setDraft((prev) => applySuggestionChange(prev, { demand: e.target.value }, { switchedDemand: true }))} />
          <span>{info.uomName}/{t('day')}</span>
        </div>
      </div>
      <SuggestionDays draft={draft} leadDays={info.leadDays} setDraft={setDraft} />
    </div>
  );
}

function VendorsTab({ db, info, onSelectVendor }) {
  if (!info.vendors.length) return <p className="muted">{t('No vendor pricelists configured.')}</p>;
  const supplierFields = models['product.supplierinfo'].fields;
  return (
    <div className="list-wrap">
      <table className="list">
        <thead>
          <tr>
            <th>{t('Vendor')}</th>
            <th className="num">{t('Min Quantity')}</th>
            <th className="num">{t('Price')}</th>
            <th className="num">{t('Lead Time')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {info.vendors.map((v) => (
            <tr key={v.id} className={v.selected ? 'bold' : ''}>
              <td>{v.vendor}</td>
              <td className="num">{display(db, supplierFields.min_qty, v.min_qty, v)}</td>
              <td className="num">{display(db, supplierFields.price, v.price, v)}</td>
              <td className="num">{v.delay} {t('days')}</td>
              <td>
                <button type="button" className="btn sm" onClick={() => onSelectVendor(v.id)}>
                  {v.selected ? t('Selected') : t('Choose')}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function WarehousesTab({ db, info, pending, onSelectWarehouse, onConfirmWarehouse }) {
  const opFields = models['stock.warehouse.orderpoint'].fields;
  return (
    <div className="list-wrap">
      {pending && (
        <div className="alert alert-warning" role="alert">
          <div>{t(pending.warning)}</div>
          <div className="row">
            {pending.free_qty > 0 && (
              <button type="button" className="btn primary" onClick={() => onConfirmWarehouse(pending.route_id, true)}>
                {t('Order available quantity')}
              </button>
            )}
            <button type="button" className="btn" onClick={() => onConfirmWarehouse(pending.route_id, false)}>
              {t('Order full quantity')}
            </button>
          </div>
        </div>
      )}
      <table className="list">
        <thead>
          <tr>
            <th>{t('Warehouse')}</th>
            <th>{t('Warehouse Location')}</th>
            <th className="num">{t('Available Quantity')}</th>
            <th className="num">{t('Lead Time')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {info.warehouses.map((w) => (
            <tr key={w.route_id} className={w.selected ? 'bold' : ''}>
              <td>{w.warehouse}</td>
              <td>{w.location}</td>
              <td className={['num', w.warning ? 'text-danger' : ''].filter(Boolean).join(' ')}>
                {display(db, opFields.qty_to_order, w.free_qty, info.rule)}
              </td>
              <td className="num">{w.lead_days} {t('days')}</td>
              <td>
                <button type="button" className="btn sm" onClick={() => onSelectWarehouse(w)}>
                  {t('Select')}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const initialDraft = (info) => ({
  min: info?.min ?? 0,
  max: info?.max ?? 0,
  basedOn: info?.basedOn ?? 'thirty_days',
  factor: info?.factor ?? 100,
  demand: info?.demand ?? 0,
  coverage: info?.coverage ?? 0,
  frequency: info?.frequency ?? 0,
});

function InfoBody({ db, ruleId, info, draft, setDraft, tab, at, pending, onSelectVendor, onSelectWarehouse, onConfirmWarehouse }) {
  if (tab === 'vendors') return <VendorsTab db={db} info={info} onSelectVendor={onSelectVendor} />;
  if (tab === 'warehouses') {
    return (
      <WarehousesTab
        db={db}
        info={info}
        pending={pending}
        onSelectWarehouse={onSelectWarehouse}
        onConfirmWarehouse={onConfirmWarehouse}
      />
    );
  }
  return (
    <div className="rep-info">
      <LeadTimeline
        db={db}
        info={info}
        draft={draft}
        onChangeMinMax={(patch) => setDraft((prev) => applySuggestionChange({ ...prev, ...patch }, {}, { recalcDaysOnly: true }))}
      />
      <SuggestionPanel db={db} ruleId={ruleId} info={info} draft={draft} setDraft={setDraft} at={at} />
    </div>
  );
}

async function runQuiet(commit, fn, setError, onDone = null) {
  setError(null);
  try {
    const res = await commit(fn(), { quiet: true });
    if (res?.ok === false) setError(res.error);
    else onDone?.();
  } catch (e) { setError(t(e.message)); }
}

export function ReplenishmentInfo({ db, ruleId, commit, onClose, at = today() }) {
  const initial = computeOrderpointInfo(db, ruleId, { at });
  const [tab, setTab] = useState('info');
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [pendingResupply, setPendingResupply] = useState(null);
  const [draft, setDraft] = useState(() => initialDraft(initial));

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!initial) return null;
  const info = computeOrderpointInfo(db, ruleId, { at, draft }) ?? initial;
  const showVendors = !info.isManufacture && !info.isResupply;
  const showWarehouses = info.warehouses.length > 0;
  const activeTab = (tab === 'vendors' && showVendors) || (tab === 'warehouses' && showWarehouses) ? tab : 'info';
  const switchTab = (next) => { setPendingResupply(null); setTab(next); };
  const save = async () => {
    if (saving) return;
    setSaving(true);
    try { await runQuiet(commit, () => saveOrderpointInfo(db, ruleId, draft), setError, onClose); } finally { setSaving(false); }
  };
  const selectVendor = (supplierId) => runQuiet(commit, () => selectOrderpointVendor(db, ruleId, supplierId, at), setError);
  const confirmWarehouse = (routeId, available) => runQuiet(commit, () => chooseResupply(db, ruleId, routeId, { available }), setError, () => setPendingResupply(null));
  const selectWarehouse = (w) => (w.warning ? setPendingResupply(w) : confirmWarehouse(w.route_id, false));

  return (
    <div className="wizard-backdrop" onClick={onClose}>
      <div className="wizard wizard-wide" role="dialog" aria-modal="true" aria-labelledby="rep-info-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="rep-info-title">{t('Replenishment Information for {product} in {company}', { product: info.productName, company: info.companyName })}</h2>
        {error && <div className="alert" role="alert">{error}</div>}
        {(showVendors || showWarehouses) && (
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={activeTab === 'info'} onClick={() => switchTab('info')}>{t('Information')}</button>
            {showVendors && <button type="button" role="tab" aria-selected={activeTab === 'vendors'} onClick={() => switchTab('vendors')}>{t('Vendors')}</button>}
            {showWarehouses && <button type="button" role="tab" aria-selected={activeTab === 'warehouses'} onClick={() => switchTab('warehouses')}>{t('Warehouses')}</button>}
          </div>
        )}
        <div className="tab-panel">
          <InfoBody
            db={db} ruleId={ruleId} info={info} draft={draft} setDraft={setDraft} tab={activeTab} at={at}
            pending={pendingResupply} onSelectVendor={selectVendor} onSelectWarehouse={selectWarehouse} onConfirmWarehouse={confirmWarehouse}
          />
        </div>
        <div className="row">
          <button type="button" className="btn primary" disabled={saving} onClick={save}>{t('Save')}</button>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>{t('Discard')}</button>
        </div>
      </div>
    </div>
  );
}
