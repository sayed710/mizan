import { create, read, search, write } from '../orm.js';
import { inventoryFeature } from './inventory-features.js';
import { today } from './common.js';
import { effectivePickingType, resolvePickingTypeId } from './stock-location.js';
import { autoBatchPicking, batchCountsFit, confirmBatch, destGroupKey, pickingTypeOf, validateCandidates } from './batch.js';
import { countryIdFor } from './country.js';
import { categoryPath } from './productconfig-helpers.js';
import { locationCompleteName } from './location-fields.js';

let suppressAutoBatchDepth = 0;

function withSuppressAutoBatch(fn) {
  suppressAutoBatchDepth += 1;
  try {
    return fn();
  } finally {
    suppressAutoBatchDepth -= 1;
  }
}

/** Open quantity of a transfer line (`quantity` when entered, else `qty`). */
export const openLineQty = (l) => (l.quantity == null || l.quantity === '' ? Number(l.qty) || 0 : Number(l.quantity) || 0);

/** Open (draft or in-progress) wave containing `picking`, or null. */
export function openWaveForPicking(db, picking) {
  if (!picking?.id) return null;
  return (db.records['stock.picking.batch'] ?? []).find(
    (b) => b.is_wave === true && b.state !== 'cancel' && (b.picking_lines ?? []).some((l) => l.picking_id === picking.id),
  ) ?? null;
}

function openNormalBatchForPicking(db, picking) {
  if (!picking?.id) return null;
  return (db.records['stock.picking.batch'] ?? []).find(
    (b) => !b.is_wave && ['draft', 'in_progress'].includes(b.state) && (b.picking_lines ?? []).some((l) => l.picking_id === picking.id),
  ) ?? null;
}

function waitingSuccessors(db, pickingId) {
  const specs = [];
  let previous = pickingId;
  const seen = new Set([pickingId]);
  for (;;) {
    const p = search(db, 'stock.picking').find((r) => r.move_orig_picking_id === previous && r.state === 'waiting');
    if (!p || seen.has(p.id)) return specs;
    seen.add(p.id);
    specs.push(p);
    previous = p.id;
  }
}

const lineKey = (m) => `${m.product_id}|${m.so_line ?? ''}|${m.po_line ?? ''}`;

/** Share a waiting step's moves between the split and the remaining transfer. */
function splitSuccessorMoves(stepMoves, origMoves, chosenIndices, chosenLines) {
  if (stepMoves.length === origMoves.length && stepMoves.every((m, i) => lineKey(m) === lineKey(origMoves[i]) && Number(m.qty) === Number(origMoves[i].qty))) {
    const chosenSet = new Set(chosenIndices);
    return {
      stepChosen: stepMoves.filter((_, i) => chosenSet.has(i)).map((m) => ({ ...m })),
      stepRemaining: stepMoves.filter((_, i) => !chosenSet.has(i)).map((m) => ({ ...m })),
    };
  }
  // The first step can be reserved by lot while the next one still has the original line without a lot.
  const needed = chosenLines.map((m) => ({ key: lineKey(m), lot: m.lot_name || '', qty: Number(m.qty) || 0 }));
  const taken = stepMoves.map(() => 0);
  for (const sameLot of [true, false]) {
    for (const want of needed) {
      for (const [i, m] of stepMoves.entries()) {
        const free = (Number(m.qty) || 0) - taken[i];
        if (want.qty <= 1e-8 || free <= 1e-8 || lineKey(m) !== want.key) continue;
        if (sameLot ? (m.lot_name || '') !== want.lot : m.lot_name) continue;
        const part = Math.min(free, want.qty);
        taken[i] += part;
        want.qty -= part;
      }
    }
  }
  return {
    stepChosen: stepMoves.flatMap((m, i) => (taken[i] > 1e-8 ? [{ ...m, qty: taken[i] }] : [])),
    stepRemaining: stepMoves.flatMap((m, i) => ((Number(m.qty) || 0) - taken[i] > 1e-8 ? [{ ...m, qty: (Number(m.qty) || 0) - taken[i] }] : [])),
  };
}

