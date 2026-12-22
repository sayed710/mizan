# Mizan: report for Claude Code (Dec 21, 08:00 to Dec 22, 17:25 Cairo)

Work done in Claude Duet on sayed710/mizan while Claude Code was at its limit. This file is the summary and the latest state.
The details of #442 to #468 (causes, review points, kept Qodo findings) are in `HANDOFF-2026-12-21.md`, on branch
`docs/handoff-2026-12-21` (693c931). Where the two differ, this file is newer.

> **Update, Dec 22, 18:00 Cairo:** Hussein stopped the Duet work and handed everything to Claude Code, #469 to #476 included.
> Duet pushes nothing more to the PR branches. Its unfinished fixes go to separate `wip/duet-<PR number>` branches; if one
> exists for a PR, read it before fixing that PR's Qodo findings. No PR head changed after this report was first written.
>
> **For live CI, Qodo and wip state per PR, use `live-state-2026-12-22.md` (18:05 Cairo). It is newer than the tables here.**
> #470 is now finished (Qodo 0, CI green, 6863/6863), so 27 PRs are ready for review and 7 are unfinished: #469, #471 to #476.

## Rules from Hussein
- **Merge nothing** until he says so (his words, Dec 22: "طيب متدمجش حاجة"). Review only.
- A PR is done when Qodo has no open finding on its head, CI is green and the full suite passes.

## State in short
- main is still 5be73a3 (Dec 18). 34 PRs are open, none merged, approved or closed.
- **Ready for review: 26 PRs**, #442, #443, #445 to #468.
- **Not finished: 8 PRs**, #469 to #476. Duet stopped in the middle of their Qodo fixes.

## Suggested order of work
1. Review the 26 ready PRs first, in the order below.
2. Then finish #469 to #476, starting from the `wip/duet-<PR number>` branches where they exist.
3. Before pushing a fix to any branch, fetch it first. Fixes go up a stack by merging, never by rebase.

## Where these facts come from
- Heads, bases, commits, stacking and migrations of #469 to #476: read from git on Dec 22, about 17:20 Cairo.
- CI, Qodo and suite results: from the Duet work session's reports (Dec 21 23:02 UTC for the 26 PRs, Dec 22 14:24 UTC for the
  8 new ones). They were not re-read from GitHub for this file, so check the live CI and Qodo state on each PR.

---

