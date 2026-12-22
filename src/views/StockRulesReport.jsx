import { useMemo, useState } from 'react';
import { viewRecords } from '../companyView.js';
import { t } from '../i18n.js';
import { reportWarehouses, stockRulesHref, stockRulesReport } from '../models/stock-rules-report.js';
import { read } from '../orm.js';
import { useDb } from '../store.js';
import { ReportPrintView } from './FinancialReportPrint.jsx';
import { fmtQty, paramNum, printCtx } from './InventoryReports.jsx';

const paramIds = (params, key) => {
  const v = typeof params?.get === 'function' ? params.get(key) : params?.[key];
  return String(v ?? '').split(',').map(Number).filter((x) => Number.isInteger(x) && x > 0);
};

const MARK = { width: 10, height: 10, flex: 'none' };

/** One mark of a rule's row (Odoo report_stock_rule line, arrows, suspension points and bar). */
function Mark({ kind, color }) {
  const stroke = { stroke: color, fill: color };
  if (kind === 'line') return <svg className="rule-line" style={{ flex: 1, height: 10, minWidth: 20 }} viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="5" x2="100" y2="5" style={{ stroke: color }} /></svg>;
  if (kind === 'bar') return <svg className="rule-mark" style={MARK} viewBox="0 0 2 10" aria-hidden="true"><line x1="1" y1="0" x2="1" y2="10" style={{ stroke: color }} /></svg>;
  if (kind === 'dots') return <svg className="rule-mark" style={MARK} viewBox="0 0 10 10" aria-hidden="true"><line x1="1" y1="5" x2="4.5" y2="5" style={{ stroke: color }} /><line x1="5.5" y1="5" x2="9" y2="5" style={{ stroke: color }} /></svg>;
  // Arrows point the way the goods go, which stays left to right on the page in Arabic too (the table is drawn LTR).
  const points = kind === 'arrow-right' ? '0,0 0,10 10,5' : '0,5 10,10 10,0';
  return <svg className="rule-mark" style={MARK} viewBox="0 0 10 10" aria-hidden="true"><polygon points={points} style={stroke} /></svg>;
}

function RuleCell({ row }) {
  return (
    <td colSpan={row.end - row.start + 1} className="rule-cell" title={row.route_name}>
      <a href={`#/inventory/rules/${row.rule_id}`} className="rule-marks" style={{ display: 'flex', alignItems: 'center' }}>
        {row.symbols.map((kind, i) => <Mark key={`${kind}-${i}`} kind={kind} color={row.color} />)}
      </a>
      <div className="rule-name" style={{ color: row.color, textAlign: 'center' }}>{row.picking_type || row.rule_name}</div>
    </td>
  );
}

function Legend() {
  const items = [
    ['Push Rule', ['arrow-right', 'line']],
    ['Pull Rule', ['line', 'arrow-right']],
    ['Trigger Another Rule', ['dots', 'line']],
    ['Trigger Another Rule If No Stock', ['dots', 'bar', 'line']],
  ];
  return (
    <div className="rule-legend">
      <h3>{t('Legend')}</h3>
      {items.map(([label, marks]) => (
        <div key={label} className="rule-legend-line" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <span style={{ minWidth: '16rem' }}>{t(label)}</span>
          <span dir="ltr" style={{ display: 'flex', alignItems: 'center', width: '8rem' }}>{marks.map((kind, i) => <Mark key={`${kind}-${i}`} kind={kind} color="currentColor" />)}</span>
        </div>
      ))}
    </div>
  );
}

/** The Stock Rules Report of a product (Odoo stock.report_stock_rule): its locations and the rules between them. */
export function StockRulesReport({ leaf, params }) {
  const db = useDb();
  const [isPrinting, setIsPrinting] = useState(false);
  const goods = useMemo(() => viewRecords(db, 'product').filter((p) => p.type === 'goods'), [db]);
  const paramId = paramNum(params, 'product_id');
  const productId = (paramId && read(db, 'product', paramId)?.type === 'goods') ? paramId : (goods[0]?.id ?? null);
  const warehouses = reportWarehouses(db);
  const asked = paramIds(params, 'warehouse_ids').filter((id) => warehouses.some((w) => w.id === id));
  const warehouseIds = asked.length ? asked : warehouses.slice(0, 1).map((w) => w.id);
  const routeIds = paramIds(params, 'route_ids');
  const report = useMemo(() => (productId ? stockRulesReport(db, productId, { warehouseIds, soRouteIds: routeIds }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [db, productId, warehouseIds.join(','), routeIds.join(',')]);
  const { company, companies } = printCtx(db, isPrinting);
  const title = t(leaf?.label || 'Stock Rules Report');
  const open = (product) => { window.location.hash = stockRulesHref(product, warehouseIds, routeIds); };

  const controls = (
    <div className="control-panel">
      <h1 className="cp-title">{title}</h1>
      <label className="inline-select">
        {t('Product')}
        <select aria-label={t('Product')} value={productId ?? ''} onChange={(e) => open(Number(e.target.value))}>
          {goods.map((o) => <option key={o.id} value={o.id}>{o.default_code ? `[${o.default_code}] ${o.name}` : o.name}</option>)}
        </select>
      </label>
      {productId && <a className="btn sm" href={`#/inventory/products/${productId}`}>{report?.product?.name || t('Product')}</a>}
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
    </div>
  );
  const subtitle = [report?.product?.name, warehouses.filter((w) => warehouseIds.includes(w.id)).map((w) => w.name).join(', ')].filter(Boolean).join(' · ');
  const columns = report?.locations ?? [];
  return (
    <ReportPrintView active={isPrinting} company={company} companies={companies} title={title} subtitle={subtitle} controls={controls} onBack={() => setIsPrinting(false)}>
      {report && (
        <div className="table-wrap" dir="ltr">
          <table className="list report-stock-rule">
            <thead>
              <tr>
                {columns.map((loc) => (
                  <th key={loc.id} scope="col">
                    <a href={`#/inventory/locations/${loc.id}`}>{loc.name}</a>
                    {loc.putaways.map((p) => <div key={`p${p.id}`} className="muted">{t('Putaway: {location}', { location: p.location })}</div>)}
                    {loc.orderpoints.map((op) => (
                      <div key={`o${op.id}`} className="muted">
                        <a href={`#/inventory/replenishment/${op.id}`}>[{op.name}]</a>
                        <div>{t('min: {min}, max: {max}', { min: fmtQty(op.min), max: fmtQty(op.max) })}</div>
                      </div>
                    ))}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row) => (
                <tr key={row.rule_id}>
                  {Array.from({ length: row.start }, (_, i) => <td key={`b${i}`} />)}
                  <RuleCell row={row} />
                  {Array.from({ length: columns.length - row.end - 1 }, (_, i) => <td key={`a${i}`} />)}
                </tr>
              ))}
              {!report.rows.length && <tr><td colSpan={Math.max(1, columns.length)} className="muted">{t('No route applies to this product in the selected warehouses.')}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      <Legend />
    </ReportPrintView>
  );
}