/** Move `chosenIndices` of `picking.move_ids` to a new ready transfer (no origin, no backorder_id), splitting any waiting route chain. */
function splitPickingLines(db, picking, chosenIndices) {
  const moves = picking.move_ids ?? [];
  const chosenSet = new Set(chosenIndices);
  const chosenLines = moves.filter((_, i) => chosenSet.has(i)).map((m) => ({ ...m }));
  const remainingLines = moves.filter((_, i) => !chosenSet.has(i)).map((m) => ({ ...m }));
  const suffix = waitingSuccessors(db, picking.id);
  const typeId = picking.picking_type_id ?? resolvePickingTypeId(db, picking) ?? null;

  const created = withSuppressAutoBatch(() => create(db, 'stock.picking', {
    company_id: picking.company_id ?? 1,
    picking_type: picking.picking_type,
    picking_type_id: typeId,
    partner_id: picking.partner_id ?? null,
    location_id: picking.location_id ?? null,
    location_dest_id: picking.location_dest_id ?? null,
    scheduled_date: picking.scheduled_date ?? today(),
    ...(picking.manual_scheduled_date ? { manual_scheduled_date: picking.manual_scheduled_date } : {}),
    origin: '',
    backorder_id: null,
    return_of: picking.return_of ?? null,
    sale_id: picking.sale_id ?? null,
    purchase_id: picking.purchase_id ?? null,
    ...(picking.repair_id != null ? { repair_id: picking.repair_id } : {}),
    carrier_id: picking.carrier_id ?? null,
    ...(picking.priority != null ? { priority: picking.priority } : {}),
    ...(picking.warehouse_id != null ? { warehouse_id: picking.warehouse_id } : {}),
    ...(picking.warehouse_route ? { warehouse_route: true } : {}),
    ...(picking.move_orig_picking_id != null ? { move_orig_picking_id: picking.move_orig_picking_id } : {}),
    state: 'ready',
    move_ids: chosenLines,
  }));

  let nextDb = write(created.db, 'stock.picking', picking.id, { move_ids: remainingLines });
  let prevId = created.id;
  for (const step of suffix) {
    const { stepChosen, stepRemaining } = splitSuccessorMoves(step.move_ids ?? [], moves, chosenIndices, chosenLines);
    nextDb = write(nextDb, 'stock.picking', step.id, { move_ids: stepRemaining });
    const stepRes = withSuppressAutoBatch(() => create(nextDb, 'stock.picking', {
      company_id: step.company_id ?? picking.company_id ?? 1,
      picking_type: step.picking_type,
      picking_type_id: step.picking_type_id ?? resolvePickingTypeId(nextDb, step) ?? null,
      partner_id: step.partner_id ?? picking.partner_id ?? null,
      location_id: step.location_id ?? null,
      location_dest_id: step.location_dest_id ?? null,
      scheduled_date: step.scheduled_date ?? picking.scheduled_date ?? today(),
      ...(step.manual_scheduled_date ? { manual_scheduled_date: step.manual_scheduled_date } : {}),
      origin: '',
      backorder_id: null,
      return_of: step.return_of ?? null,
      sale_id: step.sale_id ?? picking.sale_id ?? null,
      purchase_id: step.purchase_id ?? picking.purchase_id ?? null,
      ...(step.repair_id != null ? { repair_id: step.repair_id } : {}),
      carrier_id: step.carrier_id ?? picking.carrier_id ?? null,
      ...(step.warehouse_id != null ? { warehouse_id: step.warehouse_id } : {}),
      ...(step.warehouse_route ? { warehouse_route: true } : {}),
      move_orig_picking_id: prevId,
      state: 'waiting',
      move_ids: stepChosen,
    }));
    nextDb = stepRes.db;
    prevId = stepRes.id;
  }
  return { db: nextDb, pickingId: created.id };
}

