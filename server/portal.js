// Token-only customer documents; no internal database or staff print route is exposed.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { postNote, read, search, write } from '../src/orm.js';
import { commercialPartnerId, today } from '../src/models/common.js';
import * as quotePlus from '../src/models/quoteplus.js';
import { residual } from '../src/models/accounting.js';
import { canSettleInvoiceProvider, createInvoiceCheckout, PAYMENT_ADAPTERS } from '../src/models/paymentAdapter.js';
import { models } from '../src/models/index.js';
import { demoPaymentsAllowed } from './api.js';
import { deliveryPage, demoCheckoutPage, documentPage, escape, homePage, page } from './portal-page.js';

export { escape, page };

const ORDER = 'sale.order';
const INVOICE = 'account.move';
const paths = { __proto__: null, [ORDER]: 'orders', [INVOICE]: 'invoices' };
// Form posts one client may send in a window: a customer adding options, or an office behind one address. Guessed
// tokens keep the host limiter's own, much smaller, allowance.
const POSTS_PER_WINDOW = 100;
const tokenFor = (secret, model, r) => createHmac('sha256', secret).update(`${model}:${r.id}:${r.partner_id}`).digest('hex');
const tokenMatches = (secret, model, r, given) => /^[a-f0-9]{64}$/.test(given ?? '') && timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(tokenFor(secret, model, r), 'hex'));
const documentOf = (db, model, id) => {
  const r = paths[model] && read(db, model, id);
  return r?.partner_id && (model === ORDER || ['out_invoice', 'out_refund'].includes(r.move_type)) ? r : null;
};

/** Build a customer URL without putting a token or secret in the record. */
export function portalUrl(secret, model, record) {
  if (!paths[model] || !record?.partner_id) throw new Error('This document cannot be shared');
  return `/my/${paths[model]}/${record.id}?access_token=${tokenFor(secret, model, record)}`;
}

const optionsOf = (r) => r.option_ids ?? [];
const optionAdded = (r, o) => o.is_present || (r.order_line ?? []).some((l) => l.product_id === o.product_id);
/** A refusal written for the customer. Any other error is internal: it is logged, never shown. */
class Refusal extends Error {}
const refuse = (message) => { throw new Refusal(message); };
const editable = (r) => ['draft', 'sent'].includes(r.state) && !r.is_expired && (!r.validity_date || r.validity_date >= today());
const assertEditable = (r) => { if (!editable(r)) refuse('This quotation is closed or expired'); };
/** Odoo _has_to_be_signed: only an open quotation that asks for online signature and has none. */
const signaturePending = (r) => editable(r) && Boolean(r.require_signature) && !r.signature;
const soundPrepayment = (r, amount) => amount >= 0 && amount <= Number(r.amount_total);
/** The prepayment the customer still has to make; 0 when none is asked, it is covered or there is nothing to charge. */
function paymentDue(db, r) {
  if (!editable(r) || !r.require_payment || r.payment_state === 'paid') return 0;
  const amount = quotePlus.prepaymentAmount(r, db);
  return soundPrepayment(r, amount) && !(Number(r.amount_paid) >= amount) ? amount : 0;
}

/** Adapter contract: signQuote(db, orderId, { name, signature }) -> db. */
export function portalSignQuote(db, r, { name, signature }) {
  assertEditable(r);
  if (r.signature) refuse('This quotation is already signed');
  if (!signaturePending(r)) refuse('This quotation does not require a signature');
  if (!name?.trim() || name.trim().length > 120 || !signature?.trim() || signature.trim().length > 2000) refuse('Enter your name and typed signature');
  return quotePlus.signQuote(db, r.id, { name: name.trim(), signature: signature.trim() });
}

