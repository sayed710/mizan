import { Fragment, useMemo, useState } from 'react';
import { t } from '../i18n.js';
import { allocationReport, assign, assignAll, unassign } from '../models/allocation.js';
import { today } from '../models/common.js';
import { forecastHref } from '../models/forecast-pool.js';
import { canEditPropertyDefinitions as canEdit } from '../models/index.js';
import { commit, getDb, getUser, isServer, useDb } from '../store.js';
import { ReportPrintView } from './FinancialReportPrint.jsx';
import { day, fmtQty, printCtx } from './InventoryReports.jsx';

const EPS = 1e-8;
const VIEW_STEP = 5;

const paramIds = (params, key) => {
  const v = typeof params?.get === 'function' ? params.get(key) : params?.[key];
  return String(v ?? '').split(',').map(Number).filter((x) => Number.isInteger(x) && x > 0);
};

const dateTone = (d, ref) => (!d ? undefined : d < ref ? 'danger' : d === ref ? 'warning' : undefined);

function SourceTitle({ sources, fallback }) {
  if (!sources.length) return <>{t(fallback)}</>;
  return (
    <>
      {sources.map((s, i) => (
        <Fragment key={s.id}>
          {i > 0 && ', '}
          <a href={`#/inventory/transfers/${s.id}`}>{s.name || `#${s.id}`}</a>
        </Fragment>
      ))}
    </>
  );
}

function ProductGroupRow({ entry, colCount }) {
  return (
    <tr className="group-row">
      <td>
        <div className="row" style={{ alignItems: 'center' }}>
          <a href={`#/inventory/products/${entry.product.id}`}>{entry.product.name}</a>
          <a className="btn sm no-print" href={forecastHref(entry.product.id, entry.warehouseId)}>{t('Forecasted')}</a>
          <span><bdi dir="ltr">{fmtQty(entry.total)}</bdi>{entry.uomName ? ` ${t(entry.uomName)}` : ''}</span>
        </div>
      </td>
      <td colSpan={colCount - 1} />
    </tr>
  );
}

function NeedRow({ need, entry, ids, editable, refDate, onAct }) {
  const isAssigned = need.assigned > EPS;
  const shownQty = isAssigned ? need.assigned : need.canAssign;
  const label = `${t('Assign')} ${need.picking.name || `#${need.picking.id}`}`;
  const toggle = () => onAct((d) => (isAssigned
    ? unassign(d, ids, need.picking.id, entry.product.id)
    : assign(d, ids, need.picking.id, entry.product.id, need.canAssign)));
  return (
    <tr>
      <td />
      <td className={`num qty${shownQty >= need.demand - EPS ? '' : isAssigned ? ' warning' : ' danger'}`}>
        <bdi dir="ltr">{`${fmtQty(shownQty)} / ${fmtQty(need.demand)}`}</bdi>
        {entry.uomName ? ` ${t(entry.uomName)}` : ''}
      </td>
      <td>
        {editable ? (
          <input
            type="checkbox"
            checked={isAssigned}
            disabled={!isAssigned && need.canAssign <= EPS}
            aria-label={label}
            onChange={toggle}
          />
        ) : (isAssigned ? t('Yes') : '')}
      </td>
      <td style={{ whiteSpace: 'normal' }}>
        <div className="row" style={{ alignItems: 'center' }}>
          {need.priority > 0 && (
            <span className="stars" title={t('Urgent')} aria-label={t('Urgent')}>
              <button type="button" className="on" disabled aria-label={t('Urgent')}>★</button>
            </span>
          )}
          <a href={`#/inventory/transfers/${need.picking.id}`}>{need.picking.name || `#${need.picking.id}`}</a>
          {need.sourceOrder
            ? <a href={`#/sales/orders/${need.sourceOrder.id}`}>{need.sourceOrder.name}</a>
            : (need.origin ? <span>{need.origin}</span> : null)}
          {need.partner && <span>{need.partner.name}</span>}
        </div>
      </td>
      <td className={dateTone(need.date, refDate)}>{day(need.date)}</td>
      <td className="no-print">
        {isAssigned && (
          <a className="btn sm" href={`#/print/stock.picking/${ids.join(',')}?report=allocation_labels&out=${need.picking.id}`}>
            {t('Print Labels')}
          </a>
        )}
      </td>
    </tr>
  );
}

