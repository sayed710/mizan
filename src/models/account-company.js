/** Return normalized list of company IDs assigned to an `account.account` record (`[]` for legacy shared). */
export function accountCompanyIds(account) {
  if (!account) return [];
  if (Array.isArray(account.company_ids) && account.company_ids.length > 0) {
    const seen = new Set();
    const out = [];
    for (const id of account.company_ids) {
      if (id == null || id === false || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }
  if (Array.isArray(account.company_ids) && (account.company_id == null || account.company_id === false)) {
    return [];
  }
  return account.company_id != null && account.company_id !== false ? [account.company_id] : [];
}

/**
 * Whether `account` is usable in `companyId`.
 * Matches when `company_ids` contains `companyId`, or when both `company_ids` and `company_id` are empty
 * (legacy shared) if `allowShared` is true. When `companyId` is null/undefined, returns true only for
 * legacy-shared accounts (when `allowShared` is true).
 */
export function accountInCompany(account, companyId, { allowShared = true } = {}) {
  if (!account) return false;
  const ids = accountCompanyIds(account);
  if (ids.length === 0) return Boolean(allowShared);
  if (companyId == null || companyId === false) return false;
  return ids.includes(companyId);
}

/**
 * Whether two accounts can coexist in a single-company or shared relationship.
 * Compatible when either is legacy-shared or their `company_ids` sets overlap.
 */
export function accountsShareCompany(a, b) {
  if (!a || !b) return false;
  const idsA = accountCompanyIds(a);
  const idsB = accountCompanyIds(b);
  if (idsA.length === 0 || idsB.length === 0) return true;
  return idsA.some((id) => idsB.includes(id));
}

/**
 * Whether `target` is usable in every company where `source` is usable.
 * A legacy-shared `target` covers every company; a legacy-shared `source` requires a legacy-shared `target`.
 */
export function accountCoversCompanies(target, source) {
  if (!target || !source) return false;
  const targetIds = accountCompanyIds(target);
  if (targetIds.length === 0) return true;
  const sourceIds = accountCompanyIds(source);
  if (sourceIds.length === 0) return false;
  return sourceIds.every((id) => targetIds.includes(id));
}

/**
 * Whether two accounts govern an overlapping company scope for code uniqueness:
 * true when both are legacy-shared (`[]`) or when their explicit `company_ids` intersect.
 */
export function accountsOverlapCompanies(a, b) {
  if (!a || !b) return false;
  const idsA = accountCompanyIds(a);
  const idsB = accountCompanyIds(b);
  if (idsA.length === 0 && idsB.length === 0) return true;
  return idsA.some((id) => idsB.includes(id));
}
