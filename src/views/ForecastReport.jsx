import { useMemo, useRef, useState } from 'react';
import { viewRecords } from '../companyView.js';
import { t } from '../i18n.js';
import { today } from '../models/common.js';
import { forecastHref } from '../models/forecast-pool.js';
import { canEditPropertyDefinitions as canEdit } from '../models/index.js';
import { reserveProduct, unreserveProduct } from '../models/picking-product.js';
import { forecastSummary, forecastWarehouse, forecastWarehouses } from '../models/stock-forecast-page.js';
import { forecastReport } from '../models/stock-forecast-report.js';
import { forecastSeries } from '../models/stock-forecast-series.js';
import { read, write } from '../orm.js';
import { commit, getDb, getUser, isServer, useDb } from '../store.js';
import { money, Stars } from '../ui.jsx';
import { ForecastChart } from './ForecastChart.jsx';
import { ReportPrintView } from './FinancialReportPrint.jsx';
import { day, exportCsvFile, exportXlsxFile, fmtQty, paramNum, printCtx } from './InventoryReports.jsx';

const COLUMNS = ['Replenishment', 'Receipt Date', 'Quantity', 'Used by', 'Delivery Date'];
const COLUMN_TYPES = ['text', 'date', 'quantity', 'text', 'date'];

/** Written left to right in Arabic too, so a minus sign stays before its number. */
const ltr = (text) => <bdi dir="ltr">{text}</bdi>;

function ForecastKpis({ header, summary }) {
  const qty = (n) => ltr(`${fmtQty(n)}${header.uomName ? ` ${header.uomName}` : ''}`);
  const items = [
    ['On Hand', qty(header.onHand)],
    ['Incoming', qty(header.incoming)],
    ['Outgoing', qty(header.outgoing)],
    ['Forecasted', qty(header.forecasted), header.forecasted < 0],
    ['Free to Use', qty(header.free)],
    ['Value On Hand', money(summary.value)],
    ...(summary.leadDays == null ? [] : [['Time to replenish', `${summary.leadDays} ${t(summary.leadDays === 1 ? 'day' : 'days')}`]]),
  ];
  return (
    <div className="kpis">
      {items.map(([label, value, negative]) => (
        <div key={label} className="kpi">
          <div className="kpi-label">{t(label)}</div>
          <div className={negative ? 'kpi-val text-danger' : 'kpi-val'}>{value}</div>
        </div>
      ))}
    </div>
  );
}

/** Save a change of a transfer made from its row; what the model refuses is said as the transfer form says it. */
function act(change) {
  try { commit(change(getDb())); } catch (e) { alert(t(e.message)); }
}

/** The priority of the transfer that needs the goods, and a button to reserve them or give them back. */
function RowActions({ line, productId, starred, reservable }) {
  return (
    <>
      {starred && <Stars value={line.priority} onChange={(v) => act((db) => write(db, 'stock.picking', line.transferId, { priority: v }))} />}
      {line.kind === 'reserved' && <> <button type="button" className="link" onClick={() => act((db) => unreserveProduct(db, line.holderId, productId))}>{t('Unreserve')}</button></>}
      {reservable && <> <button type="button" className="btn sm" onClick={() => act((db) => reserveProduct(db, line.sourceId, productId))}>{t('Reserve')}</button></>}
    </>
  );
}

function ForecastRow({ line, actions }) {
  return (
    <tr>
      <td>{line.replenishmentHref ? <a href={line.replenishmentHref}>{line.replenishment}</a> : t(line.replenishment)}{line.late && <> <span className="pill">{t('Late')}</span></>}</td>
      <td>{day(line.receiptDate)}</td>
      <td className="num qty">{fmtQty(line.qty)}</td>
      <td>{line.usedByHref ? <a href={line.usedByHref}>{line.usedBy}</a> : (line.usedBy || '')}</td>
      <td className={line.deliveryLate ? 'danger' : undefined}>{day(line.deliveryDate)}</td>
      {actions && <td className="no-export no-print">{actions}</td>}
    </tr>
  );
}

/** Which rows carry a transfer's star and its Reserve button: its first one, and its first one not reserved yet. */
function actionRows(lines) {
  const first = (rows) => new Map(rows.map((l) => [l.transferId, l]).reverse());
  const ofTransfers = lines.filter((l) => l.transferId);
  return { star: first(ofTransfers), reserve: first(ofTransfers.filter((l) => l.kind !== 'reserved')) };
}

