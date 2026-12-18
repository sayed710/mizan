// Fixed assets: depreciation boards and their posting.
import { accountInCompany } from './account-company.js';
import { create, postNote, read, search, write, writeManyAtomic } from '../orm.js';
import { addDays, isFieldEdited, subtotal, today, validDate } from './common.js';
import { recordLockDate } from './finance.js';
import { invoiceTaxGroups, journalId, journalItemIdentity, moveToCompany, postEntry, reconciledJournalItems, reversalLine } from './ledger.js';
import { postAnalytic } from './analyticplus.js';
import { cents, findCompanyCurrencyRecord } from '../money.js';
import { allocateAnalyticShares, planOf } from '../analytic_distribution.js';
import { configuredAccount } from './configured-account.js';
import { currentCompany } from './company.js';
import { t } from '../i18n.js';
import { assetDraftValues } from './accounting.js';
import { prunePropertyValues } from '../properties.js';
import { assetHasSourceMove, assetSourceItems, sameAssetSource, ledgerModelSettings, refundLineAssetCredit, remainingBillLineTax, sourceJournalItemTax, sourceJournalItemRefundedBase, sourceJournalItemRefundMoveIds } from './assetLedger.js';

const copiedAssetProperties = (db, sourceAsset, accountId) => {
  if (!sourceAsset?.asset_properties || typeof sourceAsset.asset_properties !== 'object') return {};
  const account = accountId ? read(db, 'account.account', accountId) : null;
  const defs = Array.isArray(account?.asset_properties_definition) ? account.asset_properties_definition : [];
  const pruned = prunePropertyValues(defs, structuredClone(sourceAsset.asset_properties), db, sourceAsset.company_id ?? 1);
  return Object.keys(pruned).length ? { asset_properties: pruned } : {};
};

/** Depreciation settings of an asset without a model. */
export const ASSET_DEPRECIATION_DEFAULTS = {
  method: 'linear',
  method_mode: 'duration',
  method_rate: 0.2,
  method_number: 5,
  method_period: '12',
  method_progress_factor: 0.3,
  prorata: false,
  prorata_computation_type: 'none',
};

export const IMMUTABLE_ASSET_FIELDS = [
  'acquisition_date',
  'method',
  'method_progress_factor',
  'prorata',
  'prorata_computation_type',
  'prorata_date',
  'already_depreciated',
  'company_id',
  'account_asset_id',
  'account_depreciation_id',
  'account_depreciation_expense_id',
  'journal_id',
  'model_id',
  'main_variant_id',
  'ledger_group_id',
  'ledger_journal_id',
];

export const CORE_ASSET_FIELDS = [
  ...IMMUTABLE_ASSET_FIELDS,
  'original_value',
  'salvage_value',
  'method_number',
  'method_period',
  'method_mode',
  'method_rate',
];

export const readonlyWhenNotDraft = (r) => Boolean(r?.state && r.state !== 'draft');

const DAY = 86400000;
const pad2 = (n) => String(n).padStart(2, '0');
const monthEnd = (y, m) => `${y}-${pad2(m)}-${pad2(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
const dayNumber = (iso) => Date.UTC(...iso.split('-').map((v, i) => Number(v) - (i === 1 ? 1 : 0))) / DAY;
const canResetAsset = (db, asset) => ['open', 'cancel'].includes(asset.state)
  && !(asset.depreciation_ids ?? []).some((line) => line.posted)
  && !(asset.revaluation_ids ?? []).some((entry) => entry.move_id)
  && !asset.origin_asset_id && !asset.parent_id && !asset.bill_id
  && (!db || !search(db, 'account.asset').some((child) => child.parent_id === asset.id || child.origin_asset_id === asset.id || (child.main_variant_id === asset.id && !['draft', 'cancel'].includes(child.state))));

const postedCents = (asset) => (asset.depreciation_ids ?? []).filter((l) => l.posted).reduce((s, l) => s + cents(l.amount), 0);
/** Running balances shown on a disposal's partial board row, from the asset just before that row is posted. */
export const partialLineBalances = (asset, partialCents) => ({
  cumulated: (cents(asset.already_depreciated) + postedCents(asset) + partialCents) / 100,
  remaining: (cents(asset.original_value) - cents(asset.already_depreciated) - postedCents(asset) - partialCents) / 100,
});
const remainingUnpostedCount = (asset, upTo = null) => {
  const unposted = (asset?.depreciation_ids ?? []).filter((l) => !l.posted);
  const atDate = upTo ? unposted.filter((l) => l.date > upTo) : unposted;
  return atDate.length || unposted.length;
};
const remainingDepreciableCents = (asset) => cents(asset.original_value)
  - cents(asset.salvage_value)
  - cents(asset.already_depreciated)
  - postedCents(asset);
const isDisposedAsset = (asset) => Boolean(asset?.disposal_date || asset?.disposal_move_id || asset?.refund_disposal_move_id || asset?.recovery_adjustment_move_id);
const bookedRecoveryOnMove = (db, variant, moveId) => {
  if (!moveId || !variant?.account_recovery_id) return 0;
  const move = read(db, 'account.move', moveId);
  if (!move) return 0;
  return (move.line_ids ?? [])
    .filter((l) => l.account_id === variant.account_recovery_id)
    .reduce((sum, l) => sum + cents(l.credit) - cents(l.debit), 0);
};
const netVariantRecovery = (db, variant) => (
  bookedRecoveryOnMove(db, variant, variant.disposal_move_id)
  + bookedRecoveryOnMove(db, variant, variant.recovery_adjustment_move_id)
);
const disposalMoveShared = (db, asset, moveId, allowedRootId = null) => (
  (db.records['account.asset'] ?? []).some(
    (a) => (a.id !== asset.id
      && (allowedRootId == null || rootAssetId(db, a) !== allowedRootId)
      && (a.disposal_move_id === moveId || a.recovery_adjustment_move_id === moveId))
      || (a.depreciation_ids ?? []).some((l) => l.move_id === moveId)
      || (a.revaluation_ids ?? []).some((r) => r.move_id === moveId),
  )
);
const hasDerivedAsset = (db, asset) => Boolean(db && (db.records?.['account.asset'] ?? []).some((a) => a.origin_asset_id === asset.id));
const isTransferredAsset = (db, asset) => Boolean(
  db && asset && (
    hasDerivedAsset(db, asset)
    || (asset.main_variant_id && (db.records?.['account.asset'] ?? []).some((a) => a.origin_asset_id === asset.main_variant_id && a.state !== 'cancel'))
  ),
);

/** Follow parent_id up to find the root ancestor asset ID. */
export function rootAssetId(db, assetOrId) {
  let curr = typeof assetOrId === 'object' && assetOrId !== null ? assetOrId : (read(db, 'account.asset', assetOrId) ?? null);
  const seen = new Set();
  while (curr && curr.parent_id && !seen.has(curr.id)) {
    seen.add(curr.id);
    const parent = read(db, 'account.asset', curr.parent_id);
    if (!parent) break;
    curr = parent;
  }
  return curr?.id ?? null;
}

/** Collect all undisposed gross-increase descendants of an asset in the hierarchy. */
export function assetDescendants(db, parentId) {
  const result = [];
  const queue = [parentId];
  const allAssets = db?.records?.['account.asset'] ?? [];
  const visited = new Set([parentId]);
  while (queue.length > 0) {
    const currentId = queue.shift();
    for (const child of allAssets) {
      if (child.parent_id === currentId && !visited.has(child.id)) {
        visited.add(child.id);
        queue.push(child.id);
        if (['open', 'paused', 'close'].includes(child.state) && !isDisposedAsset(child)) {
          result.push(child);
        }
      }
    }
  }
  return result;
}

export function pendingScheduleValid(asset, remaining) {
  const unposted = (asset.depreciation_ids ?? []).filter((line) => !line.posted);
  const unpostedTotal = unposted.reduce((sum, line) => sum + cents(line.amount), 0);
  if (remaining <= 0 || unposted.length === 0 || unpostedTotal !== remaining) return false;
  const posted = (asset.depreciation_ids ?? []).filter((line) => line.posted);
  const lastPostedDate = posted.length ? posted.at(-1).date : null;
  let prevDate = lastPostedDate;
  for (let i = 0; i < unposted.length; i++) {
    const line = unposted[i];
    if (!line.date || !validDate(line.date) || cents(line.amount) < 0 || line.move_id != null) {
      return false;
    }
    if (asset.acquisition_date && line.date < asset.acquisition_date) {
      return false;
    }
    if (prevDate != null) {
      if (line.date <= prevDate) return false;
    }
    prevDate = line.date;
  }
  return true;
}

function reopenAssetError(db, before, asset) {
  if (isDisposedAsset(before) || isDisposedAsset(asset) || isTransferredAsset(db, before)) {
    return 'Cannot set a disposed or transferred asset to running';
  }
  if (!pendingScheduleValid(asset, remainingDepreciableCents(asset))) {
    return 'Closed asset has no remaining depreciation to run';
  }
  if (!isVerifiedReopenBoard(before, asset, db)) {
    return 'Reopening cannot alter the depreciation board';
  }
  return null;
}

/** True when a closed asset is neither disposed nor transferred and still has depreciable value to run. */
export function canSetAssetRunning(db, asset) {
  return Boolean(asset && asset.state === 'close' && !isDisposedAsset(asset) && !isTransferredAsset(db, asset) && remainingDepreciableCents(asset) > 0);
}

// A cancellation must carry a complete, posted, line-for-line reversal for each linked entry.
function hasAssetReversal(db, moveId) {
  const source = read(db, 'account.move', moveId);
  if (!source || source.state !== 'posted') return false;
  const signature = (line, reverse = false) => JSON.stringify([
    line.account_id ?? line.account, cents(reverse ? line.credit : line.debit), cents(reverse ? line.debit : line.credit),
    line.partner_id ?? null, line.currency_id ?? null,
    Number(line.amount_currency || 0) * (reverse ? -1 : 1),
    JSON.stringify(Object.entries(line.analytic_distribution ?? {}).sort(([a], [b]) => a.localeCompare(b))),
  ]);
  const expected = (source.line_ids ?? []).map((line) => signature(line, true)).sort();
  const reversals = search(db, 'account.move').filter((move) => move.state === 'posted' && move.reversed_entry_id === moveId);
  return reversals.length === 1 && reversals[0].move_type === 'entry'
    && (reversals[0].company_id ?? 1) === (source.company_id ?? 1)
    && (reversals[0].date ?? reversals[0].invoice_date) >= (source.date ?? source.invoice_date)
    && JSON.stringify((reversals[0].line_ids ?? []).map((line) => signature(line)).sort()) === JSON.stringify(expected);
}
const isActiveCompanyAccount = (account, company = 1) => Boolean(
  account && account.active !== false && !account.deprecated && accountInCompany(account, company),
);
const isValidFixedAssetAccount = (account, company = 1) => Boolean(
  account && account.active !== false && accountInCompany(account, company) && account.account_type === 'asset_fixed',
);

function requireAssetAccount(db, asset, field, label) {
  const company = asset.company_id ?? 1;
  const id = asset[field];
  if (!id) throw new Error(`Configure the ${label} account on asset ${asset.name}`);
  const acc = read(db, 'account.account', id);
  if (!acc || acc.active === false) throw new Error(`Configure the ${label} account on asset ${asset.name}`);
  if (!accountInCompany(acc, company)) throw new Error(`${label} account ${acc.code || acc.name} belongs to another company`);
  return acc;
}

function sourceMoveJournalItems(db, moveId) {
  const move = moveId ? read(db, 'account.move', moveId) : null;
  if (!move || move.state !== 'posted') return { move: null, items: [] };
  const date = move.date ?? move.invoice_date;
  const company_id = move.company_id ?? 1;
  const items = reconciledJournalItems(db, move, { partialMatching: true }).map((line) => ({
    ...line,
    line_identity: journalItemIdentity(line),
    move_id: move.id,
    date,
    company_id,
  }));
  return { move, items };
}

function billLineIndicesForItem(move, line) {
  if (move?.move_type !== 'in_invoice' || !Array.isArray(line?.invoice_sources)) return new Set();
  return new Set(line.invoice_sources.map((s) => s.index).filter(Number.isInteger));
}

export function journalItemHasAsset(db, move, line, excludeAssetId = null) {
  if (!move || !line) return false;
  const moveId = line.move_id ?? move.id;
  const identity = line.line_identity ?? journalItemIdentity(line);
  const billIndices = billLineIndicesForItem(move, line);
  return (db.records['account.asset'] ?? []).some((other) => (
    other.id !== excludeAssetId
    && other.state !== 'cancel'
    && (
      assetSourceItems(other).some((source) => sameAssetSource(source, { move_id: moveId, line_identity: identity }))
      || (billIndices.size > 0 && other.bill_id === moveId && billIndices.has(other.bill_line))
    )
  ));
}

const isPurchaseTaxItem = (db, move, line) => {
  if (move?.move_type !== 'in_invoice' || !line?.tax_name || line.tax_zero || line.tax_grid_base || (line.invoice_sources ?? []).length) return false;
  if (Array.isArray(line.asset_tax_sources)) return true;
  return invoiceTaxGroups(db, move).some((group) => group.account_id === line.account_id && (group.tax_id ?? null) === (line.tax_id ?? null) && (group.group_tax_id ?? null) === (line.group_tax_id ?? null) && group.tax_name === line.tax_name && cents(group.amount) === cents(line.debit) - cents(line.credit));
};

export function canCreateAssetFromJournalItem(db, line, move = null) {
  if (!line) return false;
  const sourceMove = move ?? (line.move_id ? read(db, 'account.move', line.move_id) : null);
  if (!sourceMove || sourceMove.state !== 'posted' || isPurchaseTaxItem(db, sourceMove, line)) return false;
  if (cents(line.debit) - cents(line.credit) - cents(sourceJournalItemRefundedBase(db, sourceMove, line)) <= 0) return false;
  if (!isValidFixedAssetAccount(read(db, 'account.account', line.account_id), sourceMove.company_id ?? 1)) return false;
  return !journalItemHasAsset(db, sourceMove, line);
}

export const ASSET_ACCOUNT_FIELDS = ['account_asset_id', 'account_depreciation_id', 'account_depreciation_expense_id', 'account_recovery_id'];

export function assetAccountGuard(db, _before, asset) {
  for (const field of ASSET_ACCOUNT_FIELDS) {
    if (!asset[field]) continue;
    const account = read(db, 'account.account', asset[field]);
    if (!account || account.active === false || !accountInCompany(account, asset.company_id ?? 1)) return 'Asset accounts must be active and belong to the asset company';
  }
  return null;
}

/** Whether unlinking a company from `before` -> `after` would invalidate an asset or model account reference. */
export function assetReferencesUnlinkedCompany(record, before, after) {
  const company = record?.company_id ?? 1;
  return ASSET_ACCOUNT_FIELDS.some((field) => record?.[field] === before.id)
    && accountInCompany(before, company)
    && !accountInCompany(after, company);
}

export function saleInvoiceLineInfo(invoice, invoiceLine) {
  if (!invoice || invoiceLine == null || invoiceLine === '') return null;
  const idx = Number(invoiceLine);
  if (!Number.isInteger(idx)) return null;
  const line = (invoice.line_ids ?? []).find((l) => (l.invoice_sources ?? []).some((s) => s.index === idx));
  if (!line) return null;
  const source = (line.invoice_sources ?? []).find((s) => s.index === idx);
  if (!source) return null;
  return { line, source, amount: cents(source.amount), accountId: line.account_id };
}

/** Shared sale-invoice rules for Sell or Dispose and the asset guard: returns { error, lineInfo }. */
export function saleInvoiceError(db, asset, { invoice, invoiceLine, date, saleValue }) {
  const company = asset?.company_id ?? 1;
  if (!invoice || invoice.state !== 'posted' || invoice.move_type !== 'out_invoice' || (invoice.company_id ?? 1) !== company) {
    return { error: 'Sale invoice must be a posted customer invoice in the asset company', lineInfo: null };
  }
  if (date && [invoice.date, invoice.invoice_date].some((d) => d && d > date)) {
    return { error: 'Disposal date cannot precede the sale invoice date', lineInfo: null };
  }
  const lineInfo = saleInvoiceLineInfo(invoice, invoiceLine);
  if (!lineInfo) return { error: 'Sale invoice line not found', lineInfo: null };
  if (saleValue == null || saleValue === '' || cents(saleValue) !== lineInfo.amount) {
    return { error: 'Sale price must match the invoice line amount', lineInfo };
  }
  const lineUsedElsewhere = (db.records['account.asset'] ?? []).some(
    (other) => other.id !== asset?.id && other.disposal_date && ((other.sale_invoice_id === invoice.id && other.sale_invoice_line === Number(invoiceLine)) || (other.sale_invoice_line_ids ?? []).some((line) => line.invoice_id === invoice.id && line.line_index === Number(invoiceLine))),
  );
  if (lineUsedElsewhere) return { error: 'Sale invoice line already used by another asset disposal', lineInfo };
  return { error: null, lineInfo };
}

/** Options for selecting posted invoice lines belonging to the asset company. */
export function assetSaleInvoiceLineOptions(db, asset, date) {
  return search(db, 'account.move').filter((invoice) => invoice.state === 'posted' && invoice.move_type === 'out_invoice' && (invoice.company_id ?? 1) === (asset.company_id ?? 1)).flatMap((invoice) => (invoice.invoice_line_ids ?? []).flatMap((line, index) => {
    const info = saleInvoiceLineInfo(invoice, index);
    if (!info || saleInvoiceError(db, asset, { invoice, invoiceLine: index, date, saleValue: info.amount / 100 }).error) return [];
    const label = line.name || (line.product_id && read(db, 'product', line.product_id)?.name) || `#${index + 1}`;
    return [{ key: `${invoice.id}:${index}`, invoice_id: invoice.id, line_index: index, label: `${invoice.name || invoice.ref || `#${invoice.id}`} · ${label} · ${(info.amount / 100).toFixed(2)}` }];
  }));
}

/** Pause history feeds disposal accruals, so it only grows by resuming: one pause, from the recorded pause date, with the board the resume computes. */
function pauseHistoryError(before, asset) {
  const prior = before?.pause_intervals ?? [];
  const next = asset.pause_intervals ?? [];
  // A pause shares no days with an earlier one: it starts on or after the last resume.
  const lastResume = Array.isArray(next) ? next.at(-1)?.to : null;
  if (asset.state === 'paused' && asset.pause_date && asset.pause_date !== before?.pause_date && lastResume && asset.pause_date < lastResume) {
    return 'Pause date cannot precede the last resume date';
  }
  const resuming = before?.state === 'paused' && Boolean(before.pause_date) && asset.state === 'open';
  if (!resuming) return JSON.stringify(prior) === JSON.stringify(next) ? null : 'Pause history changes only by resuming the asset';
  const added = Array.isArray(next) ? next.at(-1) : null;
  const valid = Array.isArray(prior) && next.length === prior.length + 1 && JSON.stringify(next.slice(0, -1)) === JSON.stringify(prior)
    && added && Object.keys(added).length === 2 && added.from === before.pause_date
    && validDate(added.to) && added.to >= added.from && !asset.pause_date
    && JSON.stringify(asset.depreciation_ids ?? []) === JSON.stringify(resumedValues(before, added.to).depreciation_ids);
  return valid ? null : 'Pause history changes only by resuming the asset';
}

