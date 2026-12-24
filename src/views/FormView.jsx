import { Fragment, useEffect, useRef, useState } from 'react';
import { canEditPropertyDefinitions, canWriteModel, models, modelsForApps } from '../models/index.js';
import { prunePropertyValues } from '../properties.js';
import { fieldReadonly, fieldRequired, tabFieldReadonly } from '../field-metadata.js';
import { aggregate, create, isMultiCompany, messagesOf, postNote, read, search, unlink, write } from '../orm.js';
import { ACTIVITY_TYPES, activityState, markDone } from '../models/mail.js';
import { today } from '../models/common.js';
import { invoiceTaxTotals } from '../models/ledger.js';
import { commit, getDb, getUser, isServer, serverAction, useDb } from '../store.js';
import { appOpen, myEmployeeId } from '../access.js';
import { dateLocale, t } from '../i18n.js';
import { Avatar, display, FieldInput, isLabelable, money, PagerButtons, SimulatedNote, triggerFileDownload } from '../ui.jsx';
import { currencyCode } from '../models/money.js';
import { companyCurrencyRecord } from '../money.js';
import { activeDbCompanyId, explicitAccountCode } from '../models/account-company.js';
import { actionRecords, NoticeBanner, parseRel, setPendingNotice } from './ActionView.jsx';
import { viewRecords } from '../companyView.js';
import { duplicateValues } from '../duplicate.js';
import { saveFormRecord } from './formSave.js';
import { changeFormValue, newDefaults } from './formDefaults.js';
import { RecordAnalysis } from './Analysis.jsx';

import { classifySendError, confirmUnconfiguredSend, postUnsentNote, sendTarget, shouldSendEmail } from './documentSend.js';
import { Wizard } from './Wizard.jsx';
import { ReplenishmentInfo } from './ReplenishmentInfo.jsx';
import { TaxReportTable } from './Reports.jsx';
import { CHECK_REVIEW_STATUSES, defaultCheckReviewStatus, formatCheckMessage, isAuditReturnForm, setReturnCheckReviewStatus } from '../models/taxreturn.js';
import { isAccountingManager } from '../models/lockexception.js';

const CHECK_STATUS_LABELS = { passed: 'Passed', failed: 'Failed', warning: 'Warning', pending: 'Pending' };
const CHECK_STATUS_BADGE = { passed: 'badge-success', failed: 'badge-danger', warning: 'badge-warning', pending: 'badge-muted' };
const CHECK_REVIEW_LABELS = Object.fromEntries(CHECK_REVIEW_STATUSES);
const CHECK_REVIEW_BADGE = { todo: 'badge-muted', reviewed: 'badge-success', supervised: 'badge-success', anomaly: 'badge-danger' };

