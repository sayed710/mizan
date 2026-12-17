// Replenishment Information dialog for orderpoint lead times, Min-Max suggestion, and vendor selection.
import { useEffect, useState } from 'react';
import { t } from '../i18n.js';
import { today } from '../models/common.js';
import { MIN_MAX_BASED_ON_OPTIONS } from '../models/orderpoint-demand.js';
import {
  applySuggestionChange,
  computeOrderpointInfo,
  coverageTone,
  saveOrderpointInfo,
} from '../models/orderpoint-info.js';
import { write } from '../orm.js';
import { formatDate } from '../ui.jsx';

function LeadTimeline({ info, draft, onChangeMinMax }) {
  return (
    <div>
      <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 16px', margin: 0 }}>
        {info.isManufacture ? (
          <><dt className="muted">{t('Manufacturing Lead Time')}</dt><dd style={{ margin: 0 }}>+ {info.leadDays} {t('days')}</dd></>
        ) : (
          <><dt className="muted">{t('Days to Purchase')}</dt><dd style={{ margin: 0 }}>+ {info.daysToPurchase} {t('days')}</dd></>
        )}
        <dt className="muted">{t('Order Deadline')}</dt><dd style={{ margin: 0 }}>{formatDate(info.orderDeadline)}</dd>
        {!info.isManufacture && (
          <><dt className="muted">{t('Vendor Lead Time')}</dt><dd style={{ margin: 0 }}>+ {info.vendorLeadTime} {t('days')}</dd></>
        )}
        <dt className="muted">{t('Receipt Date')}</dt><dd style={{ margin: 0 }}>{formatDate(info.receiptDate)}</dd>
        <dt className="muted">{t('Time Horizon')}</dt><dd style={{ margin: 0 }}>+ {info.horizonDays} {t('days')}</dd>
        <dt className="muted">{t('Forecast at horizon date')}</dt><dd style={{ margin: 0 }}>{info.forecastAtHorizon}</dd>
        <dt className="muted"><label htmlFor="rep-info-min">{t('Min')}</label></dt>
        <dd style={{ margin: 0 }}>
          <input
            id="rep-info-min"
            type="number"
            step="any"
            value={draft.min}
            onChange={(e) => onChangeMinMax({ min: e.target.value })}
          />
        </dd>
        <dt className="muted"><label htmlFor="rep-info-max">{t('Max')}</label></dt>
        <dd style={{ margin: 0 }}>
          <input
            id="rep-info-max"
            type="number"
            step="any"
            value={draft.max}
            onChange={(e) => onChangeMinMax({ max: e.target.value })}
          />
        </dd>
        <dt className="muted">{t('To Order')}</dt><dd style={{ margin: 0 }}>{info.toOrder}</dd>
      </dl>
    </div>
  );
}

