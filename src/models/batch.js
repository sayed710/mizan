import { create, read, search, write } from '../orm.js';
import { inventoryFeature } from './inventory-features.js';
import { nextName, today } from './common.js';
import { models } from '../registry.js';
import { effectivePickingType, resolvePickingTypeId } from './stock-location.js';
import { countryIdFor } from './country.js';
import { lineDestination } from './putaway.js';
import { hasAllocationButton } from './allocation.js';

const doneQty = (l) => (l.quantity == null || l.quantity === '' ? Number(l.qty) || 0 : Number(l.quantity) || 0);
export const pickingTypeOf = (db, p) => p?.picking_type_id ?? resolvePickingTypeId(db, p);

/** Open or done (non-cancelled) batch containing `picking`, computed from `picking_lines`. */
export function pickingBatchId(db, picking) {
  if (!picking?.id) return null;
  return (db.records['stock.picking.batch'] ?? [])
    .find((b) => b.state !== 'cancel' && (b.picking_lines ?? []).some((l) => l.picking_id === picking.id))?.id ?? null;
}

/** Check numeric picking and line count limits against `maxPickings` / `maxLines` (0 = unlimited). */
export function batchCountsFit(pickingCount, lineCount, addPickingsCount, addLinesCount, maxPickings, maxLines) {
  if (maxPickings > 0 && pickingCount + addPickingsCount > maxPickings) return false;
  if (maxLines > 0 && lineCount > 0 && lineCount + addLinesCount > maxLines) return false;
  return true;
}

/** Check whether adding `addPickingsCount` transfers and `addLinesCount` lines fits `maxPickings` / `maxLines` (0 = unlimited). */
export function batchFitsLimits(existing, addPickingsCount, addLinesCount, maxPickings, maxLines) {
  const currentLines = existing.reduce((s, p) => s + (p.move_ids ?? []).length, 0);
  return batchCountsFit(existing.length, currentLines, addPickingsCount, addLinesCount, maxPickings, maxLines);
}

/** Confirm a draft batch transfer, validating its picking lines and assigning a sequence name. */
export function confirmBatch(db, batch) {
  const lines = batch.picking_lines || [];
  if (!lines.length) throw new Error('Batch transfer must contain at least one transfer');
  const company = batch.company_id ?? 1;
  const pickings = lines.map((l) => {
    const p = read(db, 'stock.picking', l.picking_id);
    if (!p) throw new Error(`Transfer ${l.picking_id} not found`);
    if (p.state === 'done') throw new Error(`Transfer ${p.name || p.id} is already done`);
    if ((p.company_id ?? 1) !== company) throw new Error('All transfers in a batch must belong to the same company');
    return p;
  });
  const types = new Set(pickings.map((p) => p.picking_type));
  if (types.size > 1) throw new Error('Cannot mix incoming and outgoing transfers in one batch');
  const opTypes = new Set(pickings.map((p) => pickingTypeOf(db, p)).filter(Boolean));
  if (opTypes.size > 1) throw new Error('All transfers in a batch must have the same operation type');
  const firstTypeId = pickingTypeOf(db, pickings[0]) ?? batch.picking_type_id ?? null;
  if (batch.picking_type_id && firstTypeId && batch.picking_type_id !== firstTypeId) {
    throw new Error('All transfers in a batch must have the same operation type');
  }
  const pickingIds = new Set(pickings.map((p) => p.id));
  const otherBatches = search(db, 'stock.picking.batch').filter(
    (b) => b.id !== batch.id && b.state !== 'cancel',
  );
  for (const other of otherBatches) {
    for (const l of other.picking_lines || []) {
      if (pickingIds.has(l.picking_id)) {
        throw new Error(`Transfer ${l.picking_id} is already in another open batch`);
      }
    }
  }
  const name = batch.name && batch.name !== 'New'
    ? batch.name
    : nextName(db, 'stock.picking.batch', 'BATCH/');
  return write(db, 'stock.picking.batch', batch.id, {
    name,
    state: 'in_progress',
    ...(firstTypeId && !batch.picking_type_id ? { picking_type_id: firstTypeId } : {}),
  });
}

/**
 * Validate each open transfer of a batch in line order (honoring its operation type's backorder policy),
 * leaving transfers with nothing done out of the batch and open, and close the batch.
 */
