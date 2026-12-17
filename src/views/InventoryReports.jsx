import { Fragment, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { viewRecords } from '../companyView.js';
import { downloadCsv, tableToRows } from '../csv.js';
import { t } from '../i18n.js';
import { currentCompany, documentCompany } from '../models/company.js';
import { today } from '../models/common.js';
import { groupMovesHistory, groupStockByLocation, movesHistory, stockByLocation } from '../models/inventory-moves.js';
import { inventoryFeature } from '../models/inventory-features.js';
import { inventoryOverview } from '../models/inventory-overview.js';
import { forecastReport } from '../models/stock-forecast-report.js';
import { read } from '../orm.js';
import { useDb } from '../store.js';
import { formatDate } from '../ui.jsx';
import { downloadXlsx } from '../xlsx.js';
import { ReportPrintView } from './FinancialReportPrint.jsx';
import { companyNegativeFormat } from './reportCompany.jsx';

const fmtQty = (n) => Number((Number(n) || 0).toPrecision(12));
const paramNum = (params, key) => {
  const v = typeof params?.get === 'function' ? params.get(key) : params?.[key];
  return v ? Number(v) : null;
};

function printCtx(db, active) {
  if (!active) return { company: null, companies: null };
  const co = documentCompany(db, { company_id: currentCompany(db) });
  return { company: co, companies: co ? [co] : [] };
}

function exportCsvFile(tableEl, name, colCount) {
  if (!tableEl) return;
  const rows = tableToRows(tableEl).map((r) => (r.length < colCount ? [...r, ...Array(colCount - r.length).fill('')] : r));
  downloadCsv(`${name}.csv`, rows);
}

function exportXlsxFile(tableEl, name, sheetName, columnTypes, db) {
  if (!tableEl) return;
  downloadXlsx(`${name}.xlsx`, tableEl, { sheetName: t(sheetName), columnTypes, negativeFormat: companyNegativeFormat(db, currentCompany(db)) });
}

const day = (date) => (date ? formatDate(date) : '');
const ROW_STEP = 500;
/**
 * Long reports show their first rows and a "Load more..." row. Printing shows them all, and so does `whole` while an
 * export reads the table.
 */
function useRowLimit(isPrinting) {
  const [limit, setLimit] = useState(ROW_STEP);
  const [all, setAll] = useState(false);
  const whole = (run) => () => { flushSync(() => setAll(true)); try { run(); } finally { setAll(false); } };
  return { limit: isPrinting || all ? Infinity : limit, more: () => setLimit((n) => n + ROW_STEP), whole };
}

/** The groups shown under the limit, each with the rows it still allows. */
function limitedGroups(groups, limit) {
  let left = limit;
  return groups.map((g) => { const rows = g.rows.slice(0, Math.max(0, left)); left -= g.rows.length; return { group: g, rows }; }).filter((g) => g.rows.length);
}

const MoreRow = ({ count, limit, more, cols }) => (count > limit
  ? <tr className="no-export"><td colSpan={cols}><button type="button" className="btn sm" onClick={more}>{t('Load more...')}</button></td></tr> : null);

function toggleItem(list, value) {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function OverviewCard({ card }) {
  return (
    <section className={`panel journal-card journal-color-${card.color}`}>
      <div className="journal-card-head">
        <div>
          <h3><a href={card.href}>{t(card.type.name)}</a></h3>
          {card.warehouseName && <div className="muted">{card.warehouseName}</div>}
        </div>
        <a className="btn primary sm" href={card.readyHref}>{`${card.ready} ${t('To Process')}`}</a>
      </div>
      <dl className="journal-card-stats">
        <div><dt>{t('Waiting')}</dt><dd><a href={card.waitingHref}>{card.waiting}</a></dd></div>
        <div><dt>{t('Late')}</dt><dd><a href={card.lateHref}>{card.late}</a></dd></div>
        <div><dt>{t('Back Orders')}</dt><dd><a href={card.backordersHref}>{card.backorders}</a></dd></div>
      </dl>
    </section>
  );
}

export function InventoryOverview({ leaf }) {
  const db = useDb();
  const cards = useMemo(() => inventoryOverview(db), [db]);
  return (
    <div className="dashboard">
      <div className="control-panel">
        <h1 className="cp-title">{t(leaf?.label || 'Overview')}</h1>
      </div>
      <div className="journal-cards">
        {cards.map((card) => <OverviewCard key={card.type.id} card={card} />)}
        {!cards.length && <p className="muted">{t('No records found.')}</p>}
      </div>
    </div>
  );
}

const MOVE_STATUS_CHIPS = [['todo', 'To Do'], ['done', 'Done']];
const MOVE_KIND_CHIPS = [
  ['incoming', 'Incoming'], ['outgoing', 'Outgoing'], ['internal', 'Internal'],
  ['scrap', 'Scrapped'], ['inventory', 'Inventory Adjustments'],
];
const MOVE_GROUPS = [
  ['', 'None'], ['product', 'Product'], ['status', 'Status'],
  ['month', 'Date'], ['transfer', 'Transfer'], ['location', 'Location'], ['category', 'Category'],
];

function MoveFiltersBar({ state, setters, scoped, onPrint, onCsv, onXlsx }) {
  const { statuses, kinds, dateFrom, dateTo, searchText, groupBy, showContact } = state;
  const { setStatuses, setKinds, setDateFrom, setDateTo, setSearchText, setGroupBy, setShowContact } = setters;
  return (
    <div className="control-panel">
      <h1 className="cp-title">{t('Moves History')}</h1>
      {MOVE_STATUS_CHIPS.map(([id, label]) => (
        <button key={id} type="button" className={`chip${statuses.includes(id) ? ' active' : ''}`} onClick={() => setStatuses(toggleItem(statuses, id))}>{t(label)}</button>
      ))}
      {MOVE_KIND_CHIPS.map(([id, label]) => (
        <button key={id} type="button" className={`chip${kinds.includes(id) ? ' active' : ''}`} onClick={() => setKinds(toggleItem(kinds, id))}>{t(label)}</button>
      ))}
      <label>{t('From')}<input aria-label={t('From')} type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} /></label>
      <label>{t('To')}<input aria-label={t('To')} type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} /></label>
      <input aria-label={t('Search')} placeholder={t('Search')} value={searchText} onChange={(e) => setSearchText(e.target.value)} />
      <label className="inline-select">
        {t('Group By')}
        <select aria-label={t('Group By')} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
          {MOVE_GROUPS.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
        </select>
      </label>
      <button type="button" className={`chip${showContact ? ' active' : ''}`} onClick={() => setShowContact(!showContact)}>{t('Contact')}</button>
      {scoped && <a className="btn sm" href="#/inventory/moves-history">{t('Clear Filters')}</a>}
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={onPrint}>{t('Print')}</button>
      <button type="button" className="btn sm" onClick={onCsv}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" onClick={onXlsx}>{t('Export XLSX')}</button>
    </div>
  );
}

function MoveRow({ row, showContact, showLot }) {
  const href = `#/inventory/transfers/${row.pickingId}`;
  return (
    <tr className="row-click" onClick={(e) => { if (e.target.tagName !== 'A') window.location.hash = href; }}>
      <td>{day(row.date)}</td>
      <td><a href={href}>{row.reference}</a></td>
      <td><a href={`#/inventory/products/${row.productId}`}>{row.productName}</a></td>
      {showLot && <td>{row.lotName}</td>}
      <td>{t(row.fromLocationName)}</td>
      <td>{t(row.toLocationName)}</td>
      {showContact && <td>{row.partnerName}</td>}
      <td className="num qty">{fmtQty(row.qty)}</td>
      <td>{row.uomName}</td>
      <td><span className="pill">{t(row.statusLabel)}</span></td>
    </tr>
  );
}

function MovesTable({ tableRef, rows, grouped, showContact, showLot, limit, more }) {
  const qtyIdx = 5 + Number(showLot) + Number(showContact);
  const cols = qtyIdx + 3;
  const headers = ['Date', 'Reference', 'Product', ...(showLot ? ['Lot/Serial Number'] : []), 'From', 'To', ...(showContact ? ['Contact'] : []), 'Quantity', 'Unit', 'Status'];
  const renderRows = (list) => list.map((r) => <MoveRow key={r.id} row={r} showContact={showContact} showLot={showLot} />);
  return (
    <div className="list-wrap"><table className="list report" ref={tableRef}>
      <thead><tr>{headers.map((h, i) => <th key={h} className={i === qtyIdx ? 'num' : undefined}>{t(h)}</th>)}</tr></thead>
      <tbody>
        {grouped.groups ? limitedGroups(grouped.groups, limit).map(({ group: g, rows: shown }) => (
          <Fragment key={g.key}>
            <tr className="group-row"><td colSpan={qtyIdx}><strong>{g.label}</strong> <span className="count">({g.rows.length})</span></td><td className="num qty"><strong>{fmtQty(g.qty)}</strong></td><td colSpan={2} /></tr>
            {renderRows(shown)}
          </Fragment>
        )) : renderRows(rows.slice(0, limit))}
        <MoreRow count={rows.length} limit={limit} more={more} cols={cols} />
        {!rows.length && <tr><td colSpan={cols} className="muted">{t('No records found.')}</td></tr>}
        {rows.length > 0 && (
          <tr className="rep-total"><td colSpan={qtyIdx}><strong>{t('Total')}</strong></td><td className="num qty"><strong>{fmtQty(grouped.totalQty)}</strong></td><td colSpan={2} /></tr>
        )}
      </tbody>
    </table></div>
  );
}

export function InventoryMovesReport({ leaf, params }) {
  const db = useDb();
  const tableRef = useRef(null);
  const [statuses, setStatuses] = useState(['done']);
  const [kinds, setKinds] = useState([]);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [searchText, setSearchText] = useState('');
  const [groupBy, setGroupBy] = useState('');
  const [showContact, setShowContact] = useState(false);
  const [isPrinting, setIsPrinting] = useState(false);
  const { limit, more, whole } = useRowLimit(isPrinting);

  const productId = paramNum(params, 'product_id');
  const locationId = paramNum(params, 'location_id');
  const lotId = paramNum(params, 'lot_id');
  const rows = useMemo(
    () => movesHistory(db, { statuses, kinds, dateFrom, dateTo, search: searchText, productId, locationId, lotId }),
    [db, statuses, kinds, dateFrom, dateTo, searchText, productId, locationId, lotId],
  );
  const grouped = useMemo(() => groupMovesHistory(rows, groupBy), [rows, groupBy]);
  const { company, companies } = printCtx(db, isPrinting);
  const showLot = inventoryFeature(db, 'group_stock_production_lot') || rows.some((r) => r.lotName);
  const colTypes = ['date', 'text', 'text', ...(showLot ? ['text'] : []), 'text', 'text', ...(showContact ? ['text'] : []), 'quantity', 'text', 'text'];

  const controls = (
    <MoveFiltersBar
      state={{ statuses, kinds, dateFrom, dateTo, searchText, groupBy, showContact }}
      setters={{ setStatuses, setKinds, setDateFrom, setDateTo, setSearchText, setGroupBy, setShowContact }}
      scoped={Boolean(productId || locationId || lotId)}
      onPrint={() => setIsPrinting(true)}
      onCsv={whole(() => exportCsvFile(tableRef.current, 'moves_history', colTypes.length))}
      onXlsx={whole(() => exportXlsxFile(tableRef.current, 'moves_history', leaf?.label || 'Moves History', colTypes, db))}
    />
  );

  return (
    <ReportPrintView active={isPrinting} company={company} companies={companies} title={t(leaf?.label || 'Moves History')} subtitle="" controls={controls} onBack={() => setIsPrinting(false)}>
      <MovesTable tableRef={tableRef} rows={rows} grouped={grouped} showContact={showContact} showLot={showLot} limit={limit} more={more} />
    </ReportPrintView>
  );
}

const STOCK_GROUPS = [['location', 'Location'], ['product', 'Product'], ['category', 'Category'], ['lot', 'Lot/Serial Number'], ['', 'None']];
const stockHeaders = (showLot) => ['Location', 'Product', ...(showLot ? ['Lot/Serial Number', 'Expiration Date', 'Removal Date'] : []), 'On Hand', 'Reserved', 'Available', 'Unit', 'History'];

function StockRow({ row, showLot }) {
  return (
    <tr>
      <td>{row.locationName}</td>
      <td><a href={`#/inventory/products/${row.productId}`}>{row.productName}</a></td>
      {showLot && <td>{row.lotName}</td>}
      {showLot && <td>{day(row.expirationDate)}</td>}
      {showLot && <td>{day(row.removalDate)}</td>}
      <td className="num qty">{fmtQty(row.quantity)}</td>
      <td className="num qty">{fmtQty(row.reserved)}</td>
      <td className="num qty">{fmtQty(row.available)}</td>
      <td>{row.uomName}</td>
      <td><a className="btn sm" href={`#/inventory/moves-history?product_id=${row.productId}&location_id=${row.locationId}${row.lotId ? `&lot_id=${row.lotId}` : ''}`}>{t('History')}</a></td>
    </tr>
  );
}

function StockTable({ tableRef, rows, grouped, showLot, limit, more }) {
  const qtyIdx = showLot ? 5 : 2;
  const cols = qtyIdx + 5;
  const renderRows = (list) => list.map((r) => <StockRow key={r.id} row={r} showLot={showLot} />);
  return (
    <div className="list-wrap"><table className="list report" ref={tableRef}>
      <thead><tr>{stockHeaders(showLot).map((h, i) => <th key={h} className={i >= qtyIdx && i <= qtyIdx + 2 ? 'num' : undefined}>{t(h)}</th>)}</tr></thead>
      <tbody>
        {grouped.groups ? limitedGroups(grouped.groups, limit).map(({ group: g, rows: shown }) => (
          <Fragment key={g.key}>
            <tr className="group-row">
              <td colSpan={qtyIdx}><strong>{g.label}</strong> <span className="count">({g.rows.length})</span></td>
              <td className="num qty"><strong>{fmtQty(g.quantity)}</strong></td>
              <td className="num qty"><strong>{fmtQty(g.reserved)}</strong></td>
              <td className="num qty"><strong>{fmtQty(g.available)}</strong></td>
              <td colSpan={2} />
            </tr>
            {renderRows(shown)}
          </Fragment>
        )) : renderRows(rows.slice(0, limit))}
        <MoreRow count={rows.length} limit={limit} more={more} cols={cols} />
        {!rows.length && <tr><td colSpan={cols} className="muted">{t('No records found.')}</td></tr>}
        {rows.length > 0 && (
          <tr className="rep-total">
            <td colSpan={qtyIdx}><strong>{t('Total')}</strong></td>
            <td className="num qty"><strong>{fmtQty(grouped.totals.quantity)}</strong></td>
            <td className="num qty"><strong>{fmtQty(grouped.totals.reserved)}</strong></td>
            <td className="num qty"><strong>{fmtQty(grouped.totals.available)}</strong></td>
            <td colSpan={2} />
          </tr>
        )}
      </tbody>
    </table></div>
  );
}

export function StockByLocationReport({ leaf }) {
  const db = useDb();
  const tableRef = useRef(null);
  const [negativeOnly, setNegativeOnly] = useState(false);
  const [expiredOnly, setExpiredOnly] = useState(false);
  const [groupBy, setGroupBy] = useState('location');
  const [isPrinting, setIsPrinting] = useState(false);
  const { limit, more, whole } = useRowLimit(isPrinting);

  const rows = useMemo(() => stockByLocation(db, { negativeOnly, expiredOnly }), [db, negativeOnly, expiredOnly]);
  const grouped = useMemo(() => groupStockByLocation(rows, groupBy), [rows, groupBy]);
  const { company, companies } = printCtx(db, isPrinting);
  const showLot = inventoryFeature(db, 'group_stock_production_lot') || rows.some((r) => r.lotName);
  const colTypes = ['text', 'text', ...(showLot ? ['text', 'date', 'date'] : []), 'quantity', 'quantity', 'quantity', 'text', 'text'];

  const controls = (
    <div className="control-panel">
      <h1 className="cp-title">{t(leaf?.label || 'Locations')}</h1>
      <button type="button" className={`chip${negativeOnly ? ' active' : ''}`} onClick={() => setNegativeOnly(!negativeOnly)}>{t('Negative Stock')}</button>
      <button type="button" className={`chip${expiredOnly ? ' active' : ''}`} onClick={() => setExpiredOnly(!expiredOnly)}>{t('Expired Lots')}</button>
      <label className="inline-select">
        {t('Group By')}
        <select aria-label={t('Group By')} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
          {STOCK_GROUPS.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
        </select>
      </label>
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
      <button type="button" className="btn sm" onClick={whole(() => exportCsvFile(tableRef.current, 'stock_by_location', 10))}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" onClick={whole(() => exportXlsxFile(tableRef.current, 'stock_by_location', leaf?.label || 'Locations', colTypes, db))}>{t('Export XLSX')}</button>
    </div>
  );

  return (
    <ReportPrintView active={isPrinting} company={company} companies={companies} title={t(leaf?.label || 'Locations')} subtitle="" controls={controls} onBack={() => setIsPrinting(false)}>
      <StockTable tableRef={tableRef} rows={rows} grouped={grouped} showLot={showLot} limit={limit} more={more} />
    </ReportPrintView>
  );
}

function ForecastKpis({ header }) {
  const items = [
    ['On Hand', header.onHand],
    ['Incoming', header.incoming],
    ['Outgoing', header.outgoing],
    ['Forecasted', header.forecasted],
    ['Free to Use', header.free],
  ];
  return (
    <>
      <div className="kpis">
        {items.map(([label, val]) => (
          <div key={label} className="kpi">
            <div className="kpi-label">{t(label)}</div>
            <div className="kpi-val">{`${fmtQty(val)}${header.uomName ? ` ${header.uomName}` : ''}`}</div>
          </div>
        ))}
      </div>
      {(header.draftIncoming > 0 || header.draftOutgoing > 0) && (
        <div className="muted" style={{ margin: '0 16px 12px' }}>
          {`${t('Draft Incoming')}: ${fmtQty(header.draftIncoming)} · ${t('Draft Outgoing')}: ${fmtQty(header.draftOutgoing)}`}
        </div>
      )}
    </>
  );
}

function ForecastRow({ line, idx }) {
  const repNode = line.replenishmentHref ? <a href={line.replenishmentHref}>{line.replenishment}</a> : t(line.replenishment);
  const usedNode = line.usedByHref ? <a href={line.usedByHref}>{line.usedBy}</a> : (line.usedBy || '');
  return (
    <tr key={idx}>
      <td>{repNode}{line.late && <> <span className="pill">{t('Late')}</span></>}</td>
      <td>{day(line.receiptDate)}</td>
      <td className="num qty">{fmtQty(line.qty)}</td>
      <td>{usedNode}</td>
      <td>{day(line.deliveryDate)}</td>
    </tr>
  );
}

export function ForecastReport({ leaf, params }) {
  const db = useDb();
  const tableRef = useRef(null);
  const [isPrinting, setIsPrinting] = useState(false);
  const goods = useMemo(() => viewRecords(db, 'product').filter((p) => p.type === 'goods'), [db]);
  const paramId = paramNum(params, 'product_id');
  const activeId = (paramId && read(db, 'product', paramId)?.type === 'goods') ? paramId : (goods[0]?.id ?? null);
  const report = useMemo(() => (activeId ? forecastReport(db, activeId, { asOf: today() }) : null), [db, activeId]);
  const { company, companies } = printCtx(db, isPrinting);
  const colTypes = ['text', 'date', 'quantity', 'text', 'date'];

  const controls = (
    <div className="control-panel">
      <h1 className="cp-title">{t(leaf?.label || 'Forecasted')}</h1>
      <label className="inline-select">
        {t('Product')}
        <select aria-label={t('Product')} value={activeId ?? ''} onChange={(e) => { window.location.hash = `#/inventory/forecast?product_id=${e.target.value}`; }}>
          {goods.map((p) => <option key={p.id} value={p.id}>{p.default_code ? `[${p.default_code}] ${p.name}` : p.name}</option>)}
        </select>
      </label>
      {activeId && <a className="btn sm" href={`#/inventory/products/${activeId}`}>{report?.header?.product?.name || t('Product')}</a>}
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
      <button type="button" className="btn sm" onClick={() => exportCsvFile(tableRef.current, 'forecast_report', 5)}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" onClick={() => exportXlsxFile(tableRef.current, 'forecast_report', 'Forecasted', colTypes, db)}>{t('Export XLSX')}</button>
    </div>
  );

  return (
    <ReportPrintView active={isPrinting} company={company} companies={companies} title={t(leaf?.label || 'Forecasted')} subtitle={report?.header?.product?.name || ''} controls={controls} onBack={() => setIsPrinting(false)}>
      {report && <ForecastKpis header={report.header} />}
      <div className="list-wrap"><table className="list report" ref={tableRef}>
        <thead><tr>{['Replenishment', 'Receipt Date', 'Quantity', 'Used by', 'Delivery Date'].map((h, i) => <th key={h} className={i === 2 ? 'num' : undefined}>{t(h)}</th>)}</tr></thead>
        <tbody>
          {(report?.lines ?? []).map((line, idx) => <ForecastRow key={idx} line={line} idx={idx} />)}
          {!report?.lines?.length && <tr><td colSpan={5} className="muted">{t('No records found.')}</td></tr>}
        </tbody>
      </table></div>
    </ReportPrintView>
  );
}
