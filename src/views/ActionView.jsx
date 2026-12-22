import { analyticPlanField } from '../analytic_distribution.js';
import { useMoveUpload, UploadButton } from './MoveUpload.jsx';
import { Fragment, useEffect, useRef, useState } from 'react';
import { refreshReplenishment } from '../models/orderpoint-auto.js';
import { ReplenishmentInfo } from './ReplenishmentInfo.jsx';
import { canWriteModel, models, readOnlyForApps, viewsOf, writableModelsForApps } from '../models/index.js';
import { applyFilters, matches, read, search as searchRecords, unlink } from '../orm.js';
import { PagerButtons, readOptionalCols, SimulatedNote, triggerFileDownload } from '../ui.jsx';
import { commit, getDb, getUser, isServer, serverAction, useDb } from '../store.js';
import { appOpen } from '../access.js';
import { FollowUpBatchResultModal, runBatchFollowUpsAction } from './FollowUpLetter.jsx';
import { classifySendError, confirmUnconfiguredSend, postUnsentNote, sendTarget, shouldSendEmail } from './documentSend.js';
import { importAccept, importModelFile } from './importModelFile.js';
import { t } from '../i18n.js';
import { ControlPanel, emptySearch } from './ControlPanel.jsx';
import { Kanban } from './Kanban.jsx';
import { List, visibleListColumns } from './List.jsx';
import { ExportDialog } from './ExportDialog.jsx';
import { Graph } from './Graph.jsx';
import { Pivot } from './Pivot.jsx';
import { CalendarView } from './CalendarView.jsx';
import { Gantt } from './Gantt.jsx';
import { Wizard } from './Wizard.jsx';
import { actionRecords } from '../companyView.js';
import { currentCompany, documentCompany } from '../models/company.js';
import { analyticPlanFilters, activeRootPlans } from '../models/analyticplus.js';
import { pageWindow } from './paging.js';
import { statementImportJournalChoices, withSelectedStatementJournal } from '../models/statements.js';
import { ReportPrintView } from './FinancialReportPrint.jsx';
import { propertyFilters, propertyListFields } from '../properties.js';

export { actionRecords } from '../companyView.js';

// One-shot handoff when a form button deletes the open record and returns to its menu list.
let pendingNotice = null;
export function setPendingNotice(base, notice) {
  pendingNotice = notice ? { base, notice } : null;
}
function consumePendingNotice(base) {
  if (!pendingNotice || (pendingNotice.base && pendingNotice.base !== base)) return null;
  const { notice } = pendingNotice;
  pendingNotice = null;
  return notice;
}

export function NoticeBanner({ notice, onClose }) {
  if (!notice) return null;
  return (
    <div className="alert alert-info" role="status">
      <span>{t(notice.message)}</span>
      {notice.links?.length > 0 && (
        <>
          {': '}
          {notice.links.map((l, i) => (
            <Fragment key={`${l.href}-${i}`}>
              {i > 0 && ', '}
              <a href={l.href}>{l.label}</a>
            </Fragment>
          ))}
        </>
      )}
      {' '}
      <button type="button" className="btn sm" aria-label={t('Close')} onClick={onClose}>×</button>
    </div>
  );
}

/** `rel=field:id` narrows an action to records linked to one parent (smart buttons). */
export function parseRel(db, model, raw) {
  if (!raw) return null;
  const [field, rawIds] = raw.split(':');
  const parts = (rawIds ?? '').split(',').filter(Boolean).map(Number);
  const id = parts[0] ?? 0;
  if (field === 'id') return { field, id, ids: parts, label: 'Selected records' };
  if (model === 'account.move' && field === 'payment_id') {
    const payment = read(db, 'account.payment', id);
    return { field, fieldLabel: 'Payment', id, label: payment?.name ?? `#${id}` };
  }
  if (model === 'account.deferral' && field === 'move_id') {
    const move = read(db, 'account.move', id);
    return { field, fieldLabel: 'Journal Entry', id, label: move?.name ?? `#${id}` };
  }
  const f = models[model].fields[field];
  if (!f || f.type !== 'many2one') return null;
  return { field, id, ...(parts.length > 1 ? { ids: parts } : {}), label: read(db, f.relation, id)?.name ?? `#${id}` };
}

