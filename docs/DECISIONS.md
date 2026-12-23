# Project decisions

Decisions taken on 2026-10-27 for the open items of the technical audit of 2026-10-26.
The owner delegated these choices. Each one can be revisited; the reason is recorded so that it can be.

## D1. Licence (LIC-001): all rights reserved, for now

The repository had no licence. It now has a proprietary `LICENSE` ("all rights reserved"), and `package.json` says `UNLICENSED`.

Why:
- It keeps every option open. A later move to MIT, Apache-2.0 or AGPL-3.0 is one commit. An open licence, once granted, cannot be taken back for the copies already released.
- LIC-002 (Odoo naming and behaviour) still needs legal review. Granting open-source rights before that review would widen any exposure.

Revisit after the legal review. If Mizan is to be open source, choose between Apache-2.0 (permissive, with a patent grant) and AGPL-3.0 (copyleft, also covers hosted use).

## D2. Architecture (ARCH-001, ARCH-008): keep Mizan, make the server authoritative step by step

The audit asked to choose between (A) re-platforming Mizan itself and (B) building on Odoo Community plus OCA.

Choice: (A).

Why:
- About 70 fix PRs already move Mizan towards (A): server-side guards and validation, server-assigned ids and numbers, an audit log, per-user companies, migrations and backups.
- (B) would discard the codebase and the work on it. Its licence (LGPL-3 core, AGPL for many OCA modules) would also shape how Mizan can be distributed, which D1 has not decided.

Order of work:
1. Merge the open P0 and P1 PRs, which close the worst data-integrity and permission gaps.
2. Move each workflow action (post, confirm, validate, pay) into a server command that runs the existing model function with the user's rights. The browser then sends commands instead of whole-record diffs. Start with accounting, stock and payroll (SEC-001, ACC-017, MOD-008).
3. Add ACLs and record rules on the server, and drop the client-side diff for workflow models.
4. Move storage from SQLite to PostgreSQL once commands are in place. Postgres gives real transactions and sequences, and multi-process writes (DB-009).

## D3. Repository visibility and branch protection (GOV-001, GOV-002, GOV-003)

- Make the repository private until the P0 and P1 fixes are merged. No secrets were found (GOV-003), but the code shows the open gaps and raises the LIC-002 question.
- Protect `main`:
  - require a pull request (0 approvals, so the owner can still merge alone);
  - block force pushes and deletion;
  - once the CI workflow (PR #11) is merged, also require its check to pass.

These are GitHub settings. The owner applies them under Settings, General and Settings, Branches: the automation proxy used for the fixes may not change repository settings.

## D4. E-invoicing (ACC-019): Egypt (ETA) first

The company data and users are Egyptian, so the Egyptian Tax Authority e-invoice comes first. The UAE and ZATCA phase 2 follow.

ETA submission needs:
- the taxpayer's API credentials;
- a signing certificate (a USB token or an HSM), for version 1.0 documents only.

The document format, validation and submission client are built first. Live submission waits for those credentials.

Until then `node scripts/eta-simulator.mjs` stands in for ETA and for the signer on this machine. It follows the published contract, signs with a throwaway certificate (real CAdES-BES, openssl 3) and prints the `MIZAN_ETA_*` values to start the server with. Passing against it does not replace the preprod test with the taxpayer's own registration.

Two pieces the taxpayer does not have to buy or wait for:
- Testing without a token: ETA validates no signature on version 0.9 documents, whose structure is that of 1.0. `MIZAN_ETA_UNSIGNED_TEST=1` files those, on the preprod address or this machine only, so the preprod test needs the taxpayer's registration and API credentials but no token.
- Signing with the token: `scripts/eta-signer.ps1` is the signing service for a Windows PC. It uses the token through the Windows certificate store, so no signing software has to be bought. It signs only for a caller on the same computer that sends `MIZAN_ETA_SIGNER_TOKEN`. The token itself still comes from a licensed provider.

## D5. UAE e-invoices (ACC-019): send through Flick Network

UAE invoices and credit notes go to the Peppol network through Flick Network, a UAE-accredited Peppol service provider (Ministry of Finance accreditation 138271). Mizan already builds the PINT AE UBL XML (`src/models/pintAe.js`); `server/flickAe.js` sends that XML to Flick's UAE API (`POST /v3/{participant}/documents`, `X-Flick-Auth-Key`) and reads the status back (`GET /v3/{participant}/documents/{id}`). The design follows the ETA sender (D4).

Why:
- Flick takes raw UBL XML, so the PINT AE builder stays the one source of the document; there is no second JSON mapping to keep in step.
- Flick's `Idempotency-Key` makes a resend safe. A send whose answer is lost (timeout, outage, cut connection) is kept as "Not Confirmed" with its key and the exact XML. The refresh button, and the hourly scheduler, replay it with the same key: Flick returns the original document (`is_duplicate: true`) instead of filing a second one. ETA has no such key, which is why its reconciliation searches by invoice number.
- A validation refusal (HTTP 400) stores nothing at Flick, so the document is marked Rejected with Flick's error lines and can be corrected (reset to draft) and sent again under a new key. A 401, 403 or 404 means the configuration is wrong: nothing is recorded and the error is shown.
- Once Flick holds a document (Sending, Not Confirmed, Processing, Completed) it cannot be reset to draft; a correction is a credit note, as for ETA. The same holds for any document Flick reports as reported to the tax authority, even when its Peppol delivery failed: it cannot be reset, wiped or sent again.
- From the moment a send is claimed (any Flick status but Rejected), the invoice fields the PINT AE XML is built from (number, dates, partner, currency and rate, lines, payment terms, cash rounding, narration, reference, payment reference, source document, bank account, credit note reason and origin, e-invoice UUID) cannot change, for anyone, so the stored invoice always matches what was filed. Payments stay possible. Linked records (the customer, products, the company) are not frozen.
- A lost send is replayed only within `MIZAN_FLICK_REPLAY_MAX_HOURS` (default 24) of its start, because Flick does not say how long it keeps an Idempotency-Key; an older one is marked for a manual reconciliation and the scheduler leaves it alone. A send cut off by a server restart (left in Sending) is picked up by the scheduler and finished through the same replay.
- A status answer that lacks the document ID or a known lifecycle status is not applied: the stored filing stays as it was and the error is noted.

Flick's docs leave some points open (the 401 answer, error details on a failed document, how long a key is kept, the production URL). Each assumption is listed in one comment at the top of the adapter in `server/flickAe.js`, so a change after the first sandbox run touches one place.

Live use needs, from the owner: a Flick account, an API key, the seller onboarded at Flick as an active participant (its UUID), and Flick's production address. Set them in the `MIZAN_FLICK_*` variables (docs/CONFIGURATION.md). The default address is Flick's sandbox.