/** Odoo portal_quote_decline: while a signature is pending, cancel the quotation and keep the customer's reason. */
export function portalDeclineQuote(db, r, { reason }) {
  assertEditable(r);
  if (!signaturePending(r)) refuse('This quotation can no longer be declined');
  const text = reason?.trim();
  if (!text || text.length > 1000) refuse('Tell us why you are declining, in 1000 characters at most');
  const cancelled = models[ORDER].form.buttons.find((b) => b.label === 'Cancel').run(db, r).db;
  return postNote(cancelled, ORDER, r.id, `Quotation declined by ${read(db, 'res.partner', r.partner_id)?.name}: ${text}`);
}

/** Adapter contract: payQuote(db, orderId, amount, { journal }) -> db; demo gate and replay protection stay server-side. */
export function portalPayQuote(db, r, env = process.env) {
  assertEditable(r);
  if (!demoPaymentsAllowed(env)) refuse('Online demo payments are not available; please use bank transfer');
  if (!r.require_payment) refuse('This quotation does not require online payment');
  if (r.require_signature && !r.signature) refuse('Sign the quotation before paying');
  if (r.payment_state === 'paid') refuse('This quotation is already paid');
  const amount = paymentDue(db, r);
  // Not the customer's doing: logged for the staff, and the customer is asked to contact them.
  if (!soundPrepayment(r, quotePlus.prepaymentAmount(r, db))) throw new Error('The prepayment is not between zero and the order total');
  if (!amount) refuse('There is nothing to pay on this quotation');
  const booked = quotePlus.payQuote(db, r.id, amount, { journal: 'BNK1' });
  // A deposit is not full payment: the status stays pending until the whole total is in.
  const next = write(booked, ORDER, r.id, { payment_state: amount >= Number(r.amount_total) ? 'paid' : 'pending', payment_provider: 'demo', amount_paid: amount });
  return postNote(next, ORDER, r.id, `Demo prepayment recorded: ${amount.toFixed(2)} (no real payment)`);
}

/** Add one offered option at its stored price, consuming it so repeated submissions cannot duplicate it. */
export function portalAddOption(db, r, rawIndex) {
  assertEditable(r);
  if (r.signature || r.payment_state === 'paid') refuse('A signed or paid quotation cannot be changed');
  const index = /^\d{1,6}$/.test(rawIndex ?? '') ? Number(rawIndex) : -1;
  const option = optionsOf(r)[index];
  if (!option || optionAdded(r, option) || !read(db, 'product', option.product_id)) refuse('Choose an available optional product');
  if (!Number.isFinite(Number(option.price_unit)) || Number(option.price_unit) < 0 || !Number.isFinite(Number(option.qty)) || !(Number(option.qty) > 0)) refuse('This optional product is not configured correctly');
  return quotePlus.addOption(db, r.id, index);
}

/** Enabled online payment providers offered for a posted, unpaid customer invoice. */
function offeredInvoiceProviders(db, invoice, env) {
  if (!invoice || invoice.state !== 'posted' || invoice.move_type !== 'out_invoice' || !(residual(invoice, db) > 0)) return [];
  const companyId = invoice.company_id ?? 1;
  return search(db, 'payment.provider').filter((p) => p.state === 'enabled'
    && Boolean(PAYMENT_ADAPTERS[p.code])
    && (!p.company_id || p.company_id === companyId)
    && (p.code !== 'demo' || demoPaymentsAllowed(env))
    && canSettleInvoiceProvider(db, p, companyId));
}

/** Append a `message` query parameter to `back` using `?` or `&` as appropriate. */
const redirectWithMessage = (back, message) => `${back}${back.includes('?') ? '&' : '?'}message=${encodeURIComponent(message)}`;

/** Whether a linked document is of the order's company and customer, or of its invoice or delivery contact. */
function sameCustomer(db, order, doc) {
  const parties = [order.partner_id, order.partner_invoice_id, order.partner_shipping_id].filter(Boolean).map((id) => commercialPartnerId(db, id));
  return (doc.company_id ?? 1) === (order.company_id ?? 1) && parties.includes(commercialPartnerId(db, doc.partner_id));
}
const invoicesOf = (db, order) => (['sale', 'cancel'].includes(order.state)
  ? search(db, INVOICE).filter((m) => m.sale_id === order.id && m.state === 'posted' && m.partner_id && ['out_invoice', 'out_refund'].includes(m.move_type) && sameCustomer(db, order, m))
  : []);