export function ActionView({ leaf, base, params }) {
  const db = useDb();
  const uploadType = base === '#/accounting/bills' ? 'in_invoice' : base === '#/accounting/invoices' ? 'out_invoice' : null;
  const model = leaf.model;
  const def = models[model];
  const views = viewsOf(model);
  const view = views.includes(params.get('view')) ? params.get('view') : views.includes(leaf.view) ? leaf.view : views[0];
  const relRaw = params.get('rel');
  const baseFilters = leaf.filters ?? def.filters;
  const selectablePlanFilters = leaf.key === 'analytic-items' ? analyticPlanFilters(db) : [];
  const planFields = leaf.key === 'analytic-items' ? Object.fromEntries(activeRootPlans(db).map((plan) => { const key = `analytic_plan_${plan.id}`; return [key, analyticPlanField(db, key)]; })) : {};
  const propFields = propertyListFields(db, model);
  const propFilterGroups = propertyFilters(db, model);
  const propGroupBys = Object.entries(propFields).filter(([, f]) => !['text', 'tags'].includes(f.type)).map(([k]) => k);
  const baseGroupBys = leaf.groupBys ?? def.groupBys ?? [];
  const groupBys = leaf.key === 'analytic-items'
    ? [...new Set([...baseGroupBys.flatMap((key) => (key === 'account_id' ? ['analytic_line_account'] : [key])), 'analytic_line_account', ...Object.keys(planFields)])]
    : [...baseGroupBys, ...Object.keys(planFields), ...propGroupBys];
  const baseList = leaf.list ?? def.list;
  const listCols = leaf.key === 'analytic-items' ? baseList.flatMap((key) => key === 'account_id' ? Object.keys(planFields) : [key]) : baseList;
  const optionalList = [...(leaf.optionalList ?? def.optionalList ?? []), ...Object.keys(propFields)];
  const searchFields = leaf.searchFields ?? def.searchFields ?? null;
  const listLabels = leaf.listLabels ?? def.listLabels ?? null;
  const listFields = { ...(leaf.listFields ?? def.listFields ?? {}), ...(leaf.key === 'analytic-items' ? { analytic_line_account: analyticPlanField(db, 'analytic_line_account') } : {}), ...planFields, ...propFields };
  const listDecoration = leaf.listDecoration ?? def.listDecoration ?? null;
  const groupByLabels = { ...(leaf.key === 'analytic-items' ? { analytic_line_account: 'Analytic Account' } : {}), ...(leaf.groupByLabels ?? def.groupByLabels ?? {}), ...Object.fromEntries(Object.entries(planFields).map(([key, field]) => [key, field.label])), ...Object.fromEntries(Object.entries(propFields).map(([key, field]) => [key, field.label])) };
  // ?filter=<id> (repeatable) preselects the model's named filters, e.g. links from dashboard tiles.
  const urlFilters = params.getAll('filter').filter(
    (id) => (baseFilters ?? []).flat().some((f) => f.id === id)
      || selectablePlanFilters.some((f) => f.id === id)
      || propFilterGroups.flat().some((f) => f.id === id)
      || (leaf.key === 'analytic-items' && /^analytic-plan-(?:\d+|account-\d+-\d+)$/.test(id)),
  );
  // `relDefaultFilters`: the filters a leaf opens on from a related record's smart button (?rel=), when they differ.
  const defaultFilters = (relRaw ? leaf.relDefaultFilters : null) ?? leaf.defaultFilters ?? models[model].defaultFilters ?? [];
  // An empty `?filter=` is an explicit "no filter": the list a user cleared stays cleared when they come back from a
  // record through its breadcrumb, while a fresh visit (no `filter` parameter) opens on the defaults.
  const clearedFilters = params.getAll('filter').includes('');
  const [search, setSearch] = useState(() => {
    const initial = emptySearch(model, parseRel(db, model, relRaw));
    return { ...initial, filters: urlFilters.length ? urlFilters : clearedFilters ? [] : defaultFilters, groupBy: leaf.key === 'analytic-items' ? ['analytic_line_account'] : (leaf.groupBy ?? []) };
  });
  const activePlanFilters = leaf.key === 'analytic-items' ? analyticPlanFilters(db, search.filters) : [];
  const extraFilterGroups = [...(activePlanFilters.length ? [activePlanFilters] : []), ...propFilterGroups];
  const filters = extraFilterGroups.length ? [...(baseFilters ?? []), ...extraFilterGroups] : baseFilters;
  const relField = uploadType ? search.rel?.field : null;
  const journalRel = relField === 'journal_id' ? search.rel : null;
  const companyRel = relField === 'company_id' ? search.rel : null;
  const ambiguousJournalRel = Boolean(journalRel?.ids?.length > 1);
  const ambiguousCompanyRel = Boolean(companyRel?.ids?.length > 1);
  const uploadJournalId = journalRel ? (ambiguousJournalRel ? journalRel.ids : journalRel.id) : null;
  const uploadJournal = !ambiguousJournalRel && Number.isSafeInteger(uploadJournalId) && uploadJournalId > 0
    ? read(db, 'account.journal', uploadJournalId)
    : null;
  const uploadCompanyId = companyRel
    ? (ambiguousCompanyRel ? companyRel.ids : companyRel.id)
    : journalRel
      ? (uploadJournal?.company_id ?? currentCompany(db))
      : currentCompany(db);
  const moveUpload = useMoveUpload({
    moveType: uploadType,
    companyId: uploadCompanyId,
    ...(journalRel ? { journalId: uploadJournalId } : {}),
  });
  const [selected, setSelected] = useState(() => new Set());
  const [selectedImportJournalId, setSelectedImportJournalId] = useState('');
  const [wizard, setWizard] = useState(null);
  const [infoRuleId, setInfoRuleId] = useState(null);
  const [batchReport, setBatchReport] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [isPrinting, setIsPrinting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const companyScope = db.settings?.allowed_company_ids?.join(',') ?? db.settings?.current_company_id ?? 1;
  const noticeScope = `${leaf.key}:${base}:${companyScope}`;
  const prevNoticeScope = useRef(noticeScope);

  // Pivot drill-down: only for account.invoice.report
  const [drillState, setDrillState] = useState(null); // null = closed; { ids: Set, db }
  const drillIds = drillState && drillState.db === db ? drillState.ids : null;
  const [drillOffset, setDrillOffset] = useState(0);

  // Back to the first page whenever the search, grouping or view changes.
  const pageKey = JSON.stringify([search, view]);
  const [page, setPage] = useState({ key: pageKey, offset: 0 });
  const offset = page.key === pageKey ? page.offset : 0;
  const goTo = (to) => setPage({ key: pageKey, offset: to });

  // Clear main selection and error only when company scope changes.
  useEffect(() => { setSelected(new Set()); setError(null); }, [companyScope]);
  // Read a one-shot pending notice on mount, and clear notice when the menu or company changes.
  useEffect(() => {
    const pending = consumePendingNotice(base);
    if (prevNoticeScope.current !== noticeScope) {
      prevNoticeScope.current = noticeScope;
      setNotice(pending);
    } else if (pending) {
      setNotice(pending);
    }
  }, [noticeScope, base]);
  // Reset drill panel on company scope or search/view changes.
  useEffect(() => { setDrillState(null); }, [companyScope, pageKey]);

  const relQ = search.rel ? `&rel=${search.rel.field}:${search.rel.ids ? search.rel.ids.join(',') : search.rel.id}` : '';
  // The filter selection travels to a record and back when it differs from the defaults of this visit.
  const sameFilters = search.filters.length === defaultFilters.length && search.filters.every((id) => defaultFilters.includes(id));
  const filterQ = sameFilters ? '' : search.filters.length ? search.filters.map((id) => `&filter=${encodeURIComponent(id)}`).join('') : '&filter=';
  const needsArchived = Boolean(leaf.includeArchived ?? def.includeArchived)
    || search.filters.some((id) => (filters ?? []).flat().find((f) => f.id === id)?.includeArchived);
  const archiveMode = search.archived ? true : (needsArchived ? 'all' : false);
  const baseRecords = applyFilters(model, actionRecords(db, leaf, search.rel, archiveMode), search.filters, db, filters);
  const filtered = search.terms.length
    ? baseRecords.filter((r) => matches(db, model, r, search.terms, searchFields, listFields))
    : baseRecords;
  const order = leaf.sort ?? def.sort;
  const records = order ? [...filtered].sort(order) : filtered;
  // The "how to start" help belongs to a truly empty list, not to a search or filter that matched nothing.
  const narrowed = search.terms.length > 0 || search.filters.length > 0 || search.archived;

  // Drill-down: filter current scoped records by drillIds set
  const drillRecords = drillIds ? records.filter((r) => drillIds.has(r.id)) : [];
  const drillWin = pageWindow(drillRecords.length, drillOffset);
  const goToDrill = (to) => setDrillOffset(to);
  const handleDrill = model === 'account.invoice.report'
    ? (recs) => {
        setDrillState({ ids: new Set(recs.map((r) => r.id)), db });
        setDrillOffset(0);
      }
    : undefined;
  const open = (id) => {
    const target = def.openHash?.(records.find((r) => r.id === id));
    location.hash = target ?? `${base}/${id}?view=${view}${relQ}${filterQ}`;
  };
  const user = getUser();
  // A model only administrators may write (its guard refuses every other user) offers them no write control.
  const canWrite = canWriteModel(user, model, { server: isServer() }) && !def.readonly && !leaf.readonly;
  const canCreate = canWrite && (!isServer() || !user || user.isAdmin || !user.apps?.length
    || (writableModelsForApps(user.apps).has(model) && !readOnlyForApps(user.apps)?.has(model)));
  const replenishDone = useRef(null);
  const canAutoReplenish = leaf.key === 'replenishment' && canCreate && !def.noDelete;
  useEffect(() => {
    if (!canAutoReplenish) return;
    const runKey = `${leaf.key}:${companyScope}`;
    if (replenishDone.current === runKey) return;
    replenishDone.current = runKey;
    const current = getDb();
    const next = refreshReplenishment(current);
    if (next === current) return;
    Promise.resolve(commit(next, { quiet: true })).then((res) => {
      const duplicateErr = t('A reordering rule already exists for this product and location');
      if (res?.ok === false && res.error && res.error !== duplicateErr) {
        setError(res.error);
      }
    });
  }, [canAutoReplenish, leaf.key, companyScope]);
  const newHref = canCreate ? `${base}/new?view=${view}${relQ}${filterQ}` : null;
  const canUpload = Boolean(uploadType && view === 'list' && newHref && !ambiguousJournalRel);
  const defaults = { ...leaf.defaults, ...(search.rel && models[model].fields[search.rel.field] ? { [search.rel.field]: search.rel.id } : {}) };
  const statementImport = model === 'account.bank.statement.line' && !!def.importFile;
  const importJournals = statementImport && !defaults.journal_id
    ? statementImportJournalChoices(db, defaults.company_id ?? null)
    : [];
  const selectedImportJournal = importJournals.find((journal) => String(journal.id) === selectedImportJournalId);
  const importDefaults = statementImport && !defaults.journal_id
    ? withSelectedStatementJournal(defaults, selectedImportJournal?.id)
    : defaults;

  const deleteSelected = () => {
    if (!canWrite) return;
    if (!confirm(t('Delete {n} record(s)?', { n: selected.size }))) return;
    try {
      setNotice(null);
      commit(unlink(getDb(), model, [...selected]));
      setSelected(new Set());
    } catch (e) {
      alert(t(e.message));
    }
  };
  const importCsv = (file) => importModelFile(model, importDefaults, file, listLabels);
  const allowedGroupBys = new Set(groupBys);
  const propPrefixes = Object.keys(def.fields).filter((k) => def.fields[k]?.type === 'properties').map((k) => `${k}.`);
  const isDynamicPropKey = (key) => propPrefixes.some((p) => key.startsWith(p));
  const groupBy = leaf.key === 'analytic-items'
    ? search.groupBy.filter((key) => allowedGroupBys.has(key))
    : search.groupBy.filter((key) => (!/^analytic_plan_\d+$/.test(key) || Boolean(planFields[key])) && (!isDynamicPropKey(key) || allowedGroupBys.has(key)));
  const kanbanGroup = groupBy[0] ?? def.kanban?.groupBy;
  const win = pageWindow(records.length, offset);
  const paged = (view === 'list' && !groupBy.length) || (view === 'kanban' && !kanbanGroup);
  const pager = paged && (
    <span className="pager" role="group" aria-label={t('Pager')}>
      <span aria-live="polite">{win.label} / {win.total}</span>
      <PagerButtons prevLabel={t('Previous page')} nextLabel={t('Next page')} prevDisabled={win.prev == null} nextDisabled={win.next == null} onPrev={() => goTo(win.prev)} onNext={() => goTo(win.next)} />
    </span>
  );
  const selectedRecords = records.filter((r) => selected.has(r.id));
  const listActions = (leaf?.listActions ?? def.listActions ?? [])
    .filter((a) => (!a.admin || !isServer() || user?.isAdmin) && (!a.app || appOpen(db, user, a.app)) && (!a.when || a.when(db, user)) && (!a.whenSelected || a.whenSelected(selectedRecords)));
  const applyActionResult = (res) => {
    if (res?.downloads) triggerFileDownload(res.downloads);
    else if (res?.download) triggerFileDownload(res.download);
    if (res?.infoRuleId != null) {
      setInfoRuleId(res.infoRuleId);
      return;
    }
    if (res?.go) {
      if (res.db) commit(res.db);
      setSelected(new Set());
      location.hash = res.go;
      return;
    }
    if (res?.results && res?.summary) setBatchReport(res);
    if (res?.notice) setNotice(res.notice);
    if (res) commit(res.db ?? res);
    setSelected(new Set());
  };
  const confirmWizard = async (values) => {
    try {
      setError(null);
      setNotice(null);
      const hasEmail = shouldSendEmail(wizard.action, wizard.spec, values);
      const { endpoint, live, channel } = sendTarget(wizard.action);
      if (hasEmail && channel && !confirmUnconfiguredSend(channel)) return;

      const res = await wizard.action.run(
        getDb(),
        wizard.ids,
        hasEmail && live ? { ...values, live: true } : values,
        { defaults: leaf?.defaults ?? {}, user },
      );
      const nextDb = res?.db ?? (res && !('db' in res) && !('go' in res) && !('message' in res) && !('results' in res) ? res : null);
      if (nextDb) {
        const saved = await commit(nextDb, { quiet: true });
        if (!saved.ok) throw new Error(saved.error || 'Could not save changes');
      }

      let hadRecordingError = Boolean(wizard.hasRecordingError);
      let recordingText = wizard.recordingError ?? '';
      const emailIds = res?.emailIds ?? wizard.ids;
      if (hasEmail && emailIds.length) {
        if (live) {
          const retryableIds = [];
          const retryableErrors = [];
          const recordingErrors = [];
          const multi = emailIds.length > 1 || (wizard.allIds?.length ?? 0) > 1;
          for (const id of emailIds) {
            const recName = read(getDb(), model, id)?.name || `#${id}`;
            try {
              const emailPayload = res?.emailPayloads?.[id];
              const out = await serverAction(endpoint, { model, id, ...(emailPayload ? { send: emailPayload } : {}) });
              if (out?.ok === false) throw new Error(out.error ?? 'Could not save changes');
            } catch (e) {
              const classified = classifySendError(e);
              const label = multi ? `${recName}: ${classified.message}` : classified.message;
              if (classified.retryable) {
                retryableIds.push(id);
                retryableErrors.push(label);
              } else {
                hadRecordingError = true;
                recordingErrors.push(label);
              }
            }
          }
          if (recordingErrors.length) {
            recordingText = [recordingText, ...recordingErrors].filter(Boolean).join('\n');
          }
          if (retryableIds.length) {
            const combinedError = [...recordingErrors, ...retryableErrors].join('\n');
            if (recordingText) setError(recordingText);
            setWizard((w) => (w ? {
              ...w,
              ids: retryableIds,
              go: w.go ?? res?.go,
              hasRecordingError: hadRecordingError,
              recordingError: recordingText || null,
              error: combinedError,
            } : null));
            return;
          }
          if (hadRecordingError) {
            setWizard(null);
            setSelected(new Set());
            if (recordingText) setError(recordingText);
            return;
          }
        } else if (channel) {
          const noted = await commit(emailIds.reduce((acc, id) => postUnsentNote(acc, model, id, channel), getDb()), { quiet: true });
          if (!noted.ok) throw new Error(noted.error || 'Could not save changes');
        }
      }

      // A retry runs only the failed records; the route from the first run covers the whole batch.
      const go = wizard.go ?? res?.go;
      setWizard(null);
      setSelected(new Set());
      if (res?.results && res?.summary) setBatchReport(res);
      if (res?.notice) setNotice(res.notice);
      if (res?.message) alert(t(res.message));
      if (res?.downloads) triggerFileDownload(res.downloads);
      else if (res?.download) triggerFileDownload(res.download);
      if (go) location.hash = go;
    } catch (e) {
      setWizard((w) => (w ? { ...w, error: t(e.message) } : null));
    }
  };
  const extra = view === 'list' ? (
    <>
      {listActions.map((action) => <button key={action.label} type="button" className="btn sm" onClick={() => {
        try {
          setError(null);
          setNotice(null);
          const visibleSelection = records.filter((r) => selected.has(r.id)).map((r) => r.id);
          // Actions that change each record never fall back to "every filtered record".
          if (action.requiresSelection && !visibleSelection.length) throw new Error(selected.size ? 'None of the selected records match the current filter' : 'Select at least one record first');
          const ids = selected.size ? visibleSelection : records.map((r) => r.id);
          if (!ids.length && !action.noSelection) return;
          if (action.batchFollowUp) {
            const company = currentCompany(getDb());
            return runBatchFollowUpsAction(ids.map((partnerId) => ({ partnerId, companyId: company }))).then(
              (report) => { setBatchReport(report); setSelected(new Set()); },
              (e) => alert(t(e.message)),
            );
          }
          if (action.wizard) {
            const spec = typeof action.wizard === 'function' ? action.wizard(getDb(), ids, { defaults: leaf?.defaults ?? {}, user }) : action.wizard;
            if (spec) {
              setWizard({ action, ids, allIds: ids, spec, error: null, hasRecordingError: false, recordingError: null });
              return;
            }
          }
          let options;
          if (action.ask) {
            const promptDefault = typeof action.ask.default === 'function' ? action.ask.default() : (action.ask.default ?? '');
            const val = prompt(t(action.ask.label), promptDefault);
            if (val == null) return;
            options = val;
          } else if (action.label === 'Request a count') {
            const date = prompt(t('Scheduled Count Date'), new Date().toISOString().slice(0, 10));
            if (date == null) return;
            const name = prompt(t('Counter (name, optional)'), '');
            if (name == null) return;
            const users = name ? searchRecords(getDb(), 'hr.employee').filter((u) => u.name === name) : [];
            if (name && users.length !== 1) throw new Error(t(users.length ? 'Enter a unique counter name' : 'Select an existing counter'));
            const user = users[0] ?? null;
            options = { date, user_id: user?.id ?? null };
          }
          const res = action.run(getDb(), ids, options, { defaults: leaf?.defaults ?? {}, user });
          if (res && typeof res.then === 'function') {
            return res.then(applyActionResult, (e) => alert(t(e.message)));
          }
          applyActionResult(res);
        } catch (e) { alert(t(e.message)); }
      }}>{t(action.label)}</button>)}
      {(leaf.key === 'draft-entries' || leaf.key === 'to-check') && <button type="button" className="btn sm" onClick={() => { if (leaf.key === 'draft-entries') { setIsPrinting(true); globalThis.print(); } else globalThis.print(); }}>{t('Print')}</button>}
      <button type="button" className="btn sm" onClick={() => setExporting(true)}>⬇ {t('Export')}</button>
      {statementImport && !defaults.journal_id && <label className="import-journal-picker">
        <span>{t('Bank Journal')}</span>
        <select aria-label={t('Bank Journal')} value={selectedImportJournalId} onChange={(e) => setSelectedImportJournalId(e.target.value)}>
          <option value="">{t('Choose a bank or cash journal')}</option>
          {importJournals.map((journal) => <option key={journal.id} value={journal.id}>{journal.name}</option>)}
        </select>
      </label>}
      {canWrite && <label className="btn sm">⬆ {t('Import')}<input type="file" accept={importAccept(model)} hidden onChange={(e) => { if (e.target.files[0]) importCsv(e.target.files[0]); e.target.value = ''; }} /></label>}
      {canWrite && selected.size > 0 && <button type="button" className="btn danger" onClick={deleteSelected}>{t('Delete')} ({selected.size})</button>}
      {pager}
    </>
  ) : pager;
  if (isPrinting && leaf.key === 'draft-entries') {
    const allowedIds = db.settings?.allowed_company_ids ?? [currentCompany(db)];
    const printCompanies = allowedIds.map((id) => documentCompany(db, { company_id: id })).filter(Boolean);
    const printCompany = printCompanies[0] ?? documentCompany(db, { company_id: currentCompany(db) });
    return (
      <ReportPrintView
        active={true}
        company={printCompany}
        companies={printCompanies}
        title={t(leaf.label)}
        onBack={() => setIsPrinting(false)}
      >
        <List
          key={leaf.key || model}
          db={db}
          model={model}
          records={records}
          open={open}
          selected={selected}
          setSelected={setSelected}
          groupBy={groupBy}
          page={{ start: 0, end: records.length, total: records.length, label: `1-${records.length}` }}
          list={listCols}
          optionalList={optionalList}
          listFields={listFields}
          listDecoration={listDecoration}
          optionalStorageKey={leaf.key ? `mizan-list-cols:${leaf.key}` : null}
          listLabels={listLabels}
          emptyHelp={narrowed ? null : leaf.emptyHelp ?? def.emptyHelp}
        />
      </ReportPrintView>
    );
  }
  return (
    <main className="action" onDragOver={(e) => { if (canUpload && e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={(e) => { if (canUpload && e.dataTransfer.files.length) { e.preventDefault(); moveUpload.upload(e.dataTransfer.files); } }}>
      <ControlPanel model={model} title={leaf.label} newHref={newHref} base={`${base}?${relQ.slice(1)}`.replace(/\?$/, '')}
        view={view} search={{ ...search, groupBy }} setSearch={setSearch} extra={extra} besideNew={canUpload ? <UploadButton {...moveUpload} /> : null} filters={filters} groupBys={groupBys} listLabels={listLabels} groupByLabels={groupByLabels} listFields={listFields} />
      <SimulatedNote text={def.simulated} />
      {error && <div className="alert" role="alert">{error}</div>}
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      {view === 'kanban' && <Kanban db={db} model={model} records={kanbanGroup ? records : records.slice(win.start, win.end)} open={open} groupBy={kanbanGroup} defaults={defaults} />}
      {view === 'list' && <List key={leaf.key || model} db={db} model={model} records={records} open={open} selected={selected} setSelected={setSelected} groupBy={groupBy} page={win} list={listCols} optionalList={optionalList} listFields={listFields} listDecoration={listDecoration} optionalStorageKey={leaf.key ? `mizan-list-cols:${leaf.key}` : null} listLabels={listLabels} emptyHelp={narrowed ? null : leaf.emptyHelp ?? def.emptyHelp} />}
      {view === 'graph' && <Graph db={db} model={model} records={records} groupBy={groupBy} listFields={listFields} />}
      {view === 'pivot' && <Pivot key={groupBy.join()} db={db} model={model} records={records} groupBy={groupBy} groupBys={groupBys} listFields={listFields} onDrill={handleDrill} onAxisChange={model === 'account.invoice.report' ? () => setDrillState(null) : undefined} />}
      {view === 'pivot' && drillIds && (
        <section aria-label={t('Invoice Lines')}>
          <div className="view-toolbar">
            <strong>{t('Invoice Lines')}</strong>
            <span className="pager" role="group" aria-label={t('Pager')}>
              <span aria-live="polite">{drillWin.label} / {drillWin.total}</span>
              <PagerButtons prevLabel={t('Previous page')} nextLabel={t('Next page')} prevDisabled={drillWin.prev == null} nextDisabled={drillWin.next == null} onPrev={() => goToDrill(drillWin.prev)} onNext={() => goToDrill(drillWin.next)} />
            </span>
            <button type="button" className="btn sm" onClick={() => setDrillState(null)}>{t('Close')}</button>
          </div>
          <List
            key="invoice-report-drill"
            db={db}
            model={model}
            records={drillRecords}
            open={open}
            selectable={false}
            groupBy={[]}
            page={drillWin}
            list={listCols}
            optionalList={optionalList}
            listFields={listFields}
            listDecoration={listDecoration}
            listLabels={listLabels}
          />
        </section>
      )}
      {view === 'calendar' && <CalendarView db={db} model={model} records={records} open={open} newHref={newHref} />}
      {view === 'gantt' && <Gantt db={db} model={model} records={records} open={open} />}
      {exporting && <ExportDialog db={db} model={model} records={selected.size ? records.filter((r) => selected.has(r.id)) : records}
        columns={visibleListColumns(def, db, readOptionalCols(leaf.key ? `mizan-list-cols:${leaf.key}` : `mizan-list-cols:${model}`), { list: listCols, optionalList, listFields }).cols}
        labels={listLabels} listFields={listFields} title={leaf.label || def.label || model} onClose={() => setExporting(false)} />}
      {wizard && <Wizard db={db} spec={wizard.spec} error={wizard.error} onConfirm={confirmWizard} onCancel={() => setWizard(null)} />}
      {infoRuleId != null && <ReplenishmentInfo db={db} ruleId={infoRuleId} commit={commit} onClose={() => setInfoRuleId(null)} />}
      {batchReport && <FollowUpBatchResultModal report={batchReport} onClose={() => setBatchReport(null)} />}
    </main>
  );
}
