import { purchaseLineId } from './purchase-links.js';
import { accountCode, accountInCompany } from './account-company.js';
// Analytic plans, invoice allocations and budgets, alongside existing timesheets.
import { create, nextSequence, read, readStoredField, search, unlink, write } from '../orm.js';
import { dayOf, subtotal, today } from './common.js';
import { conversionRate, toCompany } from './currency.js';
import { convert } from './uom.js';
import { analyticActualLines, financeModels } from './finance.js';
import { moreModels } from './more.js';
import { analyticEligibleAccount, invoiceLines, invoiceLineAccount, invoiceLineAccountResult, isIncomeOrExpenseAccount, journalItems, registerAnalyticPostingHooks } from './ledger.js';
import { companyCurrencyRecord, documentCurrency, findCompanyCurrencyRecord, round, roundCurrency } from '../money.js';
import { hasMultiCurrency } from './money.js';
import { currentCompany } from './company.js';
import { analyticAccountingEnabled } from './analytic-setting.js';
import { isSectionOrNote } from './taxes.js';
import { categoryHierarchy, findAnalyticDistribution } from './analytic-distribution-models.js';
export { isSectionOrNote } from './taxes.js';

const accountModel = financeModels['account.analytic.account'];
const budgetModel = financeModels['account.budget'];
const timesheetModel = moreModels['account.analytic.line'];
const inPeriod = (r, from, to) => (!from || r.date >= from) && (!to || r.date <= to);
export { normalizeDistribution } from '../analytic_distribution.js';
import { normalizeDistribution, planOf, storedLineDistribution, distributionKeyAccounts, analyticRootPlanId, analyticLineAccountIds, analyticPlanField, projectPlanId, projectPlanSettingError } from '../analytic_distribution.js';

const betterScore = (a, b) => {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
};

/**
 * The analytic allocation of a base amount: every share keeps the percentage of its own
 * root plan and each plan reconciles its rounding difference on its largest share without
 * harming co-allocated root plans.
 */
export const allocatedShares = (db, distribution, base) => {
  const entries = Object.entries(normalizeDistribution(distribution, db)).filter(([, n]) => n > 0);
  if (!entries.length) return [];
  const amounts = entries.map(([, percent]) => round(base * percent / 100));
  const plans = new Map();
  const entryPlans = entries.map(([id, percent], index) => {
    const keys = [];
    for (const accountId of distributionKeyAccounts(id)) {
      const account = read(db, 'account.analytic.account', accountId);
      const root = analyticRootPlanId(db, account);
      const key = root ? `plan:${root}` : planOf(account);
      if (!keys.includes(key)) {
        keys.push(key);
        const group = plans.get(key) ?? { key, items: [], percent: 0 };
        group.items.push({ index, percent });
        group.percent += percent;
        plans.set(key, group);
      }
    }
    return keys;
  });
  const planList = [...plans.values()].sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  const residualOf = (group) => {
    const expected = round(base * group.percent / 100);
    return round(expected - group.items.reduce((sum, item) => sum + amounts[item.index], 0));
  };
  const maxSteps = planList.length * entries.length + 1;
  for (let step = 0; step < maxSteps; step += 1) {
    const residuals = new Map(planList.map((group) => [group.key, residualOf(group)]));
    let adjusted = false;
    for (const group of planList) {
      const diff = residuals.get(group.key);
      if (!diff) continue;
      let best = null;
      let fallback = null;
      for (const item of group.items) {
        const others = entryPlans[item.index].filter((k) => k !== group.key);
        let harmed = 0;
        let helped = 0;
        let minOtherAbs = Infinity;
        const harmedKeys = [];
        for (const otherKey of others) {
          const otherDiff = residuals.get(otherKey);
          if (otherDiff && Math.sign(otherDiff) === Math.sign(diff)) {
            helped += 1;
            minOtherAbs = Math.min(minOtherAbs, Math.abs(otherDiff));
          } else {
            harmed += 1;
            harmedKeys.push(otherKey);
          }
        }
        if (harmed === 0) {
          const score = [helped, -others.length, item.percent, -item.index];
          if (!best || betterScore(score, best.score)) {
            best = {
              item,
              score,
              delta: minOtherAbs < Infinity ? Math.sign(diff) * Math.min(Math.abs(diff), minOtherAbs) : diff,
            };
          }
        } else if (!best && harmedKeys.every((otherKey) =>
          plans.get(otherKey).items.some((otherItem) => !entryPlans[otherItem.index].includes(group.key))
        )) {
          const score = [-harmed, helped, -others.length, item.percent, -item.index];
          if (!fallback || betterScore(score, fallback.score)) {
            fallback = { item, score, delta: diff };
          }
        }
      }
      const chosen = best ?? fallback;
      if (chosen) {
        amounts[chosen.item.index] = round(amounts[chosen.item.index] + chosen.delta);
        adjusted = true;
        break;
      }
    }
    if (!adjusted) break;
  }
  return entries.map(([id], index) => [id, amounts[index]]);
};
export { findAnalyticDistribution } from './analytic-distribution-models.js';

const canonicalKey = (id) => String(id)
  .split(',')
  .map((part) => part.trim())
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  .join(',');

const canonicalDistribution = (distribution) => {
  if (!distribution || typeof distribution !== 'object' || Array.isArray(distribution)) return [];
  const totals = new Map();
  for (const [id, percent] of Object.entries(distribution)) {
    const share = Number(percent);
    if (!(share > 0)) continue;
    const key = canonicalKey(id);
    totals.set(key, (totals.get(key) ?? 0) + share);
  }
  return [...totals.entries()]
    .map(([key, total]) => [key, Number(total.toFixed(6))])
    .filter(([, total]) => total > 0)
    .sort(([a], [b]) => a.localeCompare(b));
};

/** Whether two analytic distributions allocate exactly the same plans and shares. */
export function sameDistribution(a, b) {
  return JSON.stringify(canonicalDistribution(a)) === JSON.stringify(canonicalDistribution(b));
}

/**
 * Resolve a fresh default using the same account that will be posted, without throwing on incomplete lines.
 * When the posting account cannot be resolved yet, only the partner, product and company rules apply.
 */
export function defaultDistributionForLine(db, line, move, fallback = {}) {
  const accountId = move?.move_type === 'entry'
    ? (line.account_id ?? line.account)
    : (invoiceLineAccountResult(db, move, line).account ?? null);
  return findAnalyticDistribution(db, {
    partner_id: line?.partner_id ?? move?.partner_id,
    product_id: line.product_id,
    account_id: accountId,
    company_id: move && Object.hasOwn(move, 'company_id') ? move.company_id : (line?.company_id ?? 1),
  }, fallback);
}

/**
 * Update a line's analytic distribution when deferral dates change:
 * if the distribution before the edit was auto-filled from the line's previous state,
 * update it to the new auto-filled default for the updated line.
 */
export function syncDeferredAnalyticDistribution(db, updated, line, previousLine, move) {
  const current = line.analytic_distribution ?? (line.analytic_account_id ? { [line.analytic_account_id]: 100 } : {});
  const autoBefore = previousLine
    ? defaultDistributionForLine(db, previousLine, move)
    : defaultDistributionForLine(db, { ...line, deferred_start_date: null, deferred_end_date: null }, move);
  if (!sameDistribution(current, autoBefore)) return updated;
  return { ...updated, analytic_distribution: defaultDistributionForLine(db, updated, move) };
}

/** Read a distribution, preserving the legacy single-account allocation. */
export function distributionOfLine(line, db, move) {
  const stored = storedLineDistribution(line);
  if (stored != null) return stored;
  return db ? defaultDistributionForLine(db, line, move) : {};
}

/** Determine the winning applicability for a plan on a given move line context. */
export function planApplicability(db, plan, line, move = null) {
  const targetCompany = (move && 'company_id' in move ? move.company_id : line?.company_id) ?? 1;
  const isInvoiceDoc = ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(move?.move_type);
  const domain = isInvoiceDoc
    ? (['out_invoice', 'out_refund'].includes(move.move_type) ? 'invoice' : 'bill')
    : move?.move_type === 'entry' ? 'general' : null;

  const accountId = isInvoiceDoc ? (invoiceLineAccount(db, move, line) ?? line?.account_id ?? null) : (line?.account_id ?? null);
  const code = accountId ? read(db, 'account.account', accountId)?.code || '' : '';

  const product = line?.product_id ? read(db, 'product', line.product_id) : null;
  const categories = categoryHierarchy(db, product?.categ_id);

  const matched = [];
  for (const r of plan?.applicability_ids ?? []) {
    let score = 0;
    let prefixLen = 0;
    if (r.company_id) {
      if (r.company_id !== targetCompany) continue;
      score += 1;
    }
    if (r.business_domain) {
      if (r.business_domain !== domain) continue;
      score += 1;
    }
    const prefixStr = String(r.account_prefix ?? '').trim();
    if (prefixStr) {
      const prefixes = prefixStr.split(',').map((p) => p.trim()).filter((p) => p && code.startsWith(p));
      if (!prefixes.length) continue;
      prefixLen = Math.max(...prefixes.map((p) => p.length));
      score += 1;
    }
    if (r.product_categ_id) {
      if (!categories.has(r.product_categ_id)) continue;
      score += 1;
    }
    matched.push({ rule: r, score: score * 100 + prefixLen });
  }

  if (matched.length) {
    matched.sort((a, b) => b.score - a.score);
    return matched[0].rule.applicability || 'optional';
  }
  return plan?.default_applicability || 'optional';
}

/** Require a positive product-line allocation for every mandatory plan. */
export function checkMandatoryPlans(db, move, { systemGenerated = false } = {}) {
  const isInvoiceDoc = ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(move?.move_type);
  const isEntry = move?.move_type === 'entry';
  if (!isInvoiceDoc && !isEntry) return;
  if (isEntry && systemGenerated) return;
  if (!analyticAccountingEnabled(db, move?.company_id ?? 1)) return;

  const plans = search(db, 'account.analytic.plan');
  if (!plans.length) return;

  const lines = isInvoiceDoc ? (move.invoice_line_ids ?? []) : (move.line_ids ?? []);
  for (const line of lines) {
    if (isSectionOrNote(line)) continue;
    const distribution = normalizeDistribution(distributionOfLine(line, db, move), db);
    const allocated = new Map();
    for (const [id, percent] of Object.entries(distribution)) {
      for (const accountId of distributionKeyAccounts(id)) {
        const planId = read(db, 'account.analytic.account', accountId)?.plan_id;
        if (planId) allocated.set(planId, (allocated.get(planId) ?? 0) + percent);
      }
    }
    for (const plan of plans) {
      const applicability = planApplicability(db, plan, line, move);
      if (applicability === 'mandatory' && (isInvoiceDoc || analyticEligibleAccount(read(db, 'account.account', line.account_id)) || allocated.has(plan.id)) && Math.abs((allocated.get(plan.id) ?? 0) - 100) > 0.00001) {
        throw new Error(`Allocate product lines to the mandatory analytic plan: ${plan.name}`);
      }
      if (applicability === 'unavailable' && (allocated.get(plan.id) ?? 0) > 0) {
        throw new Error(`Analytic plan is unavailable: ${plan.name}`);
      }
    }
  }
}