/** Odoo sale_stock: the order's outgoing transfers, cancelled ones included. */
const deliveriesOf = (db, order) => search(db, 'stock.picking').filter((p) => p.sale_id === order.id && p.picking_type === 'outgoing' && sameCustomer(db, order, p));

/** What the customer's page may offer and link to now. */
function viewOf(db, model, r, url, query, env, urlFor) {
  const isOrder = model === ORDER;
  const [path, token] = url.split('?');
  return {
    url, query,
    printing: query.has('print') || query.has('download'),
    expired: isOrder && ['draft', 'sent'].includes(r.state) && !editable(r),
    options: isOrder && editable(r) && !r.signature && r.payment_state !== 'paid'
      ? optionsOf(r).flatMap((o, index) => (optionAdded(r, o) ? [] : [{ index, name: o.name || read(db, 'product', o.product_id)?.name, price: o.price_unit }])) : [],
    canSign: isOrder && signaturePending(r),
    due: isOrder ? paymentDue(db, r) : 0,
    demo: demoPaymentsAllowed(env),
    bankMessage: search(db, 'payment.provider').find((p) => p.code === 'wire' && p.state === 'enabled')?.pending_msg,
    providers: isOrder ? [] : offeredInvoiceProviders(db, r, env),
    invoices: isOrder ? invoicesOf(db, r).map((move) => ({ move, href: urlFor(INVOICE, move) })) : [],
    deliveries: isOrder ? deliveriesOf(db, r).map((picking) => ({ picking, href: `${path}/delivery/${picking.id}?${token}` })) : [],
  };
}

/** A portal user's own documents. The current users table has no portal role or verified partner relation. */
function homeFor(db, user, urlFor) {
  // Never infer ownership from email or login.
  const partnerId = user?.isPortal === true && Number.isSafeInteger(user.partnerId) && user.partnerId > 0 ? user.partnerId : null;
  const own = (model) => (partnerId ? search(db, model).filter((r) => r.partner_id === partnerId) : []);
  const orders = own(ORDER);
  const invoices = own(INVOICE).filter((r) => ['out_invoice', 'out_refund'].includes(r.move_type));
  const groups = [['Quotations', ORDER, orders.filter((r) => ['draft', 'sent'].includes(r.state))], ['Sales orders', ORDER, orders.filter((r) => r.state === 'sale')], ['Invoices', INVOICE, invoices]];
  return homePage(db, partnerId, groups.map(([label, model, records]) => [label, records.map((record) => ({ record, href: urlFor(model, record) }))]));
}

