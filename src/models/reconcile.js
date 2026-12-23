// Reconciliation models: rules that match bank statement lines and either match invoices or book a write-off.
import { accountInCompany } from './account-company.js';
import { create, read, search, write } from '../orm.js';
import { addDays, shiftMonth, today } from './common.js';
import { currentActor, employeeFor } from './authority.js';
import { currentCompany } from './company.js';
import { distributionModelCompanyError, postAnalytic, removeAnalytic } from './analyticplus.js';
import { bookedBankSuspenseAccountId, ensureBankSuspense, isLiquidityJournal, paymentJournal, postEntry, resolveEntryAnalytics } from './ledger.js';
import { recordLockDate, writeBankStatementMove } from './finance.js';
import { bookBankMovement, candidates, reconcileWith, setStatementLinePartner, statementCompanyAmount, bookedStatementAmount } from './bank.js';
import { statementHasReconciledLines } from './bankstatement.js';
import { allocateCents, roundCurrency, companyCurrencyRecord } from '../money.js';
import { toCompany } from './currency.js';
import { computeLineTaxes, expandTaxIdsWithGroup, taxRepartitionLines, taxRepartitionSplits, taxSnapshot, validateTaxCompany } from './taxes.js';

export { sameCommercialPartner } from './common.js';

const bySequence = (a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0) || (a.id ?? 0) - (b.id ?? 0);
const isBlank = (v) => v == null || String(v).trim() === '';
const parseStrictNumber = (raw) => {
  const s = String(raw ?? '').trim();
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};

// A repeated group that contains a quantifier or alternation, such as (a+)+, (\w*x)* or (a|aa)+, can backtrack
// exponentially on a near-matching label and block the auto-reconcile run. Bounded repeats of bounded groups, such as
// (a{1,3}){1,2}, stay allowed.
// ponytail: shape check, not a full regex analyser (does not parse character classes or lookarounds); isolate matching in a worker if patterns ever need nested repeats or alternations.
const NESTED_REPEAT = [
  /\((?:[^()\x5c]|\x5c.)*(?:[+*]|\{\d+,\})(?:[^()\x5c]|\x5c.)*\)(?:[+*]|\{\d+(?:,\d*)?\})/,
  /\((?:[^()\x5c]|\x5c.)*(?:[+*?|]|\{\d+,?\d*\})(?:[^()\x5c]|\x5c.)*\)(?:[+*]|\{\d+,\})/,
  /\((?:[^()\x5c]|\x5c.)*[|][\s\S]*?\)+(?:[+*]|\{\d+(?:,\d*)?\})/,
];

/** Compile a regular expression case-insensitively, returning null if invalid, empty or prone to runaway backtracking. */
function compileRegex(pattern) {
  const text = String(pattern ?? '');
  if (!text || NESTED_REPEAT.some((shape) => shape.test(text))) return null;
  try {
    return new RegExp(text, 'i');
  } catch {
    return null;
  }
}

/** Whether a stored pattern matches the text; patterns are vetted by compileRegex (invalid or runaway ones never match). */
const regexMatches = (pattern, text) => compileRegex(pattern)?.test(String(text ?? '')) ?? false;

/** Whether the rule operates as an invoice/bill matching rule (supports legacy invoice_matching). */
export const isMatchingRule = (rule) => rule?.rule_type === 'matching_rule' || rule?.rule_type === 'invoice_matching';

/** Whether the rule runs automatically during batch auto-reconciliation. */
export const isAutoRule = (rule) => (rule?.trigger != null ? rule.trigger === 'auto_reconcile' : Boolean(rule?.auto_reconcile));

/** Whether a rule acts as a quick-action writeoff button for manual execution in the widget. */
export const isWriteoffButtonModel = (rule) => Boolean(
  rule
  && !isMatchingRule(rule)
  && !isAutoRule(rule)
  && (rule.line_ids ?? []).some((l) => Boolean(l.account_id || l.account_code)),
);

/** Keep numeric float `amount` synchronized with `amount_string` for non-regex line types. */
function syncLineAmount(line, index = 0) {
  if (!line || typeof line !== 'object') return line;
  const type = line.amount_type || 'percentage';
  const sequence = line.sequence ?? (index + 1) * 10;
  let amountString = line.amount_string;
  if (amountString == null) {
    if (line.amount != null && type !== 'regex') amountString = String(line.amount);
    else if (type === 'regex') amountString = '';
    else if (!line.account_id && line.partner_id) amountString = '100';
    else amountString = '';
  } else {
    amountString = String(amountString);
  }
  if (type === 'regex') {
    return { ...line, sequence, amount_type: type, amount_string: amountString, amount: 0 };
  }
  const parsed = parseStrictNumber(amountString);
  const amount = Number.isFinite(parsed) ? parsed : (Number(line.amount) || 0);
  return { ...line, sequence, amount_type: type, amount_string: amountString, amount };
}

/**
 * Normalize a reconciliation model record (or create payload) to the Odoo 20 schema.
 * Reused by `prepareCreate` and database migration so legacy fields map through one code path.
 */
export function normalizeReconcileRule(rule) {
  if (!rule || typeof rule !== 'object') return rule;
  const {
    auto_reconcile,
    partner_id,
    match_nature,
    match_partner,
    ...rest
  } = rule;
  const rule_type = isMatchingRule(rule) ? 'matching_rule' : 'reco_model';
  const trigger = rule.trigger != null ? rule.trigger : (auto_reconcile ? 'auto_reconcile' : 'manual');
  const match_partner_ids = Array.isArray(rule.match_partner_ids)
    ? rule.match_partner_ids
    : (partner_id ? [partner_id] : []);
  const match_journal_ids = Array.isArray(rule.match_journal_ids) ? rule.match_journal_ids : [];
  // Legacy fixed amounts were shares on the counterpart side; Odoo 20 reads them as credit (+) or debit (-).
  // A rule limited to paid (outgoing) transactions books its counterpart as a debit, so its legacy amount turns negative.
  // A legacy rule for both directions keeps its counterpart-side share, flagged so either direction books it on the counterpart side.
  const legacyFixed = (l) => l.amount_string == null && l.amount_type === 'fixed' && l.amount != null;
  const line_ids = (rule.line_ids ?? []).map((l, i) => {
    if (!legacyFixed(l) || match_nature === 'amount_received') return syncLineAmount(l, i);
    return syncLineAmount(match_nature === 'amount_paid' ? { ...l, amount: -Number(l.amount) } : { ...l, legacy_counterpart_share: true }, i);
  });
  return {
    ...rest,
    rule_type,
    trigger,
    match_journal_ids,
    match_partner_ids,
    match_amount: rule.match_amount || null,
    match_label: rule.match_label || null,
    payment_tolerance: rule.payment_tolerance != null ? rule.payment_tolerance : 0,
    payment_tolerance_type: rule.payment_tolerance_type || 'percentage',
    matching_order: rule.matching_order || 'old_first',
    ...(match_nature === 'amount_received' || match_nature === 'amount_paid' ? { match_nature } : {}),
    ...(match_partner === true ? { match_partner: true } : {}),
    line_ids,
  };
}