export function validateAssetIntegrity(db, before, asset, vals) {
  const company = asset.company_id ?? 1;
  const pauseErr = pauseHistoryError(before, asset);
  if (pauseErr) return pauseErr;
  if ((before?.refund_move_ids ?? []).some((id) => !(asset.refund_move_ids ?? []).includes(id))) return 'Asset refund links cannot be removed';
  const refundRoot = asset.main_variant_id ? read(db, 'account.asset', asset.main_variant_id) : asset;
  for (const id of asset.refund_move_ids ?? []) {
    const note = read(db, 'account.move', id);
    if (!note || note.state !== 'posted' || note.move_type !== 'in_refund' || (note.company_id ?? 1) !== company || !(refundRoot?.bill_id === note.reversed_entry_id || assetSourceItems(refundRoot ?? {}).some((source) => source.move_id === note.reversed_entry_id))) return 'Invalid asset refund link';
    const bill = read(db, 'account.move', note.reversed_entry_id);
    const linkedLines = refundRoot?.bill_id === bill?.id ? [bill?.invoice_line_ids?.[refundRoot.bill_line]] : assetSourceItems(refundRoot ?? {}).filter((source) => source.move_id === bill?.id).flatMap((source) => {
      const { items } = sourceMoveJournalItems(db, source.move_id);
      const item = items.find((line) => line.line_identity === source.line_identity);
      return (item?.invoice_sources ?? []).map((entry) => bill.invoice_line_ids?.[entry.index]);
    });
    if (!linkedLines.some((line) => refundLineAssetCredit(db, line, note, refundRoot.account_asset_id) > 0)) return 'Invalid asset refund link';
  }
  for (const entry of (asset.revaluation_ids ?? []).slice((before?.revaluation_ids ?? []).length)) {
    const note = read(db, 'account.move', entry.move_id);
    if (note?.move_type !== 'in_refund') continue;
    const root = asset.main_variant_id ? read(db, 'account.asset', asset.main_variant_id) : asset;
    const bill = read(db, 'account.move', note.reversed_entry_id);
    let linked = root?.bill_id === bill?.id ? [bill?.invoice_line_ids?.[root.bill_line]] : [];
    if (bill && !root?.bill_id) linked = assetSourceItems(root ?? {}).filter((source) => source.move_id === bill.id).flatMap((source) => {
      const { items } = sourceMoveJournalItems(db, source.move_id);
      const item = items.find((line) => line.line_identity === source.line_identity);
      return (item?.invoice_sources ?? []).map((row) => bill.invoice_line_ids?.[row.index]);
    });
    if (-cents(entry.amount) !== linked.reduce((sum, line) => sum + cents(refundLineAssetCredit(db, line, note, root.account_asset_id)), 0)) return 'Value adjustment move must book the adjustment amount on the fixed asset account';
  }
  const legacyTax = Boolean(before && before.non_deductible_tax_value == null);
  if (before?.non_deductible_tax_value != null && asset.non_deductible_tax_value == null) return 'Invalid non-deductible tax value';
  if (!legacyTax && asset.bill_id && asset.state !== 'cancel') {
    const bill = read(db, 'account.move', asset.bill_id);
    const line = bill?.invoice_line_ids?.[asset.bill_line];
    if (bill?.state === 'posted' && line && cents(asset.non_deductible_tax_value) !== cents(remainingBillLineTax(db, bill, line, asset.account_asset_id))) return 'Invalid non-deductible tax value';
  }
  if (!asset.main_variant_id && (asset.ledger_group_id || asset.ledger_journal_id)) {
    return 'Select a main asset for this ledger variant';
  }
  const mainVariant = asset.main_variant_id ? read(db, 'account.asset', asset.main_variant_id) : null;
  if (asset.main_variant_id) {
    if (!mainVariant || mainVariant.id === asset.id) return 'Main asset not found';
    if (mainVariant.main_variant_id || (db.records['account.asset'] ?? []).some((other) => other.id !== asset.id && other.main_variant_id === asset.id)) {
      return 'A ledger variant cannot be the main asset of another variant';
    }
    const mainAccount = read(db, 'account.account', mainVariant.account_asset_id);
    const matchingModel = (mainAccount?.ledger_depreciation_model_ids ?? []).map((id) => read(db, 'account.asset.model', id)).find((model) => model?.ledger_group_id === asset.ledger_group_id);
    if (!before && mainVariant.bill_id && matchingModel && asset.ledger_model_id !== matchingModel.id) return 'Invalid ledger depreciation model';
    if (before?.ledger_model_id && before.ledger_model_id !== asset.ledger_model_id) return 'Invalid ledger depreciation model';
    if (asset.ledger_model_id && (!before || before.state === 'draft')) {
      const model = read(db, 'account.asset.model', asset.ledger_model_id);
      const account = read(db, 'account.account', mainVariant.account_asset_id);
      if (!model || !(account?.ledger_depreciation_model_ids ?? []).includes(model.id) || (model.company_id ?? 1) !== company) return 'Invalid ledger depreciation model';
      const expected = ledgerModelSettings(model, mainVariant, defaultProrataDate);
      if (Object.entries(expected).some(([key, value]) => JSON.stringify(asset[key] ?? null) !== JSON.stringify(value ?? null))) return 'Invalid ledger depreciation model';
    }
    if (!asset.ledger_group_id) return 'Select a multi-ledger group for the variant';
    if (!asset.ledger_journal_id) return 'Select a ledger journal for the variant';
    if (asset.bill_id || asset.source_move_id) return 'Ledger variant cannot re-post asset cost';
    const ledgerGroup = read(db, 'account.journal.group', asset.ledger_group_id);
    if (!ledgerGroup || (ledgerGroup.company_id && ledgerGroup.company_id !== company)) {
      return 'Ledger group must belong to the asset company';
    }
    const ledgerJournal = read(db, 'account.journal', asset.ledger_journal_id);
    if (!ledgerJournal || ledgerJournal.active === false) return 'Ledger journal not found';
    if (ledgerJournal.type !== 'general') return 'Ledger journal must be a miscellaneous journal';
    if (ledgerJournal.company_id && ledgerJournal.company_id !== company) {
      return 'Ledger journal must belong to the asset company';
    }
    if (ledgerJournal.journal_group_id !== asset.ledger_group_id) {
      return 'Ledger journal must belong to the selected multi-ledger';
    }
    if (asset.state !== 'cancel') {
      if ((mainVariant.company_id ?? 1) !== company) return 'Variant company must match the main asset company';
      if (cents(asset.original_value) !== cents(mainVariant.original_value)) return 'Variant original value must match the main asset';
      if (cents(asset.non_deductible_tax_value) !== cents(mainVariant.non_deductible_tax_value)) return 'Invalid non-deductible tax value';
      if ((asset.acquisition_date || null) !== (mainVariant.acquisition_date || null)) return 'Variant acquisition date must match the main asset';
      if (asset.state !== 'close' && hasDerivedAsset(db, mainVariant)) {
        return 'Close or cancel all ledger variants when transferring the main asset';
      }
      if ((db.records['account.asset'] ?? []).some((other) => (
        other.id !== asset.id && other.state !== 'cancel'
        && other.main_variant_id === asset.main_variant_id && other.ledger_group_id === asset.ledger_group_id
      ))) {
        return 'A ledger variant already exists for this asset and multi-ledger';
      }
    }
    if (!['draft', 'cancel'].includes(asset.state) && (['draft', 'cancel'].includes(mainVariant.state) || (isDisposedAsset(mainVariant) && !isDisposedAsset(asset)))) {
      return 'Confirm the main asset before confirming its ledger variant';
    }
    if (asset.state === 'cancel' && before?.state !== 'cancel' && ['open', 'paused'].includes(mainVariant.state)) {
      return 'Cannot cancel or delete a ledger variant while its main asset is running';
    }
  } else {
    const liveVariants = (db.records['account.asset'] ?? []).filter((other) => other.id !== asset.id && other.main_variant_id === asset.id && other.state !== 'cancel');
    for (const variant of liveVariants) {
      if ((variant.company_id ?? 1) !== company) return 'Variant company must match the main asset company';
      if (cents(variant.original_value) !== cents(asset.original_value)) return 'Variant original value must match the main asset';
      if ((variant.acquisition_date || null) !== (asset.acquisition_date || null)) return 'Variant acquisition date must match the main asset';
    }
    if (asset.state === 'draft' && liveVariants.some((v) => v.state !== 'draft')) {
      return 'Confirm the main asset before confirming its ledger variant';
    }
    if (asset.state === 'cancel' && liveVariants.length > 0) {
      return 'Cancel all ledger variants when cancelling the main asset';
    }
    if (hasDerivedAsset(db, asset) && liveVariants.some((v) => v.state !== 'close')) {
      return 'Close or cancel all ledger variants when transferring the main asset';
    }
  }
  if (asset.asset_group_id) {
    const group = read(db, 'account.asset.group', asset.asset_group_id);
    if (!group || (group.company_id ?? 1) !== company) return 'Asset group must belong to the asset company';
  }
  if ((asset.activation_date || asset.activation_opening_move_id || asset.activation_value != null) && !asset.activation_move_id) return 'Invalid asset activation entries';
  if (asset.activation_move_id && !before?.activation_move_id && before?.state !== 'open') return 'Invalid asset activation state';
  if (before?.activation_move_id && (before.activation_move_id !== asset.activation_move_id || before.activation_opening_move_id !== asset.activation_opening_move_id || before.activation_date !== asset.activation_date || cents(before.activation_value) !== cents(asset.activation_value) || before.state !== asset.state)) return 'Asset activation cannot be changed';
  if (before?.parent_id && before.parent_id !== asset.parent_id) return 'Asset parent cannot be changed';
  if (before?.gross_increase_move_id && before.gross_increase_move_id !== asset.gross_increase_move_id) return 'Gross increase entry cannot be changed';
  if (before?.origin_asset_id && (before.origin_asset_id !== asset.origin_asset_id || before.transfer_move_id !== asset.transfer_move_id)) return 'Asset transfer cannot be changed';
  if (asset.original_move_line_ids != null && (!Array.isArray(asset.original_move_line_ids) || asset.original_move_line_ids.some((source) => !source || typeof source !== 'object' || !Number.isSafeInteger(source.move_id) || source.move_id <= 0 || typeof source.line_identity !== 'string' || !source.line_identity.length))) return 'Invalid asset source journal item';
  const sources = assetSourceItems(asset);
  const previousSources = before ? assetSourceItems(before) : [];
  if (!asset.bill_id && !asset.main_variant_id && !sources.length && cents(asset.non_deductible_tax_value)) return 'Invalid non-deductible tax value';
  if (before && previousSources.length && JSON.stringify(previousSources) !== JSON.stringify(sources)) return 'Asset source journal item cannot be changed';
  if (sources.length && (asset.source_move_id !== sources[0].move_id || asset.source_line_identity !== sources[0].line_identity)) return 'Invalid asset source journal item';
  const sourceSetOrReactivated = sources.length && asset.state !== 'cancel'
    && (!before || !previousSources.length || before.state === 'cancel' || before.state !== asset.state || ['original_value', 'non_deductible_tax_value', 'account_asset_id', 'acquisition_date', 'revaluation_ids'].some((field) => JSON.stringify(asset[field] ?? null) !== JSON.stringify(before[field] ?? null)));
  if (sourceSetOrReactivated) {
    const sourceDb = asset.refund_disposal_move_id ? { ...db, records: { ...db.records, 'account.move': (db.records['account.move'] ?? []).filter((move) => move.id !== asset.refund_disposal_move_id) } } : db;
    let balance = 0;
    let sourceTax = 0;
    let earliest = null;
    const seen = new Set();
    for (const source of sources) {
      const key = JSON.stringify([source.move_id, source.line_identity]);
      if (seen.has(key)) return 'Invalid asset source journal item';
      seen.add(key);
      const { move, items } = sourceMoveJournalItems(db, source.move_id);
      const matches = items.filter((line) => line.line_identity === source.line_identity);
      const line = matches[0];
      if (!move || matches.length !== 1 || isPurchaseTaxItem(db, move, line) || !isValidFixedAssetAccount(read(db, 'account.account', line.account_id), company) || line.company_id !== company || line.account_id !== asset.account_asset_id || cents(line.debit) - cents(line.credit) <= 0) return 'Invalid asset source journal item';
      if (journalItemHasAsset(db, move, line, asset.id)) return 'Journal item already has an asset';
      const remainingBalance = cents(line.debit) - cents(line.credit) - cents(sourceJournalItemRefundedBase(sourceDb, move, line));
      if ((!before || before.state === 'cancel') && remainingBalance <= 0) return 'Invalid asset source journal item';
      balance += remainingBalance;
      sourceTax += legacyTax ? 0 : cents(sourceJournalItemTax(sourceDb, move, line));
      if (!earliest || line.date < earliest) earliest = line.date;
    }
    if (!before) {
      const requiredRefundIds = sources.flatMap((source) => {
        const { move, items } = sourceMoveJournalItems(db, source.move_id);
        const line = items.find((item) => item.line_identity === source.line_identity);
        return move && line ? sourceJournalItemRefundMoveIds(db, move, line) : [];
      });
      if (requiredRefundIds.some((id) => !(asset.refund_move_ids ?? []).includes(id))) return 'Invalid asset refund link';
    }
    const baseOrigCents = cents(asset.original_value) - (asset.revaluation_ids ?? []).reduce((sum, item) => sum + (read(db, 'account.move', item.move_id)?.move_type === 'in_refund' ? 0 : cents(item.amount)), 0);
    if (balance + sourceTax !== baseOrigCents || earliest !== asset.acquisition_date || cents(asset.refund_disposal_move_id ? before?.non_deductible_tax_value : asset.non_deductible_tax_value) !== sourceTax) return 'Invalid asset source journal item';
  } else if (!sources.length && (asset.source_move_id || asset.source_line_identity)) return 'Invalid asset source journal item';
  if (asset.parent_id) {
    const parent = read(db, 'account.asset', asset.parent_id);
    const move = read(db, 'account.move', asset.gross_increase_move_id);
    const original = cents(asset.original_value) - (asset.revaluation_ids ?? []).reduce((sum, item) => sum + cents(item.amount), 0);
    if (!parent || parent.id === asset.id || (parent.company_id ?? 1) !== company || !move || move.state !== 'posted' || move.move_type !== 'entry' || (move.company_id ?? 1) !== company || move.date !== asset.acquisition_date || !(move.line_ids ?? []).some((line) => line.account_id === asset.account_asset_id && cents(line.debit) - cents(line.credit) === original) || (db.records['account.asset'] ?? []).some((other) => other.id !== asset.id && other.gross_increase_move_id === move.id)) return 'Invalid gross increase parent or entry';
  }
  if (asset.origin_asset_id) {
    const origin = read(db, 'account.asset', asset.origin_asset_id);
    const amount = cents(asset.original_value) - (asset.revaluation_ids ?? []).reduce((sum, item) => sum + cents(item.amount), 0);
    const transfer = read(db, 'account.move', asset.transfer_move_id);
    const duplicate = (db.records['account.asset'] ?? []).some((other) => other.id !== asset.id && other.state !== 'cancel' && other.origin_asset_id === asset.origin_asset_id);
    if (duplicate) return 'Activation parent already has a child asset';
    if (!origin || origin.id === asset.id || (origin.company_id ?? 1) !== company || !isValidFixedAssetAccount(read(db, 'account.account', asset.account_asset_id), company) || amount !== cents(origin.original_value) - cents(origin.already_depreciated) - postedCents(origin) || asset.acquisition_date < origin.acquisition_date) return 'Invalid asset transfer';
    if (origin.account_asset_id !== asset.account_asset_id && (!transfer || transfer.state !== 'posted' || transfer.move_type !== 'entry' || (transfer.company_id ?? 1) !== company || transfer.date !== asset.acquisition_date || !(transfer.line_ids ?? []).some((line) => line.account_id === origin.account_asset_id && cents(line.credit) - cents(line.debit) === amount) || !(transfer.line_ids ?? []).some((line) => line.account_id === asset.account_asset_id && cents(line.debit) - cents(line.credit) === amount))) return 'Invalid asset transfer';
  }
  if (asset.activation_move_id) {
    const close = read(db, 'account.move', asset.activation_move_id);
    const opening = read(db, 'account.move', asset.activation_opening_move_id);
    const amount = cents(asset.activation_value);
    const accumulated = cents(asset.original_value) - amount;
    const has = (move, account, side, value) => (move?.line_ids ?? []).some((line) => line.account_id === account && cents(line[side]) === value);
    if (asset.state !== 'close' || amount <= 0 || amount !== cents(asset.original_value) - cents(asset.already_depreciated) - postedCents(asset) || !close || !opening || close.state !== 'posted' || opening.state !== 'posted' || !asset.activation_date || (asset.acquisition_date && asset.activation_date < asset.acquisition_date) || (asset.depreciation_ids ?? []).some((l) => l.posted && l.date > asset.activation_date) || (asset.revaluation_ids ?? []).some((r) => r.date > asset.activation_date) || close.date !== asset.activation_date || opening.date !== asset.activation_date || (close.company_id ?? 1) !== company || (opening.company_id ?? 1) !== company || !has(close, asset.account_asset_id, 'credit', cents(asset.original_value)) || !has(close, asset.account_asset_id, 'debit', amount) || (accumulated > 0 && !has(close, asset.account_depreciation_id, 'debit', accumulated)) || !has(opening, asset.account_asset_id, 'credit', amount)) return 'Invalid asset activation entries';
  }

  // Q4: Disposal field rules and move verification
  if (before?.disposal_date && (before.refund_disposal_move_id ?? null) !== (asset.refund_disposal_move_id ?? null)) return 'Disposal fields cannot be modified once set';
  if (asset.refund_disposal_move_id && !asset.disposal_date) return 'Disposal date is required when disposing of an asset';
  if (!asset.main_variant_id && asset.recovery_adjustment_move_id != null) return 'Disposal fields cannot be modified once set';
  const hasDisposal = asset.disposal_date != null && asset.disposal_date !== '';
  const hasSale = asset.sale_value != null && asset.sale_value !== '';
  const hasDisposalMove = asset.disposal_move_id != null;
  const hasRecoveryAdjMove = asset.recovery_adjustment_move_id != null;
  const hasSaleInvoice = asset.sale_invoice_id != null;
  const hasSaleLine = asset.sale_invoice_line != null && asset.sale_invoice_line !== '';
  const hasSaleLines = (asset.sale_invoice_line_ids ?? []).length > 0;
  const hasAnyDisposal = hasDisposal || hasSale || hasDisposalMove || hasRecoveryAdjMove || hasSaleInvoice || hasSaleLine || hasSaleLines;

  const beforeHasDisposal = before?.disposal_date != null && before.disposal_date !== '';
  const beforeHasSale = before?.sale_value != null && before.sale_value !== '';
  const beforeHasDisposalMove = before?.disposal_move_id != null;
  const beforeHasRecoveryAdjMove = before?.recovery_adjustment_move_id != null;
  const beforeHasSaleInvoice = before?.sale_invoice_id != null;
  const beforeHasSaleLine = before?.sale_invoice_line != null && before.sale_invoice_line !== '';
  const beforeHadAnyDisposal = beforeHasDisposal || beforeHasSale || beforeHasDisposalMove || beforeHasRecoveryAdjMove || beforeHasSaleInvoice || beforeHasSaleLine || (before?.sale_invoice_line_ids ?? []).length > 0;

  if (beforeHadAnyDisposal) {
    // Legacy closed assets or already-disposed assets: disposal fields are immutable once set
    const sameDate = (asset.disposal_date || null) === (before.disposal_date || null);
    const sameSale = (asset.sale_value == null || asset.sale_value === '' ? null : cents(asset.sale_value)) === (before.sale_value == null || before.sale_value === '' ? null : cents(before.sale_value));
    const sameMove = (asset.disposal_move_id ?? null) === (before.disposal_move_id ?? null);
    const sameInvoice = (asset.sale_invoice_id ?? null) === (before.sale_invoice_id ?? null);
    const sameLine = (asset.sale_invoice_line == null || asset.sale_invoice_line === '' ? null : Number(asset.sale_invoice_line)) === (before.sale_invoice_line == null || before.sale_invoice_line === '' ? null : Number(before.sale_invoice_line));
    if (!sameDate || !sameSale || !sameMove || !sameInvoice || !sameLine || JSON.stringify(asset.sale_invoice_line_ids ?? []) !== JSON.stringify(before.sale_invoice_line_ids ?? [])) {
      return 'Disposal fields cannot be modified once set';
    }
    if ((asset.recovery_adjustment_move_id ?? null) !== (before.recovery_adjustment_move_id ?? null)) {
      if (before.recovery_adjustment_move_id != null || !asset.main_variant_id || !mainVariant || !isDisposedAsset(mainVariant)) {
        return 'Disposal fields cannot be modified once set';
      }
      if (!asset.account_recovery_id) {
        return 'Configure the recovery account for excess variant depreciation';
      }
      const adjMove = read(db, 'account.move', asset.recovery_adjustment_move_id);
      if (!adjMove || adjMove.state !== 'posted' || (adjMove.company_id ?? 1) !== company) {
        return 'Disposal move must be a posted entry in the asset company';
      }
      if (disposalMoveShared(db, asset, asset.recovery_adjustment_move_id)) {
        return 'Disposal move cannot be shared with another asset';
      }
      const expectedExcess = Math.max(0, (postedCents(asset) + cents(asset.already_depreciated)) - (postedCents(mainVariant) + cents(mainVariant.already_depreciated)));
      const priorBooked = bookedRecoveryOnMove(db, asset, asset.disposal_move_id);
      const delta = expectedExcess - priorBooked;
      if (delta === 0) {
        return 'Variant disposal without excess depreciation cannot link a disposal entry';
      }
      const depMatch = (adjMove.line_ids ?? []).some(
        (l) => l.account_id === asset.account_depreciation_id && (delta > 0 ? cents(l.debit) === delta && !cents(l.credit) : cents(l.credit) === -delta && !cents(l.debit)),
      );
      const recMatch = (adjMove.line_ids ?? []).some(
        (l) => l.account_id === asset.account_recovery_id && (delta > 0 ? cents(l.credit) === delta && !cents(l.debit) : cents(l.debit) === -delta && !cents(l.credit)),
      );
      if (!depMatch || !recMatch || adjMove.journal_id !== asset.ledger_journal_id) {
        return 'Variant disposal move must reverse excess depreciation through the recovery account';
      }
    }
  } else if (hasAnyDisposal) {
    // Disposal fields are being first set
    if (asset.state !== 'close' || !before?.state || before.state === 'draft') {
      return 'Disposal fields can only be set through Sell or Dispose';
    }
    if (!hasDisposal) {
      return 'Disposal date is required when disposing of an asset';
    }
    if (asset.recovery_adjustment_move_id != null) {
      return 'Disposal fields cannot be modified once set';
    }
    if (asset.main_variant_id) {
      if (cents(asset.sale_value) > 0 || hasSaleInvoice || hasSaleLine || hasSaleLines) {
        return 'Disposal fields can only be set through Sell or Dispose';
      }
      const variantAccumulated = postedCents(asset) + cents(asset.already_depreciated);
      const mainAccumulated = accruedDepreciationCentsAt(db, mainVariant, asset.disposal_date);
      const excess = Math.max(0, variantAccumulated - mainAccumulated);
      if (excess > 0) {
        if (!asset.account_recovery_id) {
          return 'Configure the recovery account for excess variant depreciation';
        }
        if (!asset.disposal_move_id) {
          return 'Disposal move is required when disposing of an asset';
        }
        const dispMove = read(db, 'account.move', asset.disposal_move_id);
        if (!dispMove || dispMove.state !== 'posted' || (dispMove.company_id ?? 1) !== company) {
          return 'Disposal move must be a posted entry in the asset company';
        }
        const depDebit = (dispMove.line_ids ?? []).some(
          (l) => l.account_id === asset.account_depreciation_id && cents(l.debit) === excess && (cents(l.credit) || 0) === 0,
        );
        const recCredit = (dispMove.line_ids ?? []).some(
          (l) => l.account_id === asset.account_recovery_id && cents(l.credit) === excess && (cents(l.debit) || 0) === 0,
        );
        if (!depDebit || !recCredit || dispMove.journal_id !== asset.ledger_journal_id) {
          return 'Variant disposal move must reverse excess depreciation through the recovery account';
        }
        if (disposalMoveShared(db, asset, asset.disposal_move_id)) {
          return 'Disposal move cannot be shared with another asset';
        }
      } else if (asset.disposal_move_id != null) {
        return 'Variant disposal without excess depreciation cannot link a disposal entry';
      }
    } else {
      const variants = (db.records['account.asset'] ?? []).filter((other) => other.id !== asset.id && other.main_variant_id === asset.id);
      if (variants.some((v) => v.state !== 'cancel' && !v.disposal_date)) {
        return 'Dispose or cancel all ledger variants when disposing of the main asset';
      }
      if (!asset.disposal_move_id) {
        return 'Disposal move is required when disposing of an asset';
      }
      const dispMove = read(db, 'account.move', asset.disposal_move_id);
      if (!dispMove || dispMove.state !== 'posted' || (dispMove.company_id ?? 1) !== company) {
        return 'Disposal move must be a posted entry in the asset company';
      }
      const origCents = cents(asset.original_value);
      const accumulated = postedCents(asset) + cents(asset.already_depreciated);
      for (const variant of variants) {
        if (variant.state === 'cancel') continue;
        const vExcess = Math.max(0, postedCents(variant) + cents(variant.already_depreciated) - accumulated);
        if (netVariantRecovery(db, variant) !== vExcess) {
          return 'Variant disposal move must reverse excess depreciation through the recovery account';
        }
      }
      const fixedCredit = (dispMove.line_ids ?? []).find(
        (l) => l.account_id === asset.account_asset_id && cents(l.credit) === origCents && (cents(l.debit) || 0) === 0,
      );
      if (!fixedCredit || asset.refund_disposal_move_id) {
        const refund = read(db, 'account.move', asset.refund_disposal_move_id);
        const bill = read(db, 'account.move', asset.bill_id);
        const source = bill?.invoice_line_ids?.[asset.bill_line];
        const refundAmount = cents(refundLineAssetCredit(db, source, refund, asset.account_asset_id));
        const refs = assetSourceItems(asset);
        const manualRefund = refs.length > 0 && refs.some((ref) => ref.move_id === refund?.reversed_entry_id) && refs.every((ref) => {
          const { move, items } = sourceMoveJournalItems(db, ref.move_id);
          const item = items.find((line) => line.line_identity === ref.line_identity);
          return move && item && cents(item.debit) - cents(item.credit) === cents(sourceJournalItemRefundedBase(db, move, item)) && (before?.non_deductible_tax_value == null || cents(sourceJournalItemTax(db, move, item)) === 0);
        });
        const fixedRefund = (refund?.line_ids ?? []).filter((line) => line.account_id === asset.account_asset_id).reduce((sum, line) => sum + cents(line.credit) - cents(line.debit), 0) >= origCents;
        const depDebit = (dispMove.line_ids ?? []).some((line) => line.account_id === asset.account_depreciation_id && cents(line.debit) === accumulated);
        const gainId = read(db, 'res.company', company)?.gain_account_id;
        const gainCredit = (dispMove.line_ids ?? []).some((line) => line.account_id === gainId && cents(line.credit) === accumulated);
        if (!refund || refund.state !== 'posted' || refund.move_type !== 'in_refund' || (!manualRefund && refund.reversed_entry_id !== asset.bill_id) || (refund.company_id ?? 1) !== company || (!manualRefund && refundAmount < origCents) || !fixedRefund || !depDebit || !gainCredit) {
          return 'Disposal move must credit the fixed asset account by the asset original value';
        }
      }
      const rootId = rootAssetId(db, asset);
      if (disposalMoveShared(db, asset, asset.disposal_move_id, rootId)) {
        return 'Disposal move cannot be shared with another asset';
      }
      if (hasSaleLines) {
        if (hasSaleInvoice || hasSaleLine) return 'Disposal fields can only be set through Sell or Dispose';
        const seen = new Set();
        const accounts = new Map();
        let total = 0;
        for (const selected of asset.sale_invoice_line_ids) {
          const key = `${selected.invoice_id}:${selected.line_index}`;
          if (seen.has(key)) return 'Sale invoice line already used by another asset disposal';
          seen.add(key);
          const invoice = read(db, 'account.move', selected.invoice_id);
          const info = saleInvoiceLineInfo(invoice, selected.line_index);
          const { error } = saleInvoiceError(db, asset, { invoice, invoiceLine: selected.line_index, date: asset.disposal_date, saleValue: info?.amount / 100 });
          if (error) return error;
          total += info.amount;
          accounts.set(info.accountId, (accounts.get(info.accountId) ?? 0) + info.amount);
        }
        if (total !== cents(asset.sale_value)) return 'Sale price must match the invoice line amount';
        const linkedChildren = (db.records['account.asset'] ?? []).filter((a) => {
          if (a.id === asset.id || rootAssetId(db, a) !== rootId) return false;
          return a.disposal_move_id === asset.disposal_move_id;
        });
        const totalOrig = origCents + linkedChildren.reduce((sum, c) => sum + cents(c.original_value), 0);
        const totalAcc = accumulated + linkedChildren.reduce((sum, c) => sum + postedCents(c) + cents(c.already_depreciated), 0);
        const netLoss = totalOrig - totalAcc - cents(asset.sale_value);
        for (const [account, amount] of accounts) {
          let otherDebit = 0;
          if (asset.account_asset_id === account) otherDebit -= origCents;
          if (asset.account_depreciation_id === account) otherDebit += accumulated;
          for (const c of linkedChildren) {
            if (c.account_asset_id === account) otherDebit -= cents(c.original_value);
            if (c.account_depreciation_id === account) otherDebit += (postedCents(c) + cents(c.already_depreciated));
          }
          if (netLoss !== 0) {
            const lossLine = (dispMove.line_ids ?? []).find((l) => (
              netLoss > 0
                ? (cents(l.debit) === netLoss && (cents(l.credit) || 0) === 0)
                : (cents(l.credit) === -netLoss && (cents(l.debit) || 0) === 0)
            ) && l.account_id === account && l.account_id !== asset.account_asset_id && !linkedChildren.some((c) => c.account_asset_id === l.account_id));
            if (lossLine) otherDebit += netLoss;
          }
          const debit = (dispMove.line_ids ?? []).filter((line) => line.account_id === account).reduce((sum, line) => sum + cents(line.debit) - cents(line.credit), 0);
          if (debit - otherDebit !== amount) return 'Disposal move must book the sale on the sale invoice line account';
        }
      } else if (asset.sale_invoice_id != null) {
        const saleInv = read(db, 'account.move', asset.sale_invoice_id);
        const { error, lineInfo } = saleInvoiceError(db, asset, { invoice: saleInv, invoiceLine: asset.sale_invoice_line, date: asset.disposal_date, saleValue: asset.sale_value });
        if (error) return error;
        if (lineInfo.amount > 0) {
          const saleDebit = (dispMove.line_ids ?? []).find(
            (l) => l.account_id === lineInfo.accountId && cents(l.debit) === lineInfo.amount && (cents(l.credit) || 0) === 0,
          );
          if (!saleDebit) {
            return 'Disposal move must book the sale on the sale invoice line account';
          }
        }
      } else {
        if (asset.sale_invoice_line != null && asset.sale_invoice_line !== '') {
          return 'Sale invoice line must be empty without a sale invoice';
        }
        if (cents(asset.sale_value) > 0) {
          return 'Select the customer invoice for this sale';
        }
      }
    }
  } else if (asset.state !== 'close' && (hasDisposal || hasSale)) {
    return 'Disposal fields can only be set through Sell or Dispose';
  }

  const afterLines = asset.depreciation_ids ?? [];

  // Non-draft asset checks
  if (before?.state && before.state !== 'draft') {
    // G1: Cannot reset confirmed asset to draft
    if (asset.state === 'draft' && (!canResetAsset(db, before) || (asset.depreciation_ids ?? []).some((line) => line.posted))) {
      return 'Cannot reset a confirmed asset to draft';
    }

    if (isDisposedAsset(before) && asset.state === 'cancel') {
      return 'Cannot cancel a disposed asset';
    }
    const refundRoot = before.main_variant_id ? read(db, 'account.asset', before.main_variant_id) : before;
    const refundSources = assetSourceItems(refundRoot ?? {});
    const fullyRefundedSources = refundSources.length > 0 && refundSources.every((source) => {
      const { move, items } = sourceMoveJournalItems(db, source.move_id);
      const item = items.find((line) => line.line_identity === source.line_identity);
      return move && item && cents(item.debit) - cents(item.credit) - cents(sourceJournalItemRefundedBase(db, move, item)) === 0 && (refundRoot.non_deductible_tax_value == null || cents(sourceJournalItemTax(db, move, item)) === 0);
    });
    if ((before.state === 'open' || (Boolean(before.main_variant_id) && ['paused', 'close'].includes(before.state) && !isDisposedAsset(before))) && asset.state === 'cancel' && (before.origin_asset_id || before.parent_id || isTransferredAsset(db, before) || search(db, 'account.asset').some((child) => child.parent_id === before.id || child.origin_asset_id === before.id) || ((before.depreciation_ids ?? []).some((line) => line.posted) || (before.revaluation_ids ?? []).some((entry) => entry.move_id)) && (asset.depreciation_ids ?? []).some((line) => !line.posted) || [...(before.depreciation_ids ?? []).filter((line) => line.posted).map((line) => line.move_id), ...(before.revaluation_ids ?? []).filter((entry) => entry.move_id && !(fullyRefundedSources && read(db, 'account.move', entry.move_id)?.move_type === 'in_refund' && refundSources.some((source) => source.move_id === read(db, 'account.move', entry.move_id)?.reversed_entry_id))).map((entry) => entry.move_id)].some((id) => !hasAssetReversal(db, id)))) {
      return 'Cannot cancel an asset with posted entries or linked assets';
    }

    if (before.state === 'close' && ['open', 'paused'].includes(asset.state)) {
      const reopenErr = reopenAssetError(db, before, asset);
      if (reopenErr) return reopenErr;
    }

    // G2: Immutable core fields
    for (const field of IMMUTABLE_ASSET_FIELDS) {
      if (field === 'already_depreciated') {
        if (cents(asset.already_depreciated) !== cents(before.already_depreciated)) {
          return 'Cannot modify core asset fields once confirmed';
        }
      } else if (field === 'prorata') {
        if (Boolean(asset.prorata) !== Boolean(before.prorata)) {
          return 'Cannot modify core asset fields once confirmed';
        }
      } else if (field === 'method_progress_factor') {
        if (Number(asset.method_progress_factor || 0) !== Number(before.method_progress_factor || 0)) {
          return 'Cannot modify core asset fields once confirmed';
        }
      } else if ((asset[field] ?? null) !== (before[field] ?? null)) {
        return 'Cannot modify core asset fields once confirmed';
      }
    }

    // Q1: Posted depreciation lines immutability on EVERY write
    const beforePosted = (before.depreciation_ids ?? []).filter((l) => l.posted);
    for (const bp of beforePosted) {
      const ap = afterLines.find((l) => l.date === bp.date);
      if (!ap) {
        return 'Posted depreciation lines cannot be modified';
      }
      if (cents(ap.amount) !== cents(bp.amount)) {
        return 'Posted depreciation lines cannot be modified';
      }
      if (ap.posted && ap.move_id === bp.move_id) {
        continue;
      }
      // Exception: reverseDepreciation moves line from posted -> unposted when move is reversed by a posted reversal,
      // on a running asset only: a paused one is resumed first.
      if (!ap.posted && ap.move_id === null && before.state !== 'paused') {
        const hasReversal = (db.records['account.move'] ?? []).some(
          (m) => m.state === 'posted'
            && m.reversed_entry_id === bp.move_id
            && (!asset.main_variant_id || !asset.ledger_journal_id || m.journal_id === asset.ledger_journal_id),
        );
        if (hasReversal) {
          continue;
        }
      }
      return 'Posted depreciation lines cannot be modified';
    }

    // Q3: revaluation_ids prefix immutability and move verification
    const beforeRevals = before.revaluation_ids ?? [];
    const afterRevals = asset.revaluation_ids ?? [];
    if (afterRevals.length < beforeRevals.length) {
      return 'Existing value adjustments cannot be removed';
    }
    for (let i = 0; i < beforeRevals.length; i++) {
      const br = beforeRevals[i];
      const ar = afterRevals[i];
      if (!ar || ar.date !== br.date || cents(ar.amount) !== cents(br.amount) || ar.move_id !== br.move_id) {
        return 'Existing value adjustments cannot be modified';
      }
    }
    const newRevals = afterRevals.slice(beforeRevals.length);
    for (const r of newRevals) {
      const amtCents = cents(r.amount);
      if (amtCents !== 0) {
        if (!r.move_id) {
          return 'Value adjustment must reference a posted move in the asset company';
        }
        const move = read(db, 'account.move', r.move_id);
        if (!move || move.state !== 'posted' || (move.company_id ?? 1) !== company) {
          return 'Value adjustment must reference a posted move in the asset company';
        }
        const fixedAcc = asset.account_asset_id;
        if (amtCents > 0) {
          const hasDebit = (move.line_ids ?? []).some(
            (ml) => ml.account_id === fixedAcc && cents(ml.debit) === amtCents && (cents(ml.credit) || 0) === 0,
          );
          if (!hasDebit) {
            return 'Value adjustment move must book the adjustment amount on the fixed asset account';
          }
        } else {
          const hasCredit = (move.line_ids ?? []).some(
            (ml) => ml.account_id === fixedAcc && cents(ml.credit) === -amtCents && (cents(ml.debit) || 0) === 0,
          );
          const root = asset.main_variant_id ? read(db, 'account.asset', asset.main_variant_id) : asset;
          const linkedRefund = move.move_type === 'in_refund' && (root?.bill_id === move.reversed_entry_id || assetSourceItems(root ?? {}).some((source) => source.move_id === move.reversed_entry_id));
          const bill = linkedRefund ? read(db, 'account.move', move.reversed_entry_id) : null;
          let sourceLines = root?.bill_id === bill?.id ? [bill?.invoice_line_ids?.[root.bill_line]] : [];
          if (bill && !root?.bill_id) {
            sourceLines = assetSourceItems(root ?? {}).filter((source) => source.move_id === bill.id).flatMap((source) => {
              const { items } = sourceMoveJournalItems(db, source.move_id);
              const item = items.find((line) => line.line_identity === source.line_identity);
              return (item?.invoice_sources ?? []).map((entry) => bill.invoice_line_ids?.[entry.index]);
            });
          }
          const attributed = sourceLines.reduce((sum, line) => sum + cents(refundLineAssetCredit(db, line, move, fixedAcc)), 0);
          if (linkedRefund ? attributed !== -amtCents : !hasCredit) {
            return 'Value adjustment move must book the adjustment amount on the fixed asset account';
          }
        }
      }
    }
    const addedRevalCents = newRevals.reduce((s, r) => s + cents(r.amount), 0);
    const origDeltaCents = cents(asset.original_value) - cents(before.original_value);
    if (origDeltaCents !== addedRevalCents) {
      return 'Original value change must match recorded value adjustments';
    }

    // G3: Board totals consistency when original_value, salvage_value or method_number changed
    const origChanged = origDeltaCents !== 0;
    const salvageChanged = cents(asset.salvage_value) !== cents(before.salvage_value);
    const methodNumChanged = asset.method_number !== before.method_number;
    const methodPeriodChanged = asset.method_period !== before.method_period;
    const methodModeChanged = (asset.method_mode ?? 'duration') !== (before.method_mode ?? 'duration');
    const methodRateChanged = (asset.method_rate ?? null) !== (before.method_rate ?? null);
    if (methodPeriodChanged && JSON.stringify(afterLines.filter((l) => !l.posted)) === JSON.stringify((before.depreciation_ids ?? []).filter((l) => !l.posted))) {
      return 'Cannot modify core asset fields once confirmed';
    }
    if ((methodModeChanged || methodRateChanged) && JSON.stringify(afterLines.filter((l) => !l.posted)) === JSON.stringify((before.depreciation_ids ?? []).filter((l) => !l.posted))) {
      const unposted = afterLines.filter((l) => !l.posted);
      const posted = afterLines.filter((l) => l.posted);
      const expectedPeriods = asset.method_mode === 'rate' ? (Number(asset.method_rate) > 0 ? 1 / Number(asset.method_rate) : 0) : unposted.length;
      const expectedBoard = asset.method !== 'no_depreciation' && expectedPeriods > 0
        ? depreciationBoard(asset, {
            periods: expectedPeriods,
            dates: unposted.map((l) => l.date),
            startDate: posted.length ? posted.at(-1).date : null,
            remainingBase: cents(asset.original_value) - cents(asset.salvage_value) - cents(asset.already_depreciated) - postedCents(asset),
            initialCumulated: cents(asset.already_depreciated) + postedCents(asset),
          })
        : [];
      const matchesExpected = expectedBoard.length === unposted.length
        && expectedBoard.every((line, i) => line.date === unposted[i].date && cents(line.amount) === cents(unposted[i].amount));
      if (!matchesExpected) {
        return 'Cannot modify core asset fields once confirmed';
      }
    }
    if (origChanged || salvageChanged || methodNumChanged || methodPeriodChanged || methodModeChanged || methodRateChanged) {
      if (asset.method === 'no_depreciation') {
        if (afterLines.length > 0) {
          return 'Depreciation board is inconsistent with asset values';
        }
      } else {
        const boardCents = afterLines.filter((l) => !l.cancelled).reduce((s, l) => s + cents(l.amount), 0);
        const expectedCents = cents(asset.original_value) - cents(asset.salvage_value) - cents(asset.already_depreciated);
        if (boardCents !== expectedCents) {
          return 'Depreciation board is inconsistent with asset values';
        }
        if (methodNumChanged) {
          const nonCancelledCount = afterLines.filter((l) => !l.cancelled).length;
          const expectedCount = Math.ceil(Number(asset.method_number));
          if (nonCancelledCount !== expectedCount && nonCancelledCount !== expectedCount + 1) {
            return 'Depreciation board is inconsistent with asset duration';
          }
        }
      }
    }
  }

  // Q2: A line may become posted:true (newly, or appear already posted) only if its move_id references a posted move
  const beforePostedSet = new Set(
    (before?.depreciation_ids ?? [])
      .filter((l) => l.posted)
      .map((l) => `${l.date}:${cents(l.amount)}:${l.move_id}`),
  );
  const afterPosted = afterLines.filter((l) => l.posted);
  for (const ap of afterPosted) {
    const key = `${ap.date}:${cents(ap.amount)}:${ap.move_id}`;
    if (beforePostedSet.has(key)) {
      continue;
    }
    if (!ap.move_id) {
      return 'Depreciation move must be a posted entry debiting depreciation expense and crediting depreciation account';
    }
    const move = read(db, 'account.move', ap.move_id);
    if (!move || move.state !== 'posted' || (move.company_id ?? 1) !== company) {
      return 'Depreciation move must be a posted entry debiting depreciation expense and crediting depreciation account';
    }
    if (asset.main_variant_id && asset.ledger_journal_id && move.journal_id !== asset.ledger_journal_id) {
      return 'Variant depreciation move must be posted on its ledger journal';
    }
    const lineCents = cents(ap.amount);
    if (lineCents < 0) {
      const additions = (asset.revaluation_ids ?? []).slice((before?.revaluation_ids ?? []).length);
      const root = asset.main_variant_id ? mainVariant : asset;
      const refund = additions.map((entry) => read(db, 'account.move', entry.move_id)).find((entry) => entry?.state === 'posted' && entry.move_type === 'in_refund' && (root?.bill_id === entry.reversed_entry_id || assetHasSourceMove(root, entry.reversed_entry_id)));
      const excess = Math.max(0, postedCents(before ?? {}) + cents(before?.already_depreciated) - cents(asset.original_value));
      if (!refund || -lineCents !== excess) return 'Depreciation reversal must match the excess from a vendor refund';
    }
    const expLine = (move.line_ids ?? []).find(
      (ml) => ml.account_id === asset.account_depreciation_expense_id && (lineCents < 0 ? cents(ml.credit) === -lineCents && !cents(ml.debit) : cents(ml.debit) === lineCents && !cents(ml.credit)),
    );
    const depLine = (move.line_ids ?? []).find(
      (ml) => ml.account_id === asset.account_depreciation_id && (lineCents < 0 ? cents(ml.debit) === -lineCents && !cents(ml.credit) : cents(ml.credit) === lineCents && !cents(ml.debit)),
    );
    if (!expLine || !depLine) {
      return 'Depreciation move must be a posted entry debiting depreciation expense and crediting depreciation account';
    }
    if (afterLines.filter((l) => l.move_id === ap.move_id).length !== 1) {
      return 'Depreciation move cannot be shared between board lines';
    }
    const otherAssetShares = (db.records['account.asset'] ?? []).some(
      (a) => a.id !== asset.id && (a.depreciation_ids ?? []).some((l) => l.move_id === ap.move_id),
    );
    if (otherAssetShares) {
      return 'Depreciation move cannot be shared between board lines';
    }
  }

  if (asset.model_id) {
    const model = read(db, 'account.asset.model', asset.model_id);
    if (!model && (!before || asset.model_id !== before.model_id)) {
      return 'Select an existing depreciation model';
    }
    if (model?.company_id && model.company_id !== company) {
      return 'Depreciation model must belong to the asset company';
    }
  }

  // G5: bill_id and journal_id validation
  if (vals && 'bill_id' in vals && vals.bill_id !== (before?.bill_id ?? null) && vals.bill_id != null) {
    const bill = read(db, 'account.move', vals.bill_id);
    if (!bill || bill.state !== 'posted' || bill.move_type !== 'in_invoice' || (bill.company_id ?? 1) !== company) {
      return 'Select a posted vendor bill in the asset company';
    }
    if (asset.partner_id && bill.partner_id && bill.partner_id !== asset.partner_id) {
      return 'Select a posted vendor bill for the asset vendor';
    }
  }

  if (vals && 'journal_id' in vals && vals.journal_id !== (before?.journal_id ?? null) && vals.journal_id != null) {
    const j = read(db, 'account.journal', vals.journal_id);
    if (!j) return 'Asset journal not found';
    if (j.type !== 'general') return 'Asset journal must be a miscellaneous journal';
  }

  return null;
}

