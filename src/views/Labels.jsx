import { useState } from 'react';
import { read } from '../orm.js';
import { useDb } from '../store.js';
import { t } from '../i18n.js';
import { code128 } from '../code128.js';
import { downloadBlob } from '../csv.js';
import { qrMatrix } from '../models/qr.js';
import {
  LABEL_FORMATS,
  LABEL_TYPES,
  ZPL_SIZES,
  defaultLabelFormat,
  defaultZplSize,
  formatsForModel,
  locationLabels,
  lotLabels,
  pickingLabels,
  productLabels,
  sheets,
} from '../models/labels.js';
import { labelsToZpl } from '../models/zpl.js';

const ALLOWED_MODELS = new Set(['product', 'stock.lot', 'stock.location', 'stock.picking']);
const QUIET_ZONE = 10;

const readStorage = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const writeStorage = (key, val) => { try { localStorage.setItem(key, val); } catch { /* storage blocked */ } };

function resolveStoredFormat(model, kind) {
  const allowed = formatsForModel(model, kind);
  const scope = model === 'stock.picking' ? kind : model;
  const saved = readStorage(`mizan-labels-format:${scope}`);
  return allowed.includes(saved) ? saved : defaultLabelFormat(model, kind);
}

function resolveStoredType() {
  const saved = readStorage('mizan-labels-type');
  return LABEL_TYPES.some((item) => item.id === saved) ? saved : 'barcode';
}

function CodeSvg({ value, type }) {
  if (!value) return null;
  if (type === 'qr') {
    const grid = qrMatrix(value);
    return (
      <svg viewBox={`0 0 ${grid.length + 4} ${grid.length + 4}`} width="64" height="64" role="img" aria-label={value} shapeRendering="crispEdges">
        <rect width="100%" height="100%" fill="#fff" />
        {grid.flatMap((row, r) => row.map((dark, c) => (dark ? <rect key={`${r}-${c}`} x={c + 2} y={r + 2} width="1" height="1" fill="#000" /> : null)))}
      </svg>
    );
  }
  const widths = code128(value);
  if (!widths) return null;
  let x = QUIET_ZONE;
  const bars = [];
  widths.forEach((w, i) => {
    if (i % 2 === 0) bars.push(<rect key={x} x={x} y="0" width={w} height="36" fill="#000" />);
    x += w;
  });
  return (
    <svg viewBox={`0 0 ${x + QUIET_ZONE} 36`} height="36" role="img" aria-label={value} preserveAspectRatio="none" shapeRendering="crispEdges">
      <rect width="100%" height="100%" fill="#fff" />
      {bars}
    </svg>
  );
}

function LabelCard({ label, format, type }) {
  return (
    <div className={`label label-${format}`}>
      <div className="label-name">{label.name}</div>
      <div className="label-code"><CodeSvg value={label.barcode} type={type} /></div>
      <div className="label-text">{label.text}</div>
      <div className="label-reference">{label.reference}</div>
      <div className="label-packaging">{label.packaging}</div>
      {format === '2x7' && <div className="label-extra">{label.extra}</div>}
      <div className="label-price">{label.price}</div>
    </div>
  );
}

