import { useEffect, useRef, useState } from 'react';
import { read } from '../orm.js';
import { useDb } from '../store.js';
import { t } from '../i18n.js';
import { downloadBlob } from '../csv.js';
import { code128 } from '../code128.js';
import { inventoryFeature } from '../models/inventory-features.js';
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
  packageLabels,
  sheets,
  shortCode,
} from '../models/labels.js';
import { labelsToZpl, zplNeedsUnicodeFont } from '../models/zpl.js';
import { safeLabelsNext } from '../models/stock-print.js';
import { BarcodeSvg } from './BarcodeSvg.jsx';

const ALLOWED_MODELS = new Set(['product', 'stock.lot', 'stock.location', 'stock.picking', 'stock.quant.package']);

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

function CodeSvg({ value, type, qrCache }) {
  if (!value) return null;
  if (type === 'qr') {
    const grid = qrCache?.get(value) ?? qrMatrix(value);
    return (
      <svg viewBox={`0 0 ${grid.length + 4} ${grid.length + 4}`} role="img" aria-label={value} shapeRendering="crispEdges">
        <rect width="100%" height="100%" fill="#fff" />
        {grid.flatMap((row, r) => row.map((dark, c) => (dark ? <rect key={`${r}-${c}`} x={c + 2} y={r + 2} width="1" height="1" fill="#000" /> : null)))}
      </svg>
    );
  }
  return <BarcodeSvg value={value} />;
}

