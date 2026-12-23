# Configuration

The server reads these environment variables. The list lives in `server/config.js`. At startup the server checks every variable that is set and refuses to start if a value is malformed. For example, `PORT` must be a number and a flag must be `0` or `1`. Unset variables use their default.

| Variable | Kind | Default | Meaning |
|---|---|---|---|
| `PORT` | port | `8069` | HTTP port (0 picks a free port). |
| `NODE_ENV` | text |  | `production` turns off demo-only features. |
| `MIZAN_DB` | path | `mizan.sqlite` | SQLite database file. |
| `MIZAN_ADMIN_PASSWORD` | password |  | Password of the `admin` user created on first start, at least 8 characters (otherwise a random one is generated). |
| `MIZAN_SECURE_COOKIE` | flag |  | Session cookies get `Secure`: on by default when `NODE_ENV=production`; `0` for plain-HTTP LAN use, `1` to force. |
| `MIZAN_TRUST_PROXY` | flag |  | `1` behind a reverse proxy: the client IP is read from `X-Forwarded-For`. |
| `MIZAN_PUBLIC_URL` | url |  | Public origin of the site (links in emails, sitemap, Twilio signatures). Quotation and order emails include the customer's online link, which carries its access token, only when this is set. |
| `MIZAN_LOG_REQUESTS` | flag | `1` | `0` turns off the per-request JSON access log. |
| `MIZAN_DEMO_PAYMENTS` | flag |  | `1` lets the shop confirm orders without a payment (ignored in production). |
| `MIZAN_SMTP_HOST` | text |  | SMTP server; email is sent only when set. |
| `MIZAN_SMTP_PORT` | port | `587` | SMTP port. |
| `MIZAN_SMTP_USER` | text |  | SMTP user. |
| `MIZAN_SMTP_PASS` | secret |  | SMTP password. |
| `MIZAN_SMTP_FROM` | text |  | Sender address. |
| `MIZAN_SMTP_SECURE` | flag |  | `1` for implicit TLS (port 465); otherwise STARTTLS when offered. |
| `MIZAN_SMTP_INSECURE` | flag |  | `1` accepts an invalid SMTP certificate (testing only). |
| `MIZAN_AI` | flag |  | `1` turns on AI features with the default Anthropic credentials. |
| `ANTHROPIC_API_KEY` | secret |  | Anthropic API key for AI features. |
| `ANTHROPIC_AUTH_TOKEN` | secret |  | Alternative Anthropic credential. |
| `MIZAN_WHATSAPP_TOKEN` | secret |  | WhatsApp Cloud API token. |
| `MIZAN_WHATSAPP_PHONE_ID` | text |  | WhatsApp sender phone number id. |
| `MIZAN_WHATSAPP_APP_SECRET` | secret |  | Meta app secret used to verify webhook signatures. |
| `MIZAN_WHATSAPP_VERIFY_TOKEN` | secret |  | Token Meta sends when the webhook is registered. |
| `MIZAN_TWILIO_SID` | text |  | Twilio account SID for SMS. |
| `MIZAN_TWILIO_TOKEN` | secret |  | Twilio auth token (also verifies inbound SMS). |
| `MIZAN_TWILIO_FROM` | text |  | Twilio sender number. |
| `MIZAN_ETA_CLIENT_ID` | text |  | ETA e-invoicing client ID (Egypt). |
| `MIZAN_ETA_CLIENT_SECRET` | secret |  | ETA e-invoicing client secret. |
| `MIZAN_ETA_TAXPAYER_ID` | text |  | Registration number the ETA credentials belong to; other issuers are refused. |
| `MIZAN_ETA_SIGNER_URL` | text |  | Local signing service that uses the ETA USB token and returns a CAdES-BES signature; `scripts/eta-signer.ps1` is one for Windows. |
| `MIZAN_ETA_SIGNER_TOKEN` | secret |  | Shared random text sent to the signing service as a bearer token; `scripts/eta-signer.ps1` requires it (16 characters or more). |
| `MIZAN_ETA_UNSIGNED_TEST` | flag |  | `1` files unsigned version 0.9 documents, which need no signer or USB token; refused outside the ETA test environment. |
| `MIZAN_ETA_ID_URL` | text | `https://id.preprod.eta.gov.eg` | ETA identity (token) service base URL. |
| `MIZAN_ETA_API_URL` | text | `https://api.preprod.invoicing.eta.gov.eg` | ETA invoicing API base URL. |
| `MIZAN_ETA_INVOICE_TYPE` | text |  | Override the ETA documentType for invoices. |
| `MIZAN_ETA_CREDIT_TYPE` | text |  | Override the ETA documentType for credit notes. |
| `MIZAN_ETA_SIGNATURE_KEY` | text | `signatureType` | Property name of the signature type in signatures[]. |
| `MIZAN_ETA_SIGNATURE_TYPE` | text | `I` | Signature type value (I issuer, S service provider). |
| `MIZAN_ETA_REFERENCE_KEY` | text | `references` | Property that carries the original invoice UUID on credit notes. |
| `MIZAN_ETA_DOCUMENT_STATUS_PATH` | text | `/api/v1.0/documents/{uuid}/details` | ETA get-document status path (`{uuid}` is replaced with the document UUID). |
| `MIZAN_ETA_SEARCH_DOCUMENTS_PATH` | text | `/api/v1.0/documents/search` | ETA document search path used to reconcile lost submission replies. |
| `MIZAN_ETA_RECENT_DOCUMENTS_PATH` | text | `/api/v1.0/documents/recent` | ETA recent documents lookup path used to reconcile lost submission replies. |
| `MIZAN_FLICK_API_KEY` | secret |  | Flick Network API key for UAE e-invoices (sent in the `X-Flick-Auth-Key` header). |
| `MIZAN_FLICK_PARTICIPANT_ID` | text |  | UUID of the active Flick participant (the onboarded seller) the e-invoices are sent from. |
| `MIZAN_FLICK_SELLER_ID` | text |  | TRN (15 digits) or TIN (10 digits) of the company the Flick participant belongs to; documents of other sellers are refused. |
| `MIZAN_FLICK_API_URL` | url | `https://sb-ae-api.flick.network` | Flick UAE API base URL; the default is the sandbox, production needs the address Flick gives. |
| `MIZAN_FLICK_TIMEOUT_MS` | int | `30000` | Milliseconds to wait for Flick before a send counts as not confirmed. |
| `MIZAN_FLICK_REPLAY_MAX_HOURS` | int | `24` | Hours after it started that a Flick send whose answer was lost is still replayed with its Idempotency-Key; older ones wait for a manual reconciliation. |
| `MIZAN_SHIPPING_TOKEN` | secret |  | Token for carrier rate APIs. |
| `MIZAN_MARKETPLACE_TOKEN` | secret |  | Token for marketplace order feeds. |
| `MIZAN_PAYMENT_WEBHOOK_SECRET` | secret |  | HMAC-SHA256 shared secret used to sign and verify payment provider webhooks. |
| `MIZAN_DIST` | path |  | Built client folder (default `dist`). |
| `MIZAN_ALLOW_RESET` | flag |  | `1` allows "Reset demo" (wipe back to demo data; needs RESET typed, previous data saved first). Off by default, also under `npm start` and Docker; with `NODE_ENV=development` it is on unless `0`. |
| `MIZAN_FORCE_TAKEOVER` | flag |  | `1` takes the database over from a crashed server (otherwise wait 30 seconds). |
| `MIZAN_BACKUP_DIR` | path |  | Folder for scheduled snapshots; scheduling is off when unset. |
| `MIZAN_BACKUP_HOURS` | int |  | Hours between scheduled snapshots (default 24). |
| `MIZAN_BACKUP_KEEP` | int |  | Snapshots kept (default 7). |

## Logs

- The server writes one JSON object per line, with the fields `time`, `level` and `msg`. Errors go to stderr; everything else goes to stdout.
- Every HTTP request is logged with its `requestId`, method, path, status and duration in ms. Set `MIZAN_LOG_REQUESTS=0` to turn this off.
- The same id is sent back in the `X-Request-Id` header. On a server error, the response body also carries it as `requestId`, so a user can quote it when reporting a problem.
- Two lines stay plain text for humans: the startup line (`Mizan listening on …`) and the first-start admin line.
