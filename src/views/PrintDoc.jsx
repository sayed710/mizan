import { useEffect, Fragment } from 'react';
import { models } from '../models/index.js';
import { read } from '../orm.js';
import { useDb } from '../store.js';
import { t, lang } from '../i18n.js';
import { display, fileUrl, formatDate } from '../ui.jsx';
import { batchCurrency, checkAmountDisplay } from '../models/payments.js';
import { paymentReceiptData, paymentRemittanceLines } from '../models/pay.js';
import { subtotal, today, validDate } from '../models/common.js';
import { invoiceTaxTotals } from '../models/ledger.js';
import { saleAddresses, saleDocumentInfo, saleTaxTotals, saleTerms, saleTitle } from '../models/salePrint.js';
import { invoiceQrPayload, invoiceQrSettingsForCompany, qrMatrix } from '../models/qr.js';
import { documentCompany, addressLines, documentTaxBreakdown, effectiveInvoicePdfReportId } from '../models/company.js';
import { invoiceCompanyCurrencyTaxes, invoiceTotalInWords, prepareOrderPrintLines, preparePrintInvoiceLines, printableInvoiceSigner } from '../models/invoicePrint.js';
import { moveDocumentTitle } from '../models/accounting.js';
import { invoiceLotTable } from '../models/invoice-lots.js';
import { invoiceTaxLegalNotes, lineTaxDisplay } from '../models/taxes.js';
import { companyCurrencyRecord, documentCurrency, formatCurrency } from '../money.js';
import { dueTermLinesError, installments, invoiceInstallments, invoiceTermNote, termScheduleError } from '../models/terms.js';
import { SafeHtml } from '../HtmlEditor.jsx';
import { ReportPrintView } from './ReportPrintView.jsx';

/** Payment QR (settings decide the standard); a misconfiguration shows a note instead of breaking the print. */
function PaymentQr({ db, company, settings, move }) {
  let payload;
  try {
    payload = invoiceQrPayload(settings, company, move, documentCurrency(db, move)?.name ?? null, db);
  } catch (e) {
    return <p className="muted no-print">{t(e.message)}</p>;
  }
  if (!payload) return null;
  const grid = qrMatrix(payload);
  return (
    <figure className="paper-qr">
      <svg viewBox={`0 0 ${grid.length + 4} ${grid.length + 4}`} width="120" height="120" role="img" aria-label={t('Payment QR code')} shapeRendering="crispEdges">
        <rect width="100%" height="100%" fill="#fff" />
        {grid.flatMap((row, r) => row.map((dark, c) => (dark ? <rect key={`${r}-${c}`} x={c + 2} y={r + 2} width="1" height="1" fill="#000" /> : null)))}
      </svg>
      <figcaption className="muted">{t(settings.invoice_qr === 'zatca' ? 'Scan to verify this invoice' : 'Scan to pay')}</figcaption>
    </figure>
  );
}

const isProformaMove = (r, isProforma = false) => Boolean(
  isProforma && r?.state === 'draft' && ['out_invoice', 'in_invoice'].includes(r?.move_type)
);

// What a customer or vendor sees of a line; accounts, analytics, routes and progress quantities are internal.
const PRICED_COLUMNS = ['product_id', 'name', 'qty', 'uom_id', 'price_unit', 'discount', 'tax_ids'];

// Document layouts per model: which fields form the header block and which one2many holds the lines.
const LAYOUTS = {
  'account.move': {
    title: (r, isProforma = false, db = null) => {
      if (isProformaMove(r, isProforma)) {
        return t('Proforma Invoice');
      }
      return t(moveDocumentTitle(r, db));
    },
    lines: 'invoice_line_ids', columns: PRICED_COLUMNS,
    info: ['invoice_date', 'invoice_date_due', 'delivery_date', 'ref', 'invoice_origin', 'payment_reference', 'incoterm_id', 'incoterm_location'],
    totals: (r) => (r.state === 'posted' ? ['amount_untaxed', 'amount_tax', 'amount_total', 'amount_residual'] : ['amount_untaxed', 'amount_tax', 'amount_total']),
  },
  'sale.order': { title: (r, isProforma) => t(saleTitle(r, isProforma)), lines: 'order_line', columns: PRICED_COLUMNS, info: saleDocumentInfo, totals: ['amount_untaxed', 'amount_tax', 'amount_total'] },
  'purchase.order': { title: (r) => t(r.state === 'purchase' ? 'Purchase Order' : 'Request for Quotation'), lines: 'order_line', columns: PRICED_COLUMNS, info: ['date_order', 'date_planned'], totals: ['amount_untaxed', 'amount_tax', 'amount_total'] },
  'hr.payslip': { title: () => t('Payslip'), lines: 'line_ids', info: ['date_from', 'date_to'], totals: ['gross_wage', 'net_wage'], partner: 'employee_id', partnerModel: 'hr.employee' },
};

export const printable = (model) => model in LAYOUTS || model === 'account.batch.payment' || model === 'account.payment' || model === 'audit.report';