function LabelCard({ label, format, type, qrCache }) {
  return (
    <div className={`label label-${format} label-${type}`} dir="auto">
      <div className="label-name">{label.name}</div>
      <div className="label-code"><CodeSvg value={label.barcode} type={type} qrCache={qrCache} /></div>
      <div className="label-text" dir="ltr">{label.text}</div>
      <div className="label-reference">{label.reference}</div>
      <div className="label-packaging">{label.packaging}</div>
      {format === '2x7' && <div className="label-extra">{label.extra}</div>}
      <div className="label-price" dir="ltr">{label.price}</div>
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

function PickingOptions({ db, model, state, setState }) {
  return (
    <>
      {inventoryFeature(db, 'group_stock_production_lot') && <label>
        {t('Labels')}
        <select data-field="kind" value={state.kind} onChange={(e) => setState({ kind: e.target.value, format: resolveStoredFormat(model, e.target.value), zplSize: defaultZplSize(model, e.target.value) })}>
          <option value="products">{t('Products')}</option>
          <option value="lots">{t('Lots/Serial Numbers')}</option>
        </select>
      </label>}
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

function LabelsToolbar({ db, model, ids, state, setState, onAction, actionDisabled }) {
  const isProductLike = model === 'product' || (model === 'stock.picking' && state.kind === 'products');
  const showCopies = model !== 'stock.picking' || (state.kind === 'products' && state.quantity === 'custom');
  const formats = formatsForModel(model, state.kind);
  return (
    <div className="no-print print-toolbar">
      {model === 'stock.picking' && <PickingOptions db={db} model={model} state={state} setState={setState} />}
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
      <button type="button" className="btn primary" disabled={actionDisabled} onClick={onAction}>
        {t(state.format === 'zpl' ? 'Download ZPL' : 'Print')}
      </button>
      <button type="button" className="btn" onClick={() => history.back()}>{t('Back')}</button>
    </div>
  );
}

function distinctCodes(labels) {
  const seen = new Set();
  for (const label of labels ?? []) {
    const code = String(label?.barcode ?? '');
    if (code) seen.add(code);
  }
  return [...seen];
}

function buildSheetCache(labels, type) {
  const codes = distinctCodes(labels);
  if (type !== 'qr') {
    for (const code of codes) {
      if (!code128(code)) throw new Error(`The barcode ${shortCode(code)} has characters a barcode cannot hold. Choose QR code.`);
    }
    return null;
  }
  const qrCache = new Map();
  for (const code of codes) {
    try {
      qrCache.set(code, qrMatrix(code));
    } catch {
      throw new Error(`The QR code of ${shortCode(code)} is too large for this label size.`);
    }
  }
  return qrCache;
}

/** Build sheets or ZPL output, validating codes and caching sheet QR matrices per build. */
export function buildLabelsData(db, model, ids, state) {
  const copies = state.copies === '' ? '' : Number(state.copies);
  const common = { packagingId: state.packagingId || null, pricelistId: state.pricelistId || null, withPrice: state.withPrice, extra: state.extra };
  try {
    let labels;
    if (model === 'product') labels = productLabels(db, { ids, copies, ...common });
    else if (model === 'stock.lot') labels = lotLabels(db, { ids, copies });
    else if (model === 'stock.location') labels = locationLabels(db, { ids, copies });
    else if (model === 'stock.quant.package') labels = packageLabels(db, { ids, copies });
    else labels = pickingLabels(db, ids, { kind: state.kind, quantity: state.quantity, copies, perUnit: state.perUnit, ...common });
    if (state.format === 'zpl') {
      return { pages: [], zpl: labelsToZpl(labels, state.zplSize, state.type), needsUnicodeFont: zplNeedsUnicodeFont(labels, state.zplSize, state.type), qrCache: null, error: null };
    }
    const spec = LABEL_FORMATS[state.format] ?? LABEL_FORMATS['2x7'];
    const pages = sheets(labels, spec.columns, spec.rows);
    const qrCache = buildSheetCache(labels, state.type);
    return { pages, zpl: '', needsUnicodeFont: false, qrCache, error: null };
  } catch (e) {
    return { pages: [], zpl: '', needsUnicodeFont: false, qrCache: null, error: e.message };
  }
}

/**
 * Starting choices a link sets (an operation type's auto-print formats): kind, format, type, zpl, price and unit;
 * a value the page does not offer is ignored.
 */
export function linkedLabelOptions(model, params) {
  const get = (key) => params?.get?.(key) ?? null;
  const out = {};
  const kind = model === 'stock.picking' && ['products', 'lots'].includes(get('kind')) ? get('kind') : 'products';
  if (model === 'stock.picking' && get('kind')) Object.assign(out, { kind, format: resolveStoredFormat(model, kind), zplSize: defaultZplSize(model, kind) });
  if (formatsForModel(model, kind).includes(get('format'))) out.format = get('format');
  if (LABEL_TYPES.some((item) => item.id === get('type'))) out.type = get('type');
  if (get('zpl') && Object.hasOwn(ZPL_SIZES, get('zpl'))) out.zplSize = get('zpl');
  if (['0', '1'].includes(get('price'))) out.withPrice = get('price') === '1';
  if (['0', '1'].includes(get('unit'))) out.perUnit = get('unit') === '1';
  return out;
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
    withPrice: true,
    extra: '',
    ...linkedLabelOptions(model, params),
  }));
  const setState = (patch) => setAll((prev) => ({ ...prev, ...patch }));

  const rawIds = String(params?.get('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const ids = rawIds.map(Number);
  const validIds = ALLOWED_MODELS.has(model) && ids.length > 0 && ids.every((n) => Number.isInteger(n) && n > 0);
  const records = validIds ? ids.map((n) => read(db, model, n)).filter(Boolean) : [];
  const found = validIds && records.length === ids.length;

  const { pages, zpl, needsUnicodeFont, qrCache, error } = found ? buildLabelsData(db, model, ids, state) : { pages: [], zpl: '' };
  const actionDisabled = Boolean(error) || (state.format === 'zpl' ? !zpl : !pages.length);
  const handleAction = () => {
    if (actionDisabled) return;
    if (state.format === 'zpl') {
      downloadBlob('labels.zpl', zpl, 'text/plain;charset=utf-8');
    } else {
      window.print();
    }
  };
  // Opened by an operation type's auto-print (after validation or Put in Pack): print once as it opens, then go on to
  // the next labels it prints. An ordinary visit waits for the Print button.
  const autoPrint = found && params?.get?.('autoprint') === '1';
  const next = safeLabelsNext(params?.get?.('next') ?? null);
  const action = useRef(handleAction);
  action.current = handleAction;
  useEffect(() => {
    if (!autoPrint) return undefined;
    const timer = setTimeout(() => {
      action.current();
      if (next) window.location.hash = next;
    }, 300);
    return () => clearTimeout(timer);
  }, [autoPrint, next]);

  if (!found) {
    return <main className="action"><p className="empty" role="alert">{t('Record not found.')}</p></main>;
  }

  return (
    <main className="print-page labels-page">
      <LabelsToolbar db={db} model={model} ids={ids} state={state} setState={setState} onAction={handleAction} actionDisabled={actionDisabled} />
      {error ? (
        <p className="empty" role="alert">{t(error)}</p>
      ) : state.format === 'zpl' ? (
        zpl ? (
          <>
            {needsUnicodeFont && <p className="muted">{t('Names that are not in Latin letters need a Zebra printer with the Swiss 721 Unicode font.')}</p>}
            <pre className="labels-zpl">{zpl}</pre>
          </>
        ) : <p className="empty">{t('No labels to print.')}</p>
      ) : pages.length ? (
        <div className="labels-sheets">
          {pages.map((page, pi) => (
            <div key={pi} className={`label-sheet label-sheet-${state.format}`}>
              {page.flatMap((row, ri) => row.map((label, ci) => (
                label ? <LabelCard key={`${ri}-${ci}`} label={label} format={state.format} type={state.type} qrCache={qrCache} /> : <div key={`${ri}-${ci}`} className="label label-empty" />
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
