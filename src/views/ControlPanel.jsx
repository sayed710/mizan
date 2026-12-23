import { useRef, useState } from 'react';
import { models, viewsOf } from '../models/index.js';
import { activeFilterGroups, effectiveFilterIds, updateSettings } from '../orm.js';
import { commit, companiesOf, getDb } from '../store.js';
import { t } from '../i18n.js';
import { Icon, useDismiss } from '../ui.jsx';

/** Search state: { terms: string[], filters: string[], groupBy: string[], rel: {field,id,label}|null } */
export const emptySearch = (model, rel = null) => ({ terms: [], filters: models[model].defaultFilters ?? [], groupBy: [], rel, archived: false });

const filterLabel = (model, id, filters = null) => t((filters ?? models[model].filters ?? []).flat().find((f) => f.id === id)?.label ?? id);

const groupByLabel = (def, g, listLabels, groupByLabels) => t(groupByLabels?.[g] ?? def.groupByLabels?.[g] ?? listLabels?.[g] ?? def.fields[g]?.label ?? g);

function Facets({ model, search, setSearch, filters = null, listLabels = null, groupByLabels = null }) {
  const def = models[model];
  const fields = def.fields;
  const modelFilters = (filters ?? def?.filters ?? []).flat();
  const hasArchivedFilter = modelFilters.some((f) => f.id === 'archived' || f.label === 'Archived');
  const facets = [
    ...(search.rel ? [{ key: 'rel', icon: '⇢', label: `${t(search.rel.fieldLabel ?? fields[search.rel.field]?.label)}: ${search.rel.label}`, clear: { rel: null } }] : []),
    // One facet per group, as the filters combine (applyFilters): OR inside a group, AND between groups.
    ...activeFilterGroups(filters ?? def?.filters ?? [], effectiveFilterIds(filters ?? def?.filters ?? [], search.filters, getDb())).map((ids) => ({
      key: `f-${ids[0]}`,
      icon: <Icon name="filter" size={11} />,
      label: ids.map((id) => filterLabel(model, id, filters)).join(` ${t('or')} `),
      clear: {
        filters: search.filters.filter((id) => !ids.includes(id)),
        ...(modelFilters.some((f) => ids.includes(f.id) && (f.id === 'archived' || f.label === 'Archived')) ? { archived: false } : {}),
      },
    })),
    ...(search.archived && !search.filters.some((id) => modelFilters.find((f) => f.id === id && (f.id === 'archived' || f.label === 'Archived'))) ? [{
      key: 'a',
      icon: <Icon name="filter" size={11} />,
      label: t('Archived'),
      clear: { archived: false, ...(hasArchivedFilter ? { filters: search.filters.filter((id) => id !== 'archived') } : {}) },
    }] : []),
    ...(search.groupBy.length ? [{ key: 'g', icon: '≡', label: search.groupBy.map((g) => groupByLabel(def, g, listLabels, groupByLabels)).join(' › '), clear: { groupBy: [] } }] : []),
    ...search.terms.map((term, i) => ({ key: `s${i}`, icon: t('Search'), label: term, clear: { terms: search.terms.filter((_, j) => j !== i) } })),
  ];
  return facets.map((f) => (
    <span key={f.key} className="facet">
      <b className="facet-icon">{f.icon}</b> {f.label}
      <button type="button" aria-label={`${t('Remove filter')} ${f.label}`} onClick={() => setSearch({ ...search, ...f.clear })}>×</button>
    </span>
  ));
}

