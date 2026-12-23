import { Fragment, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { canSeeCost } from '../access.js';
import { viewRecords } from '../companyView.js';
import { downloadCsv, tableToRows } from '../csv.js';
import { t } from '../i18n.js';
import { currentCompany, documentCompany } from '../models/company.js';
import { groupMovesHistory, groupStockByLocation, movesHistory, stockByLocation } from '../models/inventory-moves.js';
import { inventoryFeature } from '../models/inventory-features.js';
import { inventoryOverview } from '../models/inventory-overview.js';
import { unitCostHistory } from '../models/unit-cost-history.js';
import { read } from '../orm.js';
import { getUser, useDb } from '../store.js';
import { formatDate } from '../ui.jsx';
import { downloadXlsx } from '../xlsx.js';
import { ReportPrintView } from './FinancialReportPrint.jsx';
import { companyNegativeFormat, reportMoney } from './reportCompany.jsx';

export const fmtQty = (n) => Number((Number(n) || 0).toPrecision(12));
export const paramNum = (params, key) => {
  const v = typeof params?.get === 'function' ? params.get(key) : params?.[key];
  return v ? Number(v) : null;
};

export function printCtx(db, active) {
  if (!active) return { company: null, companies: null };
  const co = documentCompany(db, { company_id: currentCompany(db) });
  return { company: co, companies: co ? [co] : [] };
}

export function exportCsvFile(tableEl, name, colCount) {
  if (!tableEl) return;
  const rows = tableToRows(tableEl).map((r) => (r.length < colCount ? [...r, ...Array(colCount - r.length).fill('')] : r));
  downloadCsv(`${name}.csv`, rows);
}

export function exportXlsxFile(tableEl, name, sheetName, columnTypes, db) {
  if (!tableEl) return;
  downloadXlsx(`${name}.xlsx`, tableEl, { sheetName: t(sheetName), columnTypes, negativeFormat: companyNegativeFormat(db, currentCompany(db)) });
}

export const day = (date) => (date ? formatDate(date) : '');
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

const STOCK_GROUPS = [['location', 'Location'], ['product', 'Product'], ['category', 'Category'], ['lot', 'Lot/Serial Number'], ['owner', 'Owner'], ['', 'None']];
const stockHeaders = (showLot, showExpiry, showOwner) => ['Location', 'Product', ...(showOwner ? ['Owner'] : []), ...(showLot ? ['Lot/Serial Number'] : []), ...(showLot && showExpiry ? ['Expiration Date', 'Removal Date'] : []), 'On Hand', 'Reserved', 'Available', 'Unit', 'History'];

function StockRow({ row, showLot, showExpiry, showOwner }) {
  return (
    <tr>
      <td>{row.locationName}</td>
      <td><a href={`#/inventory/products/${row.productId}`}>{row.productName}</a></td>
      {showOwner && <td>{row.ownerName}</td>}
      {showLot && <td>{row.lotName}</td>}
      {showLot && showExpiry && <td>{day(row.expirationDate)}</td>}
      {showLot && showExpiry && <td>{day(row.removalDate)}</td>}
      <td className="num qty">{fmtQty(row.quantity)}</td>
      <td className="num qty">{fmtQty(row.reserved)}</td>
      <td className="num qty">{fmtQty(row.available)}</td>
      <td>{row.uomName}</td>
      <td><a className="btn sm" href={`#/inventory/moves-history?product_id=${row.productId}&location_id=${row.locationId}${row.lotId ? `&lot_id=${row.lotId}` : ''}`}>{t('History')}</a></td>
    </tr>
  );
}

function StockTable({ tableRef, rows, grouped, showLot, showExpiry = true, showOwner = false, limit, more }) {
  const qtyIdx = 2 + (showOwner ? 1 : 0) + (showLot ? 1 : 0) + (showLot && showExpiry ? 2 : 0);
  const cols = qtyIdx + 5;
  const renderRows = (list) => list.map((r) => <StockRow key={r.id} row={r} showLot={showLot} showExpiry={showExpiry} showOwner={showOwner} />);
  return (
    <div className="list-wrap"><table className="list report" ref={tableRef}>
      <thead><tr>{stockHeaders(showLot, showExpiry, showOwner).map((h, i) => <th key={h} className={i >= qtyIdx && i <= qtyIdx + 2 ? 'num' : undefined}>{t(h)}</th>)}</tr></thead>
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

  const rows = useMemo(() => stockByLocation(db, { negativeOnly, expiredOnly: expiredOnly && inventoryFeature(db, 'module_product_expiry') }), [db, negativeOnly, expiredOnly]);
  const grouped = useMemo(() => groupStockByLocation(rows, groupBy), [rows, groupBy]);
  const { company, companies } = printCtx(db, isPrinting);
  const showLot = inventoryFeature(db, 'group_stock_production_lot') || rows.some((r) => r.lotName);
  // Expiration and removal dates, and the Expired Lots filter, come with Expiration Dates (Odoo product_expiry).
  const showExpiry = inventoryFeature(db, 'module_product_expiry');
  const showOwner = inventoryFeature(db, 'group_stock_tracking_owner') || rows.some((r) => r.ownerId);
  const colTypes = ['text', 'text', ...(showOwner ? ['text'] : []), ...(showLot ? ['text'] : []), ...(showLot && showExpiry ? ['date', 'date'] : []), 'quantity', 'quantity', 'quantity', 'text', 'text'];

  const controls = (
    <div className="control-panel">
      <h1 className="cp-title">{t(leaf?.label || 'Locations')}</h1>
      <button type="button" className={`chip${negativeOnly ? ' active' : ''}`} onClick={() => setNegativeOnly(!negativeOnly)}>{t('Negative Stock')}</button>
      {showExpiry && <button type="button" className={`chip${expiredOnly ? ' active' : ''}`} onClick={() => setExpiredOnly(!expiredOnly)}>{t('Expired Lots')}</button>}
      <label className="inline-select">
        {t('Group By')}
        <select aria-label={t('Group By')} value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
          {STOCK_GROUPS.filter(([v]) => v !== 'owner' || showOwner).map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
        </select>
      </label>
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
      <button type="button" className="btn sm" onClick={whole(() => exportCsvFile(tableRef.current, 'stock_by_location', 10 + (showOwner ? 1 : 0)))}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" onClick={whole(() => exportXlsxFile(tableRef.current, 'stock_by_location', leaf?.label || 'Locations', colTypes, db))}>{t('Export XLSX')}</button>
    </div>
  );

  return (
    <ReportPrintView active={isPrinting} company={company} companies={companies} title={t(leaf?.label || 'Locations')} subtitle="" controls={controls} onBack={() => setIsPrinting(false)}>
      <StockTable tableRef={tableRef} rows={rows} grouped={grouped} showLot={showLot} showExpiry={showExpiry} showOwner={showOwner} limit={limit} more={more} />
    </ReportPrintView>
  );
}

const HISTORY_KINDS = {
  in: 'Receipt',
  out: 'Delivery',
  adjustment: 'Inventory Adjustment',
  revaluation: 'Revaluation',
  value_adjustment: 'Receipt Value Adjustment',
  landed: 'Landed Cost',
};

function CostHistoryTable({ tableRef, rows, showLot, fmtMoney, limit, more }) {
  const headers = ['Date', 'Reference', 'Kind', ...(showLot ? ['Lot/Serial Number'] : []), 'Added Quantity', 'Added Value', 'Total Quantity', 'Total Value', 'Unit Cost', 'Description'];
  const numStart = showLot ? 4 : 3;
  return (
    <div className="list-wrap"><table className="list report" ref={tableRef}>
      <thead>
        <tr>{headers.map((h, i) => <th key={h} className={i >= numStart && i <= numStart + 4 ? 'num' : undefined}>{t(h)}</th>)}</tr>
      </thead>
      <tbody>
        {rows.slice(0, limit).map((row) => (
          <tr key={row.id}>
            <td>{row.date === '0001-01-01' ? t('Opening') : day(row.date)}</td>
            <td>{row.pickingId ? <a href={`#/inventory/transfers/${row.pickingId}`}>{row.reference}</a> : row.reference}</td>
            <td>{t(HISTORY_KINDS[row.kind] || row.kind)}</td>
            {showLot && <td>{row.lotName}</td>}
            <td className="num qty">{fmtQty(row.addedQty)}</td>
            <td className="num">{fmtMoney(row.addedValue)}</td>
            <td className="num qty">{fmtQty(row.totalQty)}</td>
            <td className="num">{fmtMoney(row.totalValue)}</td>
            <td className="num">{fmtMoney(row.unitCost)}</td>
            <td>{row.description}</td>
          </tr>
        ))}
        <MoreRow count={rows.length} limit={limit} more={more} cols={headers.length} />
        {!rows.length && <tr><td colSpan={headers.length} className="muted">{t('No records found.')}</td></tr>}
      </tbody>
    </table></div>
  );
}

export function UnitCostHistoryReport({ leaf, params }) {
  const db = useDb();
  const tableRef = useRef(null);
  const [isPrinting, setIsPrinting] = useState(false);
  const { limit, more, whole } = useRowLimit(isPrinting);
  const allowed = canSeeCost(db, getUser());
  const goods = useMemo(() => viewRecords(db, 'product').filter((p) => p.type === 'goods'), [db]);
  const paramId = paramNum(params, 'product_id');
  const productId = goods.some((p) => p.id === paramId) ? paramId : (goods[0]?.id ?? null);
  const product = productId ? read(db, 'product', productId) : null;
  const rows = useMemo(() => (allowed && productId ? unitCostHistory(db, productId).slice().reverse() : []), [allowed, db, productId]);
  const { company, companies } = printCtx(db, isPrinting);
  const fmtMoney = reportMoney(db, currentCompany(db));
  const showLot = Boolean(product?.lot_valuated || rows.some((r) => r.lotName));
  const colTypes = ['date', 'text', 'text', ...(showLot ? ['text'] : []), 'quantity', 'number', 'quantity', 'number', 'number', 'text'];
  const title = t(leaf?.label || 'Unit Cost History');

  if (!allowed) {
    return (
      <div className="dashboard">
        <div className="control-panel"><h1 className="cp-title">{title}</h1></div>
        <p className="muted">{t('No records found.')}</p>
      </div>
    );
  }

  const controls = (
    <div className="control-panel">
      <h1 className="cp-title">{title}</h1>
      <label className="inline-select">
        {t('Product')}
        <select aria-label={t('Product')} value={productId ?? ''} onChange={(e) => { window.location.hash = `#/inventory/unit-cost-history?product_id=${Number(e.target.value)}`; }}>
          {goods.map((p) => <option key={p.id} value={p.id}>{p.default_code ? `[${p.default_code}] ${p.name}` : p.name}</option>)}
        </select>
      </label>
      {product && <a className="btn sm" href={`#/inventory/products/${product.id}`}>{product.name}</a>}
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
      <button type="button" className="btn sm" onClick={whole(() => exportCsvFile(tableRef.current, 'unit_cost_history', colTypes.length))}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" onClick={whole(() => exportXlsxFile(tableRef.current, 'unit_cost_history', leaf?.label || 'Unit Cost History', colTypes, db))}>{t('Export XLSX')}</button>
    </div>
  );

  return (
    <ReportPrintView active={isPrinting} company={company} companies={companies} title={title} subtitle={product?.name || ''} controls={controls} onBack={() => setIsPrinting(false)}>
      <CostHistoryTable tableRef={tableRef} rows={rows} showLot={showLot} fmtMoney={fmtMoney} limit={limit} more={more} />
    </ReportPrintView>
  );
}
