import { useState } from 'react';
import { models } from '../models/index.js';
import { aggregate, groupRecords } from '../orm.js';
import { t } from '../i18n.js';
import { money } from '../ui.jsx';

// Categorical slots in fixed order (validated reference palette). Series 1 = single-series color.
export const SERIES = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#8a63d2', '#6b7280'];
const MAX_SLICES = SERIES.length - 1;

export const measuresOf = (model) => [
  ['__count', 'Count'],
  ...Object.entries(models[model]?.fields ?? {})
    .filter(([, f]) => (['monetary', 'float'].includes(f.type) || (f.type === 'integer' && f.measure === true)) && !f.hidden && f.groupOperator !== false && f.groupOperator !== null && f.groupOperator !== 'none' && f.measure !== false)
    .map(([k, f]) => [k, f.label]),
];

/** Format a numeric measure value, rendering unavailable (null/undefined) aggregates as an em dash. */
export const formatMeasure = (model, measure, v) => {
  if (v == null) return '—';
  return measure !== '__count' && models[model].fields[measure]?.type === 'monetary' ? money(v) : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
};

export function MeasureSelect({ model, value, onChange, label = 'Measure' }) {
  return (
    <label className="inline-select">
      {t(label)}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {measuresOf(model).map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}
      </select>
    </label>
  );
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
}

/** Pure SVG bar/line chart with one value axis and hover tooltips. */
function Cartesian({ data, kind, fmt, onPick, compact = false }) {
  const [hover, setHover] = useState(null);
  const W = compact ? 390 : 900;
  const H = compact ? 120 : 360;
  const L = compact ? 4 : 70;
  const B = compact ? 22 : 40;
  const T = compact ? 8 : 16;
  const max = niceMax(Math.max(0, ...data.map((d) => d.value ?? 0)));
  const step = (W - L - 10) / Math.max(1, data.length);
  const x = (i) => L + step * i + step / 2;
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const ticks = compact ? [] : [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  const barW = Math.min(compact ? 20 : 64, step * 0.6);
  return (
    <div className="chart-box">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('Chart')} className="chart">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - 10} y1={y(v)} y2={y(v)} className="grid" />
            <text x={L - 8} y={y(v) + 4} textAnchor="end" className="axis">{fmt(v)}</text>
          </g>
        ))}
        {kind === 'line' && data.length > 0 && (
          <polyline fill="none" stroke={SERIES[0]} strokeWidth="2" points={data.map((d, i) => (d.value == null ? null : `${x(i)},${y(d.value)}`)).filter(Boolean).join(' ')} />
        )}
        {data.map((d, i) => (
          <g key={d.label} data-month={d.label} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onClick={() => onPick?.(d)} className="mark">
            <title>{`${d.label}: ${fmt(d.value)}`}</title>
            <rect x={x(i) - step / 2} y={T} width={step} height={H - T - B} fill="transparent" />
            {kind === 'bar'
              ? (d.value != null && <path d={barPath(x(i) - barW / 2, y(d.value), barW, y(0) - y(d.value))} fill={SERIES[0]} opacity={hover == null || hover === i ? 1 : 0.55} />)
              : (d.value != null && <circle cx={x(i)} cy={y(d.value)} r={hover === i ? 6 : 4} fill={SERIES[0]} stroke="var(--surface)" strokeWidth="2" />)}
            <text x={x(i)} y={H - B + (compact ? 14 : 18)} textAnchor="middle" className="axis">{compact ? (d.shortLabel ?? d.label) : truncate(d.label, step / 7)}</text>
          </g>
        ))}
        <line x1={L} x2={W - 10} y1={y(0)} y2={y(0)} className="baseline" />
      </svg>
      {hover != null && (
        <div className="tooltip" style={{ insetInlineStart: `${(x(hover) / W) * 100}%`, top: `${(y(data[hover].value ?? 0) / H) * 100}%` }}>
          <b>{data[hover].label}</b>
          <span>{fmt(data[hover].value)}</span>
        </div>
      )}
    </div>
  );
}

// Bar with 4px rounded top, square baseline.
const barPath = (x0, y0, w, h) => {
  const r = Math.min(4, h, w / 2);
  if (h <= 0) return '';
  return `M${x0},${y0 + h}V${y0 + r}Q${x0},${y0} ${x0 + r},${y0}H${x0 + w - r}Q${x0 + w},${y0} ${x0 + w},${y0 + r}V${y0 + h}Z`;
};
const truncate = (s, n) => (s.length > n ? s.slice(0, Math.max(3, n - 1)) + '…' : s);