export function assetGuard(db, before, asset, _ctx, vals) {
  const accErr = assetAccountGuard(db, before, asset);
  if (accErr) return accErr;
  return validateAssetIntegrity(db, before, asset, vals);
}

/** End date of period `i` counted from the acquisition period. */
function periodEnd(y, m, yearly, i) {
  if (yearly) return `${y + i}-12-31`;
  return monthEnd(y + Math.floor((m - 1 + i) / 12), ((m - 1 + i) % 12) + 1);
}

export function assetProrataComputation(asset) {
  return asset?.prorata_computation_type ?? (asset?.prorata ? 'daily_computation' : 'none');
}

/** Default prorata start date for an acquisition date, period length ('1' or '12'), and computation type. */
export function defaultProrataDate(acquisitionDate, methodPeriod = '12', computation = 'none') {
  if (!acquisitionDate) return null;
  if (computation !== 'none') return acquisitionDate;
  const yearly = String(methodPeriod) === '12';
  return `${acquisitionDate.slice(0, yearly ? 4 : 7)}${yearly ? '-01-01' : '-01'}`;
}

export function addMonthsClamped(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const targetY = y + Math.floor((m - 1 + months) / 12);
  const targetM = ((m - 1 + months) % 12) + 1;
  const maxDay = Number(monthEnd(targetY, targetM).slice(-2));
  return `${targetY}-${pad2(targetM)}-${pad2(Math.min(d, maxDay))}`;
}

export function syncMethodRateAndDuration(r, key) {
  if ((key === 'method_number' || key === 'method_mode') && r.method_mode !== 'rate') {
    return { method_rate: Number(r.method_number) > 0 ? 1 / Number(r.method_number) : 0 };
  }
  if ((key === 'method_rate' || key === 'method_mode') && r.method_mode === 'rate') {
    return { method_number: Number(r.method_rate) > 0 ? 1 / Number(r.method_rate) : 0 };
  }
  return {};
}

/** Share of the first period still ahead on the acquisition date (1 when prorata is off). */
function firstFraction(asset, y, m, yearly, computation = assetProrataComputation(asset)) {
  if (computation === 'none') return 1;
  const date = asset.prorata_date || asset.acquisition_date;
  if (computation === 'constant_periods') {
    const [, month, day] = date.split('-').map(Number);
    const endDay = Number(periodEnd(y, m, false, 0).slice(-2));
    const monthFraction = (endDay - day + 1) / endDay;
    return yearly ? (12 - month + monthFraction) / 12 : monthFraction;
  }
  const start = yearly ? `${y}-01-01` : `${y}-${pad2(m)}-01`;
  const end = periodEnd(y, m, yearly, 0);
  const length = dayNumber(end) - dayNumber(start) + 1;
  return (dayNumber(end) - dayNumber(date) + 1) / length;
}

/** Depreciation lines dated at period ends; the last line absorbs rounding so the total equals the base. */
export function depreciationBoard(asset, { periods: overridePeriods = null, dates = null, startDate = null, remainingBase = null, initialCumulated = null } = {}) {
  if (asset.method === 'no_depreciation') return [];
  const n = overridePeriods != null ? Number(overridePeriods) : asset.method === 'linear' && asset.method_mode === 'rate' ? 1 / Number(asset.method_rate) : Number(asset.method_number);
  const yearly = String(asset.method_period) === '12';
  const anchor = dates?.length ? dates.at(-1) : startDate;
  const [y, m] = (anchor || asset.prorata_date || asset.acquisition_date || today()).split('-').map(Number);
  const base = remainingBase != null ? remainingBase : cents(asset.original_value) - cents(asset.salvage_value) - cents(asset.already_depreciated);
  const computation = assetProrataComputation(asset);
  const frac = overridePeriods != null ? 1 : firstFraction(asset, y, m, yearly, computation);
  const periods = Math.ceil(n + (frac < 1 ? 1 - frac : 0));
  const rate = (Number(asset.method_progress_factor) || 0) / (yearly ? 1 : 12);
  const method = asset.method || 'linear';
  let remaining = base;
  let cumulated = initialCumulated != null ? initialCumulated : cents(asset.already_depreciated);
  const dailyStart = asset.prorata_date || asset.acquisition_date;
  let dailyLength = 0;
  if (overridePeriods == null && asset.prorata_computation_type === 'daily_computation' && method === 'linear') {
    const end = addMonthsClamped(dailyStart, Math.round(n * (yearly ? 12 : 1)));
    dailyLength = dayNumber(end) - dayNumber(dailyStart);
  }
  return Array.from({ length: periods }, (_, i) => {
    const elapsed = i === 0 ? 0 : frac + i - 1;
    const len = Math.min(i === 0 ? frac : 1, n - elapsed);
    const linear = Math.round((base / n) * len);
    const remainingLinear = Math.round((remaining * len) / (n - elapsed));
    const declining = Math.round(remaining * rate * len);
    const offset = dates?.length ? i - dates.length + 1 : anchor ? i + 1 : i;
    const date = dates?.[i] ?? periodEnd(y, m, yearly, offset);
    const dailyDue = dailyLength ? Math.round(base * Math.min(dailyLength, dayNumber(date) - dayNumber(dailyStart) + 1) / dailyLength) - (base - remaining) : linear;
    const due = { linear: dailyDue, degressive: Math.max(declining, remainingLinear), degressive_then_linear: Math.max(declining, linear) }[method] ?? linear;
    const amount = i === periods - 1 ? remaining : Math.min(remaining, due);
    remaining -= amount;
    cumulated += amount;
    return { date, amount: amount / 100, cumulated: cumulated / 100, remaining: (cents(asset.original_value) - cumulated) / 100 };
  }).filter((line) => line.amount !== 0);
}

export function rebuildPendingBoard(asset) {
  const remaining = remainingDepreciableCents(asset);
  if (!(remaining > 0)) return [];
  const full = depreciationBoard(asset);
  const posted = (asset.depreciation_ids ?? []).filter((l) => l.posted);
  const k = posted.length;
  const yearly = String(asset.method_period) === '12';
  const [y, m] = (asset.prorata_date || asset.acquisition_date || today()).split('-').map(Number);
  if (k >= full.length) {
    const date = periodEnd(y, m, yearly, k);
    const cumulated = cents(asset.already_depreciated) + postedCents(asset) + remaining;
    return [{
      date,
      amount: remaining / 100,
      cumulated: cumulated / 100,
      remaining: (cents(asset.original_value) - cumulated) / 100,
      posted: false,
      move_id: null,
    }];
  }

  const remainingLines = full.slice(k);
  const computation = assetProrataComputation(asset);
  const frac = firstFraction(asset, y, m, yearly, computation);
  const n = asset.method === 'linear' && asset.method_mode === 'rate' ? 1 / Number(asset.method_rate) : Number(asset.method_number);
  const base = cents(asset.original_value) - cents(asset.salvage_value) - cents(asset.already_depreciated);
  const elapsedAtK = k === 0 ? 0 : frac + k - 1;
  const remainingDuration = Math.max(0.0001, n - elapsedAtK);
  const rate = (Number(asset.method_progress_factor) || 0) / (yearly ? 1 : 12);
  const method = asset.method || 'linear';
  const dailyStart = asset.prorata_date || asset.acquisition_date;
  let dailyLength = 0;
  if (asset.prorata_computation_type === 'daily_computation' && method === 'linear') {
    const end = addMonthsClamped(dailyStart, Math.round(n * (yearly ? 12 : 1)));
    dailyLength = dayNumber(end) - dayNumber(dailyStart);
  }

  let remValue = remaining;
  let cumulated = cents(asset.already_depreciated) + postedCents(asset);

  return remainingLines.map((line, idx) => {
    const i = k + idx;
    const elapsed = i === 0 ? 0 : frac + i - 1;
    const len = Math.min(i === 0 ? frac : 1, n - elapsed);
    const remDurAtIdx = Math.max(0.0001, n - elapsed);
    const linear = Math.round((remaining / remainingDuration) * len);
    const originalLinear = Math.round((base / n) * len);
    const remainingLinear = Math.round((remValue * len) / remDurAtIdx);
    const declining = Math.round(remValue * rate * len);
    const dailyDue = dailyLength
      ? Math.max(0, Math.round(base * Math.min(dailyLength, dayNumber(line.date) - dayNumber(dailyStart) + 1) / dailyLength) - (base - remValue))
      : linear;
    const due = {
      linear: dailyDue,
      degressive: Math.max(declining, remainingLinear),
      degressive_then_linear: Math.max(declining, originalLinear),
    }[method] ?? linear;
    const amount = idx === remainingLines.length - 1 ? remValue : Math.min(remValue, due);
    remValue -= amount;
    cumulated += amount;
    return {
      date: line.date,
      amount: amount / 100,
      cumulated: cumulated / 100,
      remaining: (cents(asset.original_value) - cumulated) / 100,
      posted: false,
      move_id: null,
    };
  }).filter((line) => line.amount !== 0);
}

export function reopenedDepreciationBoard(asset) {
  const remaining = remainingDepreciableCents(asset);
  if (pendingScheduleValid(asset, remaining)) {
    return asset.depreciation_ids ?? [];
  }
  const posted = (asset.depreciation_ids ?? []).filter((l) => l.posted);
  return [...posted, ...rebuildPendingBoard(asset)];
}

export function isVerifiedReopenBoard(before, asset, db = null) {
  if (!before) return false;
  const expected = reopenedDepreciationBoard(before);
  const actual = asset?.depreciation_ids ?? [];
  if (actual.length !== expected.length) return false;
  return actual.every((line, i) => {
    const exp = expected[i];
    if (line.date !== exp.date || cents(line.amount) !== cents(exp.amount)) return false;
    if (Boolean(line.posted) === Boolean(exp.posted) && (line.move_id ?? null) === (exp.move_id ?? null)) return true;
    if (exp.posted && !line.posted && line.move_id === null && exp.move_id) {
      return (db?.records?.['account.move'] ?? []).some((m) => m.state === 'posted' && m.reversed_entry_id === exp.move_id);
    }
    return false;
  });
}

function validate(db, asset) {
  if (!(Number(asset.original_value) > 0)) throw new Error('The original value must be positive');
  if (asset.method === 'linear' && asset.method_mode === 'rate' && !(Number(asset.method_rate) > 0 && Number(asset.method_rate) <= 1)) throw new Error('Rate must be greater than zero and at most one');
  if (asset.method !== 'no_depreciation' && (!Number.isFinite(Number(asset.method_number)) || Number(asset.method_number) <= 0)) throw new Error('The duration must be positive');
  if (!(Number(asset.salvage_value || 0) < Number(asset.original_value))) throw new Error('The not depreciable value must be lower than the original value');
  if (!Number.isFinite(Number(asset.already_depreciated ?? 0)) || Number(asset.already_depreciated ?? 0) < 0 || cents(asset.already_depreciated) > cents(asset.original_value) - cents(asset.salvage_value)) throw new Error('Depreciated at import must be between zero and the depreciable value');
  if (!asset.acquisition_date) throw new Error('Set an acquisition date');

  const company = asset.company_id ?? 1;
  if (asset.company_id && !read(db, 'res.company', asset.company_id)) throw new Error('Asset company does not exist');

  const jId = asset.journal_id ?? journalId(db, 'MISC', company) ?? journalId(db, 'MISC');
  if (!jId) throw new Error('Asset journal not found');
  const j = read(db, 'account.journal', jId);
  if (!j) throw new Error('Asset journal not found');
  if (j.company_id && j.company_id !== company) throw new Error(`Journal ${j.name || j.code} belongs to another company`);

  if (asset.state === 'draft') {
    if (j.type !== 'general') throw new Error('Asset journal must be a miscellaneous journal');

    if (asset.bill_id) {
      const bill = read(db, 'account.move', asset.bill_id);
      if (!bill || bill.state !== 'posted' || bill.move_type !== 'in_invoice' || (bill.company_id ?? 1) !== company) {
        throw new Error('Select a posted vendor bill in the asset company');
      }
      if (asset.partner_id && bill.partner_id && bill.partner_id !== asset.partner_id) {
        throw new Error('Select a posted vendor bill for the asset vendor');
      }
    }
  }

  for (const [field, label] of [
    ['account_asset_id', 'fixed asset'],
    ['account_depreciation_id', 'depreciation'],
    ['account_depreciation_expense_id', 'depreciation expense'],
  ]) {
    if (asset.method === 'no_depreciation' && field !== 'account_asset_id') continue;
    requireAssetAccount(db, asset, field, label);
  }
}

function computeBoard(db, asset) {
  validate(db, asset);
  const depreciation_ids = asset.method === 'no_depreciation' ? [] : depreciationBoard(asset).map((l) => ({ ...l, posted: false, move_id: null }));
  return write(db, 'account.asset', asset.id, { depreciation_ids });
}

const REPORT_METHOD_LABELS = {
  linear: 'Straight Line',
  degressive: 'Declining',
  degressive_then_linear: 'Declining then Straight Line',
  no_depreciation: 'No Depreciation',
};

const REPORT_SUM_KEYS = [
  'original', 'inPeriod', 'accumulated', 'book',
  'assets_opening', 'assets_additions', 'assets_disposals', 'assets_closing',
  'depreciation_opening', 'depreciation_additions', 'depreciation_disposals', 'depreciation_closing',
];

const formatReportDuration = (asset) => {
  const method = asset.method || 'linear';
  if (method === 'no_depreciation') return '';
  // Only the straight-line board runs on a rate; a declining board always uses its duration.
  if (method === 'linear' && asset.method_mode === 'rate' && Number(asset.method_rate) > 0) {
    return `${Number((Number(asset.method_rate) * 100).toFixed(2))}%`;
  }
  const num = Number(asset.method_number);
  if (!(num > 0)) return '';
  return `${num} ${String(asset.method_period ?? '12') === '1' ? 'Months' : 'Years'}`;
};

/** Plan key of the bucket holding the part of an asset that no analytic plan allocated. */
const UNDEFINED_PLAN = 'undefined';

/**
 * The analytic shares of an asset: every analytic account with the plan that owns its
 * percentage, plus the undefined bucket. The percentages of two plans are independent,
 * exactly as analytic posting allocates them, so an asset allocated 100% in each of two
 * plans gives each account its full share.
 */
