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

const companyMapCache = new WeakMap();
const accountByIdCache = new WeakMap();

function companyByIdMap(db) {
  const companies = db?.records?.['res.company'];
  if (!Array.isArray(companies) || !companies.length) return null;
  let byId = companyMapCache.get(companies);
  if (!byId) {
    byId = new Map(companies.map((c) => [c.id, c]));
    companyMapCache.set(companies, byId);
  }
  return byId;
}

function accountByIdMap(db) {
  const records = db?.records?.['account.account'];
  if (!Array.isArray(records) || !records.length) return null;
  let byId = accountByIdCache.get(records);
  if (!byId) {
    byId = new Map(records.map((a) => [a.id, a]));
    accountByIdCache.set(records, byId);
  }
  return byId;
}

export function hasNonEmptyCodeMap(account) {
  const map = account?.code_by_company;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
  for (const k in map) {
    if (Object.hasOwn(map, k) && map[k] != null && map[k] !== '') return true;
  }
  return false;
}

/** Root company ID for `companyId` by walking `res.company.parent_id` (cycle-safe). */
export function rootCompanyId(db, companyId) {
  if (companyId == null || companyId === false) return null;
  const byId = companyByIdMap(db);
  if (!byId) return companyId;
  let cur = byId.get(companyId);
  if (!cur) return companyId;
  const seen = new Set([cur.id]);
  while (cur.parent_id && byId.has(cur.parent_id) && !seen.has(cur.parent_id)) {
    cur = byId.get(cur.parent_id);
    seen.add(cur.id);
  }
  return cur.id;
}

/** True when `ancestorId` is equal to `companyId` or one of its ancestor companies. */
export function isCompanyAncestor(db, ancestorId, companyId) {
  if (ancestorId == null || companyId == null) return false;
  if (ancestorId === companyId) return true;
  const byId = companyByIdMap(db);
  if (!byId) return false;
  let cur = byId.get(companyId);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    if (cur.id === ancestorId) return true;
    seen.add(cur.id);
    cur = cur.parent_id ? byId.get(cur.parent_id) : null;
  }
  return false;
}

/** True when two company IDs are the same or in a parent/child relationship. */
export function companiesOverlapHierarchy(db, cidA, cidB) {
  return isCompanyAncestor(db, cidA, cidB) || isCompanyAncestor(db, cidB, cidA);
}

/**
 * Whether `parent` covers every company of `child` (`check_company` hierarchy semantics):
 * true when `parent` is legacy-shared, false when `child` is legacy-shared and `parent` is restricted,
 * otherwise every company of `child` must be covered by a company (or ancestor) of `parent`.
 */
export function accountsShareCompanyWithHierarchy(db, parent, child) {
  if (!parent || !child) return false;
  const idsP = accountCompanyIds(parent);
  if (idsP.length === 0) return true;
  const idsC = accountCompanyIds(child);
  if (idsC.length === 0) return false;
  return idsC.every((cidC) => idsP.some((cidP) => isCompanyAncestor(db, cidP, cidC)));
}

/** Resolve active company ID from `db.settings.current_company_id` or fallback. */
export function activeDbCompanyId(db, fallback = null) {
  return db?.settings?.current_company_id ?? fallback ?? 1;
}

/** Active user companies sorted by `(sequence, name, id)`. */
export function userCompaniesForMapping(db) {
  const companies = (db?.records?.['res.company'] ?? []).filter((c) => c.active !== false);
  if (companies.length) {
    return [...companies].sort(
      (a, b) => (Number(a.sequence ?? 10) || 0) - (Number(b.sequence ?? 10) || 0)
        || String(a.name ?? '').localeCompare(String(b.name ?? ''))
        || (a.id ?? 0) - (b.id ?? 0),
    );
  }
  const fallback = db?.settings?.companies ?? [];
  return [...fallback].sort(
    (a, b) => (Number(a.sequence ?? 10) || 0) - (Number(b.sequence ?? 10) || 0)
      || String(a.name ?? '').localeCompare(String(b.name ?? ''))
      || (a.id ?? 0) - (b.id ?? 0),
  );
}

/** Normalize a `{ [companyId]: code }` mapping object, dropping empty codes and invalid keys. */
export function normalizeCodeByCompany(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  const out = {};
  for (const [key, val] of Object.entries(map)) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id < 1) continue;
    if (val == null || String(val) === '') continue;
    out[String(id)] = String(val);
  }
  return out;
}

/** Return the explicit per-company code stored for `companyId` (or its root company), or `null` when none. */
export function explicitAccountCode(db, account, companyId) {
  const map = account?.code_by_company;
  if (!map || typeof map !== 'object' || Array.isArray(map) || companyId == null || companyId === false) return null;
  const direct = map[String(companyId)];
  if (direct != null && direct !== '') return String(direct);
  const rootId = db ? rootCompanyId(db, companyId) : companyId;
  if (rootId != null) {
    const rootVal = map[String(rootId)];
    if (rootVal != null && rootVal !== '') return String(rootVal);
  }
  return null;
}