export function validateBatch(db, batch, options = {}) {
  const validate = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  let acc = db;
  const keptLines = [];
  for (const line of batch.picking_lines ?? []) {
    const picking = read(acc, 'stock.picking', line.picking_id);
    if (!picking) continue;
    if (['done', 'cancel'].includes(picking.state)) {
      keptLines.push(line);
      continue;
    }
    const hasDone = (picking.move_ids ?? []).some((l) => doneQty(l) > 0);
    if (!hasDone) continue;
    acc = validate.run(acc, picking, undefined, options).db;
    keptLines.push(line);
  }
  if (!keptLines.length) throw new Error('Set the quantities done before validating (or cancel the transfer)');
  const anyUnfinished = keptLines.some((line) => !['done', 'cancel'].includes(read(acc, 'stock.picking', line.picking_id)?.state));
  if (anyUnfinished) return write(acc, 'stock.picking.batch', batch.id, { picking_lines: keptLines });
  const allCancelled = keptLines.every((line) => read(acc, 'stock.picking', line.picking_id)?.state === 'cancel');
  return write(acc, 'stock.picking.batch', batch.id, {
    picking_lines: keptLines,
    state: allCancelled ? 'cancel' : 'done',
  });
}

export function validateCandidates(db, pickingIds, options = {}) {
  const { allowInBatch = false, requireReady = false, sameTypeMessage = null } = options;
  if (!pickingIds?.length) throw new Error('Select at least one transfer first');
  const pickings = pickingIds.map((id) => {
    const p = read(db, 'stock.picking', id);
    if (!p) throw new Error(`Transfer ${id} not found`);
    return p;
  });
  const doneNames = pickings.filter((p) => p.state === 'done').map((p) => p.name || `#${p.id}`);
  if (doneNames.length) throw new Error(`Cannot add done transfer(s) to a batch: ${doneNames.join(', ')}`);
  const cancelNames = pickings.filter((p) => p.state === 'cancel').map((p) => p.name || `#${p.id}`);
  if (cancelNames.length) throw new Error(`Cannot add cancelled transfer(s) to a batch: ${cancelNames.join(', ')}`);
  if (requireReady) {
    const waitNames = pickings.filter((p) => p.state !== 'ready').map((p) => p.name || `#${p.id}`);
    if (waitNames.length) throw new Error(`Only ready transfers can be added to a wave: ${waitNames.join(', ')}`);
  }
  if (!allowInBatch) {
    const batchedNames = pickings.filter((p) => pickingBatchId(db, p) != null).map((p) => p.name || `#${p.id}`);
    if (batchedNames.length) throw new Error(`Transfer(s) already in a batch: ${batchedNames.join(', ')}`);
  }
  const companies = new Set(pickings.map((p) => p.company_id ?? 1));
  if (companies.size > 1) throw new Error('All transfers in a batch must belong to the same company');
  const codes = new Set(pickings.map((p) => p.picking_type));
  const typeIds = new Set(pickings.map((p) => pickingTypeOf(db, p)).filter(Boolean));
  if ((codes.size > 1 || typeIds.size > 1) && sameTypeMessage) throw new Error(sameTypeMessage);
  if (codes.size > 1) throw new Error('Cannot mix incoming and outgoing transfers in one batch');
  if (typeIds.size > 1) throw new Error('All transfers in a batch must have the same operation type');
  return { pickings, company: pickings[0].company_id ?? 1, code: pickings[0].picking_type, typeId: [...typeIds][0] ?? null };
}