/** Remove `pickingId` from its open normal batch, cancelling the batch if it was automatic and left empty. */
function detachFromNormalBatch(db, pickingId) {
  const picking = read(db, 'stock.picking', pickingId);
  const batch = openNormalBatchForPicking(db, picking);
  if (!batch) return db;
  const remaining = (batch.picking_lines ?? []).filter((l) => l.picking_id !== pickingId);
  if (!remaining.length && batch.is_auto === true) {
    return write(db, 'stock.picking.batch', batch.id, { picking_lines: [], state: 'cancel' });
  }
  return write(db, 'stock.picking.batch', batch.id, { picking_lines: remaining });
}

function validateWaveCandidates(db, pickingIds) {
  const result = validateCandidates(db, pickingIds, {
    allowInBatch: true,
    requireReady: true,
    sameTypeMessage: 'The selected transfers should belong to the same operation type',
  });
  const wavedNames = result.pickings.filter((p) => openWaveForPicking(db, p) != null).map((p) => p.name || `#${p.id}`);
  if (wavedNames.length) throw new Error(`Transfer(s) already in an open wave: ${wavedNames.join(', ')}`);
  return result;
}

/** Start a draft wave as soon as it gets lines, unless its operation type turned auto-confirm off. */
function confirmWave(db, waveId) {
  const wave = read(db, 'stock.picking.batch', waveId);
  const type = wave.picking_type_id ? read(db, 'stock.picking.type', wave.picking_type_id) : null;
  return wave.state === 'draft' && (!type || type.batch_auto_confirm) ? confirmBatch(db, wave) : db;
}

/** Add selected transfer lines (`[{ picking_id, index }]`) to a new in-progress wave or an existing open wave. */
export function addToWave(db, lines, values = {}) {
  if (!Array.isArray(lines) || !lines.length) throw new Error('Select at least one line to add to a wave');
  const seen = new Set();
  const deduped = [];
  for (const item of lines) {
    const pid = Number(item?.picking_id);
    const idx = Number(item?.index);
    if (!Number.isInteger(pid) || !Number.isInteger(idx)) throw new Error('Select a valid transfer line');
    const key = `${pid}:${idx}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ picking_id: pid, index: idx });
  }
  const pickingIds = [];
  const indicesByPicking = new Map();
  for (const { picking_id, index } of deduped) {
    if (!indicesByPicking.has(picking_id)) {
      indicesByPicking.set(picking_id, []);
      pickingIds.push(picking_id);
    }
    indicesByPicking.get(picking_id).push(index);
  }
  const { pickings, company, typeId } = validateWaveCandidates(db, pickingIds);
  for (const p of pickings) {
    const moves = p.move_ids ?? [];
    for (const idx of indicesByPicking.get(p.id)) {
      if (idx < 0 || idx >= moves.length) throw new Error('Select a valid transfer line');
    }
  }

  const mode = values?.mode ?? (values?.wave_id != null ? 'existing' : 'new');
  let targetWave = null;
  if (mode === 'existing') {
    targetWave = values?.wave_id ? read(db, 'stock.picking.batch', values.wave_id) : null;
    if (!targetWave || !targetWave.is_wave || !['draft', 'in_progress'].includes(targetWave.state)) {
      throw new Error('Select a draft or in-progress wave transfer');
    }
    if ((targetWave.company_id ?? 1) !== company) {
      throw new Error('All transfers in a batch must belong to the same company');
    }
    const existing = (targetWave.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter(Boolean);
    const incompatible = pickings.filter((p) => {
      const pType = pickingTypeOf(db, p);
      if (targetWave.picking_type_id && pType && pType !== targetWave.picking_type_id) return true;
      return existing.some((e) => e.picking_type !== p.picking_type || (pType && pickingTypeOf(db, e) && pickingTypeOf(db, e) !== pType));
    });
    if (incompatible.length) {
      const badNames = incompatible.map((p) => p.name || `#${p.id}`).join(', ');
      throw new Error(`Cannot add ${badNames} to ${targetWave.name || `#${targetWave.id}`}: incompatible operation type`);
    }
  }

  let nextDb = db;
  const joinedLines = [];
  for (const pickingId of pickingIds) {
    const picking = read(nextDb, 'stock.picking', pickingId);
    const chosen = indicesByPicking.get(pickingId);
    if (chosen.length === (picking.move_ids ?? []).length) {
      nextDb = detachFromNormalBatch(nextDb, pickingId);
      joinedLines.push({ picking_id: pickingId });
    } else {
      const split = splitPickingLines(nextDb, picking, chosen);
      nextDb = split.db;
      joinedLines.push({ picking_id: split.pickingId });
    }
  }

  if (mode === 'existing') {
    nextDb = write(nextDb, 'stock.picking.batch', targetWave.id, {
      picking_lines: [...(targetWave.picking_lines ?? []), ...joinedLines],
      ...(!targetWave.picking_type_id && typeId ? { picking_type_id: typeId } : {}),
    });
    return { db: confirmWave(nextDb, targetWave.id), go: `#/inventory/waves/${targetWave.id}` };
  }
  const created = create(nextDb, 'stock.picking.batch', {
    company_id: company,
    picking_type_id: typeId,
    user_id: values?.user_id ?? null,
    is_wave: true,
    picking_lines: joinedLines,
  });
  return { db: confirmWave(created.db, created.id), go: `#/inventory/waves/${created.id}` };
}

