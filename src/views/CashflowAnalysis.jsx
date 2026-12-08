import { ReportPrintView } from './FinancialReportPrint.jsx';
import { read } from '../orm.js';
import { documentCompany } from '../models/company.js';
import { downloadCsv, tableToRows } from '../csv.js';
import { useRef, useState } from 'react';
import { t } from '../i18n.js';
import { isoDate, today } from '../models/common.js';
import { cashflowAnalysis } from '../models/reports.js';
import { useDb } from '../store.js';
import { downloadXlsx } from '../xlsx.js';
import { CompanySelect, companyNegativeFormat, reportCompanyScope, reportMoney } from './reportCompany.jsx';

const measures = ['Inflow', 'Outflow', 'Net'];
const measureKeys = ['inflow', 'outflow', 'net'];

/** Cashflow Analysis report view with date range, company filter, and journal pivot toggle. */
export function CashflowAnalysis() {
  const sourceDb = useDb();
  const tableRef = useRef(null);
  const [companyId, setCompanyId] = useState('all');
  const { companyDb: db, availableCompanies, companies, selectedCompany } = reportCompanyScope(sourceDb, companyId);
  const fmtMoney = reportMoney(db, selectedCompany);
  const negativeFormat = companyNegativeFormat(db, selectedCompany);
  const [to, setTo] = useState(today);
  const [from, setFrom] = useState(() => {
    const date = new Date();
    return isoDate(new Date(date.getFullYear(), date.getMonth() - 11, 1));
  });
  const [pivot, setPivot] = useState(false);
  // { month: string, journalId: number|null, measure: string } – null means nothing selected
  const [drillSel, setDrillSel] = useState(null);
  const [isPrinting, setIsPrinting] = useState(false);
  const { rows, journals } = cashflowAnalysis(db, {
    from,
    to,
    ...(selectedCompany !== 'all' ? { company_id: Number(selectedCompany) } : {}),
    includeDetails: Boolean(drillSel) && !isPrinting,
  });
  const drillEntries = (() => {
    if (!drillSel) return [];
    const row = rows.find((r) => r.month === drillSel.month);
    if (!row) return [];
    const lines = drillSel.journalId === null
      ? row.lines ?? []
      : (row.journals.get(drillSel.journalId)?.lines ?? []);
    const { measure } = drillSel;
    if (measure === 'inflow') return lines.filter((l) => l.amount > 0);
    if (measure === 'outflow') return lines.filter((l) => l.amount < 0);
    return lines;
  })();
  const printCompanies = (selectedCompany === 'all' ? companies : companies.filter ( (company) => company.id === Number(selectedCompany))).map((company) => documentCompany(sourceDb, { company_id: company.id })).filter(Boolean);
  const exportXlsx = () => {
    if (!tableRef.current) return;
    downloadXlsx('cashflow_analysis.xlsx', tableRef.current, { sheetName: t('Cashflow Analysis'), negativeFormat });
  };
  const controls = <div className="control-panel"><h1 className="cp-title">{t('Cashflow Analysis')}</h1>
      <label>{t('From')} <input type="date" value={from} onChange={(event) => { setFrom(event.target.value); setDrillSel(null); }} /></label>
      <label>{t('To')} <input type="date" value={to} onChange={(event) => { setTo(event.target.value); setDrillSel(null); }} /></label>
      {availableCompanies.length > 1 && <CompanySelect companies={companies} value={selectedCompany} onChange={(v) => { setCompanyId(v); setDrillSel(null); }} />}
      <button type="button" className="btn sm" onClick={() => { setPivot(!pivot); setDrillSel(null); }}>{t(pivot ? 'Monthly Summary' : 'Pivot by Journal')}</button>
      <span className="spacer" />
      <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
      <button type="button" className="btn sm" onClick={() => downloadCsv('cashflow-analysis.csv', tableToRows(tableRef.current))}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" onClick={exportXlsx}>{t('Download XLSX')}</button>
    </div>;
  return <ReportPrintView active={isPrinting} company={printCompanies[0]} companies={printCompanies} title={t('Cashflow Analysis')} subtitle={`${from} - ${to}`} controls={controls} onBack={() => setIsPrinting(false)}>
    <div className="list-wrap"><table ref={tableRef} className="list report">
      <thead>{pivot ? <>
        <tr><th>{t('Month')}</th>{journals.map((journal) => <th key={journal.id} colSpan={3}>{journal.name}</th>)}</tr>
        <tr><th />{journals.flatMap((journal) => measures.map((label) => <th key={`${journal.id}-${label}`} className="num">{t(label)}</th>))}</tr>
      </> : <tr><th>{t('Month')}</th>{measures.map((label) => <th key={label} className="num">{t(label)}</th>)}</tr>}</thead>
      <tbody>{rows.map((row) => {
        // Build an array of { amount, journalId, measure } so each cell carries its own identity
        const cells = pivot
          ? journals.flatMap((journal) => {
              const sums = row.journals.get(journal.id);
              return measureKeys.map((mk) => ({ amount: sums?.[mk] ?? 0, journalId: journal.id, measure: mk, hasSums: sums != null, sums }));
            })
          : measureKeys.map((mk) => ({ amount: row[mk], journalId: null, measure: mk, hasSums: true, sums: row }));
        return <tr key={row.month}><td>{row.month}</td>
          {cells.map(({ amount, journalId, measure, hasSums, sums }) => {
            const isSelected = drillSel?.month === row.month && drillSel?.journalId === journalId && drillSel?.measure === measure;
            const cellKey = `${journalId ?? 'all'}-${measure}`;
            const text = fmtMoney(amount);
            const hasDrill = hasSums && (amount !== 0 || (measure === 'net' && (sums.inflow !== 0 || sums.outflow !== 0)));
            return <td key={cellKey} className="num">
              {!isPrinting && hasDrill
                ? <button
                    type="button"
                    className="tax-drill-toggle"
                    aria-expanded={isSelected}
                    onClick={() => setDrillSel(isSelected ? null : { month: row.month, journalId, measure })}
                  >{text}</button>
                : text}
            </td>;
          })}
        </tr>;
      })}</tbody>
    </table></div>
    {!isPrinting && drillSel && (
      <section className="list-wrap" aria-label={t('Bank Transactions')}>
        <div className="view-toolbar">
          <h2>{t('Bank Transactions')}</h2>
          <button type="button" className="btn sm" onClick={() => setDrillSel(null)}>{t('Close')}</button>
        </div>
        <table className="list report">
          <thead>
            <tr>
              <th>{t('Date')}</th>
              <th>{t('Journal')}</th>
              <th>{t('Label')}</th>
              <th className="num">{t('Amount')}</th>
            </tr>
          </thead>
          <tbody>
            {drillEntries.map(({ id, amount }) => {
              const line = read(db, 'account.bank.statement.line', id);
              if (!line) return null;
              return (
                <tr key={id}>
                  <td>{line.date}</td>
                  <td>{read(db, 'account.journal', line.journal_id)?.name}</td>
                  <td><a href={`#/accounting/bank/${id}`}>{line.payment_ref}</a></td>
                  <td className="num">{fmtMoney(amount)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    )}
  </ReportPrintView>;
}
