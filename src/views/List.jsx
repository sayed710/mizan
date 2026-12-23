import { useState } from 'react';
import { models } from '../models/index.js';
import { aggregate, groupRecords, read, write, writeMany } from '../orm.js';
import { t } from '../i18n.js';
import { display, FieldInput, isNumeric, money, OptionalColsMenu, Tag, useOptionalColumns, Avatar } from '../ui.jsx';
import { commit, companiesOf, getDb } from '../store.js';
import { companySum, unratedCount } from '../models/money.js';
import { PAGE_SIZE } from './paging.js';
import { today } from '../models/common.js';
import { activeDbCompanyId, explicitAccountCode } from '../models/account-company.js';
import { RateNote } from './RateNote.jsx';

const fieldValue = (db, field, f, r, cache = null) => {
  if (!field?.compute) {
    return field?.valueFallback && !r[f]?.length ? field.valueFallback(r, db) : r[f];
  }
  if (!cache || !r || typeof r !== 'object') return field.compute(r, db);
  let perRecord = cache.get(r);
  if (!perRecord) {
    perRecord = new Map();
    cache.set(r, perRecord);
  }
  if (perRecord.has(f)) return perRecord.get(f);
  const val = field.compute(r, db);
  perRecord.set(f, val);
  return val;
};

function sortRecords(db, fields, records, sort, cache = new WeakMap()) {
  if (!sort) return records;
  const [f, dir] = sort;
  const field = fields[f];
  const items = records.map((r) => {
    const val = fieldValue(db, field, f, r, cache);
    let cachedText;
    return {
      r,
      val,
      text: () => (cachedText ??= field?.type === 'date' ? String(val ?? '') : display(db, field, val, r)),
    };
  });
  return items.sort((a, b) => {
    const c = typeof a.val === 'number' && typeof b.val === 'number'
      ? a.val - b.val
      : a.text().localeCompare(b.text());
    return c * dir;
  }).map((item) => item.r);
}

/** Build sequence update map when moving `fromId` to the position of `toId` in `records`. */
export function reorderSequenceUpdates(records, fromId, toId, field = 'sequence') {
  const fromIdx = records.findIndex((r) => r.id === fromId);
  const toIdx = records.findIndex((r) => r.id === toId);
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return new Map();
  const next = [...records];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return new Map(next.map((r, idx) => [r.id, { [field]: (idx + 1) * 10 }]));
}

export const colLabel = (fields, f, listLabels) => t(listLabels?.[f] ?? fields[f].label);

const resolveListFields = (fields, listFields, db = null) => {
  const base = listFields ? { ...fields } : fields;
  if (listFields) {
    for (const [k, v] of Object.entries(listFields)) base[k] = { ...base[k], ...v };
  }
  if (!db) return base;
  const resolved = { ...base };
  for (const [k, f] of Object.entries(resolved)) {
    if (typeof f?.optional === 'function') resolved[k] = { ...f, optional: f.optional(db) };
  }
  return resolved;
};

/** Compute the ordered visible columns for a list view given company count and optional toggles. */
export function visibleListColumns(def, db, optionalState = {}, { list = null, optionalList = null, listFields = null, records = null } = {}) {
  const fields = resolveListFields(def.fields, listFields, db);
  const isVisible = (f, defaultVisible) => optionalState[f] ?? defaultVisible;
  const multiCompany = companiesOf(db).length > 1;
  const baseCols = (list ?? def.list).filter((f) => (!fields[f]?.multiCompanyOnly || multiCompany) && !fields[f]?.hideColumnWhen?.(db, records));
  // A screen may add its own optional columns (hidden by default) beside the model's optional fields.
  const extra = (optionalList ?? def.optionalList ?? []).filter((f) => !baseCols.includes(f)).map((f) => [f, { ...fields[f], optional: 'hide' }]);
  const optionalCols = [
    ...baseCols.filter((f) => fields[f]?.optional === 'show' || fields[f]?.optional === 'hide').map((f) => [f, fields[f]]),
    ...extra,
  ];
  const cols = [
    ...baseCols.filter((f) => !fields[f]?.optional || isVisible(f, fields[f].optional !== 'hide')),
    ...extra.filter(([f]) => isVisible(f, false)).map(([f]) => f),
  ];
  return { cols, optionalCols };
}

const badgeClass = (map, value) => (map ? (map[value] ? `badge badge-${map[value]}` : 'badge') : null);
/** A field coloured by record (`field.tone`) shows a badge only where it has a colour. */
const toneClass = (tone) => (tone ? `badge badge-${tone}` : null);