export const STUB_LINES_PER_SHEET = 8;

export function splitStubLines(lines, perSheet = STUB_LINES_PER_SHEET) {
  if (!lines || !lines.length) return [[]];
  const pages = [];
  for (let i = 0; i < lines.length; i += perSheet) {
    pages.push(lines.slice(i, i + perSheet));
  }
  return pages;
}

/** One cheque per batch line: payee, date, number, amount in figures and in words. */
function Checks({ db, batch }) {
  const company = documentCompany(db, batch);
  if (!company) return <main className="print-page"><p role="alert">{t('Configure the batch company before printing checks.')}</p></main>;
  return (
    <main className="print-page">
      <div className="no-print print-toolbar">
        <button type="button" className="btn primary" onClick={() => window.print()}>{t('Print')}</button>
        <button type="button" className="btn" onClick={() => history.back()}>{t('Back')}</button>
      </div>
      {(batch.lines ?? []).filter((l) => !l.cancelled && l.payment_id && read(db, 'account.payment', l.payment_id)?.state === 'posted').flatMap((l) => {
        const move = read(db, 'account.move', l.move_id);
        const payment = read(db, 'account.payment', l.payment_id);
        const number = payment?.check_number ?? l.check_number;
        let amounts;
        try {
          amounts = checkAmountDisplay(db, payment, move, l.amount);
        } catch (e) {
          amounts = { numeric: t(e.message), words: t(e.message) };
        }
        const journal = (payment?.journal_id ?? batch.journal_id) ? read(db, 'account.journal', payment?.journal_id ?? batch.journal_id) : null;
        const layout = company?.account_check_printing_layout || journal?.check_printing_layout || 'top';
        const stubLines = payment
          ? paymentRemittanceLines(db, payment)
          : (move ? [{ move, name: move.name || move.ref || '—', date: move.invoice_date || move.date, original_amount: move.amount_total, paid_amount: l.amount, currency: documentCurrency(db, move) }] : []);
        const totalsByCurrency = [];
        const seenCurrencies = new Map();
        for (const item of stubLines) {
          const curr = item.currency ?? (item.move ? documentCurrency(db, item.move) : null) ?? amounts.currency;
          const key = curr?.id ?? curr?.name ?? 'default';
          if (!seenCurrencies.has(key)) {
            const entry = { currency: curr, total: 0 };
            seenCurrencies.set(key, entry);
            totalsByCurrency.push(entry);
          }
          seenCurrencies.get(key).total += Number(item.paid_amount) || 0;
        }
        if (!totalsByCurrency.length) {
          totalsByCurrency.push({ currency: amounts.currency, total: payment?.amount ?? l.amount ?? 0 });
        }
        const stubPages = layout === 'none' ? [[]] : splitStubLines(stubLines);

        const checkBody = (isVoid = false) => (
          <section key="check-main" className={`check-main-area${isVoid ? ' void' : ''}`}>
            {isVoid ? (
              <div className="check-void-overlay">
                <header className="paper-head"><b className="paper-company">{company.name}</b><span>{t('Check')} #{number}</span></header>
                <div className="check-void-watermark">{t('VOID')}</div>
                <p>{t('Date')}: {formatDate(batch.date)}</p>
                <footer className="paper-foot muted">{t('VOID - KEEP FOR YOUR RECORDS')}</footer>
              </div>
            ) : (
              <>
                <header className="paper-head"><b className="paper-company">{company.name}</b><span>{t('Check')} #{number}</span></header>
                <p>{t('Date')}: {formatDate(batch.date)}</p>
                <p>{t('Pay to the order of')} <b>{read(db, 'res.partner', payment?.partner_id ?? move?.partner_id)?.name ?? '—'}</b> <span className="num">{amounts.numeric}</span></p>
                <p className="check-words">{amounts.words}</p>
                <footer className="paper-foot muted">{t('Memo')}: {move?.name || payment?.memo}</footer>
              </>
            )}
          </section>
        );

        const stubSection = (pageLines, key = 'remittance-stub') => (
          <section key={key} className="remittance-stub">
            <header className="stub-head"><b>{t('Remittance Advice')}</b></header>
            <table className="paper-lines stub-table">
              <thead>
                <tr>
                  <th>{t('Document')}</th>
                  <th>{t('Date')}</th>
                  <th className="num">{t('Original Amount')}</th>
                  <th className="num">{t('Net Payment')}</th>
                </tr>
              </thead>
              <tbody>
                {pageLines.length ? pageLines.map((item, idx) => {
                  const lineCurrency = item.currency ?? (item.move ? documentCurrency(db, item.move) : null) ?? amounts.currency;
                  return (
                    <tr key={item.move?.id ?? idx}>
                      <td>{item.name}</td>
                      <td>{formatDate(item.date)}</td>
                      <td className="num">{lineCurrency ? formatCurrency(item.original_amount, lineCurrency) : item.original_amount}</td>
                      <td className="num">{lineCurrency ? formatCurrency(item.paid_amount, lineCurrency) : item.paid_amount}</td>
                    </tr>
                  );
                }) : (
                  <tr>
                    <td>{move?.name || payment?.memo || '—'}</td>
                    <td>{formatDate(payment?.date || batch.date)}</td>
                    <td className="num">{amounts.numeric}</td>
                    <td className="num">{amounts.numeric}</td>
                  </tr>
                )}
              </tbody>
              <tfoot>
                {totalsByCurrency.length <= 1 ? (
                  <tr>
                    <td colSpan="3"><b>{t('Net Total')}</b></td>
                    <td className="num"><b>{totalsByCurrency[0]?.currency ? formatCurrency(totalsByCurrency[0].total, totalsByCurrency[0].currency) : totalsByCurrency[0]?.total}</b></td>
                  </tr>
                ) : (
                  totalsByCurrency.map((tb) => (
                    <tr key={tb.currency?.id ?? tb.currency?.name}>
                      <td colSpan="3"><b>{t('Net Total')} ({tb.currency?.name || tb.currency?.symbol || ''})</b></td>
                      <td className="num"><b>{formatCurrency(tb.total, tb.currency)}</b></td>
                    </tr>
                  ))
                )}
              </tfoot>
            </table>
          </section>
        );

        return stubPages.map((pageLines, pageIdx) => {
          const isVoid = pageIdx > 0;
          return (
            <article key={`${number ?? l.move_id}-page-${pageIdx}`} className={`paper check check-layout-${layout}`}>
              {layout === 'bottom' && [stubSection(pageLines, 'stub-top'), checkBody(isVoid)]}
              {layout === 'middle' && [stubSection(pageLines, 'stub-top'), checkBody(isVoid), stubSection(pageLines, 'stub-bottom')]}
              {(layout === 'top' || !['bottom', 'middle', 'none'].includes(layout)) && [checkBody(isVoid), stubSection(pageLines, 'stub-bottom')]}
              {layout === 'none' && [checkBody(isVoid)]}
            </article>
          );
        });
      })}
    </main>
  );
}

