import { countryIdFor } from './country.js';

function companyCountryId(db, company) {
  if (!company) return null;
  if (company.country_id != null) return countryIdFor(db, company.country_id);
  const direct = countryIdFor(db, company.country);
  if (direct != null) return direct;
  const partner = company.partner_id ? (db.records['res.partner'] ?? []).find((partner) => partner.id === company.partner_id) : null;
  if (!partner) return null;
  return partner.country_id != null ? countryIdFor(db, partner.country_id) : countryIdFor(db, partner.country);
}

/** Whether a report or variant is available to `companyId` based on its availability_condition. */
export function isReportAvailable(db, report, companyId = null) {
  if (!report || report.active === false) return false;
  const condition = report.availability_condition ?? 'always';
  if (condition === 'always') return true;
  const targetCompanyId = companyId ?? report.company_id ?? (db?.settings?.current_company_id ?? 1);
  const company = (db.records['res.company'] ?? []).find((item) => item.id === targetCompanyId);
  if (!company) return false;
  if (condition === 'country') {
    const compCountry = companyCountryId(db, company);
    return Boolean(report.country_id && compCountry && compCountry === report.country_id);
  }
  if (condition === 'coa') {
    if (report.chart_template) return company.chart_template === report.chart_template;
    return true;
  }
  return false;
}