function ProductOptions({ db, model, ids, format, state, setState }) {
  const packagings = model === 'product' && ids.length === 1
    ? (db.records['product.packaging'] ?? []).filter((p) => p.product_id === ids[0])
    : [];
  const pricelists = db.records['product.pricelist'] ?? [];
  return (
    <>
      {packagings.length > 0 && (
        <label>
          {t('Packaging')}
          <select data-field="packaging" value={state.packagingId} onChange={(e) => setState({ packagingId: e.target.value })}>
            <option value="">{t('None')}</option>
            {packagings.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      )}
      <label>
        <input type="checkbox" data-field="withPrice" checked={state.withPrice} onChange={(e) => setState({ withPrice: e.target.checked })} />
        {t('Show Price')}
      </label>
      {state.withPrice && (
        <label>
          {t('Pricelist')}
          <select data-field="pricelist" value={state.pricelistId} onChange={(e) => setState({ pricelistId: e.target.value })}>
            <option value="">{t('Default')}</option>
            {pricelists.map((pl) => <option key={pl.id} value={pl.id}>{pl.name}</option>)}
          </select>
        </label>
      )}
      {format === '2x7' && (
        <label>
          {t('Extra Content')}
          <input type="text" data-field="extra" value={state.extra} onChange={(e) => setState({ extra: e.target.value })} />
        </label>
      )}
    </>
  );
}

function PickingOptions({ model, state, setState }) {
  return (
    <>
      <label>
        {t('Labels')}
        <select data-field="kind" value={state.kind} onChange={(e) => setState({ kind: e.target.value, format: resolveStoredFormat(model, e.target.value), zplSize: defaultZplSize(model, e.target.value) })}>
          <option value="products">{t('Products')}</option>
          <option value="lots">{t('Lots/Serial Numbers')}</option>
        </select>
      </label>
      {state.kind === 'products' ? (
        <label>
          {t('Quantity')}
          <select data-field="quantity" value={state.quantity} onChange={(e) => setState({ quantity: e.target.value })}>
            <option value="picking">{t('Operation Quantities')}</option>
            <option value="custom">{t('Custom')}</option>
          </select>
        </label>
      ) : (
        <label>
          {t('Quantity')}
          <select data-field="perUnit" value={state.perUnit ? 'unit' : 'lot'} onChange={(e) => setState({ perUnit: e.target.value === 'unit' })}>
            <option value="lot">{t('One per lot/SN')}</option>
            <option value="unit">{t('One per unit')}</option>
          </select>
        </label>
      )}
    </>
  );
}

function LabelsToolbar({ db, model, ids, state, setState, onAction, zplDisabled }) {
  const isProductLike = model === 'product' || (model === 'stock.picking' && state.kind === 'products');
  const showCopies = model !== 'stock.picking' || (state.kind === 'products' && state.quantity === 'custom');
  const formats = formatsForModel(model, state.kind);
  return (
    <div className="no-print print-toolbar">
      {model === 'stock.picking' && <PickingOptions model={model} state={state} setState={setState} />}
      <label>
        {t('Format')}
        <select data-field="format" value={state.format} onChange={(e) => { writeStorage(`mizan-labels-format:${model === 'stock.picking' ? state.kind : model}`, e.target.value); setState({ format: e.target.value }); }}>
          {formats.map((f) => <option key={f} value={f}>{t(LABEL_FORMATS[f].label)}</option>)}
        </select>
      </label>
      <label>
        {t('Type')}
        <select data-field="type" value={state.type} onChange={(e) => { writeStorage('mizan-labels-type', e.target.value); setState({ type: e.target.value }); }}>
          {LABEL_TYPES.map((item) => <option key={item.id} value={item.id}>{t(item.label)}</option>)}
        </select>
      </label>
      {state.format === 'zpl' && (
        <label>
          {t('ZPL Size')}
          <select data-field="zplSize" value={state.zplSize} onChange={(e) => setState({ zplSize: e.target.value })}>
            {Object.values(ZPL_SIZES).map((s) => <option key={s.id} value={s.id}>{t(s.label)}</option>)}
          </select>
        </label>
      )}
      {showCopies && (
        <label>
          {t('Copies')}
          <input type="number" min="1" step="1" data-field="copies" value={state.copies} onChange={(e) => setState({ copies: e.target.value })} />
        </label>
      )}
      {isProductLike && <ProductOptions db={db} model={model} ids={ids} format={state.format} state={state} setState={setState} />}
      <button type="button" className="btn primary" disabled={state.format === 'zpl' && zplDisabled} onClick={onAction}>
        {t(state.format === 'zpl' ? 'Download ZPL' : 'Print')}
      </button>
      <button type="button" className="btn" onClick={() => history.back()}>{t('Back')}</button>
    </div>
  );
}

function buildLabelsData(db, model, ids, state) {
  const copies = state.copies === '' ? '' : Number(state.copies);
  const common = { packagingId: state.packagingId || null, pricelistId: state.pricelistId || null, withPrice: state.withPrice, extra: state.extra };
  try {
    let labels;
    if (model === 'product') labels = productLabels(db, { ids, copies, ...common });
    else if (model === 'stock.lot') labels = lotLabels(db, { ids, copies });
    else if (model === 'stock.location') labels = locationLabels(db, { ids, copies });
    else labels = pickingLabels(db, ids, { kind: state.kind, quantity: state.quantity, copies, perUnit: state.perUnit, ...common });
    if (state.format === 'zpl') return { pages: [], zpl: labelsToZpl(labels, state.zplSize, state.type), error: null };
    const spec = LABEL_FORMATS[state.format] ?? LABEL_FORMATS['2x7'];
    return { pages: sheets(labels, spec.columns, spec.rows), zpl: '', error: null };
  } catch (e) {
    return { pages: [], zpl: '', error: e.message };
  }
}

/** Label preview, ZPL export and print page (`#/labels/<model>?ids=1,2`). */
export function Labels({ model, params }) {
  const db = useDb();
  const [state, setAll] = useState(() => ({
    kind: 'products',
    format: resolveStoredFormat(model, 'products'),
    type: resolveStoredType(),
    zplSize: defaultZplSize(model, 'products'),
    quantity: 'picking',
    perUnit: false,
    copies: '1',
    packagingId: '',
    pricelistId: '',
    withPrice: false,
    extra: '',
  }));
  const setState = (patch) => setAll((prev) => ({ ...prev, ...patch }));

  const rawIds = String(params?.get('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const ids = rawIds.map(Number);
  const validIds = ALLOWED_MODELS.has(model) && ids.length > 0 && ids.every((n) => Number.isInteger(n) && n > 0);
  const records = validIds ? ids.map((n) => read(db, model, n)).filter(Boolean) : [];
  if (!validIds || records.length !== ids.length) {
    return <main className="action"><p className="empty" role="alert">{t('Record not found.')}</p></main>;
  }

  const { pages, zpl, error } = buildLabelsData(db, model, ids, state);
  const handleAction = () => {
    if (state.format === 'zpl') {
      if (zpl) downloadBlob('labels.zpl', zpl, 'text/plain;charset=utf-8');
    } else {
      window.print();
    }
  };

  return (
    <main className="print-page labels-page">
      <LabelsToolbar db={db} model={model} ids={ids} state={state} setState={setState} onAction={handleAction} zplDisabled={Boolean(error) || !zpl} />
      {error ? (
        <p className="empty" role="alert">{t(error)}</p>
      ) : state.format === 'zpl' ? (
        zpl ? <pre className="labels-zpl">{zpl}</pre> : <p className="empty">{t('No labels to print.')}</p>
      ) : pages.length ? (
        <div className="labels-sheets">
          {pages.map((page, pi) => (
            <div key={pi} className={`label-sheet label-sheet-${state.format}`}>
              {page.flatMap((row, ri) => row.map((label, ci) => (
                label ? <LabelCard key={`${ri}-${ci}`} label={label} format={state.format} type={state.type} /> : <div key={`${ri}-${ci}`} className="label label-empty" />
              )))}
            </div>
          ))}
        </div>
      ) : (
        <p className="empty">{t('No labels to print.')}</p>
      )}
    </main>
  );
}
