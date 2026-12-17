import { useState } from 'react';
import { t } from '../i18n.js';
import { formatDate } from '../ui.jsx';
import { SERIES } from './Graph.jsx';

const [W, H, LEFT, RIGHT, TOP, BOTTOM] = [900, 240, 70, 10, 16, 34];
const LABEL_GAP = 84;
const TICKS = 4;
/** A date that keeps its own reading direction inside the chart, which is always left to right. */
const dateLabel = (date) => `\u2068${formatDate(date)}\u2069`;

/** Round steps that cover the values and zero. */
export function chartTicks(values) {
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const raw = (max - min || 1) / TICKS;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw - 1e-9);
  const first = Math.floor(min / step + 1e-9);
  const last = Math.max(first + 1, Math.ceil(max / step - 1e-9));
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
}

/** The days worth naming: the ends, today, then the changes, as far as their labels leave each other room. */
export function labelledDays(series, changes, todayIndex, x) {
  const kept = [];
  for (const i of [0, series.length - 1, todayIndex, ...changes]) {
    if (i >= 0 && kept.every((k) => Math.abs(x(k) - x(i)) >= LABEL_GAP)) kept.push(i);
  }
  return kept.sort((a, b) => a - b);
}

/** A product's stock per day as one stepped line. Time runs from left to right in every language. */
export function ForecastChart({ series, today, fmt }) {
  const [hover, setHover] = useState(null);
  if (!series.length) return null;
  const ticks = chartTicks(series.map((d) => d.qty));
  const [low, high] = [ticks[0], ticks.at(-1)];
  const x = (i) => LEFT + ((W - LEFT - RIGHT) * i) / (series.length - 1);
  const y = (q) => TOP + (H - TOP - BOTTOM) * (1 - (q - low) / (high - low));
  const changes = series.flatMap((d, i) => (i && d.qty !== series[i - 1].qty ? [i] : []));
  const todayIndex = series.findIndex((d) => d.date === today);
  const path = `M${x(0)},${y(series[0].qty)}${changes.map((i) => `H${x(i)}V${y(series[i].qty)}`).join('')}H${x(series.length - 1)}`;
  const spoken = [0, ...changes].map((i) => `${formatDate(series[i].date)}: ${fmt(series[i].qty)}`).join(', ');
  const pick = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = ((e.clientX - box.left) / box.width) * W;
    setHover(Math.min(series.length - 1, Math.max(0, Math.round(((at - LEFT) / (W - LEFT - RIGHT)) * (series.length - 1)))));
  };
  return (
    <div className="chart-box" dir="ltr" style={{ marginBottom: 16 }}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${t('Forecasted quantity per day')}. ${spoken}`} className="chart" onPointerMove={pick} onPointerLeave={() => setHover(null)}>
        {ticks.map((q) => (
          <g key={q}>
            <line x1={LEFT} x2={W - RIGHT} y1={y(q)} y2={y(q)} className={q === 0 ? 'baseline' : 'grid'} />
            <text x={LEFT - 8} y={y(q) + 4} textAnchor="end" className="axis">{fmt(q)}</text>
          </g>
        ))}
        {todayIndex >= 0 && <line x1={x(todayIndex)} x2={x(todayIndex)} y1={TOP} y2={H - BOTTOM} className="baseline" strokeDasharray="4 4" />}
        <path d={path} fill="none" stroke={SERIES[0]} strokeWidth="2" />
        {labelledDays(series, changes, todayIndex, x).map((i) => (
          <text key={i} x={x(i)} y={H - BOTTOM + 20} textAnchor={i === 0 ? 'start' : i === series.length - 1 ? 'end' : 'middle'} className="axis">{i === todayIndex ? t('Today') : dateLabel(series[i].date)}</text>
        ))}
        {hover != null && <circle cx={x(hover)} cy={y(series[hover].qty)} r="5" fill={SERIES[0]} stroke="var(--surface)" strokeWidth="2" />}
      </svg>
      {hover != null && (
        <div className="tooltip" style={{ left: `${(x(hover) / W) * 100}%`, top: `${(y(series[hover].qty) / H) * 100}%`, transform: 'translate(-50%, calc(-100% - 10px))' }}>
          <b>{dateLabel(series[hover].date)}</b>
          <span>{fmt(series[hover].qty)}</span>
        </div>
      )}
    </div>
  );
}