const analyticSharesForAsset = (db, asset) => {
  const accounts = new Map((db?.records?.['account.analytic.account'] ?? []).map((account) => [account.id, account]));
  const entries = Object.entries(asset?.analytic_distribution ?? {})
    .map(([key, value]) => [Number(key), Number(value)])
    .filter(([id, pct]) => Number.isSafeInteger(id) && id > 0 && Number.isFinite(pct) && pct > 0 && accounts.get(id)?.plan_id)
    .map(([id, pct]) => ({ id, pct, plan: planOf(accounts.get(id)) }));
  if (!entries.length) return [{ id: null, plan: UNDEFINED_PLAN }];
  return [...entries, { id: null, plan: UNDEFINED_PLAN }];
};

/**
 * Split an amount across the analytic shares of an asset the way analytic posting does:
 * every analytic account receives its own plan's rounded share, and the undefined bucket
 * keeps the part of the amount that no plan allocated.
 */
const splitAmountByShares = (amount, shares) => {
  const amounts = shares.map(() => 0);
  const analytic = shares.map((share, index) => ({ share, index })).filter(({ share }) => share.id != null);
  const parts = allocateAnalyticShares(amount, analytic.map(({ share }) => ({ pct: share.pct, plan: share.plan })));
  let allocated = 0;
  analytic.forEach(({ index }, position) => {
    amounts[index] = parts[position];
    allocated += parts[position];
  });
  // The undefined bucket keeps what the plans did not allocate. Every plan covers its own
  // percentage of the amount, so the plans add up to more than the amount when the same
  // amount is allocated in several plans at once: they allocate it fully then and the
  // bucket stays empty. What is left keeps the sign of the amount, so a negative
  // adjustment leaves a negative share behind instead of dropping it.
  const covered = analytic.reduce((sum, { share }) => sum + share.pct, 0);
  const left = amount - allocated;
  const rest = covered >= 100 ? 0 : Math.sign(amount) * Math.abs(left);
  shares.forEach((share, index) => {
    if (share.id == null) amounts[index] = rest;
  });
  return amounts;
};

/** Split a total in cents across the analytic shares of an asset. */
const splitCentsByShares = (totalCents, shares) => {
  if (shares.length === 1) return [totalCents];
  return splitAmountByShares(totalCents / 100, shares).map((amount) => cents(amount));
};

/**
 * Split posted depreciation lines across the analytic shares line by line, the way analytic
 * posting allocates every journal line, so the report matches the analytic ledger instead
 * of re-splitting an aggregate the ledger already allocated.
 */
const splitPostedLines = (lines, shares) => {
  const totals = shares.map(() => 0);
  for (const line of lines) {
    splitAmountByShares(cents(line.amount) / 100, shares).forEach((amount, index) => {
      totals[index] += cents(amount);
    });
  }
  return totals;
};

const splitDepreciationRow = (row, shares) => {
  if (shares.length === 1) return [{ ...row, analytic_account_id: shares[0].id }];
  const ao = splitCentsByShares(cents(row.assets_opening), shares);
  const aa = splitCentsByShares(cents(row.assets_additions), shares);
  const ad = cents(row.assets_closing) === 0
    ? shares.map((_, i) => ao[i] + aa[i])
    : splitCentsByShares(cents(row.assets_disposals), shares);
  const ac = shares.map((_, i) => ao[i] + aa[i] - ad[i]);

  // The depreciation movements are allocated on the posted lines themselves, so the
  // schedule matches the analytic ledger instead of re-splitting an aggregate.
  const depOpen = row.analytic_depreciation.opening;
  const depAdd = row.analytic_depreciation.additions;
  const depDisp = row.analytic_depreciation.disposals;
  const depClose = row.analytic_depreciation.closing;

  const book = shares.map((_, i) => ac[i] - depClose[i]);
  const orig = cents(row.original) === cents(row.assets_closing) ? ac : splitCentsByShares(cents(row.original), shares);
  const acc = row.analytic_depreciation.accumulated;
  const inp = row.analytic_depreciation.in_period;

  return shares.map((share, i) => ({
    ...row,
    analytic_account_id: share.id,
    original: orig[i] / 100,
    accumulated: acc[i] / 100,
    inPeriod: inp[i] / 100,
    book: book[i] / 100,
    assets_opening: ao[i] / 100,
    assets_additions: aa[i] / 100,
    assets_disposals: ad[i] / 100,
    assets_closing: ac[i] / 100,
    depreciation_opening: depOpen[i] / 100,
    depreciation_additions: depAdd[i] / 100,
    depreciation_disposals: depDisp[i] / 100,
    depreciation_closing: depClose[i] / 100,
  // A fully allocated asset leaves the undefined bucket empty: it is not a report line.
  })).filter((share) => share.analytic_account_id != null
    || REPORT_SUM_KEYS.some((key) => cents(share[key]) !== 0));
};

const sumReportRows = (items) => Object.fromEntries(
  REPORT_SUM_KEYS.map((key) => [key, items.reduce((s, row) => s + cents(row[key]), 0) / 100]),
);

/** Report values as of a cutoff, excluding subsequent recorded adjustments. */
export function depreciationReport(db, period, companyId = 'all', options = {}) {
  const { groupBy = null, includeDraft = false, analyticAccountIds = null, ledger = null, ledgerId = ledger } = typeof options === 'string'
    ? { groupBy: options, includeDraft: false, analyticAccountIds: null, ledger: null, ledgerId: null }
    : (options ?? {});
  const activeLedgerId = ledgerId && typeof ledgerId === 'object' ? ledgerId.id : (ledgerId != null && ledgerId !== '' ? Number(ledgerId) : null);
  const ledgerGroup = activeLedgerId ? read(db, 'account.journal.group', activeLedgerId) : null;
  if (activeLedgerId && ledgerGroup?.company_id && companyId !== 'all' && ledgerGroup.company_id !== Number(companyId)) {
    throw new Error('Ledger group must belong to the report company');
  }
  const effectiveCompanyId = companyId === 'all'
    ? (ledgerGroup?.company_id ?? 'all')
    : Number(companyId);
  const from = period?.from || '';
  const to = period?.to || '9999-12-31';
  const allAssets = search(db, 'account.asset');
  const originActivationDate = new Map();
  for (const child of allAssets) {
    if (child.origin_asset_id && child.acquisition_date) {
      const prev = originActivationDate.get(child.origin_asset_id);
      if (!prev || child.acquisition_date < prev) originActivationDate.set(child.origin_asset_id, child.acquisition_date);
    }
  }
  const hasInPeriod = (a) => (a.depreciation_ids ?? []).some((l) => l.posted && (!from || l.date >= from) && l.date <= to);
  // An asset disposed inside the period belongs to the schedule even without a posted
  // depreciation line, so its disposal shows up in the movements and the totals.
  const disposedInPeriod = (a) => Boolean(a.disposal_date) && (!from || a.disposal_date >= from) && a.disposal_date <= to;
  const eligible = allAssets.filter((a) => (
    (effectiveCompanyId === 'all' || (a.company_id ?? 1) === effectiveCompanyId)
    && a.state !== 'cancel'
    && (includeDraft || a.state !== 'draft')
    && (!a.acquisition_date || a.acquisition_date <= to)
    && (!a.disposal_date || a.disposal_date > to || hasInPeriod(a) || disposedInPeriod(a))
    && (!a.activation_date || a.activation_date > to || hasInPeriod(a))
  ));
  const replacedMainIds = new Set(
    activeLedgerId
      ? allAssets
          .filter((a) => (
            (effectiveCompanyId === 'all' || (a.company_id ?? 1) === effectiveCompanyId)
            && a.main_variant_id
            && a.ledger_group_id === activeLedgerId
            && a.state !== 'cancel'
            && (includeDraft || a.state !== 'draft')
            && (!a.acquisition_date || a.acquisition_date <= to)
          ))
          .map((a) => a.main_variant_id)
      : [],
  );
  const baseRows = eligible.filter((a) => (
    activeLedgerId
      ? (a.main_variant_id ? a.ledger_group_id === activeLedgerId : !replacedMainIds.has(a.id))
      : !a.main_variant_id
  )).map((a) => {
    const childActDate = originActivationDate.get(a.main_variant_id ?? a.id) ?? null;
    const effectiveActivationDate = [a.activation_date, childActDate].filter(Boolean).sort()[0] ?? null;
    const activated = Boolean(effectiveActivationDate && effectiveActivationDate <= to);
    const disposed = Boolean(a.disposal_date && a.disposal_date <= to);
    const removed = activated || disposed;
    const removalDate = [activated ? effectiveActivationDate : null, disposed ? a.disposal_date : null].filter(Boolean).sort()[0] ?? null;

    const revals = a.revaluation_ids ?? [];
    const sumReval = (list) => list.reduce((s, r) => s + cents(r.amount), 0);
    const grossAtToCents = cents(a.original_value) - sumReval(revals.filter((r) => r.date > to));
    const original = activated ? 0 : grossAtToCents / 100;

    const posted = (a.depreciation_ids ?? []).filter((l) => l.posted);
    const sumLines = (list) => list.reduce((s, l) => s + cents(l.amount), 0);
    const alreadyDepCents = cents(a.already_depreciated);
    const postedBeforeFromCents = from ? sumLines(posted.filter((l) => l.date < from)) : 0;
    const postedInPeriodCents = sumLines(posted.filter((l) => (!from || l.date >= from) && l.date <= to));
    const accAtToCents = alreadyDepCents + postedBeforeFromCents + postedInPeriodCents;

    const accumulated = activated ? 0 : accAtToCents / 100;
    const inPeriod = postedInPeriodCents / 100;
    const book = removed ? 0 : (cents(original) - cents(accumulated)) / 100;

    const acquiredBeforeFrom = Boolean(from && (!a.acquisition_date || a.acquisition_date < from));
    const removedBeforeFrom = Boolean(from && removalDate && removalDate < from);

    let assetsOpeningCents = 0;
    let assetsAdditionsCents = 0;
    let assetsDisposalsCents = 0;
    let assetsClosingCents = 0;
    let depOpeningCents = 0;
    let depAdditionsCents;
    let depDisposalsCents;
    let depClosingCents = 0;

    if (removedBeforeFrom) {
      if (postedInPeriodCents >= 0) {
        depAdditionsCents = postedInPeriodCents;
        depDisposalsCents = postedInPeriodCents;
      } else {
        depAdditionsCents = -postedInPeriodCents;
        depDisposalsCents = -postedInPeriodCents;
      }
    } else {
      const periodRevals = revals.filter((r) => (!from || r.date >= from) && r.date <= to);
      const revalPosCents = periodRevals.filter((r) => cents(r.amount) > 0).reduce((s, r) => s + cents(r.amount), 0);
      const revalNegCents = periodRevals.filter((r) => cents(r.amount) < 0).reduce((s, r) => s + (-cents(r.amount)), 0);

      if (acquiredBeforeFrom) {
        assetsOpeningCents = cents(a.original_value) - sumReval(revals.filter((r) => r.date >= from));
        assetsAdditionsCents = revalPosCents;
        assetsDisposalsCents = revalNegCents + (removed ? grossAtToCents : 0);
      } else {
        const initialGrossCents = grossAtToCents - revalPosCents + revalNegCents;
        assetsOpeningCents = 0;
        assetsAdditionsCents = initialGrossCents + revalPosCents;
        assetsDisposalsCents = revalNegCents + (removed ? grossAtToCents : 0);
      }
      assetsClosingCents = assetsOpeningCents + assetsAdditionsCents - assetsDisposalsCents;

      if (acquiredBeforeFrom) {
        depOpeningCents = alreadyDepCents + postedBeforeFromCents;
        const extraNegCents = postedInPeriodCents < 0 ? -postedInPeriodCents : 0;
        depAdditionsCents = postedInPeriodCents >= 0 ? postedInPeriodCents : 0;
        depDisposalsCents = extraNegCents + (removed ? accAtToCents : 0);
      } else {
        depOpeningCents = 0;
        const extraNegCents = accAtToCents < 0 ? -accAtToCents : 0;
        depAdditionsCents = accAtToCents >= 0 ? accAtToCents : 0;
        depDisposalsCents = extraNegCents + (removed ? accAtToCents : 0);
      }
      depClosingCents = depOpeningCents + depAdditionsCents - depDisposalsCents;
    }

    // The analytic shares of the asset and its depreciation movements, allocated on the
    // posted lines the way analytic posting allocates every journal line.
    const shares = analyticSharesForAsset(db, a);
    const zeroSplit = () => shares.map(() => 0);
    const beforeLines = from ? posted.filter((l) => l.date < from) : [];
    const periodLines = posted.filter((l) => (!from || l.date >= from) && l.date <= to);
    const alreadySplit = splitCentsByShares(alreadyDepCents, shares);
    const beforeSplit = splitPostedLines(beforeLines, shares);
    const periodSplit = splitPostedLines(periodLines, shares);
    const accumulatedSplit = shares.map((_, i) => alreadySplit[i] + beforeSplit[i] + periodSplit[i]);
    let depOpenSplit = zeroSplit();
    let depAddSplit = zeroSplit();
    let depDispSplit = zeroSplit();
    let depCloseSplit = zeroSplit();
    if (removedBeforeFrom) {
      depAddSplit = postedInPeriodCents >= 0 ? periodSplit : periodSplit.map((value) => -value);
      depDispSplit = depAddSplit;
    } else if (acquiredBeforeFrom) {
      depOpenSplit = shares.map((_, i) => alreadySplit[i] + beforeSplit[i]);
      depAddSplit = postedInPeriodCents >= 0 ? periodSplit : zeroSplit();
      const extraNegSplit = postedInPeriodCents < 0 ? periodSplit.map((value) => -value) : zeroSplit();
      depDispSplit = depClosingCents === 0 ? shares.map((_, i) => depOpenSplit[i] + depAddSplit[i]) : extraNegSplit;
      depCloseSplit = shares.map((_, i) => depOpenSplit[i] + depAddSplit[i] - depDispSplit[i]);
    } else {
      depAddSplit = accAtToCents >= 0 ? accumulatedSplit : zeroSplit();
      const extraNegSplit = accAtToCents < 0 ? accumulatedSplit.map((value) => -value) : zeroSplit();
      depDispSplit = depClosingCents === 0 ? shares.map((_, i) => depOpenSplit[i] + depAddSplit[i]) : extraNegSplit;
      depCloseSplit = shares.map((_, i) => depOpenSplit[i] + depAddSplit[i] - depDispSplit[i]);
    }
    const analyticDepreciation = {
      opening: depOpenSplit,
      additions: depAddSplit,
      disposals: depDispSplit,
      closing: depCloseSplit,
      accumulated: activated ? zeroSplit() : accumulatedSplit,
      in_period: periodSplit,
    };

    // The first depreciation is the date of a real scheduled or posted line: an asset
    // whose board is empty, closed by a reduction before any depreciation, has none.
    const first_depreciation = (a.depreciation_ids ?? []).map((l) => l.date).filter(Boolean).sort()[0] ?? '';
    const method = REPORT_METHOD_LABELS[a.method || 'linear'] ?? (a.method || 'Straight Line');
    const duration = formatReportDuration(a);

    return {
      a,
      shares,
      analytic_depreciation: analyticDepreciation,
      first_depreciation,
      method,
      duration,
      original,
      accumulated,
      inPeriod,
      book,
      assets_opening: assetsOpeningCents / 100,
      assets_additions: assetsAdditionsCents / 100,
      assets_disposals: assetsDisposalsCents / 100,
      assets_closing: assetsClosingCents / 100,
      depreciation_opening: depOpeningCents / 100,
      depreciation_additions: depAdditionsCents / 100,
      depreciation_disposals: depDisposalsCents / 100,
      depreciation_closing: depClosingCents / 100,
    };
  });

  const selectedAnalytic = analyticAccountIds?.length ? new Set(analyticAccountIds.map(Number)) : null;
  const rows = selectedAnalytic
    ? baseRows.flatMap((row) => {
        const matched = splitDepreciationRow(row, row.shares)
          .filter((share) => share.analytic_account_id != null && selectedAnalytic.has(share.analytic_account_id));
        if (matched.length === 0) return [];
        if (matched.length === 1) return [matched[0]];
        return [{ ...row, ...sumReportRows(matched) }];
      })
    : baseRows;

  // The grand total is the value of the assets themselves: every analytic group holds the
  // full allocation of its own plan, so the groups add up to more than the total when one
  // asset is allocated in several plans at once.
  const totals = sumReportRows(rows);
  if (groupBy === 'analytic') {
    const splitRows = baseRows.flatMap((row) => {
      const shares = splitDepreciationRow(row, row.shares);
      return selectedAnalytic
        ? shares.filter((share) => share.analytic_account_id != null && selectedAnalytic.has(share.analytic_account_id))
        : shares;
    });
    const grouped = new Map();
    for (const share of splitRows) {
      const id = share.analytic_account_id ?? null;
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id).push(share);
    }
    const groups = [...grouped].map(([id, items]) => ({
      id,
      name: id == null ? 'Undefined' : (read(db, 'account.analytic.account', id)?.name ?? ''),
      rows: items,
      totals: sumReportRows(items),
    }));
    return { rows, totals, groups };
  }

  const grouped = new Map();
  const groupModels = { asset_group_id: 'account.asset.group', model_id: 'account.asset.model', account_asset_id: 'account.account', company_id: 'res.company' };
  if (groupModels[groupBy]) for (const row of rows) {
    const id = row.a[groupBy] ?? (groupBy === 'company_id' ? 1 : null);
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(row);
  }
  const groups = [...grouped].map(([id, items]) => ({
    id,
    name: read(db, groupModels[groupBy], id)?.name ?? '',
    rows: items,
    totals: sumReportRows(items),
  }));
  return { rows, totals, groups };
}

/** Validate the asset, build its board and start depreciating. */
export function confirmAsset(db, asset) {
  return write(computeBoard(db, asset), 'account.asset', asset.id, { state: 'open' });
}

/** Reopen a closed asset that still has depreciable value, rebuilding pending lines if none remain. */
export function setAssetRunning(db, asset) {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  if (asset.state !== 'close') throw new Error('Only closed assets can be set to running');
  if (isDisposedAsset(asset) || hasDerivedAsset(db, asset)) throw new Error('Cannot set a disposed or transferred asset to running');
  const remaining = remainingDepreciableCents(asset);
  if (!(remaining > 0)) throw new Error('Closed asset has no remaining depreciation to run');
  if (pendingScheduleValid(asset, remaining)) {
    return write(db, 'account.asset', asset.id, { state: 'open' });
  }
  validate(db, asset);
  const posted = (asset.depreciation_ids ?? []).filter((line) => line.posted);
  const board = rebuildPendingBoard(asset);
  return write(db, 'account.asset', asset.id, { state: 'open', depreciation_ids: [...posted, ...board] });
}

/** Returns true if the asset has unposted depreciation lines dated on or before `upTo`. */
export function hasDueDepreciation(asset, upTo = today()) {
  return (asset?.depreciation_ids ?? []).some((l) => !l.posted && l.date <= upTo);
}

/** Length of inclusive `[start, end]` in constant-period months, matching `firstFraction`. */
function constantPeriodLength(start, end) {
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  const startMonthDays = Number(monthEnd(sy, sm).slice(-2));
  if (sy === ey && sm === em) {
    return (ed - sd + 1) / startMonthDays;
  }
  const endMonthDays = Number(monthEnd(ey, em).slice(-2));
  const fullMonths = (ey - sy) * 12 + (em - sm) - 1;
  return (startMonthDays - sd + 1) / startMonthDays + fullMonths + ed / endMonthDays;
}

/** Date a partial accrual runs to: the disposal date, or the pause date of a paused asset (null when none accrues). */
export function partialCutoff(asset, date) {
  if (asset.state === 'open') return date;
  if (asset.state === 'paused' && asset.pause_date) return date < asset.pause_date ? date : asset.pause_date;
  return null;
}

/** Pause periods clipped to `[from, to]`, each as its first and last paused day (resume shifts the board by these days). */
function pausedSpans(asset, from, to) {
  return (asset.pause_intervals ?? []).flatMap(({ from: paused, to: resumed }) => {
    const first = addDays(paused, 1) > from ? addDays(paused, 1) : from;
    const last = resumed < to ? resumed : to;
    return first <= last ? [[first, last]] : [];
  });
}

/** Last day a daily linear schedule earns depreciation, moved by the paused days (null for other schedules). */
function dailyEarningEnd(asset) {
  if (assetProrataComputation(asset) !== 'daily_computation' || (asset.method || 'linear') !== 'linear') return null;
  const start = asset.prorata_date || asset.acquisition_date;
  const n = asset.method_mode === 'rate' ? 1 / Number(asset.method_rate) : Number(asset.method_number);
  if (!start || !(n > 0)) return null;
  const months = Math.round(n * (String(asset.method_period) === '12' ? 12 : 1));
  const paused = (asset.pause_intervals ?? []).reduce((sum, i) => sum + dayNumber(i.to) - dayNumber(i.from), 0);
  return addDays(addMonthsClamped(start, months), paused - 1);
}

/** Active (unpaused) length of `[from, to]` in the asset's prorata unit, pauses measured in that same unit. */
function activeLength(asset, computation, from, to) {
  const length = computation === 'constant_periods'
    ? constantPeriodLength
    : (a, b) => dayNumber(b) - dayNumber(a) + 1;
  return pausedSpans(asset, from, to).reduce((sum, [a, b]) => sum - length(a, b), length(from, to));
}

/** Company currency step in cents, so a partial accrual books exactly as the ledger rounds it. */
export function assetStepCents(db, asset) {
  const step = Math.round(Number(findCompanyCurrencyRecord(db, asset?.company_id ?? 1)?.rounding ?? 0.01) * 100);
  return step > 0 ? step : 1;
}

/** Partial-period depreciation cents derived from the next pending line and its own active period `[start, line.date]`. */
export function partialDepreciationCents(asset, date, stepCents = 1) {
  if (asset.method === 'no_depreciation') return 0;
  // Odoo measures a No Prorata partial period the constant-periods way, from the start of that period.
  const noProrata = assetProrataComputation(asset) === 'none';
  const computation = noProrata ? 'constant_periods' : assetProrataComputation(asset);
  const cutoff = partialCutoff(asset, date);
  if (!cutoff) return 0;
  if ((asset.depreciation_ids ?? []).some((l) => l.date === cutoff)) return 0;
  const remaining = remainingDepreciableCents(asset);
  if (!(remaining > 0)) return 0;
  const posted = (asset.depreciation_ids ?? []).filter((l) => l.posted);
  const nextLine = (asset.depreciation_ids ?? []).find((l) => !l.posted);
  // Board lines fall on period ends, so the period starts on the 1st of its first month.
  const periodStart = nextLine && `${addMonthsClamped(nextLine.date, String(asset.method_period) === '12' ? -11 : 0).slice(0, 8)}01`;
  const start = posted.length ? addDays(posted.at(-1).date, 1) : noProrata ? periodStart : (asset.prorata_date || asset.acquisition_date);
  if (!start || cutoff < start) return 0;
  if (!nextLine || cutoff >= nextLine.date) return 0;
  const earnEnd = dailyEarningEnd(asset);
  // A revised schedule no longer ends where the original life did; an end before this period is not its end.
  const end = earnEnd && earnEnd >= start && earnEnd < nextLine.date ? earnEnd : nextLine.date;
  const totalLen = activeLength(asset, computation, start, end);
  const elapsedLen = activeLength(asset, computation, start, cutoff < end ? cutoff : end);
  if (!(totalLen > 0) || !(elapsedLen > 0)) return 0;
  const raw = Math.round(cents(nextLine.amount) * Math.min(1, elapsedLen / totalLen) / stepCents) * stepCents;
  return Math.min(remaining, Math.max(0, raw));
}

/** A paused asset's accrual is dated at its pause date, as Odoo posts it on pausing; in a locked period, at the disposal date. */
export function partialBookingDate(db, asset, upTo) {
  const cutoff = partialCutoff(asset, upTo);
  if (!cutoff || cutoff === upTo) return cutoff;
  const lock = recordLockDate(db, { company_id: asset.company_id ?? 1, date: cutoff, journal_id: asset.journal_id ?? null, state: 'posted', line_ids: [] });
  return lock && cutoff <= lock ? upTo : cutoff;
}

/** Accumulated depreciation cents (posted + already_depreciated + partial accrual up to `date`). */
const accruedDepreciationCentsAt = (db, asset, date) => (
  asset ? postedCents(asset) + cents(asset.already_depreciated) + partialDepreciationCents(asset, date, assetStepCents(db, asset)) : 0
);

/** Post each unposted board line dated on or before `upTo`; the asset closes once all are posted. */
export function postDepreciation(db, asset, upTo = today(), { anonymous = false, partial = false } = {}) {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  const isPausedPartial = partial && asset.state === 'paused' && Boolean(asset.pause_date);
  if ((asset.state !== 'open' && !isPausedPartial) || asset.method === 'no_depreciation') return db;
  validate(db, asset);
  const unposted = (asset.depreciation_ids ?? []).filter((l) => !l.posted);
  if (unposted.length === 0) {
    return asset.state === 'open' ? write(db, 'account.asset', asset.id, { state: 'close' }) : db;
  }
  const due = asset.state === 'open' && hasDueDepreciation(asset, upTo);
  if (!due && !partial) return db;
  const company = asset.company_id ?? 1;
  const journal = asset.main_variant_id ? asset.ledger_journal_id : (asset.journal_id ?? journalId(db, 'MISC', company) ?? 'MISC');
  if (!journal) throw new Error('Select a ledger journal for the variant');
  const expAcc = asset.account_depreciation_expense_id;
  const depAcc = asset.account_depreciation_id;
  let next = db;
  if (due) {
    const res = (asset.depreciation_ids ?? []).reduce((acc, l) => {
      if (l.posted || l.date > upTo) return { ...acc, lines: [...acc.lines, l] };
      const { db: booked, id } = postEntry(acc.db, {
        journal, date: l.date, ref: `${asset.name} depreciation ${l.date}`,
        ...(anonymous ? { postingContext: { login: null, isAdmin: false } } : {}),
        lines: [{ account: expAcc, debit: l.amount, analytic_distribution: asset.analytic_distribution }, { account: depAcc, credit: l.amount }],
        company,
        system_generated: true,
      });
      return { db: postAnalytic(booked, id), lines: [...acc.lines, { ...l, posted: true, move_id: id }] };
    }, { db: next, lines: [] });
    next = write(res.db, 'account.asset', asset.id, { depreciation_ids: res.lines, state: res.lines.every((l) => l.posted) ? 'close' : 'open' });
  }
  if (!partial) return next;
  const current = read(next, 'account.asset', asset.id) ?? asset;
  const partialCents = partialDepreciationCents(current, upTo, assetStepCents(next, current));
  if (!(partialCents > 0)) return next;
  const partialAmount = partialCents / 100;
  // A paused asset earned depreciation only up to its pause date, so the entry is dated there.
  const bookDate = partialBookingDate(next, current, upTo);
  const { db: booked, id } = postEntry(next, {
    journal, date: bookDate, ref: `${current.name} depreciation ${bookDate}`,
    ...(anonymous ? { postingContext: { login: null, isAdmin: false } } : {}),
    lines: [{ account: expAcc, debit: partialAmount, analytic_distribution: current.analytic_distribution }, { account: depAcc, credit: partialAmount }],
    company,
    system_generated: true,
  });
  const afterEntry = postAnalytic(booked, id);
  const postedLines = (current.depreciation_ids ?? []).filter((l) => l.posted);
  const remainingLines = (current.depreciation_ids ?? []).filter((l) => !l.posted);
  const { cumulated, remaining: remainingAfter } = partialLineBalances(current, partialCents);
  const lines = [...postedLines, { date: bookDate, amount: partialAmount, cumulated, remaining: remainingAfter, posted: true, move_id: id }, ...remainingLines];
  const fullyDepreciated = remainingLines.length === 0 || partialCents === remainingDepreciableCents(current);
  return write(afterEntry, 'account.asset', current.id, { depreciation_ids: lines, state: fullyDepreciated ? 'close' : current.state });
}

