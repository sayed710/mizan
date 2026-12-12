import { useState } from 'react';
import { t } from '../i18n.js';
import { read, write } from '../orm.js';
import { display, money, unconfiguredMoney } from '../ui.jsx';
import { commit, getDb, getUser } from '../store.js';
import { snapshotTableData } from '../models/reportSnapshots.js';
import { documentCompany } from '../models/company.js';
import { downloadReportPdf } from '../reportPdf.js';
import { downloadCsv } from '../csv.js';
import { downloadXlsx } from '../xlsx.js';
import { ReportPrintView } from './FinancialReportPrint.jsx';

export function SnapshotView({ snapshot, db, onBack }) {
  const [printing, setPrinting] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState(snapshot.name);
  const { headers, rows, exportRows, displayFormatted } = snapshotTableData(snapshot.lines);
  const currency = read(db, 'res.currency', snapshot.currency_id);
  const negativeFormat = snapshot.options?.negativeFormat ?? 'minus';
  const formatCell = (cell) => displayFormatted || typeof cell !== 'number' ? cell : currency ? money(cell, currency.name, currency, { negativeFormat }) : unconfiguredMoney(cell, { negativeFormat });
  const report = read(db, 'account.report', snapshot.report_id);
  const company = documentCompany(db, { company_id: snapshot.company_id });
  const controls = <div className="control-panel">
    <h1 className="cp-title">{report?.name ?? snapshot.name}</h1>
    <button type="button" className="btn sm" onClick={onBack}>{t('Back to live report')}</button>
    <button type="button" className="btn sm" onClick={async () => { try { await downloadReportPdf({ report: 'snapshot', snapshotId: snapshot.id, company_id: snapshot.company_id }, 'snapshot.pdf'); } catch (e) { setError(e.message); } }}>{t('PDF')}</button>
    <button type="button" className="btn sm" onClick={() => setPrinting(true)}>{t('Print')}</button>
    <button type="button" className="btn sm" onClick={() => downloadCsv('snapshot.csv', exportRows)}>{t('Download CSV')}</button>
    <button type="button" className="btn sm" onClick={() => downloadXlsx('snapshot.xlsx', exportRows, { sheetName: snapshot.name })}>{t('Export XLSX')}</button>
    <span className="spacer" />
    <label className="inline-select">{t('Name')} <input aria-label={t('Name')} style={{ width: '12rem' }} value={name} onChange={(event) => setName(event.target.value)} /></label>
    <button type="button" className="btn sm" onClick={async () => { try { const next = write(getDb(), 'account.report.snapshot', snapshot.id, { name }, { login: getUser()?.login ?? 'local' }); const result = await commit(next); if (result?.ok === false) throw new Error(result.error); setError(''); } catch (e) { setError(e.message); } }}>{t('Save')}</button>
    {error && <span role="alert">{t(error)}</span>}
  </div>;
  return <ReportPrintView active={printing} company={company} title={snapshot.name} controls={controls} onBack={() => setPrinting(false)}>
    <p style={{ paddingInline: 16 }}><strong>{t('Snapshot')}: {snapshot.name}</strong> ({t('Saved')} {display(db, { type: 'datetime' }, snapshot.create_date)} {t('by')} {snapshot.create_uid})</p>
    <div className="list-wrap"><table className="list report"><thead><tr>{headers.map((cell, i) => <th className={i ? 'num' : undefined} key={i}>{!displayFormatted && typeof cell === 'string' ? cell.replace(/ \(\.[^)]*\)$/, '') : cell}</th>)}</tr></thead><tbody>{rows.map((row, i) => <tr key={i} className={row.strong ? 'rep-total strong' : undefined}><td style={{ paddingInlineStart: `${(Number(row.level) || 0) * 1.5 + 0.75}rem` }}>{row.label}</td>{row.cells.map((cell, j) => <td className="num" key={j}>{formatCell(cell)}</td>)}</tr>)}</tbody></table></div>
  </ReportPrintView>;
}