function labelMatches(rule, label) {
  const text = String(label ?? '');
  const param = String(rule.match_label_param ?? '');
  if (rule.match_label === 'contains') return text.toLowerCase().includes(param.toLowerCase());
  if (rule.match_label === 'not_contains') return !text.toLowerCase().includes(param.toLowerCase());
  if (rule.match_label === 'match_regex') {
    const re = compileRegex(param);
    return re ? re.test(text) : false;
  }
  return true;
}

function amountMatches(rule, amount) {
  const value = Math.abs(Number(amount) || 0);
  const min = Number(rule.match_amount_min) || 0;
  const max = Number(rule.match_amount_max) || 0;
  if (rule.match_amount === 'lower') return value <= max;
  if (rule.match_amount === 'greater') return value >= min;
  if (rule.match_amount === 'between') return value >= min && value <= max;
  return true;
}

/** Whether a statement line meets the rule's journal, partner, amount, label and legacy nature conditions. */
export function ruleMatches(rule, line) {
  if (rule.active === false) return false;
  if (rule.company_id && rule.company_id !== (line?.company_id ?? 1)) return false;
  if (Array.isArray(rule.match_journal_ids) && rule.match_journal_ids.length > 0 && !rule.match_journal_ids.includes(line?.journal_id)) {
    return false;
  }
  const amount = Number(line?.amount) || 0;
  if (rule.match_nature === 'amount_received' && !(amount > 0)) return false;
  if (rule.match_nature === 'amount_paid' && !(amount < 0)) return false;
  const partnerIds = Array.isArray(rule.match_partner_ids) && rule.match_partner_ids.length > 0
    ? rule.match_partner_ids
    : (rule.partner_id ? [rule.partner_id] : null);
  if ((rule.match_partner || partnerIds) && !line?.partner_id) return false;
  if (partnerIds && !partnerIds.includes(line?.partner_id)) return false;
  return amountMatches(rule, amount) && labelMatches(rule, line?.payment_ref);
}

/**
 * Parse a numeric amount from `text` using `pattern`:
 * supports 0 capture groups (full match), 1 capture group (whole/decimal number),
 * or 2 capture groups (integer part + decimal part). Returns null when invalid or unmatched.
 */
function extractRegexAmount(pattern, text) {
  const re = compileRegex(pattern);
  if (!re) return null;
  const match = re.exec(String(text ?? ''));
  if (!match) return null;
  let numeric = NaN;
  if (match.length > 2 && match[1] !== undefined && match[2] !== undefined) {
    const intPart = String(match[1]).replace(/[\s,_]/g, '') || '0';
    const decPart = String(match[2]).replace(/[\s,_]/g, '');
    if (/^[+-]?\d+$/.test(intPart) && /^\d+$/.test(decPart)) {
      numeric = Number(`${intPart}.${decPart}`);
    }
  } else {
    let raw = String(match.length > 1 && match[1] !== undefined ? match[1] : match[0]).trim().replace(/\s+/g, '');
    if (/^[+-]?\d+(,\d{1,2})$/.test(raw)) raw = raw.replace(',', '.');
    else raw = raw.replace(/,/g, '');
    numeric = Number(raw);
  }
  if (!Number.isFinite(numeric) || numeric === 0) return null;
  return Math.abs(numeric);
}

function splitCounterparts(lines, balance, currency, paymentRef = '', incoming = true, stLineTotal = balance) {
  const ordered = [...lines].sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0));
  const rawOf = (l) => (l.amount_string != null && l.amount_string !== '' ? Number(l.amount_string) : Number(l.amount)) || 0;
  const fixedValueOf = (l) => {
    const raw = roundCurrency(rawOf(l), currency);
    if (l.legacy_counterpart_share) return raw;
    // In Odoo 20 fixed lines follow accounting polarity (negative=debit, positive=credit);
    // express value relative to the counterpart direction (credit when incoming, debit when outgoing).
    return incoming ? raw : -raw;
  };

  const preComputed = ordered.map((l) => {
    if (l.amount_type === 'fixed') return { type: 'fixed', value: fixedValueOf(l) };
    if (l.amount_type === 'percentage_st_line') return { type: 'fixed', value: roundCurrency(stLineTotal * rawOf(l) / 100, currency) };
    if (l.amount_type === 'regex') {
      const extracted = extractRegexAmount(l.amount_string ?? l.amount, paymentRef);
      return { type: 'regex', value: extracted == null ? 0 : roundCurrency(extracted, currency) };
    }
    return { type: 'percentage', pct: rawOf(l) };
  });

  const nonPctTotal = roundCurrency(preComputed.reduce((s, item) => s + (item.type === 'percentage' ? 0 : item.value), 0), currency);
  const rest = roundCurrency(balance - nonPctTotal, currency);
  // A fixed/st-line/regex amount above the balance can only be balanced by a negative percentage share,
  // which would post a tax computed on the oversized amount beside a counterpart with the opposite sign.
  if (rest < 0) throw new Error('The fixed counterpart lines exceed the amount to reconcile');

  const pctItems = preComputed.filter((item) => item.type === 'percentage');
  const pctSum = pctItems.reduce((s, item) => s + item.pct, 0);
  const shares = pctSum === 100 && pctItems.length && rest > 0
    ? allocateCents(rest, pctItems.map((item) => item.pct), currency)
    : pctItems.map((item) => roundCurrency(rest * item.pct / 100, currency));
  let pctIndex = 0;
  const split = ordered.map((l, i) => ({
    ...l,
    value: preComputed[i].type === 'percentage' ? shares[pctIndex++] : preComputed[i].value,
  }));
  if (roundCurrency(split.reduce((sum, l) => sum + l.value, 0) - balance, currency) > 0) {
    throw new Error('The counterpart lines exceed the amount to reconcile');
  }
  return split;
}

/**
 * Compute the net counterpart line and tax lines for a reconciliation model or manual statement booking.
 * Returns [netLine, ...taxLines].
 */