/** Return the analytic line category used for an accounting move. */
export function analyticMoveCategory(move) {
  if (move?.move_type === 'entry') return 'journal_entry';
  if (['in_invoice', 'in_refund'].includes(move?.move_type)) return 'vendor_bill';
  return 'invoice';
}

/** Reclassify existing slots when a plan or account moves to another root. */
function reclassifyAnalyticLines(db, proposed, verifyOnly = false) {
  const accounts = new Map((proposed.records['account.analytic.account'] ?? []).map((account) => [account.id, account]));
  const project = projectPlanId(proposed);
  let changed = false;
  const lines = (db.records['account.analytic.line'] ?? []).map((line) => {
    const ids = analyticLineAccountIds(line);
    if (!ids.length) return line;
    const slots = {};
    for (const id of ids) {
      const root = analyticRootPlanId(proposed, accounts.get(id));
      if (!root || (slots[root] && slots[root] !== id)) throw new Error('Invalid analytic plan accounts');
      slots[root] = id;
    }
    const current = line.plan_accounts ?? {};
    const mismatch = (line.account_id ?? null) !== (slots[project] ?? null)
      || Object.keys(slots).length !== Object.keys(current).length
      || Object.entries(slots).some(([root, id]) => current[root] !== id);
    if (!mismatch) return line;
    if (verifyOnly) throw new Error('Invalid analytic plan accounts');
    changed = true;
    return { ...line, account_id: slots[project] ?? null, plan_accounts: slots };
  });
  return changed ? { ...db, records: { ...db.records, 'account.analytic.line': lines } } : db;
}

/** Validate stored plan slots through both local writes and sync. */
export function analyticLinePlanAccountsError(db, line) {
  const slots = line.plan_accounts;
  if (slots == null) {
    const account = (db.records['account.analytic.account'] ?? []).find((a) => a.id === line.account_id);
    return account && analyticRootPlanId(db, account) !== projectPlanId(db) ? 'Invalid analytic plan accounts' : null;
  }
  if (typeof slots !== 'object' || Array.isArray(slots) || ![Object.prototype, null].includes(Object.getPrototypeOf(slots))) return 'Invalid analytic plan accounts';
  for (const [key, id] of Object.entries(slots)) {
    if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(id) || id <= 0) return 'Invalid analytic plan accounts';
    const account = (db.records['account.analytic.account'] ?? []).find((item) => item.id === id);
    if (!account || analyticRootPlanId(db, account) !== Number(key)) return 'Invalid analytic plan accounts';
  }
  if (line.account_id && (slots[projectPlanId(db)] !== line.account_id || analyticRootPlanId(db, (db.records['account.analytic.account'] ?? []).find((a) => a.id === line.account_id)) !== projectPlanId(db))) return 'Invalid analytic plan accounts';
  if (!line.account_id && slots[projectPlanId(db)]) return 'Invalid analytic plan accounts';
  return null;
}

/** Validate an analytic line's persisted source journal-item index against its move. */
export function analyticLineMoveIndexError(db, line) {
  if (line.move_line_index == null) return null;
  if (!Number.isSafeInteger(line.move_line_index) || line.move_line_index < 0) return 'Invalid journal item index';
  if (!line.move_id) return 'Journal item index requires a journal entry';
  const move = read(db, 'account.move', line.move_id);
  if (move && Array.isArray(move.line_ids) && move.line_ids.length) {
    if (line.move_line_index >= move.line_ids.length) return 'Invalid journal item index';
    if (line.general_account != null && move.line_ids[line.move_line_index]?.account_id !== line.general_account) {
      return 'Invalid journal item index';
    }
  }
  return null;
}

/**
 * The upgrade marker of migration 73 (`legacy_general_account`, the account code it could not match) is written by that
 * migration alone: an item can neither be created with it nor have it changed or removed, so it cannot open the
 * account correction below or hide an item from the budget warning.
 * The correction: while such an item linked to a journal entry has no general account, it may be given one, once, and
 * only the account of a journal item it can come from (legacySourceAccounts: its stored journal item, or the ones its
 * analytic accounts and amount match). Once set, the account is read-only as on any generated item (timesheetGuard).
 */
export function legacyGeneralAccountError(db, before, after) {
  if ((before?.legacy_general_account || null) !== (after?.legacy_general_account || null)) return 'The upgrade account code of an analytic item cannot be changed';
  if (!legacyAccountCorrection(before, after)) return null;
  return legacySourceAccounts(db, before).includes(after.general_account) ? null : 'Select the account of the journal item this analytic item comes from';
}

/** Whether a write sets the missing general account of a migrated item linked to a journal entry (one correction). */
export const legacyAccountCorrection = (before, after) => Boolean(before?.move_id && before.legacy_general_account)
  && before.general_account == null && after?.general_account != null;

const GENERATED_CATEGORIES = ['invoice', 'vendor_bill', 'journal_entry'];

/** The accounting date of a journal entry, which its analytic items carry (Odoo 20 `_prepare_analytic_distribution_line`). */
const accountingDate = (move) => move?.date || move?.invoice_date || null;

/**
 * Posting facts kept on analytic items, set by posting alone (postAnalytic: analyticLinesForMove):
 * - no edit sets, changes or clears an item's journal item index (`move_line_index`), on any item;
 * - an item of a journal entry (a generated category) linked to one of its journal items is created with the entry's
 *   accounting date, as posting creates it, and no edit changes the date of an item of a journal entry. Budgets date
 *   such items by their entry in any case (budgetDated), and read stock bill costs and the cost of sales hand-off by
 *   the entry's date (stockBillCosts, goodsCostHandOff).
 * Reposting removes the items (removeAnalytic) and creates them again, so it passes.
 */
export function analyticLinePostingLinkError(db, before, after) {
  if (before) {
    if (String(before.move_line_index ?? '') !== String(after.move_line_index ?? '')) return 'The journal item of an analytic item is set only when its entry posts';
    const generated = before.move_id && GENERATED_CATEGORIES.includes(before.category);
    return generated && (before.date ?? null) !== (after.date ?? null) ? 'The date of an analytic item of a journal entry is its accounting date' : null;
  }
  if (!after.move_id || !GENERATED_CATEGORIES.includes(after.category) || after.move_line_index == null) return null;
  const date = accountingDate(read(db, 'account.move', after.move_id));
  return date && after.date !== date ? 'The date of an analytic item of a journal entry is its accounting date' : null;
}

/** The analytic accounts of an item or allocation, as a stable key (posting fact: its distribution's accounts). */
const accountsKey = (line) => analyticLineAccountIds(line).slice().sort((a, b) => a - b).join(',');

/** The allocations a posted entry generates (analyticLinesForMove, as postAnalytic creates them); empty when they cannot be derived. */
function generatedAllocations(db, move) {
  try {
    return analyticLinesForMove(db, move, { historical: true });
  } catch {
    return [];
  }
}

/** Store every account under its root; retain the primary account for legacy consumers. */
export function analyticLineAccounts(db, key) {
  const ids = distributionKeyAccounts(key);
  const plan_accounts = {};
  for (const id of ids) {
    const account = read(db, 'account.analytic.account', id);
    const root = analyticRootPlanId(db, account);
    if (root) plan_accounts[root] = id;
  }
  return { account_id: plan_accounts[projectPlanId(db)] ?? null, plan_accounts };
}

