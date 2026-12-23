// Every environment variable the server reads, in one place (ARCH-009). checkConfig() runs at boot and refuses
// malformed values; docs/CONFIGURATION.md documents the same list (config.test.js keeps the three in step).

/** kind: port | flag (0/1) | url (http/https) | int | path | text | secret */
export const CONFIG = [
  { name: 'PORT', kind: 'port', default: '8069', about: 'HTTP port (0 picks a free port).' },
  { name: 'NODE_ENV', kind: 'text', about: '`production` turns off demo-only features.' },
  { name: 'MIZAN_DB', kind: 'path', default: 'mizan.sqlite', about: 'SQLite database file.' },
  { name: 'MIZAN_ADMIN_PASSWORD', kind: 'password', about: 'Password of the `admin` user created on first start, at least 8 characters (otherwise a random one is generated).' },
  { name: 'MIZAN_SECURE_COOKIE', kind: 'flag', about: 'Session cookies get `Secure`: on by default when `NODE_ENV=production`; `0` for plain-HTTP LAN use, `1` to force.' },
  { name: 'MIZAN_TRUST_PROXY', kind: 'flag', about: '`1` behind a reverse proxy: the client IP is read from `X-Forwarded-For`.' },
  { name: 'MIZAN_PUBLIC_URL', kind: 'url', about: 'Public origin of the site (links in emails, sitemap, Twilio signatures).' },
  { name: 'MIZAN_LOG_REQUESTS', kind: 'flag', default: '1', about: '`0` turns off the per-request JSON access log.' },
  { name: 'MIZAN_DEMO_PAYMENTS', kind: 'flag', about: '`1` lets the shop confirm orders without a payment (ignored in production).' },
  { name: 'MIZAN_PAYMENT_WEBHOOK_SECRET', kind: 'secret', about: 'HMAC-SHA256 shared secret used to sign and verify payment provider webhooks.' },
  { name: 'MIZAN_SMTP_HOST', kind: 'text', about: 'SMTP server; email is sent only when set.' },
  { name: 'MIZAN_SMTP_PORT', kind: 'port', default: '587', about: 'SMTP port.' },
  { name: 'MIZAN_SMTP_USER', kind: 'text', about: 'SMTP user.' },
  { name: 'MIZAN_SMTP_PASS', kind: 'secret', about: 'SMTP password.' },
  { name: 'MIZAN_SMTP_FROM', kind: 'text', about: 'Sender address.' },
  { name: 'MIZAN_SMTP_SECURE', kind: 'flag', about: '`1` for implicit TLS (port 465); otherwise STARTTLS when offered.' },
  { name: 'MIZAN_SMTP_INSECURE', kind: 'flag', about: '`1` accepts an invalid SMTP certificate (testing only).' },
  { name: 'MIZAN_AI', kind: 'flag', about: '`1` turns on AI features with the default Anthropic credentials.' },
  { name: 'ANTHROPIC_API_KEY', kind: 'secret', about: 'Anthropic API key for AI features.' },
  { name: 'ANTHROPIC_AUTH_TOKEN', kind: 'secret', about: 'Alternative Anthropic credential.' },
  { name: 'MIZAN_WHATSAPP_TOKEN', kind: 'secret', about: 'WhatsApp Cloud API token.' },
  { name: 'MIZAN_WHATSAPP_PHONE_ID', kind: 'text', about: 'WhatsApp sender phone number id.' },
  { name: 'MIZAN_WHATSAPP_APP_SECRET', kind: 'secret', about: 'Meta app secret used to verify webhook signatures.' },
  { name: 'MIZAN_WHATSAPP_VERIFY_TOKEN', kind: 'secret', about: 'Token Meta sends when the webhook is registered.' },
  { name: 'MIZAN_TWILIO_SID', kind: 'text', about: 'Twilio account SID for SMS.' },
  { name: 'MIZAN_TWILIO_TOKEN', kind: 'secret', about: 'Twilio auth token (also verifies inbound SMS).' },
  { name: 'MIZAN_TWILIO_FROM', kind: 'text', about: 'Twilio sender number.' },
  { name: 'MIZAN_ETA_CLIENT_ID', kind: 'text', about: 'ETA e-invoicing client ID (Egypt).' },
  { name: 'MIZAN_ETA_CLIENT_SECRET', kind: 'secret', about: 'ETA e-invoicing client secret.' },
  { name: 'MIZAN_ETA_TAXPAYER_ID', kind: 'text', about: 'Registration number the ETA credentials belong to; other issuers are refused.' },
  { name: 'MIZAN_ETA_SIGNER_URL', kind: 'text', about: 'Local signing service that uses the ETA USB token and returns a CAdES-BES signature; `scripts/eta-signer.ps1` is one for Windows.' },
  { name: 'MIZAN_ETA_SIGNER_TOKEN', kind: 'secret', about: 'Shared random text sent to the signing service as a bearer token; `scripts/eta-signer.ps1` requires it (16 characters or more).' },
  { name: 'MIZAN_ETA_UNSIGNED_TEST', kind: 'flag', about: '`1` files unsigned version 0.9 documents, which need no signer or USB token; refused outside the ETA test environment.' },
  { name: 'MIZAN_ETA_ID_URL', kind: 'text', default: 'https://id.preprod.eta.gov.eg', about: 'ETA identity (token) service base URL.' },
  { name: 'MIZAN_ETA_API_URL', kind: 'text', default: 'https://api.preprod.invoicing.eta.gov.eg', about: 'ETA invoicing API base URL.' },
  { name: 'MIZAN_ETA_INVOICE_TYPE', kind: 'text', about: 'Override the ETA documentType for invoices.' },
  { name: 'MIZAN_ETA_CREDIT_TYPE', kind: 'text', about: 'Override the ETA documentType for credit notes.' },
  { name: 'MIZAN_ETA_SIGNATURE_KEY', kind: 'text', default: 'signatureType', about: 'Property name of the signature type in signatures[].' },
  { name: 'MIZAN_ETA_SIGNATURE_TYPE', kind: 'text', default: 'I', about: 'Signature type value (I issuer, S service provider).' },
  { name: 'MIZAN_ETA_REFERENCE_KEY', kind: 'text', default: 'references', about: 'Property that carries the original invoice UUID on credit notes.' },
  { name: 'MIZAN_ETA_DOCUMENT_STATUS_PATH', kind: 'text', default: '/api/v1.0/documents/{uuid}/details', about: 'ETA get-document status path (`{uuid}` is replaced with the document UUID).' },
  { name: 'MIZAN_ETA_SEARCH_DOCUMENTS_PATH', kind: 'text', default: '/api/v1.0/documents/search', about: 'ETA document search path used to reconcile lost submission replies.' },
  { name: 'MIZAN_ETA_RECENT_DOCUMENTS_PATH', kind: 'text', default: '/api/v1.0/documents/recent', about: 'ETA recent documents lookup path used to reconcile lost submission replies.' },
  { name: 'MIZAN_FLICK_API_KEY', kind: 'secret', about: 'Flick Network API key for UAE e-invoices (sent in the `X-Flick-Auth-Key` header).' },
  { name: 'MIZAN_FLICK_PARTICIPANT_ID', kind: 'text', about: 'UUID of the active Flick participant (the onboarded seller) the e-invoices are sent from.' },
  { name: 'MIZAN_FLICK_SELLER_ID', kind: 'text', about: 'TRN (15 digits) or TIN (10 digits) of the company the Flick participant belongs to; documents of other sellers are refused.' },
  { name: 'MIZAN_FLICK_API_URL', kind: 'url', default: 'https://sb-ae-api.flick.network', about: 'Flick UAE API base URL; the default is the sandbox, production needs the address Flick gives.' },
  { name: 'MIZAN_FLICK_TIMEOUT_MS', kind: 'int', default: '30000', about: 'Milliseconds to wait for Flick before a send counts as not confirmed.' },
  { name: 'MIZAN_FLICK_REPLAY_MAX_HOURS', kind: 'int', default: '24', about: 'Hours after it started that a Flick send whose answer was lost is still replayed with its Idempotency-Key; older ones wait for a manual reconciliation.' },
  { name: 'MIZAN_SHIPPING_TOKEN', kind: 'secret', about: 'Token for carrier rate APIs.' },
  { name: 'MIZAN_MARKETPLACE_TOKEN', kind: 'secret', about: 'Token for marketplace order feeds.' },
  { name: 'MIZAN_DIST', kind: 'path', about: 'Built client folder (default `dist`).' },
  { name: 'MIZAN_ALLOW_RESET', kind: 'flag', about: '`1` allows "Reset demo" (wipe back to demo data; needs RESET typed, previous data saved first). Off by default, also under `npm start` and Docker; with `NODE_ENV=development` it is on unless `0`.' },
  { name: 'MIZAN_FORCE_TAKEOVER', kind: 'flag', about: '`1` takes the database over from a crashed server (otherwise wait 30 seconds).' },
  { name: 'MIZAN_BACKUP_DIR', kind: 'path', about: 'Folder for scheduled snapshots; scheduling is off when unset.' },
  { name: 'MIZAN_BACKUP_HOURS', kind: 'int', about: 'Hours between scheduled snapshots (default 24).' },
  { name: 'MIZAN_BACKUP_KEEP', kind: 'int', about: 'Snapshots kept (default 7).' },
];

const valid = {
  port: (v) => /^\d+$/.test(v) && Number(v) <= 65535,
  flag: (v) => v === '0' || v === '1',
  url: (v) => { try { return ['http:', 'https:'].includes(new URL(v).protocol); } catch { return false; } },
  int: (v) => /^\d+$/.test(v),
  path: (v) => v.trim() !== '',
  text: () => true,
  secret: () => true,
  password: (v) => v.length >= 8,
};
const expected = { port: 'a port number (0-65535)', flag: '0 or 1', url: 'an http(s) URL', int: 'a whole number', path: 'a file path', password: 'at least 8 characters' };

/** Problems with the configured values, as readable lines (empty = fine). Unset variables are never a problem. */
export function checkConfig(env = process.env) {
  return CONFIG.filter(({ name, kind }) => env[name] !== undefined && env[name] !== '' && !valid[kind](env[name]))
    .map(({ name, kind }) => `${name} must be ${expected[kind]}`);
}