export function counterpartTaxLines(db, {
  company = 1,
  tax_ids = [],
  amount = 0,
  account_id,
  incoming = true,
  currency = null,
  foreignCurrency = null,
  companyValue = null,
  balance = null,
  date = null,
  partner_id = null,
  name = '',
  analytic_distribution = null,
  validateTaxUse = true,
} = {}) {
  const compId = typeof company === 'object' && company ? company.id : (company ?? 1);
  const compCurrency = companyCurrencyRecord(db, compId);
  const calcCurrency = typeof currency === 'object' && currency ? currency : (currency ? read(db, 'res.currency', currency) : compCurrency);
  const absValue = Math.abs(Number(amount) || 0);

  const rawTaxIds = tax_ids ?? [];
  const taxIds = (Array.isArray(rawTaxIds) ? rawTaxIds : [rawTaxIds]).map(Number).filter(Boolean);
  const expandedTaxes = taxIds.length > 0 ? expandTaxIdsWithGroup(db, taxIds) : [];
  const taxRecs = expandedTaxes.map((entry) => entry.tax);
  const isCredit = Boolean(incoming);
  const expectedUse = isCredit ? 'sale' : 'purchase';
  for (const tax of taxRecs) {
    if (tax.company_id && tax.company_id !== compId) {
      throw new Error('Tax belongs to another company');
    }
    if (validateTaxUse && tax.type_tax_use && tax.type_tax_use !== expectedUse) {
      throw new Error(expectedUse === 'sale'
        ? 'Incoming transactions only accept sale taxes'
        : 'Outgoing transactions only accept purchase taxes');
    }
    const repart = taxRepartitionLines(tax, 'invoice');
    for (const row of repart.filter((r) => r.repartition_type === 'tax')) {
      if (row.account_id) {
        const account = read(db, 'account.account', row.account_id);
        if (!account || account.active === false) throw new Error('Tax account does not exist or is inactive');
        if (!accountInCompany(account, compId)) throw new Error('Tax account belongs to another company');
      }
    }
  }

  const bal = balance != null && Number(balance) !== 0 ? Math.abs(Number(balance)) : absValue;
  const compVal = companyValue != null
    ? Math.abs(Number(companyValue))
    : (foreignCurrency ? toCompany(db, foreignCurrency, absValue, date, compId) : absValue);
  const expectedCompany = roundCurrency(compVal * absValue / bal, compCurrency);

  const side = (val, debit, extra = {}) => {
    const compAmount = foreignCurrency && taxRecs.length > 0
      ? toCompany(db, foreignCurrency, val, date, compId)
      : roundCurrency(compVal * val / bal, compCurrency);
    return {
      ...extra,
      [debit ? 'debit' : 'credit']: compAmount,
      ...(foreignCurrency ? { currency_id: foreignCurrency, amount_currency: (debit ? 1 : -1) * val } : {}),
    };
  };

  if (!taxRecs.length) {
    return [
      side(absValue, !isCredit, {
        account_id,
        partner_id,
        name: name || '',
        ...(analytic_distribution != null ? { analytic_distribution } : {}),
      }),
    ];
  }

  const taxSpecs = expandedTaxes.map(({ tax, group_tax_id }) => ({
    ...taxSnapshot(tax, db),
    ...(group_tax_id != null ? { group_tax_id } : {}),
    tax_include: true,
  }));

  const computed = computeLineTaxes({
    qty: 1,
    price_unit: absValue,
    tax_breakdown: taxSpecs,
  }, { currency: calcCurrency, roundingMethod: 'round_per_line' });

  const allBaseTags = [...new Set(taxRecs.flatMap((t) => taxRepartitionLines(t, 'invoice').find((r) => r.repartition_type === 'base')?.tag_ids ?? []))];
  const baseTaxIds = [...new Set(
    taxRecs
      .filter((t) => (taxRepartitionLines(t, 'invoice').find((r) => r.repartition_type === 'base')?.tag_ids ?? []).length > 0)
      .map((t) => t.id)
      .concat(expandedTaxes.map((entry) => entry.group_tax_id).filter((id) => id != null))
  )].sort((a, b) => a - b);

  const taxLines = [];
  for (const t of computed.taxes) {
    const taxRec = taxRecs.find((rec) => rec.id === t.tax_id);
    if (!taxRec) continue;
    for (const { row, amount: splitAmount, base } of taxRepartitionSplits(t, {}, 'invoice', calcCurrency).splits) {
      const taxDebit = splitAmount < 0 ? isCredit : !isCredit;
      taxLines.push(side(Math.abs(splitAmount), taxDebit, {
        account_id: row.account_id ?? account_id,
        partner_id,
        name: taxRec.name,
        tax_id: taxRec.id,
        ...(t.group_tax_id != null ? { group_tax_id: t.group_tax_id } : {}),
        tax_name: taxRec.name,
        tax_side: isCredit ? 'sale' : 'purchase',
        tax_base: toCompany(db, foreignCurrency ?? calcCurrency.id, base, date, compId),
        tax_tag_ids: row.tag_ids ?? [],
        use_in_tax_closing: row.use_in_tax_closing !== false,
      }));
    }
  }

  const net = computed.untaxed;
  const netLine = side(net, !isCredit, {
    account_id,
    partner_id,
    name: name || '',
    ...(analytic_distribution != null ? { analytic_distribution } : {}),
    tax_side: isCredit ? 'sale' : 'purchase',
    tax_grid_base: true,
    tax_tag_ids: allBaseTags,
    ...(baseTaxIds.length ? { tax_ids: baseTaxIds } : {}),
  });

  const counterpartSide = !isCredit ? 'debit' : 'credit';
  const opposingSide = isCredit ? 'debit' : 'credit';
  const allLines = [netLine, ...taxLines];
  const counterpartTotal = roundCurrency(allLines.reduce((sum, item) => sum + (Number(item[counterpartSide]) || 0) - (Number(item[opposingSide]) || 0), 0), compCurrency);
  const companyRemainder = roundCurrency(expectedCompany - counterpartTotal, compCurrency);
  if (companyRemainder) {
    netLine[counterpartSide] = roundCurrency((Number(netLine[counterpartSide]) || 0) + companyRemainder, compCurrency);
  }

  return allLines;
}