/** Add selected transfers to a new batch or an existing draft/in-progress batch of the same operation type and company. */
export function addToBatch(db, pickingIds, values = {}) {
  const { company, code, typeId } = validateCandidates(db, pickingIds);
  const mode = values?.mode ?? (values?.batch_id != null ? 'existing' : 'new');
  if (mode === 'existing') {
    const batch = values?.batch_id ? read(db, 'stock.picking.batch', values.batch_id) : null;
    if (!batch || batch.is_wave || !['draft', 'in_progress'].includes(batch.state)) {
      throw new Error('Select a draft or in-progress batch transfer');
    }
    if ((batch.company_id ?? 1) !== company) {
      throw new Error('All transfers in a batch must belong to the same company');
    }
    if (batch.picking_type_id && typeId && batch.picking_type_id !== typeId) {
      throw new Error('All transfers in a batch must have the same operation type');
    }
    const existing = (batch.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter(Boolean);
    if (existing.some((p) => p.picking_type !== code)) {
      throw new Error('Cannot mix incoming and outgoing transfers in one batch');
    }
    if (typeId && existing.some((p) => pickingTypeOf(db, p) && pickingTypeOf(db, p) !== typeId)) {
      throw new Error('All transfers in a batch must have the same operation type');
    }
    const nextDb = write(db, 'stock.picking.batch', batch.id, {
      picking_lines: [...(batch.picking_lines ?? []), ...pickingIds.map((picking_id) => ({ picking_id }))],
      ...(!batch.picking_type_id && typeId ? { picking_type_id: typeId } : {}),
    });
    return { db: nextDb, go: `#/inventory/batches/${batch.id}` };
  }
  const res = create(db, 'stock.picking.batch', {
    company_id: company,
    picking_type_id: typeId,
    user_id: values?.user_id ?? null,
    state: 'draft',
    picking_lines: pickingIds.map((picking_id) => ({ picking_id })),
  });
  return { db: res.db, go: `#/inventory/batches/${res.id}` };
}

function addToBatchWizard(db, ids) {
  const { company, code, typeId } = validateCandidates(db, ids);
  return {
    title: 'Add to Batch',
    fields: [
      {
        name: 'mode',
        type: 'selection',
        label: 'Add to',
        required: true,
        options: [['new', 'A New Batch Transfer'], ['existing', 'An Existing Batch Transfer']],
        default: 'new',
      },
      {
        name: 'batch_id',
        type: 'many2one',
        relation: 'stock.picking.batch',
        label: 'Batch Transfer',
        invisible: (v) => v.mode !== 'existing',
        required: (v) => v.mode === 'existing',
        domain: (b) => {
          if (b.is_wave || !['draft', 'in_progress'].includes(b.state) || (b.company_id ?? 1) !== company) return false;
          if (b.picking_type_id && typeId && b.picking_type_id !== typeId) return false;
          const existing = (b.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter(Boolean);
          return !existing.some((p) => p.picking_type !== code || (typeId && pickingTypeOf(db, p) && pickingTypeOf(db, p) !== typeId));
        },
      },
      {
        name: 'user_id',
        type: 'many2one',
        relation: 'hr.employee',
        label: 'Responsible',
        invisible: (v) => v.mode !== 'new',
      },
    ],
  };
}

export function destGroupKey(db, p) {
  const partner = p.partner_id ? read(db, 'res.partner', p.partner_id) : null;
  const country = partner ? (partner.country_id ?? countryIdFor(db, partner.country) ?? partner.country ?? null) : null;
  if (country != null && country !== '') return `c:${country}`;
  if (p.picking_type !== 'internal') return 'none';
  const dests = [...new Set((p.move_ids ?? []).map((m) => lineDestination(p, m)).filter(Boolean))];
  return `l:${dests.length === 1 ? dests[0] : (p.location_dest_id ?? '')}`;
}

/** Deterministically add a newly ready transfer to the first matching draft/in-progress auto batch, or create one. */
export function autoBatchPicking(db, picking) {
  if (!picking?.id || picking.state !== 'ready') return db;
  if (pickingBatchId(db, picking) != null) return db;
  const type = effectivePickingType(db, picking);
  if (!type?.auto_batch) return db;
  const company = picking.company_id ?? 1;
  const maxPickings = Number(type.batch_max_pickings) || 0;
  const maxLines = Number(type.batch_max_lines) || 0;
  const lineCount = (picking.move_ids ?? []).length;
  const targetDest = type.batch_group_by_destination ? destGroupKey(db, picking) : null;
  const autoConfirm = Boolean(type.batch_auto_confirm);
  const allowedStates = autoConfirm ? ['draft', 'in_progress'] : ['draft'];

  const matches = (db.records['stock.picking.batch'] ?? [])
    .filter((b) => b.is_auto === true && !b.is_wave && allowedStates.includes(b.state) && (b.company_id ?? 1) === company && b.picking_type_id === type.id)
    .filter((b) => !(picking.backorder_id && (b.picking_lines ?? []).some((l) => l.picking_id === picking.backorder_id)))
    .filter((b) => {
      const existing = (b.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter(Boolean);
      if (!batchFitsLimits(existing, 1, lineCount, maxPickings, maxLines)) return false;
      if (type.batch_group_by_partner && existing.some((p) => (p.partner_id ?? null) !== (picking.partner_id ?? null))) return false;
      if (type.batch_group_by_destination && existing.some((p) => destGroupKey(db, p) !== targetDest)) return false;
      if (type.batch_group_by_src_loc && existing.some((p) => (p.location_id ?? null) !== (picking.location_id ?? null))) return false;
      if (type.batch_group_by_dest_loc && existing.some((p) => (p.location_dest_id ?? null) !== (picking.location_dest_id ?? null))) return false;
      return true;
    })
    .sort((a, b) => a.id - b.id);

  if (matches.length) {
    const target = matches[0];
    return write(db, 'stock.picking.batch', target.id, {
      picking_lines: [...(target.picking_lines ?? []), { picking_id: picking.id }],
    });
  }
  return create(db, 'stock.picking.batch', {
    company_id: company,
    picking_type_id: type.id,
    state: autoConfirm ? 'in_progress' : 'draft',
    ...(autoConfirm ? { name: nextName(db, 'stock.picking.batch', 'BATCH/') } : {}),
    is_auto: true,
    picking_lines: [{ picking_id: picking.id }],
  }).db;
}

export const batchModels = {
  'stock.picking.batch': {
    label: 'Batch Transfers',
    fields: {
      name: { type: 'char', label: 'Batch Transfer', required: true },
      user_id: { type: 'many2one', relation: 'hr.employee', label: 'Responsible' },
      user: { type: 'char', label: 'Legacy Responsible', readonly: true, hideWhen: (r) => !r?.user },
      picking_type_id: { type: 'many2one', relation: 'stock.picking.type', label: 'Operation Type' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true },
      is_auto: { type: 'boolean', label: 'Automatic Batch', readonly: true, hidden: true },
      is_wave: { type: 'boolean', label: 'Wave Transfer', readonly: true },
      description: { type: 'char', label: 'Description' },
      scheduled_date: { type: 'date', label: 'Scheduled Date' },
      state: {
        type: 'selection',
        label: 'Status',
        tracking: true,
        options: [
          ['draft', 'Draft'],
          ['in_progress', 'In Progress'],
          ['done', 'Done'],
          ['cancel', 'Cancelled'],
        ],
      },
      picking_lines: {
        type: 'one2many',
        label: 'Transfers',
        fields: {
          picking_id: { type: 'many2one', relation: 'stock.picking', label: 'Transfer' },
        },
        newLine: () => ({ picking_id: null }),
      },
    },
    defaults: () => ({
      name: 'New',
      scheduled_date: today(),
      state: 'draft',
      picking_lines: [],
      is_auto: false,
      is_wave: false,
      description: '',
    }),
    createDefaults: (db, vals = {}) => {
      const firstId = vals.picking_lines?.[0]?.picking_id;
      const first = firstId ? read(db, 'stock.picking', firstId) : null;
      if (!first) return {};
      return {
        ...(vals.picking_type_id === undefined ? { picking_type_id: pickingTypeOf(db, first) } : {}),
        ...(vals.company_id === undefined ? { company_id: first.company_id ?? 1 } : {}),
      };
    },
    onchange: (r, key, db) => {
      if (key === 'picking_lines' && !r.picking_type_id && r.picking_lines?.length) {
        const first = read(db, 'stock.picking', r.picking_lines[0].picking_id);
        if (first) return { picking_type_id: pickingTypeOf(db, first), company_id: first.company_id ?? r.company_id ?? 1 };
      }
      return {};
    },
    guard: (db, before, batch) => {
      if (before && Boolean(before.is_wave) !== Boolean(batch.is_wave)) {
        return 'Wave status cannot be changed after creation';
      }
      const company = batch.company_id ?? 1;
      if (batch.picking_type_id) {
        const type = read(db, 'stock.picking.type', batch.picking_type_id);
        if (!type || (type.company_id ?? 1) !== company) return 'Select an operation type in the batch company';
      }
      const pickings = (batch.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter(Boolean);
      if (pickings.some((p) => (p.company_id ?? 1) !== company)) return 'All transfers in a batch must belong to the same company';
      if ((batch.is_wave || batch.state !== 'draft') && pickings.length) {
        const codes = new Set(pickings.map((p) => p.picking_type));
        const typeIds = new Set(pickings.map((p) => pickingTypeOf(db, p)).filter(Boolean));
        if (codes.size > 1 || typeIds.size > 1 || (batch.picking_type_id && pickings.some((p) => pickingTypeOf(db, p) && pickingTypeOf(db, p) !== batch.picking_type_id))) {
          return 'All transfers in a batch must have the same operation type';
        }
      }
      if (batch.state !== 'cancel') {
        const ids = new Set((batch.picking_lines ?? []).map((l) => l.picking_id).filter(Boolean));
        const clash = (db.records['stock.picking.batch'] ?? []).find((other) => other.id !== batch.id && other.state !== 'cancel' && (other.picking_lines ?? []).some((l) => ids.has(l.picking_id)));
        if (clash) return 'A transfer cannot belong to two open batches or waves';
      }
      return null;
    },
    onWrite: (db, after, _before, vals) => {
      if (!['draft', 'in_progress'].includes(after?.state) || !vals?.picking_lines || !(after.picking_lines ?? []).length) return db;
      const stateOf = (line) => read(db, 'stock.picking', line.picking_id)?.state;
      const live = after.picking_lines.filter((l) => stateOf(l) !== 'cancel');
      if (!live.length) return write(db, 'stock.picking.batch', after.id, { state: 'cancel' });
      if (live.every((l) => stateOf(l) === 'done')) return write(db, 'stock.picking.batch', after.id, { state: 'done' });
      return db;
    },
    filters: [[
      { id: 'draft', label: 'Draft', fn: (r) => r.state === 'draft' },
      { id: 'in_progress', label: 'In Progress', fn: (r) => r.state === 'in_progress' },
      { id: 'done', label: 'Done', fn: (r) => r.state === 'done' },
    ]],
    kanban: { title: 'name', lines: ['user_id', 'picking_type_id', 'scheduled_date'], badge: 'state' },
    list: ['name', 'description', 'user_id', 'picking_type_id', 'scheduled_date', 'company_id', 'state'],
    form: {
      statusbar: 'state',
      lockedWhen: (r) => r.state === 'done' || r.state === 'cancel',
      buttons: [
        {
          label: 'Confirm',
          primary: true,
          when: (r) => r.state === 'draft',
          run: (db, r) => ({ db: confirmBatch(db, r) }),
        },
        {
          label: 'Validate',
          primary: true,
          when: (r) => r.state === 'in_progress',
          run: (db, r, _a, options) => ({ db: validateBatch(db, r, options) }),
        },
        {
          label: 'Cancel',
          when: (r) => r.state !== 'done' && r.state !== 'cancel',
          run: (db, r) => ({ db: write(db, 'stock.picking.batch', r.id, { state: 'cancel' }) }),
        },
        { label: 'Print', when: (r) => (r.picking_lines ?? []).length > 0, run: (db, r) => ({ db, go: `#/print/stock.picking.batch/${r.id}` }) },
        {
          label: 'Allocation',
          when: (r, db) => {
            if (!r?.id || r.state === 'cancel') return false;
            const pickings = (r.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter((p) => p && p.state !== 'cancel');
            return pickings.length > 0 && hasAllocationButton(db, pickings);
          },
          run: (db, r) => {
            const ids = (r.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter((p) => p && p.state !== 'cancel').map((p) => p.id);
            return { db, go: `#/inventory/allocation?ids=${ids.join(',')}` };
          },
        },
      ],
      smart: [{ label: 'Transfers', model: 'stock.picking', field: 'id', ids: (db, r) => (r?.picking_lines ?? []).map((l) => l.picking_id).filter(Boolean), target: 'inventory/transfers' }],
      title: 'name',
      groups: [['user_id', 'user', 'picking_type_id', 'description'], ['scheduled_date', 'company_id', 'is_wave']],
      tabs: [{ label: 'Transfers', fields: ['picking_lines'] }],
      chatter: true,
    },
  },
};

/** Add computed `batch_id`, batch completion sync, and the "Add to Batch" list action to `stock.picking`. */
export function extendPickingForBatch(base) {
  return {
    ...base,
    fields: {
      ...base.fields,
      batch_id: { type: 'many2one', relation: 'stock.picking.batch', label: 'Batch Transfer', readonly: true, hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_picking_batch') && !r?.batch_id, compute: (r, db) => pickingBatchId(db, r) },
    },
    onWrite: (db, after, before, vals) => {
      let next = base.onWrite?.(db, after, before, vals) ?? db;
      if (after?.state === 'done' && before?.state !== 'done') {
        const stateOf = (line) => read(next, 'stock.picking', line.picking_id)?.state;
        for (const batch of search(next, 'stock.picking.batch')) {
          if (!['draft', 'in_progress'].includes(batch.state)) continue;
          if (!(batch.picking_lines ?? []).some((l) => l.picking_id === after.id)) continue;
          const live = (batch.picking_lines ?? []).filter((l) => stateOf(l) !== 'cancel');
          if (live.length && live.every((l) => stateOf(l) === 'done')) {
            const name = batch.name && batch.name !== 'New' ? batch.name : nextName(next, 'stock.picking.batch', 'BATCH/');
            next = write(next, 'stock.picking.batch', batch.id, { name, state: 'done' });
          }
        }
      }
      return next;
    },
    listActions: [
      ...(base.listActions ?? []),
      {
        label: 'Add to Batch',
        requiresSelection: true,
        wizard: (db, ids) => addToBatchWizard(db, ids),
        run: (db, ids, values) => addToBatch(db, ids, values),
      },
    ],
    form: {
      ...base.form,
      groups: base.form.groups.map((g, i) => (i === 1 ? [...g, 'batch_id'] : g)),
    },
  };
}
