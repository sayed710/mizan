// Lot/serial numbering sequences (Odoo base ir.sequence, used by stock: product_template.lot_sequence_id,
// serial_prefix_format and stock.lot.generate_lot_names). A sequence keeps its next number on the record, so
// "next" is a read and taking a number is a write of number_next_actual.
import { create, read, write } from '../orm.js';

// Odoo ir.sequence._get_prefix_suffix: %(key)s placeholders taken from the current date and time.
const DATE_KEYS = {
  year: (d) => String(d.getFullYear()).padStart(4, '0'),
  month: (d) => String(d.getMonth() + 1).padStart(2, '0'),
  day: (d) => String(d.getDate()).padStart(2, '0'),
  y: (d) => String(d.getFullYear() % 100).padStart(2, '0'),
  doy: (d) => String(Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(d.getFullYear(), 0, 1)) / 86400000) + 1).padStart(3, '0'),
  woy: (d) => {
    // %W: week of the year, Monday as the first day; days before the first Monday are week 0.
    const doy = Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(d.getFullYear(), 0, 1)) / 86400000);
    return String(Math.floor((doy + 7 - ((d.getDay() + 6) % 7)) / 7)).padStart(2, '0');
  },
  weekday: (d) => String(d.getDay()),
  h24: (d) => String(d.getHours()).padStart(2, '0'),
  h12: (d) => String(((d.getHours() + 11) % 12) + 1).padStart(2, '0'),
  min: (d) => String(d.getMinutes()).padStart(2, '0'),
  sec: (d) => String(d.getSeconds()).padStart(2, '0'),
  isoyear: (d) => String(isoWeekYear(d).year).padStart(4, '0'),
  isoy: (d) => String(isoWeekYear(d).year % 100).padStart(2, '0'),
  isoweek: (d) => String(isoWeekYear(d).week).padStart(2, '0'),
};

function isoWeekYear(d) {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const year = date.getUTCFullYear();
  return { year, week: Math.ceil(((date - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7) };
}

const INVALID = Symbol('invalid');

/** Python `%` formatting of a prefix or suffix with the sequence placeholders; INVALID when Odoo would raise. */
function interpolate(text, date) {
  if (!text) return '';
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '%') { out += text[i]; continue; }
    if (text[i + 1] === '%') { out += '%'; i += 1; continue; }
    const match = /^%\(([a-z0-9_]+)\)s/.exec(text.slice(i));
    if (!match) return INVALID;
    const key = match[1].replace(/^(?:range|current)_/, '');
    if (!DATE_KEYS[key]) return INVALID;
    out += DATE_KEYS[key](date);
    i += match[0].length - 1;
  }
  return out;
}

/** Whether the sequence's prefix and suffix can be interpolated. */
export const validSequenceAffixes = (seq) => interpolate(seq?.prefix, new Date()) !== INVALID && interpolate(seq?.suffix, new Date()) !== INVALID;

/** The interpolated prefix and suffix of `seq` (Odoo _get_prefix_suffix). */
export function sequencePrefixSuffix(seq, date = new Date()) {
  const prefix = interpolate(seq?.prefix, date);
  const suffix = interpolate(seq?.suffix, date);
  if (prefix === INVALID || suffix === INVALID) throw new Error('Invalid prefix or suffix for this sequence');
  return [prefix, suffix];
}

/** The name the sequence gives number `number` (Odoo get_next_char). */
export function sequenceNextChar(seq, number, date = new Date()) {
  const [prefix, suffix] = sequencePrefixSuffix(seq, date);
  const n = BigInt(Math.trunc(Number(number) || 0));
  const digits = (n < 0n ? -n : n).toString().padStart(Math.max(0, Number(seq.padding) || 0) - (n < 0n ? 1 : 0), '0');
  return `${prefix}${n < 0n ? '-' : ''}${digits}${suffix}`;
}

const nextNumber = (seq) => Number(seq?.number_next_actual ?? 1);
const step = (seq) => Number(seq?.number_increment) || 1;

/** The name the sequence hands out next, without taking it. */
export const peekSequence = (seq) => sequenceNextChar(seq, nextNumber(seq));

/** Take the next name of sequence `seqId` (Odoo next_by_id): returns the new db and the name. */
export function takeSequence(db, seqId) {
  const seq = read(db, 'ir.sequence', seqId);
  if (!seq) throw new Error('Sequence not found');
  const name = peekSequence(seq);
  return { db: write(db, 'ir.sequence', seq.id, { number_next_actual: nextNumber(seq) + step(seq) }), name };
}

/** The lot/serial sequence of a product, or null when the product has none. */
export function productLotSequence(db, product) {
  return product?.lot_sequence_id ? read(db, 'ir.sequence', product.lot_sequence_id) ?? null : null;
}

/**
 * Odoo stock.lot.generate_lot_names: `count` names counting up from `firstLot`. The sequence's prefix and suffix are
 * kept aside, then the last group of digits is incremented keeping its width; a name without digits starts at 0.
 */