function writeOff(db, rule, line) {
  const incoming = line.amount > 0;
  const company = line.company_id ?? 1;
  const companyCurrency = companyCurrencyRecord(db, company);
  const lineCurrencyId = line.foreign_currency_id ?? line.currency_id ?? read(db, 'account.journal', line.journal_id)?.currency_id ?? companyCurrency?.id;
  const foreign = lineCurrencyId && lineCurrencyId !== companyCurrency?.id;
  const currency = read(db, 'res.currency', lineCurrencyId);
  const txTotal = line.foreign_currency_id ? Math.abs(Number(line.amount_currency) || 0) : Math.abs(Number(line.amount) || 0);
  const balance = line.open_amount != null
    ? roundCurrency(line.open_amount * (line.foreign_currency_id || foreign ? txTotal / bookedStatementAmount(db, line) : 1), currency)
    : roundCurrency(txTotal, currency);
  if (!(balance > 0)) throw new Error('This bank transaction has no open amount');
  const ruleLines = rule.line_ids ?? [];
  const stLineTotal = roundCurrency(txTotal, currency);
  const split = splitCounterparts(ruleLines, balance, currency, line.payment_ref, incoming, stLineTotal);
  const counterparts = split.filter((l) => l.value);
  if (!counterparts.length) {
    // Regex lines that do not match the transaction label are skipped without failing the line.
    if (ruleLines.some((l) => l.amount_type === 'regex')) return db;
    throw new Error('The counterpart lines do not cover any amount');
  }
  for (const counterpart of counterparts) {
    const account = read(db, 'account.account', counterpart.account_id);
    if (!counterpart.account_id) throw new Error(`Configure the counterpart account on reconciliation model ${rule.name}`);
    if (!account || account.active === false) throw new Error(`Unknown account in reconciliation model ${rule.name}`);
    if (!accountInCompany(account, company)) throw new Error('Reconciliation account belongs to another company');
  }
  const partner_id = line.partner_id ?? null;
  const companyValue = line.open_amount ?? statementCompanyAmount(db, line);
  const via = paymentJournal(db, line.journal_id, company);
  const items = counterparts.flatMap((l) => {
    const sameAsCounterpart = l.value > 0;
    return counterpartTaxLines(db, {
      company,
      tax_ids: l.tax_ids ?? [],
      amount: Math.abs(l.value),
      account_id: l.account_id,
      incoming: sameAsCounterpart ? incoming : !incoming,
      currency,
      foreignCurrency: foreign ? lineCurrencyId : null,
      companyValue,
      balance,
      date: line.date,
      partner_id: l.partner_id ?? partner_id,
      name: l.label || line.payment_ref,
      analytic_distribution: l.analytic_distribution,
      validateTaxUse: false,
    });
  }).map((l) => ({ ...l, account_id: l.account_id ?? l.account, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 }));
  const counterpartSide = incoming ? 'credit' : 'debit';
  const opposingSide = incoming ? 'debit' : 'credit';
  const counterpartTotal = roundCurrency(items.reduce((sum, item) => sum + (Number(item[counterpartSide]) || 0) - (Number(item[opposingSide]) || 0), 0), companyCurrency);
  const itemCurrency = roundCurrency(items.reduce((sum, item) => sum + (Number(item.amount_currency) || 0), 0), currency);
  const companyRemainder = roundCurrency(companyValue - counterpartTotal, companyCurrency);
  // Full coverage: the split covers the whole journal-currency balance, or its company-currency remainder rounds to nothing.
  const fullCoverage = roundCurrency(split.reduce((sum, l) => sum + l.value, 0), currency) === balance || companyRemainder <= 0;
  if (fullCoverage && items.length) {
    if (companyRemainder) items[0][counterpartSide] = roundCurrency((Number(items[0][counterpartSide]) || 0) + companyRemainder, companyCurrency);
    // A coarse company increment can round a partial share up to the booked amount: absorb the journal units
    // it cannot represent on the same counterpart, keeping the entry balanced in both currencies.
    if (foreign) {
      const sign = counterpartSide === 'debit' ? 1 : -1;
      const currencyGap = roundCurrency(sign * balance - itemCurrency, currency);
      if (currencyGap) items[0].amount_currency = roundCurrency((Number(items[0].amount_currency) || 0) + currencyGap, currency);
    }
  }
  let current = db;
  let bankMoveId = line.bank_move_id ?? null;
  if (fullCoverage) {
    if (!bankMoveId) {
      const bookedBank = bookBankMovement(db, line, company, { date: line.date, openAmount: companyValue });
      current = bookedBank.db;
      bankMoveId = bookedBank.bankMoveId;
    }
    const suspense = ensureBankSuspense(current, company, line.journal_id);
    current = suspense.db;
    const bankMove = read(current, 'account.move', bankMoveId);
    const suspenseId = bookedBankSuspenseAccountId(current, line, bankMove) ?? suspense.id;
    const bankLines = (bankMove?.line_ids ?? []).filter((l) => l.account_id !== suspenseId);
    const externalAllocated = (line.allocations ?? []).filter((a) => a.payment_move_id && a.payment_move_id !== bankMoveId).reduce((sum, a) => sum + (Number(a.amount) || 0), 0);
    const suspLine = externalAllocated > 0 ? (incoming
      ? { account_id: suspenseId, debit: 0, credit: externalAllocated, ...(foreign ? { currency_id: lineCurrencyId, amount_currency: -roundCurrency(txTotal * externalAllocated / bookedStatementAmount(current, line), currency) } : {}), name: line.payment_ref || '/' }
      : { account_id: suspenseId, debit: externalAllocated, credit: 0, ...(foreign ? { currency_id: lineCurrencyId, amount_currency: roundCurrency(txTotal * externalAllocated / bookedStatementAmount(current, line), currency) } : {}), name: line.payment_ref || '/' }) : null;
    const newLines = resolveEntryAnalytics(current, bankMove, [...bankLines, ...items, ...(suspLine ? [suspLine] : [])]);
    current = writeBankStatementMove(current, bankMoveId, newLines);
    current = postAnalytic(removeAnalytic(current, bankMoveId), bankMoveId);
    return write(current, 'account.bank.statement.line', line.id, {
      state: 'reconciled',
      move_id: bankMoveId,
      bank_move_id: bankMoveId,
      open_amount: 0,
      allocations: [...(line.allocations ?? []), { payment_move_id: bankMoveId, amount: companyValue, reconcile_model_id: rule.id }],
    });
  }
  const bookedBank = bookBankMovement(db, line, company, { date: line.date, openAmount: companyValue });
  current = bookedBank.db;
  bankMoveId = bookedBank.bankMoveId;
  const entryLines = [{
    account: bookedBank.suspense,
    partner_id,
    [incoming ? 'debit' : 'credit']: counterpartTotal,
    ...(foreign ? { currency_id: lineCurrencyId, amount_currency: -itemCurrency } : {}),
  }, ...items];
  const { db: booked, id } = postEntry(current, {
    journal: via.code, journal_id: via.id, date: line.date, ref: line.payment_ref, company: line.company_id ?? 1,
    lines: entryLines,
  });
  return write(booked, 'account.bank.statement.line', line.id, {
    state: 'to_check',
    move_id: id,
    bank_move_id: bankMoveId,
    open_amount: companyRemainder,
    allocations: [...(line.allocations ?? []), { payment_move_id: id, amount: counterpartTotal, reconcile_model_id: rule.id }],
  });
}

const byMatchingOrder = (order) => (a, b) => {
  const da = a.invoice_date || a.date || '';
  const dbDate = b.invoice_date || b.date || '';
  const cmp = da.localeCompare(dbDate) || ((a.id ?? 0) - (b.id ?? 0));
  return order === 'new_first' ? -cmp : cmp;
};

