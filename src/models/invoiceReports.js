import { read } from '../orm.js';

export const INVOICE_PDF_REPORTS = [
  ['invoices', 'Invoices'],
  ['invoices_without_payment', 'Invoices without Payment'],
];

/** Resolve the effective invoice PDF report layout: explicit override, then journal report, then company default. */
export function effectiveInvoicePdfReportId(db, move, explicitReport = null) {
  if (explicitReport) return explicitReport;
  const journal = db && move?.journal_id ? read(db, 'account.journal', move.journal_id) : null;
  if (journal && ['sale', 'purchase'].includes(journal.type) && journal.invoice_template_pdf_report_id) {
    return journal.invoice_template_pdf_report_id;
  }
  const companyId = move?.company_id ?? db?.settings?.current_company_id ?? 1;
  const company = db && companyId ? read(db, 'res.company', companyId) : null;
  return company?.invoice_pdf_report_id || 'invoices';
}