export function Pie({ data, fmt, complete = false }) {
  const [hover, setHover] = useState(null);
  // `complete`: the measure needs every row (unavailableIfNull). A group whose value is unavailable would silently
  // drop out of the denominator and the other slices would still add up to 100%, so no shares are drawn; the
  // values stay in the data table.
  if (complete && data.some((d) => d.value == null)) {
    return <p className="muted pie-unavailable" role="status">{t('Shares cannot be shown: some groups have no available value. Use the data table to see each group.')}</p>;
  }
  const sorted = [...data].filter((d) => d.value > 0).sort((a, b) => b.value - a.value);
  const slices = sorted.length > MAX_SLICES + 1
    ? [...sorted.slice(0, MAX_SLICES), { label: t('Other'), value: sorted.slice(MAX_SLICES).reduce((s, d) => s + d.value, 0) }]
    : sorted;
  const total = slices.reduce((s, d) => s + d.value, 0) || 1;
  let angle = -Math.PI / 2;
  const arcs = slices.map((d, i) => {
    const a0 = angle;
    angle += (d.value / total) * Math.PI * 2;
    return { ...d, a0, a1: angle, color: SERIES[i] };
  });
  const pt = (a, r) => [150 + r * Math.cos(a), 150 + r * Math.sin(a)];
  return (
    <div className="pie-box">
      <svg viewBox="0 0 300 300" className="pie" role="img" aria-label={t('Pie chart')}>
        {arcs.map((s, i) => {
          const [x0, y0] = pt(s.a0, 130);
          const [x1, y1] = pt(s.a1, 130);
          const large = s.a1 - s.a0 > Math.PI ? 1 : 0;
          const d = arcs.length === 1
            ? 'M150,20A130,130 0 1 1 149.9,20Z'
            : `M150,150L${x0},${y0}A130,130 0 ${large} 1 ${x1},${y1}Z`;
          return (
            <path key={s.label} d={d} fill={s.color} stroke="var(--surface)" strokeWidth="2"
              opacity={hover == null || hover === i ? 1 : 0.6} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <title>{`${s.label}: ${fmt(s.value)}`}</title>
            </path>
          );
        })}
      </svg>
      <ul className="legend">
        {arcs.map((s, i) => (
          <li key={s.label} className={hover === i ? 'on' : ''} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
            <span className="swatch" style={{ background: s.color }} /> {s.label} <b>{fmt(s.value)}</b>
            <span className="muted"> ({Math.round((s.value / total) * 100)}%)</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Graph({ db, model, records, groupBy, onPickGroup, data: externalData, formatValue, compact = false, listFields = null }) {
  const def = model ? (models[model].graph ?? {}) : {};
  const [kind, setKind] = useState('bar');
  const [measure, setMeasure] = useState(def.measure ?? '__count');
  const [showTable, setShowTable] = useState(false);
  const by = groupBy?.[0] ?? def.groupBy;
  const data = externalData ?? (by
    ? groupRecords(db, model, records, by).filter((g) => g.records.length).map((g) => ({ key: g.key, label: t(g.label), value: aggregate(g.records, measure, model) }))
    : [{ key: null, label: t('Total'), value: aggregate(records, measure, model) }]);
  const fmt = formatValue ?? ((v) => formatMeasure(model, measure, v));
  if (compact) return <Cartesian data={data} kind="bar" fmt={fmt} compact />;
  return (
    <div className="graph-view">
      <div className="view-toolbar">
        <MeasureSelect model={model} value={measure} onChange={setMeasure} />
        <div className="seg" role="group">
          {['bar', 'line', 'pie'].map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>{t(k[0].toUpperCase() + k.slice(1))}</button>
          ))}
        </div>
        <span className="spacer" />
        <button type="button" className="link" onClick={() => setShowTable(!showTable)}>{t(showTable ? 'Hide data table' : 'Show data table')}</button>
      </div>
      {kind === 'pie'
        ? <Pie data={data} fmt={fmt} complete={Boolean(model && models[model]?.fields?.[measure]?.unavailableIfNull)} />
        : <Cartesian data={data} kind={kind} fmt={fmt} onPick={by ? (d) => onPickGroup?.(by, d.key) : undefined} />}
      {showTable && (
        <table className="list data-table">
          <thead><tr><th>{by ? t(listFields?.[by]?.label ?? models[model].fields[by]?.label ?? by) : ''}</th><th className="num">{t(measuresOf(model).find((m) => m[0] === measure)[1])}</th></tr></thead>
          <tbody>{data.map((d) => <tr key={d.label}><td>{d.label}</td><td className="num">{fmt(d.value)}</td></tr>)}</tbody>
        </table>
      )}
    </div>
  );
}