export function generateLotNames(firstLot, count, seq = null) {
  let [seqPrefix, seqSuffix] = seq ? sequencePrefixSuffix(seq) : ['', ''];
  let first = String(firstLot);
  if (!first.endsWith(seqSuffix)) seqSuffix = '';
  if (!first.startsWith(seqPrefix)) seqPrefix = '';
  if (seqSuffix) first = first.slice(0, -seqSuffix.length);
  if (seqPrefix && first.startsWith(seqPrefix)) first = first.slice(seqPrefix.length);
  const groups = first.match(/\d+/g);
  if (!groups) return generateLotNames(`${seqPrefix}${first}0${seqSuffix}`, count, seq);
  const initial = groups.at(-1);
  const parts = first.split(initial);
  const head = parts.slice(0, -1).join(initial);
  const tail = parts.at(-1);
  const start = BigInt(initial);
  return Array.from({ length: count }, (_, i) => `${seqPrefix}${head}${(start + BigInt(i)).toString().padStart(initial.length, '0')}${tail}${seqSuffix}`);
}

/**
 * After generating `count` lots from `firstLot`, move the product's sequence past them when the first one is the
 * number the sequence offered (Odoo stock.move.action_generate_lot_line_vals).
 *
 * Odoo 20 parity (stock/models/stock_move.py, saas-20.1): generate_lot_names counts the names up by 1, and the
 * sequence then moves to `first_number + len(lot_qties)` when the first name is first_number (the number the lot form
 * already took), or `first_number + increment + len(lot_qties)` when it is the number still on offer. `number_increment`
 * only locates the first name; it never multiplies the generated count, so no number is skipped. E.g. step 5, next 1,
 * names 1, 2, 3: next becomes 4 (not 9); after the lot form took 4 (next 9), names 4, 5: next becomes 6. Pinned in
 * src/lot-sequence-odoo20.test.js.
 */
export function advanceAfterGenerate(db, seq, firstLot, count) {
  if (!seq || !firstLot || !(count > 0)) return db;
  const increment = step(seq);
  // Odoo's first_number: one step back from the counter (the number the lot form took, when it took one).
  const firstNumber = nextNumber(seq) - increment;
  let finalNumber = firstNumber;
  // The names count up by 1 from the first one (generateLotNames), so the next free number is the first one + count.
  if (firstLot === sequenceNextChar(seq, firstNumber)) finalNumber = firstNumber + count;
  else if (firstLot === sequenceNextChar(seq, firstNumber + increment)) finalNumber = firstNumber + increment + count;
  return finalNumber === firstNumber ? db : write(db, 'ir.sequence', seq.id, { number_next_actual: finalNumber });
}

/**
 * Odoo product_template._inverse_serial_prefix_format: the sequence with this prefix, or a new one (padding 7).
 * An empty prefix clears the product's sequence, so its lots are named as before.
 */
export function lotSequenceForPrefix(db, prefix, productName) {
  if (!prefix) return { db, id: null };
  const existing = (db.records['ir.sequence'] ?? []).find((s) => (s.prefix ?? '') === prefix);
  if (existing) return { db, id: existing.id };
  const made = create(db, 'ir.sequence', {
    name: `${productName || 'Product'} Serial Sequence`, code: 'stock.lot.serial', prefix, suffix: '', padding: 7, number_increment: 1, number_next_actual: 1,
  });
  return { db: made.db, id: made.id };
}

/** Product vals with `serial_prefix_format` turned into `lot_sequence_id` when the prefix changed. */
export function applySerialPrefixFormat(db, vals, before = null) {
  if (!vals || !Object.hasOwn(vals, 'serial_prefix_format')) return { db, vals };
  const { serial_prefix_format: raw, ...rest } = vals;
  const prefix = raw == null ? '' : String(raw);
  const currentId = Object.hasOwn(rest, 'lot_sequence_id') ? rest.lot_sequence_id : before?.lot_sequence_id ?? null;
  const current = currentId ? read(db, 'ir.sequence', currentId) : null;
  if ((current?.prefix ?? '') === prefix) return { db, vals: rest };
  const found = lotSequenceForPrefix(db, prefix, rest.name ?? before?.name);
  return { db: found.db, vals: { ...rest, lot_sequence_id: found.id } };
}

const nonNegativeInteger = (v) => Number.isInteger(Number(v)) && Number(v) >= 0;

/**
 * Whether the writer may configure sequences (Odoo base.group_system; other users only read ir.sequence and stock
 * takes numbers with sudo). Only a server-side save names the writer's apps; a user limited to apps other than
 * Settings is held to the consumption rules below.
 */
const managesSequences = (ctx) => !ctx || ctx.isAdmin === true || !Array.isArray(ctx.apps) || ctx.apps.length === 0 || ctx.apps.includes('settings');
const CONFIG_FIELDS = ['name', 'code', 'prefix', 'suffix', 'padding', 'number_increment'];
const same = (a, b) => (a ?? '') === (b ?? '') || (a != null && b != null && String(a) === String(b));