function ForecastTable({ tableRef, lines, footer, productId, free, editable }) {
  const at = actionRows(lines);
  const actions = (line) => (line.transferId
    ? <RowActions line={line} productId={productId} starred={at.star.get(line.transferId) === line} reservable={free > 0 && Boolean(line.sourceId) && at.reserve.get(line.transferId) === line} />
    : ' ');
  return (
    <div className="list-wrap"><table className="list report" ref={tableRef}>
      <thead><tr>{COLUMNS.map((h, i) => <th key={h} className={i === 2 ? 'num' : undefined}>{t(h)}</th>)}{editable && <th className="no-export no-print" aria-label={t('Actions')} />}</tr></thead>
      <tbody>
        {lines.map((line, idx) => <ForecastRow key={idx} line={line} actions={editable ? actions(line) : null} />)}
        {!lines.length && <tr><td colSpan={5} className="muted">{t('No records found.')}</td>{editable && <td className="no-export no-print" />}</tr>}
        {footer.map(({ label, qty, total }) => (
          <tr key={label} className={total ? 'rep-total' : undefined}>
            <td colSpan={2}>{total ? <strong>{t(label)}</strong> : t(label)}</td>
            <td className={`num qty${total && qty < 0 ? ' danger' : ''}`}>{total ? <strong>{ltr(fmtQty(qty))}</strong> : ltr(fmtQty(qty))}</td>
            <td colSpan={2} />
            {editable && <td className="no-export no-print" />}
          </tr>
        ))}
      </tbody>
    </table></div>
  );
}

function ForecastChoice({ label, value, options, onChange }) {
  return (
    <label className="inline-select">
      {t(label)}
      <select aria-label={t(label)} value={value ?? ''} onChange={(e) => onChange(Number(e.target.value))}>
        {options.map((o) => <option key={o.id} value={o.id}>{o.default_code ? `[${o.default_code}] ${o.name}` : o.name}</option>)}
      </select>
    </label>
  );
}

/** The Forecasted page of a product: one warehouse at a time, with what is in it, what comes and what leaves. */
export function ForecastReport({ leaf, params }) {
  const db = useDb();
  const tableRef = useRef(null);
  const [isPrinting, setIsPrinting] = useState(false);
  const goods = useMemo(() => viewRecords(db, 'product').filter((p) => p.type === 'goods'), [db]);
  const paramId = paramNum(params, 'product_id');
  const productId = (paramId && read(db, 'product', paramId)?.type === 'goods') ? paramId : (goods[0]?.id ?? null);
  const warehouses = forecastWarehouses(db);
  const warehouse = forecastWarehouse(db, paramNum(params, 'warehouse_id'));
  const asOf = today();
  const page = useMemo(() => {
    if (!productId) return null;
    const { header, lines } = forecastReport(db, productId, { asOf, warehouseId: warehouse?.id });
    return { header, lines, summary: forecastSummary(db, header, { warehouse, asOf }), series: forecastSeries(db, productId, { warehouseId: warehouse?.id, asOf }) };
  }, [db, productId, warehouse, asOf]);
  const { company, companies } = printCtx(db, isPrinting);
  const open = (product, wh) => { window.location.hash = forecastHref(product, wh); };
  const title = t(leaf?.label || 'Forecasted');

  const controls = (
    <div className="control-panel">
      <h1 className="cp-title">{title}</h1>
      <ForecastChoice label="Product" value={productId} options={goods} onChange={(id) => open(id, paramNum(params, 'warehouse_id'))} />
      {warehouses.length > 1 && <ForecastChoice label="Warehouse" value={warehouse?.id} options={warehouses.map(({ id, name }) => ({ id, name }))} onChange={(id) => open(productId, id)} />}
      {productId && <a className="btn sm" href={`#/inventory/products/${productId}`}>{page.header.product?.name || t('Product')}</a>}
      {productId && <a className="btn sm" href={`#/inventory/replenishment?view=list&rel=product_id:${productId}`}>{t('Replenish')}</a>}
      {productId && <a className="btn sm" href={`#/inventory/physical-inventory?view=list&rel=product_id:${productId}`}>{t('Update Quantity')}</a>}
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
      <button type="button" className="btn sm" onClick={() => exportCsvFile(tableRef.current, 'forecast_report', COLUMNS.length)}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" onClick={() => exportXlsxFile(tableRef.current, 'forecast_report', 'Forecasted', COLUMN_TYPES, db)}>{t('Export XLSX')}</button>
    </div>
  );

  const subtitle = [page?.header.product?.name, warehouses.length > 1 && warehouse?.name].filter(Boolean).join(' · ');
  return (
    <ReportPrintView active={isPrinting} company={company} companies={companies} title={title} subtitle={subtitle} controls={controls} onBack={() => setIsPrinting(false)}>
      {page && <ForecastKpis header={page.header} summary={page.summary} />}
      {page?.series.some((d) => d.qty !== 0) && <ForecastChart series={page.series} today={asOf} fmt={fmtQty} />}
      <ForecastTable tableRef={tableRef} lines={page?.lines ?? []} footer={page?.summary.footer ?? []} productId={productId} free={page?.header.free ?? 0}
        editable={!isPrinting && canEdit(getUser(), 'stock.picking', { server: isServer() })} />
    </ReportPrintView>
  );
}