/** Apply a rule to a statement line: match an eligible invoice/bill per matching_order/tolerance, or post its write-off entry. */
function applyRuleInternal(db, rule, line) {
  if (line.state === 'reconciled') throw new Error('This bank transaction is already reconciled');
  if (!(Number(line.amount) > 0 || Number(line.amount) < 0)) throw new Error('A bank transaction of 0 cannot be reconciled');
  if (rule.company_id && rule.company_id !== (line.company_id ?? 1)) throw new Error('Reconciliation model belongs to another company');
  if (!line.partner_id) {
    db = mapStatementPartner(db, line);
    line = read(db, 'account.bank.statement.line', line.id) ?? line;
  }
  if (!ruleMatches(rule, line)) throw new Error('Reconciliation model does not apply to this transaction');
  const mappings = (rule.line_ids ?? []).filter((l) => l.partner_id && !l.account_id);
  if (mappings.length && mappings.length === (rule.line_ids ?? []).length) {
    if (new Set(mappings.map((l) => l.partner_id)).size !== 1 || !read(db, 'res.partner', mappings[0].partner_id)) throw new Error('Select one valid partner for the mapping');
    return setStatementLinePartner(db, line, mappings[0].partner_id);
  }
  if (isMatchingRule(rule)) {
    const companyCurrency = companyCurrencyRecord(db, line.company_id);
    const target = roundCurrency(line.open_amount ?? statementCompanyAmount(db, line), companyCurrency);
    const fxCurrId = line.foreign_currency_id ?? null;
    const fxCurr = fxCurrId ? read(db, 'res.currency', fxCurrId) : null;
    const totalCompany = line.bank_move_id ? bookedStatementAmount(db, line) : statementCompanyAmount(db, line);
    const targetFx = fxCurr && totalCompany ? roundCurrency(Math.abs(Number(line.amount_currency) || 0) * target / totalCompany, fxCurr) : null;
    const isFxMatch = (m) => Boolean(fxCurr && (m.currency_id ?? companyCurrency.id) === fxCurrId);
    const residual = (m) => (isFxMatch(m)
      ? roundCurrency(m.amount_residual, fxCurr)
      : toCompany(db, m.currency_id, m.amount_residual, line.date, m.company_id));
    const matchTarget = (m) => (isFxMatch(m) ? targetFx : target);
    const ordered = [...candidates(db, line)].sort(byMatchingOrder(rule.matching_order || 'old_first'));
    // Exact match compares in the transaction's currency (residual === matchTarget).
    // Only the fixed-AMOUNT tolerance comparison uses company currency (see tolType === 'amount' below).
    const exact = ordered.filter((m) => residual(m) === matchTarget(m));
    if (!line.partner_id) {
      if (exact.length) throw new Error('Select the statement partner, then review and confirm a matching invoice');
      return db;
    }
    if (exact.length > 1) {
      const dateOf = (m) => m.invoice_date || m.date || '';
      if (dateOf(exact[0]) === dateOf(exact[1])) {
        throw new Error('Multiple invoices match. Review and select one in "Match with".');
      }
    }
    if (exact.length) return reconcileWith(db, line, exact[0].id);
    const tolerance = Number(rule.payment_tolerance) || 0;
    if (tolerance > 0) {
      const tolType = rule.payment_tolerance_type || 'percentage';
      // Bank transaction amount in company currency
      const lineCompanyAmount = roundCurrency(line.open_amount ?? statementCompanyAmount(db, line), companyCurrency);
      const within = ordered.filter((m) => {
        const res = residual(m);
        const mTarget = matchTarget(m);
        let limit;
        if (tolType === 'amount') {
          // Compare bank transaction company amount vs invoice residual in company currency
          const invoiceResidualCompany = toCompany(db, m.currency_id, m.amount_residual, line.date, m.company_id);
          limit = tolerance;
          return Math.abs(lineCompanyAmount - invoiceResidualCompany) <= limit;
        } else {
          // Percentage tolerance based on candidate's own currency
          limit = roundCurrency(res * tolerance / 100, isFxMatch(m) ? fxCurr : companyCurrency);
          return Math.abs(res - mTarget) <= limit;
        }
      });
      const dateOf = (m) => m.invoice_date || m.date || '';
      if (within.length > 1 && dateOf(within[0]) === dateOf(within[1])) {
        throw new Error('Multiple invoices match. Review and select one in "Match with".');
      }
      const match = within[0];
      if (match) {
        const res = residual(match);
        const mTarget = matchTarget(match);
        if (mTarget < res) {
          const wo = (rule.line_ids ?? []).find((l) => l.account_id);
          if (wo) {
            // Write-off amount in transaction currency (for fxMatch) or company currency
            const diff = isFxMatch(match)
              ? roundCurrency(res - mTarget, fxCurr)
              : roundCurrency(toCompany(db, match.currency_id, match.amount_residual, line.date, match.company_id) - lineCompanyAmount, companyCurrency);
            const withWo = write(db, 'account.bank.statement.line', line.id, {
              writeoff_account_id: wo.account_id,
              writeoff_label: wo.label || rule.name || 'Payment Tolerance',
              writeoff_amount: diff,
              ...(wo.analytic_distribution ? { writeoff_analytic_distribution: wo.analytic_distribution } : {}),
            });
            return reconcileWith(withWo, read(withWo, 'account.bank.statement.line', line.id), match.id);
          }
        }
        const afterRec = reconcileWith(db, line, match.id);
        const updatedLine = read(afterRec, 'account.bank.statement.line', line.id);
        if (mTarget > res && (rule.line_ids ?? []).length && updatedLine.state !== 'reconciled' && (updatedLine.open_amount ?? 0) > 0) {
          return writeOff(afterRec, rule, updatedLine);
        }
        return afterRec;
      }
    }
    return db;
  }
  return writeOff(db, rule, line);
}

function activitySelectionType(actType) {
  if (actType?.category === 'upload_file') return 'upload';
  if (actType?.category === 'meeting') return 'meeting';
  if (actType?.category === 'phonecall') return 'call';
  const name = String(actType?.name ?? '').toLowerCase();
  if (name.includes('email')) return 'email';
  if (name.includes('call')) return 'call';
  if (name.includes('meeting')) return 'meeting';
  if (name.includes('upload')) return 'upload';
  return 'todo';
}

function activityDeadline(actType, baseDate = today()) {
  const count = Math.trunc(Number(actType?.delay_count) || 0);
  if (!count) return baseDate;
  const unit = actType?.delay_unit || 'days';
  if (unit === 'weeks') return addDays(baseDate, count * 7);
  if (unit === 'months') return shiftMonth(baseDate, count);
  return addDays(baseDate, count);
}

