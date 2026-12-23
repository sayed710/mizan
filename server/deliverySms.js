// Sends the confirmation text of validated deliveries (see src/models/delivery-sms.js) through the SMS campaign queue:
// one hidden campaign per delivery, queued with its trace and sent by sendSmsCampaign, so a restart never texts twice.
import { create, postNote, read, write } from '../src/orm.js';
import { deliverySmsPhone, deliverySmsText } from '../src/models/delivery-sms.js';
import { queueSms } from '../src/models/sms.js';
import { integrationStatus, sendSms, sendSmsCampaign } from './integrations.js';

const MODEL = 'stock.picking';
// A text left waiting longer than this (a restored or imported database) is old news to the customer.
const MAX_AGE_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

const inState = (db, state) => (db.records[MODEL] ?? []).filter((p) => p.delivery_sms === state);
export const hasDeliverySms = (db) => (db.records[MODEL] ?? []).some((p) => p.delivery_sms === 'pending');
const campaignOf = (db, pickingId) => (db.records['sms.campaign'] ?? []).find((c) => c.delivery_picking_id === pickingId);

/** Save one step of a delivery's text on the data as it is now, with the line shown in its log. */
function mark(store, id, state, note = null) {
  const db = store.get();
  if (!read(db, MODEL, id)) return;
  const next = write(db, MODEL, id, { delivery_sms: state });
  store.commit(note ? postNote(next, MODEL, id, note) : next);
}

/** Send a delivery's queued campaign, then record on the delivery what its trace says. */
async function deliver(env, store, pickingId, send, onError) {
  const campaign = campaignOf(store.get(), pickingId);
  if (!campaign) {
    mark(store, pickingId, 'failed', 'The confirmation SMS could not be sent.');
    return;
  }
  try {
    await sendSmsCampaign(env, store, { id: campaign.id }, { send });
  } catch (error) {
    onError(error);
  }
  const traces = (store.get().records['sms.trace'] ?? []).filter((t) => t.campaign_id === campaign.id);
  const sent = traces.find((t) => t.state === 'sent');
  if (sent) mark(store, pickingId, 'sent', `Confirmation SMS sent to ${sent.phone}`);
  else if (traces.some((t) => t.state === 'uncertain')) mark(store, pickingId, 'failed', 'The confirmation SMS was interrupted and may not have reached the customer.');
  else mark(store, pickingId, 'failed', 'The confirmation SMS could not be sent.');
}

/**
 * Send every waiting confirmation text. A delivery is marked as started in the same save that queues its campaign, and
 * the campaign's trace records each attempt, so a text interrupted by a restart is finished or reported, never sent twice.
 * `send` replaces the SMS gateway (tests). One caller at a time.
 */
export async function sendDeliverySms(env, store, { send = sendSms, now = new Date(), onError = () => {} } = {}) {
  const configured = integrationStatus(env).sms;
  for (const { id } of inState(store.get(), 'sending')) {
    if (!configured) mark(store, id, 'failed', 'The confirmation SMS was interrupted and may not have reached the customer.');
    else await deliver(env, store, id, send, onError);
  }
  const oldest = new Date(now.getTime() - MAX_AGE_DAYS * DAY_MS).toISOString().slice(0, 10);
  for (const { id } of inState(store.get(), 'pending')) {
    const picking = read(store.get(), MODEL, id);
    if (picking?.delivery_sms !== 'pending') continue;
    if (!configured) { mark(store, id, 'failed', 'The confirmation SMS was not sent: text messages are not configured.'); continue; }
    if ((picking.date_done ?? '') < oldest) { mark(store, id, 'failed', 'The confirmation SMS was not sent: the delivery is too old.'); continue; }
    try {
      const db = store.get();
      if (!deliverySmsPhone(db, picking)) throw new Error('The customer has no mobile or phone number.');
      // The campaign and its trace belong to the delivery's company, not to whichever company the scheduler runs as.
      const made = create(db, 'sms.campaign', { name: `Delivery confirmation ${picking.name ?? ''}`.trim(), mailing_model: 'res.partner', body: deliverySmsText(db, picking), delivery_picking_id: picking.id, company_id: picking.company_id ?? 1 });
      const queued = queueSms(made.db, read(made.db, 'sms.campaign', made.id), { partnerId: picking.partner_id });
      store.commit(write(queued, MODEL, id, { delivery_sms: 'sending' }));
    } catch (error) {
      onError(error);
      mark(store, id, 'failed', 'The confirmation SMS was not sent: the customer has no number that can receive it.');
      continue;
    }
    await deliver(env, store, id, send, onError);
  }
}