/** Build untaxed analytic allocations for a customer invoice or vendor bill. */
export function analyticLinesForMove(db, move, { historical = false } = {}) {
  const category = analyticMoveCategory(move);
  if (move.move_type === 'entry') return (move.line_ids ?? []).flatMap((line, lineIndex) => {
    const base = (Number(line.credit) || 0) - (Number(line.debit) || 0);
    return allocatedShares(db, distributionOfLine(line), base).map(([id, amount]) => ({
    name: line.name || move.name || '/', date: move.date || move.invoice_date || today(), ...analyticLineAccounts(db, id),
    amount,
    general_account: line.account_id ?? null, move_id: move.id, move_line_index: lineIndex,
    partner_id: line.partner_id ?? move.partner_id ?? null, category, employee_id: null, unit_amount: 0, company_id: move.company_id ?? 1,
    }));
  });
  if (!['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(move.move_type)) return [];
  if (!historical) checkMandatoryPlans(db, move);
  const purchase = ['in_invoice', 'in_refund'].includes(move.move_type);
  const refund = ['out_refund', 'in_refund'].includes(move.move_type);
  const journalLines = move.line_ids?.length ? move.line_ids : invoiceLines(db, move);
  const allocations = new Map();
  for (const [journalIndex, journalLine] of journalLines.entries()) {
    for (const source of journalLine.invoice_sources ?? []) {
      allocations.set(source.index, {
        amount: source.amount,
        account: journalLine.account_id,
        // Legacy deferred invoices booked directly to the deferred account; skip their invoice-level analytic line.
        deferred: Boolean(source.original_account_id && journalLine.account_id !== source.original_account_id),
        lineIndex: journalIndex,
      });
    }
  }
  const commercial = (move.invoice_line_ids ?? []).flatMap((line, index) => {
    if (isSectionOrNote(line)) return [];
    const product = read(db, 'product', line.product_id);
    const allocation = allocations.get(index);
    if (allocation?.deferred) return [];
    const account = move.line_ids?.length ? allocation?.account : invoiceLineAccount(db, move, line);
    const lineAmount = allocation?.amount ?? 0;
    return allocatedShares(db, distributionOfLine(line, db, move), lineAmount).map(([id, amount]) => {
      return {
        name: line.name || product?.name || move.name || '/', date: move.date ?? move.invoice_date ?? today(),
        ...analyticLineAccounts(db, id), amount: round(amount * (purchase !== refund ? -1 : 1)),
        general_account: account ?? null,
        move_id: move.id, move_line_index: allocation?.lineIndex ?? null,
        partner_id: move.partner_id ?? null, product_id: line.product_id ?? null,
        category, employee_id: null, unit_amount: 0, company_id: move.company_id ?? 1,
      };
    });
  });
  const costs = journalLines.flatMap((line, lineIndex) => {
    if (line.display_type !== 'cogs' || line.cogs_role !== 'expense') return [];
    const base = (Number(line.credit) || 0) - (Number(line.debit) || 0);
    return allocatedShares(db, distributionOfLine(line), base).map(([id, amount]) => ({
      name: line.name || move.name || '/', date: move.date ?? move.invoice_date ?? today(),
      ...analyticLineAccounts(db, id), amount, general_account: line.account_id ?? null,
      move_id: move.id, move_line_index: lineIndex, partner_id: move.partner_id ?? null,
      product_id: line.product_id ?? null, category, employee_id: null, unit_amount: 0,
      company_id: move.company_id ?? 1,
    }));
  });
  return [...commercial, ...costs];
}

/**
 * The generated allocations (`expected`) an analytic line can come from by posting facts alone: its analytic accounts,
 * amount, financial account (when set) and category, all fixed on generated items (timesheetGuard).
 */
function postingSourceMatches(expected, analyticLine) {
  const lineAccounts = accountsKey(analyticLine);
  return expected.filter((candidate) => (
    candidate.move_line_index != null
    && accountsKey(candidate) === lineAccounts
    && (analyticLine.general_account == null || candidate.general_account === analyticLine.general_account)
    && (analyticLine.amount == null || round(candidate.amount) === round(analyticLine.amount))
    && (!analyticLine.category || !candidate.category || candidate.category === analyticLine.category)
  ));
}

/**
 * The allocations a move generates (analyticLinesForMove) that an analytic line matches, most specific first. With
 * `narrow` (the default, for display such as the journal item link), several matches are narrowed by the item's name,
 * product and partner; these can be edited, so budget and account rules pass `narrow: false` (posting facts only).
 */
function expectedSourceMatches(db, analyticLine, { narrow = true } = {}) {
  const move = read(db, 'account.move', analyticLine.move_id);
  if (!move) return [];
  let matches = postingSourceMatches(generatedAllocations(db, move), analyticLine);
  if (!narrow) return matches;
  if (matches.length > 1 && analyticLine.name) {
    const byName = matches.filter((candidate) => candidate.name === analyticLine.name);
    if (byName.length) matches = byName;
  }
  if (matches.length > 1 && analyticLine.product_id != null) {
    const byProduct = matches.filter((candidate) => candidate.product_id === analyticLine.product_id);
    if (byProduct.length) matches = byProduct;
  }
  if (matches.length > 1 && analyticLine.partner_id != null) {
    const byPartner = matches.filter((candidate) => candidate.partner_id === analyticLine.partner_id);
    if (byPartner.length) matches = byPartner;
  }
  return matches;
}

/** Resolve the source journal line index for an analytic line, using persisted index or matching the move's expected allocations. */
export function analyticLineMoveLineIndex(db, analyticLine) {
  if (!analyticLine?.move_id) return null;
  if (Number.isInteger(analyticLine.move_line_index) && analyticLine.move_line_index >= 0) {
    return analyticLine.move_line_index;
  }
  const indices = [...new Set(expectedSourceMatches(db, analyticLine).map((candidate) => candidate.move_line_index))];
  return indices.length === 1 ? indices[0] : null;
}

/**
 * The accounts an unresolved migrated item (upgrade code kept, no general account) can take from its journal entry: the
 * account of its stored journal item, or of each journal item its analytic accounts and amount match (posting facts
 * only: its editable name, product and partner never narrow the choice). Its missing account is never a matching input,
 * and accounts of journal items it cannot come from (such as the payable) never appear. Archived accounts are included:
 * the posted journal item fixes the account.
 */
export function legacySourceAccounts(db, item) {
  if (!item?.move_id || !item.legacy_general_account || item.general_account != null) return [];
  const move = read(db, 'account.move', item.move_id);
  if (!move) return [];
  const indices = Number.isInteger(item.move_line_index) && item.move_line_index >= 0 ? [item.move_line_index]
    : expectedSourceMatches(db, item, { narrow: false }).map((candidate) => candidate.move_line_index);
  return [...new Set(indices.map((index) => move.line_ids?.[index]?.account_id).filter((id) => id != null))];
}

/** Create a posted move's analytic lines once. */
export function postAnalytic(db, moveId) {
  const move = read(db, 'account.move', moveId);
  if (!move) throw new Error('Invoice or bill not found');
  if (move.state !== 'posted') throw new Error('Post the invoice or bill before creating analytic lines');
  const category = analyticMoveCategory(move);
  const categories = move.move_type === 'in_refund' ? [category, 'invoice'] : [category];
  if ((db.records['account.analytic.line'] ?? []).some((r) => r.move_id === moveId && categories.includes(r.category))) return db;
  return analyticLinesForMove(db, move).reduce((next, vals) => create(next, 'account.analytic.line', vals).db, db);
}

registerAnalyticPostingHooks({ checkMandatoryPlans, postAnalytic });

/** Remove generated allocations on reset or cancellation, preserving timesheets. */
export function removeAnalytic(db, moveId) {
  const ids = (db.records['account.analytic.line'] ?? []).filter((r) => r.move_id === moveId && ['invoice', 'vendor_bill', 'journal_entry'].includes(r.category)).map((r) => r.id);
  return ids.length ? unlink(db, 'account.analytic.line', ids) : db;
}

// Raw analytic lines grouped by account, built once per records snapshot (records are replaced on every change).
const linesByAccountCache = new WeakMap();
const linesByAccount = (db) => {
  let grouped = linesByAccountCache.get(db.records);
  if (!grouped) {
    grouped = new Map();
    for (const line of db.records['account.analytic.line'] ?? []) {
      for (const id of analyticLineAccountIds(line)) {
        const list = grouped.get(id);
        if (list) list.push(line); else grouped.set(id, [line]);
      }
    }
    linesByAccountCache.set(db.records, grouped);
  }
  return grouped;
};

/** The currency an analytic account reports in: its company's, or the current company's for a shared account. */
const analyticAccountCurrency = (db, account) => findCompanyCurrencyRecord(db, account?.company_id ?? currentCompany(db));

/**
 * Return positive cost debits, income credits and signed balance in an inclusive period, in the account's
 * currency. Lines of companies with another currency are converted at their date; all values are null when
 * a rate is missing, rather than adding amounts of different currencies.
 */
export function analyticBalance(db, accountId, { from, to } = {}) {
  // The raw record: read() would compute this account's balance fields and recurse here.
  const account = (db.records['account.analytic.account'] ?? []).find((a) => a.id === accountId);
  const target = analyticAccountCurrency(db, account);
  let debit = 0;
  let credit = 0;
  for (const line of linesByAccount(db).get(accountId) ?? []) {
    if (!inPeriod(line, from, to)) continue;
    const source = findCompanyCurrencyRecord(db, line.company_id ?? 1);
    const rate = !target || !source || source.id === target.id ? 1 : conversionRate(db, source.id, target.id, line.date, line.company_id ?? 1);
    if (rate == null) return { debit: null, credit: null, balance: null };
    const amount = (Number(line.amount) || 0) * rate;
    if (amount < 0) debit -= amount; else credit += amount;
  }
  const money = (v) => (target ? roundCurrency(v, target) : round(v));
  return { debit: money(debit), credit: money(credit), balance: money(credit - debit) };
}

const day = (date) => {
  const value = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== date) throw new Error('Enter a valid budget date');
  return value / 86400000;
};

const budgetCompanyError = (db, budget, selectedCompanyId = null) => {
  const companyId = budget.company_id ?? selectedCompanyId;
  return !companyId || !read(db, 'res.company', companyId) ? 'Select an existing company for the budget' : null;
};

/** Whether a budget record is missing a valid existing company (eligible for guarded company assignment). */
export const isCompanylessBudget = (db, budget) => Boolean(budget && (!db ? !budget.company_id : budgetCompanyError(db, budget)));

/** Posted bills consume commitments only through explicit order-line links, never product or reference guesses. */
function postedPurchaseQuantities(db, order) {
  const billed = new Map();
  const keyedLines = (order.order_line ?? []).filter((line) => line.id != null);
  const byKey = new Map(keyedLines.map((line) => [line.id, line]));
  if (byKey.size !== keyedLines.length) throw new Error('Configure a unique purchase order line link for each line');
  for (const move of search(db, 'account.move').filter((move) => move.state === 'posted' && ['in_invoice', 'in_refund'].includes(move.move_type) && (move.purchase_id === order.id || (move.invoice_line_ids ?? []).some((line) => byKey.has(purchaseLineId(db, line, null)))))) {
    if ((move.company_id ?? 1) !== (order.company_id ?? 1)) throw new Error('Purchase order and posted bill must belong to the same company');
    for (const line of move.invoice_line_ids ?? []) {
      if (isSectionOrNote(line)) continue;
      const linkKey = purchaseLineId(db, line, order.id);
      const source = byKey.get(linkKey);
      if (!source && linkKey && purchaseLineId(db, line, null) !== null && (db.records['purchase.order'] ?? []).some((po) => po.id !== order.id && (po.order_line ?? []).some((pol) => pol.id === linkKey))) continue;
      if (!source && move.purchase_id !== order.id) continue;
      if (!source || source.product_id !== line.product_id) throw new Error('Link each posted bill line to its purchase order line before reporting budget commitments');
      let qty = Number(line.qty) || 0;
      if (line.uom_id !== source.uom_id) {
        if (!line.uom_id || !source.uom_id) throw new Error('Configure units of measure on the purchase order and bill lines');
        qty = convert(db, qty, line.uom_id, source.uom_id, { round: false });
      }
      billed.set(linkKey, (billed.get(linkKey) ?? 0) + qty * (move.move_type === 'in_refund' ? -1 : 1));
    }
  }
  return billed;
}

/** Unbilled confirmed purchase allocations in company currency (costs negative), derived on every report. */
function budgetCommitmentLines(db, budgetLine, { from, to, company_id }) {
  return search(db, 'purchase.order').filter((order) => ['purchase', 'done'].includes(order.state) && (order.company_id ?? 1) === company_id
    && inPeriod({ date: dayOf(order.date_order) }, from, to)).flatMap((order) => {
    const billed = postedPurchaseQuantities(db, order);
    return (order.order_line ?? []).flatMap((line) => {
      if (isSectionOrNote(line)) return [];
      const qty = Math.max(0, (Number(line.qty) || 0) - (billed.get(line.id) ?? 0));
      if (!qty) return [];
      const distribution = distributionOfLine(line, db, { ...order, move_type: 'in_invoice' });
      const normalized = normalizeDistribution(distribution, db);
      const hasAccount = !budgetLine.analytic_account_id || Object.entries(normalized).some(([id, percent]) => percent > 0 && distributionKeyAccounts(id).includes(budgetLine.analytic_account_id));
      if (!hasAccount) return [];
      const accountId = budgetLine.account_id || budgetLine.general_account
        ? invoiceLineAccount(db, { ...order, move_type: 'in_invoice' }, line) : null;
      const code = accountId ? accountCodeIn(db, accountId, company_id) : '';
      if ((budgetLine.account_id && accountId !== budgetLine.account_id) || (budgetLine.general_account && !code?.startsWith(budgetLine.general_account))) return [];
      const amount = -toCompany(db, documentCurrency(db, order).id, subtotal({ ...line, qty }), dayOf(order.date_order), company_id);
      const allocated = budgetLine.analytic_account_id
        ? round(allocatedShares(db, normalized, amount)
            .filter(([id]) => distributionKeyAccounts(id).includes(budgetLine.analytic_account_id))
            .reduce((sum, [, share]) => sum + share, 0))
        : amount;
      return [{ purchase_id: order.id, purchase_line_key: line.purchase_line_key, date: dayOf(order.date_order), amount: allocated }];
    });
  });
}

/**
 * Compute budget line metrics on one `[from, to]` period basis following Odoo 20 `budget.line`:
 * `achieved_percentage = achieved_amount / budget_amount * 100` (0 when `budget_amount` is 0).
 */
function budgetLineMetrics(rawPlanned, practical, committed, budgetSign, periodFraction, elapsedFraction, currency) {
  const planned = periodFraction === 1 ? rawPlanned : roundCurrency(rawPlanned * periodFraction, currency);
  const theoretical = roundCurrency(planned * elapsedFraction, currency);
  const achieved_amount = roundCurrency(practical * budgetSign, currency);
  const committed_amount = roundCurrency((practical + committed) * budgetSign, currency);
  const pct = (actual, target) => (target ? round((actual / target) * 100) : 0);
  const budget_achievement = pct(achieved_amount, planned);
  return {
    planned,
    practical,
    committed,
    budgetSign,
    planned_amount: planned,
    budget_theoretical: theoretical,
    achieved_amount,
    committed_amount,
    theoretical,
    variance: roundCurrency(practical - planned, currency),
    achievement: budget_achievement,
    budget_variance: roundCurrency(achieved_amount - planned, currency),
    budget_achievement,
  };
}

// The stored account: read() shows the active company's code, a budget needs the code in its own company.
const storedAccount = (db, id) => (id == null ? null : (db.records['account.account'] ?? []).find((account) => account.id === id) ?? null);

/** An account's code in `companyId`, whichever company is active (account-company.js accountCode on the stored record). */
export const accountCodeIn = (db, accountId, companyId) => {
  const account = storedAccount(db, accountId);
  return account ? accountCode(db, account, companyId ?? 1) : '';
};

/**
 * The financial account of an analytic item. An item migrated with a legacy account code that version 73 could not
 * match (`legacy_general_account`, no `general_account`) takes the account of its source journal item when it can come
 * from one account only (legacySourceAccounts) and that account has that very code in the item's own company, whichever
 * company is active: the posted journal item verifies the code. Otherwise it stays unresolved (null).
 */
export function analyticItemGeneralAccount(db, item) {
  if (item?.general_account != null) return item.general_account;
  const accounts = legacySourceAccounts(db, item);
  if (accounts.length !== 1) return null;
  const account = storedAccount(db, accounts[0]);
  const companyId = item.company_id ?? 1;
  return account && accountInCompany(account, companyId) && accountCode(db, account, companyId) === item.legacy_general_account ? account.id : null;
}

/** A migrated analytic item whose legacy financial account is still unresolved: budgets cannot classify it. */
export const unresolvedLegacyAnalyticItem = (db, item) => Boolean(item?.legacy_general_account)
  && analyticItemGeneralAccount(db, item) == null;

/**
 * Whether an analytic item comes from a profit and loss account (Odoo `general_account_id.internal_group in
 * ('income', 'expense')`, the domain of the Analytic Items "P&L Accounts" filter, account/views/
 * account_analytic_line_views.xml:59). As Odoo 20 (live evidence E185-E187), a budget's Achieved, and so its
 * Committed (achieved plus open purchases), counts these items, in every budget type: a balance sheet analytic
 * item, such as the 'Accrued total' counterpart of a purchase accrual (which carries the order line's distribution,
 * purchase/wizard/accrued_orders.py:80-88), never counts, by its account type and not by any accrual mark. An item
 * without a general account (a timesheet) is not a P&L item either.
 */
export const isProfitLossAnalyticItem = (db, item) => {
  const accountId = analyticItemGeneralAccount(db, item);
  return accountId != null && isIncomeOrExpenseAccount(read(db, 'account.account', accountId));
};

/** Moves read once per budget report (each one whatever number of its items, lines and columns), and its billed stock. */
function postingFacts(db) {
  const moves = new Map();
  const stock = new Map();
  return {
    move(id) {
      if (!moves.has(id)) moves.set(id, read(db, 'account.move', id) ?? null);
      return moves.get(id);
    },
    billedStock(companyId) {
      if (!stock.has(companyId)) stock.set(companyId, billedStock(db, companyId));
      return stock.get(companyId);
    },
  };
}

/** A bill line that is linked to a purchase order line (fixed at posting), or null. */
const orderLinkedLine = (db, move, line) => (line && !isSectionOrNote(line)
  && (purchaseLineId(db, line, move.purchase_id ?? null) ?? purchaseLineId(db, line, null)) != null ? line : null);

const STOCK_ACCOUNT_TYPES = ['asset_current', 'liability_current'];

/** A tax journal item of a bill (a zero-tax base line also names its tax, with `tax_zero`). */
const isTaxJournalItem = (line) => line.tax_repartition_line_id != null || Boolean(line.tax_name && !line.tax_zero);

/**
 * Mizan-only budget rule (the one place of the billed stock exception; budgetReport and goodsCostHandOff only read its
 * rows): the stock costs of posted vendor bills and refunds, read from the posted entry itself and never from its
 * analytic items. With perpetual valuation a goods line posts to Stock Interim (stock-accounts.js: 110200, a current
 * asset; Odoo 20 posts it to Stock Valuation, account/models/account_move_line.py `_compute_account_id`), a balance
 * sheet account that Odoo's P&L rule leaves out of Achieved, while posting the line consumes its order line's
 * commitment (postedPurchaseQuantities). Posting records on each invoice source of a bill whether its line posted as
 * perpetual stock (`stock_valuation`, ledger.js postsAsPerpetualStock, validated by stockValuationMarkError). So each
 * part of a posted journal item on a current balance sheet account that comes from an invoice line linked to a
 * purchase order line (`invoice_sources`: invoice line position and amount in company currency) is:
 * - a cost row (`costs`) when posting marked it as stock, with the journal item's account (its type cannot change once
 *   posted to: accountTypeGuard), the invoice line's analytic distribution as stored when the bill posted (postMove
 *   stores the resolved distribution on each line, and a posted bill cannot be edited) and the entry's accounting date;
 *   a bill's cost is negative, a refund's positive;
 * - nothing when posting marked it as not stock (a service deposit or prepayment on a current asset account);
 * - an unresolved row (`unresolved`) when it was posted before the mark existed: its classification is not a posting
 *   fact and is never guessed from today's products or accounts. So is a journal item of such a bill posted with no
 *   invoice sources at all (an older database), with the journal item's own stored distribution and amount, when the
 *   bill has an order-linked line. Budgets list unresolved rows (unresolved_stock_lines) and leave them out of Achieved.
 * Every input is fixed when the bill posts: analytic items, product changes, analytic plan changes and the active
 * company play no part. Fixed and prepaid assets (other account types) stay out, since depreciation or deferral brings
 * them to P&L later; so do unlinked bill lines, accrual entries and other balance sheet items. A line without a stored
 * distribution had none when it posted and reaches no project.
 */
function billedStock(db, companyId) {
  const costs = [];
  const unresolved = [];
  // The stored records, as posted: read() would compute fields this rule must not depend on.
  for (const move of db.records['account.move'] ?? []) {
    if (move.state !== 'posted' || !['in_invoice', 'in_refund'].includes(move.move_type) || (move.company_id ?? 1) !== companyId) continue;
    const sign = move.move_type === 'in_refund' ? 1 : -1;
    const row = (id, line, journalLine, amount, distribution) => ({
      id, name: line?.name || move.name || '/', date: accountingDate(move), move_id: move.id, product_id: line?.product_id ?? null,
      general_account: journalLine.account_id, amount, distribution, company_id: companyId,
    });
    for (const [journalIndex, journalLine] of (move.line_ids ?? []).entries()) {
      if (!STOCK_ACCOUNT_TYPES.includes(readStoredField(db, 'account.account', journalLine.account_id, 'account_type'))) continue;
      if (!Array.isArray(journalLine.invoice_sources) || !journalLine.invoice_sources.length) {
        if (!isTaxJournalItem(journalLine) && (move.invoice_line_ids ?? []).some((line) => orderLinkedLine(db, move, line))) {
          const amount = round((Number(journalLine.credit) || 0) - (Number(journalLine.debit) || 0));
          if (amount) unresolved.push(row(`stock-${move.id}-${journalIndex}`, null, journalLine, amount, storedLineDistribution(journalLine)));
        }
        continue;
      }
      for (const source of journalLine.invoice_sources) {
        if (source.stock_valuation === false) continue;
        // A deferred line booked to its deferral account is not a stock cost (as analyticLinesForMove skips it).
        if (source.original_account_id && journalLine.account_id !== source.original_account_id) continue;
        const line = orderLinkedLine(db, move, move.invoice_line_ids?.[source.index]);
        if (!line) continue;
        const cost = row(`stock-${move.id}-${journalIndex}-${source.index}`, line, journalLine, sign * (Number(source.amount) || 0), storedLineDistribution(line));
        (source.stock_valuation === true ? costs : unresolved).push(cost);
      }
    }
  }
  return { costs, unresolved };
}

/** The billed stock cost rows of a company (billedStock). */
export const stockBillCosts = (db, companyId) => billedStock(db, companyId).costs;

/**
 * The percentage of a stored distribution that goes to `analyticAccountId`: the sum of the keys that contain it, each
 * key once (a combined key, such as "project,department", gives the project its full percentage), capped at 100. Plan
 * rules are not applied again: they were checked when the entry posted.
 */
function distributionShare(distribution, analyticAccountId) {
  if (!distribution || typeof distribution !== 'object' || Array.isArray(distribution)) return 0;
  let percent = 0;
  for (const [key, value] of Object.entries(distribution)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && distributionKeyAccounts(key).includes(analyticAccountId)) percent += value;
  }
  return Math.min(100, percent);
}