/** Allocation Report (Odoo 20 Reception Report): assign incoming/internal transfer quantities to open demands. */
export function AllocationReport({ leaf, params }) {
  const db = useDb();
  const [isPrinting, setIsPrinting] = useState(false);
  const [extra, setExtra] = useState({});
  const [error, setError] = useState(null);
  const ids = paramIds(params, 'ids');
  const idsKey = ids.join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const report = useMemo(() => allocationReport(db, ids), [db, idsKey]);
  const { company, companies } = printCtx(db, isPrinting);
  const editable = !isPrinting && !getUser()?.readOnly && canEdit(getUser(), 'stock.picking', { server: isServer() });
  const hasNeeds = report.products.some((p) => p.needs.length > 0);
  const canAssignAny = report.products.some((p) => p.free > EPS && p.needs.some((n) => n.canAssign > EPS));
  const hasAssigned = report.products.some((p) => p.assigned > EPS);
  const refDate = today();
  const act = (fn) => {
    setError(null);
    try { commit(fn(getDb())); } catch (e) { setError(t(e.message)); }
  };
  const titleText = report.sources.map((s) => s.name || `#${s.id}`).join(', ') || t(leaf?.label || 'Allocation');
  const headers = ['Available', 'Quantity', 'Assigned', 'For', 'Date', 'Print Labels'];
  const controls = (
    <div className="control-panel">
      <h1 className="cp-title"><SourceTitle sources={report.sources} fallback={leaf?.label || 'Allocation'} /></h1>
      {editable && !report.reason && (
        <button type="button" className="btn primary sm" disabled={!canAssignAny} onClick={() => act((d) => assignAll(d, ids))}>
          {t('Assign All')}
        </button>
      )}
      {hasAssigned && (
        <a className="btn sm" href={`#/print/stock.picking/${idsKey}?report=allocation_labels`}>{t('Print Labels')}</a>
      )}
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
    </div>
  );
  return (
    <ReportPrintView active={isPrinting} company={company} companies={companies} title={titleText} subtitle="" controls={controls} onBack={() => setIsPrinting(false)}>
      {error && <div className="alert" role="alert">{error}</div>}
      {report.reason ? <p className="empty" role="alert">{t(report.reason)}</p> : !hasNeeds ? (
        <p className="empty">{t('No allocation need found.')}</p>
      ) : (
        <div className="list-wrap">
          <table className="list report">
            <thead>
              <tr>
                {headers.map((h) => (
                  <th key={h} scope="col" className={h === 'Quantity' ? 'num' : h === 'Print Labels' ? 'no-print' : undefined}>{t(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.products.map((entry) => {
                const main = entry.needs.filter((n) => !n.hidden);
                const hidden = entry.needs.filter((n) => n.hidden);
                const shownHidden = isPrinting ? hidden.length : (extra[entry.product.id] ?? 0);
                const visible = [...main, ...hidden.slice(0, shownHidden)];
                return (
                  <Fragment key={entry.product.id}>
                    <ProductGroupRow entry={entry} colCount={headers.length} />
                    {visible.map((need) => (
                      <NeedRow key={need.picking.id} need={need} entry={entry} ids={ids} editable={editable} refDate={refDate} onAct={act} />
                    ))}
                    {!entry.needs.length && (
                      <tr><td colSpan={headers.length} className="muted">{t('No allocation need found.')}</td></tr>
                    )}
                    {hidden.length > shownHidden && (
                      <tr className="no-print">
                        <td colSpan={headers.length}>
                          <button type="button" className="btn sm" onClick={() => setExtra((prev) => ({ ...prev, [entry.product.id]: shownHidden + VIEW_STEP }))}>
                            {t('View more')}
                          </button>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </ReportPrintView>
  );
}