function scheduleReconcileModelActivity(db, rule, moveId) {
  const actType = read(db, 'mail.activity.type', rule.next_activity_type_id);
  if (!actType || actType.active === false || (actType.res_model && actType.res_model !== 'account.move')) {
    return db;
  }
  const move = read(db, 'account.move', moveId);
  if (!move) return db;
  const userId = employeeFor(db, currentActor()?.login)?.id ?? null;
  const previousDeadline = actType.delay_from === 'previous_activity'
    ? (db.records['mail.activity'] ?? []).filter((a) => a.res_model === 'account.move' && a.res_id === moveId && a.active !== false && !a.done && a.date_deadline).map((a) => a.date_deadline).sort().at(-1)
    : null;
  return create(db, 'mail.activity', {
    res_model: 'account.move',
    res_id: moveId,
    res_name: move.name ?? '',
    activity_type_id: actType.id,
    activity_type: activitySelectionType(actType),
    summary: actType.summary || actType.name || '',
    date_deadline: activityDeadline(actType, previousDeadline || today()),
    user_id: userId,
    company_id: move.company_id ?? 1,
  }).db;
}

export function applyRule(db, rule, line) {
  const result = applyRuleInternal(db, rule, line);
  // A rule that changed nothing must stay a no-op so autoReconcile tries the next rule.
  if (result === db) return result;
  const updatedLine = read(result, 'account.bank.statement.line', line.id);
  const bankMoveId = updatedLine?.bank_move_id;
  let next = line.review_requested && bankMoveId ? write(result, 'account.move', bankMoveId, { to_check: true }) : result;
  if (rule.next_activity_type_id && updatedLine?.state === 'reconciled' && bankMoveId) {
    next = scheduleReconcileModelActivity(next, rule, bankMoveId);
  }
  return next;
}

const activeRules = (db) => search(db, 'account.reconcile.model').filter((r) => r.active !== false).sort(bySequence);

/** Find a single active partner matching `name` (case-insensitive) for `companyId`. */
export function findPartnerByName(db, name, companyId = null) {
  const needle = String(name ?? '').trim().toLowerCase();
  if (!needle) return null;
  const matches = search(db, 'res.partner').filter(
    (p) => (!p.company_id || !companyId || p.company_id === companyId)
      && String(p.name ?? '').trim().toLowerCase() === needle,
  );
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1 && companyId) {
    const scoped = matches.filter((p) => p.company_id === companyId);
    if (scoped.length === 1) return scoped[0].id;
  }
  return null;
}

/** Apply the first configured partner mapping before evaluating reconciliation rules. */
export function mapStatementPartner(db, line) {
  if (!line || line.partner_id || line.state === 'reconciled') return db;
  if (line.statement_id) {
    const stmt = read(db, 'account.bank.statement', line.statement_id);
    if (stmt?.state === 'closed' || statementHasReconciledLines(db, line.statement_id)) return db;
  }
  if (line.bank_move_id || line.move_id) {
    const lock = recordLockDate(db, line);
    if (lock && String(line.date ?? today()) <= lock) return db;
  }
  const lineCompany = line.company_id ?? 1;
  for (const rule of activeRules(db)) {
    if (rule.company_id && rule.company_id !== lineCompany) continue;
    if ((rule.match_journal_ids ?? []).length && !rule.match_journal_ids.includes(line.journal_id)) continue;
    for (const mapping of rule.partner_mapping_line_ids ?? []) {
      if (!mapping.partner_id || (!mapping.payment_ref_regex && !mapping.narration_regex)) continue;
      if (mapping.payment_ref_regex && !regexMatches(mapping.payment_ref_regex, line.payment_ref)) continue;
      if (mapping.narration_regex && !regexMatches(mapping.narration_regex, line.narration)) continue;
      const partner = read(db, 'res.partner', mapping.partner_id);
      if (partner && partner.active !== false && (!partner.company_id || partner.company_id === lineCompany)) {
        return setStatementLinePartner(db, line, mapping.partner_id);
      }
    }
  }
  if (line.partner_name) {
    const partnerId = findPartnerByName(db, line.partner_name, lineCompany);
    if (partnerId) return setStatementLinePartner(db, line, partnerId);
  }
  return db;
}

/**
 * Reconcile every 'to_check' line with the first matching auto-validated active rule (by sequence).
 * Lines whose regex amount pattern does not match the label are skipped by `writeOff`, and a line that fails
 * (locked period, bad rule) is skipped rather than stopping the run. A rule that already allocated part of a
 * line left the rest for another match, so it is not applied to that line again; other rules and manual
 * matching remain available for the remainder.
 */
export function autoReconcile(db, options = null) {
  const rules = activeRules(db).filter(isAutoRule);
  const rawIds = Array.isArray(options) ? options : (options && typeof options === 'object' ? options.lineIds : null);
  const idSet = rawIds == null ? null : new Set(rawIds);
  return search(db, 'account.bank.statement.line').filter((l) => l.state === 'to_check' && (!idSet || idSet.has(l.id))).reduce((acc, l) => {
    const mappedDb = mapStatementPartner(acc, read(acc, 'account.bank.statement.line', l.id));
    const line = read(mappedDb, 'account.bank.statement.line', l.id);
    for (const rule of rules) {
      if (!ruleMatches(rule, line) || (line.allocations ?? []).some((a) => a.reconcile_model_id === rule.id)) continue;
      try {
        const next = applyRule(mappedDb, rule, line);
        if (next !== mappedDb) return next;
      } catch {
        return mappedDb;
      }
    }
    return mappedDb;
  }, db);
}

/** The first active matching rule (by sequence), or null. */
export function suggestRule(db, line) {
  return activeRules(db).find((r) => ruleMatches(r, line)) ?? null;
}