/** A budget line's share of the stock bill costs up to `to`, as report rows (amount in company currency). */
function budgetStockRows(rows, analyticAccountId, accepts, to, currency) {
  return rows.flatMap((row) => {
    if (!row.date || row.date > to || !accepts(row.general_account)) return [];
    const percent = distributionShare(row.distribution, analyticAccountId);
    const amount = percent ? roundCurrency(row.amount * percent / 100, currency) : 0;
    if (!amount) return [];
    const { distribution: _distribution, ...rest } = row;
    void _distribution;
    return [{ ...rest, account_id: analyticAccountId, amount }];
  });
}

/**
 * Whether an older cost of sales item (no journal item index) can be the share of the COGS journal item `line` for one
 * key of its stored distribution: the key has exactly the item's analytic accounts, and the item's amount is that key's
 * share of the journal item, as posting allocates it (Odoo 20 `_prepare_analytic_distribution_line`: amount = -balance
 * x percentage / 100; Mizan allocatedShares). Each share is rounded to the cent and a plan's rounding difference goes to
 * one of its shares, so a share may differ from the exact product by at most a cent per key of the distribution. Both
 * amounts are posted (the journal item is protected, the item's amount is fixed: timesheetGuard).
 */
function costOfSalesShare(line, item) {
  const distribution = storedLineDistribution(line);
  if (!distribution || typeof distribution !== 'object' || Array.isArray(distribution)) return false;
  const key = accountsKey(item);
  const base = (Number(line.credit) || 0) - (Number(line.debit) || 0);
  const keys = Object.keys(distribution).length;
  return Object.entries(distribution).some(([id, percent]) => typeof percent === 'number' && Number.isFinite(percent)
    && distributionKeyAccounts(id).slice().sort((a, b) => a - b).join(',') === key
    && Math.abs(base * percent / 100 - (Number(item.amount) || 0)) <= 0.01 * keys + 1e-9);
}

/**
 * The product and accounting date of an Anglo-Saxon cost of sales item (the expense side of a posted customer invoice's
 * COGS lines), or null. The journal item is the item's stored one, or, for an older item without it, any COGS expense
 * journal item on its account whose stored distribution has a key with exactly its analytic accounts and whose share
 * for that key is the item's amount (costOfSalesShare), when all such journal items are of one product (posting facts
 * only, no plan rules).
 */