function SearchPanel({ model, search, setSearch, onClose, filters = null, groupBys = null, listLabels = null, groupByLabels = null, listFields = null }) {
  const def = models[model];
  const fields = def.fields;
  const db = getDb();
  const multiCompany = companiesOf(db).length > 1;
  const favorites = db.settings?.favorites?.[model] ?? [];
  const modelFilters = (filters ?? def?.filters ?? []).flat();
  const hasArchivedFilter = modelFilters.some((f) => f.id === 'archived' || f.label === 'Archived');
  const visibleGroupBy = (g) => {
    const meta = { ...fields[g], ...(listFields ?? def.listFields)?.[g] };
    if (meta.multiCompanyOnly && !multiCompany) return false;
    if (meta.groupByWhen && !meta.groupByWhen(db)) return false;
    return true;
  };
  const toggle = (key, value) => {
    const list = search[key];
    setSearch({ ...search, [key]: list.includes(value) ? list.filter((x) => x !== value) : [...list, value] });
  };
  const saveFavorite = () => {
    const name = prompt(t('Saved search name'));
    if (!name) return;
    const db = getDb();
    const all = db.settings?.favorites ?? {};
    commit(updateSettings(db, { favorites: { ...all, [model]: [...(all[model] ?? []), { name, search: { ...search, rel: null } }] } }));
    onClose();
  };
  return (
    <div className="search-panel" role="dialog" aria-label={t('Filters')}>
      <section>
        <h3><Icon name="filter" size={14} /> {t('Filters')}</h3>
        {(filters ?? def.filters ?? []).map((group, i) => {
          const visible = group.filter((f) => !f.hidden && !f.hiddenWhen?.(db));
          return visible.length > 0 && (
            <ul key={i}>
              {visible.map((f) => (
                <li key={f.id}>
                  <button type="button" aria-pressed={search.filters.includes(f.id)} onClick={() => toggle('filters', f.id)}>{t(f.label)}</button>
                </li>
              ))}
            </ul>
          );
        })}
        {!hasArchivedFilter && (
          <ul>
            <li>
              <button type="button" aria-pressed={!!search.archived} onClick={() => setSearch({ ...search, archived: !search.archived })}>{t('Archived')}</button>
            </li>
          </ul>
        )}
      </section>
      <section>
        <h3>≡ {t('Group By')}</h3>
        <ul>
          {(groupBys ?? def.groupBys ?? []).filter(visibleGroupBy).map((g) => (
            <li key={g}>
              <button type="button" aria-pressed={search.groupBy.includes(g)} onClick={() => toggle('groupBy', g)}>{groupByLabel(def, g, listLabels, groupByLabels)}</button>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h3>★ {t('Favorites')}</h3>
        <ul>
          {favorites.map((f) => (
            <li key={f.name}>
              <button type="button" onClick={() => {
                const allowed = groupBys ?? def.groupBys;
                const nextGroupBy = Array.isArray(f.search?.groupBy)
                  ? (allowed ? f.search.groupBy.filter((g) => allowed.includes(g)) : f.search.groupBy)
                  : [];
                setSearch({ ...f.search, groupBy: nextGroupBy, rel: search.rel });
                onClose();
              }}>{f.name}</button>
            </li>
          ))}
          <li><button type="button" className="link" onClick={saveFavorite}>{t('Save current search')}</button></li>
        </ul>
      </section>
    </div>
  );
}

export function ControlPanel({ model, title, newHref, base, view, search, setSearch, extra, besideNew = null, filters = null, groupBys = null, listLabels = null, groupByLabels = null, listFields = null }) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useDismiss(open, () => setOpen(false), ref);

  const addTerm = () => {
    const term = text.trim();
    if (term) setSearch({ ...search, terms: [...search.terms, term] });
    setText('');
  };
  const removeLast = () => {
    if (search.terms.length) return setSearch({ ...search, terms: search.terms.slice(0, -1) });
    if (search.groupBy.length) return setSearch({ ...search, groupBy: [] });
    if (search.filters.length) return setSearch({ ...search, filters: [] });
    return setSearch({ ...search, rel: null });
  };

  return (
    <div className="control-panel">
      <div className="cp-left">
        {newHref && <a className="btn primary" href={newHref}>{t('New')}</a>}
        {besideNew}
        <h1 className="cp-title">{t(title)}</h1>
      </div>
      <div className="search-wrap" ref={ref}>
        <div className="search" role="search">
          <span className="search-icon" aria-hidden="true">⌕</span>
          <Facets model={model} search={search} setSearch={setSearch} filters={filters} listLabels={listLabels} groupByLabels={groupByLabels} />
          <input
            value={text}
            placeholder={t('Search...')}
            aria-label={`${t('Search')} ${t(models[model].label)}`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') addTerm();
              if (e.key === 'Backspace' && !text) removeLast();
              if (e.key === 'Escape') setOpen(false);
            }}
          />
          <button type="button" className="search-toggle" aria-expanded={open} aria-label={t('Toggle search panel')} onClick={() => setOpen(!open)}>
            <Icon name="chevron" size={14} />
          </button>
        </div>
        {open && <SearchPanel model={model} search={search} setSearch={setSearch} onClose={() => setOpen(false)} filters={filters} groupBys={groupBys} listLabels={listLabels} groupByLabels={groupByLabels} listFields={listFields} />}
      </div>
      <div className="cp-right">
        {extra}
        <div className="switcher" role="group" aria-label={t('Switch view')}>
          {viewsOf(model).map((v) => (
            <a key={v} href={`${base}${base.includes('?') ? '&' : '?'}view=${v}`} className={v === view ? 'active' : ''} aria-label={t(v)} title={t(v)}>
              <Icon name={v} size={16} />
            </a>
          ))}
        </div>
      </div>
    </div>
  );
}
