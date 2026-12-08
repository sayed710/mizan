import { viewRecords } from '../companyView.js';
import { CompanySelect, companyNegativeFormat, reportCompanyScope, reportMoney } from './reportCompany.jsx';
import { ReportPrintView } from './FinancialReportPrint.jsx';
import { documentCompany } from '../models/company.js';
import { downloadCsv, tableToRows } from '../csv.js';
import { downloadXlsx } from '../xlsx.js';
import { useRef, useState } from 'react';
import { read } from '../orm.js';
import { useDb } from '../store.js';
import { t } from '../i18n.js';
import { cents, findCompanyCurrencyRecord } from '../money.js';
import { today } from '../models/common.js';

export function LoansAnalysis() {
  const sourceDb = useDb();
  const [companyId, setCompanyId] = useState('all');
  const { companyDb: db, availableCompanies, companies, selectedCompany } = reportCompanyScope(sourceDb, companyId);
  const [date, setDate] = useState(today());
  const [status, setStatus] = useState('all');
  const [loanDateFrom, setLoanDateFrom] = useState('');
  const [loanDateTo, setLoanDateTo] = useState('');
  const hasDateBound = Boolean(loanDateFrom || loanDateTo);
  const invalidDateRange = Boolean(loanDateFrom && loanDateTo && loanDateFrom > loanDateTo);
  const tableRef = useRef(null);
  const loans = viewRecords(db, 'account.loan').filter((loan) => {
    if (selectedCompany !== 'all' && (loan.company_id ?? 1) !== Number(selectedCompany)) return false;
    if (status === 'current' && loan.state !== 'draft' && loan.state !== 'running') return false;
    if (status === 'closed' && loan.state !== 'closed') return false;
    if (hasDateBound) {
      if (!loan.start_date) return false;
      if (loanDateFrom && loan.start_date < loanDateFrom) return false;
      if (loanDateTo && loan.start_date > loanDateTo) return false;
    }
    return true;
  });
  const posted = (id, loan) => {
    const move = read(db, 'account.move', id);
    return move?.state === 'posted' && (move.company_id ?? 1) === (loan.company_id ?? 1) && (move.date || move.invoice_date) <= date ? move : null;
  };
  const amount = (move, accountId) => (move?.line_ids ?? []).reduce((sum, line) => (
    line.account_id === accountId ? sum + (Number(line.debit) || 0) - (Number(line.credit) || 0) : sum
  ), 0);
  const rows = loans.flatMap((loan) => {
    const isModern = Boolean(loan.long_term_account_id || loan.short_term_account_id || loan.expense_account_id);
    if (['draft', 'cancel', 'cancelled'].includes(loan.state)) return [];
    if (isModern) {
      if ((loan.start_date ?? '') > date) return [];
      const lines = loan.line_ids ?? [];
      const moves = lines.map((line) => posted(line.move_id, loan)).filter(Boolean);
      const skipped = lines.filter((line) => loan.skip_until_date && line.date < loan.skip_until_date && line.date <= date);
      const principal = Number(loan.amount) || 0;
      const repaid = (moves.reduce((sum, move) => sum + cents(amount(move, loan.short_term_account_id)), 0)
        + skipped.reduce((sum, line) => sum + cents(line.principal), 0)) / 100;
      const interest = (moves.reduce((sum, move) => sum + cents(amount(move, loan.expense_account_id)), 0)
        + skipped.reduce((sum, line) => sum + cents(line.interest), 0)) / 100;
      return [{ loan, principal, repaid, interest, balance: (cents(principal) - cents(repaid)) / 100 }];
    }
    const receipt = posted(loan.receipt_move_id, loan);
    if (!loan.receipt_move_id) return [{ loan, unavailable: true }];
    if (!receipt) return [];
    const moves = [...(loan.line_ids ?? []).map((line) => line.move_id), ...(loan.early_moves ?? []).map((line) => line.move_id)]
      .map((id) => posted(id, loan)).filter(Boolean);
    const principal = -amount(receipt, loan.principal_account_id);
    const repaid = moves.reduce((sum, move) => sum + amount(move, loan.principal_account_id), 0);
    const interest = moves.reduce((sum, move) => sum + amount(move, loan.interest_account_id), 0);
    return [{ loan, principal, repaid, interest, balance: principal - repaid }];
  });
  const currencies = rows.map(({ loan }) => findCompanyCurrencyRecord(db, loan.company_id ?? 1));
  const canTotal = rows.every((row) => !row.unavailable) && currencies.every((currency) => currency && currency.id === currencies[0]?.id);
  const totalCompany = rows[0] ? (rows[0].loan.company_id ?? 1) : selectedCompany;
  const totals = ['principal', 'repaid', 'interest', 'balance'].map((key) => rows.reduce((sum, row) => sum + row[key], 0));
  const [isPrinting, setIsPrinting] = useState(false);
  const printCompanies = (selectedCompany === 'all' ? companies : companies.filter((company) => company.id === Number(selectedCompany))).map((company) => documentCompany(sourceDb, { company_id: company.id })).filter(Boolean);
  const exportXlsx = () => {
    if (!tableRef.current) return;
    downloadXlsx('loans_analysis.xlsx', tableRef.current, { sheetName: t('Loans Analysis'), negativeFormat: companyNegativeFormat(db, selectedCompany) });
  };
  const controls = <div className="control-panel"><h1 className="cp-title">{t('Loans Analysis')}</h1>
      <label>{t('As of')} <input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
      {availableCompanies.length > 1 && <CompanySelect companies={companies} value={selectedCompany} onChange={setCompanyId} />}
      <label>{t('Status')}
        <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label={t('Status')}>
          <option value="all">{t('All')}</option>
          <option value="current">{t('Current')}</option>
          <option value="closed">{t('Closed')}</option>
        </select>
      </label>
      <label>{t('Loan Date From')} <input type="date" value={loanDateFrom} onChange={(event) => setLoanDateFrom(event.target.value)} aria-label={t('Loan Date From')} /></label>
      <label>{t('Loan Date To')} <input type="date" value={loanDateTo} onChange={(event) => setLoanDateTo(event.target.value)} aria-label={t('Loan Date To')} /></label>
      {(hasDateBound || status !== 'all') && (
        <button type="button" className="btn sm" onClick={() => { setStatus('all'); setLoanDateFrom(''); setLoanDateTo(''); }}>{t('Clear')}</button>
      )}
      {invalidDateRange && <span role="status" className="status-msg">{t('Loan Date From cannot be after Loan Date To')}</span>}
      <span className="spacer" />
      <button type="button" className="btn sm" disabled={invalidDateRange} onClick={() => setIsPrinting(true)}>{t('Print')}</button>
      <button type="button" className="btn sm" disabled={invalidDateRange} onClick={() => downloadCsv('loans-analysis.csv', tableToRows(tableRef.current))}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" disabled={invalidDateRange} onClick={exportXlsx}>{t('Download XLSX')}</button>
    </div>;
  return <ReportPrintView active={isPrinting} company={printCompanies[0]} companies={printCompanies} title={t('Loans Analysis')} subtitle={date} controls={controls} onBack={() => setIsPrinting(false)}>
    {!invalidDateRange && <div className="list-wrap"><table ref={tableRef} className="list report"><thead><tr>{['Loan', 'Lender', 'Amount Borrowed', 'Principal Repaid', 'Interest Paid', 'Outstanding Balance'].map((label, i) => <th key={label} className={i >= 2 ? 'num' : undefined}>{t(label)}</th>)}</tr></thead>
      <tbody>{rows.map(({ loan, unavailable, principal, repaid, interest, balance }) => <tr key={loan.id}>
        <td><a href={`#/accounting/loans/${loan.id}`}>{loan.name}</a></td><td>{read(db, 'res.partner', loan.lender_id)?.name ?? ''}</td>
        {unavailable ? <td colSpan="4">{t('Historical entry links unavailable')}</td> : [principal, repaid, interest, balance].map((value, i) => <td key={i} className="num">{reportMoney(db, loan.company_id ?? 1)(value)}</td>)}
      </tr>)}</tbody>
      <tfoot><tr><th colSpan="2">{t('Total')}</th>{totals.map((value, i) => <td key={i}>{canTotal ? reportMoney(db, totalCompany)(value) : t('Unavailable')}</td>)}</tr></tfoot>
    </table></div>}
  </ReportPrintView>;
}