function guardReconcileModel(db, before, rule) {
  if (!rule.company_id) {
    return 'Company is required';
  }
  if (before?.company_id && rule.company_id !== before.company_id) {
    return 'Company cannot be changed once assigned';
  }
  const priorJournals = new Set(before?.match_journal_ids ?? []);
  for (const journalId of rule.match_journal_ids ?? []) {
    const prior = priorJournals.has(journalId);
    const journal = read(db, 'account.journal', journalId);
    if ((!journal && !prior) || (journal?.company_id && journal.company_id !== rule.company_id)) {
      return 'Journals in the reconciliation model must belong to the model company';
    }
    if (!prior && (journal.active === false || !isLiquidityJournal(journal))) {
      return 'Journals in the reconciliation model must be bank, cash, or credit journals';
    }
  }
  const priorPartners = new Set(before?.match_partner_ids ?? []);
  for (const partnerId of rule.match_partner_ids ?? []) {
    const prior = priorPartners.has(partnerId);
    const partner = read(db, 'res.partner', partnerId);
    if ((!partner && !prior) || (!prior && partner.active === false) || (partner?.company_id && partner.company_id !== rule.company_id)) {
      return 'Partners in the reconciliation model must belong to the model company';
    }
  }
  if (rule.next_activity_type_id != null) {
    const actType = read(db, 'mail.activity.type', rule.next_activity_type_id);
    const priorType = before?.next_activity_type_id ?? null;
    if (!actType || (actType.active === false && priorType !== rule.next_activity_type_id)) {
      return 'Selected activity type does not exist or is inactive';
    }
    if (actType.res_model && actType.res_model !== 'account.move') {
      return 'Selected activity type cannot be used on journal entries';
    }
  }
  if (['greater', 'between'].includes(rule.match_amount) && isBlank(rule.match_amount_min)) {
    return 'Minimum amount is required for the selected amount condition';
  }
  if (rule.match_amount === 'between' && isBlank(rule.match_amount_max)) {
    return 'Maximum amount is required when matching between two amounts';
  }
  if (rule.match_label) {
    if (isBlank(rule.match_label_param)) return 'Label parameter is required for the selected label condition';
    if (rule.match_label === 'match_regex' && !compileRegex(rule.match_label_param)) {
      return 'Invalid regular expression in label parameter';
    }
  }
  for (const mapping of rule.partner_mapping_line_ids ?? []) {
    for (const pattern of [mapping.payment_ref_regex, mapping.narration_regex]) {
      if (pattern && !compileRegex(pattern)) return 'Invalid regular expression in partner mapping';
    }
    if (mapping.partner_id) {
      const partner = read(db, 'res.partner', mapping.partner_id);
      if (!partner || partner.active === false || (partner.company_id && partner.company_id !== rule.company_id)) {
        return 'Partner in partner mapping must belong to the model company';
      }
    }
  }
  if (rule.payment_tolerance != null && Number(rule.payment_tolerance) < 0) {
    return 'Payment tolerance cannot be negative';
  }
  if ((rule.payment_tolerance_type || 'percentage') === 'percentage' && Number(rule.payment_tolerance) > 100) {
    return 'A percentage payment tolerance cannot exceed 100';
  }
  for (const line of rule.line_ids ?? []) {
    if (!line.account_id && !line.partner_id && !line.account_code) {
      return 'Each counterpart item requires an account unless a partner is set';
    }
    if (line.partner_id) {
      const partner = read(db, 'res.partner', line.partner_id);
      if (!partner || partner.active === false || (partner.company_id && partner.company_id !== rule.company_id)) {
        return 'Partner in counterpart item must belong to the model company';
      }
    }
    if (line.account_id) {
      const account = read(db, 'account.account', line.account_id);
      if (!account || account.active === false || !accountInCompany(account, rule.company_id)) {
        return 'Reconciliation accounts must be active and belong to the model company';
      }
    }
    if (Array.isArray(line.tax_ids) && line.tax_ids.length) {
      try {
        validateTaxCompany(db, line.tax_ids, rule.company_id);
      } catch (error) {
        return error.message;
      }
    }
    const analyticErr = distributionModelCompanyError(db, {
      company_id: rule.company_id,
      analytic_distribution: line.analytic_distribution,
    });
    if (analyticErr) return analyticErr;
    const isPartnerMappingOnly = !line.account_id && !line.account_code && Boolean(line.partner_id) && line.amount_string == null && line.amount == null;
    if (isPartnerMappingOnly) continue;
    const type = line.amount_type || 'percentage';
    if (type === 'regex') {
      if (!compileRegex(line.amount_string)) return 'Invalid regular expression in counterpart line amount';
      continue;
    }
    const raw = line.amount_string != null ? line.amount_string : (line.amount != null ? String(line.amount) : '');
    const numeric = parseStrictNumber(raw);
    if (!Number.isFinite(numeric)) return 'Counterpart line amount must be numeric';
    if ((type === 'percentage' || type === 'percentage_st_line') && (numeric < 0 || numeric > 100)) {
      return 'Percentage amount must be between 0 and 100';
    }
  }
  return null;
}