function costOfSalesSource(db, item, facts) {
  if (!item?.move_id || !['out_invoice', 'out_refund'].includes(readStoredField(db, 'account.move', item.move_id, 'move_type'))) return null;
  const move = facts.move(item.move_id);
  if (move?.state !== 'posted' || (move.company_id ?? 1) !== (item.company_id ?? 1)) return null;
  const accountId = analyticItemGeneralAccount(db, item);
  const isCost = (line) => Boolean(line) && line.display_type === 'cogs' && line.cogs_role === 'expense' && line.account_id === accountId;
  let products;
  if (Number.isInteger(item.move_line_index) && item.move_line_index >= 0) {
    const line = move.line_ids?.[item.move_line_index];
    products = isCost(line) ? [line.product_id ?? null] : [];
  } else {
    products = [...new Set((move.line_ids ?? []).filter((line) => isCost(line) && costOfSalesShare(line, item)).map((line) => line.product_id ?? null))];
  }
  return products.length === 1 && products[0] != null ? { product_id: products[0], date: accountingDate(move) } : null;
}

/**
 * The hand-off from the bill to the cost of sales, so a project never counts the same goods twice. A purchased stock
 * bill cost (stockBillCosts) counts the goods when billed; if the project later sells that product, the Anglo-Saxon
 * cost of sales item of the sale (angloSaxon.js cogsLinesFor, the customer line's distribution, as Odoo 20
 * account/models/account_move.py `_get_cogs_common_vals`) also counts. Mizan's stock keeps no link from a sold unit
 * back to the bill that bought it, so per product the line counts the larger of the two costs, from the first one up
 * to the period end: the cost of sales is first absorbed by what the bills already counted, and only the excess counts
 * again. Both sides are timed by their entry's accounting date, never by an analytic item's date. Each row carries
 * the change of the absorbed cost within the period. Other cost of sales items count as they are.
 */
function goodsCostHandOff(db, stockRows, items, from, currency, facts) {
  const totals = new Map();
  const add = (productId, sideKey, cost, date) => {
    const entry = totals.get(productId) ?? { bill: [0, 0], cogs: [0, 0] };
    const side = entry[sideKey];
    side[1] += cost;
    if (date < from) side[0] += cost;
    totals.set(productId, entry);
  };
  for (const row of stockRows) if (row.product_id != null) add(row.product_id, 'bill', -row.amount, row.date);
  for (const item of items) {
    const sale = costOfSalesSource(db, item, facts);
    if (sale) add(sale.product_id, 'cogs', -(Number(item.amount) || 0), sale.date);
  }
  return [...totals].flatMap(([productId, { bill, cogs }]) => {
    const absorbed = (at) => Math.min(Math.max(0, bill[at]), Math.max(0, cogs[at]));
    const amount = roundCurrency(absorbed(1) - absorbed(0), currency);
    return amount ? [{ id: `cogs-handoff-${productId}`, handoff: true, name: 'Cost of sales already counted when billed', product_id: productId, amount }] : [];
  });
}

/**
 * An analytic item as a budget dates it: an item of a journal entry by the entry's accounting date (the date posting
 * gives it, fixed since: analyticLinePostingLinkError), so an older item redated by hand cannot move its cost to
 * another period; any other item by its own date.
 */
function budgetDated(db, item) {
  if (!item.move_id || !GENERATED_CATEGORIES.includes(item.category)) return item;
  const date = readStoredField(db, 'account.move', item.move_id, 'date') || readStoredField(db, 'account.move', item.move_id, 'invoice_date');
  return date && date !== item.date ? { ...item, date } : item;
}

/** Report budget line planned, actual, committed, variance and achievement on one [from, to] period basis. */
export function budgetReport(db, budgetId, atDate = today(), { period = {}, company_id: selectedCompanyId = null, analyticAccountIds = null } = {}) {
  const budget = read(db, 'account.budget', budgetId);
  if (!budget) throw new Error('Budget not found');
  const companyError = budgetCompanyError(db, budget, selectedCompanyId);
  if (companyError) throw new Error(companyError);
  const companyId = budget.company_id ?? selectedCompanyId;
  const companyCurrency = companyCurrencyRecord(db, companyId);
  const start = day(budget.date_from);
  const end = day(budget.date_to);
  if (end < start) throw new Error('Budget end date must be on or after its start date');
  const filterAnalyticIds = analyticAccountIds;
  // Moves and the stock bill costs are read once for every line of this report.
  const facts = postingFacts(db);
  const lines = (budget.lines ?? []).filter((line) => {
    if (!filterAnalyticIds?.length) return true;
    return line.analytic_account_id && filterAnalyticIds.includes(line.analytic_account_id);
  });
  return lines.map((line) => {
    const rawPlanned = Number(line.planned) || 0;
    const lineStart = line.date_from ? day(line.date_from) : start;
    const lineEnd = line.date_to ? day(line.date_to) : end;
    if (lineEnd < lineStart) throw new Error('Budget end date must be on or after its start date');
    const from = [budget.date_from, line.date_from, period.from].filter(Boolean).sort().at(-1);
    const to = [budget.date_to, line.date_to, period.to].filter(Boolean).sort()[0];
    const fromDay = day(from);
    const toDay = day(to);
    const lineDays = lineEnd - lineStart + 1;
    const periodDays = Math.max(0, toDay - fromDay + 1);
    const periodFraction = Math.min(1, periodDays / lineDays);
    const elapsedFraction = periodDays ? Math.min(1, Math.max(0, (day(atDate) - fromDay + 1) / periodDays)) : 0;
    const targetAccount = line.account_id ? read(db, 'account.account', line.account_id) : null;
    if (line.account_id && !targetAccount) throw new Error('Budget account not found');
    // Codes are read in the budget's company, so switching the active company never changes a report.
    const accepts = (accountId) => accountId != null && (!targetAccount || accountId === targetAccount.id)
      && (!line.general_account || accountCodeIn(db, accountId, companyId).startsWith(line.general_account));
    // Items of the project up to the period end (the cost of sales hand-off looks back); the period's own items count.
    const projectItems = line.analytic_account_id
      ? analyticActualLines(db, { company_id: companyId, account_id: line.analytic_account_id, posted_only: true })
        .map((item) => budgetDated(db, item)).filter((item) => item.date <= to) : [];
    const periodItems = projectItems.filter((item) => item.date >= from);
    const counted = projectItems.filter((item) => accepts(analyticItemGeneralAccount(db, item)) && isProfitLossAnalyticItem(db, item));
    // Billed stock (Mizan rule) comes from the posted bills themselves, never from their analytic items; bill lines
    // posted before billed stock was marked are listed, not counted (unresolved_stock_lines).
    const billed = line.analytic_account_id ? facts.billedStock(companyId) : { costs: [], unresolved: [] };
    const stockRows = line.analytic_account_id ? budgetStockRows(billed.costs, line.analytic_account_id, accepts, to, companyCurrency) : [];
    const unresolved_stock_lines = line.analytic_account_id
      ? budgetStockRows(billed.unresolved, line.analytic_account_id, accepts, to, companyCurrency).filter((row) => row.date >= from) : [];
    // A migrated item with an unresolved financial account cannot be classified: it is reported under each line whose
    // account or prefix one of its possible accounts, or its upgrade code, could meet (incomplete_lines).
    const targetCode = targetAccount ? accountCodeIn(db, targetAccount.id, companyId) : null;
    const couldMatch = (item) => legacySourceAccounts(db, item).some(accepts)
      || ((!targetAccount || item.legacy_general_account === targetCode)
        && (!line.general_account || String(item.legacy_general_account).startsWith(line.general_account)));
    const incomplete_lines = periodItems.filter((item) => unresolvedLegacyAnalyticItem(db, item) && couldMatch(item));
    const analytic_lines = line.analytic_account_id
      ? [...counted.filter((item) => item.date >= from), ...stockRows.filter((row) => row.date >= from),
        ...goodsCostHandOff(db, stockRows, counted, from, companyCurrency, facts)]
      : (line.account_id || line.general_account)
        ? journalItems(db, { from, to, company_id: companyId })
            .filter((item) => !item.is_closing
              && (!line.account_id || item.account_id === line.account_id)
              && (!line.general_account || accountCodeIn(db, item.account_id, companyId).startsWith(line.general_account)))
            .map((item, idx) => ({
              id: `${item.move_id}-${idx}`,
              name: item.name || item.move_name,
              date: item.date,
              move_id: item.move_id,
              account_id: null,
              general_account: accountCodeIn(db, item.account_id, companyId),
              amount: roundCurrency((Number(item.credit) || 0) - (Number(item.debit) || 0), companyCurrency),
              company_id: companyId,
            }))
            .filter((item) => item.amount !== 0)
        : [];
    const practical = roundCurrency(analytic_lines.reduce((sum, item) => sum + (Number(item.amount) || 0), 0), companyCurrency);
    const commitment_lines = line.analytic_account_id || line.account_id || line.general_account
      ? budgetCommitmentLines(db, line, { from, to, company_id: companyId }) : [];
    const committed = roundCurrency(commitment_lines.reduce((sum, item) => sum + item.amount, 0), companyCurrency);
    const budgetSign = budget.budget_type === 'expense' ? -1 : 1;
    const metrics = budgetLineMetrics(rawPlanned, practical, committed, budgetSign, periodFraction, elapsedFraction, companyCurrency);
    return { ...line, ...metrics, analytic_lines, commitment_lines, incomplete_lines, unresolved_stock_lines };
  });
}

/**
 * Budget columns for the Profit and Loss report.
 *
 * Every budget line contributes its planned amount for the period to the account it targets: the line's
 * own account, or the accounts whose code starts with its general account prefix (split evenly between
 * them). Only accounts the Profit and Loss of the budget's own company can show receive a share: another
 * company, another account type or an archived account without activity is never part of the report.
 * The planned total always stays equal to the budget's planned amount for the period.
 */
export function profitAndLossBudgetColumns(db, { budgetIds = [], period = {}, company_id = null, analyticAccountIds = null, atDate = today() } = {}) {
  const accounts = search(db, 'account.account', { includeArchived: true });
  return budgetIds.map((budgetId) => {
    const budget = read(db, 'account.budget', budgetId);
    const budgetCompanyId = budget?.company_id ?? company_id ?? 1;
    try {
      const entries = budgetReport(db, budgetId, atDate, { period, company_id: budgetCompanyId, analyticAccountIds });
      const reportingCompanyId = company_id ?? budgetCompanyId;
      const budgetCurrency = companyCurrencyRecord(db, budgetCompanyId);
      const reportingCurrency = companyCurrencyRecord(db, reportingCompanyId);
      const rateDate = period.to ?? atDate;
      const rate = budgetCurrency.id === reportingCurrency.id
        ? 1
        : conversionRate(db, budgetCurrency.id, reportingCurrency.id, rateDate, reportingCompanyId);
      if (rate == null) {
        throw new Error(`Configure an exchange rate for ${budgetCurrency.name} and ${reportingCurrency.name} on or before ${rateDate}`);
      }
      const convertAmount = (val) => (rate === 1 ? round(val) : roundCurrency((Number(val) || 0) * rate, reportingCurrency));
      const byAccount = new Map();
      let unmatched = 0;
      // An account can join the report when it is active or when it still carries activity.
      const activeAccountIds = new Set(journalItems(db, { from: period.from, to: period.to, company_id: budgetCompanyId }).map((item) => item.account_id));
      const eligible = (account) => Boolean(account)
        && (account.company_id ?? 1) === budgetCompanyId
        && isIncomeOrExpenseAccount(account)
        && (account.active !== false || activeAccountIds.has(account.id));
      for (const entry of entries) {
        const amount = Number(entry.planned) || 0;
        if (!amount) continue;
        if (entry.account_id) {
          const account = read(db, 'account.account', entry.account_id);
          if (!eligible(account)) {
            unmatched = round(unmatched + amount);
            continue;
          }
          byAccount.set(entry.account_id, round((byAccount.get(entry.account_id) ?? 0) + amount));
          continue;
        }
        if (entry.general_account) {
          const matching = accounts.filter((account) => String(account.code ?? '').startsWith(entry.general_account)).filter(eligible);
          if (matching.length) {
            const share = round(amount / matching.length);
            matching.forEach((account, index) => {
              const part = index === matching.length - 1 ? round(amount - share * (matching.length - 1)) : share;
              byAccount.set(account.id, round((byAccount.get(account.id) ?? 0) + part));
            });
            continue;
          }
        }
        unmatched = round(unmatched + amount);
      }
      if (rate !== 1) {
        for (const [accId, val] of byAccount) byAccount.set(accId, convertAmount(val));
      }
      const planned = entries.reduce((sum, entry) => sum + (Number(entry.planned) || 0), 0);
      return {
        id: budgetId,
        name: budget?.name ?? '',
        companyId: budgetCompanyId,
        planned: convertAmount(planned),
        byAccount,
        unmatched: convertAmount(unmatched),
        error: null,
      };
    } catch (error) {
      // A broken budget is reported on its own column: the report itself stays readable.
      return {
        id: budgetId,
        name: budget?.name ?? '',
        companyId: budgetCompanyId,
        planned: 0,
        byAccount: new Map(),
        unmatched: 0,
        error: error?.message || 'Could not compute the budget',
      };
    }
  });
}