function ReturnChecksPanel({ checks = [], readonly, canSupervise, onApprove }) {
  if (!checks.length) {
    return <p className="muted empty-state">{t('No checks run yet. Click Refresh Checks to run automatic checks.')}</p>;
  }
  return (
    <div className="return-checks-grid">
      {checks.map((chk, idx) => {
        const reviewStatus = chk.review_status ?? defaultCheckReviewStatus(chk.status);
        return (
          <div
            key={`${chk.name ?? 'check'}-${idx}`}
            className={`return-check-card check-card-${reviewStatus}`}
            data-check-name={chk.name ?? ''}
            data-review-status={reviewStatus}
          >
            <div className="return-check-head">
              <strong>{t(chk.name ?? '')}</strong>
              <div className="return-check-badges">
                <span className={`badge ${CHECK_STATUS_BADGE[chk.status] ?? 'badge-muted'}`}>{t(CHECK_STATUS_LABELS[chk.status] ?? chk.status ?? '')}</span>
                <span className={`badge ${CHECK_REVIEW_BADGE[reviewStatus] ?? 'badge-muted'}`}>{t(CHECK_REVIEW_LABELS[reviewStatus] ?? reviewStatus ?? '')}</span>
              </div>
            </div>
            {chk.message && <p className="return-check-message">{formatCheckMessage(chk)}</p>}
            {reviewStatus === 'anomaly' && !readonly && (
              <div className="return-check-actions">
                <button type="button" className="btn sm" onClick={() => onApprove(idx, 'reviewed')}>{t('Reviewed')}</button>
                {canSupervise && (
                  <button type="button" className="btn sm" onClick={() => onApprove(idx, 'supervised')}>{t('Supervised')}</button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function PortalLink({ model, id }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const share = async () => {
    setLoading(true);
    setError('');
    setUrl('');
    try {
      const response = await fetch(`/api/portal-link/${model}/${id}`, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(t('The customer link could not be generated. Check your access and try again.'));
      const out = await response.json();
      setUrl(new URL(out.url, location.origin).href);
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  };
  return <span>
    <button type="button" className="btn" disabled={loading} onClick={share}>{t('Share / Customer Preview')}</button>
    {url && <span role="status"><label>{t('Customer link')} <input aria-label={t('Customer link')} value={url} readOnly onFocus={(e) => e.target.select()} /></label> <a href={url} target="_blank" rel="noopener noreferrer">{t('Customer Preview')}</a></span>}
    {error && <span role="alert">{error}</span>}
  </span>;
}

function withComputed(model, vals, db) {
  const computed = Object.entries(models[model].fields).filter(([, f]) => f.compute);
  if (!computed.length) return vals;
  const out = { ...vals };
  for (const [k, f] of computed) {
    if (f.editable && out[k] !== undefined) continue;
    if (f.lazy) {
      Object.defineProperty(out, k, { configurable: true, get() { return f.compute(out, db); } });
    } else out[k] = f.compute(out, db);
  }
  return out;
}

// `writeRequires`: the field writes records of another model too, so it is read-only for a user who may not edit
// that model (canEditPropertyDefinitions is the generic "may this user edit this model" check).
const isFieldAdminLocked = (field) => Boolean((field?.adminOnly && isServer() && !getUser()?.isAdmin)
  || (field?.writeRequires && !canEditPropertyDefinitions(getUser(), field.writeRequires, { server: isServer() })));

function Field({ db, model, name, label: labelOverride, value, onChange, readonly, record, isNew = false, stored = null, canEditParent = false, onSaveDefinitions = null, readableModels = null }) {
  const field = models[model].fields[name];
  const id = `f-${name}`;
  const label = labelOverride ? t(labelOverride) : (field.custom ? field.label : t(field.label));
  const required = fieldRequired(field, record, db, isNew);
  const text = <>{label}{required && <span className="req" aria-hidden="true">*</span>}</>;
  const fieldCtx = { isNew, stored };
  const isReadonly = readonly || fieldReadonly(field, record, db, fieldCtx) || isFieldAdminLocked(field);
  const resolvedValue = field.valueFallback && !(value?.length) ? field.valueFallback(record) : value;
  const suffixText = typeof field.suffix === 'function' ? field.suffix(record, db) : (field.suffix ? t(field.suffix) : '');
  const input = <FieldInput db={db} model={model} fieldName={name} field={field} value={resolvedValue} onChange={onChange} id={id} readonly={isReadonly} placeholder={field.placeholder ? t(field.placeholder) : undefined} record={record} label={typeof label === 'string' ? label : undefined} isNew={isNew} stored={stored} canEditParent={canEditParent} onSaveDefinitions={onSaveDefinitions} readableModels={readableModels} />;
  return (
    <div className="field">
      {isLabelable(field, isReadonly, record, db, fieldCtx) ? <label htmlFor={id}>{text}</label> : <span className="field-label">{text}</span>}
      <div className={suffixText ? 'field-value field-pair field-inline' : 'field-value'}>
        {input}
        {suffixText && <span className="field-join">{suffixText}</span>}
        {field.help && <div className="field-help">{t(field.help)}</div>}
      </div>
    </div>
  );
}

// `unlockedFields` may depend on the record (e.g. a posted payment's memo outside a locked period).
const lockFor = (def, readonly, name, record, db) => readonly
  && !((typeof def.form?.unlockedFields === 'function' ? def.form.unlockedFields(record, db) : def.form?.unlockedFields) ?? []).includes(name);

const isMissingValue = (v) => v == null || v === '';
const isGroupFieldVisible = (def, name, { db, current, stored, isNew, multiCompany }) => {
  const field = def.fields[name];
  if (!field) return true;
  if (field.multiCompanyOnly && !multiCompany) {
    // Keep required multi-company fields visible in single-company DBs when a legacy record has no company yet.
    const needsAssignment = fieldRequired(field, current, db, isNew)
      && isMissingValue(isNew ? current?.[name] : stored?.[name])
      && !fieldReadonly(field, current, db, { isNew, stored });
    if (!needsAssignment) return false;
  }
  return !field.hideWhen?.(current, db);
};

function renderGroupItem(item, { db, model, def, current, set, readonly, titled, isNew, stored = null, multiCompany, canEditParentFor = null, onSaveDefinitionsFor = null, readableModels = null }) {
  const fieldCtx = { isNew, stored };
  if (typeof item === 'string') {
    if (!isGroupFieldVisible(def, item, { db, current, stored, isNew, multiCompany })) return null;
    const field = def.fields[item];
    const itemReadonly = lockFor(def, readonly, item, current, db);
    if (field.type === 'properties' && !field.showLabel) {
      const isReadonly = itemReadonly || fieldReadonly(field, current, db, fieldCtx) || isFieldAdminLocked(field);
      return (
        <FieldInput
          key={item}
          db={db}
          model={model}
          fieldName={item}
          field={field}
          value={current[item]}
          onChange={set(item)}
          id={`f-${item}`}
          readonly={isReadonly}
          record={current}
          label={t(field.label)}
          isNew={isNew}
          stored={stored}
          canEditParent={Boolean(canEditParentFor?.(field))}
          onSaveDefinitions={onSaveDefinitionsFor?.(item, field)}
          readableModels={readableModels}
        />
      );
    }
    if (titled && ['one2many', 'text', 'html'].includes(field.type) && !field.showLabel) {
      const isReadonly = itemReadonly || fieldReadonly(field, current, db, fieldCtx) || isFieldAdminLocked(field);
      return <FieldInput key={item} db={db} model={model} fieldName={item} field={field} value={current[item]} onChange={set(item)} id={`f-${item}`} readonly={isReadonly} placeholder={field.placeholder ? t(field.placeholder) : undefined} record={current} label={t(field.label)} isNew={isNew} stored={stored} readableModels={readableModels} />;
    }
    return <Field key={item} db={db} model={model} name={item} value={current[item]} onChange={set(item)} readonly={itemReadonly} record={current} isNew={isNew} stored={stored} canEditParent={Boolean(canEditParentFor?.(field))} onSaveDefinitions={onSaveDefinitionsFor?.(item, field)} readableModels={readableModels} />;
  }
  if (item && Array.isArray(item.fields)) {
    const visibleFields = item.fields.filter((f) => isGroupFieldVisible(def, f, { db, current, stored, isNew, multiCompany }));
    if (!visibleFields.length) return null;
    const isRowReadonly = visibleFields.every((f) => lockFor(def, readonly, f, current, db) || fieldReadonly(def.fields[f], current, db, fieldCtx) || isFieldAdminLocked(def.fields[f]));
    const isOrJoin = item.join === 'or';
    let fieldsToRender = visibleFields;
    if (isRowReadonly && isOrJoin) {
      const populated = visibleFields.filter((f) => current[f] != null && current[f] !== '');
      fieldsToRender = populated.length ? populated : [visibleFields[0]];
    }
    const first = def.fields[fieldsToRender[0]];
    const firstReadonly = lockFor(def, readonly, fieldsToRender[0], current, db) || fieldReadonly(first, current, db, fieldCtx) || isFieldAdminLocked(first);
    const labelText = t(item.label ?? first.label);
    return (
      <div key={item.key ?? visibleFields[0]} className="field">
        {isLabelable(first, firstReadonly, current, db, fieldCtx) ? <label htmlFor={`f-${fieldsToRender[0]}`}>{labelText}</label> : <span className="field-label">{labelText}</span>}
        <div className={`field-value field-pair${item.inline ? ' field-inline' : ''}`}>
          {fieldsToRender.map((f, idx) => {
            const fd = def.fields[f];
            const isRo = lockFor(def, readonly, f, current, db) || fieldReadonly(fd, current, db, fieldCtx) || isFieldAdminLocked(fd);
            const sep = (isRowReadonly && isOrJoin) ? null : (idx > 0 ? (item.joins ? item.joins[idx - 1] : item.join) : null);
            return (
              <Fragment key={f}>
                {sep && <span className="field-join">{t(sep)}</span>}
                <FieldInput db={db} model={model} fieldName={f} field={fd} value={current[f]} onChange={set(f)} id={`f-${f}`} readonly={isRo} record={current} label={t(fd.label)} placeholder={fd.placeholder ? t(fd.placeholder) : (idx > 0 && !item.inline ? t(fd.label) : undefined)} isNew={isNew} stored={stored} />
              </Fragment>
            );
          })}
          {item.suffix && <span className="field-join">{typeof item.suffix === 'function' ? item.suffix(current, db) : t(item.suffix)}</span>}
          {fieldsToRender.map((f) => def.fields[f]?.help && <div key={`help-${f}`} className="field-help">{t(def.fields[f].help)}</div>)}
        </div>
      </div>
    );
  }
  if (!isGroupFieldVisible(def, item.field, { db, current, stored, isNew, multiCompany })) return null;
  return <Field key={item.field} db={db} model={model} name={item.field} label={item.label} value={current[item.field]} onChange={set(item.field)} readonly={lockFor(def, readonly, item.field, current, db)} record={current} isNew={isNew} stored={stored} />;
}

function renderGroups(groups, opts) {
  const multiCompany = isMultiCompany(opts.db);
  return (
    <div className="groups">
      {groups.map((g, i) => {
        const title = Array.isArray(g) ? null : g.title;
        const items = Array.isArray(g) ? g : (g.fields ?? []);
        const onlyProperties = items.length > 0 && items.every((item) => typeof item === 'string' && opts.def.fields[item]?.type === 'properties');
        const fullWidth = (!Array.isArray(g) && g.fullWidth) || onlyProperties;
        const rendered = items.map((item) => renderGroupItem(item, { ...opts, titled: Boolean(title), multiCompany }));
        if ((onlyProperties || title) && rendered.every((node) => node === null)) return null;
        return (
          <div key={title ?? i} className={fullWidth ? 'group group-full' : 'group'}>
            {title && <h3 className="group-title">{t(title)}</h3>}
            {rendered}
          </div>
        );
      })}
    </div>
  );
}

function SmartButtons({ db, model, rec, smart }) {
  return (
    <div className="smart-buttons">
      {smart.map((s) => {
        if ((s.app && !appOpen(db, getUser(), s.app)) || (s.when && !s.when(rec, db))) return null;
        if (s.valueField || s.value) {
          const field = s.valueField && model ? models[model]?.fields?.[s.valueField] : null;
          const value = s.value ? s.value(db, rec) : rec[s.valueField];
          const text = field ? display(db, field, value ?? 0, rec) : String(value ?? '');
          const rawLabel = typeof s.label === 'function' ? s.label(rec, db) : s.label;
          const label = t(rawLabel ?? field?.label);
          const target = typeof s.target === 'function' ? s.target(rec, db) : s.target;
          const reactKey = s.id ?? rawLabel ?? s.valueField;
          const inner = <>{text !== '' && <b>{text}</b>}<span>{label}</span></>;
          return target
            ? <a key={reactKey} className="smart" href={`#/${target}`}>{inner}</a>
            : <div key={reactKey} className="smart">{inner}</div>;
        }
        // `key`: match on one of this record's fields (e.g. same customer) instead of its id.
        const value = rec[s.key ?? 'id'];
        const ids = s.ids ? (rec.id == null ? [] : s.ids(db, rec)) : null;
        const recs = ids
          ? (ids.length ? viewRecords(db, s.model).filter((r) => ids.includes(r[s.field])) : [])
          : (value == null ? [] : viewRecords(db, s.model).filter((r) => r[s.field] === value));
        const relParam = ids ? ids.join(',') : value;
        const filterQ = s.filter ? `&filter=${encodeURIComponent(s.filter)}` : '';
        return (
          <a key={s.id ?? s.label} className="smart" href={`#/${s.target}?view=${s.view ?? 'list'}&rel=${s.field}:${relParam}${filterQ}`}>
            <b>{s.sum ? (s.format === 'number' ? aggregate(recs, s.sum).toLocaleString('en-US') : money(aggregate(recs, s.sum))) : recs.length}</b>
            <span>{t(s.label)}</span>
          </a>
        );
      })}
    </div>
  );
}

/** Model-driven widget (def.form.outstandingCredits): lists the posted payments with unapplied credit and applies a chosen one in full. */
function OutstandingCredits({ db, spec, current, onApply }) {
  const rows = spec.list(db, current);
  if (!rows?.length) return null;
  return (
    <section className="outstanding-credits" aria-label={t(spec.title)}>
      <h3>{t(spec.title)}</h3>
      <table className="list">
        <thead><tr>
          {spec.fields.map((f) => <th key={f.name}>{t(f.label)}</th>)}
          <th><span className="sr-only">{t('Actions')}</span></th>
        </tr></thead>
        <tbody>
          {rows.map((row) => {
            const currency = spec.fields.some((f) => f.money) ? (read(db, 'res.currency', row.display_currency_id) ?? companyCurrencyRecord(db, row.company_id ?? 1)) : null;
            return (
              <tr key={row.id}>
                {spec.fields.map((f) => (
                  <td key={f.name} className={f.money ? 'num' : ''}>
                    {f.money ? money(row[f.name] ?? 0, currency?.name ?? null, currency) : String(row[f.name] ?? '')}
                  </td>
                ))}
                <td><button type="button" className="btn sm" onClick={() => onApply(row)}>{t(spec.applyLabel)}</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/** Model-driven payments field rendering with Unreconcile action on eligible rows. */
function PaymentsFieldTable({ db, def, current, spec, onUnreconcile }) {
  const field = def.fields.payments;
  const value = current.payments ?? [];
  const multiCompany = (db.records['res.company'] ?? []).length > 1;
  const cols = (field.columnsFor?.(current, db) ?? Object.entries(field.fields)).filter(([, f]) => !f.hidden && (!f.multiCompanyOnly || multiCompany));
  return (
    <div className="lines-wrap">
      <table className="lines">
        <thead>
          <tr>
            {cols.map(([k, f]) => (
              <th key={k} className={['integer', 'float', 'monetary'].includes(f.type) ? 'num' : ''}>
                {f.hideHeader ? '' : t(f.label)}
              </th>
            ))}
            <th className="o2m-cols-th"><span className="sr-only">{t('Actions')}</span></th>
          </tr>
        </thead>
        <tbody>
          {value.map((l, i) => {
            const cellRec = { ...l, move_type: l.move_type ?? current?.move_type, company_id: l.company_id ?? current?.company_id, currency_id: l.currency_id ?? current?.currency_id };
            const canUnrec = spec?.canUnreconcile ? spec.canUnreconcile(db, current, l) : false;
            return (
              <tr key={l.id ?? i}>
                {cols.map(([k, f]) => {
                  const rawVal = f.compute ? f.compute(cellRec, db, current) : l[k];
                  const cellVal = f.valueFallback && !(rawVal?.length) ? f.valueFallback(l) : rawVal;
                  return (
                    <td key={k} className={['integer', 'float', 'monetary'].includes(f.type) ? 'num' : ''}>
                      {display(db, f, cellVal, cellRec)}
                    </td>
                  );
                })}
                <td>
                  {canUnrec ? (
                    <button type="button" className="btn sm" onClick={() => onUnreconcile(l)}>
                      {t(spec?.unreconcileLabel ?? 'Unreconcile')}
                    </button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Activities({ db, model, id, name }) {
  const [form, setForm] = useState(null);
  const acts = search(db, 'mail.activity').filter((a) => a.res_model === model && a.res_id === id && !a.done);
  const save = () => {
    if (!form.date_deadline) return;
    commit(create(getDb(), 'mail.activity', { ...form, res_model: model, res_id: id, res_name: name }).db);
    setForm(null);
  };
  return (
    <div className="activities">
      {acts.map((a) => {
        const actTypeName = a.activity_type_id ? read(db, 'mail.activity.type', a.activity_type_id)?.name : null;
        return (
          <div key={a.id} className={`activity ${activityState(a)}`}>
            <span className="activity-dot" aria-hidden="true" />
            <div className="grow">
              <b>{actTypeName ? t(actTypeName) : t(ACTIVITY_TYPES.find((x) => x[0] === a.activity_type)?.[1])}</b> {a.summary}
              <div className="muted">{t(activityState(a) === 'overdue' ? 'Overdue' : activityState(a) === 'today' ? 'Today' : 'Planned')} · {a.date_deadline}</div>
            </div>
            <button type="button" className="btn sm" onClick={() => commit(markDone(getDb(), a))}>{t('Mark Done')}</button>
          </div>
        );
      })}
      {form ? (
        <div className="activity-form">
          <select aria-label={t('Activity Type')} value={form.activity_type} onChange={(e) => setForm({ ...form, activity_type: e.target.value })}>
            {ACTIVITY_TYPES.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}
          </select>
          <input aria-label={t('Summary')} placeholder={t('Summary')} value={form.summary} onChange={(e) => setForm({ ...form, summary: e.target.value })} />
          <input aria-label={t('Due Date')} type="date" value={form.date_deadline} onChange={(e) => setForm({ ...form, date_deadline: e.target.value })} />
          <select aria-label={t('Assigned to')} value={form.user_id ?? ''} onChange={(e) => setForm({ ...form, user_id: e.target.value ? Number(e.target.value) : null })}>
            <option value="">—</option>
            {search(db, 'hr.employee').map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
          <div className="row">
            <button type="button" className="btn primary sm" onClick={save}>{t('Schedule')}</button>
            <button type="button" className="btn sm" onClick={() => setForm(null)}>{t('Discard')}</button>
          </div>
        </div>
      ) : (
        <button type="button" className="btn sm" onClick={() => setForm({ activity_type: 'todo', summary: '', date_deadline: today(), user_id: myEmployeeId(db, getUser()) })}>
          🕓 {t('Schedule Activity')}
        </button>
      )}
    </div>
  );
}

function ActionsMenu({ model, rec, backHash, base, query, onAction, isNew, onError, canWrite = true }) {
  const [open, setOpen] = useState(false);
  const run = (fn) => {
    setOpen(false);
    try { fn(); } catch (e) { onError?.(e); }
  };
  const duplicate = () => {
    const res = create(getDb(), model, duplicateValues(model, rec, getDb()));
    commit(res.db);
    location.hash = `${base}/${res.id}${query}`;
  };
  const archived = rec?.active === false;
  return (
    <div className="nav-group actions-menu">
      <button type="button" className="btn sm" aria-expanded={open} aria-label={t('Actions')} onClick={() => setOpen(!open)}>⚙</button>
      {open && (
        <div className="nav-dropdown" role="menu">
          {(models[model].menuActions ?? [])
            .filter((a) => (!a.app || appOpen(getDb(), getUser(), a.app)) && (!a.when || a.when(rec, getDb(), getUser())))
            .map((a) => (
            <button key={a.label} type="button" role="menuitem" onClick={() => run(() => onAction(a))}>{t(a.label)}</button>
          ))}
          {!isNew && canWrite && <button type="button" role="menuitem" disabled={models[model].duplicate === false} onClick={() => run(duplicate)}>{t('Duplicate')}</button>}
          {!isNew && canWrite && <button type="button" role="menuitem" onClick={() => run(() => commit(write(getDb(), model, rec.id, { active: archived })))}>{t(archived ? 'Unarchive' : 'Archive')}</button>}
          {!isNew && canWrite && <button type="button" role="menuitem" className="danger" onClick={() => run(() => {
            if (!confirm(t('Delete {n} record(s)?', { n: 1 }))) return;
            commit(unlink(getDb(), model, [rec.id]));
            location.hash = backHash;
          })}>{t('Delete')}</button>}
        </div>
      )}
    </div>
  );
}

function Chatter({ db, model, id, name }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const messages = messagesOf(db, model, id);
  const send = () => {
    if (!note.trim()) return;
    commit(postNote(getDb(), model, id, note.trim()));
    setNote('');
  };
  return (
    <aside className="chatter" aria-label={t('Chatter')}>
      <Activities db={db} model={model} id={id} name={name} />
      <div className="chatter-compose">
        <textarea value={note} placeholder={t('Log an internal note…')} onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(); }} />
        <div className="row">
          {isServer() && getUser()?.integrations?.ai && (
            <button type="button" className="btn" disabled={busy} onClick={async () => {
              const instruction = prompt(t('What should the AI write?'), t('Summarize this record and suggest the next step.'));
              if (instruction == null) return;
              setBusy(true);
              try {
                const res = await serverAction('/api/ai/draft', { model, id, instruction });
                setNote(res.text ?? '');
              } catch (e) {
                alert(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(false);
              }
            }}>✨ {t(busy ? 'Thinking…' : 'AI Draft')}</button>
          )}
          <button type="button" className="btn primary" onClick={send} disabled={!note.trim()}>{t('Log note')}</button>
        </div>
      </div>
      <ol className="messages">
        {messages.map((m) => (
          <li key={m.id} className={m.kind}>
            <Avatar name={m.author} size={30} />
            <div>
              <div className="msg-meta"><b>{m.author}</b> <time dateTime={m.date}>{new Date(m.date).toLocaleString(dateLocale)}</time></div>
              <div className="msg-body">{m.body}</div>
              {Array.isArray(m.attachments) && m.attachments.length > 0 && (
                <div className="msg-attachments">
                  {m.attachments.map((att, idx) => <span key={`${att.name}-${idx}`} className="tag">{att.name}</span>)}
                </div>
              )}
            </div>
          </li>
        ))}
        {!messages.length && <li className="muted">{t('No messages yet.')}</li>}
      </ol>
    </aside>
  );
}

// A new record the server refused: its values (and the reason) come back to the "new" form instead of being lost.
let refusedNew = null;

export function FormView({ leaf, id, base, params }) {
  const db = useDb();
  const model = leaf.model;
  const def = leaf.form ? { ...models[model], form: { ...models[model].form, ...leaf.form } } : models[model];
  const isNew = id === 'new';
  // A model only administrators may write (its guard refuses every other user) is read-only for them.
  const canWrite = canWriteModel(getUser(), model, { server: isServer() }) && !def.readonly;
  const rec = isNew ? null : read(db, model, Number(id));
  const [restored] = useState(() => {
    const draft = isNew && refusedNew?.base === base ? refusedNew : null;
    if (draft) refusedNew = null;
    return draft;
  });
  const [changes, setChanges] = useState(() => restored?.values ?? {});
  const [error, setError] = useState(() => restored?.error ?? null);
  const [notice, setNotice] = useState(null);
  const [wizard, setWizard] = useState(null);
  const [infoRuleId, setInfoRuleId] = useState(null);
  const [tab, setTab] = useState(0);
  const [initial] = useState(() => (isNew ? newDefaults(db, model, leaf, params, parseRel(db, model, params.get('rel'))) : null));
  useEffect(() => { setNotice(null); }, [model, id]);
  const stageExplicit = useRef(!isNew || Object.hasOwn(restored?.values ?? {}, 'stage_id') || Object.hasOwn(leaf.defaults ?? {}, 'stage_id') || params.has('default_stage_id'));
  const editedFields = useRef(new Set([
    ...(restored ? Object.keys(restored.values ?? {}) : []),
    ...Object.keys(leaf.defaults ?? {}),
    ...[...params].filter(([k]) => k.startsWith('default_') && def.fields[k.slice(8)]).map(([k]) => k.slice(8)),
  ]));
  const revRef = useRef(0);
  const pendingSaveRef = useRef(null);
  const remappedIdsRef = useRef({});

  useEffect(() => {
    const onRemap = (e) => {
      const map = e.detail?.[model];
      if (map) Object.assign(remappedIdsRef.current, map);
    };
    window.addEventListener('mizan:remapped', onRemap);
    return () => window.removeEventListener('mizan:remapped', onRemap);
  }, [model]);

  const view = params.get('view') ?? '';
  const relRaw = params.get('rel');
  // The list's filter selection (ActionView `filterQ`) comes back with the breadcrumb, Save, New and the pager.
  const filterQuery = params.getAll('filter').map((id) => `&filter=${encodeURIComponent(id)}`).join('');
  const query = `?view=${view}${relRaw ? `&rel=${relRaw}` : ''}${filterQuery}`;
  const backHash = `${base}${query}`;

  // A record outside this menu's domain (e.g. a journal entry id under Invoices) is not shown under the wrong breadcrumb.
  if (!isNew && (!rec || (leaf.domain && !leaf.domain(rec, db)))) {
    return <main className="form-page"><p className="empty">{t('Record not found.')} <a href={backHash}>{t('Back to')} {t(leaf.label)}</a></p></main>;
  }

  const stored = isNew ? null : rec;
  const values = { ...(isNew ? initial : rec), ...changes };
  const current = withComputed(model, def.form.prepare?.(values, db) ?? values, db);
  const dirty = Object.keys(changes).length > 0;
  const set = (k) => (v) => {
    if (k === 'stage_id') stageExplicit.current = true;
    editedFields.current.add(k);
    setChanges((c) => changeFormValue(model, isNew ? initial : rec, c, k, v, getDb(), stageExplicit.current, editedFields.current));
    setError(null);
  };
  const fail = (e) => setError(e instanceof Error ? t(e.message) : t('Could not save'));

  /**
   * Persist pending changes (+ extra vals). Returns the record id, or null on validation error. The save is shown
   * at once; if the server then refuses it, the typed values come back and its reason is shown on the form.
   */
  const save = (extra = {}) => {
    if (!canWrite) {
      fail(new Error(t(def.adminOnlyMessage ?? 'Only administrators can change these records')));
      return null;
    }
    try {
      const curRev = ++revRef.current;
      if (isNew) {
        const values = { ...changes, ...extra };
        const res = saveFormRecord(getDb(), model, null, { ...current, ...extra });
        const expectedHash = `${base}/${res.id}${query}`;
        const commitPromise = commit(res.db, { quiet: true });
        pendingSaveRef.current = { id: res.id, promise: commitPromise };
        commitPromise.then((r) => {
          if (pendingSaveRef.current?.promise === commitPromise) {
            pendingSaveRef.current = null;
          }
          if (r.ok || curRev !== revRef.current) return;
          if (location.hash === expectedHash) {
            refusedNew = { base, values, error: r.error };
            location.hash = `${base}/new${query}`;
          }
        });
        setChanges({});
        location.hash = `${base}/${res.id}${query}`;
        return res.id;
      }
      const vals = { ...changes, ...extra };
      if (Object.keys(vals).length) {
        const commitPromise = commit(saveFormRecord(getDb(), model, rec.id, vals).db, { quiet: true });
        pendingSaveRef.current = { id: rec.id, promise: commitPromise };
        commitPromise.then((r) => {
          if (pendingSaveRef.current?.promise === commitPromise) {
            pendingSaveRef.current = null;
          }
          if (r.ok || curRev !== revRef.current) return;
          setChanges((c) => ({ ...vals, ...c }));
          setError(r.error);
        });
      }
      setChanges({});
      return rec.id;
    } catch (e) {
      fail(e);
      return null;
    }
  };
  const leave = (hash) => { if (!dirty || save() != null) location.hash = hash; };

  const runButton = async (b) => {
    setNotice(null);
    // Buttons that need input open an in-app dialog; the button runs with what was entered.
    if (!b.prompt) {
      const spec = b.wizard?.(getDb(), current, { defaults: leaf?.defaults ?? {} });
      if (spec) {
        // A step the server runs as an operation sends it what the dialog asked for.
        const { endpoint, live } = sendTarget(b);
        setWizard({ b, spec, error: null, ...(live && endpoint.startsWith('/api/op/') ? { live: (values) => {
          const savedId = save();
          if (savedId == null) return;
          serverAction(endpoint, { model, id: savedId, ...values })
            .then((res) => { setError(null); if (res?.message) alert(t(res.message)); if (res?.go) location.hash = res.go; }, (e) => fail(e));
        } } : {}) });
        return;
      }
    }
    // Without the integration the button only records the send: say so, ask first and leave a trace.
    const { endpoint, live, channel } = sendTarget(b);
    if (channel && !confirmUnconfiguredSend(channel)) return;
    const noteUnsent = (id) => { if (channel) commit(postUnsentNote(getDb(), model, id, channel)); };
    if (live) {
      if (b.prompt) {
        // With a wizard the amount is asked in the in-app dialog and sent as the same text the prompt would have.
        const spec = b.wizard?.(getDb(), current, { defaults: leaf?.defaults ?? {} });
        if (spec) {
          setWizard({
            b, spec, error: null,
            live: (values) => {
              const savedId = save();
              if (savedId == null) return;
              serverAction(endpoint, { model, id: savedId, text: String(values[spec.fields[0].name] ?? '').trim() })
                .then((res) => { setError(null); if (res?.message) alert(t(res.message)); if (res?.go) location.hash = res.go; }, (e) => fail(e));
            },
          });
          return;
        }
        const savedId = save();
        if (savedId == null) return;
        const text = prompt(t(b.prompt), b.promptDefault?.(read(getDb(), model, savedId)) ?? '');
        if (text != null && text.trim()) {
          serverAction(endpoint, { model, id: savedId, text })
            .then((res) => { setError(null); if (res?.message) alert(t(res.message)); if (res?.go) location.hash = res.go; }, (e) => fail(e));
        }
        return;
      }
      const savedId = save();
      if (savedId == null) return;
      const send = (extra = {}) => serverAction(endpoint, { model, id: savedId, ...extra })
        .then((res) => { setError(null); if (res?.message) alert(t(res.message)); if (res?.go) location.hash = res.go; }, (e) => fail(e));
      if (!b.upload) { send(); return; }
      const input = Object.assign(document.createElement('input'), { type: 'file', accept: b.upload });
      input.onchange = () => {
        const f = input.files[0];
        if (!f) return;
        const reader = new FileReader();
        reader.onload = () => send({ file: { name: f.name, type: f.type, data: String(reader.result).split(',')[1] } });
        reader.readAsDataURL(f);
      };
      input.click();
      return;
    }
    if (b.upload) { fail(new Error(t('This needs the server with AI enabled'))); return; }
    if (!b.run) {
      const id = save(b.vals);
      if (id != null) noteUnsent(id);
      if (id != null && b.vals.active === false) location.hash = backHash;
      return;
    }
    const answers = [];
    for (const q of b.ask ?? []) {
      const text = prompt(t(q.label), q.default?.(current) ?? '');
      if (text == null) return;
      answers.push(q.type === 'number' ? Number(text) : text.trim());
    }
    const savedId = save();
    if (savedId == null) return;
    // A save still syncing may renumber the record; wait for it so the button acts on the stored id.
    if (pendingSaveRef.current) {
      const r = await pendingSaveRef.current.promise;
      if (r && !r.ok) {
        setError(r.error || t('Could not save'));
        return;
      }
    }
    const finalId = remappedIdsRef.current[savedId] ?? savedId;
    const finalRec = read(getDb(), model, finalId);
    if (!finalRec) {
      setError(t('Record not found.'));
      return;
    }
    try {
      if (b.posts && isServer()) {
        const out = await serverAction('/api/button', { model, id: finalId, label: b.label });
        if (out.go) location.hash = out.go;
        return;
      }
      const res = b.run(getDb(), finalRec, answers);
      const deleted = Boolean(res?.db && !read(res.db, model, finalId));
      if (deleted && res?.notice && !res?.go) setPendingNotice(base, res.notice);
      if (res?.db) {
        const saving = commit(res.db);
        // The list must not announce an order that the server refused.
        if (deleted) saving.then((r) => { if (!r.ok) setPendingNotice(base, null); });
      }
      if (!deleted) noteUnsent(finalId);
      if (res?.infoRuleId != null) { setInfoRuleId(res.infoRuleId); return; }
      if (res?.message) alert(res.message);
      if (res?.downloads) triggerFileDownload(res.downloads);
      else if (res?.download) triggerFileDownload(res.download);
      if (res?.go) { location.hash = res.go; return; }
      if (deleted) { location.hash = backHash; return; }
      if (res?.notice) setNotice(res.notice);
    } catch (e) {
      fail(e);
    }
  };
  const confirmWizard = async (values) => {
    if (wizard.live) { setWizard(null); wizard.live(values); return; }
    setNotice(null);
    try {
      const b = wizard.b;
      const shouldEmail = shouldSendEmail(b, wizard.spec, values);
      const { endpoint, live, channel } = sendTarget(b);

      if (shouldEmail && channel && !confirmUnconfiguredSend(channel)) return;

      const savedId = wizard.id ?? save();
      if (savedId == null) return;
      const res = wizard.b.run(
        getDb(),
        read(getDb(), model, savedId),
        shouldEmail && live ? { ...values, live: true } : values,
        { defaults: leaf?.defaults ?? {} },
      );
      const deleted = Boolean(res?.db && !read(res.db, model, savedId));
      const saved = await commit(res.db, { quiet: true });
      if (!saved.ok) throw new Error(saved.error || 'Could not save changes');
      if (deleted && res?.notice && !res?.go) setPendingNotice(base, res.notice);

      if (!deleted && shouldEmail && (!res?.emailIds || res.emailIds.includes(savedId))) {
        if (live) {
          try {
            const emailPayload = res?.emailPayloads?.[savedId];
            const out = await serverAction(endpoint, { model, id: savedId, ...(emailPayload ? { send: emailPayload } : {}) });
            if (out?.ok === false) throw new Error(out.error ?? t('Could not save changes'));
            setWizard(null);
            setError(null);
            if (out?.message) alert(t(out.message));
            if (out?.downloads || out?.download || res.downloads || res.download) triggerFileDownload(out?.downloads ?? out?.download ?? res.downloads ?? res.download);
            if (out?.go) location.hash = out.go;
            else if (res.go) location.hash = res.go;
            return;
          } catch (e) {
            setWizard(null);
            setError(classifySendError(e).message);
            return;
          }
        } else if (channel) {
          const noted = await commit(postUnsentNote(getDb(), model, savedId, channel), { quiet: true });
          if (!noted.ok) throw new Error(noted.error || 'Could not save changes');
        }
      }

      setWizard(null);
      setError(null);

      if (res.message) alert(res.message);
      if (res.downloads) triggerFileDownload(res.downloads);
      else if (res.download) triggerFileDownload(res.download);
      if (res.go) { location.hash = res.go; return; }
      if (res?.db && !read(res.db, model, savedId)) { location.hash = backHash; return; }
      if (res?.notice) setNotice(res.notice);
    } catch (e) {
      setWizard((w) => ({ ...w, error: t(e.message) }));
    }
  };

  const ids = actionRecords(db, leaf, parseRel(db, model, relRaw)).map((r) => r.id);
  const idx = rec ? ids.indexOf(rec.id) : -1;
  const pageTo = (step) => leave(`${base}/${ids[(idx + step + ids.length) % ids.length]}${query}`);

  const resolve = (v) => (typeof v === 'function' ? v(current, db, { leaf, isNew }) : v);
  const statusKey = resolve(def.form.statusbarFor ?? def.form.statusbar);
  const statusField = statusKey && def.fields[statusKey];
  const buttons = [...(def.form.buttons ?? []), ...(current.id ? def.form.ruleButtons?.(getDb(), current.id) ?? [] : [])].filter((b) => (!b.admin || !isServer() || getUser()?.isAdmin) && (!b.app || appOpen(getDb(), getUser(), b.app)) && (!b.when || b.when(current, getDb(), getUser())) && (!b.visible || b.visible(current, getDb(), getUser())));
  const ribbon = current.active === false ? 'Archived' : def.form.ribbon?.(current, db);
  const titleField = def.fields[def.form.title];
  const tabs = resolve(def.form.tabs)?.filter((tb) => !tb.when || tb.when(current, db));
  const groups = resolve(def.form.groups) ?? def.form.groups ?? [];
  // A non-blocking warning shown above the form, such as an exceeded credit limit.
  const warning = def.form.warning?.(current, db) ?? null;
  const warnings = def.form.warnings?.(current, db) ?? [];
  const banner = def.form.banner?.(current, db) ?? null;
  const footer = [].concat(resolve(def.form.footer) ?? []);
  const locked = (!isNew && !!def.form.lockedWhen?.(current, db)) || !canWrite;
  // A readonly sequence title still holding the '/' placeholder reads as Draft in the breadcrumb and the heading alike.
  const displayTitle = (titleField?.readonly || titleField?.compute) && current[def.form.title] === '/' ? t('Draft') : current[def.form.title];

  const visibleMenuActions = (models[model].menuActions ?? []).filter((a) => (!a.app || appOpen(db, getUser(), a.app)) && (!a.when || a.when(isNew ? current : rec, db, getUser())));

  return (
    <main className="form-page">
      <div className="control-panel">
        <div className="cp-left">
          {canWrite && <button type="button" className="btn" onClick={() => leave(`${base}/new${query}`)}>{t('New')}</button>}
          <nav className="breadcrumb" aria-label={t('Breadcrumb')}>
            <a href={backHash} onClick={(e) => { e.preventDefault(); leave(backHash); }}>{t(leaf.label)}</a>
            <span>{isNew ? t('New') : displayTitle}</span>
          </nav>
          {(canWrite || visibleMenuActions.length > 0) && (!isNew || visibleMenuActions.length > 0) && <ActionsMenu model={model} rec={isNew ? current : rec} backHash={backHash} base={base} query={query} onAction={runButton} isNew={isNew} onError={fail} canWrite={canWrite} />}
          {!isNew && isServer() && (model === 'sale.order' || (model === 'account.move' && ['out_invoice', 'out_refund'].includes(current.move_type))) && <PortalLink key={`${model}:${rec.id}`} model={model} id={rec.id} />}
          {dirty && (
            <span className="dirty">
              <button type="button" className="btn primary sm" onClick={() => save()}>{t('Save')}</button>
              <button type="button" className="btn sm" onClick={() => { revRef.current++; setChanges({}); setError(null); if (isNew) location.hash = backHash; }}>{t('Discard')}</button>
            </span>
          )}
        </div>
        <div className="cp-right">
          {idx >= 0 && (
            <div className="pager">
              <span>{idx + 1} / {ids.length}</span>
              <PagerButtons prevLabel={t('Previous record')} nextLabel={t('Next record')} onPrev={() => pageTo(-1)} onNext={() => pageTo(1)} />
            </div>
          )}
        </div>
      </div>

      <div className="form-layout">
        <div className="form-main">
          {(buttons.length > 0 || statusField) && (
            <div className="form-header">
              <div className="row">
                {buttons.map((b) => {
                  const isPrimary = typeof b.primary === 'function' ? b.primary(current, getDb()) : Boolean(b.primary);
                  return (
                    <button key={b.label} type="button" className={`btn ${isPrimary ? 'primary' : ''}`} onClick={() => runButton(b)}>{t(b.label)}</button>
                  );
                })}
              </div>
              {statusField && (() => {
                const rawOptions = statusField.type === 'selection'
                  ? (statusField.options ?? [])
                  : (statusField.type === 'many2one' && statusField.relation
                    ? (() => {
                        let relRecs = [...(db.records[statusField.relation] ?? [])];
                        if (model === 'crm.lead' && current.team_id) {
                          relRecs = relRecs.filter((s) => !s.team_ids?.length || s.team_ids.includes(current.team_id));
                        } else if (model === 'project.task' && current.project_id) {
                          relRecs = relRecs.filter((s) => !s.project_ids?.length || s.project_ids.includes(current.project_id));
                        }
                        return relRecs
                          .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id - b.id)
                          .map((s) => [s.id, s.name]);
                      })()
                    : []);
                return (
                  <ol className="statusbar" aria-label={t(statusField.label)}>
                    {rawOptions
                      .filter(([k]) => !(def.form.statusbarHide ?? []).includes(k) || current[statusKey] === k)
                      .map(([k, label]) => (
                        <li key={k}>
                          <button type="button" aria-current={current[statusKey] === k ? 'step' : undefined}
                            disabled={!def.form.statusbarClickable || !canWrite}
                            onClick={() => save({ [statusKey]: k })}>{t(label)}</button>
                        </li>
                      ))}
                  </ol>
                );
              })()}
            </div>
          )}

          {error && <div className="alert" role="alert">{error}</div>}
          <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
          {!canWrite && def.adminOnly && <div className="alert" role="status">{t(def.adminOnlyMessage ?? 'Only administrators can change these records')}</div>}
          {warning && <div className="alert alert-warning" role="status">{warning}</div>}
          {warnings.map((w, i) => {
            const level = w.level ?? 'warning';
            return (
              <div key={w.key ?? i} className={`alert alert-${level}`} role="alert" data-warning={w.key}>
                <span>{w.message}</span>
                {w.action_text && w.go && (
                  <> <a className="alert-action" href={w.go}>{t(w.action_text)}</a></>
                )}
              </div>
            );
          })}
          {banner && <div className="alert alert-info" role="status">{t(banner)}</div>}
          <SimulatedNote text={def.simulated} />
          {wizard && <Wizard db={db} spec={wizard.spec} error={wizard.error} onConfirm={confirmWizard} onCancel={() => setWizard(null)} />}
          {infoRuleId != null && <ReplenishmentInfo db={db} ruleId={infoRuleId} commit={commit} onClose={() => setInfoRuleId(null)} />}

          <section className="sheet">
            {ribbon && <div className={`ribbon ribbon-${ribbon.toLowerCase().replace(/\s+/g, '-')}`}>{t(ribbon)}</div>}
            {!isNew && def.form.smart && <SmartButtons db={db} model={model} rec={current} smart={def.form.smart} />}
            {def.form.subtitle && <div className="subtitle">{t(def.form.subtitle(current, db))}</div>}
            {!def.form.hideTitle && <div className="title-field">
              {def.form.titleLabel && <label className="title-label" htmlFor={`f-${def.form.title}`}>{t(typeof def.form.titleLabel === 'string' ? def.form.titleLabel : titleField.label)}</label>}
              {Array.isArray(def.form.titleFields)
                ? <div className="field-pair">{def.form.titleFields.map((f) => {
                    const fd = def.fields[f];
                    const hasImplicitPlaceholder = model === 'account.account'
                      && f === 'code'
                      && fd.placeholderField
                      && !explicitAccountCode(db, current, activeDbCompanyId(db))
                      && Object.keys(current.code_by_company ?? {}).length > 0
                      && (!Object.hasOwn(changes, 'code') || !changes.code);
                    const fieldValue = hasImplicitPlaceholder ? '' : current[f];
                    const fieldPlaceholder = hasImplicitPlaceholder && current[fd.placeholderField]
                      ? current[fd.placeholderField]
                      : t(fd.placeholder ?? fd.label);
                    return <FieldInput key={f} db={db} model={model} fieldName={f} field={fd} value={fieldValue} onChange={set(f)} id={`f-${f}`} readonly={locked || fieldReadonly(fd, current, db, { isNew, stored }) || isFieldAdminLocked(fd)} record={current} label={t(fd.label)} placeholder={fieldPlaceholder} isNew={isNew} stored={stored} />;
                  })}</div>
                : titleField.readonly || titleField.compute
                  ? <h2>{isNew ? t('Draft') : displayTitle}</h2>
                  : <input id={`f-${def.form.title}`} aria-label={t(titleField.label)} placeholder={t(titleField.placeholder ?? titleField.label)} readOnly={locked}
                      value={current[def.form.title] ?? ''} onChange={(e) => { if (!locked) set(def.form.title)(e.target.value); }} />}
            </div>}
            {renderGroups(groups, {
              db,
              model,
              def,
              current,
              set,
              readonly: locked,
              isNew,
              stored,
              readableModels: (() => {
                const u = getUser();
                return u && !u.isAdmin && Array.isArray(u.apps) && u.apps.length ? modelsForApps(u.apps) : null;
              })(),
              canEditParentFor: (field) => {
                if (field?.type !== 'properties') return false;
                const parentModel = def.fields[field.definition_record]?.relation;
                return Boolean(parentModel && canEditPropertyDefinitions(getUser(), parentModel, { server: isServer() }));
              },
              onSaveDefinitionsFor: (propFieldName, field) => {
                if (field?.type !== 'properties') return null;
                const parentModel = def.fields[field.definition_record]?.relation;
                if (!parentModel) return null;
                return async (parentRec, defField, nextDefs, baseDefs) => {
                  const currentDb = getDb();
                  const latestParent = read(currentDb, parentModel, parentRec.id);
                  if (!latestParent) {
                    return { ok: false, error: t('Record no longer exists; reload and try again.') };
                  }
                  if (JSON.stringify(latestParent[defField] ?? null) !== JSON.stringify(baseDefs ?? null)) {
                    return { ok: false, error: t('Properties definition was modified by another user; reopen the editor to see the latest changes.') };
                  }
                  let nextDb;
                  try {
                    nextDb = write(currentDb, parentModel, parentRec.id, { [defField]: nextDefs });
                  } catch (e) {
                    return { ok: false, error: e instanceof Error ? t(e.message) : t('Could not save') };
                  }
                  const res = await commit(nextDb, { quiet: true });
                  if (res && !res.ok) {
                    return { ok: false, error: res.error || t('Could not save') };
                  }
                  setChanges((c) => {
                    if (!Object.hasOwn(c, propFieldName)) return c;
                    return { ...c, [propFieldName]: prunePropertyValues(nextDefs, c[propFieldName]) };
                  });
                  setError(null);
                  return { ok: true };
                };
              },
            })}
            {def.form.outstandingCredits && !isNew && (
              <OutstandingCredits
                db={db}
                spec={def.form.outstandingCredits}
                current={current}
                onApply={(row) => {
                  const savedId = current.id && !dirty ? current.id : save();
                  if (savedId == null) return;
                  try {
                    const res = def.form.outstandingCredits.apply(getDb(), read(getDb(), model, savedId), row.id);
                    commit(res.db);
                    setError(null);
                  } catch (e) { fail(e); }
                }}
              />
            )}
            {tabs?.length > 0 && (
              <>
                <div className="tabs" role="tablist">
                  {tabs.map((tb, i) => (
                    <button key={tb.label} type="button" role="tab" aria-selected={tab === i} onClick={() => setTab(i)}>{t(tb.label)}</button>
                  ))}
                </div>
                <div className="tab-panel" role="tabpanel">
                  {(() => {
                    const activeTab = tabs[tab] ?? tabs[0];
                    const tabReadonly = locked || activeTab.readonly;
                    const renderTabField = (f, placeholder) => {
                      if (f === 'payments' && activeTab.widget && def.form[activeTab.widget]) {
                        return (
                          <PaymentsFieldTable
                            key={f}
                            db={db}
                            def={def}
                            current={current}
                            spec={def.form[activeTab.widget]}
                            onUnreconcile={(row) => {
                              const savedId = current.id && !dirty ? current.id : save();
                              if (savedId == null) return;
                              try {
                                const res = def.form[activeTab.widget].unreconcile(getDb(), read(getDb(), model, savedId), row);
                                commit(res.db);
                                setError(null);
                              } catch (e) { fail(e); }
                            }}
                          />
                        );
                      }
                      // A tab field the model unlocks stays editable on a locked record, as header fields do.
                      const tabReadonly = lockFor(def, locked, f, current, db) || activeTab.readonly;
                      const resolvedPlaceholder = placeholder ?? (def.fields[f].placeholder ? t(def.fields[f].placeholder) : undefined);
                      return (['one2many', 'text', 'html'].includes(def.fields[f].type) && !def.fields[f].showLabel
                        ? (
                          <FieldInput key={f} db={db} model={model} fieldName={f} field={def.fields[f]} value={current[f]} onChange={set(f)} id={`f-${f}`} record={current} label={t(def.fields[f].label)}
                            placeholder={resolvedPlaceholder} readonly={tabFieldReadonly(tabReadonly, def.fields[f], current, db, { isNew, stored })} isNew={isNew} stored={stored} />
                        )
                        // Plain fields in a tab get a label, like fields in the header groups.
                        : <Field key={f} db={db} model={model} name={f} value={current[f]} onChange={set(f)} readonly={tabReadonly} record={current} isNew={isNew} stored={stored} readableModels={(() => { const u = getUser(); return u && !u.isAdmin && Array.isArray(u.apps) && u.apps.length ? modelsForApps(u.apps) : null; })()} />);
                    };
                    return (
                      <>
                        {model === 'account.return' && activeTab.label === 'Tax Report' ? (
                          (!current.date_from || !current.date_to) ? (
                            <p className="muted empty-state">{t('Set start and end dates to view the tax report.')}</p>
                          ) : (
                            <TaxReportTable
                              db={db}
                              returnRecord={current}
                              period={{
                                from: current.date_from,
                                to: current.date_to,
                                company_id: current.company_id,
                                tax_unit_id: current.tax_unit_id && (read(db, 'account.tax.unit', current.tax_unit_id)?.company_ids ?? []).includes(current.company_id ?? 1)
                                  ? current.tax_unit_id
                                  : null,
                              }}
                            />
                          )
                        ) : model === 'account.return' && activeTab.label === 'Checks' && !isAuditReturnForm(current, db, { isNew, leaf }) ? (
                          <ReturnChecksPanel
                            checks={current.checks ?? []}
                            readonly={tabReadonly}
                            canSupervise={(!isServer() || Boolean(getUser())) && isAccountingManager(getUser())}
                            onApprove={(idx, nextStatus) => {
                              if (!current.id) {
                                const nextChecks = (current.checks ?? []).map((c, i) => (i === idx ? { ...c, review_status: nextStatus } : c));
                                set('checks')(nextChecks);
                                return;
                              }
                              const savedId = current.id && !dirty ? current.id : save();
                              if (savedId == null) return;
                              try {
                                const user = getUser();
                                const ctx = user ? { isAdmin: Boolean(user.isAdmin), login: user.login } : undefined;
                                const nextDb = setReturnCheckReviewStatus(getDb(), savedId, idx, nextStatus, ctx);
                                commit(nextDb);
                                setError(null);
                              } catch (e) { fail(e); }
                            }}
                          />
                        ) : (
                          <>
                            {activeTab.help && <p className="field-help">{t(activeTab.help)}</p>}
                            {(activeTab.fields ?? []).map((f) => renderTabField(f))}
                            {activeTab.groups && renderGroups(activeTab.groups, { db, model, def, current, set, readonly: tabReadonly, isNew, stored })}
                          </>
                        )}
                        {(activeTab.aside?.length > 0 || (footer.length > 0 && tab === 0)) && (
                          <div className="tab-footer">
                            {activeTab.aside?.length > 0 && (
                              <div className="tab-aside">
                                {activeTab.aside.map((f) => renderTabField(f, t(def.fields[f].label)))}
                              </div>
                            )}
                            {footer.length > 0 && tab === 0 && (
                              <dl className="totals">
                                {(() => {
                                  const taxTotals = model === 'account.move' && footer.includes('amount_tax') ? invoiceTaxTotals(db, current) : null;
                                  if (!taxTotals) {
                                    return footer.map((f) => (
                                      <div key={f} className={f === 'amount_total' ? 'grand' : ''}>
                                        <dt>{t(def.fields[f].label)}</dt>
                                        <dd>{display(db, def.fields[f], current[f], current) || money(0, currencyCode(db, current))}</dd>
                                      </div>
                                    ));
                                  }
                                  const fmt = (val) => display(db, def.fields.amount_untaxed, val, current) || money(0, currencyCode(db, current));
                                  const hasTaxGroups = taxTotals.subtotals.some((s) => s.groups.length > 0);
                                  return (
                                    <>
                                      {taxTotals.subtotals.map((sub, si) => (
                                        <Fragment key={`sub-${si}`}>
                                          <div>
                                            <dt>{t(sub.name)}</dt>
                                            <dd>{fmt(sub.amount)}</dd>
                                          </div>
                                          {sub.groups.map((g) => (
                                            <div key={`grp-${g.tax_group_id ?? 'none'}`}>
                                              <dt>{g.tax_group_id ? g.name : t(g.name)}</dt>
                                              <dd>{fmt(g.amount)}</dd>
                                            </div>
                                          ))}
                                        </Fragment>
                                      ))}
                                      {!hasTaxGroups && (
                                        <div>
                                          <dt>{t(def.fields.amount_tax.label)}</dt>
                                          <dd>{display(db, def.fields.amount_tax, current.amount_tax, current) || money(0, currencyCode(db, current))}</dd>
                                        </div>
                                      )}
                                      {taxTotals.rounding_amount !== 0 && (
                                        <div>
                                          <dt>{t('Cash Rounding')}</dt>
                                          <dd>{fmt(taxTotals.rounding_amount)}</dd>
                                        </div>
                                      )}
                                      {footer.filter((f) => !['amount_untaxed', 'amount_tax'].includes(f)).map((f) => (
                                        <div key={f} className={f === 'amount_total' ? 'grand' : ''}>
                                          <dt>{t(def.fields[f].label)}</dt>
                                          <dd>{display(db, def.fields[f], f === 'amount_total' ? taxTotals.total : current[f], current) || money(0, currencyCode(db, current))}</dd>
                                        </div>
                                      ))}
                                    </>
                                  );
                                })()}
                              </dl>
                            )}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
              </>
            )}
          </section>
          {!isNew && <RecordAnalysis db={db} model={model} rec={current} />}
        </div>
        {def.form.chatter && !isNew && <Chatter db={db} model={model} id={rec.id} name={rec[def.form.title]} />}
      </div>
    </main>
  );
}