function prepareCancelReversals(db, asset, { allowVariantCascade = false } = {}) {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  const validState = asset.state === 'open'
    || (allowVariantCascade && Boolean(asset.main_variant_id) && ['paused', 'close'].includes(asset.state) && !isDisposedAsset(asset));
  if (!validState || asset.origin_asset_id || asset.parent_id || search(db, 'account.asset').some((child) => child.parent_id === asset.id || child.origin_asset_id === asset.id)) {
    throw new Error('Cannot cancel an asset with posted entries or linked assets');
  }
  let next = db;
  const depreciationMoveIds = new Set((asset.depreciation_ids ?? []).filter((line) => line.posted).map((line) => line.move_id));
  const moveIds = [...new Set([...(asset.depreciation_ids ?? []).filter((line) => line.posted).map((line) => line.move_id), ...(asset.revaluation_ids ?? []).filter((entry) => entry.move_id).map((entry) => entry.move_id)])];
  for (const id of moveIds) {
    const move = read(next, 'account.move', id);
    if (hasAssetReversal(next, id)) continue;
    if (!move || move.state !== 'posted' || search(next, 'account.move').some((entry) => entry.state === 'posted' && entry.reversed_entry_id === id)) throw new Error('Cannot cancel an asset with posted entries or linked assets');
    const date = [today(), move.date ?? move.invoice_date].sort().at(-1);
    const reversal = postEntry(next, { journal: move.journal_id, date, company: move.company_id ?? 1, ref: `Reversal of ${move.name}`, archivedOriginIds: [id], lines: move.line_ids.map(reversalLine), system_generated: depreciationMoveIds.has(id) });
    next = postAnalytic(write(reversal.db, 'account.move', reversal.id, { reversed_entry_id: id }), reversal.id);
  }
  return { db: next, vals: { state: 'cancel', depreciation_ids: (asset.depreciation_ids ?? []).filter((line) => line.posted) } };
}

/** Reverse linked posted entries and remove the remaining draft schedule on cancellation. */
export function cancelAsset(db, asset) {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  if (asset.main_variant_id) {
    const main = read(db, 'account.asset', asset.main_variant_id);
    if (main && ['open', 'paused'].includes(main.state)) {
      throw new Error('Cannot cancel or delete a ledger variant while its main asset is running');
    }
    const { db: next, vals } = prepareCancelReversals(db, asset);
    return write(next, 'account.asset', asset.id, vals);
  }
  const variants = search(db, 'account.asset').filter((a) => a.main_variant_id === asset.id && a.state !== 'cancel');
  if (variants.some((v) => isDisposedAsset(v))) {
    throw new Error('Cannot cancel an asset with posted entries or linked assets');
  }
  const updates = new Map();
  let next = db;
  const mainPrepared = prepareCancelReversals(next, asset);
  next = mainPrepared.db;
  updates.set(asset.id, mainPrepared.vals);
  for (const variant of variants) {
    if (variant.state === 'draft') {
      updates.set(variant.id, { state: 'cancel', depreciation_ids: [] });
    } else {
      const prepared = prepareCancelReversals(next, variant, { allowVariantCascade: true });
      next = prepared.db;
      updates.set(variant.id, prepared.vals);
    }
  }
  return writeManyAtomic(next, 'account.asset', updates);
}

function cancelDraftAsset(db, asset) {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  if (asset.main_variant_id) {
    const main = read(db, 'account.asset', asset.main_variant_id);
    if (main && ['open', 'paused'].includes(main.state)) {
      throw new Error('Cannot cancel or delete a ledger variant while its main asset is running');
    }
    return write(db, 'account.asset', asset.id, { state: 'cancel' });
  }
  const updates = new Map([[asset.id, { state: 'cancel' }]]);
  for (const variant of search(db, 'account.asset').filter((a) => a.main_variant_id === asset.id && a.state !== 'cancel')) {
    updates.set(variant.id, { state: 'cancel' });
  }
  return writeManyAtomic(db, 'account.asset', updates);
}

/** Pause only after all depreciation due before the pause has been posted. */
export function pauseAsset(db, asset, date = today(), note = '') {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  if (asset.state !== 'open') throw new Error('Only running assets can be paused');
  if ((asset.depreciation_ids ?? []).some((line) => !line.posted && line.date < date)) throw new Error('Post overdue depreciation before pausing the asset');
  const lastResume = (asset.pause_intervals ?? []).at(-1)?.to;
  if (lastResume && date < lastResume) throw new Error('Pause date cannot precede the last resume date');
  const next = write(db, 'account.asset', asset.id, { state: 'paused', pause_date: date });
  return note?.trim() ? postNote(next, 'account.asset', asset.id, note.trim()) : next;
}

/** The values a resume on `date` writes: the pause period is recorded and the remaining periods shift by the paused days. */
function resumedValues(asset, date) {
  const days = dayNumber(date) - dayNumber(asset.pause_date);
  const posted = (asset.depreciation_ids ?? []).filter((line) => line.posted);
  const pending = (asset.depreciation_ids ?? []).filter((line) => !line.posted);
  const accumulated = cents(asset.already_depreciated) + postedCents(asset);
  const dates = pending.map((line) => addDays(line.date, days));
  // A daily linear schedule earns by active days, which a pause only moves: its installments keep their amounts.
  const keepAmounts = assetProrataComputation(asset) === 'daily_computation' && (asset.method || 'linear') === 'linear';
  const board = !pending.length ? [] : keepAmounts
    ? pending.map((line, index) => ({ ...line, date: dates[index], posted: false, move_id: null }))
    : depreciationBoard(asset, { periods: pending.length, dates, remainingBase: cents(asset.original_value) - cents(asset.salvage_value) - accumulated, initialCumulated: accumulated }).map((line) => ({ ...line, posted: false, move_id: null }));
  const pause_intervals = [...(asset.pause_intervals ?? []), { from: asset.pause_date, to: date }];
  return { state: 'open', pause_date: null, pause_intervals, depreciation_ids: [...posted, ...board] };
}

/** Shift remaining periods by the paused days; amounts are recomputed, except on daily linear schedules. */
export function resumeAsset(db, asset, date = today(), note = '') {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  if (asset.state !== 'paused') throw new Error('Only a paused asset can be resumed');
  // Paused before pause dates were recorded: no pause period is known, so the board resumes unshifted, as it then did.
  if (!asset.pause_date) {
    const next = write(db, 'account.asset', asset.id, { state: 'open' });
    return note?.trim() ? postNote(next, 'account.asset', asset.id, note.trim()) : next;
  }
  if (date < asset.pause_date) throw new Error('Resume date cannot precede the pause date');
  const next = write(db, 'account.asset', asset.id, resumedValues(asset, date));
  return note?.trim() ? postNote(next, 'account.asset', asset.id, note.trim()) : next;
}

function requireVariantRecoveryConfig(db, variant) {
  const company = variant.company_id ?? 1;
  if (!variant.account_recovery_id) {
    throw new Error('Configure the recovery account for excess variant depreciation');
  }
  const recovery = read(db, 'account.account', variant.account_recovery_id);
  if (!recovery || recovery.active === false || !accountInCompany(recovery, company)) {
    throw new Error('Configure the recovery account for excess variant depreciation');
  }
  if (!variant.ledger_journal_id) {
    throw new Error('Select a ledger journal for the variant');
  }
  return company;
}

function prepareVariantDisposal(db, variant, { date, mainAccumulated }) {
  let next = postDepreciation(db, variant, date, { partial: true });
  const current = read(next, 'account.asset', variant.id);
  const variantAccumulated = postedCents(current) + cents(current.already_depreciated);
  const excess = Math.max(0, variantAccumulated - mainAccumulated);
  let dispMoveId = null;
  if (excess > 0) {
    const company = requireVariantRecoveryConfig(next, current);
    const { db: booked, id } = postEntry(next, {
      journal: current.ledger_journal_id,
      date,
      ref: `${current.name} recovery disposal`,
      company,
      lines: [
        { account: current.account_depreciation_id, debit: excess / 100 },
        { account: current.account_recovery_id, credit: excess / 100, analytic_distribution: current.analytic_distribution },
      ],
    });
    next = postAnalytic(booked, id);
    dispMoveId = id;
  }
  return {
    db: next,
    vals: {
      depreciation_ids: (current.depreciation_ids ?? []).filter((l) => l.posted),
      cancelled_depreciation_ids: [...(current.cancelled_depreciation_ids ?? []), ...(current.depreciation_ids ?? []).filter((l) => !l.posted).map((l) => ({ ...l, cancelled: true }))],
      state: 'close',
      disposal_date: date,
      sale_value: 0,
      disposal_move_id: dispMoveId,
    },
  };
}

function reconcileDisposedVariantRecovery(db, variant, { date, mainAccumulated }) {
  const variantAccumulated = postedCents(variant) + cents(variant.already_depreciated);
  const expectedExcess = Math.max(0, variantAccumulated - mainAccumulated);
  const priorBooked = bookedRecoveryOnMove(db, variant, variant.disposal_move_id);
  const delta = expectedExcess - priorBooked;
  if (delta === 0) return { db, vals: null };
  const company = requireVariantRecoveryConfig(db, variant);
  const lines = delta > 0
    ? [
        { account: variant.account_depreciation_id, debit: delta / 100 },
        { account: variant.account_recovery_id, credit: delta / 100, analytic_distribution: variant.analytic_distribution },
      ]
    : [
        { account: variant.account_recovery_id, debit: -delta / 100, analytic_distribution: variant.analytic_distribution },
        { account: variant.account_depreciation_id, credit: -delta / 100 },
      ];
  const { db: booked, id } = postEntry(db, {
    journal: variant.ledger_journal_id,
    date,
    ref: `${variant.name} recovery adjustment`,
    company,
    lines,
  });
  return { db: postAnalytic(booked, id), vals: { recovery_adjustment_move_id: id } };
}