/** Filter budget records for reporting (excluding cancelled, and drafts unless includeDraft is true). */
export function filterReportBudgets(db, { companyId = null, companyIds = null, from = null, to = null, budgetId = null, includeDraft = false } = {}) {
  const targetCompanyId = companyId && companyId !== 'all' ? Number(companyId) : null;
  const targetCompanyIds = Array.isArray(companyIds) ? companyIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : null;
  const targetBudgetId = budgetId ? Number(budgetId) : null;
  return search(db, 'account.budget').filter((b) => {
    if (b.state === 'cancel') return false;
    if (!includeDraft && b.state === 'draft') return false;
    if (targetBudgetId && b.id !== targetBudgetId) return false;
    if (targetCompanyId && b.company_id && b.company_id !== targetCompanyId) return false;
    if (targetCompanyIds?.length && b.company_id && !targetCompanyIds.includes(b.company_id)) return false;
    if (from && b.date_to && b.date_to < from) return false;
    if (to && b.date_from && b.date_from > to) return false;
    return true;
  });
}

/** Group computed budget entries by analytic_account_id, account_id, or company_id with per-period totals when currencies match. */
export function groupBudgetReportEntries(db, entries, groupBy) {
  if (!groupBy) return [];
  const groups = new Map();
  const resolveGroup = (entry) => {
    if (groupBy === 'company_id') {
      const id = entry.budget.company_id ?? null;
      return { key: `company:${id ?? 'none'}`, id, label: entry.company?.name || 'Undefined' };
    }
    if (groupBy === 'analytic_account_id') {
      const id = entry.line.analytic_account_id ?? null;
      const analytic = id ? read(db, 'account.analytic.account', id) : null;
      return { key: `analytic:${id ?? 'none'}`, id, label: analytic?.name || 'Undefined' };
    }
    if (groupBy === 'account_id') {
      const id = entry.line.account_id ?? null;
      const acc = id ? read(db, 'account.account', id) : null;
      const label = acc ? `${acc.code} ${acc.name}` : (entry.line.general_account || 'Undefined');
      const key = id ? `acc:${id}` : (entry.line.general_account ? `prefix:${entry.line.general_account}` : 'acc:none');
      return { key, id, label };
    }
    return { key: 'all', id: null, label: 'Undefined' };
  };

  for (const entry of entries) {
    const info = resolveGroup(entry);
    if (!groups.has(info.key)) groups.set(info.key, { ...info, items: [] });
    groups.get(info.key).items.push(entry);
  }

  return [...groups.values()]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((group) => {
      const currencies = new Set(group.items.map((item) => item.currency?.id ?? null));
      const sharedCurrency = currencies.size === 1 && !currencies.has(null) ? group.items[0].currency : null;
      const periodCount = Math.max(0, ...group.items.map((item) => item.periodLines.length));
      const periodTotals = sharedCurrency
        ? Array.from({ length: periodCount }, (_, pIdx) => {
            const valid = group.items.map((item) => item.periodLines[pIdx]).filter((pl) => pl && !pl.error && pl.line);
            if (valid.length !== group.items.length) return null;
            const planned = roundCurrency(valid.reduce((s, pl) => s + (pl.line.planned_amount ?? pl.line.planned ?? 0), 0), sharedCurrency);
            const achieved = roundCurrency(valid.reduce((s, pl) => s + (pl.line.achieved_amount ?? 0), 0), sharedCurrency);
            const committed = roundCurrency(valid.reduce((s, pl) => s + (pl.line.committed_amount ?? 0), 0), sharedCurrency);
            const variance = roundCurrency(achieved - planned, sharedCurrency);
            const achievement = planned ? round((achieved / planned) * 100) : 0;
            return { planned, achieved, committed, variance, achievement };
          })
        : null;
      return { ...group, currency: sharedCurrency, periodTotals };
    });
}

const transition = (label, from, state) => ({
  label, primary: ['confirmed', 'validated'].includes(state), when: (r) => from.includes(r.state),
  run: (db, r) => {
    const current = read(db, 'account.budget', r.id);
    if (!current || !from.includes(current.state)) throw new Error(`Cannot ${label.toLowerCase()} this budget in its current state`);
    if (state === 'confirmed' || state === 'validated') budgetReport(db, r.id);
    return { db: write(db, 'account.budget', r.id, { state }) };
  },
});

const rawPlans = (db) => db?.records?.['account.analytic.plan'] ?? [];
const planHierarchyCache = new WeakMap();
const accountPlanCache = new WeakMap();
const planIndexCache = new WeakMap();

function getPlanHierarchy(plans) {
  let cached = planHierarchyCache.get(plans);
  if (cached && cached.len === plans.length) return cached;

  const rawPlans = new Map();
  const childrenMap = new Map();
  for (const p of plans) {
    rawPlans.set(p.id, p);
    if (p.parent_id != null) {
      let list = childrenMap.get(p.parent_id);
      if (!list) {
        list = [];
        childrenMap.set(p.parent_id, list);
      }
      list.push(p.id);
    }
  }

  const roots = new Map();
  function getRoot(planId) {
    if (roots.has(planId)) return roots.get(planId);
    const p = rawPlans.get(planId);
    if (!p) return null;
    if (!p.parent_id) {
      roots.set(planId, p.id);
      return p.id;
    }
    const seen = new Set([planId]);
    let cur = p;
    while (cur?.parent_id) {
      if (seen.has(cur.parent_id)) break;
      seen.add(cur.parent_id);
      const parent = rawPlans.get(cur.parent_id);
      if (!parent) break;
      cur = parent;
    }
    const rootId = cur?.id ?? p.id;
    roots.set(planId, rootId);
    return rootId;
  }

  for (const p of plans) getRoot(p.id);
  cached = { len: plans.length, rawPlans, childrenMap, roots };
  planHierarchyCache.set(plans, cached);
  return cached;
}

function accountPlanMap(db) {
  const accounts = db?.records?.['account.analytic.account'];
  if (!accounts?.length) return null;
  let cached = accountPlanCache.get(accounts);
  if (!cached || cached.len !== accounts.length) {
    const map = new Map();
    for (const a of accounts) {
      if (a?.id != null) map.set(a.id, a.plan_id ?? null);
    }
    cached = { len: accounts.length, map };
    accountPlanCache.set(accounts, cached);
  }
  return cached.map;
}

function getPlanIndex(db) {
  if (!db?.records) {
    return {
      rawPlans: new Map(),
      childrenMap: new Map(),
      counts: new Map(),
      roots: new Map(),
    };
  }
  const plans = db.records['account.analytic.plan'] ?? [];
  const accounts = db.records['account.analytic.account'] ?? [];
  let cached = planIndexCache.get(db.records);
  if (cached && cached.plans === plans && cached.accounts === accounts && cached.planLen === plans.length && cached.accountLen === accounts.length) {
    return cached;
  }

  const { rawPlans, childrenMap, roots } = getPlanHierarchy(plans);

  const directCounts = new Map();
  for (const a of accounts) {
    if (a.active !== false && a.plan_id != null) {
      directCounts.set(a.plan_id, (directCounts.get(a.plan_id) ?? 0) + 1);
    }
  }

  const counts = new Map();
  const visiting = new Set();
  function getCount(planId) {
    if (counts.has(planId)) return counts.get(planId);
    if (visiting.has(planId)) return 0;
    visiting.add(planId);
    let total = directCounts.get(planId) ?? 0;
    const children = childrenMap.get(planId);
    if (children) {
      for (const childId of children) {
        total += getCount(childId);
      }
    }
    visiting.delete(planId);
    counts.set(planId, total);
    return total;
  }

  for (const p of plans) getCount(p.id);

  const index = { plans, accounts, planLen: plans.length, accountLen: accounts.length, rawPlans, childrenMap, counts, roots };
  planIndexCache.set(db.records, index);
  return index;
}

export function rawPlanMap(db) {
  return getPlanIndex(db).rawPlans;
}

export function rootPlanMap(db) {
  return getPlanIndex(db).roots;
}

const rawPlan = (db, id) => getPlanIndex(db).rawPlans.get(id) ?? rawPlans(db).find((p) => p.id === id);

/** Return a plan's id together with all descendant subplan ids. */
export function planSubtreeIds(db, rootId) {
  if (!rootId) return [];
  const childrenMap = getPlanIndex(db).childrenMap;
  const out = [rootId];
  const seen = new Set(out);
  for (let i = 0; i < out.length; i += 1) {
    const pid = out[i];
    const children = childrenMap.get(pid);
    if (children) {
      for (const cid of children) {
        if (!seen.has(cid)) {
          seen.add(cid);
          out.push(cid);
        }
      }
    }
  }
  return out;
}

/** Complete hierarchical name for a plan (e.g. "Parent / Child"). */
export function completePlanName(db, plan) {
  if (!plan?.name) return '';
  if (!plan.parent_id || !db) return plan.name;
  const names = [plan.name];
  const seen = new Set([plan.id]);
  let curId = plan.parent_id;
  while (curId) {
    if (seen.has(curId)) break;
    seen.add(curId);
    const parent = rawPlan(db, curId);
    if (!parent?.name) break;
    names.unshift(parent.name);
    curId = parent.parent_id;
  }
  return names.join(' / ');
}

const sharedCompany = (id) => id == null || id === false || id === '';

export const activeRootPlans = (db) => (db?.records?.['account.analytic.plan'] ?? [])
  .filter((p) => p.active !== false && !p.parent_id && (!p.company_id || p.company_id === currentCompany(db)));

/** Resolve the root analytic plan id for an analytic line via indexed account and plan maps. */
export function analyticLineRootPlanId(r, db) {
  if (!db?.records) return null;
  const accountId = r?.account_id ?? Object.values(r?.plan_accounts ?? {})[0];
  const planId = accountPlanMap(db)?.get(accountId);
  if (planId == null) return null;
  return getPlanHierarchy(db.records['account.analytic.plan'] ?? []).roots.get(planId) ?? null;
}