/** Mountable portal handlers with a durable kv secret and the host server's authentication, headers and rate limiter. */
export function createPortal({ sql, getDb, commitDb, sessionUser, allowedFor, canSee = () => true, canWrite = () => true, clientIp, tooMany, recordFailure, readRaw, securityHeaders, env = process.env, log = (level, message, extra) => console.error(message, extra) }) {
  sql.prepare("INSERT OR IGNORE INTO kv (key, value) VALUES ('portal_secret', ?)").run(randomBytes(32).toString('hex'));
  const secret = sql.prepare("SELECT value FROM kv WHERE key = 'portal_secret'").get().value;
  const urlFor = (model, r) => portalUrl(secret, model, r);
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { ...securityHeaders, 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', ...headers });
    res.end(body);
    return true;
  };
  const error = (res, status, text) => send(res, status, page(text, `<h1>${escape(text)}</h1>`));
  const shown = (e, id) => {
    if (e instanceof Refusal) return e.message;
    log('error', 'portal request failed', { document: id, error: e });
    return 'Your request could not be completed. Please contact us.';
  };
  const limited = (req, res, prefix, max) => {
    const key = `${prefix}:${clientIp(req)}`;
    if (tooMany(key, max)) { error(res, 429, 'Too many requests, try again later'); return true; }
    recordFailure(key);
    return false;
  };
  const sameOrigin = (req) => {
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    if (!req.headers.origin) return true;
    try {
      const expected = new URL(env.MIZAN_PUBLIC_URL || `${env.MIZAN_SECURE_COOKIE === '1' || (env.NODE_ENV === 'production' && env.MIZAN_SECURE_COOKIE !== '0') ? 'https' : 'http'}://${req.headers.host}`).origin;
      return req.headers.origin === expected;
    } catch { return false; }
  };
  /** Odoo notes "Quotation viewed by customer" on an open quotation once a day; staff opening the link is not a view. */
  const noteView = (db, r, user) => {
    if (!['draft', 'sent'].includes(r.state) || (user && !user.isPortal)) return;
    const body = `Quotation viewed by customer ${read(db, 'res.partner', r.partner_id)?.name}`;
    const day = new Date().toISOString().slice(0, 10);
    if ((db.messages ?? []).some((m) => m.model === ORDER && m.res_id === r.id && m.body === body && m.date.startsWith(day))) return;
    try { commitDb(postNote(db, ORDER, r.id, body), { actor: 'portal' }); } catch (e) { log('warn', 'portal view not recorded', { document: `${ORDER} ${r.id}`, error: e }); }
  };
  const handle = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const link = /^\/api\/portal-link\/([^/]+)\/(\d{1,9})$/.exec(url.pathname);
    if (url.pathname.startsWith('/api/portal-link/')) {
      if (req.method !== 'GET') return error(res, 405, 'Method not allowed');
      const user = sessionUser(req);
      if (!user || user.isPortal) return error(res, user ? 403 : 401, 'Staff login required');
      const allowed = allowedFor(user);
      if (!link || !paths[link[1]]) return error(res, 404, 'Document not found');
      // The link acts as the customer (sign, pay, decline): only someone who may edit the document gets it.
      if ((allowed && !allowed.has(link[1])) || !canWrite(user, link[1])) return error(res, 403, 'No access to this document');
      const r = documentOf(getDb(), link[1], Number(link[2]));
      if (!r || !canSee(user, link[1], r)) return error(res, 404, 'Document not found');
      return send(res, 200, JSON.stringify({ url: urlFor(link[1], r) }), { 'Content-Type': 'application/json; charset=utf-8' });
    }
    if (url.pathname !== '/my' && !url.pathname.startsWith('/my/')) return false;
    if (!['GET', 'POST'].includes(req.method)) return error(res, 405, 'Method not allowed');
    if (req.method === 'GET' && url.pathname === '/my') return send(res, 200, homeFor(getDb(), sessionUser(req), urlFor));
    const route = /^\/my\/(orders|invoices)\/(\d{1,9})(?:\/(sign|pay|option|decline)(?:\/(demo))?|\/delivery\/(\d{1,9}))?$/.exec(url.pathname);
    const isDemoCheckoutLanding = Boolean(route && req.method === 'GET' && route[1] === 'invoices' && route[3] === 'pay' && route[4] === 'demo');
    const isOrderPost = Boolean(route && req.method === 'POST' && route[1] === 'orders' && route[3] && !route[4]);
    const isInvoicePayPost = Boolean(route && req.method === 'POST' && route[1] === 'invoices' && route[3] === 'pay' && !route[4]);
    if (!route || (route[5] && route[1] !== 'orders') || (req.method === 'GET' && route[3] && !isDemoCheckoutLanding) || (req.method === 'POST' && !isOrderPost && !isInvoicePayPost)) {
      return error(res, 404, 'Document not found');
    }
    let input = url.searchParams;
    if (req.method === 'POST') {
      if (limited(req, res, 'portalpost', POSTS_PER_WINDOW)) return true;
      if (!sameOrigin(req)) return error(res, 403, 'Cross-site request refused');
      if (String(req.headers['content-type']).split(';')[0] !== 'application/x-www-form-urlencoded') return error(res, 415, 'Submit the portal form');
      if (Number(req.headers['content-length']) > 8192) { req.resume(); return error(res, 413, 'Request too large'); }
      let raw;
      try { raw = await readRaw(req, 8192); } catch { return error(res, 413, 'Request too large'); }
      input = new URLSearchParams(raw.toString('utf8'));
    }
    const model = route[1] === 'orders' ? ORDER : INVOICE;
    const db = getDb();
    const r = documentOf(db, model, Number(route[2]));
    if (!r || !tokenMatches(secret, model, r, input.get('access_token'))) {
      if (limited(req, res, 'portalauth')) return true;
      return error(res, 404, 'Document not found');
    }
    const back = urlFor(model, r);
    if (isDemoCheckoutLanding) {
      if (!demoPaymentsAllowed(env)) return error(res, 404, 'Document not found');
      const txRef = url.searchParams.get('reference') ?? '';
      const tx = txRef ? search(db, 'payment.transaction').find((t) => t.reference === txRef && t.move_id === r.id && t.provider_code === 'demo') : null;
      if (!tx) return error(res, 404, 'Checkout session not found');
      return send(res, 200, demoCheckoutPage(db, r, tx, back));
    }
    if (route[5]) {
      const picking = deliveriesOf(db, r).find((p) => p.id === Number(route[5]));
      return picking ? send(res, 200, deliveryPage(db, r, picking, back)) : error(res, 404, 'Document not found');
    }
    if (req.method === 'GET') {
      const view = viewOf(db, model, r, back, url.searchParams, env, urlFor);
      const html = documentPage(db, model, r, view);
      if (model === ORDER && !view.printing) noteView(db, r, sessionUser(req));
      return send(res, 200, html, url.searchParams.has('download') ? { 'Content-Disposition': `attachment; filename="${paths[model]}-${r.id}.html"` } : {});
    }
    if (isInvoicePayPost) {
      try {
        const rawProviderId = String(input.get('provider_id') ?? '').trim();
        const providerId = /^\d+$/.test(rawProviderId) ? Number(rawProviderId) : NaN;
        const selected = Number.isSafeInteger(providerId) ? offeredInvoiceProviders(db, r, env).find((p) => p.id === providerId) : null;
        if (!selected) refuse('Selected payment provider is not available');
        const checkout = createInvoiceCheckout(db, r.id, selected.id, { returnUrl: back });
        if (checkout.db !== db) commitDb(checkout.db, { actor: 'portal' });
        let location = checkout.redirectUrl;
        if (location.startsWith('/my/')) {
          const u = new URL(location, 'http://x');
          u.searchParams.set('access_token', String(input.get('access_token') ?? ''));
          location = `${u.pathname}${u.search}`;
        }
        return send(res, 303, '', { Location: location });
      } catch (e) {
        return send(res, 303, '', { Location: redirectWithMessage(back, shown(e, `${model} ${r.id}`)) });
      }
    }
    let message;
    try {
      const next = route[3] === 'sign' ? portalSignQuote(db, r, { name: input.get('name'), signature: input.get('signature') })
        : route[3] === 'pay' ? portalPayQuote(db, r, env)
          : route[3] === 'decline' ? portalDeclineQuote(db, r, { reason: input.get('reason') }) : portalAddOption(db, r, input.get('option'));
      commitDb(next, { actor: 'portal' });
      message = 'Your quotation has been updated';
    } catch (e) { message = shown(e, `${model} ${r.id}`); }
    return send(res, 303, '', { Location: redirectWithMessage(back, message) });
  };
  return { handle, portalUrl: urlFor };
}