function addToWaveWizard(db, pickingIds) {
  const { pickings, company, code, typeId } = validateWaveCandidates(db, pickingIds);
  const openLines = pickings.flatMap((p) => (p.move_ids ?? []).flatMap((m, index) => {
    const qty = openLineQty(m);
    if (qty <= 0) return [];
    return [{
      selected: true,
      picking_id: p.id,
      product_id: m.product_id,
      lot_name: m.lot_name ?? '',
      qty,
      index,
    }];
  }));
  if (!openLines.length) throw new Error('No open lines found on the selected transfer(s)');
  return {
    title: 'Add to Wave',
    fields: [
      {
        name: 'line_ids',
        type: 'one2many',
        label: 'Operations',
        noAdd: true,
        noDelete: true,
        fields: {
          selected: { type: 'boolean', label: 'Add' },
          picking_id: { type: 'many2one', relation: 'stock.picking', label: 'Transfer', displayOnly: true },
          product_id: { type: 'many2one', relation: 'product', label: 'Product', displayOnly: true },
          lot_name: { type: 'char', label: 'Lot/Serial Number', displayOnly: true },
          qty: { type: 'float', label: 'Quantity', displayOnly: true },
          index: { type: 'integer', label: 'Index', hidden: true },
        },
        default: openLines,
      },
      {
        name: 'mode',
        type: 'selection',
        label: 'Add to',
        required: true,
        options: [['new', 'A New Wave Transfer'], ['existing', 'An Existing Wave Transfer']],
        default: 'new',
      },
      {
        name: 'wave_id',
        type: 'many2one',
        relation: 'stock.picking.batch',
        label: 'Wave Transfer',
        invisible: (v) => v.mode !== 'existing',
        required: (v) => v.mode === 'existing',
        domain: (b) => {
          if (!b.is_wave || !['draft', 'in_progress'].includes(b.state) || (b.company_id ?? 1) !== company) return false;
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

function runAddToWaveWizard(db, _pickingIds, values = {}) {
  const chosen = Array.isArray(values.line_ids)
    ? values.line_ids.filter((l) => l?.selected).map(({ picking_id, index }) => ({ picking_id, index }))
    : (values.lines ?? []);
  return addToWave(db, chosen, values);
}

/** Merge two or more open batch or wave transfers of the same kind, operation type and company into the first one. */
export function mergeBatches(db, ids) {
  const uniqueIds = [...new Set((ids ?? []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  if (uniqueIds.length < 2) throw new Error('Please select at least two batch/wave transfers to merge.');
  const batches = uniqueIds.map((id) => {
    const b = read(db, 'stock.picking.batch', id);
    if (!b) throw new Error(`Batch transfer ${id} not found`);
    return b;
  });
  if (batches.some((b) => !['draft', 'in_progress'].includes(b.state))) {
    throw new Error('You cannot merge done or cancelled batch/wave transfers.');
  }
  if (new Set(batches.map((b) => Boolean(b.is_wave))).size > 1) {
    throw new Error('Batch transfers cannot be merged with wave transfers and vice versa.');
  }
  if (new Set(batches.map((b) => b.company_id ?? 1)).size > 1) {
    throw new Error('All transfers in a batch must belong to the same company');
  }
  const allPickings = batches.flatMap((b) => (b.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter(Boolean));
  const explicitTypes = new Set(batches.map((b) => b.picking_type_id).filter(Boolean));
  const pickingTypes = new Set(allPickings.map((p) => pickingTypeOf(db, p)).filter(Boolean));
  const codes = new Set(allPickings.map((p) => p.picking_type).filter(Boolean));
  if (new Set([...explicitTypes, ...pickingTypes]).size > 1 || codes.size > 1) {
    throw new Error('All transfers in a batch must have the same operation type');
  }

  const target = batches[0];
  const mergedSeen = new Set();
  const mergedLines = [];
  for (const b of batches) {
    for (const l of b.picking_lines ?? []) {
      if (!l.picking_id || mergedSeen.has(l.picking_id)) continue;
      mergedSeen.add(l.picking_id);
      mergedLines.push({ picking_id: l.picking_id });
    }
  }
  let nextDb = db;
  for (const other of batches.slice(1)) {
    nextDb = write(nextDb, 'stock.picking.batch', other.id, { picking_lines: [], state: 'cancel' });
  }
  const resolvedTypeId = target.picking_type_id ?? [...explicitTypes, ...pickingTypes][0] ?? null;
  return write(nextDb, 'stock.picking.batch', target.id, {
    picking_lines: mergedLines,
    ...(resolvedTypeId && !target.picking_type_id ? { picking_type_id: resolvedTypeId } : {}),
  });
}

function nearestWaveLocationId(db, locId, allowedIds) {
  if (!locId || !allowedIds?.length) return null;
  const allowed = new Set(allowedIds);
  const seen = new Set();
  let cur = read(db, 'stock.location', locId);
  while (cur && !seen.has(cur.id)) {
    if (allowed.has(cur.id)) return cur.id;
    seen.add(cur.id);
    cur = cur.parent_id ? read(db, 'stock.location', cur.parent_id) : null;
  }
  return null;
}

function destGroupLabel(db, p) {
  const partner = p.partner_id ? read(db, 'res.partner', p.partner_id) : null;
  const countryId = partner ? (partner.country_id ?? countryIdFor(db, partner.country)) : null;
  if (countryId) return read(db, 'res.country', countryId)?.name ?? '';
  if (partner?.country) return String(partner.country);
  if (p.picking_type === 'internal' && p.location_dest_id) {
    const loc = read(db, 'stock.location', p.location_dest_id);
    return loc ? locationCompleteName(db, loc) : '';
  }
  return '';
}

function locationLabel(db, locId) {
  const loc = locId ? read(db, 'stock.location', locId) : null;
  return loc ? (loc.display_name ?? locationCompleteName(db, loc)) : '';
}

function lineGroupSpec(db, type, p, line) {
  if (openLineQty(line) <= 0) return null;
  const prod = line.product_id ? read(db, 'product', line.product_id) : null;
  let categId = null;
  if (type.wave_group_by_category) {
    categId = prod?.categ_id ?? null;
    if (!categId || !(type.wave_category_ids ?? []).includes(categId)) return null;
  }
  let waveLocId = null;
  if (type.wave_group_by_location) {
    const srcLocId = line.location_id ?? p.location_id ?? null;
    waveLocId = nearestWaveLocationId(db, srcLocId, type.wave_location_ids ?? []);
    if (!waveLocId) return null;
  }
  const keyParts = [];
  const descParts = [];
  if (type.batch_group_by_partner) {
    keyParts.push(['p', p.partner_id ?? null]);
    if (p.partner_id) descParts.push(read(db, 'res.partner', p.partner_id)?.name ?? '');
  }
  if (type.batch_group_by_destination) {
    keyParts.push(['d', destGroupKey(db, p)]);
    descParts.push(destGroupLabel(db, p));
  }
  if (type.batch_group_by_src_loc) {
    const srcId = line.location_id ?? p.location_id ?? null;
    keyParts.push(['sl', srcId]);
    descParts.push(locationLabel(db, srcId));
  }
  if (type.batch_group_by_dest_loc) {
    const destId = line.location_dest_id ?? p.location_dest_id ?? null;
    keyParts.push(['dl', destId]);
    descParts.push(locationLabel(db, destId));
  }
  if (type.wave_group_by_product) {
    keyParts.push(['pr', line.product_id ?? null]);
    descParts.push(prod?.name ?? '');
  }
  if (type.wave_group_by_category) {
    keyParts.push(['c', categId]);
    descParts.push(categoryPath(db, categId));
  }
  if (type.wave_group_by_location) {
    keyParts.push(['wl', waveLocId]);
    descParts.push(locationLabel(db, waveLocId));
  }
  return {
    key: JSON.stringify(keyParts),
    description: descParts.filter(Boolean).join(', '),
  };
}

function lineWaveGroup(db, type, p, line) {
  if (openWaveForPicking(db, p) != null) return null;
  return lineGroupSpec(db, type, p, line);
}

/** Deterministically group qualifying ready lines into existing or new automatic waves, splitting as needed. */
export function autoWavePicking(db, picking, explicitType = null) {
  if (suppressAutoBatchDepth > 0) return db;
  if (!picking?.id || picking.state !== 'ready') return db;
  if (openWaveForPicking(db, picking) != null) return db;
  const type = explicitType ?? effectivePickingType(db, picking);
  if (!type?.auto_batch) return db;
  if (!type.wave_group_by_product && !type.wave_group_by_category && !type.wave_group_by_location) {
    return autoBatchPicking(db, picking);
  }
  const company = picking.company_id ?? 1;
  const maxPickings = Number(type.batch_max_pickings) || 0;
  const maxLines = Number(type.batch_max_lines) || 0;
  const allowedStates = type.batch_auto_confirm ? ['draft', 'in_progress'] : ['draft'];

  const pickingGroups = new Map();
  for (const [index, line] of (picking.move_ids ?? []).entries()) {
    const group = lineWaveGroup(db, type, picking, line);
    if (!group) continue;
    const entry = pickingGroups.get(group.key) ?? { description: group.description, indices: [] };
    entry.indices.push(index);
    pickingGroups.set(group.key, entry);
  }
  if (!pickingGroups.size) return db;

  const otherReady = (db.records['stock.picking'] ?? [])
    .filter((p) => p.id !== picking.id && p.state === 'ready' && (p.company_id ?? 1) === company
      && pickingTypeOf(db, p) === type.id && openWaveForPicking(db, p) == null)
    .sort((a, b) => a.id - b.id);

  // Track claimed lines per transfer so a line pulled by one new wave is not pulled twice.
  const claimed = new Map();
  const markClaimed = (pid, idx) => {
    const set = claimed.get(pid) ?? new Set();
    set.add(idx);
    claimed.set(pid, set);
  };
  const isClaimed = (pid, idx) => claimed.get(pid)?.has(idx) ?? false;

  // Virtual wave tracking across all groups of this trigger before applying splits/writes.
  const virtualWaves = (db.records['stock.picking.batch'] ?? [])
    .filter((b) => b.is_wave === true && b.is_auto === true && allowedStates.includes(b.state)
      && (b.company_id ?? 1) === company && b.picking_type_id === type.id)
    .sort((a, b) => a.id - b.id)
    .map((b) => {
      const existingPickings = (b.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter(Boolean);
      const existingGroups = existingPickings.flatMap((ep) => (ep.move_ids ?? []).map((em) => lineGroupSpec(db, type, ep, em)?.key ?? null));
      const sameKey = existingPickings.length > 0 && existingGroups.every((k) => k && k === existingGroups[0]) ? existingGroups[0] : null;
      return {
        id: b.id,
        description: b.description ?? '',
        groupKey: sameKey,
        backorderBlocked: Boolean(picking.backorder_id && (b.picking_lines ?? []).some((l) => l.picking_id === picking.backorder_id)),
        pickingCount: existingPickings.length,
        lineCount: existingPickings.reduce((s, p) => s + (p.move_ids ?? []).length, 0),
        addedByPicking: new Map(),
      };
    });

  const waveCanTake = (wv, pid, addCount) => {
    const isNewPicking = !wv.addedByPicking.has(pid);
    return batchCountsFit(wv.pickingCount, wv.lineCount, isNewPicking ? 1 : 0, addCount, maxPickings, maxLines);
  };
  const addLineToVirtualWave = (wv, pid, idx) => {
    if (!wv.addedByPicking.has(pid)) {
      wv.addedByPicking.set(pid, []);
      wv.pickingCount += 1;
    }
    wv.addedByPicking.get(pid).push(idx);
    wv.lineCount += 1;
    markClaimed(pid, idx);
  };

  let nextVirtualId = -1;
  const openNewWave = (groupKey, description) => {
    const wv = {
      id: nextVirtualId--,
      isNew: true,
      groupKey,
      description,
      pickingCount: 0,
      lineCount: 0,
      addedByPicking: new Map(),
    };
    virtualWaves.push(wv);
    return wv;
  };

  for (const [groupKey, spec] of pickingGroups.entries()) {
    const existingCandidates = virtualWaves.filter((wv) => !wv.isNew && !wv.backorderBlocked && wv.groupKey === groupKey);
    const remainingForPicking = [...spec.indices];

    for (const wv of existingCandidates) {
      while (remainingForPicking.length && waveCanTake(wv, picking.id, 1)) {
        addLineToVirtualWave(wv, picking.id, remainingForPicking.shift());
      }
      if (!remainingForPicking.length) break;
    }

    if (remainingForPicking.length) {
      const otherMatching = [];
      for (const op of otherReady) {
        for (const [idx, m] of (op.move_ids ?? []).entries()) {
          if (isClaimed(op.id, idx)) continue;
          if (lineWaveGroup(db, type, op, m)?.key === groupKey) otherMatching.push({ pid: op.id, idx });
        }
      }
      while (remainingForPicking.length) {
        const wv = openNewWave(groupKey, spec.description);
        while (remainingForPicking.length && waveCanTake(wv, picking.id, 1)) {
          addLineToVirtualWave(wv, picking.id, remainingForPicking.shift());
        }
        while (otherMatching.length) {
          const cand = otherMatching[0];
          if (!waveCanTake(wv, cand.pid, 1)) break;
          otherMatching.shift();
          addLineToVirtualWave(wv, cand.pid, cand.idx);
        }
      }
    }
  }

  // Group assignments by transfer id so we split cleanly and leave the last subset unsplit when all remaining lines go.
  const transfersToWaves = new Map();
  for (const wv of virtualWaves) {
    for (const [pid, indices] of wv.addedByPicking.entries()) {
      const list = transfersToWaves.get(pid) ?? [];
      list.push({ wv, origIndices: indices });
      transfersToWaves.set(pid, list);
    }
  }

  let nextDb = db;
  const createdWaveIds = new Map();
  const ensureRealWave = (wv) => {
    if (!wv.isNew) return wv.id;
    if (createdWaveIds.has(wv.id)) return createdWaveIds.get(wv.id);
    const made = create(nextDb, 'stock.picking.batch', {
      company_id: company,
      picking_type_id: type.id,
      is_wave: true,
      is_auto: true,
      description: wv.description,
      picking_lines: [],
    });
    nextDb = made.db;
    createdWaveIds.set(wv.id, made.id);
    return made.id;
  };

  for (const [pid, assignments] of transfersToWaves.entries()) {
    const initialMoves = read(nextDb, 'stock.picking', pid).move_ids ?? [];
    let currentIndexByOrig = new Map(initialMoves.map((_, i) => [i, i]));
    for (let pos = 0; pos < assignments.length; pos += 1) {
      const { wv, origIndices } = assignments[pos];
      const waveId = ensureRealWave(wv);
      const currentPicking = read(nextDb, 'stock.picking', pid);
      const currentMoves = currentPicking.move_ids ?? [];
      const mappedIndices = origIndices.map((oi) => currentIndexByOrig.get(oi)).filter((ci) => ci != null);
      if (!mappedIndices.length) continue;

      let joinedPickingId;
      if (mappedIndices.length === currentMoves.length) {
        nextDb = detachFromNormalBatch(nextDb, pid);
        joinedPickingId = pid;
      } else {
        const split = splitPickingLines(nextDb, currentPicking, mappedIndices);
        nextDb = split.db;
        joinedPickingId = split.pickingId;
        const chosenSet = new Set(mappedIndices);
        const nextMap = new Map();
        let nextIdx = 0;
        for (const [oi, ci] of [...currentIndexByOrig.entries()].sort((a, b) => a[1] - b[1])) {
          if (!chosenSet.has(ci)) nextMap.set(oi, nextIdx++);
        }
        currentIndexByOrig = nextMap;
      }
      const waveRec = read(nextDb, 'stock.picking.batch', waveId);
      nextDb = write(nextDb, 'stock.picking.batch', waveId, {
        picking_lines: [...(waveRec.picking_lines ?? []), { picking_id: joinedPickingId }],
      });
      nextDb = confirmWave(nextDb, waveId);
    }
  }
  return nextDb;
}

/** Route ready transfer to automatic waves (when product/category/location wave grouping is on) or automatic batches. */
export function autoBatchOrWave(db, picking) {
  if (suppressAutoBatchDepth > 0) return db;
  return autoWavePicking(db, picking);
}

/** Add the Merge list action to `stock.picking.batch`. */
export function extendBatchForWave(base) {
  return {
    ...base,
    listActions: [
      ...(base.listActions ?? []),
      {
        label: 'Merge',
        requiresSelection: true,
        run: (db, ids) => ({ db: mergeBatches(db, ids) }),
      },
    ],
  };
}

/** Add "Add to Wave" list/form actions to `stock.picking`. */
export function extendPickingForWave(base) {
  return {
    ...base,
    listActions: [
      ...(base.listActions ?? []),
      {
        label: 'Add to Wave',
        requiresSelection: true,
        wizard: (db, ids) => addToWaveWizard(db, ids),
        run: (db, ids, values) => runAddToWaveWizard(db, ids, values),
      },
    ],
    menuActions: [
      ...(base.menuActions ?? []),
      {
        label: 'Add to Wave',
        when: (r, db) => Boolean(r?.id) && inventoryFeature(db, 'group_stock_picking_batch'),
        wizard: (db, rec) => addToWaveWizard(db, [rec.id]),
        run: (db, rec, values) => runAddToWaveWizard(db, [rec.id], values),
      },
    ],
  };
}