/**
 * Build root-plan filter descriptors for Analytic Items.
 * Active root plans of allowed companies and shared plans are offered in the menu; any already-saved
 * archived, inactive, disallowed, or deleted `analytic-plan-<id>` filters remain hidden predicates so
 * they still restrict the list.
 */
export function analyticPlanFilters(db, activeFilterIds = []) {
  const allowed = new Set(db?.settings?.allowed_company_ids ?? [db ? currentCompany(db) : 1]);
  const isAllowedPlan = (p) => sharedCompany(p.company_id) || allowed.has(p.company_id);
  const active = (db?.records?.['account.analytic.plan'] ?? [])
    .filter((p) => p.active !== false && !p.parent_id && isAllowedPlan(p));
  const seen = new Set(active.map((p) => p.id));
  const out = active.map((p) => ({
    id: `analytic-plan-${p.id}`,
    label: p.name,
    fn: (r, data) => Boolean(r.plan_accounts?.[p.id]) || analyticLineRootPlanId(r, data) === p.id,
  }));
  for (const account of db?.records?.['account.analytic.account'] ?? []) {
    const root = analyticRootPlanId(db, account);
    const plan = active.find((item) => item.id === root);
    if (!plan || account.active === false || !isAllowedPlan(account)) continue;
    const id = `analytic-plan-account-${root}-${account.id}`;
    seen.add(id);
    out.push({ id, label: `${plan.name}: ${account.name}`, fn: (line, data) => analyticPlanField(data, `analytic_plan_${root}`)?.compute(line, data) === account.id });
  }
  const plans = getPlanHierarchy(db?.records?.['account.analytic.plan'] ?? []).rawPlans;
  for (const id of activeFilterIds) {
    const accountMatch = /^analytic-plan-account-(\d+)-(\d+)$/.exec(id);
    if (accountMatch) {
      if (!seen.has(id)) out.push({ id, label: 'Deleted Analytic Plan', hidden: true, fn: () => false });
      continue;
    }
    const match = /^analytic-plan-(\d+)$/.exec(id);
    if (!match) continue;
    const planId = Number(match[1]);
    if (seen.has(planId)) continue;
    seen.add(planId);
    const plan = plans.get(planId);
    out.push(plan && isAllowedPlan(plan)
      ? { id, label: plan.name, hidden: true, fn: (r, data) => Boolean(r.plan_accounts?.[planId]) || analyticLineRootPlanId(r, data) === planId }
      : { id, label: 'Deleted Analytic Plan', hidden: true, fn: () => false });
  }
  return out;
}

/** Return the id of the topmost ancestor plan in the hierarchy. */
export function rootPlanId(db, plan) {
  if (!plan?.id) return null;
  if (!plan.parent_id || !db) return plan.id;
  const roots = getPlanIndex(db).roots;
  if (roots.has(plan.id)) return roots.get(plan.id);
  const seen = new Set([plan.id]);
  let cur = plan;
  while (cur?.parent_id) {
    if (seen.has(cur.parent_id)) break;
    seen.add(cur.parent_id);
    const parent = rawPlan(db, cur.parent_id);
    if (!parent) break;
    cur = parent;
  }
  return cur?.id ?? plan.id;
}

/** Return the topmost ancestor plan record in the hierarchy. */
export function rootPlan(db, plan) {
  const id = rootPlanId(db, plan);
  return id ? read(db, 'account.analytic.plan', id) : null;
}

/** Whether a plan is a root plan (has no parent plan). */
export const isRootPlan = (plan) => !plan?.parent_id;