/** Lot/serial names the save adds for products numbered by `seqId`: new lots and new transfer line names. */
function newLotNames(db, original, seqId) {
  const products = new Set((db.records.product ?? []).filter((p) => p.lot_sequence_id === seqId).map((p) => p.id));
  const names = new Set();
  if (!products.size) return names;
  const oldLots = new Set((original?.records?.['stock.lot'] ?? []).map((l) => l.id));
  for (const lot of db.records['stock.lot'] ?? []) if (!oldLots.has(lot.id) && products.has(lot.product_id) && lot.name) names.add(String(lot.name));
  const key = (m) => `${m.product_id}\u0000${m.lot_name}`;
  const oldLines = new Set((original?.records?.['stock.picking'] ?? []).flatMap((p) => (p.move_ids ?? []).filter((m) => m?.lot_name).map(key)));
  for (const p of db.records['stock.picking'] ?? []) {
    for (const m of p.move_ids ?? []) if (m?.lot_name && products.has(m.product_id) && !oldLines.has(key(m))) names.add(String(m.lot_name));
  }
  return names;
}

/**
 * Whether moving `before`'s next number to `after`'s is what stock does when it hands out numbers in this save: a lot
 * named with the next number (stock.lot._compute_name, next_by_id) or the names the Generate Serials/Lots wizard just
 * put on a transfer (stock.move.action_generate_lot_line_vals).
 */
function consumedBySave(db, original, before, after) {
  const prev = Number(before.number_next_actual ?? 1);
  const next = Number(after.number_next_actual);
  const names = newLotNames(db, original, before.id);
  if (!names.size) return false;
  try {
    if (next === prev + step(before) && names.has(sequenceNextChar(before, prev))) return true;
    for (const start of [prev - step(before), prev]) {
      const count = next - start;
      if (!(count >= 1 && count <= names.size)) continue;
      if (generateLotNames(sequenceNextChar(before, start), count, before).every((name) => names.has(name))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** Odoo ir.sequence access: only Settings users change sequences; stock only takes numbers from them. */
function sequenceAccessError(db, before, r, ctx) {
  if (managesSequences(ctx)) return null;
  const denied = 'Only Settings users can change sequences';
  if (!before) {
    // Odoo product_template._inverse_serial_prefix_format creates the sequence with sudo for a new Custom Lot/Serial.
    const template = r.code === 'stock.lot.serial' && Boolean(r.prefix) && (r.suffix ?? '') === '' && Number(r.padding) === 7
      && Number(r.number_increment) === 1 && Number(r.number_next_actual) === 1;
    return template && (db.records.product ?? []).some((p) => p.lot_sequence_id === r.id) ? null : denied;
  }
  if (CONFIG_FIELDS.some((f) => !same(before[f], r[f]))) return denied;
  if (Number(before.number_next_actual ?? 1) === Number(r.number_next_actual)) return null;
  return consumedBySave(db, ctx?.originalDb, before, r) ? null : denied;
}

export const lotSequenceModels = {
  'ir.sequence': {
    label: 'Sequences',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      code: { type: 'char', label: 'Sequence Code' },
      prefix: { type: 'char', label: 'Prefix', help: 'Prefix value of the record for the sequence' },
      suffix: { type: 'char', label: 'Suffix', help: 'Suffix value of the record for the sequence' },
      padding: { type: 'integer', label: 'Sequence Size', required: true, help: 'Zeros are added on the left of the next number to reach this size.' },
      number_increment: { type: 'integer', label: 'Step', required: true, help: 'The next number of the sequence will be incremented by this number' },
      number_next_actual: { type: 'integer', label: 'Next Number', required: true, help: 'Next number that will be used.' },
    },
    defaults: () => ({ prefix: '', suffix: '', padding: 0, number_increment: 1, number_next_actual: 1 }),
    guard: (db, before, r, ctx) => {
      const denied = sequenceAccessError(db, before, r, ctx);
      if (denied) return denied;
      if (!nonNegativeInteger(r.padding)) return 'Sequence size must be a nonnegative integer';
      if (!Number.isInteger(Number(r.number_increment)) || Number(r.number_increment) < 1) return 'Step must be a positive integer';
      if (!nonNegativeInteger(r.number_next_actual)) return 'Next number must be a nonnegative integer';
      if (!validSequenceAffixes(r)) return 'Invalid prefix or suffix for this sequence';
      return null;
    },
    protectDelete: (db, r, staged, ctx) => (managesSequences(ctx) ? null : 'Only Settings users can change sequences'),
    list: ['name', 'code', 'prefix', 'suffix', 'padding', 'number_increment', 'number_next_actual'],
    form: { title: 'name', groups: [['code', 'prefix', 'suffix'], ['padding', 'number_increment', 'number_next_actual']] },
  },
};