## What was done, in order
1. **Accounting (Dec 21 morning):** continued from the laptop session of Dec 18. Fixed CodeQL on main (#451), Qodo findings on
   #448 and #449, rebuilt the UAE Flick sender that was never pushed (#450), fixed a test that fails from Dec 21 on by date.
2. **Inventory (Dec 21):** re-checked the Dec 15 audit against main and opened #452 to #462.
3. **Strict fields (Dec 21 evening):** the 691 old failures of `MIZAN_STRICT_FIELDS=1 npm test` on main, fixed in #463 to #468.
4. **Finishing Inventory (Dec 22):** lazy push steps (#469), consignment (#470), then a second audit that found 12 more gaps;
   10 of them are in #471 to #476.

## The 26 PRs ready for review
Reported: CI green, full suites passing. Qodo at zero except the findings listed under "Qodo findings kept".

### Accounting (first)
| Order | PR | Head | What |
|---|---|---|---|
| 1 | #451 | b778cc9 | CodeQL finishes again on main; date-dependent test. **Must go first** |
| 2 | #445 | dc31d9a | UAE PINT AE 1.0.4 rules |
| 3 | #447 | e4b527b | Asset disposal with No Prorata |
| 4 | #448 | c4673d2 | Payments without a journal entry |
| 5 | #449 | 03f91e9 | Local ETA simulator |
| 6 | #450 | 0ed7723 | UAE sender to Flick Network |

### Inventory
| Stack | PR | Head | What |
|---|---|---|---|
| A | #442 | d7da787 | Cost history |
| A, on #442 | #456 | 628f295 | Negative stock |
| B | #443 | 555570e | Product info |
| B, on #443 | #459 | 5a33248 | Product Production Location |
| C | #446 | 3770298 | Over-delivery, Replenish window, lot properties |
| C, on #446 | #457 | a617814 | Waiting vs Waiting Another Operation, return of a return |
| C, on #457 | #458 | d47eb2c | Stock rules and routes, part 1 (migration 116) |
| C, on #458 | #460 | 6358fc2 | Procurement reads the rules (migration 117) |
| C, on #460 | #461 | 96d1b45 | Reordering-rule routes (migration 118) |
| C, on #461 | #462 | b747b83 | Rule and manufacturing delays, package type routes |
| From main | #452 | af0ca32 | Moves Analysis |
| From main | #453 | 9d13089 | Stock figures by warehouse and location |
| From main | #454 | 9b789c1 | Lot/serial sequences, lot customers and deliveries |
| From main | #455 | 8278704 | Quant Incoming Date, Expiration Dates switch, delivery SMS |

### Strict fields (any order, all from main)
| PR | Head | Area |
|---|---|---|
| #463 | d34edcf | Journal entries, bank lines, reconciliation |
| #464 | 7eae173 | Partners, companies |
| #465 | 10cb788 | POS, sales, purchase, HR, finance |
| #466 | 383b147 | Taxes, fiscal positions, accounts, products |
| #467 | 9d2583d | Stock tests |
| #468 | 989f71f | Journals, BoMs, analytic models |

With all six merged together, the strict suite passed 6838/6838.

### Changes since the Dec 21 handoff text
Its head numbers for three PRs are out of date:
- **#448:** 6e49b1e to c4673d2, a comment-only commit giving `noEntryPaymentChanged` its own docblock.
  The stale Qodo finding described in the handoff has since been dropped by Qodo.
- **#449:** ebb8fa9 to 03f91e9, which re-applies the #451 CodeQL fix so its own job can finish. Qodo had not reviewed this
  last commit when last checked. Qodo called the same change out of scope before, so it may flag it again.
- **#450:** 447151f to 0ed7723, which carries the same #451 fix.

### Qodo findings kept on purpose (Odoo 20 behaviour)
- Still open in Qodo: #458 (1) and #461 (4), each explained in a PR comment.
- Explained in code or on the PR: #446, #453, #454.
Please check these against Odoo 20 instead of taking them as given.

### Look closely at
- **#451:** the `applyPackageReservation` rewrite must be behaviour-neutral (same writes, same order).
- **#450:** the frozen field list, the lock once reported, the 60 s grace on `submitting`. Tested only on a fake Flick server.
- **#448:** the write guard reads the db before the write, the invariant after.
- **#456:** valuation of oversold units and the zero-quantity layer that settles them.
- **#458, #460, #461:** document flows for 1, 2 and 3 steps, plus the two intended changes in #461.
- **#465:** the manager check on expense analytics is stricter than Odoo's.

---

## The 8 unfinished PRs (Dec 22)
None of them changes the migrations. All are pushed; the heads below do not include the unfinished Qodo fixes.

| PR | Head | Base | What | Full suite |
|---|---|---|---|---|
| #469 | 0a96d62 | #462 | Push steps are created when the step before is done | 6948/6948 at 4633662 |
| #470 | b6bc538 | main | Consignment: stock owned by another partner | 6857/6857 at 570e957 |
| #471 | 518fa22 | main | Lots on invoices, auto-print, two transfer dialogs | passed at first push |
| #472 | 6d392a6 | #455 | Lot expiry alert activities | passed at first push |
| #473 | 791e2d8 | #454 | Product recall email from a lot | passed at first push |
| #474 | 50a8cf6 | main | Product availability on deliveries | passed at first push |
| #475 | 888746c | #456 | Rest of negative stock: unreserving, MOs, rentals | passed at first push |
| #476 | a07a66b | #469 | Customer lead time, Stock Rules Report, Exchange | passed at first push |

- **Qodo:** round 1 is fixed and pushed on #469 and #470. Fixes were under way on #471, #472, #473, #474 and #476 when work stopped.
  The Qodo state of #475 was not confirmed.
- **#476 does not contain the latest commit of #469** (0a96d62). #469 has to be merged into it before review.
- #469 and #470 each got a Qodo-fix commit after the suite results above.

### Behaviour changes to check in review
- **#469:** pull steps are still planned up front, but storage, pack and ship steps now appear only once the step before is
  done. Transfers already created with every step keep working. A cancelled later step stops the push. On sync, the server
  refuses a diff that leaves out the moves a push would add.
- **#470:** stock owned by another partner is never valued: no layer, no journal entry, no cost of goods sold. Reservation
  takes any owner's stock unless the line names one. Look at the sync guards that check consigned quants per place and lot.
- **#475:** a done move can take stock reserved by others, which are then reserved again from what is left. MO consumption and
  rental pickups no longer refuse a shortage and can leave stock negative.
- **#476:** confirming a sale dates the delivery from the promised or expected dates, less the Security Lead Time for Sales.
- **#473:** sends real emails, only after the user confirms, one per chosen delivery.
- **#471:** validating a transfer can open print pages by itself when its operation type asks for it.

## The 12 gaps from the second audit
| Gap | What | Where |
|---|---|---|
| 1 | Unreserving others' stock, MO consumption, rentals | #475 |
| 2 | Customer lead time and security lead time | #476 |
| 3 | Stock Rules Report | #476 |
| 4 | Lots on customer invoices | #471 |
| 5 | Expiry alert activity | #472 |
| 6 | Recall email from a lot | #473 |
| 7 | Product availability on deliveries | #474 |
| 8 | Auto-print on operation types | #471 |
| 9 | Zero-demand and package-destination dialogs | #471 |
| 10 | Units of measure on transfer lines (large) | **Not started, waits for Hussein** |
| 11 | Allocation report | **Not started, waits for Hussein** |
| 12 | Exchange on a done return | #476 |

## Merge order, when Hussein allows it
1. #451, then #445, #447, #448, #449, #450.
2. #442, then #456, then #475.
3. #443, then #459.
4. #446, #457, #458, #460, #461, #462, then #469, then #476.
5. #452 and #453; #454 then #473; #455 then #472; then #470, #471, #474.
6. #463 to #468 in any order.

Expect small conflicts in `src/models/index.js`, `src/i18n.js` and `src/i18n-patterns.js`. The position of the 8 new PRs follows
their bases; all 34 have not been test-merged together. That is worth doing before the first merge.

## What is left
- **Claude Code:** review the 26 ready PRs; bring #469 to #476 to Qodo zero, green CI and full suites; merge #469 into #476.
- **Hussein:** a decision on gaps 10 and 11, and permission to merge.
- **Needed for live use:** ETA preproduction registration with a signing tool, and a Flick account (API key, onboarded company, TRN,
  production URL).
