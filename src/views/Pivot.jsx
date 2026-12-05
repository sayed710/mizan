import { useState } from 'react';
import { models } from '../models/index.js';
import { aggregate, groupRecords } from '../orm.js';
import { t } from '../i18n.js';
import { formatMeasure, MeasureSelect } from './Graph.jsx';

function FieldSelect({ model, label, value, onChange, allowNone, groupBys, listFields }) {
  const def = models[model];
  return (
    <label className="inline-select">
      {t(label)}
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        {allowNone && <option value="">—</option>}
        {(groupBys ?? def.groupBys ?? []).map((g) => <option key={g} value={g}>{t(listFields?.[g]?.label ?? def.fields[g]?.label ?? g)}</option>)}
      </select>
    </label>
  );
}

export function Pivot({ db, model, records, groupBy, onDrill, onAxisChange, groupBys = null, listFields = null }) {
  const def = models[model].pivot ?? {};
  const [rowField, setRow] = useState(groupBy[0] ?? def.row ?? models[model].groupBys?.[0]);
  const [colField, setCol] = useState(groupBy[1] ?? def.col ?? null);
  const [measure, setMeasure] = useState(def.measure ?? '__count');
  const fmt = (v) => formatMeasure(model, measure, v);

  const rows = rowField ? groupRecords(db, model, records, rowField).filter((g) => g.records.length) : [];
  const cols = colField ? groupRecords(db, model, records, colField).filter((g) => g.records.length) : [];
  const cell = (recs) => fmt(aggregate(recs, measure, model));
  const inCol = (recs, col) => recs.filter((r) => col.records.includes(r));
  const cellNode = (recs) => {
    const text = cell(recs);
    if (onDrill && recs.length > 0) {
      return (
        <button type="button" className="tax-drill-toggle" onClick={() => onDrill(recs)}>
          {text}
        </button>
      );
    }
    return text;
  };

  const exportCsv = () => {
    const head = [t(listFields?.[rowField]?.label ?? models[model].fields[rowField]?.label ?? ''), ...cols.map((c) => t(c.label)), t('Total')];
    const body = rows.map((r) => [t(r.label), ...cols.map((c) => aggregate(inCol(r.records, c), measure, model)), aggregate(r.records, measure, model)]);
    const csv = [head, ...body].map((line) => line.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `${model}-pivot.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="pivot-view">
      <div className="view-toolbar">
        <MeasureSelect model={model} value={measure} onChange={setMeasure} />
        <FieldSelect groupBys={groupBys} listFields={listFields} model={model} label="Rows" value={rowField} onChange={(v) => { setRow(v); onAxisChange?.(); }} />
        <FieldSelect groupBys={groupBys} listFields={listFields} model={model} label="Columns" value={colField} onChange={(v) => { setCol(v); onAxisChange?.(); }} allowNone />
        <span className="spacer" />
        <button type="button" className="btn sm" onClick={exportCsv}>⬇ {t('Export')}</button>
      </div>
      <div className="list-wrap">
        <table className="list pivot">
          <thead>
            <tr>
              <th />
              {cols.map((c) => <th key={String(c.key)} className="num">{t(c.label)}</th>)}
              <th className="num">{t('Total')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={String(r.key)}>
                <th scope="row">{onDrill ? <button type="button" className="tax-drill-toggle" onClick={() => onDrill(r.records)}>{t(r.label)}</button> : t(r.label)}</th>
                {cols.map((c) => <td key={String(c.key)} className="num">{cellNode(inCol(r.records, c))}</td>)}
                <td className="num"><b>{cellNode(r.records)}</b></td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">{t('Total')}</th>
              {cols.map((c) => <td key={String(c.key)} className="num">{cellNode(c.records)}</td>)}
              <td className="num">{cellNode(records)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