export const reconcileModels = {
  'account.reconcile.model': {
    label: 'Reconciliation Models',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      company_id: {
        type: 'many2one',
        relation: 'res.company',
        label: 'Company',
        required: true,
        copy: false,
        readonly: (r, _db, { isNew, stored } = {}) => Boolean(isNew || (stored ? stored.company_id : r?.company_id)),
        default: (db) => currentCompany(db),
        multiCompanyOnly: true,
      },
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      trigger: {
        type: 'selection',
        label: 'Trigger',
        help: 'Validate the transaction automatically (reconciliation based on your rule).',
        options: [['manual', 'Manual'], ['auto_reconcile', 'Automated']],
      },
      rule_type: {
        type: 'selection',
        label: 'Type',
        readonly: true,
        hidden: true,
        options: [['matching_rule', 'Matching rule'], ['reco_model', 'Reconciliation model']],
      },
      match_journal_ids: {
        type: 'many2many',
        relation: 'account.journal',
        label: 'Journals',
        optional: 'hide',
        help: 'The reconciliation model will only be available from the selected journals.',
        domain: (j, r) => (!r?.company_id || !j.company_id || j.company_id === r.company_id) && isLiquidityJournal(j),
      },
      match_partner_ids: {
        type: 'many2many',
        relation: 'res.partner',
        label: 'Partners',
        help: 'The reconciliation model will only be applied to the selected customers/vendors.',
        domain: (p, r) => p.active !== false && (!r?.company_id || !p.company_id || p.company_id === r.company_id),
      },
      match_amount: {
        type: 'selection',
        label: 'Amount Condition',
        options: [['lower', 'Is lower than or equal to'], ['greater', 'Is greater than or equal to'], ['between', 'Is between']],
      },
      match_amount_min: { type: 'monetary', label: 'Amount Min' },
      match_amount_max: { type: 'monetary', label: 'Amount Max' },
      match_label: {
        type: 'selection',
        label: 'Label',
        options: [['contains', 'Contains'], ['not_contains', 'Not Contains'], ['match_regex', 'Match Regex']],
      },
      match_label_param: { type: 'char', label: 'Label Parameter' },
      payment_tolerance: { type: 'float', label: 'Payment Tolerance' },
      payment_tolerance_type: {
        type: 'selection',
        label: 'Payment Tolerance Type',
        options: [['amount', 'In amount'], ['percentage', 'In percentage']],
      },
      matching_order: {
        type: 'selection',
        label: 'Matching Order',
        options: [['new_first', 'Newest first'], ['old_first', 'Oldest first']],
      },
      next_activity_type_id: {
        type: 'many2one',
        relation: 'mail.activity.type',
        label: 'Next Activity',
        domain: (t) => t.active !== false && (!t.res_model || t.res_model === 'account.move'),
      },
      // Legacy matching fields retained hidden so rules preserving non-default match_nature/match_partner continue working.
      match_nature: { type: 'selection', label: 'Amount Type', hidden: true, options: [['amount_received', 'Received'], ['amount_paid', 'Paid'], ['both', 'Paid/Received']] },
      match_partner: { type: 'boolean', label: 'Partner is Set', hidden: true },
      created_automatically: { type: 'boolean', label: 'Created Automatically', hidden: true },
      line_ids: {
        type: 'one2many',
        label: 'Counterpart Items',
        fields: {
          sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
          partner_id: { type: 'many2one', relation: 'res.partner', label: 'Partner', domain: (p, r) => p.active !== false && (!r?.company_id || !p.company_id || p.company_id === r.company_id) },
          account_id: { type: 'many2one', relation: 'account.account', label: 'Account', domain: (a, r) => a.active !== false && (!r?.company_id || accountInCompany(a, r.company_id)) },
          amount_type: {
            type: 'selection',
            label: 'Amount Type',
            options: [
              ['fixed', 'Fixed'],
              ['percentage', 'Percentage of balance'],
              ['percentage_st_line', 'Percentage of transaction'],
              ['regex', 'From label'],
            ],
          },
          amount_string: { type: 'char', label: 'Amount' },
          amount: { type: 'float', label: 'Numeric Amount', hidden: true },
          // Set when a pre-Odoo 20 fixed amount for both directions is migrated: it stays a share on the counterpart side.
          // A chart code from before counterparts were accounts, kept by migration 31 when it matches no single account.
          account_code: { type: 'char', label: 'Unresolved Account Code', readonly: true, hidden: true },
          legacy_counterpart_share: { type: 'boolean', label: 'Counterpart Side Share', readonly: true, hidden: true },
          tax_ids: { type: 'many2many', relation: 'account.tax', label: 'Taxes', optional: 'hide', domain: (t, r) => t.active !== false && (!r?.company_id || !t.company_id || t.company_id === r.company_id) },
          analytic_distribution: { type: 'distribution', label: 'Analytic Distribution' },
          label: { type: 'char', label: 'Label' },
        },
        newLine: () => ({ sequence: 10, partner_id: null, account_id: null, amount_type: 'percentage', amount_string: '100', amount: 100, tax_ids: [], label: '' }),
        onchange: (line, key) => {
          if (key === 'amount_string' || key === 'amount_type') return syncLineAmount(line);
          if (key === 'amount' && line.amount != null && line.amount_type !== 'regex') {
            return { ...line, amount_string: String(line.amount), amount: Number(line.amount) || 0 };
          }
          return line;
        },
      },
      partner_mapping_line_ids: {
        type: 'one2many',
        label: 'Partner Mapping',
        fields: {
          payment_ref_regex: { type: 'char', label: 'Label Regex' },
          narration_regex: { type: 'char', label: 'Notes Regex' },
          partner_id: {
            type: 'many2one',
            relation: 'res.partner',
            label: 'Partner',
            domain: (p, r) => p.active !== false && (!r?.company_id || !p.company_id || p.company_id === r.company_id),
          },
        },
        newLine: () => ({ payment_ref_regex: '', narration_regex: '', partner_id: null }),
      },
      active: { type: 'boolean', label: 'Active' },
    },
    defaults: () => ({
      sequence: 10,
      trigger: 'manual',
      rule_type: 'reco_model',
      match_journal_ids: [],
      match_partner_ids: [],
      match_amount: null,
      match_label: null,
      payment_tolerance: 0,
      payment_tolerance_type: 'percentage',
      matching_order: 'old_first',
      next_activity_type_id: null,
      created_automatically: false,
      active: true,
      line_ids: [],
    }),
    createDefaults: (db) => ({ company_id: currentCompany(db) }),
    prepareCreate: (db, vals) => ({ db, vals: normalizeReconcileRule(vals) }),
    guard: guardReconcileModel,
    onWrite: (db, after) => {
      const synced = (after.line_ids ?? []).map((l, i) => syncLineAmount(l, i));
      if (JSON.stringify(synced) === JSON.stringify(after.line_ids ?? [])) return db;
      return {
        ...db,
        records: {
          ...db.records,
          'account.reconcile.model': (db.records['account.reconcile.model'] ?? []).map((r) => (r.id === after.id ? { ...r, line_ids: synced } : r)),
        },
      };
    },
    list: ['sequence', 'name', 'trigger', 'match_journal_ids', 'company_id'],
    filters: [
      [
        { id: 'created_by_user', label: 'Created by User', fn: (r) => !r.created_automatically },
        { id: 'created_automatically', label: 'Created Automatically', fn: (r) => Boolean(r.created_automatically) },
      ],
      [
        { id: 'automated', label: 'Automated', fn: (r) => r.trigger === 'auto_reconcile' },
      ],
      [
        { id: 'with_tax', label: 'With tax', fn: (r) => (r.line_ids ?? []).some((l) => (l.tax_ids ?? []).length > 0) },
      ],
    ],
    groupBys: ['match_journal_ids', 'trigger'],
    groupByLabels: { match_journal_ids: 'Journals Availability', trigger: 'Automation' },
    form: {
      title: 'name',
      statusbar: 'trigger',
      statusbarClickable: false,
      buttons: [
        { label: 'Automate', primary: true, when: (r) => r.trigger !== 'auto_reconcile', vals: { trigger: 'auto_reconcile' } },
        { label: 'Set Manual', when: (r) => r.trigger === 'auto_reconcile', vals: { trigger: 'manual' } },
      ],
      groups: (r) => [
        [
          'match_journal_ids',
          'match_partner_ids',
          'next_activity_type_id',
          'sequence',
          'active',
          'company_id',
        ],
        [
          'match_amount',
          ...(r?.match_amount === 'greater' || r?.match_amount === 'between' ? ['match_amount_min'] : []),
          ...(r?.match_amount === 'lower' || r?.match_amount === 'between' ? ['match_amount_max'] : []),
          'match_label',
          ...(r?.match_label ? ['match_label_param'] : []),
        ],
        ...(isMatchingRule(r) ? [[
          'matching_order',
          'payment_tolerance',
          'payment_tolerance_type',
        ]] : []),
      ],
      tabs: (r) => [
        ...(isMatchingRule(r) && !(Number(r?.payment_tolerance) > 0) ? [] : [{ label: 'Counterpart Items', fields: ['line_ids'] }]),
        { label: 'Partner Mapping', fields: ['partner_mapping_line_ids'] },
      ],
    },
  },
};