/** All root plans in sequence order. */
export function rootAnalyticPlans(db) {
  if (!db) return [];
  return (search(db, 'account.analytic.plan', { includeArchived: true }) ?? [])
    .filter(isRootPlan)
    .sort((a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || a.id - b.id);
}

/** Total number of analytic accounts under a plan and its subplans. */
export function planAccountCount(db, plan) {
  if (!db || !plan?.id) return 0;
  const index = getPlanIndex(db);
  if (index.counts.has(plan.id)) return index.counts.get(plan.id);
  const planIds = new Set(planSubtreeIds(db, plan.id));
  const accounts = db.records?.['account.analytic.account'] ?? [];
  return accounts.filter((a) => a.active !== false && planIds.has(a.plan_id)).length;
}

/** Validate that a plan does not reference itself as an ancestor. */
export function planHierarchyError(db, plan) {
  if (!plan?.parent_id || !plan.id) return null;
  const seen = new Set([plan.id]);
  let cur = plan.parent_id;
  while (cur) {
    if (seen.has(cur)) return 'A plan cannot be its own ancestor';
    seen.add(cur);
    cur = rawPlan(db, cur)?.parent_id ?? null;
  }
  return null;
}

/** Reject distribution models whose analytic accounts belong to a different company than the model. */
export function distributionModelCompanyError(db, record) {
  if (!record?.company_id || !record.analytic_distribution || typeof record.analytic_distribution !== 'object' || Array.isArray(record.analytic_distribution)) {
    return null;
  }
  for (const key of Object.keys(record.analytic_distribution)) {
    let ids;
    try { ids = distributionKeyAccounts(key); } catch (e) { return e.message; }
    for (const id of ids) {
      const account = read(db, 'account.analytic.account', id);
      if (account?.company_id && account.company_id !== record.company_id) {
        return 'Analytic accounts in the distribution must belong to the model company';
      }
    }
  }
  return null;
}

const analyticStat = (db, rec, key) => (db && rec?.id ? analyticBalance(db, rec.id)[key] : 0);

// The analytic item as stored (the form's record may already hold an unsaved account choice).
const storedAnalyticLine = (db, r) => (db && r?.id != null ? (db.records?.['account.analytic.line'] ?? []).find((line) => line.id === r.id) : null) ?? r;
const legacyCorrectable = (db, r) => {
  const stored = storedAnalyticLine(db, r);
  return Boolean(stored?.move_id && stored.legacy_general_account) && stored.general_account == null;
};

export const analyticPlusModels = {
  'account.analytic.plan': {
    label: 'Analytic Plans',
    fields: {
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      name: { type: 'char', label: 'Name', required: true },
      parent_id: {
        type: 'many2one', relation: 'account.analytic.plan', label: 'Parent Plan',
        domain: (r, rec) => !rec?.id || r.id !== rec.id,
      },
      default_applicability: {
        type: 'selection', label: 'Default Applicability',
        options: [['optional', 'Optional'], ['mandatory', 'Mandatory'], ['unavailable', 'Unavailable']],
        required: (r) => !r?.parent_id,
        hideWhen: (r) => Boolean(r?.parent_id),
      },
      color: { type: 'integer', label: 'Color' },
      description: { type: 'text', label: 'Description' },
      complete_name: {
        type: 'char', label: 'Complete Name', readonly: true,
        compute: (r, db) => completePlanName(db, r),
      },
      children_ids: {
        type: 'many2many', relation: 'account.analytic.plan', label: 'Subplans', readonly: true,
        compute: (r, db) => (db ? (getPlanIndex(db).childrenMap.get(r?.id) ?? []) : (r?.children_ids ?? [])),
      },
      root_plan_id: {
        type: 'many2one', relation: 'account.analytic.plan', label: 'Root Plan', readonly: true,
        compute: (r, db) => rootPlanId(db, r),
      },
      account_count: {
        type: 'integer', label: 'Analytic Accounts', readonly: true,
        compute: (r, db) => (db?.records?.['account.analytic.account'] ?? []).filter((a) => a.active !== false && a.plan_id === r.id).length,
      },
      all_account_count: {
        type: 'integer', label: 'All Analytic Accounts', readonly: true,
        compute: (r, db) => planAccountCount(db, r),
      },
      applicability_ids: {
        type: 'one2many',
        label: 'Applicability',
        fields: {
          business_domain: { type: 'selection', label: 'Domain', options: [['general', 'General'], ['invoice', 'Invoice'], ['bill', 'Bill']] },
          company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true, placeholder: 'Visible to all' },
          applicability: { type: 'selection', label: 'Applicability', options: [['optional', 'Optional'], ['mandatory', 'Mandatory'], ['unavailable', 'Unavailable']], required: true },
          account_prefix: { type: 'char', label: 'Accounts Prefix' },
          product_categ_id: { type: 'many2one', relation: 'product.category', label: 'Product Category' },
        },
        newLine: () => ({ business_domain: null, account_prefix: '', product_categ_id: null, applicability: 'mandatory', company_id: null }),
      },
    },
    defaults: () => ({ default_applicability: 'optional', color: 0, description: '', applicability_ids: [] }),
    createDefaults: (db) => ({ sequence: nextSequence(db, 'account.analytic.plan') }),
    onCreate: (db, rec) => {
      if (db.settings?.analytic_project_plan_id) return db;
      const existing = projectPlanId({ ...db, records: { ...db.records, 'account.analytic.plan': (db.records['account.analytic.plan'] ?? []).filter((p) => p.id !== rec.id) } });
      const id = existing ?? (!rec.parent_id ? rec.id : null);
      return id ? { ...db, settings: { ...db.settings, analytic_project_plan_id: id } } : db;
    },
    prepareWrite: (db, vals, before) => {
      let nextDb = db;
      if (!nextDb.settings?.analytic_project_plan_id) {
        const pid = projectPlanId(nextDb);
        if (pid) nextDb = { ...nextDb, settings: { ...nextDb.settings, analytic_project_plan_id: pid } };
      }
      if (!Object.hasOwn(vals, 'parent_id') || vals.parent_id === before.parent_id) return { db: nextDb, vals };
      const proposed = { ...nextDb, records: { ...nextDb.records, 'account.analytic.plan': (nextDb.records['account.analytic.plan'] ?? []).map((p) => p.id === before.id ? { ...p, ...vals } : p) } };
      return { db: reclassifyAnalyticLines(nextDb, proposed), vals };
    },
    guard: (db, before, after, ctx) => {
      const base = ctx?.originalDb ?? db;
      const targetDb = ctx?.settings?.analytic_project_plan_id && !projectPlanSettingError(base, ctx.settings.analytic_project_plan_id)
        ? { ...base, settings: { ...base.settings, analytic_project_plan_id: ctx.settings.analytic_project_plan_id } }
        : base;
      const error = planHierarchyError(db, after)
        ?? (after.id === projectPlanId(targetDb) && after.parent_id ? 'The Project analytic plan must remain a root plan' : null);
      if (error || !before || before.parent_id === after.parent_id) return error;
      const proposed = { ...db, records: { ...db.records, 'account.analytic.plan': (db.records['account.analytic.plan'] ?? []).map((p) => p.id === after.id ? after : p) } };
      try { reclassifyAnalyticLines(db, proposed, true); } catch (e) { return e.message; }
      return null;
    },
    protectDelete: (db, plan) => plan.id === projectPlanId(db) ? 'The Project analytic plan must remain a root plan' : null,
    sort: (a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || a.id - b.id,
    views: ['list', 'kanban'],
    list: ['sequence', 'name', 'default_applicability', 'color'],
    listLabels: { name: 'Analytic Plans' },
    kanban: { title: 'name', lines: ['parent_id', 'default_applicability'] },
    form: {
      title: 'name',
      smart: [
        { label: 'Subplans', model: 'account.analytic.plan', field: 'parent_id', target: 'accounting/analytic-plans' },
        { label: 'Analytic Accounts', model: 'account.analytic.account', field: 'plan_id', ids: (db, rec) => planSubtreeIds(db, rec.id), target: 'accounting/analytic' },
      ],
      groups: [['parent_id', 'default_applicability', 'color', 'description']],
      tabs: [{ label: 'Applicability', when: (r) => !r?.parent_id, fields: ['applicability_ids'] }],
      chatter: true,
    },
  },
  'account.analytic.account': {
    ...accountModel,
    prepareWrite: (db, vals, before) => {
      if (!Object.hasOwn(vals, 'plan_id') || vals.plan_id === before.plan_id) return { db, vals };
      const proposed = { ...db, records: { ...db.records, 'account.analytic.account': (db.records['account.analytic.account'] ?? []).map((a) => a.id === before.id ? { ...a, ...vals } : a) } };
      return { db: reclassifyAnalyticLines(db, proposed), vals };
    },
    guard: (db, before, after) => {
      if (!before || before.plan_id === after.plan_id) return null;
      const proposed = { ...db, records: { ...db.records, 'account.analytic.account': (db.records['account.analytic.account'] ?? []).map((a) => a.id === after.id ? after : a) } };
      try { reclassifyAnalyticLines(db, proposed, true); } catch (e) { return e.message; }
      return null;
    },
    fields: {
      ...accountModel.fields,
      name: { ...accountModel.fields.name, placeholder: 'e.g. Project XYZ' },
      plan_id: { type: 'many2one', relation: 'account.analytic.plan', label: 'Analytic Plan', required: true },
      color: { type: 'integer', label: 'Color', optional: 'hide' },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Customer' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true, placeholder: 'Visible to all' },
      currency_id: {
        type: 'many2one', relation: 'res.currency', label: 'Currency', readonly: true,
        hideWhen: (_r, db) => !hasMultiCurrency(db),
        compute: (r, db) => (db ? findCompanyCurrencyRecord(db, r?.company_id ?? currentCompany(db))?.id ?? null : r?.currency_id ?? null),
      },
      active: { type: 'boolean', label: 'Active' },
      debit: { type: 'monetary', label: 'Debit', readonly: true, compute: (r, db) => analyticStat(db, r, 'debit') },
      credit: { type: 'monetary', label: 'Credit', readonly: true, compute: (r, db) => analyticStat(db, r, 'credit') },
      balance: { ...accountModel.fields.balance, compute: (r, db) => analyticStat(db, r, 'balance') },
    },
    defaults: () => ({ ...accountModel.defaults(), active: true, color: 0 }),
    views: ['list', 'kanban'],
    list: ['name', 'code', 'partner_id', 'plan_id', 'company_id', 'balance'],
    listLabels: { name: 'Name' },
    listDecoration: (r) => (r.active === false ? 'muted' : ''),
    searchFields: ['name', 'code', 'partner_id'],
    groupBys: ['partner_id'],
    groupByLabels: { partner_id: 'Associated Partner' },
    form: {
      ...accountModel.form,
      titleLabel: true,
      groups: [['partner_id', 'code'], ['plan_id', 'company_id', 'currency_id']],
      smart: [{ label: 'Gross Margin', valueField: 'balance', target: (r) => `accounting/analytic-items?view=list&rel=account_id:${r.id}` }],
    },
  },
  'account.analytic.line': {
    ...timesheetModel,
    guard: (db, before, after) => timesheetModel.guard?.(db, before, after) || analyticLinePlanAccountsError(db, after) || analyticLineMoveIndexError(db, after)
      || analyticLinePostingLinkError(db, before, after) || legacyGeneralAccountError(db, before, after),
    prepareCreate: (db, vals) => {
      if (!vals.account_id || Object.hasOwn(vals, 'plan_accounts')) return { db, vals };
      const account = read(db, 'account.analytic.account', vals.account_id);
      const root = analyticRootPlanId(db, account);
      return { db, vals: root ? { ...vals, account_id: root === projectPlanId(db) ? vals.account_id : null, plan_accounts: { [root]: vals.account_id } } : vals };
    },
    prepareWrite: (db, vals, before) => {
      if (!Object.hasOwn(vals, 'account_id') || Object.hasOwn(vals, 'plan_accounts') || !before.plan_accounts) return { db, vals };
      const slots = Object.fromEntries(Object.entries(before.plan_accounts).filter(([, id]) => id !== before.account_id));
      if (vals.account_id) {
        const account = read(db, 'account.analytic.account', vals.account_id);
        const root = analyticRootPlanId(db, account);
        if (root) slots[root] = vals.account_id;
      }
      return { db, vals: { ...vals, account_id: slots[projectPlanId(db)] ?? null, plan_accounts: slots } };
    },
    fields: {
      ...timesheetModel.fields,
      amount: { type: 'monetary', label: 'Amount' },
      plan_accounts: { type: 'json', label: 'Analytic Accounts', hidden: true },
      account_id: { type: 'many2one', relation: 'account.analytic.account', label: 'Analytic Account' },
      plan_id: { type: 'many2one', relation: 'account.analytic.plan', label: 'Analytic Plan', readonly: true, compute: (r, db) => analyticLineRootPlanId(r, db) },
      // Generated items keep their journal item's account. A migrated item whose legacy code was not matched, while it has
      // no account (as stored), can be given one, once, from the accounts its journal items offer, archived ones included
      // (legacySourceAccounts, legacyGeneralAccountError); then it is read-only like the others.
      general_account: {
        type: 'many2one', relation: 'account.account', label: 'General Account',
        readonly: (r, db) => !!r?.move_id && !legacyCorrectable(db, r),
        candidates: (r, db) => (legacyCorrectable(db, r) ? legacySourceAccounts(db, storedAnalyticLine(db, r)).map((id) => read(db, 'account.account', id)).filter(Boolean) : null),
      },
      legacy_general_account: { type: 'char', label: 'General Account Code', readonly: true, hideWhen: (r) => !r.legacy_general_account },
      move_id: { type: 'many2one', relation: 'account.move', label: 'Invoice / Bill' },
      move_line_index: { type: 'integer', label: 'Journal Item Index', hidden: true },
      ref: { type: 'char', label: 'Reference' },
      product_uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Unit of Measure' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Partner' },
      product_id: { type: 'many2one', relation: 'product', label: 'Product' },
      category: { type: 'selection', label: 'Category', options: [['invoice', 'Invoice'], ['vendor_bill', 'Vendor Bill'], ['journal_entry', 'Journal Entry'], ['timesheet', 'Timesheet'], ['other', 'Other']] },
    },
    defaults: () => ({ ...timesheetModel.defaults(), amount: 0, category: 'timesheet' }),
    form: { ...timesheetModel.form, groups: [...timesheetModel.form.groups, ['account_id', 'amount', 'category'], ['general_account', 'move_id', 'partner_id', 'product_id']] },
  },
  'account.budget': {
    ...budgetModel,
    prepareCreate: (db, vals) => ({ db, vals: { company_id: currentCompany(db), ...vals } }),
    guard: (db, before, budget) => budgetCompanyError(db, budget),
    fields: {
      ...budgetModel.fields,
      lines: { ...budgetModel.fields.lines, fields: { ...budgetModel.fields.lines.fields, account_id: { type: 'many2one', relation: 'account.account', label: 'Account' }, date_from: { type: 'date', label: 'Start Date' }, date_to: { type: 'date', label: 'End Date' }, general_account: { type: 'char', label: 'General Account Prefix' } } },
      state: { ...budgetModel.fields.state, options: [['draft', 'Draft'], ['confirmed', 'Confirmed'], ['validated', 'Validated'], ['done', 'Done'], ['cancel', 'Cancelled']] },
    },
    form: {
      ...budgetModel.form, statusbarClickable: false, lockedWhen: (r) => r.state !== 'draft',
      unlockedFields: (r, db) => {
        const stored = r?.id && db ? (db.records?.['account.budget'] ?? []).find((b) => b.id === r.id) : null;
        return isCompanylessBudget(db, stored ?? r) ? ['company_id'] : [];
      },
      buttons: [
        transition('Confirm', ['draft'], 'confirmed'), transition('Approve', ['confirmed'], 'validated'),
        transition('Done', ['validated'], 'done'), transition('Cancel', ['draft', 'confirmed', 'validated'], 'cancel'),
        transition('Reset to Draft', ['confirmed', 'validated', 'done', 'cancel'], 'draft'), ...budgetModel.form.buttons,
      ],
    },
  },
  'account.analytic.distribution.model': {
    label: 'Analytic Distribution Models',
    fields: {
      analytic_distribution: { type: 'distribution', label: 'Analytic Distribution', required: true },
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      partner_id: {
        type: 'many2one',
        relation: 'res.partner',
        label: 'Partner',
        help: 'Select a partner for which the analytic distribution will be used (e.g. create new customer invoice or Sales order if we select this partner, it will automatically take this as an analytic account)',
      },
      partner_category_id: {
        type: 'many2one',
        relation: 'res.partner.category',
        label: 'Partner Category',
        help: 'Select a partner category for which the analytic distribution will be used (e.g. create new customer invoice or Sales order if we select this partner category, it will automatically take this as an analytic account)',
      },
      product_id: {
        type: 'many2one',
        relation: 'product',
        label: 'Product',
        help: 'Select a product for which the analytic distribution will be used (e.g. create new customer invoice or Sales order if we select this product, it will automatically take this as an analytic account)',
      },
      product_categ_id: {
        type: 'many2one',
        relation: 'product.category',
        label: 'Product Category',
        help: 'Select a product category which will use analytic account specified in analytic default (e.g. create new customer invoice or Sales order if we select this product, it will automatically take this as an analytic account)',
      },
      account_prefix: {
        type: 'char',
        label: 'Accounts Prefix',
        help: 'This analytic distribution will apply to all financial accounts sharing the prefix specified.',
      },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
    },
    defaults: () => ({ sequence: 10, analytic_distribution: {} }),
    createDefaults: (db) => ({ company_id: currentCompany(db) }),
    guard: (db, _before, after) => distributionModelCompanyError(db, after),
    sort: (a, b) => (Number(a.sequence ?? 10) - Number(b.sequence ?? 10)) || (b.id - a.id),
    views: ['list'],
    searchFields: ['partner_id', 'product_id', 'account_prefix'],
    list: ['sequence', 'account_prefix', 'partner_id', 'partner_category_id', 'product_id', 'product_categ_id', 'analytic_distribution'],
    listLabels: { account_prefix: 'Accounts Prefixes' },
    listFields: {
      account_prefix: { optional: 'show' },
      partner_id: { optional: 'show' },
      partner_category_id: { optional: 'hide' },
      product_id: { optional: 'show' },
      product_categ_id: { optional: 'hide' },
      analytic_distribution: { optional: 'show' },
    },
    form: {
      title: 'sequence',
      hideTitle: true,
      groups: [
        {
          title: 'Conditions to meet',
          fields: ['partner_id', 'partner_category_id', { field: 'account_prefix', label: 'Accounts Prefixes' }],
        },
        ['product_id', 'product_categ_id'],
        {
          title: 'Distribution to apply',
          fields: ['analytic_distribution'],
        },
      ],
    },
  },
};