/** Resolve an account's effective code in `companyId` (falling back to its base `code`). */
export function accountCode(db, account, companyId = null, fallbackActive = null) {
  if (!account) return '';
  if (!hasNonEmptyCodeMap(account)) return account.code ?? '';
  const cid = companyId ?? activeDbCompanyId(db, fallbackActive);
  const explicit = explicitAccountCode(db, account, cid);
  if (explicit != null && explicit !== '') return explicit;
  return account.code ?? '';
}

/** Resolve an account's code for uniqueness checks in `companyId` (null if per-company codes are set and this company has none). */
export function codeForUniqueness(db, account, companyId) {
  if (!account) return null;
  const explicit = explicitAccountCode(db, account, companyId);
  if (explicit != null && explicit !== '') return explicit;
  if (hasNonEmptyCodeMap(account)) return null;
  return account.code || null;
}

/** Compute Odoo-style `placeholder_code`: active company's code, else `"<first company code> (<company name>)"`. */
export function accountPlaceholderCode(db, account, companyId = null, fallbackActive = null) {
  if (!account) return '';
  if (!hasNonEmptyCodeMap(account)) return account.code ?? '';
  const cid = companyId ?? activeDbCompanyId(db, fallbackActive);
  const explicit = explicitAccountCode(db, account, cid);
  if (explicit != null && explicit !== '') return explicit;
  const map = account.code_by_company;
  const companies = db?.records?.['res.company'] ?? [];
  const ids = [...accountCompanyIds(account)].sort((a, b) => a - b);
  for (const cId of ids) {
    const cCode = explicitAccountCode(db, account, cId);
    if (cCode) {
      const comp = companies.find((c) => c.id === cId);
      return comp?.name ? `${cCode} (${comp.name})` : cCode;
    }
  }
  for (const key of Object.keys(map).sort((a, b) => Number(a) - Number(b))) {
    if (map[key]) {
      const cId = Number(key);
      const comp = companies.find((c) => c.id === cId);
      return comp?.name ? `${map[key]} (${comp.name})` : String(map[key]);
    }
  }
  return account.code ?? '';
}

/** Build `code_mapping_ids` rows for every active user company sorted by `(sequence, name)`. */
export function accountCodeMappings(db, account) {
  const map = account?.code_by_company;
  const hasMap = Boolean(map && Object.keys(map).length > 0);
  return userCompaniesForMapping(db).map((company) => ({
    company_id: company.id,
    code: explicitAccountCode(db, account, company.id) ?? (hasMap ? '' : (account?.code ?? '')),
  }));
}

/** Ancestor chain `[root, ..., parent, account]` from stored `account.account` records (cycle-safe). */
export function accountParentChain(db, account) {
  if (!account) return [];
  if (!account.parent_id) return [account];
  const byId = accountByIdMap(db);
  if (!byId) return [account];
  const chain = [account];
  const seen = new Set(account.id != null ? [account.id] : []);
  let cur = account;
  while (cur?.parent_id && byId.has(cur.parent_id) && !seen.has(cur.parent_id)) {
    const parent = byId.get(cur.parent_id);
    chain.unshift(parent);
    seen.add(parent.id);
    cur = parent;
  }
  return chain;
}

/** Odoo `_parent_store` style path `"1/5/12/"` from root down to `account.id`. */
export function accountParentPath(db, account) {
  if (!account?.id) return '';
  if (!account.parent_id) return `${account.id}/`;
  return `${accountParentChain(db, account).map((a) => a.id).join('/')}/`;
}

/** Hierarchy depth (0 for root accounts) derived from `parent_path` or parent chain. */
export function accountHierarchyDepth(db, account) {
  if (!account || !account.parent_id) return 0;
  if (typeof account.parent_path === 'string' && account.parent_path) {
    return Math.max(0, account.parent_path.split('/').filter(Boolean).length - 1);
  }
  return Math.max(0, accountParentChain(db, account).length - 1);
}

/** Compute `"A / B"` path of `fieldName` (`code` or `name`) across the account's parent chain. */
export function accountFieldPath(db, account, fieldName, fallbackActive = null) {
  if (!account) return '';
  if (!account.parent_id) {
    return fieldName === 'code' ? accountCode(db, account, null, fallbackActive) : (account[fieldName] ?? '');
  }
  const chain = accountParentChain(db, account);
  if (!chain.length) return '';
  const values = chain.map((node) => (
    fieldName === 'code' ? accountCode(db, node, null, fallbackActive) : (node?.[fieldName] ?? '')
  ));
  return values.every(Boolean) ? values.join(' / ') : '';
}

/** True when `candidateId` is equal to `accountId` or one of its descendants. */
export function isAccountDescendant(db, candidateId, accountId) {
  if (!candidateId || !accountId) return false;
  if (candidateId === accountId) return true;
  const records = db?.records?.['account.account'] ?? [];
  const byId = new Map(records.map((a) => [a.id, a]));
  let cur = byId.get(candidateId);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    if (cur.id === accountId) return true;
    seen.add(cur.id);
    cur = cur.parent_id ? byId.get(cur.parent_id) : null;
  }
  return false;
}

/** Read an `account.account` record in an explicit `companyId` context. */
export function readAccountInCompany(db, readFn, id, companyId = null) {
  if (!id) return null;
  if (!companyId || db?.settings?.current_company_id === companyId) return readFn(db, 'account.account', id);
  return readFn({ ...db, settings: { ...db.settings, current_company_id: companyId } }, 'account.account', id);
}