// Footer sums use the active company's reporting currency for monetary fields; `sum: false` opts a field out (running balances).
// `consolidated` fields already hold every row in one reporting currency (their `currencyField`): they are added
// as they are, with the model's own aggregation (an unavailable group shows a dash), never converted again.
const Totals = ({ db, model, cols, fields, records }) =>
  cols.map((f) => {
    const monetary = fields[f].type === 'monetary' && fields[f].sum !== false;
    if (monetary && fields[f].consolidated) {
      const value = aggregate(records, f, model);
      const currency = fields[f].currencyField ? read(db, 'res.currency', records.find((r) => r[fields[f].currencyField] != null)?.[fields[f].currencyField]) : null;
      return <td key={f} className="num">{value == null ? '—' : money(value, currency?.name ?? null, currency ?? null)}</td>;
    }
    const companyBooked = fields[f].currency === 'company';
    const unrated = monetary ? unratedCount(db, records, undefined, { field: f, companyBooked }) : 0;
    return (
      <td key={f} className="num" title={unrated ? t('Excludes {n} documents in a currency with no exchange rate', { n: unrated }) : undefined}>
        {monetary ? <>{money(companySum(db, records, f, undefined, { companyBooked }))} <RateNote count={unrated} /></> : ''}
      </td>
    );
  });