function validateVariantsForDisposal(db, targetIds, date) {
  const variants = search(db, 'account.asset').filter((a) => targetIds.includes(a.main_variant_id) && a.state !== 'cancel');
  for (const variant of variants) {
    if (variant.disposal_date) continue;
    if ((variant.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Disposal date cannot precede posted depreciation');
    const dueLimit = variant.state === 'paused' && variant.pause_date && variant.pause_date < date ? variant.pause_date : date;
    if (!['draft', 'open'].includes(variant.state) && (variant.depreciation_ids ?? []).some((line) => !line.posted && line.date <= dueLimit)) throw new Error('Post due depreciation before disposing of the asset');
    if (variant.state !== 'draft') validate(db, variant);
  }
  return variants;
}

function applyVariantDisposals(db, updates, targetId, variants, { date, mainAccumulated, allowOpenCatchUp = true }) {
  let next = db;
  for (const variant of variants) {
    if (variant.main_variant_id !== targetId) continue;
    const currentVar = read(next, 'account.asset', variant.id);
    if (currentVar.disposal_date) {
      const reconciled = reconcileDisposedVariantRecovery(next, currentVar, { date, mainAccumulated });
      next = reconciled.db;
      if (reconciled.vals) updates.set(currentVar.id, reconciled.vals);
    } else if (currentVar.state === 'draft') {
      updates.set(currentVar.id, { state: 'cancel', depreciation_ids: [] });
    } else {
      const prepared = prepareVariantDisposal(
        next,
        allowOpenCatchUp ? currentVar : { ...currentVar, state: currentVar.state === 'open' ? 'open' : currentVar.state },
        { date, mainAccumulated },
      );
      next = prepared.db;
      updates.set(currentVar.id, prepared.vals);
    }
  }
  return next;
}

/** Post due depreciation, drop the rest of the board and book the sale or scrapping of the asset. */
export function disposeAsset(db, asset, { date, saleValue, invoiceId = null, invoiceLine = 0, invoiceLines = [], lossAccountId = null, gainAccountId = null, note = '' }) {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  if (!['open', 'paused', 'close'].includes(asset.state) || asset.disposal_date || asset.activation_date) throw new Error('Only running or paused assets can be disposed');
  if (!date) throw new Error('Set a disposal date');
  if (saleValue != null && !(Number(saleValue) >= 0)) throw new Error('The sale price cannot be negative');
  if (Number(saleValue) > 0 && !invoiceId && !invoiceLines.length) throw new Error('Select the customer invoice for this sale');
  if ((asset.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Disposal date cannot precede posted depreciation');
  const dueCutoff = (rec) => (rec.state === 'paused' && rec.pause_date && rec.pause_date < date ? rec.pause_date : date);
  if (asset.state !== 'open' && (asset.depreciation_ids ?? []).some((line) => !line.posted && line.date <= dueCutoff(asset))) throw new Error('Post due depreciation before disposing of the asset');
  validate(db, asset);
  if (asset.main_variant_id) {
    if (invoiceId || invoiceLines.length || Number(saleValue || 0) > 0) {
      throw new Error('Disposal fields can only be set through Sell or Dispose');
    }
    const main = read(db, 'account.asset', asset.main_variant_id);
    const caughtUp = main ? postDepreciation(db, main, date) : db;
    const currentMain = main ? read(caughtUp, 'account.asset', main.id) : null;
    const mainAccumulated = accruedDepreciationCentsAt(caughtUp, currentMain, date);
    const prepared = prepareVariantDisposal(caughtUp, read(caughtUp, 'account.asset', asset.id), { date, mainAccumulated });
    const next = write(prepared.db, 'account.asset', asset.id, prepared.vals);
    return note?.trim() ? postNote(next, 'account.asset', asset.id, note.trim()) : next;
  }
  const children = assetDescendants(db, asset.id);
  for (const child of children) {
    if ((child.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Disposal date cannot precede posted depreciation');
    if (child.state !== 'open' && (child.depreciation_ids ?? []).some((line) => !line.posted && line.date <= dueCutoff(child))) throw new Error('Post due depreciation before disposing of the asset');
  }
  const variants = validateVariantsForDisposal(db, [asset.id, ...children.map((c) => c.id)], date);
  if (invoiceId && invoiceLines.length) throw new Error('Select a sale invoice line');
  const seen = new Set();
  const selectedLines = invoiceLines.map((selected) => {
    const key = `${selected.invoice_id}:${selected.line_index}`;
    if (seen.has(key)) throw new Error('Sale invoice line already used by another asset disposal');
    seen.add(key);
    const selectedInvoice = read(db, 'account.move', selected.invoice_id);
    const info = saleInvoiceLineInfo(selectedInvoice, selected.line_index);
    const { error } = saleInvoiceError(db, asset, { invoice: selectedInvoice, invoiceLine: selected.line_index, date, saleValue: info?.amount / 100 });
    if (error) throw new Error(error);
    return info;
  });
  const invoice = invoiceId && read(db, 'account.move', invoiceId);
  const lineInfo = invoice && saleInvoiceLineInfo(invoice, invoiceLine);
  const effectiveSaleValue = saleValue == null || saleValue === '' ? (lineInfo ? lineInfo.amount / 100 : undefined) : saleValue;
  const { error: saleError } = invoiceId ? saleInvoiceError(db, asset, { invoice, invoiceLine, date, saleValue: effectiveSaleValue }) : { error: null, lineInfo: null };
  if (saleError) throw new Error(saleError);
  const sale = selectedLines.length ? selectedLines.reduce((sum, line) => sum + line.amount, 0) : invoice ? lineInfo.amount : cents(saleValue ?? 0);
  if (selectedLines.length && saleValue != null && cents(saleValue) !== sale) throw new Error('Sale price must match the invoice line amount');
  if (sale < 0) throw new Error('The sale price cannot be negative');
  let depreciated = postDepreciation(db, asset, date, { partial: true });
  for (const child of children) {
    depreciated = postDepreciation(depreciated, read(depreciated, 'account.asset', child.id), date, { partial: true });
  }
  const current = read(depreciated, 'account.asset', asset.id);
  const currentChildren = children.map((c) => read(depreciated, 'account.asset', c.id));
  const kept = (current.depreciation_ids ?? []).filter((l) => l.posted);
  const original = cents(asset.original_value);
  const accumulated = postedCents(current) + cents(asset.already_depreciated);
  const totalOriginal = original + currentChildren.reduce((sum, c) => sum + cents(c.original_value), 0);
  const totalAccumulated = accumulated + currentChildren.reduce((sum, c) => sum + postedCents(c) + cents(c.already_depreciated), 0);
  const loss = totalOriginal - totalAccumulated - sale;
  const company = asset.company_id ?? 1;
  // Immutable db: resolving the disposal account after the depreciation catch-up persists nothing on failure.
  const companyRecord = read(db, 'res.company', company);
  const disposalAccount = loss > 0 ? (lossAccountId ?? companyRecord?.loss_account_id) : loss < 0 ? (gainAccountId ?? companyRecord?.gain_account_id) : null;
  const disposalRecord = disposalAccount && read(db, 'account.account', disposalAccount);
  if (loss && (!disposalRecord || disposalRecord.active === false || !accountInCompany(disposalRecord, company))) throw new Error(`Configure the disposal ${loss > 0 ? 'loss' : 'gain'} account on company ${companyRecord?.name ?? company}`);
  const journal = asset.journal_id ?? journalId(depreciated, 'MISC', company) ?? 'MISC';
  const assetAcc = asset.account_asset_id;
  const depAcc = asset.account_depreciation_id;
  const lines = [
    { account: assetAcc, credit: original / 100 },
    accumulated > 0 && { account: depAcc, debit: accumulated / 100 },
    ...currentChildren.flatMap((c) => {
      const cOrig = cents(c.original_value);
      const cAcc = postedCents(c) + cents(c.already_depreciated);
      return [
        { account: c.account_asset_id, credit: cOrig / 100 },
        cAcc > 0 && { account: c.account_depreciation_id, debit: cAcc / 100 },
      ].filter(Boolean);
    }),
    sale > 0 && lineInfo && { account: lineInfo.accountId, debit: sale / 100 },
    ...selectedLines.filter((line) => line.amount !== 0).map((line) => ({ account: line.accountId, ...(line.amount > 0 ? { debit: line.amount / 100 } : { credit: -line.amount / 100 }) })),
    loss > 0 && { account: disposalAccount, debit: loss / 100, analytic_distribution: asset.analytic_distribution },
    loss < 0 && { account: disposalAccount, credit: -loss / 100, analytic_distribution: asset.analytic_distribution },
  ].filter(Boolean);
  const { db: booked, id } = postEntry(depreciated, { journal, date, ref: `${asset.name} disposal`, lines, company });
  let next = postAnalytic(booked, id);
  const updates = new Map();
  for (const c of currentChildren) {
    const cKept = (c.depreciation_ids ?? []).filter((l) => l.posted);
    const cAccumulated = postedCents(c) + cents(c.already_depreciated);
    updates.set(c.id, {
      depreciation_ids: cKept,
      cancelled_depreciation_ids: (c.depreciation_ids ?? []).filter((l) => !l.posted).map((l) => ({ ...l, cancelled: true })),
      state: 'close',
      disposal_date: date,
      disposal_move_id: id,
    });
    next = applyVariantDisposals(next, updates, c.id, variants, { date, mainAccumulated: cAccumulated });
  }
  next = applyVariantDisposals(next, updates, asset.id, variants, { date, mainAccumulated: accumulated });
  updates.set(asset.id, {
    depreciation_ids: kept,
    cancelled_depreciation_ids: (current.depreciation_ids ?? []).filter((l) => !l.posted).map((l) => ({ ...l, cancelled: true })),
    state: 'close',
    disposal_date: date,
    sale_value: sale / 100,
    sale_invoice_id: invoice?.id ?? null,
    sale_invoice_line: invoice ? Number(invoiceLine) : null,
    ...(invoiceLines.length ? { sale_invoice_line_ids: invoiceLines } : {}),
    disposal_move_id: id,
  });
  let result = writeManyAtomic(next, 'account.asset', updates);
  if (note?.trim()) {
    for (const targetId of updates.keys()) {
      result = postNote(result, 'account.asset', targetId, note.trim());
    }
  }
  return result;
}

/** Modify a running or paused asset: apply value increase or decrease (impairment/revaluation), post adjusting entry, and recompute remaining board. */
export function modifyAsset(db, asset, { date = today(), value_change = 0, valueChange = value_change, accountId = null, increaseAccountId = null, depreciationAccountId = null, expenseAccountId = null, methodNumber = null, methodPeriod = null, methodMode = null, methodRate = null, salvageValue = null } = {}) {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  if (!['open', 'paused'].includes(asset.state) || asset.disposal_date) throw new Error('Only running or paused assets can be modified');
  if (!date) throw new Error('Set a modification date');
  if (!validDate(date)) throw new Error('Set a valid modification date');
  if (asset.acquisition_date && date < asset.acquisition_date) throw new Error('Modification date cannot precede acquisition date');
  if ((asset.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Modification date cannot precede posted depreciation');
  if ((asset.revaluation_ids ?? []).some((entry) => entry.date > date)) throw new Error('Modification date cannot precede an existing revaluation');

  if (Number(valueChange) < 0 && !accountId && !expenseAccountId && !asset.account_depreciation_expense_id) throw new Error(`Configure the loss or expense account on asset ${asset.name}`);
  validate(db, asset);
  let nextDb = asset.method === 'no_depreciation' ? db : postDepreciation(db, asset, date);
  asset = read(nextDb, 'account.asset', asset.id) ?? asset;
  if ((asset.depreciation_ids ?? []).some((line) => !line.posted && line.date <= date)) throw new Error('Post due depreciation before modifying the asset');

  if (methodPeriod != null && String(methodPeriod) !== String(asset.method_period) && methodNumber == null) throw new Error('Enter a remaining duration when changing the period');
  const delta = cents(valueChange || 0);
  if (asset.main_variant_id && delta !== 0) throw new Error('Change asset value on the main asset rather than a ledger variant');
  if (delta > 0 && asset.method !== 'no_depreciation' && ((salvageValue != null && cents(salvageValue) !== cents(asset.salvage_value)) || methodNumber != null || (methodPeriod != null && String(methodPeriod) !== String(asset.method_period)) || (methodMode != null && methodMode !== (asset.method_mode ?? 'duration')) || (methodRate != null && Number(methodRate) !== Number(asset.method_rate)))) throw new Error('Change depreciation settings separately from a gross increase');
  if ((delta <= 0 || asset.method === 'no_depreciation') && ((depreciationAccountId && depreciationAccountId !== asset.account_depreciation_id) || (delta === 0 && expenseAccountId && expenseAccountId !== asset.account_depreciation_expense_id))) throw new Error('Change depreciation accounts only on a gross increase');
  const currentOriginal = cents(asset.original_value);
  const newOriginal = currentOriginal + delta;
  if (!(newOriginal > 0)) throw new Error('The original value must remain positive');

  const currentSalvage = salvageValue != null ? cents(salvageValue) : cents(asset.salvage_value || 0);
  if (!(currentSalvage < newOriginal)) throw new Error('The not depreciable value must be lower than the original value');

  const postedLines = (asset.depreciation_ids ?? []).filter((l) => l.posted);
  const postedAmount = postedCents(asset) + cents(asset.already_depreciated);
  if (newOriginal < postedAmount + currentSalvage) throw new Error('The new value cannot be lower than the already depreciated amount');

  const propagatesValueToVariants = !asset.main_variant_id && delta !== 0 && (delta < 0 || asset.method === 'no_depreciation');
  let liveVariants = [];
  if (propagatesValueToVariants) {
    liveVariants = search(nextDb, 'account.asset').filter((a) => a.main_variant_id === asset.id && a.state !== 'cancel');
    if (liveVariants.some((v) => isDisposedAsset(v))) {
      throw new Error('Cannot modify value of an asset with a disposed ledger variant');
    }
    for (const v of liveVariants) {
      if ((v.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Modification date cannot precede posted depreciation');
      if ((v.revaluation_ids ?? []).some((entry) => entry.date > date)) throw new Error('Modification date cannot precede an existing revaluation');
      if (v.state === 'open' && v.method !== 'no_depreciation') {
        nextDb = postDepreciation(nextDb, v, date);
      }
      const currentVar = read(nextDb, 'account.asset', v.id);
      if (currentVar.state !== 'draft') {
        if ((currentVar.depreciation_ids ?? []).some((line) => !line.posted && line.date <= date)) throw new Error('Post due depreciation before modifying the asset');
        const vPostedAmount = postedCents(currentVar) + cents(currentVar.already_depreciated);
        const vSalvage = cents(currentVar.salvage_value || 0);
        if (newOriginal < vPostedAmount + vSalvage) throw new Error('The new value cannot be lower than the already depreciated amount');
        const vUnposted = (currentVar.depreciation_ids ?? []).filter((l) => !l.posted);
        if (currentVar.method !== 'no_depreciation' && vUnposted.length < 1 && newOriginal > vPostedAmount + vSalvage) {
          throw new Error('Remaining duration must be at least 1 period');
        }
      }
    }
    liveVariants = liveVariants.map((v) => read(nextDb, 'account.asset', v.id));
  }

  const company = asset.company_id ?? 1;
  const journal = asset.main_variant_id ? asset.ledger_journal_id : (asset.journal_id ?? journalId(nextDb, 'MISC', company) ?? 'MISC');
  const assetAcc = delta > 0 && increaseAccountId ? configuredAccount(nextDb, increaseAccountId, company, 'fixed asset', asset.name || 'the asset', { rejectDeprecated: increaseAccountId !== asset.account_asset_id }) : asset.account_asset_id;
  const childDepAcc = delta > 0 && asset.method !== 'no_depreciation'
    ? (depreciationAccountId ? configuredAccount(nextDb, depreciationAccountId, company, 'depreciation', asset.name || 'the asset', { rejectDeprecated: depreciationAccountId !== asset.account_depreciation_id }) : asset.account_depreciation_id)
    : asset.account_depreciation_id;
  const childExpAcc = delta > 0 && asset.method !== 'no_depreciation'
    ? (expenseAccountId ? configuredAccount(nextDb, expenseAccountId, company, 'depreciation expense', asset.name || 'the asset', { rejectDeprecated: expenseAccountId !== asset.account_depreciation_expense_id }) : asset.account_depreciation_expense_id)
    : asset.account_depreciation_expense_id;

  let adjustmentMoveId = null;
  if (delta !== 0) {
    if (!assetAcc) throw new Error('Configure the fixed asset account on the asset before modifying its value');
    let counterpartAcc;
    if (delta > 0) {
      if (!accountId) throw new Error('Select a counterpart account for the asset value increase');
      counterpartAcc = accountId;
    } else {
      counterpartAcc = accountId ?? expenseAccountId ?? asset.account_depreciation_expense_id;
      if (!counterpartAcc) throw new Error('Configure a loss or expense account on the asset (or select a counterpart account) for the impairment');
    }
    // A selected counterpart must be active and belong to the asset company, like the asset's own accounts (Qodo 39).
    counterpartAcc = configuredAccount(nextDb, counterpartAcc, company, 'counterpart', asset.name || 'the asset', {
      rejectDeprecated: !(delta < 0 && !accountId && (!expenseAccountId || expenseAccountId === asset.account_depreciation_expense_id)),
    });
    const lines = delta > 0
      ? [
          { account: assetAcc, debit: delta / 100 },
          { account: counterpartAcc, credit: delta / 100, analytic_distribution: asset.analytic_distribution },
        ]
      : [
          { account: counterpartAcc, debit: -delta / 100, analytic_distribution: asset.analytic_distribution },
          { account: assetAcc, credit: -delta / 100 },
        ];
    const { db: booked, id: moveId } = postEntry(nextDb, { journal, date, ref: `${asset.name} value adjustment`, lines, company });
    nextDb = postAnalytic(booked, moveId);
    adjustmentMoveId = moveId;
  }

  if (delta > 0 && asset.method !== 'no_depreciation') {
    const remaining = (asset.depreciation_ids ?? []).filter((line) => !line.posted);
    const duration = methodNumber != null ? Number(methodNumber) : remaining.length;
    if (duration < 1) throw new Error('Remaining duration must be at least 1 period');
    const computation = asset.prorata_computation_type ?? assetProrataComputation(asset);
    const childProrataDate = defaultProrataDate(date, methodPeriod ?? asset.method_period, computation);
    const child = create(nextDb, 'account.asset', {
      name: asset.name, parent_id: asset.id, gross_increase_move_id: adjustmentMoveId, acquisition_date: date, original_value: delta / 100,
      salvage_value: 0, already_depreciated: 0, state: 'draft', depreciation_ids: [],
      company_id: company, journal_id: read(nextDb, 'account.journal', asset.journal_id)?.type === 'general' ? asset.journal_id : journalId(nextDb, 'MISC', company), account_asset_id: assetAcc,
      account_depreciation_id: childDepAcc, account_depreciation_expense_id: childExpAcc,
      method: asset.method, method_number: duration, method_period: methodPeriod ?? asset.method_period, method_mode: methodMode ?? asset.method_mode, method_rate: methodRate ?? asset.method_rate,
      method_progress_factor: asset.method_progress_factor, prorata: asset.prorata,
      prorata_computation_type: computation,
      prorata_date: childProrataDate,
      analytic_distribution: asset.analytic_distribution,
      ...copiedAssetProperties(nextDb, asset, assetAcc),
    });
    return confirmAsset(child.db, read(child.db, 'account.asset', child.id));
  }

  const unpostedLines = (asset.depreciation_ids ?? []).filter((l) => !l.posted);
  const remainingPeriods = methodNumber != null ? Number(methodNumber) : unpostedLines.length;
  if (asset.method !== 'no_depreciation' && remainingPeriods < 1 && newOriginal > postedAmount + currentSalvage) throw new Error('Remaining duration must be at least 1 period');

  const lastDate = postedLines.length ? postedLines.at(-1).date : null;
  const newUnpostedLines = asset.method !== 'no_depreciation' && remainingPeriods > 0
    ? depreciationBoard(
        { ...asset, method_period: methodPeriod ?? asset.method_period, method_mode: methodMode ?? asset.method_mode, method_rate: methodRate ?? asset.method_rate, original_value: newOriginal / 100, salvage_value: currentSalvage / 100 },
        {
          periods: remainingPeriods,
          dates: methodPeriod && methodPeriod !== asset.method_period ? null : unpostedLines.map((l) => l.date),
          startDate: lastDate,
          remainingBase: newOriginal - currentSalvage - postedAmount,
          initialCumulated: postedAmount,
        },
      ).map((l) => ({ ...l, posted: false, move_id: null }))
    : [];

  const updatedDepreciationIds = [...postedLines, ...newUnpostedLines];
  const mainUpdate = {
    original_value: newOriginal / 100,
    revaluation_ids: delta ? [...(asset.revaluation_ids ?? []), { date, amount: delta / 100, move_id: adjustmentMoveId }] : (asset.revaluation_ids ?? []),
    salvage_value: currentSalvage / 100,
    ...(asset.method !== 'no_depreciation' && methodNumber != null ? { method_number: postedLines.length + remainingPeriods } : {}),
    ...(methodPeriod != null ? { method_period: methodPeriod } : {}),
    ...(methodMode != null ? { method_mode: methodMode } : {}),
    ...(methodRate != null ? { method_rate: methodRate } : {}),
    depreciation_ids: updatedDepreciationIds,
    state: asset.method !== 'no_depreciation' && (newOriginal === postedAmount + currentSalvage || (updatedDepreciationIds.length && updatedDepreciationIds.every((l) => l.posted))) ? 'close' : asset.state,
  };
  if (!liveVariants.length) {
    return write(nextDb, 'account.asset', asset.id, mainUpdate);
  }
  const updates = new Map([[asset.id, mainUpdate]]);
  for (const v of liveVariants) {
    if (v.state === 'draft') {
      updates.set(v.id, {
        original_value: newOriginal / 100,
        ...(v.depreciation_ids?.length
          ? { depreciation_ids: depreciationBoard({ ...v, original_value: newOriginal / 100 }).map((l) => ({ ...l, posted: false, move_id: null })) }
          : {}),
      });
    } else {
      const vPosted = (v.depreciation_ids ?? []).filter((l) => l.posted);
      const vUnposted = (v.depreciation_ids ?? []).filter((l) => !l.posted);
      const vPostedAmount = postedCents(v) + cents(v.already_depreciated);
      const vSalvage = cents(v.salvage_value || 0);
      const vLastDate = vPosted.length ? vPosted.at(-1).date : null;
      const vNewUnposted = v.method !== 'no_depreciation' && vUnposted.length > 0
        ? depreciationBoard(
            { ...v, original_value: newOriginal / 100, salvage_value: vSalvage / 100 },
            {
              periods: vUnposted.length,
              dates: vUnposted.map((l) => l.date),
              startDate: vLastDate,
              remainingBase: newOriginal - vSalvage - vPostedAmount,
              initialCumulated: vPostedAmount,
            },
          ).map((l) => ({ ...l, posted: false, move_id: null }))
        : [];
      const vUpdatedDepIds = [...vPosted, ...vNewUnposted];
      const vClosed = v.method !== 'no_depreciation' && (newOriginal === vPostedAmount + vSalvage || (vUpdatedDepIds.length && vUpdatedDepIds.every((l) => l.posted)));
      updates.set(v.id, {
        original_value: newOriginal / 100,
        revaluation_ids: [...(v.revaluation_ids ?? []), { date, amount: delta / 100, move_id: adjustmentMoveId }],
        depreciation_ids: vUpdatedDepIds,
        ...(vClosed ? { state: 'close' } : {}),
      });
    }
  }
  return writeManyAtomic(nextDb, 'account.asset', updates);
}

export function createAssetsFromJournalItems(db, selections) {
  if (!selections.length) throw new Error('Select at least one journal item');
  const seen = new Set();
  const lines = selections.map((selection) => {
    const key = JSON.stringify([selection.move_id, selection.line_identity]);
    if (seen.has(key)) throw new Error('Journal item selected more than once');
    seen.add(key);
    const { move, items } = sourceMoveJournalItems(db, selection.move_id);
    const matches = items.filter((line) => line.line_identity === selection.line_identity);
    if (!move || matches.length !== 1) throw new Error('Selected journal item is missing or ambiguous');
    const line = matches[0];
    if (isPurchaseTaxItem(db, move, line)) throw new Error('Invalid asset source journal item');
    if (cents(line.debit) - cents(line.credit) - cents(sourceJournalItemRefundedBase(db, move, line)) <= 0) throw new Error('Only debit journal items with a positive balance can create assets');
    if (!isValidFixedAssetAccount(read(db, 'account.account', line.account_id), move.company_id ?? 1)) throw new Error('Select a valid fixed asset account');
    if (journalItemHasAsset(db, move, line)) throw new Error('Journal item already has an asset');
    return { move, line };
  });
  const { move, line } = lines[0];
  if (lines.some((item) => item.line.account_id !== line.account_id || item.line.company_id !== line.company_id)) throw new Error('Select journal items from the same company and account');
  const nonDeductibleTax = lines.reduce((sum, item) => sum + cents(sourceJournalItemTax(db, item.move, item.line)), 0) / 100;
  const amount = lines.reduce((sum, item) => sum + cents(item.line.debit) - cents(item.line.credit) - cents(sourceJournalItemRefundedBase(db, item.move, item.line)), 0) / 100 + nonDeductibleTax;
  const date = lines.map((item) => item.line.date).sort()[0];
  const partners = new Set(lines.map((item) => item.line.partner_id ?? item.move.partner_id ?? null));
  const partner = partners.size === 1 ? [...partners][0] : null;
  const refundMoveIds = [...new Set(lines.flatMap((item) => sourceJournalItemRefundMoveIds(db, item.move, item.line)))];
  return create(db, 'account.asset', { ...assetDraftValues(db, move, line, { amount, accountId: line.account_id, date }), partner_id: partner, refund_move_ids: refundMoveIds, non_deductible_tax_value: nonDeductibleTax, source_move_id: line.move_id, source_line_identity: line.line_identity, original_move_line_ids: selections.map(({ move_id, line_identity }) => ({ move_id, line_identity })) }).db;
}
/** Transfer the remaining book value into a new asset. */
export function activateDepreciation(db, asset, { date = today(), newAccountAssetId, note = '' } = {}) {
  asset = read(db, 'account.asset', asset.id) ?? asset;
  if (asset.main_variant_id) throw new Error('Activate depreciation on the main asset rather than a ledger variant');
  if (asset.state !== 'open' || asset.disposal_date) throw new Error('Only running assets can activate depreciation');
  if (!date) throw new Error('Set an activation date');
  if (asset.acquisition_date && date < asset.acquisition_date) throw new Error('Invalid activation date');
  if ((asset.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Modification date cannot precede posted depreciation');
  if ((asset.revaluation_ids ?? []).some((entry) => entry.date > date)) throw new Error('Activation date cannot precede an existing revaluation');
  const company = asset.company_id ?? 1;
  if (!isValidFixedAssetAccount(read(db, 'account.account', newAccountAssetId), company)) throw new Error('Select a valid fixed asset account');
  const target = configuredAccount(db, newAccountAssetId, company, 'fixed asset', asset.name || 'the asset', { rejectDeprecated: true });
  const initialVariants = search(db, 'account.asset').filter((a) => a.main_variant_id === asset.id && a.state !== 'cancel');
  for (const variant of initialVariants) {
    if ((variant.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Modification date cannot precede posted depreciation');
  }
  let next = postDepreciation(db, asset, date);
  for (const variant of initialVariants) {
    if (variant.state === 'open') {
      next = postDepreciation(next, read(next, 'account.asset', variant.id), date);
    }
  }
  asset = read(next, 'account.asset', asset.id);
  const liveVariants = initialVariants.map((v) => read(next, 'account.asset', v.id));
  const value = cents(asset.original_value) - cents(asset.already_depreciated) - postedCents(asset);
  if (value <= 0) throw new Error('The asset book value must be positive');
  if (cents(asset.already_depreciated) + postedCents(asset) > 0) requireAssetAccount(next, asset, 'account_depreciation_id', 'depreciation');
  if (cents(asset.salvage_value) >= value) throw new Error('The not depreciable value must be lower than the transferred value');
  for (const variant of liveVariants) {
    if (cents(variant.salvage_value ?? 0) >= value) throw new Error('The not depreciable value must be lower than the transferred value');
  }
  let transferMoveId = null;
  if (target !== asset.account_asset_id) {
    const entry = postEntry(next, { journal: asset.journal_id ?? journalId(next, 'MISC', company), date, ref: `${asset.name} transfer`, company, lines: [
      { account: target, debit: value / 100 }, { account: asset.account_asset_id, credit: value / 100 },
    ] });
    next = entry.db;
    transferMoveId = entry.id;
  }
  const remaining = (asset.depreciation_ids ?? []).filter((line) => !line.posted);
  const targetAccount = read(next, 'account.account', target);
  const targetModel = targetAccount?.asset_model_id && read(next, 'account.asset.model', targetAccount.asset_model_id);
  const child = create(next, 'account.asset', {
    name: asset.name, origin_asset_id: asset.id, transfer_move_id: transferMoveId, acquisition_date: date, original_value: value / 100,
    salvage_value: asset.salvage_value ?? 0, already_depreciated: 0, state: 'draft', depreciation_ids: [],
    company_id: company, journal_id: targetModel?.journal_id ?? asset.journal_id, account_asset_id: target,
    model_id: targetModel?.id ?? null,
    account_depreciation_id: targetModel?.account_depreciation_id ?? targetAccount?.asset_depreciation_account_id ?? asset.account_depreciation_id,
    account_depreciation_expense_id: targetModel?.account_depreciation_expense_id ?? targetAccount?.asset_expense_account_id ?? asset.account_depreciation_expense_id,
    method: targetModel?.method ?? asset.method, method_number: targetModel?.method_number ?? (remaining.length || asset.method_number), method_period: targetModel?.method_period ?? asset.method_period,
    method_progress_factor: targetModel?.method_progress_factor ?? asset.method_progress_factor, prorata: targetModel?.prorata ?? asset.prorata, analytic_distribution: asset.analytic_distribution,
    ...copiedAssetProperties(next, asset, target),
  });
  const closeUpdates = new Map([[asset.id, { state: 'close', depreciation_ids: (asset.depreciation_ids ?? []).filter((line) => line.posted), cancelled_depreciation_ids: [...(asset.cancelled_depreciation_ids ?? []), ...remaining.map((line) => ({ ...line, cancelled: true }))] }]]);
  const variantMeta = [];
  for (const variant of liveVariants) {
    const vRemaining = (variant.depreciation_ids ?? []).filter((line) => !line.posted);
    variantMeta.push({ variant, remainingCount: vRemaining.length });
    if (variant.state === 'draft') {
      closeUpdates.set(variant.id, { state: 'cancel', depreciation_ids: [] });
    } else {
      closeUpdates.set(variant.id, {
        state: 'close',
        depreciation_ids: (variant.depreciation_ids ?? []).filter((line) => line.posted),
        cancelled_depreciation_ids: [...(variant.cancelled_depreciation_ids ?? []), ...vRemaining.map((line) => ({ ...line, cancelled: true }))],
      });
    }
  }
  next = writeManyAtomic(child.db, 'account.asset', closeUpdates);
  next = confirmAsset(next, read(next, 'account.asset', child.id));
  const newMain = read(next, 'account.asset', child.id);
  for (const { variant, remainingCount } of variantMeta) {
    const computation = variant.prorata_computation_type ?? assetProrataComputation(variant);
    const period = variant.method_period ?? newMain.method_period ?? '12';
    const createdVar = createLedgerVariantRecord(next, newMain, {
      ledgerGroupId: variant.ledger_group_id,
      ledgerJournalId: variant.ledger_journal_id,
      accountDepreciationId: variant.account_depreciation_id,
      accountExpenseId: variant.account_depreciation_expense_id,
      accountRecoveryId: variant.account_recovery_id ?? null,
      method: variant.method,
      methodNumber: remainingCount || variant.method_number,
      methodPeriod: period,
      methodMode: variant.method_mode,
      methodRate: variant.method_rate,
      methodProgressFactor: variant.method_progress_factor,
      prorata: variant.prorata,
      prorataComputationType: computation,
      prorataDate: defaultProrataDate(date, period, computation),
      salvageValue: variant.salvage_value ?? 0,
      analyticDistribution: variant.analytic_distribution ?? newMain.analytic_distribution ?? null,
    });
    next = createdVar.db;
    if (variant.state !== 'draft') {
      next = confirmAsset(next, read(next, 'account.asset', createdVar.id));
    }
  }
  return note?.trim() ? postNote(next, 'account.asset', asset.id, note.trim()) : next;
}

function cancelRefundedAsset(db, asset, refundMove) {
  const unposted = (asset.depreciation_ids ?? []).filter((l) => !l.posted);
  const variants = search(db, 'account.asset').filter((a) => a.main_variant_id === asset.id && a.state !== 'cancel');
  if (variants.some((v) => isDisposedAsset(v))) {
    throw new Error('Cannot cancel an asset with posted entries or linked assets');
  }
  let next = db;
  const updates = new Map([[asset.id, {
    state: 'cancel', refund_move_ids: [...(asset.refund_move_ids ?? []), refundMove.id], non_deductible_tax_value: 0, depreciation_ids: [],
    cancelled_depreciation_ids: [...(asset.cancelled_depreciation_ids ?? []), ...unposted.map((l) => ({ ...l, cancelled: true }))],
  }]]);
  for (const variant of variants) {
    const vUnposted = (variant.depreciation_ids ?? []).filter((l) => !l.posted);
    if (variant.state === 'draft' || !(variant.depreciation_ids ?? []).some((l) => l.posted)) {
      updates.set(variant.id, {
        state: 'cancel', refund_move_ids: [...(variant.refund_move_ids ?? []), refundMove.id], non_deductible_tax_value: 0, depreciation_ids: [],
        cancelled_depreciation_ids: [...(variant.cancelled_depreciation_ids ?? []), ...vUnposted.map((l) => ({ ...l, cancelled: true }))],
      });
    } else {
      const prepared = prepareCancelReversals(next, variant, { allowVariantCascade: true });
      next = prepared.db;
      updates.set(variant.id, {
        ...prepared.vals,
        refund_move_ids: [...(variant.refund_move_ids ?? []), refundMove.id], non_deductible_tax_value: 0,
        cancelled_depreciation_ids: [...(variant.cancelled_depreciation_ids ?? []), ...vUnposted.map((l) => ({ ...l, cancelled: true }))],
      });
    }
  }
  return writeManyAtomic(next, 'account.asset', updates);
}

function disposeRefundedAsset(db, asset, refundMove) {
  const date = refundMove.invoice_date ?? refundMove.date ?? today();
  if ((asset.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Disposal date cannot precede posted depreciation');
  validate(db, asset);
  // A paused board does not accrue during its pause. Running boards catch up as normal.
  const depreciated = asset.state === 'open' ? postDepreciation(db, asset, date) : db;
  const current = read(depreciated, 'account.asset', asset.id);
  const accumulated = postedCents(current) + cents(current.already_depreciated);
  if (!accumulated) return cancelRefundedAsset(depreciated, current, refundMove);
  const variants = search(depreciated, 'account.asset').filter((a) => a.main_variant_id === current.id && a.state !== 'cancel');
  for (const variant of variants) {
    if (variant.disposal_date) continue;
    if ((variant.depreciation_ids ?? []).some((line) => line.posted && line.date > date)) throw new Error('Disposal date cannot precede posted depreciation');
    if (variant.state !== 'draft') validate(depreciated, variant);
  }
  const company = current.company_id ?? 1;
  const companyRecord = read(depreciated, 'res.company', company);
  const gain = configuredAccount(depreciated, companyRecord?.gain_account_id, company, 'gain', current.name || 'the asset');
  const journal = current.journal_id ?? journalId(depreciated, 'MISC', company) ?? 'MISC';
  // The refund already credited the gross asset account; clear only accumulated depreciation.
  const { db: booked, id } = postEntry(depreciated, { journal, date, ref: `${current.name} refund disposal`, company, lines: [
    { account: current.account_depreciation_id, debit: accumulated / 100 },
    { account: gain, credit: accumulated / 100, analytic_distribution: current.analytic_distribution },
  ] });
  let next = postAnalytic(booked, id);
  const updates = new Map([[current.id, {
    non_deductible_tax_value: 0, refund_move_ids: [...(current.refund_move_ids ?? []), refundMove.id],
    depreciation_ids: (current.depreciation_ids ?? []).filter((line) => line.posted),
    cancelled_depreciation_ids: [...(current.cancelled_depreciation_ids ?? []), ...(current.depreciation_ids ?? []).filter((line) => !line.posted).map((line) => ({ ...line, cancelled: true }))],
    state: 'close', disposal_date: date, sale_value: 0, disposal_move_id: id, refund_disposal_move_id: refundMove.id,
  }]]);
  next = applyVariantDisposals(next, updates, current.id, variants, { date, mainAccumulated: accumulated });
  for (const variant of variants) if (updates.has(variant.id)) updates.set(variant.id, { ...updates.get(variant.id), non_deductible_tax_value: 0, refund_move_ids: [...(variant.refund_move_ids ?? []), refundMove.id] });
  return writeManyAtomic(next, 'account.asset', updates);
}

function buildReducedAssetUpdate(db, target, refundMove, refundAmount, newOriginal) {
  if (target.state === 'draft') {
    return {
      db,
      vals: {
        original_value: newOriginal,
        depreciation_ids: target.depreciation_ids?.length
          ? depreciationBoard({ ...target, original_value: newOriginal }).map((l) => ({ ...l, posted: false, move_id: null }))
          : [],
      },
    };
  }
  const postedLines = (target.depreciation_ids ?? []).filter((l) => l.posted);
  const postedAmount = postedCents(target) + cents(target.already_depreciated);
  const unpostedLines = (target.depreciation_ids ?? []).filter((l) => !l.posted);
  const currentSalvage = cents(target.salvage_value || 0);
  const revalEntry = { date: refundMove.date || refundMove.invoice_date || today(), amount: -refundAmount, move_id: refundMove.id };

  if (cents(newOriginal) <= postedAmount + currentSalvage) {
    const excess = Math.max(0, postedAmount - cents(newOriginal));
    let adjustment = null;
    if (excess) {
      const company = target.company_id ?? 1;
      const journal = target.main_variant_id ? target.ledger_journal_id : (target.journal_id ?? journalId(db, 'MISC', company) ?? 'MISC');
      const expense = configuredAccount(db, target.account_depreciation_expense_id, company, 'depreciation expense', target.name || 'the asset');
      const date = refundMove.invoice_date ?? refundMove.date ?? today();
      if (postedLines.some((line) => line.date > date)) throw new Error('Modification date cannot precede posted depreciation');
      const booked = postEntry(db, { journal, date, ref: `${target.name} refund depreciation adjustment`, company, lines: [
        { account: target.account_depreciation_id, debit: excess / 100 },
        { account: expense, credit: excess / 100, analytic_distribution: target.analytic_distribution },
      ] });
      db = postAnalytic(booked.db, booked.id);
      adjustment = { date, amount: -excess / 100, posted: true, move_id: booked.id };
    }
    return {
      db,
      vals: {
        original_value: newOriginal,
        salvage_value: Math.max(0, Math.min(currentSalvage, cents(newOriginal) - postedAmount + excess)) / 100,
        revaluation_ids: [...(target.revaluation_ids ?? []), revalEntry],
        state: 'close',
        depreciation_ids: adjustment ? [...postedLines, adjustment] : postedLines,
        cancelled_depreciation_ids: [
          ...(target.cancelled_depreciation_ids ?? []),
          ...unpostedLines.map((l) => ({ ...l, cancelled: true })),
        ],
      },
    };
  }
  const remainingPeriods = unpostedLines.length;
  const lastDate = postedLines.length ? postedLines.at(-1).date : null;
  const newUnpostedLines = remainingPeriods > 0
    ? depreciationBoard(
        { ...target, original_value: newOriginal, salvage_value: currentSalvage / 100 },
        {
          periods: remainingPeriods,
          dates: unpostedLines.map((l) => l.date),
          startDate: lastDate,
          remainingBase: cents(newOriginal) - currentSalvage - postedAmount,
          initialCumulated: postedAmount,
        },
      ).map((l) => ({ ...l, posted: false, move_id: null }))
    : [];
  return {
    db,
    vals: {
      original_value: newOriginal,
      revaluation_ids: [...(target.revaluation_ids ?? []), revalEntry],
      depreciation_ids: [...postedLines, ...newUnpostedLines],
    },
  };
}

function reduceRefundedAsset(db, asset, refundMove, refundAmount, remainingTax = null) {
  const newOriginal = (cents(asset.original_value) - cents(refundAmount)) / 100;
  const variants = search(db, 'account.asset').filter((a) => a.main_variant_id === asset.id && a.state !== 'cancel');
  if (variants.some((v) => isDisposedAsset(v))) {
    throw new Error('Cannot modify value of an asset with a disposed ledger variant');
  }
  const updates = new Map();
  let next = db;
  for (const target of [asset, ...variants]) {
    const res = buildReducedAssetUpdate(next, target, refundMove, refundAmount, newOriginal);
    next = res.db;
    updates.set(target.id, { ...res.vals, refund_move_ids: [...(target.refund_move_ids ?? []), refundMove.id], ...(target.non_deductible_tax_value == null ? {} : { non_deductible_tax_value: remainingTax ?? remainingBillLineTax(next, read(next, 'account.move', asset.bill_id), read(next, 'account.move', asset.bill_id)?.invoice_line_ids?.[asset.bill_line], asset.account_asset_id) }) });
  }
  return writeManyAtomic(next, 'account.asset', updates);
}

/** Adjust assets only when the refund identifies their original bill line. */
export function adjustAssetsForCreditNote(db, refundMove, originalBillMove = (refundMove?.reversed_entry_id ? read(db, 'account.move', refundMove.reversed_entry_id) : null)) {
  if (!refundMove || refundMove.move_type !== 'in_refund' || !refundMove.reversed_entry_id || !originalBillMove) return db;
  const billLines = originalBillMove.invoice_line_ids ?? [];
  const assets = search(db, 'account.asset').filter((a) => a.bill_id === originalBillMove.id && a.state !== 'cancel' && !(a.state === 'close' && a.disposal_date));
  let nextDb = db;
  for (const asset of assets) {
    const billLine = billLines[asset.bill_line];
    if (billLine?.line_id == null) continue;
    const lines = (refundMove.invoice_line_ids ?? []).filter((l) => l.source_line_id != null && String(l.source_line_id) === String(billLine.line_id));
    const baseAmount = lines.reduce((sum, l) => sum + moveToCompany(nextDb, refundMove, Math.abs(subtotal(l, nextDb))), 0);
    const amount = asset.non_deductible_tax_value == null ? baseAmount : refundLineAssetCredit(nextDb, billLine, refundMove, asset.account_asset_id);
    if (!(amount > 0)) continue;
    if (search(nextDb, 'account.asset').some((child) => child.origin_asset_id === asset.id && child.state !== 'cancel')) throw new Error('Cannot refund a transferred asset until its transfer is adjusted');
    if (amount < Number(asset.original_value)) nextDb = reduceRefundedAsset(nextDb, asset, refundMove, amount);
    else if (asset.state === 'draft' || (!(asset.depreciation_ids ?? []).some((l) => l.posted) && !cents(asset.already_depreciated))) nextDb = cancelRefundedAsset(nextDb, asset, refundMove);
    else nextDb = disposeRefundedAsset(nextDb, asset, refundMove);
  }
  const manualAssets = search(nextDb, 'account.asset').filter((asset) => !asset.bill_id && !asset.main_variant_id && asset.state !== 'cancel' && !(asset.state === 'close' && asset.disposal_date) && assetSourceItems(asset).some((source) => source.move_id === originalBillMove.id));
  for (const asset of manualAssets) {
    const refs = assetSourceItems(asset).map((source) => {
      const { move, items } = sourceMoveJournalItems(nextDb, source.move_id);
      return { move, line: items.find((item) => item.line_identity === source.line_identity) };
    });
    if (refs.some(({ move, line }) => !move || !line)) throw new Error('Invalid asset source journal item');
    const matching = refs.filter(({ move, line }) => move.id === originalBillMove.id && (line.invoice_sources ?? []).some((source) => {
      const billLine = billLines[source.index];
      return billLine?.line_id != null && (refundMove.invoice_line_ids ?? []).some((l) => l.source_line_id != null && String(l.source_line_id) === String(billLine.line_id));
    }));
    if (!matching.length) continue;
    const priorDb = { ...nextDb, records: { ...nextDb.records, 'account.move': (nextDb.records['account.move'] ?? []).filter((m) => m.id !== refundMove.id) } };
    const baseReduction = matching.reduce((sum, { move, line }) => sum + cents(sourceJournalItemRefundedBase(nextDb, move, line)) - cents(sourceJournalItemRefundedBase(priorDb, move, line)), 0);
    const remainingTax = asset.non_deductible_tax_value == null ? 0 : refs.reduce((sum, { move, line }) => sum + cents(sourceJournalItemTax(nextDb, move, line)), 0) / 100;
    const amount = (baseReduction + Math.max(0, cents(asset.non_deductible_tax_value) - cents(remainingTax))) / 100;
    if (!(amount > 0)) continue;
    if (search(nextDb, 'account.asset').some((child) => child.origin_asset_id === asset.id && child.state !== 'cancel')) throw new Error('Cannot refund a transferred asset until its transfer is adjusted');
    if (cents(amount) < cents(asset.original_value)) nextDb = reduceRefundedAsset(nextDb, asset, refundMove, amount, remainingTax);
    else if (asset.state === 'draft' || (!(asset.depreciation_ids ?? []).some((l) => l.posted) && !cents(asset.already_depreciated))) nextDb = cancelRefundedAsset(nextDb, asset, refundMove);
    else nextDb = disposeRefundedAsset(nextDb, asset, refundMove);
  }
  return nextDb;
}

/** Classify posted asset move IDs (sales, disposals, depreciations) from account.asset records. */
export function assetMoveKinds(db) {
  const saleMoveIds = new Set();
  const disposalMoveIds = new Set();
  const depreciationMoveIds = new Set();
  for (const asset of db?.records?.['account.asset'] ?? []) {
    if (asset.state === 'cancel') continue;
    if (asset.disposal_move_id != null) {
      disposalMoveIds.add(asset.disposal_move_id);
      if (Number(asset.sale_value) > 0 || asset.sale_invoice_id != null || (asset.sale_invoice_line_ids ?? []).length > 0) {
        saleMoveIds.add(asset.disposal_move_id);
      }
    }
    if (asset.recovery_adjustment_move_id != null) {
      disposalMoveIds.add(asset.recovery_adjustment_move_id);
    }
    for (const line of asset.depreciation_ids ?? []) {
      if (line?.posted && line.move_id != null) depreciationMoveIds.add(line.move_id);
    }
  }
  return { saleMoveIds, disposalMoveIds, depreciationMoveIds };
}

function createLedgerVariantRecord(db, mainAsset, {
  ledgerGroupId = null,
  ledger_group_id = ledgerGroupId,
  ledgerJournalId = null,
  ledger_journal_id = ledgerJournalId,
  accountDepreciationId = null,
  accountExpenseId = null,
  accountRecoveryId = null,
  ledgerModelId = null,
  method = null,
  methodNumber = null,
  methodPeriod = null,
  methodMode = null,
  methodRate = null,
  methodProgressFactor = null,
  prorata = null,
  prorataComputationType = null,
  prorataDate = null,
  salvageValue = null,
  analyticDistribution = undefined,
} = {}) {
  const main = read(db, 'account.asset', mainAsset?.id ?? mainAsset);
  if (!main) throw new Error('Asset not found');
  if (main.main_variant_id) throw new Error('A ledger variant cannot have its own ledger variants');
  if (!['draft', 'open'].includes(main.state) || main.disposal_date) {
    throw new Error('Ledger variants can only be created from a draft or running main asset');
  }
  const groupId = ledger_group_id ?? null;
  const targetJournalId = ledger_journal_id ?? null;
  if (!groupId) throw new Error('Select a multi-ledger group');
  if (!targetJournalId) throw new Error('Select a ledger journal');
  const ledgerJournal = read(db, 'account.journal', targetJournalId);
  const company = main.company_id ?? 1;
  const targetMethodPeriod = methodPeriod ?? main.method_period ?? '12';
  const targetComputation = prorataComputationType ?? main.prorata_computation_type ?? assetProrataComputation(main);
  const targetProrata = prorata ?? (targetComputation !== 'none');
  const targetProrataDate = prorataDate ?? main.prorata_date ?? defaultProrataDate(main.acquisition_date, targetMethodPeriod, targetComputation);
  return create(db, 'account.asset', {
    name: main.name,
    main_variant_id: main.id,
    ledger_model_id: ledgerModelId,
    ledger_group_id: groupId,
    ledger_journal_id: targetJournalId,
    company_id: company,
    original_value: main.original_value,
    non_deductible_tax_value: main.non_deductible_tax_value ?? 0,
    salvage_value: salvageValue ?? main.salvage_value ?? 0,
    already_depreciated: main.already_depreciated ?? 0,
    acquisition_date: main.acquisition_date,
    partner_id: main.partner_id ?? null,
    asset_group_id: main.asset_group_id ?? null,
    model_id: null,
    journal_id: ledgerJournal?.type === 'general' ? ledgerJournal.id : (main.journal_id ?? journalId(db, 'MISC', company) ?? null),
    account_asset_id: main.account_asset_id ?? null,
    account_depreciation_id: accountDepreciationId ?? main.account_depreciation_id ?? null,
    account_depreciation_expense_id: accountExpenseId ?? main.account_depreciation_expense_id ?? main.account_expense_id ?? null,
    account_recovery_id: accountRecoveryId ?? null,
    analytic_distribution: analyticDistribution !== undefined ? analyticDistribution : (main.analytic_distribution ?? null),
    method: method ?? main.method ?? ASSET_DEPRECIATION_DEFAULTS.method,
    method_mode: methodMode ?? main.method_mode ?? ASSET_DEPRECIATION_DEFAULTS.method_mode,
    method_rate: methodRate ?? main.method_rate ?? ASSET_DEPRECIATION_DEFAULTS.method_rate,
    method_number: methodNumber ?? main.method_number ?? ASSET_DEPRECIATION_DEFAULTS.method_number,
    method_period: targetMethodPeriod,
    method_progress_factor: methodProgressFactor ?? main.method_progress_factor ?? ASSET_DEPRECIATION_DEFAULTS.method_progress_factor,
    prorata: targetProrata,
    prorata_computation_type: targetComputation,
    prorata_date: targetProrataDate,
    state: 'draft',
    depreciation_ids: [],
    ...copiedAssetProperties(db, main, main.account_asset_id),
  });
}

/** Create a multi-ledger variant asset linked to a draft or running main asset. */
export function createLedgerVariant(db, mainAsset, options = {}) {
  return createLedgerVariantRecord(db, mainAsset, options).db;
}

export const assetModels = {
  'account.asset.group': {
    label: 'Asset Groups',
    guard: (db, before, group) => {
      if (before && (before.company_id ?? 1) !== (group.company_id ?? 1)) {
        if ((db.records['account.asset'] ?? []).some((asset) => asset.asset_group_id === group.id && (asset.company_id ?? 1) !== (group.company_id ?? 1))) {
          return 'Asset group must belong to the asset company';
        }
        if ((db.records['account.loan'] ?? []).some((loan) => loan.asset_group_id === group.id && (loan.company_id ?? 1) !== (group.company_id ?? 1))) {
          return 'Asset group must belong to the loan company';
        }
      }
      return null;
    },
    fields: { name: { type: 'char', label: 'Name', required: true }, company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true } },
    list: ['name', 'company_id'],
    form: { title: 'name', groups: [['name', 'company_id']] },
  },
  'account.asset': {
    label: 'Assets',
    guardLast: true,
    actions: { dispose: disposeAsset, modify: modifyAsset, activate: activateDepreciation, adjustForCreditNote: adjustAssetsForCreditNote, createVariant: createLedgerVariant },
    protectDelete: (db, asset, staged) => {
      if (asset.main_variant_id) {
        const main = (staged?.records?.['account.asset'] ?? db.records['account.asset'] ?? []).find((a) => a.id === asset.main_variant_id);
        if (main && ['open', 'paused'].includes(main.state)) {
          return 'Cannot cancel or delete a ledger variant while its main asset is running';
        }
      }
      return null;
    },
    fields: {
      name: { type: 'char', label: 'Asset Name', required: true },
      main_variant_id: {
        type: 'many2one',
        relation: 'account.asset',
        label: 'Main Asset',
        readonly: readonlyWhenNotDraft,
        domain: (a, r) => !a.main_variant_id && a.id !== r?.id && (a.company_id ?? 1) === (r?.company_id ?? 1),
        hideWhen: (r) => !r?.main_variant_id,
      },
      ledger_model_id: { type: 'many2one', relation: 'account.asset.model', label: 'Depreciation Model', readonly: true, hidden: true },
      ledger_group_id: {
        type: 'many2one',
        relation: 'account.journal.group',
        label: 'Multi-Ledgers',
        readonly: readonlyWhenNotDraft,
        domain: (g, r) => !g.company_id || g.company_id === (r?.company_id ?? 1),
        hideWhen: (r) => !r?.main_variant_id,
      },
      ledger_journal_id: {
        type: 'many2one',
        relation: 'account.journal',
        label: 'Ledger Journal',
        readonly: readonlyWhenNotDraft,
        domain: (j, r) => j.type === 'general' && (!j.company_id || j.company_id === (r?.company_id ?? 1)) && (!r?.ledger_group_id || j.journal_group_id === r.ledger_group_id),
        hideWhen: (r) => !r?.main_variant_id,
      },
      account_recovery_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Recovery Account',
        domain: (account, r) => isActiveCompanyAccount(account, r?.company_id ?? 1),
        hideWhen: (r) => !r?.main_variant_id,
      },
      variant_ids: {
        type: 'one2many',
        label: 'Ledger Variants',
        relation: 'account.asset',
        openRelated: true,
        readonly: true,
        fields: {
          name: { type: 'char', label: 'Asset Name' },
          ledger_group_id: { type: 'many2one', relation: 'account.journal.group', label: 'Multi-Ledgers' },
          ledger_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Ledger Journal' },
          account_depreciation_id: { type: 'many2one', relation: 'account.account', label: 'Accumulated Account' },
          account_depreciation_expense_id: { type: 'many2one', relation: 'account.account', label: 'Expense Account' },
          account_recovery_id: { type: 'many2one', relation: 'account.account', label: 'Recovery Account' },
          method: { type: 'selection', label: 'Method', options: [['linear', 'Straight Line'], ['degressive', 'Declining'], ['degressive_then_linear', 'Declining then Straight Line'], ['no_depreciation', 'No Depreciation']] },
          method_number: { type: 'float', label: 'Duration' },
          state: { type: 'selection', label: 'Status', options: [['draft', 'Draft'], ['open', 'Running'], ['paused', 'Paused'], ['close', 'Closed'], ['cancel', 'Cancelled']] },
        },
        compute: (r, db) => (r?.id == null ? [] : (db?.records['account.asset'] ?? []).filter((a) => a.main_variant_id === r.id)),
      },
      parent_id: { type: 'many2one', relation: 'account.asset', label: 'Parent Asset', readonly: true },
      gross_increase_move_id: { type: 'many2one', relation: 'account.move', label: 'Gross Increase Entry', readonly: true, hidden: true },
      origin_asset_id: { type: 'many2one', relation: 'account.asset', label: 'Original Asset', readonly: true },
      transfer_move_id: { type: 'many2one', relation: 'account.move', label: 'Transfer Entry', readonly: true, hidden: true },
      children_ids: { type: 'one2many', label: 'Gross Increases', readonly: true, fields: { name: { type: 'char', label: 'Asset Name' }, original_value: { type: 'monetary', label: 'Original Value' } }, compute: (r, db) => (db?.records['account.asset'] ?? []).filter((a) => a.parent_id === r.id).map((a) => a.id) },
      derived_asset_ids: { type: 'one2many', label: 'Active Asset', readonly: true, fields: { name: { type: 'char', label: 'Asset Name' }, original_value: { type: 'monetary', label: 'Original Value' } }, compute: (r, db) => (db?.records['account.asset'] ?? []).filter((a) => a.origin_asset_id === r.id).map((a) => a.id) },
      gross_increase_value: { type: 'monetary', label: 'Gross Increase', readonly: true, compute: (r, db) => (db?.records['account.asset'] ?? []).filter((a) => a.parent_id === r.id).reduce((sum, a) => sum + Number(a.original_value || 0), 0) },
      gross_increase_count: { type: 'integer', label: 'Gross Increases', readonly: true, compute: (r, db) => (db?.records['account.asset'] ?? []).filter((a) => a.parent_id === r.id).length },
      acquisition_date: { type: 'date', label: 'Acquisition Date', readonly: readonlyWhenNotDraft },
      original_value: { type: 'monetary', label: 'Original Value', readonly: readonlyWhenNotDraft },
      non_deductible_tax_value: { type: 'monetary', label: 'Non-Deductible Tax', readonly: true },
      salvage_value: { type: 'monetary', label: 'Not Depreciable Value', readonly: readonlyWhenNotDraft },
      already_depreciated: { type: 'monetary', label: 'Depreciated at Import', readonly: readonlyWhenNotDraft },
      method: { type: 'selection', label: 'Method', options: [['linear', 'Straight Line'], ['degressive', 'Declining'], ['degressive_then_linear', 'Declining then Straight Line'], ['no_depreciation', 'No Depreciation']], readonly: (r) => Boolean(r?.model_id) || readonlyWhenNotDraft(r) },
      method_mode: { type: 'selection', label: 'Based On', options: [['duration', 'Duration'], ['rate', 'Rate']], readonly: readonlyWhenNotDraft },
      method_rate: { type: 'float', label: 'Rate', widget: 'percentage', readonly: readonlyWhenNotDraft },
      method_number: { type: 'float', label: 'Duration', readonly: readonlyWhenNotDraft },
      method_period: { type: 'selection', label: 'Period', options: [['1', 'Months'], ['12', 'Years']], readonly: readonlyWhenNotDraft },
      method_progress_factor: { type: 'float', label: 'Declining Factor', readonly: readonlyWhenNotDraft },
      prorata: { type: 'boolean', label: 'Prorata Temporis', readonly: readonlyWhenNotDraft },
      prorata_computation_type: { type: 'selection', label: 'Computation', options: [['none', 'No Prorata'], ['constant_periods', 'Constant Periods'], ['daily_computation', 'Based on days per period']], readonly: readonlyWhenNotDraft },
      prorata_date: { type: 'date', label: 'Prorata Date', readonly: readonlyWhenNotDraft },
      activation_move_id: { type: 'many2one', relation: 'account.move', label: 'Closing Entry', readonly: true },
      activation_opening_move_id: { type: 'many2one', relation: 'account.move', label: 'Opening Entry', readonly: true },
      activation_date: { type: 'date', label: 'Activation Date', readonly: true },
      activation_value: { type: 'monetary', label: 'Transferred Value', readonly: true },
      source_move_id: { type: 'many2one', relation: 'account.move', label: 'Source Entry', readonly: true },
      source_line_identity: { type: 'char', label: 'Source Line', readonly: true },
      original_move_line_ids: { type: 'one2many', label: 'Source Journal Items', readonly: true, fields: { move_id: { type: 'many2one', relation: 'account.move', label: 'Journal Entry' }, line_identity: { type: 'char', label: 'Source Line' } } },
      asset_group_id: { type: 'many2one', relation: 'account.asset.group', label: 'Asset Group', domain: (g, r) => (g.company_id ?? 1) === (r?.company_id ?? 1) },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Vendor' },
      model_id: {
        type: 'many2one',
        relation: 'account.asset.model',
        label: 'Depreciation Model',
        domain: (m, r) => !m.company_id || m.company_id === (r?.company_id ?? 1),
        readonly: readonlyWhenNotDraft,
      },
      account_asset_id: { type: 'many2one', relation: 'account.account', label: 'Fixed Asset Account', readonly: readonlyWhenNotDraft },
      account_depreciation_id: { type: 'many2one', relation: 'account.account', label: 'Depreciation Account', readonly: readonlyWhenNotDraft },
      account_expense_id: { type: 'many2one', relation: 'account.account', label: 'Legacy Expense Account', readonly: true, compute: (r) => r.account_depreciation_expense_id ?? null },
      journal_id: {
        type: 'many2one',
        relation: 'account.journal',
        label: 'Journal',
        domain: (j, r) => j.type === 'general' && (!j.company_id || j.company_id === (r?.company_id ?? 1)),
        readonly: readonlyWhenNotDraft,
      },
      analytic_distribution: { type: 'distribution', label: 'Analytic Distribution' },
      bill_id: {
        type: 'many2one',
        relation: 'account.move',
        label: 'Bill',
        domain: (bill, r) => bill.state === 'posted'
          && bill.move_type === 'in_invoice'
          && (bill.company_id ?? 1) === (r?.company_id ?? 1)
          && (!r?.partner_id || bill.partner_id === r.partner_id),
      },
      bill_line: { type: 'integer', label: 'Bill Line', readonly: true },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['open', 'Running'], ['paused', 'Paused'], ['close', 'Closed'], ['cancel', 'Cancelled']], badge: { draft: 'info', open: 'success', paused: 'warning', close: 'muted', cancel: 'muted' } },
      book_value: { type: 'monetary', label: 'Book Value', readonly: true, compute: (r, db) => r.disposal_date || isTransferredAsset(db, r) ? 0 : (cents(r.original_value) - cents(r.already_depreciated) - postedCents(r)) / 100 },
      depreciation_ids: {
        type: 'one2many',
        label: 'Depreciation Board',
        fields: {
          date: { type: 'date', label: 'Date' },
          amount: { type: 'monetary', label: 'Depreciation' },
          cumulated: { type: 'monetary', label: 'Cumulative Depreciation' },
          remaining: { type: 'monetary', label: 'Book Value' },
          posted: { type: 'boolean', label: 'Posted', displayOnly: true },
          move_id: { type: 'many2one', relation: 'account.move', label: 'Entry', displayOnly: true },
        },
        newLine: () => ({ date: today(), amount: 0, cumulated: 0, remaining: 0, posted: false, move_id: null }),
      },
      cancelled_depreciation_ids: { type: 'one2many', label: 'Cancelled Depreciation', readonly: true, fields: {
        date: { type: 'date', label: 'Date' }, amount: { type: 'monetary', label: 'Depreciation' }, cumulated: { type: 'monetary', label: 'Cumulative Depreciation' }, remaining: { type: 'monetary', label: 'Book Value' }, posted: { type: 'boolean', label: 'Posted' }, move_id: { type: 'many2one', relation: 'account.move', label: 'Entry' }, cancelled: { type: 'boolean', label: 'Cancelled' },
      } },
      revaluation_ids: { type: 'one2many', label: 'Value Adjustments', readonly: true, fields: {
        date: { type: 'date', label: 'Date' }, amount: { type: 'monetary', label: 'Value Change' }, move_id: { type: 'many2one', relation: 'account.move', label: 'Entry' },
      } },
      pause_date: { type: 'date', label: 'Pause Date', readonly: true },
      pause_intervals: { type: 'json', label: 'Pause Periods', readonly: true, hidden: true },
      disposal_date: { type: 'date', label: 'Disposal Date', readonly: true, hideWhen: (r) => !r?.disposal_date },
      sale_value: { type: 'monetary', label: 'Sale Price', readonly: true, hideWhen: (r) => r?.sale_value == null || r?.sale_value === '' },
      sale_invoice_id: { type: 'many2one', relation: 'account.move', label: 'Sale Invoice', readonly: true },
      sale_invoice_line: { type: 'integer', label: 'Sale Invoice Line', readonly: true },
      sale_invoice_line_ids: { type: 'one2many', label: 'Invoice Lines', readonly: true, fields: { invoice_id: { type: 'many2one', relation: 'account.move', label: 'Customer Invoice' }, line_index: { type: 'integer', label: 'Invoice Line' } } },
      disposal_move_id: { type: 'many2one', relation: 'account.move', label: 'Disposal Entry', readonly: true },
      recovery_adjustment_move_id: { type: 'many2one', relation: 'account.move', label: 'Recovery Adjustment Entry', readonly: true, hidden: true },
      refund_move_ids: { type: 'many2many', relation: 'account.move', label: 'Refund', readonly: true, hidden: true },
      refund_disposal_move_id: { type: 'many2one', relation: 'account.move', label: 'Refund', readonly: true, hidden: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: readonlyWhenNotDraft },
      account_depreciation_expense_id: { type: 'many2one', relation: 'account.account', label: 'Depreciation Expense Account (Override)', readonly: readonlyWhenNotDraft },
      asset_properties: {
        type: 'properties',
        label: 'Properties',
        definition_record: 'account_asset_id',
        definition_record_field: 'asset_properties_definition',
      },
    },
    defaults: () => ({
      acquisition_date: today(),
      ...ASSET_DEPRECIATION_DEFAULTS,
      state: 'draft',
      depreciation_ids: [],
    }),
    guard: assetGuard,
    prepareWrite: (db, vals, before) => {
      if (!db || !before || before.main_variant_id || before.state !== 'draft' || (vals.state && vals.state !== 'draft')) {
        return { db, vals };
      }
      if (!('original_value' in vals) && !('acquisition_date' in vals)) {
        return { db, vals };
      }
      const nextOrig = 'original_value' in vals ? vals.original_value : before.original_value;
      const nextDate = 'acquisition_date' in vals ? vals.acquisition_date : before.acquisition_date;
      const origChanged = cents(nextOrig) !== cents(before.original_value);
      const dateChanged = (nextDate || null) !== (before.acquisition_date || null);
      if (!origChanged && !dateChanged) return { db, vals };
      const liveVariants = (db.records['account.asset'] ?? []).filter((v) => v.main_variant_id === before.id && v.state !== 'cancel');
      if (!liveVariants.length || liveVariants.some((v) => v.state !== 'draft')) {
        return { db, vals };
      }
      const updatedMap = new Map();
      for (const v of liveVariants) {
        const computation = assetProrataComputation(v);
        const prevDefaultProrata = before.acquisition_date
          ? defaultProrataDate(before.acquisition_date, v.method_period ?? '12', computation)
          : null;
        const nextProrataDate = dateChanged && nextDate && v.prorata_date === prevDefaultProrata
          ? defaultProrataDate(nextDate, v.method_period ?? '12', computation)
          : v.prorata_date;
        updatedMap.set(v.id, {
          ...v,
          original_value: nextOrig,
          acquisition_date: nextDate,
          prorata_date: nextProrataDate,
          ...(v.depreciation_ids?.length
            ? {
                depreciation_ids: depreciationBoard({
                  ...v,
                  original_value: nextOrig,
                  acquisition_date: nextDate,
                  prorata_date: nextProrataDate,
                }).map((l) => ({ ...l, posted: false, move_id: null })),
              }
            : {}),
        });
      }
      return {
        db: {
          ...db,
          records: {
            ...db.records,
            'account.asset': (db.records['account.asset'] ?? []).map((a) => updatedMap.get(a.id) ?? a),
          },
        },
        vals,
      };
    },
    createDefaults: (db, vals) => {
      const mainVariant = vals?.main_variant_id && db ? read(db, 'account.asset', vals.main_variant_id) : null;
      const company = vals?.company_id ?? mainVariant?.company_id ?? (db ? currentCompany(db) : 1);
      const rawModel = vals?.model_id && read(db, 'account.asset.model', vals.model_id);
      const model = rawModel && (!rawModel.company_id || rawModel.company_id === company) ? rawModel : null;
      const assetAccount = !model && vals?.account_asset_id && db ? read(db, 'account.account', vals.account_asset_id) : null;
      const parent = vals?.parent_id && db ? read(db, 'account.asset', vals.parent_id) : null;
      const rawJournal = model?.journal_id ? read(db, 'account.journal', model.journal_id) : null;
      const modelJournal = rawJournal?.type === 'general' && (!rawJournal.company_id || rawJournal.company_id === company) ? model.journal_id : null;
      const modelDefaults = model ? Object.fromEntries(['method', 'method_number', 'method_period', 'method_progress_factor', 'method_mode', 'method_rate', 'prorata', 'prorata_computation_type', 'prorata_date', 'account_asset_id', 'account_depreciation_id', 'account_depreciation_expense_id', 'analytic_distribution'].filter((key) => model[key] !== undefined).map((key) => [key, model[key]])) : {};
      const accountDefaults = !model && assetAccount ? {
        ...(assetAccount.asset_depreciation_account_id ? { account_depreciation_id: assetAccount.asset_depreciation_account_id } : {}),
        ...(assetAccount.asset_expense_account_id ? { account_depreciation_expense_id: assetAccount.asset_expense_account_id } : {}),
      } : {};
      if (modelJournal) modelDefaults.journal_id = modelJournal;
      const defaultJournal = !vals?.journal_id && !modelDefaults.journal_id ? (journalId(db, 'MISC', company) ?? null) : null;
      const computation = vals?.prorata_computation_type
        ? vals.prorata_computation_type
        : parent
          ? assetProrataComputation(parent)
          : vals?.prorata !== undefined
            ? (vals.prorata ? 'daily_computation' : 'none')
            : assetProrataComputation(modelDefaults);
      const acquisition = vals?.acquisition_date || today();
      const period = vals?.method_period ?? modelDefaults.method_period ?? parent?.method_period ?? '12';
      const defaultDate = defaultProrataDate(acquisition, period, computation);
      const modelDate = model && computation === assetProrataComputation(model) ? modelDefaults.prorata_date : null;
      return {
        company_id: company,
        ...(mainVariant ? {
          original_value: mainVariant.original_value,
          acquisition_date: mainVariant.acquisition_date,
          ...(mainVariant.account_asset_id ? { account_asset_id: mainVariant.account_asset_id } : {}),
          ...(mainVariant.account_depreciation_id ? { account_depreciation_id: mainVariant.account_depreciation_id } : {}),
          ...(mainVariant.account_depreciation_expense_id ? { account_depreciation_expense_id: mainVariant.account_depreciation_expense_id } : {}),
        } : {}),
        ...(defaultJournal ? { journal_id: defaultJournal } : {}),
        ...accountDefaults,
        ...modelDefaults,
        prorata_computation_type: computation,
        prorata: vals?.prorata ?? (computation !== 'none'),
        prorata_date: vals?.prorata_date || (vals?.parent_id ? defaultDate : (modelDate || defaultDate)),
      };
    },
    onchange: (r, key, db, context) => {
      if (['acquisition_date', 'prorata_computation_type', 'method_period'].includes(key) && r.acquisition_date) {
        const computation = assetProrataComputation(r);
        return {
          prorata_date: defaultProrataDate(r.acquisition_date, r.method_period ?? '12', computation),
          prorata: computation !== 'none',
        };
      }
      if (['method_number', 'method_rate', 'method_mode'].includes(key) && (!r.state || r.state === 'draft')) {
        return syncMethodRateAndDuration(r, key);
      }
      if (key === 'ledger_group_id') {
        const company = r.company_id ?? 1;
        if (!r.ledger_group_id) return { ledger_journal_id: null };
        const currentJournal = r.ledger_journal_id ? read(db, 'account.journal', r.ledger_journal_id) : null;
        if (!currentJournal || currentJournal.journal_group_id !== r.ledger_group_id || (currentJournal.company_id && currentJournal.company_id !== company)) {
          const matches = (db?.records?.['account.journal'] ?? []).filter((j) => (
            j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === company) && j.journal_group_id === r.ledger_group_id
          ));
          return { ledger_journal_id: matches.length === 1 ? matches[0].id : null };
        }
      }
      if (key === 'company_id') {
        const company = r.company_id ?? 1;
        const currentJournal = r.journal_id ? read(db, 'account.journal', r.journal_id) : null;
        if (!currentJournal || (currentJournal.company_id && currentJournal.company_id !== company)) {
          return { journal_id: journalId(db, 'MISC', company) ?? null };
        }
      }
      if (key === 'account_asset_id' && !r.model_id && (!r.state || r.state === 'draft')) {
        const account = r.account_asset_id ? read(db, 'account.account', r.account_asset_id) : null;
        if (!r.account_asset_id || account) {
          const previous = context?.previous ?? (r.id ? read(db, 'account.asset', r.id) : null);
          const prevAccount = !previous?.model_id && previous?.account_asset_id
            ? read(db, 'account.account', previous.account_asset_id)
            : null;
          const shouldSync = (assetField, accountField) => {
            if (isFieldEdited(assetField, context)) return false;
            const nextVal = account?.[accountField] ?? null;
            const current = r[assetField];
            if (current == null || current === false) return nextVal != null;
            if (previous?.model_id) return false;
            if (previous) {
              const prevDefault = prevAccount?.[accountField] ?? null;
              return prevDefault != null && current === prevDefault && nextVal !== prevDefault;
            }
            return nextVal != null;
          };
          const out = {};
          if (shouldSync('account_depreciation_id', 'asset_depreciation_account_id')) {
            out.account_depreciation_id = account?.asset_depreciation_account_id ?? null;
          }
          if (shouldSync('account_depreciation_expense_id', 'asset_expense_account_id')) {
            const nextExpense = account?.asset_expense_account_id ?? null;
            out.account_depreciation_expense_id = nextExpense;
            out.account_expense_id = nextExpense;
          }
          return out;
        }
      }
      if (key === 'model_id' && r.model_id) {
        const model = read(db, 'account.asset.model', r.model_id);
        if (model) {
          const company = r.company_id ?? (db ? currentCompany(db) : 1);
          const rawJournal = model.journal_id ? read(db, 'account.journal', model.journal_id) : null;
          const modelJournal = rawJournal?.type === 'general' && (!rawJournal.company_id || rawJournal.company_id === company) ? model.journal_id : undefined;
          const computation = assetProrataComputation(model);
          const period = model.method_period ?? r.method_period ?? '12';
          const methodNumber = model.method_number ?? r.method_number;
          const prorataDate = model.prorata_date || (r.acquisition_date ? defaultProrataDate(r.acquisition_date, period, computation) : r.prorata_date);
          return {
            method: model.method ?? r.method,
            method_number: methodNumber,
            method_period: period,
            method_progress_factor: model.method_progress_factor ?? r.method_progress_factor,
            method_mode: model.method_mode ?? (model.method_number !== undefined ? 'duration' : r.method_mode),
            method_rate: model.method_rate ?? (Number(methodNumber) > 0 ? 1 / Number(methodNumber) : r.method_rate),
            prorata_computation_type: computation,
            prorata_date: prorataDate,
            prorata: computation !== 'none',
            account_asset_id: model.account_asset_id ?? r.account_asset_id,
            account_depreciation_id: model.account_depreciation_id ?? r.account_depreciation_id,
            account_depreciation_expense_id: model.account_depreciation_expense_id ?? r.account_depreciation_expense_id,
            account_expense_id: model.account_depreciation_expense_id ?? r.account_depreciation_expense_id,
            ...(modelJournal !== undefined ? { journal_id: modelJournal } : {}),
            analytic_distribution: model.analytic_distribution ?? r.analytic_distribution,
          };
        }
      }
      return {};
    },
    groupBys: ['state', 'method', 'asset_group_id', 'ledger_group_id'],
    defaultFilters: ['main_assets'],
    filters: [
      [{ id: 'main_assets', label: 'Main Assets', fn: (r) => !r.main_variant_id }, { id: 'ledger_variants', label: 'Ledger Variants', fn: (r) => Boolean(r.main_variant_id) }],
      [{ id: 'has_asset_group', label: 'Asset Group', fn: (r) => Boolean(r.asset_group_id) }],
      [{ id: 'running', label: 'Running', fn: (r) => r.state === 'open' }, { id: 'closed', label: 'Closed', fn: (r) => r.state === 'close' }],
    ],
    kanban: { title: 'name', lines: ['original_value', 'book_value', 'method'], badge: 'state' },
    list: ['acquisition_date', 'name', 'partner_id', 'model_id', 'original_value', 'book_value', 'method', 'state'],
    optionalList: ['ledger_group_id', 'main_variant_id'],
    listDecoration: (r) => (r.state === 'draft' ? 'info' : ['close', 'cancel'].includes(r.state) ? 'muted' : null),
    form: {
      statusbar: 'state',
      smart: [
        { label: 'Gross Increases', model: 'account.asset', field: 'parent_id', target: 'accounting/assets', when: (r, db) => search(db, 'account.asset').some((a) => a.parent_id === r.id) },
        { label: 'Original Asset', model: 'account.asset', field: 'id', key: 'origin_asset_id', target: 'accounting/assets', when: (r) => !!r.origin_asset_id },
        { label: 'Active Asset', model: 'account.asset', field: 'origin_asset_id', target: 'accounting/assets', when: (r, db) => search(db, 'account.asset').some((a) => a.origin_asset_id === r.id) },
        { label: 'Parent Asset', model: 'account.asset', field: 'id', key: 'parent_id', target: 'accounting/assets', when: (r) => !!r.parent_id },
        { label: 'Ledger Variants', model: 'account.asset', field: 'main_variant_id', target: 'accounting/assets', filter: 'ledger_variants', when: (r, db) => !r.main_variant_id && search(db, 'account.asset').some((a) => a.main_variant_id === r.id) },
        { label: 'Main Asset', model: 'account.asset', field: 'id', key: 'main_variant_id', target: 'accounting/assets', when: (r) => !!r.main_variant_id },
      ],
      lockedWhen: (r) => ['close', 'cancel'].includes(r.state),
      buttons: [
        { label: 'Confirm', primary: true, when: (r) => r.state === 'draft', run: (db, r) => ({ db: confirmAsset(db, r) }) },
        { label: 'Compute Depreciation', when: (r) => r.state === 'draft', run: (db, r) => ({ db: computeBoard(db, r) }) },
        { label: 'Post Depreciation', primary: true, when: (r) => r.state === 'open', run: (db, r) => {
          const asset = read(db, 'account.asset', r.id) ?? r;
          const unposted = (asset.depreciation_ids ?? []).filter((l) => !l.posted);
          if (unposted.length > 0 && !hasDueDepreciation(asset, today())) {
            return { db, message: t('No depreciation is due yet.') };
          }
          return { db: postDepreciation(db, asset) };
        } },
        { label: 'Set to Draft', when: (r, db) => canResetAsset(db, r), vals: { state: 'draft' } },
        { label: 'Pause', when: (r) => r.state === 'open', wizard: () => ({ title: 'Pause', fields: [{ name: 'date', type: 'date', label: 'Date', required: true, default: today() }, { name: 'note', type: 'text', label: 'Note' }] }), run: (db, r, values = {}) => ({ db: pauseAsset(db, r, values.date ?? today(), values.note) }) },
        { label: 'Resume', primary: true, when: (r) => r.state === 'paused', wizard: () => ({ title: 'Resume', fields: [{ name: 'date', type: 'date', label: 'Date', required: true, default: today() }, { name: 'note', type: 'text', label: 'Note' }] }), run: (db, r, values = {}) => ({ db: resumeAsset(db, r, values.date ?? today(), values.note) }) },
        { label: 'Modify Depreciation', when: (r) => ['open', 'paused'].includes(r.state) && !r.disposal_date,
          wizard: (db, r = {}) => ({ title: 'Modify Depreciation', fields: [
            { name: 'modify_action', type: 'selection', label: 'Action', required: true, default: 'modify', options: [['dispose', 'Dispose'], ['sell', 'Sell'], ['modify', 'Re-evaluate'], ['pause', 'Pause'], ...(!r?.main_variant_id ? [['activate_depreciation', 'Activate Depreciation']] : [])] },
            { name: 'date', type: 'date', label: 'Date', required: true, default: today() },
            { name: 'name', type: 'text', label: 'Note' },
            { name: 'value_residual', type: 'monetary', label: 'Depreciable Amount', default: (cents(r?.original_value || 0) - cents(r?.already_depreciated || 0) - postedCents(r) - cents(r?.salvage_value || 0)) / 100, invisible: (v) => v.modify_action !== 'modify' },
            { name: 'salvage_value', type: 'monetary', label: 'Not Depreciable Value', default: r?.salvage_value ?? 0, invisible: (v) => v.modify_action !== 'modify' },
            { name: 'method_mode', type: 'selection', label: 'Computation', default: r?.method_mode ?? 'duration', options: [['duration', 'By Duration'], ['rate', 'By Rate']], invisible: (v) => v.modify_action !== 'modify' },
            { name: 'method_number', type: 'float', label: 'Remaining Duration', invisible: (v) => v.modify_action !== 'modify' || v.method_mode === 'rate' },
            { name: 'method_period', type: 'selection', label: 'Period', default: r?.method_period, options: [['1', 'Months'], ['12', 'Years']], invisible: (v) => v.modify_action !== 'modify' },
            { name: 'method_rate', type: 'float', widget: 'percentage', label: 'Depreciation Rate', default: r?.method_mode === 'rate' ? r?.method_rate : null, invisible: (v) => v.modify_action !== 'modify' || v.method_mode !== 'rate' },
            { name: 'method_rate_explicit', type: 'boolean', label: 'Rate Entered', default: false, invisible: () => true },
            { name: 'account_asset_id', type: 'many2one', relation: 'account.account', label: 'Gross Increase Account', default: r?.account_asset_id ?? null, invisible: (v) => v.modify_action !== 'modify', domain: (account) => isActiveCompanyAccount(account, r?.company_id ?? 1) && ['asset_fixed', 'asset_non_current'].includes(account.account_type) },
            { name: 'account_depreciation_id', type: 'many2one', relation: 'account.account', label: 'Accumulated Depreciation', default: r?.account_depreciation_id ?? null, invisible: (v) => v.modify_action !== 'modify', domain: (account) => isActiveCompanyAccount(account, r?.company_id ?? 1) },
            { name: 'account_depreciation_expense_id', type: 'many2one', relation: 'account.account', label: 'Depreciation Expense', default: r?.account_depreciation_expense_id ?? null, invisible: (v) => v.modify_action !== 'modify', domain: (account) => isActiveCompanyAccount(account, r?.company_id ?? 1) },
            { name: 'account_asset_counterpart_id', type: 'many2one', relation: 'account.account', label: 'Asset Counterpart Account', invisible: (v) => v.modify_action !== 'modify', domain: (account) => isActiveCompanyAccount(account, r?.company_id ?? 1) },
            { name: 'new_account_asset_id', type: 'many2one', relation: 'account.account', label: 'New Fixed Asset Account', required: (v) => v.modify_action === 'activate_depreciation', invisible: (v) => v.modify_action !== 'activate_depreciation', domain: (account) => isValidFixedAssetAccount(account, r.company_id ?? 1) },
            { name: 'gain_account_id', type: 'many2one', relation: 'account.account', label: 'Gain Account', default: db && r ? read(db, 'res.company', r.company_id ?? 1)?.gain_account_id : null, invisible: (v) => !['sell', 'dispose'].includes(v.modify_action) },
            { name: 'loss_account_id', type: 'many2one', relation: 'account.account', label: 'Loss Account', default: db && r ? read(db, 'res.company', r.company_id ?? 1)?.loss_account_id : null, invisible: (v) => !['sell', 'dispose'].includes(v.modify_action) },
            { name: 'invoice_line_ids', type: 'many2many', picker: 'asset_invoice_lines', label: 'Invoice Lines', required: (v) => v.modify_action === 'sell', invisible: (v) => v.modify_action !== 'sell', options: (currentDb, values) => assetSaleInvoiceLineOptions(currentDb, r, values.date) },
          ], onchange: (values, key) => {
            if (key === 'method_number') {
              return { method_rate: Number(values.method_number) > 0 ? 1 / Number(values.method_number) : null };
            }
            if (key === 'method_rate') return { method_rate_explicit: true };
            const rederive = key === 'date' && values.method_mode === 'rate' && r?.method_mode !== 'rate' && values.method_rate_explicit !== true;
            if (rederive || (key === 'method_mode' && values.method_mode === 'rate' && (values.method_rate == null || values.method_rate === ''))) {
              const remaining = remainingUnpostedCount(r, values.date);
              return { method_rate: Number(values.method_number) > 0 ? 1 / Number(values.method_number) : (remaining > 0 ? 1 / remaining : r?.method_rate ?? null) };
            }
            return {};
          } }),
          run: (db, r, values = {}) => {
            const date = values.date ?? today();
            if (values.modify_action === 'pause') return { db: pauseAsset(db, r, date, values.name) };
            if (values.modify_action === 'activate_depreciation') return { db: activateDepreciation(db, r, { date, newAccountAssetId: values.new_account_asset_id, note: values.name }) };
            if (['sell', 'dispose'].includes(values.modify_action)) {
              const selections = values.modify_action === 'sell' ? (values.invoice_line_ids ?? []) : [];
              if (!Array.isArray(selections) || (values.modify_action === 'sell' && !selections.length)) throw new Error('Select a sale invoice line');
              const allowed = new Map(assetSaleInvoiceLineOptions(db, r, date).map((option) => [option.key, option]));
              const invoiceLines = selections.map((key) => {
                const option = allowed.get(key);
                if (!option) throw new Error('Sale invoice line not found');
                return { invoice_id: option.invoice_id, line_index: option.line_index };
              });
              return { db: disposeAsset(db, r, { date, invoiceLines, gainAccountId: values.gain_account_id || null, lossAccountId: values.loss_account_id || null, note: values.name }) };
            }
            const depreciatedDb = postDepreciation(db, r, date);
            const currentAsset = read(depreciatedDb, 'account.asset', r.id);
            const currentBookCents = cents(r.original_value) - cents(r.already_depreciated) - postedCents(r);
            const currentSalvageCents = cents(r.salvage_value || 0);
            const currentResidualCents = currentBookCents - currentSalvageCents;
            const salvageProvided = values.salvage_value != null && values.salvage_value !== '';
            const newSalvageCents = salvageProvided ? cents(values.salvage_value) : currentSalvageCents;
            const residualProvided = values.value_residual != null && values.value_residual !== '';
            const newResidualCents = residualProvided ? cents(values.value_residual) : currentResidualCents;
            const delta = residualProvided || salvageProvided ? (newResidualCents + newSalvageCents - currentBookCents) / 100 : 0;
            if (delta > 0 && r.method !== 'no_depreciation' && !values.account_asset_id) throw new Error('Select a gross increase account');
            const assetMode = r.method_mode ?? 'duration';
            const selectedMode = values.method_mode ?? assetMode;
            const modeChanged = selectedMode !== assetMode;
            const unpostedCount = remainingUnpostedCount(currentAsset);
            const numberInput = values.method_number == null || values.method_number === '' ? null : Number(values.method_number);
            // A rate derived by the wizard (not typed by the user) is rebuilt from the periods left after posting up to the new date.
            const derivedRate = numberInput > 0 ? 1 / numberInput : (unpostedCount > 0 ? 1 / unpostedCount : null);
            const rawRate = selectedMode === 'rate' && modeChanged && (values.method_rate_explicit === false || values.method_rate == null)
              ? derivedRate
              : (values.method_rate == null ? null : (values.method_rate === '' ? null : Number(values.method_rate)));
            const rateChanged = selectedMode === 'rate' && (modeChanged || (rawRate != null && rawRate !== Number(r.method_rate)));
            const rateDuration = rawRate ? 1 / rawRate : 0;
            const normalizedRateDuration = Math.abs(rateDuration - Math.round(rateDuration)) < 1e-12 ? Math.round(rateDuration) : rateDuration;
            const duration = selectedMode === 'rate' ? (rateChanged ? normalizedRateDuration : null) : numberInput;
            if (r.method !== 'no_depreciation' && duration != null && (!Number.isFinite(duration) || duration < 1)) throw new Error('The duration must be at least 1 period');
            const periodChanged = values.method_period != null && String(values.method_period) !== String(r.method_period);
            const salvageChanged = salvageProvided && newSalvageCents !== currentSalvageCents;
            const methodRate = selectedMode === 'rate'
              ? (rateChanged ? rawRate : null)
              : (duration ? 1 / duration : (modeChanged && unpostedCount > 0 ? 1 / unpostedCount : null));
            let next = modifyAsset(depreciatedDb, currentAsset, {
              date,
              valueChange: delta,
              accountId: values.account_asset_counterpart_id || null,
              increaseAccountId: values.account_asset_id || null,
              depreciationAccountId: values.account_depreciation_id || null,
              expenseAccountId: values.account_depreciation_expense_id || null,
              methodNumber: duration,
              methodPeriod: periodChanged ? values.method_period : null,
              methodMode: modeChanged ? selectedMode : null,
              methodRate,
              salvageValue: salvageChanged ? Number(values.salvage_value) : null,
            });
            if (values.name?.trim()) next = postNote(next, 'account.asset', r.id, values.name.trim());
            return { db: next };
          } },
        { label: 'Sell or Dispose', when: (r) => ['open', 'paused', 'close'].includes(r.state) && !r.disposal_date,
          wizard: (db, r) => ({ title: 'Sell or Dispose', fields: [
            { name: 'date', type: 'date', label: 'Disposal Date', required: true, default: today() },
            { name: 'sale_value', type: 'monetary', label: 'Sale Price' },
            { name: 'loss_account_id', type: 'many2one', relation: 'account.account', label: 'Loss Account', default: read(db, 'res.company', r.company_id ?? 1)?.loss_account_id },
            { name: 'gain_account_id', type: 'many2one', relation: 'account.account', label: 'Gain Account', default: read(db, 'res.company', r.company_id ?? 1)?.gain_account_id },
            { name: 'note', type: 'text', label: 'Note' },
            { name: 'invoice_id', type: 'many2one', relation: 'account.move', label: 'Customer Invoice', domain: (invoice) => invoice.state === 'posted' && invoice.move_type === 'out_invoice' && (invoice.company_id ?? 1) === (r.company_id ?? 1) },
            { name: 'invoice_line', type: 'selection', label: 'Invoice Line', dependsOn: 'invoice_id', options: (currentDb, values) => (read(currentDb, 'account.move', values.invoice_id)?.invoice_line_ids ?? []).map((line, index) => [String(index), line.name || read(currentDb, 'product', line.product_id)?.name || `#${index + 1}`]) },
          ], onchange: (values, key, currentDb) => {
            if (!['invoice_id', 'invoice_line'].includes(key)) return {};
            const invoice = values.invoice_id && read(currentDb, 'account.move', values.invoice_id);
            const index = key === 'invoice_id' && invoice?.invoice_line_ids?.length ? '0' : values.invoice_line;
            const source = index == null || index === '' ? null : (invoice?.line_ids ?? []).flatMap((line) => line.invoice_sources ?? []).find((item) => item.index === Number(index));
            return { ...(key === 'invoice_id' ? { invoice_line: index } : {}), sale_value: source?.amount ?? null };
          } }),
          run: (db, r, values = {}) => {
            if (values.invoice_id && (values.invoice_line == null || values.invoice_line === '')) throw new Error('Select a sale invoice line');
            if (values.sale_value != null && values.sale_value !== '' && (!Number.isFinite(Number(values.sale_value)) || Number(values.sale_value) < 0)) throw new Error('The sale price cannot be negative');
            return { db: disposeAsset(db, r, { date: values.date ?? today(), saleValue: values.sale_value == null || values.sale_value === '' ? undefined : Number(values.sale_value), invoiceId: values.invoice_id || null, invoiceLine: Number(values.invoice_line ?? 0), lossAccountId: values.loss_account_id || null, gainAccountId: values.gain_account_id || null, note: values.note }) };
          } },
        { label: 'Create Ledger Variant', when: (r) => ['draft', 'open'].includes(r.state) && !r.main_variant_id && !r.disposal_date,
          wizard: (db, r) => ({
            title: 'Create Ledger Variant',
            fields: [
              {
                name: 'ledger_group_id',
                type: 'many2one',
                relation: 'account.journal.group',
                label: 'Multi-Ledgers',
                required: true,
                domain: (g) => !g.company_id || g.company_id === (r.company_id ?? 1),
              },
              {
                name: 'ledger_journal_id',
                type: 'many2one',
                relation: 'account.journal',
                label: 'Ledger Journal',
                required: true,
                dependsOn: 'ledger_group_id',
                domain: (j, values) => j.active !== false
                  && j.type === 'general'
                  && (!j.company_id || j.company_id === (r.company_id ?? 1))
                  && (!values?.ledger_group_id || j.journal_group_id === values.ledger_group_id),
              },
            ],
            onchange: (values, key, currentDb) => {
              if (key === 'ledger_group_id') {
                const company = r.company_id ?? 1;
                const matches = search(currentDb, 'account.journal').filter((j) => (
                  j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === company) && j.journal_group_id === values.ledger_group_id
                ));
                return { ledger_journal_id: matches.length === 1 ? matches[0].id : null };
              }
              return {};
            },
          }),
          run: (db, r, values = {}) => {
            const { db: next, id } = createLedgerVariantRecord(db, r, { ledgerGroupId: values.ledger_group_id, ledgerJournalId: values.ledger_journal_id });
            return { db: next, go: `#/accounting/assets/${id}` };
          } },
        { label: 'Cancel Asset', when: (r, db) => r.state === 'open' && (!r.main_variant_id || !['open', 'paused'].includes(read(db, 'account.asset', r.main_variant_id)?.state)), run: (db, r) => ({ db: cancelAsset(db, r) }) },
        { label: 'Set to Running', when: (r, db) => canSetAssetRunning(db, r), run: (db, r) => ({ db: setAssetRunning(db, r) }) },
        { label: 'Cancel', when: (r, db) => r.state === 'draft' && (!r.main_variant_id || !['open', 'paused'].includes(read(db, 'account.asset', r.main_variant_id)?.state)), run: (db, r) => ({ db: cancelDraftAsset(db, r) }) },
      ],
      title: 'name',
      groups: [['parent_id', 'main_variant_id', 'ledger_group_id', 'ledger_journal_id', 'source_move_id', 'original_move_line_ids', 'asset_group_id', 'model_id', 'original_value', 'non_deductible_tax_value', 'salvage_value', 'already_depreciated', 'book_value', 'acquisition_date', 'partner_id', 'bill_id', 'company_id', 'journal_id', 'account_asset_id', 'account_depreciation_id', 'account_depreciation_expense_id', 'account_recovery_id'], ['method', 'method_mode', 'method_rate', 'method_number', 'method_period', 'method_progress_factor', 'prorata_computation_type', 'prorata_date', 'analytic_distribution', 'disposal_date', 'sale_value'], ['asset_properties']],
      tabs: [
        { label: 'Depreciation Board', fields: ['depreciation_ids', 'cancelled_depreciation_ids'] },
        { label: 'Value Adjustments', fields: ['revaluation_ids'], when: (r) => (r?.revaluation_ids ?? []).length > 0 },
        { label: 'Multi-Ledgers', fields: ['variant_ids'], when: (r) => !r?.main_variant_id },
      ],
      chatter: true,
    },
  },
};
