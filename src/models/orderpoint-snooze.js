// Reordering rule snooze calculations, guards, and dialog specification.
import { read, write } from '../orm.js';
import { dateLocale } from '../i18n.js';
import { addDays, pad, today, validDate } from './common.js';

export const SNOOZE_CHOICES = [
  ['1_day', '1 Day'],
  ['1_week', '1 Week'],
  ['1_month', '1 Month'],
  ['custom', 'Custom'],
];

export const SNOOZE_CREATE_AUTO_ERROR = 'You can not create a snoozed orderpoint that is not manually triggered.';
export const SNOOZE_WRITE_AUTO_ERROR = "You can only snooze manual orderpoints. You should rather archive 'auto-trigger' orderpoints if you do not want them to be triggered.";

export const isSnoozed = (r, at = today()) => Boolean(r?.snoozed_until && r.snoozed_until > at);

function addCalendarMonth(iso) {
  if (!validDate(iso)) return iso;
  const [y, m, d] = iso.split('-').map(Number);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const maxDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${pad(nm, 2)}-${pad(Math.min(d, maxDay), 2)}`;
}

export function computeSnoozeEndDate(duration = '1_day', at = today()) {
  if (validDate(duration)) return duration;
  const norm = String(duration || '1_day').toLowerCase().replace(/\s+/g, '_');
  if (norm === '1_week') return addDays(at, 7);
  if (norm === '1_month') return addCalendarMonth(at);
  if (norm === 'custom') return at;
  return addDays(at, 1);
}

export function computeSnoozeInfo(r, at = today(), locale = dateLocale) {
  if (!isSnoozed(r, at) || !validDate(r.snoozed_until)) return '';
  const dateLabel = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${r.snoozed_until}T00:00:00Z`));
  const reason = String(r.snooze_reason ?? '').trim();
  return reason ? `${dateLabel} - ${reason}` : dateLabel;
}

export function guardSnoozeOrderpoint(before, r) {
  if (!before) {
    if (r.trigger === 'auto' && r.snoozed_until) return SNOOZE_CREATE_AUTO_ERROR;
    return null;
  }
  if (r.trigger === 'auto' && r.snoozed_until) {
    const dateChanged = (r.snoozed_until || null) !== (before.snoozed_until || null);
    const triggerChanged = r.trigger !== before.trigger;
    if (dateChanged || triggerChanged) return SNOOZE_WRITE_AUTO_ERROR;
  }
  return null;
}

function assertAllManual(db, ids) {
  for (const id of ids) {
    const op = read(db, 'stock.warehouse.orderpoint', id);
    if (op && op.trigger !== 'manual') {
      throw new Error(SNOOZE_WRITE_AUTO_ERROR);
    }
  }
}

export function snoozeWizardSpec(db, ids, at = today()) {
  assertAllManual(db, ids);
  const defaultEnd = computeSnoozeEndDate('1_day', at);
  return {
    title: 'Snooze',
    confirmLabel: 'Snooze',
    fields: [
      { name: 'duration', type: 'selection', label: 'Snooze for', options: SNOOZE_CHOICES, required: true, default: '1_day' },
      {
        name: 'snoozed_until',
        type: 'date',
        label: 'End Date',
        required: true,
        default: defaultEnd,
        readonly: (v) => v.duration !== 'custom',
      },
      { name: 'reason', type: 'char', label: 'Reason', default: '' },
    ],
    onchange: (vals, changed) => {
      if (changed === 'duration' && vals.duration !== 'custom') {
        return { snoozed_until: computeSnoozeEndDate(vals.duration, at) };
      }
      return {};
    },
  };
}

export function snoozeOrderpoint(db, ids, options = '1_day', at = today()) {
  assertAllManual(db, ids);
  const isObj = options && typeof options === 'object';
  const duration = isObj ? (options.duration ?? '1_day') : options;
  const endDate = isObj && validDate(options.snoozed_until)
    ? options.snoozed_until
    : computeSnoozeEndDate(duration, at);
  if (!(endDate > at)) throw new Error('The snooze end date must be after today.');
  const reason = isObj ? String(options.reason ?? '') : '';
  return ids.reduce(
    (d, id) => write(d, 'stock.warehouse.orderpoint', id, { snoozed_until: endDate, snooze_reason: reason }),
    db,
  );
}

export function unsnoozeOrderpoint(db, ids) {
  return ids.reduce(
    (d, id) => write(d, 'stock.warehouse.orderpoint', id, { snoozed_until: null, snooze_reason: '' }),
    db,
  );
}