function SuggestionPanel({ db, ruleId, info, draft, setDraft, at }) {
  const showDays = Number(draft.demand) > 0;
  const covNum = Number(draft.coverage) || 0;
  const tone = coverageTone(covNum, info.leadDays);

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
        <div className="row" style={{ alignItems: 'center' }}>
          <select
            id="rep-info-based"
            value={draft.basedOn}
            onChange={(e) => onPeriodOrFactor(e.target.value, draft.factor)}
          >
            {MIN_MAX_BASED_ON_OPTIONS.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}
          </select>
          <span>×</span>
          <input
            type="number"
            step="any"
            aria-label={t('Factor %')}
            value={draft.factor}
            onChange={(e) => onPeriodOrFactor(draft.basedOn, e.target.value)}
            style={{ width: 72 }}
          />
          <span>%</span>
        </div>
      </div>
      <div className="field">
        <label htmlFor="rep-info-demand">{t('Demand is')}</label>
        <div className="row" style={{ alignItems: 'center' }}>
          <input
            id="rep-info-demand"
            type="number"
            step="any"
            value={draft.demand}
            onChange={(e) => setDraft((prev) => applySuggestionChange(prev, { demand: e.target.value }, { switchedDemand: true }))}
            style={{ width: 90 }}
          />
          <span>{info.uomName}/{t('day')}</span>
        </div>
      </div>
      {showDays && (
        <>
          <div className="field">
            <label htmlFor="rep-info-coverage">{t('Min')}</label>
            <div className="row" style={{ alignItems: 'center' }}>
              <input
                id="rep-info-coverage"
                type="number"
                step="any"
                aria-label={t('Coverage Days')}
                value={draft.coverage}
                onChange={(e) => setDraft((prev) => applySuggestionChange(prev, { coverage: e.target.value }))}
                style={{ width: 72 }}
              />
              <span className={`badge badge-${tone}`}>{t('days')}</span>
            </div>
          </div>
          <div className="field">
            <label htmlFor="rep-info-frequency">{t('Max')}</label>
            <div className="row" style={{ alignItems: 'center' }}>
              <input
                id="rep-info-frequency"
                type="number"
                step="any"
                aria-label={t('Frequency Days')}
                value={draft.frequency}
                onChange={(e) => setDraft((prev) => applySuggestionChange(prev, { frequency: e.target.value }))}
                style={{ width: 72 }}
              />
              <span>{t('days')}</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function VendorsTab({ info, onSelectVendor }) {
  if (!info.vendors.length) return <p className="muted">{t('No vendor pricelists configured.')}</p>;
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
              <td className="num">{v.min_qty}</td>
              <td className="num">{v.price}</td>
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

export function ReplenishmentInfo({ db, ruleId, commit, onClose, at = today() }) {
  const initial = computeOrderpointInfo(db, ruleId, { at });
  const [tab, setTab] = useState(0);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState(() => ({
    min: initial?.min ?? 0,
    max: initial?.max ?? 0,
    basedOn: initial?.basedOn ?? 'thirty_days',
    factor: initial?.factor ?? 100,
    demand: initial?.demand ?? 0,
    coverage: initial?.coverage ?? 0,
    frequency: initial?.frequency ?? 0,
  }));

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
      const next = saveOrderpointInfo(db, ruleId, draft);
      const res = await commit(next);
      if (res?.ok === false) { setError(res.error); return; }
      onClose();
    } catch (e) {
      setError(t(e.message));
    } finally {
      setSaving(false);
    }
  };

  const selectVendor = async (supplierId) => {
    setError(null);
    try {
      const res = await commit(write(db, 'stock.warehouse.orderpoint', ruleId, { supplier_id: supplierId }));
      if (res?.ok === false) setError(res.error);
    } catch (e) {
      setError(t(e.message));
    }
  };

  return (
    <div className="wizard-backdrop" onClick={onClose}>
      <div
        className="wizard"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rep-info-title"
        style={{ maxWidth: 'min(760px, 94vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="rep-info-title">{t('Replenishment Information for {product} in {company}', { product: info.productName, company: info.companyName })}</h2>
        {error && <div className="alert" role="alert">{error}</div>}
        {!info.isManufacture && (
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 0} onClick={() => setTab(0)}>{t('Information')}</button>
            <button type="button" role="tab" aria-selected={tab === 1} onClick={() => setTab(1)}>{t('Vendors')}</button>
          </div>
        )}
        <div className="tab-panel">
          {(tab === 0 || info.isManufacture) ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
              <LeadTimeline
                info={info}
                draft={draft}
                onChangeMinMax={(patch) => setDraft((prev) => applySuggestionChange({ ...prev, ...patch }, {}, { recalcDaysOnly: true }))}
              />
              <SuggestionPanel db={db} ruleId={ruleId} info={info} draft={draft} setDraft={setDraft} at={at} />
            </div>
          ) : (
            <VendorsTab info={info} onSelectVendor={selectVendor} />
          )}
        </div>
        <div className="row">
          <button type="button" className="btn primary" disabled={saving} onClick={save}>{t('Save')}</button>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>{t('Discard')}</button>
        </div>
      </div>
    </div>
  );
}