export function List({ db, model, records, open, selected, setSelected, groupBy, page, list = null, optionalList = null, listFields = null, listDecoration = null, optionalStorageKey = null, listLabels = null, emptyHelp = null, selectable = true }) {
  const def = models[model];
  const fields = resolveListFields(def.fields, listFields, db);
  const [optionalState, , toggleCol] = useOptionalColumns(optionalStorageKey ?? `mizan-list-cols:${model}`);
  const { cols, optionalCols } = visibleListColumns(def, db, optionalState, { list, optionalList, listFields, records });
  const handleField = cols.find((f) => fields[f]?.widget === 'handle');
  const [sort, setSort] = useState(null);
  const [dragId, setDragId] = useState(null);
  const [expanded, setExpanded] = useState(() => new Set());
  const [shown, setShown] = useState(() => ({}));
  const canDrag = Boolean(handleField) && !sort && !groupBy.length;
  const totalCols = cols.length + Number(selectable) + (optionalCols.length > 0 ? 1 : 0);
  const fieldCache = new WeakMap();
  // Ungrouped lists render one page (sorted across all records first); grouped lists cap each open group.
  const pageRecords = groupBy.length || !page ? null : sortRecords(db, fields, records, sort, fieldCache).slice(page.start, page.end);
  const visible = pageRecords ?? records;
  const allOn = selectable && visible.length > 0 && visible.every((r) => selected.has(r.id));
  const toggleRow = (id) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelected(next);
  };
  const dropRow = (targetId) => {
    if (!canDrag || dragId == null || dragId === targetId) return;
    // Renumber the whole stored list in its displayed order, not just the filtered rows, so hidden records keep their place.
    const current = getDb();
    const bySequence = (a, b) => (Number(a[handleField]) || 0) - (Number(b[handleField]) || 0) || a.id - b.id;
    const all = [...(current.records[model] ?? [])].sort(models[model].sort ?? bySequence);
    setDragId(null);
    const dragged = all.find((r) => r.id === dragId);
    const target = all.find((r) => r.id === targetId);
    if (models[model].dropAllowed && !models[model].dropAllowed(dragged, target)) {
      alert(t(models[model].dropRefusal ?? 'This row cannot be moved there'));
      return;
    }
    const updates = reorderSequenceUpdates(all, dragId, targetId, handleField);
    if (!updates.size) return;
    try { commit(writeMany(current, model, updates)); } catch (e) { alert(t(e.message)); }
  };

  const row = (r, depth) => {
    const hierarchyDepth = !groupBy.length && !sort && def.listHierarchy ? def.listHierarchy(r, db) : 0;
    return (
    <tr
      key={r.id}
      tabIndex={0}
      data-depth={def.listHierarchy ? hierarchyDepth : undefined}
      draggable={canDrag || undefined}
      onDragStart={canDrag ? () => setDragId(r.id) : undefined}
      onDragEnd={canDrag ? () => setDragId(null) : undefined}
      onDragOver={canDrag ? (e) => e.preventDefault() : undefined}
      onDrop={canDrag ? (e) => { e.preventDefault(); dropRow(r.id); } : undefined}
      onClick={() => open(r.id)}
      onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(r.id); }}
      className={`${selectable && selected.has(r.id) ? 'selected' : ''} ${(listDecoration ?? def.listDecoration)?.(r, db) ?? ''}`}
    >
      {selectable && (
        <td className="check" onClick={(e) => e.stopPropagation()} style={{ paddingInlineStart: 10 + depth * 18 }}>
          <input type="checkbox" aria-label={r.name} checked={selected.has(r.id)} onChange={() => toggleRow(r.id)} />
        </td>
      )}
      {cols.map((f, colIdx) => {
        const field = fields[f];
        if (field.widget === 'boolean_favorite') {
          return <td key={f} onClick={(e) => e.stopPropagation()}><button type="button" className="link" aria-label={t('Favorite')} aria-pressed={!!r[f]} onClick={() => { try { commit(write(getDb(), model, r.id, { [f]: !r[f] })); } catch (e) { alert(t(e.message)); } }}>{r[f] ? '★' : '☆'}</button></td>;
        }
        if (field.widget === 'handle') {
          return (
            <td key={f} className="handle-col" onClick={(e) => e.stopPropagation()}>
              <span className="drag-handle" aria-label={colLabel(fields, f, listLabels)} title={t('Drag to reorder')}>⠿</span>
            </td>
          );
        }
        const editable = def.editableList?.includes(f);
        const isTags = !editable && field.type === 'many2many' && field.widget === 'many2many_tags';
        const cellVal = fieldValue(db, field, f, r, fieldCache);
        const hiddenByRule = Boolean(field.hideWhen?.(r, db));
        const showPlaceholderCode = model === 'account.account'
          && f === 'code'
          && !editable
          && !explicitAccountCode(db, r, activeDbCompanyId(db))
          && Object.keys(r.code_by_company ?? {}).length > 0
          && r.placeholder_code
          && r.placeholder_code !== r.code;
        const rowWarnings = colIdx === 0 ? (def.listWarnings?.(r, db) ?? []) : [];
        const text = editable || isTags ? null : display(db, field, cellVal, r);
        const badge = editable || isTags ? null : field.tone ? toneClass(field.tone(cellVal, r, db)) : badgeClass(field.badge, cellVal);
        const showAvatar = !editable && !isTags && Boolean(field.avatar) && Boolean(text);
        // Odoo's relative-date and deadline columns show past dates in red.
        const pastDue = (field.widget === 'remaining_days' || field.dangerPast) && text && cellVal && cellVal < today();
        const indentStyle = colIdx === 0 && hierarchyDepth > 0 ? { paddingInlineStart: `${8 + hierarchyDepth * 20}px` } : undefined;
        const undoControl = field.undo && field.undoWhen?.(r) ? (
          <button
            type="button"
            className="btn sm"
            aria-label={t(field.undoLabel)}
            title={t(field.undoLabel)}
            onClick={() => { try { commit(field.undo(getDb(), r)); } catch (e) { alert(t(e.message)); } }}
          >
            ✕
          </button>
        ) : null;
        return (
          <td key={f} className={[isNumeric(field) ? 'num' : '', field.bold ? 'bold' : '', pastDue ? 'text-danger' : ''].filter(Boolean).join(' ')}
            style={indentStyle}
            onClick={editable ? (e) => e.stopPropagation() : undefined}>
            {hiddenByRule ? null : editable ? (undoControl ? (
              <span className="row" style={{ flexWrap: 'nowrap', alignItems: 'center' }}>
                <FieldInput db={db} field={field} value={r[f]} label={colLabel(fields, f, listLabels)}
                  onChange={(value) => { try { commit(write(getDb(), model, r.id, { [f]: value })); } catch (e) { alert(t(e.message)); } }} />
                {undoControl}
              </span>
            ) : <FieldInput db={db} field={field} value={r[f]} label={colLabel(fields, f, listLabels)}
              onChange={(value) => { try { commit(write(getDb(), model, r.id, { [f]: value })); } catch (e) { alert(t(e.message)); } }} />)
              : isTags ? (<span className="many2many-tags">{(Array.isArray(cellVal) ? cellVal : []).map((id) => { const target = read(db, field.relation, Number(id)); return target ? <Tag key={target.id} name={target.display_name ?? target.name} /> : null; })}</span>)
              : showAvatar ? <span className="list-avatar-cell"><Avatar name={r.name || text} size={24} /><span>{text}</span></span>
              : showPlaceholderCode ? <span className="muted" style={{ opacity: 0.6 }}>{r.placeholder_code}</span>
              : badge && text ? <span className={badge}>{text}</span> : text}
            {rowWarnings.map((w) => <span key={w.key} className="badge badge-warning" role="img" aria-label={t(w.message)} title={t(w.message)} style={{ marginInlineStart: 6 }}>⚠</span>)}
          </td>
        );
      })}
      {optionalCols.length > 0 && <td />}
    </tr>
    );
  };

  // Recursive grouped rows: header row per group, children only when expanded.
  const groupRows = (recs, levels, path, depth) => {
    if (!levels.length) {
      const limit = shown[path] ?? PAGE_SIZE;
      const rows = sortRecords(db, fields, recs, sort, fieldCache).slice(0, limit).map((r) => row(r, depth));
      if (recs.length <= limit) return rows;
      return [...rows,
        <tr key={`${path}/more`} className="more-row">
          <td colSpan={totalCols} style={{ paddingInlineStart: 10 + depth * 18 }}>
            <button type="button" className="link" onClick={() => setShown({ ...shown, [path]: limit + PAGE_SIZE })}>
              {t('Load more ({n} remaining)', { n: recs.length - limit })}
            </button>
          </td>
        </tr>];
    }
    if (!fields[levels[0]] && !models[model].fields[levels[0]] && !(model === 'account.analytic.line' && /^analytic_plan_\d+$/.test(levels[0]))) {
      return groupRows(recs, levels.slice(1), path, depth);
    }
    return groupRecords(db, model, recs, levels[0])
      .filter((g) => g.records.length)
      .flatMap((g) => {
        const id = `${path}/${String(g.key)}`;
        const isOpen = expanded.has(id);
        const toggle = () => {
          const next = new Set(expanded);
          if (next.has(id)) next.delete(id); else next.add(id);
          setExpanded(next);
        };
        return [
          <tr key={id} className="group-row" tabIndex={0} onClick={toggle} aria-expanded={isOpen}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}>
            <td colSpan={2} style={{ paddingInlineStart: 10 + depth * 18 }}>
              <span className="caret">{isOpen ? '▾' : '▸'}</span> {t(g.label)} <span className="count">({g.records.length})</span>
            </td>
            <Totals db={db} model={model} cols={cols.slice(1)} fields={fields} records={g.records} />
            {optionalCols.length > 0 && <td />}
          </tr>,
          ...(isOpen ? groupRows(g.records, levels.slice(1), id, depth + 1) : []),
        ];
      });
  };

  return (
    <div className="list-wrap">
      <table className="list">
        <thead>
          <tr>
            {selectable && (
              <th className="check">
                <input type="checkbox" aria-label={t('Select all')} checked={allOn}
                  onChange={() => {
                    const next = new Set(selected);
                    for (const r of visible) if (allOn) next.delete(r.id); else next.add(r.id);
                    setSelected(next);
                  }} />
              </th>
            )}
            {cols.map((f) => (
              fields[f]?.widget === 'handle'
                ? <th key={f} className="handle-col" aria-label={colLabel(fields, f, listLabels)} />
                : <th key={f} className={isNumeric(fields[f]) ? 'num' : ''} aria-sort={sort?.[0] === f ? (sort[1] > 0 ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" onClick={() => setSort(sort?.[0] === f ? [f, -sort[1]] : [f, 1])}>
                      {colLabel(fields, f, listLabels)} {sort?.[0] === f ? (sort[1] > 0 ? '▲' : '▼') : ''}
                    </button>
                  </th>
            ))}
            {optionalCols.length > 0 && (
              <th className="o2m-cols-th">
                <OptionalColsMenu
                  items={optionalCols.map(([k, f]) => ({ key: k, label: listLabels?.[k] ?? f.label, defaultVisible: f.optional !== 'hide' }))}
                  optionalState={optionalState}
                  onToggle={toggleCol}
                />
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {pageRecords ? pageRecords.map((r) => row(r, 0)) : groupRows(records, groupBy, '', 0)}
          {!records.length && (
            <tr>
              <td colSpan={totalCols} className="empty">
                {emptyHelp ? (
                  <div className="empty-help">
                    <p className="empty-title">{t(emptyHelp.title)}</p>
                    {emptyHelp.text && <p className="empty-text">{t(emptyHelp.text)}</p>}
                  </div>
                ) : t('No record found. Create one with “New”.')}
              </td>
            </tr>
          )}
        </tbody>
        {records.length > 0 && (
          <tfoot>
            <tr>
              {selectable && <td />}
              <Totals db={db} model={model} cols={cols} fields={fields} records={records} />
              {optionalCols.length > 0 && <td />}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}
