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
} from '../models/orderpoint-info.js';
import { write } from '../orm.js';
import { models } from '../models/index.js';
import { display, formatDate } from '../ui.jsx';

const Line = ({ label, children }) => <div className="field"><span className="field-label">{t(label)}</span><span>{children}</span></div>;

function LeadTimeline({ db, info, draft, onChangeMinMax }) {
  const opFields = models['stock.warehouse.orderpoint'].fields;
  return (
    <div>
      {info.isManufacture
        ? <Line label="Manufacturing Lead Time">+ {info.leadDays} {t('days')}</Line>
        : <Line label="Days to Purchase">+ {info.daysToPurchase} {t('days')}</Line>}
      <Line label="Order Deadline">{formatDate(info.orderDeadline)}</Line>
      {!info.isManufacture && <Line label="Vendor Lead Time">+ {info.vendorLeadTime} {t('days')}</Line>}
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

const initialDraft = (info) => ({
  min: info?.min ?? 0,
  max: info?.max ?? 0,
  basedOn: info?.basedOn ?? 'thirty_days',
  factor: info?.factor ?? 100,
  demand: info?.demand ?? 0,
  coverage: info?.coverage ?? 0,
  frequency: info?.frequency ?? 0,
});

function InfoBody({ db, ruleId, info, draft, setDraft, tab, at, onSelectVendor }) {
  if (tab === 0 || info.isManufacture) {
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
  return <VendorsTab db={db} info={info} onSelectVendor={onSelectVendor} />;
}

export function ReplenishmentInfo({ db, ruleId, commit, onClose, at = today() }) {
  const initial = computeOrderpointInfo(db, ruleId, { at });
  const [tab, setTab] = useState(0);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState(() => initialDraft(initial));

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!initial) return null;
  const info = computeOrderpointInfo(db, ruleId, { at, draft }) ?? initial;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await commit(saveOrderpointInfo(db, ruleId, draft), { quiet: true });
      if (res?.ok === false) setError(res.error);
      else onClose();
    } catch (e) { setError(t(e.message)); }
    finally { setSaving(false); }
  };

  const selectVendor = async (supplierId) => {
    setError(null);
    try {
      const res = await commit(write(db, 'stock.warehouse.orderpoint', ruleId, { supplier_id: supplierId }), { quiet: true });
      if (res?.ok === false) setError(res.error);
    } catch (e) { setError(t(e.message)); }
  };

  return (
    <div className="wizard-backdrop" onClick={onClose}>
      <div className="wizard wizard-wide" role="dialog" aria-modal="true" aria-labelledby="rep-info-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="rep-info-title">{t('Replenishment Information for {product} in {company}', { product: info.productName, company: info.companyName })}</h2>
        {error && <div className="alert" role="alert">{error}</div>}
        {!info.isManufacture && (
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 0} onClick={() => setTab(0)}>{t('Information')}</button>
            <button type="button" role="tab" aria-selected={tab === 1} onClick={() => setTab(1)}>{t('Vendors')}</button>
          </div>
        )}
        <div className="tab-panel">
          <InfoBody db={db} ruleId={ruleId} info={info} draft={draft} setDraft={setDraft} tab={tab} at={at} onSelectVendor={selectVendor} />
        </div>
        <div className="row">
          <button type="button" className="btn primary" disabled={saving} onClick={save}>{t('Save')}</button>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>{t('Discard')}</button>
        </div>
      </div>
    </div>
  );
}
