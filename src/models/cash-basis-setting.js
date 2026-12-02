export function hasCashBasisTaxes(db, companyId) {
  return (db?.records?.['account.tax'] ?? []).some(
    (tax) => (!tax.company_id || tax.company_id === companyId) && tax.active !== false && tax.tax_exigibility === 'on_payment',
  );
}

export function cashBasisEnabled(db, company = null) {
  const companyId = company && typeof company === 'object'
    ? company.id
    : (company ?? db?.settings?.current_company_id ?? 1);
  const record = company && typeof company === 'object'
    ? company
    : db?.records?.['res.company']?.find((c) => c.id === companyId);
  if (!record) return false;
  if (typeof record.tax_exigibility === 'boolean') return record.tax_exigibility;
  if (record.tax_cash_basis_journal_id) return true;
  return hasCashBasisTaxes(db, record.id);
}