/** Batch deposit slip for inbound batches. */
function DepositSlip({ db, batch }) {
  const company = documentCompany(db, batch);
  if (!company) return <main className="print-page"><p role="alert">{t('Configure the batch company before printing.')}</p></main>;
  const journal = batch.journal_id ? read(db, 'account.journal', batch.journal_id) : null;
  const { currency, error: currencyError } = batchCurrency(db, batch);
  const lines = (batch.lines ?? []).filter((l) => !l.cancelled);
  const totalAmount = lines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
  const formattedTotal = currencyError ? t(currencyError) : (currency ? formatCurrency(totalAmount, currency) : totalAmount);

  return (
    <main className="print-page">
      <div className="no-print print-toolbar">
        <button type="button" className="btn primary" onClick={() => window.print()}>{t('Print')}</button>
        <button type="button" className="btn" onClick={() => history.back()}>{t('Back')}</button>
      </div>
      <article className="paper deposit-slip">
        <header className="paper-head">
          <div>
            <b className="paper-company">{company.name}</b>
            {addressLines(company, t('Tax ID')).map((line, i) => <div key={`${i}-${line}`} className="muted">{line}</div>)}
          </div>
          <div>
            <h1>{t('Batch Deposit')}</h1>
            <p><b>{batch.name}</b></p>
          </div>
        </header>
        <dl className="paper-info">
          <div><dt>{t('Date')}</dt><dd>{formatDate(batch.date)}</dd></div>
          <div><dt>{t('Bank Journal')}</dt><dd>{journal?.name ?? '—'}</dd></div>
          <div><dt>{t('Number of Items')}</dt><dd>{lines.length}</dd></div>
          <div><dt>{t('Total Amount')}</dt><dd>{formattedTotal}</dd></div>
        </dl>
        <table className="paper-lines">
          <thead>
            <tr>
              <th>{t('Date')}</th>
              <th>{t('Customer')}</th>
              <th>{t('Payment Reference')}</th>
              <th className="num">{t('Amount')}</th>
            </tr>
          </thead>
          <tbody>
            {!lines.length ? (
              <tr><td colSpan={4} className="empty">{t('No payment lines in this batch.')}</td></tr>
            ) : lines.map((l, index) => {
              const payment = l.payment_id ? read(db, 'account.payment', l.payment_id) : null;
              const move = l.move_id ? read(db, 'account.move', l.move_id) : null;
              const partner = read(db, 'res.partner', payment?.partner_id ?? move?.partner_id);
              const date = payment?.date ?? move?.invoice_date ?? batch.date;
              const ref = payment?.memo || payment?.name || move?.name || '—';
              const lineCurrency = (payment ? documentCurrency(db, payment) : null) ?? (move ? documentCurrency(db, move) : null) ?? currency;
              return (
                <tr key={l.payment_id ?? l.move_id ?? index}>
                  <td>{formatDate(date)}</td>
                  <td>{partner?.name ?? '—'}</td>
                  <td>{ref}</td>
                  <td className="num">{lineCurrency ? formatCurrency(Number(l.amount) || 0, lineCurrency) : Number(l.amount) || 0}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={3}><b>{t('Total')}</b></td>
              <td className="num"><b>{formattedTotal}</b></td>
            </tr>
          </tfoot>
        </table>
      </article>
    </main>
  );
}

function printCell(db, model, k, f, l, rec) {
  if (model !== 'hr.payslip' && (k === 'tax_id' || k === 'tax_ids')) {
    return lineTaxDisplay(db, l);
  }
  const value = f.valueFallback && !(l[k]?.length) ? f.valueFallback(l) : l[k];
  return display(db, f, value, { ...l, company_id: l.company_id ?? rec.company_id, currency_id: l.currency_id ?? rec.currency_id });
}

function DocumentPaper({ db, model, def, layout, rec, proforma = false, report = null }) {
  const company = documentCompany(db, rec);
  const qrSettings = invoiceQrSettingsForCompany(db, company, model === 'account.move' ? rec : null);
  const isProformaInvoice = model === 'account.move' && isProformaMove(rec, proforma);
  const effectiveReport = model === 'account.move' ? effectiveInvoicePdfReportId(db, rec, report) : report;
  const partner = read(db, layout.partnerModel ?? 'res.partner', rec[layout.partner ?? 'partner_id']);
  const docLang = partner?.lang === 'ar' ? 'ar' : partner?.lang === 'en' ? 'en' : lang;
  const taxBreakdown = model === 'account.move' ? documentTaxBreakdown(db, rec, rec[layout.lines] ?? []) : [];
  const companyTaxInfo = model === 'account.move' ? invoiceCompanyCurrencyTaxes(db, rec, company, taxBreakdown) : null;
  const signer = model === 'account.move' ? printableInvoiceSigner(db, rec, company, { proforma: isProformaInvoice }) : null;
  const signatureUrl = fileUrl(signer?.sign_signature);
  const totalWords = model === 'account.move' ? invoiceTotalInWords(db, rec, company, docLang) : null;
  const lineDef = def.fields[layout.lines];
  // A discount column is printed only when a line has one, as in Odoo.
  const cols = layout.columns
    ? layout.columns.filter((k) => k in lineDef.fields && (k !== 'discount' || (rec[layout.lines] ?? []).some((l) => Number(l.discount)))).map((k) => [k, lineDef.fields[k]])
    : Object.entries(lineDef.fields).filter(([, f]) => !f.hidden);
  const priced = 'price_unit' in lineDef.fields;
  const rawLines = rec[layout.lines] ?? [];
  const preparedLines = model === 'account.move'
    ? preparePrintInvoiceLines(rawLines, { db, move: rec })
    : prepareOrderPrintLines(rawLines);
  const PRICE_HIDDEN_KEYS = new Set(['price_unit', 'discount', 'tax_id', 'tax_ids']);
  return (
    <article className="paper paper-doc">
      {isProformaInvoice && (
        <div className="paper-watermark" aria-label={t('Proforma Invoice')}>
          {t('PRO-FORMA')}
        </div>
      )}
      <header className="paper-head">
        <div>
          <b className="paper-company">{company.name}</b>
          {addressLines(company, t('Tax ID')).map((line, i) => <div key={`${i}-${line}`} className="muted">{line}</div>)}
          <div className="muted">{company.currency ?? t('Company currency is not configured')}</div>
        </div>
        {partner && (
          <address>
            <b>{partner.name}</b>
            {[partner.email ?? partner.work_email, partner.phone ?? partner.work_phone].filter(Boolean).map((l) => <div key={l}>{l}</div>)}
            {addressLines(partner, t('Tax ID')).map((line, i) => <div key={`${i}-${line}`}>{line}</div>)}
          </address>
        )}
      </header>
      <h1>{layout.title(rec, proforma, db)} {rec.name && rec.name !== '/' && !(model === 'account.move' && rec.state === 'draft' && ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'].includes(rec.move_type)) ? rec.name : ''}</h1>
      {model === 'sale.order' && saleAddresses(db, rec).length > 0 && (
        <dl className="paper-info paper-addresses">
          {saleAddresses(db, rec).map(([label, contact]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd>
                <div><bdi>{contact.name}</bdi></div>
                {[...addressLines(contact, t('Tax ID')), contact.phone].filter(Boolean).map((l, i) => <div key={`${i}-${l}`}><bdi>{l}</bdi></div>)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <dl className="paper-info">
        {typeof layout.info === 'function'
          ? layout.info(db, rec, proforma).map(([label, value, type]) => (
            <div key={label}><dt>{t(label)}</dt><dd><bdi>{type === 'date' ? formatDate(value) : value}</bdi></dd></div>
          ))
          : layout.info.filter((f) => rec[f] && !def.fields[f]?.hideWhen?.(rec, db)).map((f) => (
            <div key={f}><dt>{t(def.fields[f].label)}</dt><dd>{def.fields[f].type === 'date' ? formatDate(rec[f]) : display(db, def.fields[f], rec[f], rec)}</dd></div>
          ))}
      </dl>
      <table className="paper-lines">
        <thead><tr>{cols.map(([k, f]) => <th key={k}>{t(f.label)}</th>)}{priced && <th className="num">{t('Amount')}</th>}</tr></thead>
        <tbody>
          {preparedLines.filter((item) => item.visible).map((item) => {
            const { line: l, index: i, hidePrices, isSection, isSubsection, isNote, showSubtotal, subtotalAmount } = item;
            if (isSection || isSubsection) {
              return (
                <tr key={i} className={isSubsection ? 'paper-subsection' : 'paper-section'}>
                  <td colSpan={showSubtotal && priced ? cols.length : cols.length + (priced ? 1 : 0)}><b>{l.name ?? ''}</b></td>
                  {showSubtotal && priced && <td className="num"><b>{display(db, { type: 'monetary' }, subtotalAmount, rec)}</b></td>}
                </tr>
              );
            }
            if (isNote) {
              return (
                <tr key={i} className="paper-note-row">
                  <td colSpan={cols.length + (priced ? 1 : 0)} className="muted">{l.name ?? ''}</td>
                </tr>
              );
            }
            return (
              <tr key={i}>
                {cols.map(([k, f]) => (
                  <td key={k} className={['monetary', 'float'].includes(f.type) ? 'num' : ''}>
                    {hidePrices && PRICE_HIDDEN_KEYS.has(k) ? '' : printCell(db, model, k, f, l, rec)}
                  </td>
                ))}
                {priced && <td className="num">{hidePrices ? '' : display(db, { type: 'monetary' }, item.lineAmount ?? subtotal(l), rec)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
      {model === 'account.move' && taxBreakdown.length > 0 && (
        <table className="paper-lines paper-taxes">
          <thead>
            <tr>
              <th>{t('Tax')}</th>
              <th className="num">{t('Base')}</th>
              <th className="num">{t('Amount')}</th>
              {companyTaxInfo && <th className="num">{t('Amount')} ({companyTaxInfo.companyCurrency.name})</th>}
            </tr>
          </thead>
          <tbody>
            {taxBreakdown.map((row, i) => (
              <tr key={i}>
                <td>{row.label}</td>
                <td className="num">{display(db, { type: 'monetary' }, row.base, rec)}</td>
                <td className="num">{display(db, { type: 'monetary' }, row.amount, rec)}</td>
                {companyTaxInfo && (
                  <td className="num">{formatCurrency(companyTaxInfo.breakdownCompany[i]?.companyAmount ?? 0, companyTaxInfo.companyCurrency)}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <dl className="totals paper-totals">
        {(() => {
          const totalsFields = typeof layout.totals === 'function' ? layout.totals(rec) : layout.totals;
          const taxTotals = model === 'account.move' ? invoiceTaxTotals(db, rec) : model === 'sale.order' ? saleTaxTotals(db, rec) : null;
          if (!taxTotals) {
            return totalsFields.map((f) => (
              <div key={f} className={f === 'amount_total' || f === 'net_wage' ? 'grand' : ''}><dt>{t(def.fields[f].label)}</dt><dd>{display(db, def.fields[f], rec[f], rec)}</dd></div>
            ));
          }
          const hasTaxGroups = taxTotals.subtotals.some((s) => s.groups.length > 0);
          return (
            <>
              {taxTotals.subtotals.map((sub, si) => (
                <Fragment key={`sub-${si}`}>
                  <div><dt>{t(sub.name)}</dt><dd>{display(db, { type: 'monetary' }, sub.amount, rec)}</dd></div>
                  {sub.groups.map((g) => (
                    <div key={`grp-${g.tax_group_id ?? 'none'}`}><dt>{g.tax_group_id ? g.name : t(g.name)}</dt><dd>{display(db, { type: 'monetary' }, g.amount, rec)}</dd></div>
                  ))}
                </Fragment>
              ))}
              {!hasTaxGroups && <div><dt>{t(def.fields.amount_tax.label)}</dt><dd>{display(db, def.fields.amount_tax, rec.amount_tax, rec)}</dd></div>}
              {taxTotals.rounding_amount !== 0 && <div><dt>{t('Cash Rounding')}</dt><dd>{display(db, { type: 'monetary' }, taxTotals.rounding_amount, rec)}</dd></div>}
              {totalsFields.filter((f) => !['amount_untaxed', 'amount_tax'].includes(f)).map((f) => (
                <div key={f} className={f === 'amount_total' || f === 'net_wage' ? 'grand' : ''}><dt>{t(def.fields[f].label)}</dt><dd>{display(db, def.fields[f], f === 'amount_total' ? taxTotals.total : rec[f], rec)}</dd></div>
              ))}
              {companyTaxInfo && ((rec.amount_tax ?? 0) !== 0 || taxBreakdown.length > 0) && (
                <div><dt>{t('Taxes')} ({companyTaxInfo.companyCurrency.name})</dt><dd>{formatCurrency(companyTaxInfo.totalTaxCompany, companyTaxInfo.companyCurrency)}</dd></div>
              )}
            </>
          );
        })()}
      </dl>
      {model === 'account.move' && (() => {
        // Odoo stock_account report_invoice: the lots and serial numbers delivered for what this invoice bills.
        const lots = invoiceLotTable(db, rec);
        if (!lots.length) return null;
        return (
          <table className="paper-lines paper-lots" style={{ width: '50%' }}>
            <thead><tr><th>{t('Product')}</th><th className="num">{t('Quantity')}</th><th className="num">{t('SN/LN')}</th></tr></thead>
            <tbody>
              {lots.map((row, i) => (
                <tr key={`${row.lot_id ?? row.lot_name}-${i}`}>
                  <td>{row.product_name}</td>
                  <td className="num">{display(db, { type: 'float', digits: [0, 3] }, row.quantity)}{row.uom_name ? ` ${t(row.uom_name)}` : ''}</td>
                  <td className="num"><bdi>{row.lot_name}</bdi></td>
                </tr>
              ))}
            </tbody>
          </table>
        );
      })()}
      {model === 'account.move' && totalWords && (
        <p className="paper-amount-words"><span>{t('Total amount in words')}:</span> <strong>{totalWords}</strong></p>
      )}
      {model === 'account.move' && !['without_payment', 'invoices_without_payment'].includes(effectiveReport) && <PaymentQr db={db} company={company} settings={qrSettings} move={rec} />}
      {model === 'account.move' && (() => {
        const term = rec.invoice_payment_term_id && read(db, 'account.payment.term', rec.invoice_payment_term_id);
        const note = invoiceTermNote(db, rec) && <p className="paper-note">{invoiceTermNote(db, rec)}</p>;
        if (!term?.display_on_invoice) return note;
        const currency = documentCurrency(db, rec);
        const baseDate = validDate(rec.invoice_date) ? rec.invoice_date : today();
        const canComputeInstallments = !termScheduleError(term, rec.amount_total, currency, baseDate) && !dueTermLinesError(term);
        const rows = rec.state === 'posted'
          ? (invoiceInstallments(db, rec, term) ?? (canComputeInstallments ? installments(term, rec.amount_total, baseDate, currency) : null))
          : rec.state === 'draft' && canComputeInstallments
            ? installments(term, rec.amount_total, baseDate, currency)
            : null;
        if (!rows?.length) return note;
        return <>{note}<table><thead><tr><th>{t('Due Date')}</th><th>{t('Amount')}</th></tr></thead><tbody>{rows.map((row, index) => <tr key={index}><td>{formatDate(row.date)}</td><td className="num">{formatCurrency(row.amount, currency)}</td></tr>)}</tbody></table></>;
      })()}
      {model === 'purchase.order' && rec.note && <p className="paper-note" style={{ whiteSpace: 'pre-wrap' }}>{rec.note}</p>}
      {/* Terms are free text in either language, so each takes its own reading direction. */}
      {model === 'sale.order' && saleTerms(db, rec).map((text, i) => <p className="paper-note" key={i} dir="auto">{text}</p>)}
      {rec.narration && <p className="paper-note">{rec.narration}</p>}
      {/* invoice_legal_notes are captured with the line's tax snapshots. */}
      {model === 'account.move' && ['out_invoice', 'out_refund'].includes(rec.move_type) && (() => {
        const notes = invoiceTaxLegalNotes(rec.invoice_line_ids);
        return notes.map((note) => <p className="paper-note" key={note} style={{ whiteSpace: 'pre-wrap' }}>{note}</p>);
      })()}
      {signatureUrl && <div className="paper-signature"><img src={signatureUrl} alt={t('Signature')} style={{ maxWidth: 180, maxHeight: 80, objectFit: 'contain' }} /><div>{signer.name}</div></div>}
      <footer className="paper-foot muted">{company.name} · {t('Generated by Mizan')}</footer>
    </article>
  );
}

/** Odoo 20 Payment Receipt (`report_payment_receipt_document`): payment summary plus settled invoice partials. */
function PaymentReceipt({ db, payment }) {
  const company = documentCompany(db, payment);
  if (!company) return <p role="alert">{t('Configure the document company before printing.')}</p>;
  const data = paymentReceiptData(db, payment);
  const partner = payment.partner_id ? read(db, 'res.partner', payment.partner_id) : null;
  const payCurrency = documentCurrency(db, payment) ?? companyCurrencyRecord(db, payment.company_id);
  const methodLine = payment.payment_method_line_id ? read(db, 'account.payment.method.line', payment.payment_method_line_id) : null;
  const title = t(data.title);
  const partnerLabel = payment.partner_type === 'supplier' ? t('Vendor:') : t('Customer:');
  return (
    <article className="paper">
      <header className="paper-head">
        <div>
          <b className="paper-company">{company.name}</b>
          {addressLines(company, t('Tax ID')).map((line, i) => <div key={`${i}-${line}`} className="muted">{line}</div>)}
        </div>
        {partner && payment.partner_type && (
          <address>
            <div>{partnerLabel} <b>{partner.name}</b></div>
            {addressLines(partner, t('Tax ID')).map((line, i) => <div key={`${i}-${line}`}>{line}</div>)}
          </address>
        )}
      </header>
      <h1>{title}{payment.name && payment.name !== '/' ? `: ${payment.name}` : ''}</h1>
      <dl className="paper-info">
        {payment.date && <div><dt>{t('Payment Date')}</dt><dd>{formatDate(payment.date)}</dd></div>}
        {payment.amount != null && (
          <div>
            <dt>{t('Payment Amount')}</dt>
            <dd>{payCurrency ? formatCurrency(Number(payment.amount) || 0, payCurrency) : payment.amount}</dd>
          </div>
        )}
        {methodLine?.name && <div><dt>{t('Payment Method')}</dt><dd>{methodLine.name}</dd></div>}
        {payment.memo && <div><dt>{t('Memo')}</dt><dd>{payment.memo}</dd></div>}
      </dl>
      {data.invoices.length > 0 && (
        <table className="paper-lines">
          <thead>
            <tr>
              <th>{t('Invoice Date')}</th>
              <th>{t('Invoice Number')}</th>
              <th>{t('Reference')}</th>
              {data.otherCurrency && <th className="num">{t('Amount In Currency')}</th>}
              <th className="num">{t('Amount')}</th>
            </tr>
          </thead>
          <tbody>
            {data.invoices.map(({ invoice, currency, residual: invResidual, rows }) => (
              <Fragment key={invoice.id}>
                <tr>
                  <td>{formatDate(invoice.invoice_date || invoice.date)}</td>
                  <td>{invoice.name}</td>
                  <td>{invoice.ref || ''}</td>
                  {data.otherCurrency && <td />}
                  <td className="num">{currency ? formatCurrency(Number(invoice.amount_total) || 0, currency) : invoice.amount_total}</td>
                </tr>
                {rows.map((row, idx) => (
                  <tr key={`${invoice.id}-${idx}`}>
                    <td>{row.date ? formatDate(row.date) : ''}</td>
                    <td>{row.name === 'Early Payment Discount' ? t(row.name) : row.name}</td>
                    <td>{row.ref || ''}</td>
                    {data.otherCurrency && (
                      <td className="num">
                        {row.amountPayment != null && row.currencyPayment && currency && row.currencyPayment.id !== currency.id
                          ? formatCurrency(row.amountPayment, row.currencyPayment)
                          : ''}
                      </td>
                    )}
                    <td className="num">{currency ? formatCurrency(row.amountInvoice, currency) : row.amountInvoice}</td>
                  </tr>
                ))}
                <tr>
                  <td />
                  <td><b>{t('Due Amount for {name}', { name: invoice.name })}</b></td>
                  <td />
                  {data.otherCurrency && <td />}
                  <td className="num"><b>{currency ? formatCurrency(invResidual, currency) : invResidual}</b></td>
                </tr>
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
      <footer className="paper-foot muted">{company.name} · {t('Generated by Mizan')}</footer>
    </article>
  );
}

/** Paper-style document rendered from the record, then the browser print dialog (Save as PDF). */
export function PrintDoc({ model, id, proforma = false, report = null, preview = false }) {
  const db = useDb();
  const def = models[model];
  const layout = LAYOUTS[model];
  const idTokens = String(id ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const rawIds = idTokens.map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const rec = read(db, model, rawIds[0] ?? Number(id));
  const multiPayments = model === 'account.payment' && rawIds.length > 1
    ? rawIds.map((pid) => read(db, 'account.payment', pid)).filter((p) => p && p.state === 'posted' && p.payment_type === 'outbound' && p.check_number != null)
    : null;
  const receiptIds = model === 'account.payment' ? (rawIds.length ? rawIds : [Number(id)].filter((n) => Number.isFinite(n) && n > 0)) : [];
  const receiptPayments = receiptIds.map((pid) => read(db, 'account.payment', pid));
  const isCheckPrint = model === 'account.payment' && report !== 'receipt' && (
    Boolean(multiPayments?.length)
    || Boolean(rec && rec.state === 'posted' && rec.payment_type === 'outbound' && rec.check_number != null)
  );
  const isBlockedPaymentReceipt = model === 'account.payment' && !isCheckPrint && (
    !receiptPayments.length
    || receiptPayments.some((p) => !p || p.state !== 'posted')
  );
  const requestedMoves = model === 'account.move' && idTokens.length > 1
    ? idTokens.map((tok) => {
      const mid = Number(tok);
      return { token: Number.isFinite(mid) && mid > 0 ? `#${mid}` : tok, doc: Number.isFinite(mid) && mid > 0 ? read(db, 'account.move', mid) : null };
    })
    : null;
  const missingMoveIds = requestedMoves
    ? requestedMoves.filter((item) => !item.doc).map((item) => item.token)
    : [];
  const hasMissingMoves = missingMoveIds.length > 0;
  const multiMoves = requestedMoves && !hasMissingMoves
    ? requestedMoves.map((item) => item.doc)
    : null;
  const recId = multiPayments?.length ? multiPayments[0].id : multiMoves?.length ? multiMoves[0].id : rec?.id;
  const isDraftInboundBatch = Boolean(rec && model === 'account.batch.payment' && rec.batch_type === 'inbound' && rec.state !== 'posted');
  useEffect(() => {
    if (!recId || isDraftInboundBatch || hasMissingMoves || isBlockedPaymentReceipt || preview) return undefined;
    const timer = setTimeout(() => window.print(), 300);
    return () => clearTimeout(timer);
  }, [recId, isDraftInboundBatch, hasMissingMoves, isBlockedPaymentReceipt, preview]);
  if (rec && model === 'account.batch.payment') {
    if (rec.batch_type === 'inbound') {
      if (rec.state !== 'posted') {
        return (
          <main className="action">
            <p className="empty" role="alert">{t('Deposit slips can only be printed for posted batch payments.')}</p>
          </main>
        );
      }
      return <DepositSlip db={db} batch={rec} />;
    }
    return <Checks db={db} batch={rec} />;
  }
  if (model === 'account.payment') {
    if (report !== 'receipt') {
      if (multiPayments?.length) {
        return multiPayments.map((p) => (
          <Checks key={p.id} db={db} batch={{ company_id: p.company_id, date: p.date, lines: [{ move_id: p.invoice_id, payment_id: p.id, amount: p.amount }] }} />
        ));
      }
      if (rec && rec.state === 'posted' && rec.payment_type === 'outbound' && rec.check_number != null) {
        const batch = { company_id: rec.company_id, date: rec.date, lines: [{ move_id: rec.invoice_id, payment_id: rec.id, amount: rec.amount }] };
        return <Checks db={db} batch={batch} />;
      }
    }
    if (receiptPayments.length && receiptPayments.every(Boolean)) {
      if (receiptPayments.some((p) => p.state !== 'posted')) {
        return (
          <main className="action">
            <p className="empty" role="alert">{t('Payment receipts can only be printed for posted payments.')}</p>
          </main>
        );
      }
      return (
        <main className="print-page">
          <div className="no-print print-toolbar">
            <button type="button" className="btn primary" onClick={() => window.print()}>{t('Print')}</button>
            <button type="button" className="btn" onClick={() => history.back()}>{t('Back')}</button>
          </div>
          {receiptPayments.map((p) => <PaymentReceipt key={p.id} db={db} payment={p} />)}
        </main>
      );
    }
  }
  if (rec && model === 'audit.report') {
    const company = documentCompany(db, rec);
    if (!company) return <main className="action"><p className="empty" role="alert">{t('Configure the document company before printing.')}</p></main>;
    return (
      <ReportPrintView
        company={company}
        title={rec.title}
        subtitle={`${rec.start_date} → ${rec.end_date}`}
        autoPrint={false}
      >
        <div className="annual-report-body"><SafeHtml html={rec.body} /></div>
      </ReportPrintView>
    );
  }
  if (hasMissingMoves) {
    return (
      <main className="action">
        <p className="empty" role="alert">
          {t('Some selected documents could not be found ({ids}).', { ids: missingMoveIds.join(', ') })}
        </p>
      </main>
    );
  }
  const docs = multiMoves?.length ? multiMoves : (rec ? [rec] : []);
  if (!docs.length || !layout) return <main className="action"><p className="empty">{t('Record not found.')}</p></main>;
  if (docs.some((doc) => !documentCompany(db, doc))) {
    return <main className="action"><p className="empty" role="alert">{t('Configure the document company before printing.')}</p></main>;
  }
  return (
    <main className="print-page">
      <div className="no-print print-toolbar">
        <button type="button" className="btn primary" onClick={() => window.print()}>{t('Print')}</button>
        {model === 'account.move' && docs.filter((doc) => doc.invoice_pdf_report_file && fileUrl(doc.invoice_pdf_report_file)).map((doc) => (
          <a key={`stored-pdf-${doc.id}`} className="btn" href={fileUrl(doc.invoice_pdf_report_file)} download={doc.invoice_pdf_report_file.name}>
            {docs.length === 1 ? t('Download Stored PDF') : `${t('Download Stored PDF')}: ${doc.invoice_pdf_report_file.name}`}
          </a>
        ))}
        {model === 'sale.order' && !proforma && (
          <button type="button" className="btn" onClick={() => location.replace(`#/${preview ? 'preview' : 'print'}/sale.order/${docs[0].id}?report=proforma`)}>{t('Print Pro Forma')}</button>
        )}
        <button type="button" className="btn" onClick={() => history.back()}>{t('Back')}</button>
      </div>
      {docs.map((doc) => (
        <DocumentPaper key={doc.id} db={db} model={model} def={def} layout={layout} rec={doc} proforma={proforma} report={report} />
      ))}
    </main>
  );
}
