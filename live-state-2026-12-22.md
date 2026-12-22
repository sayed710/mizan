# Live state, Dec 22 2026 ~16:05 UTC (Duet hand-off to Claude Code)

Duet stopped all work at Hussein's word ("وقف الشغل اللي انت بتعمله وخلي كلود يكمل عليه"). Every subagent and test run is stopped. Nothing was merged, closed or deleted. From here Duet pushes nothing to the PR branches #442 to #476.

Unfinished fixes were never pushed to the PR branches. They are on separate branches `wip/duet-<PR>` (each checked with `git ls-remote`). There is a second copy of each as a git bundle and a patch in `reports/wip-2026-12-22/`. Working files (agent briefs, Qodo findings as text, PR bodies) are in `reports/wip-2026-12-22/notes/`.

How to take a wip branch: on the PR branch, `git merge --ff-only origin/wip/duet-<PR>` (every wip branch sits on top of its PR head). Then run eslint, typecheck and the full suite, and push to the PR.

## New PRs #469 to #476

CI is green unless the table says otherwise. When "test" is red with CodeQL cancelled, that is the known CodeQL time-out on main. Unmerged #451 fixes it; the PRs' own code is not the cause.

| PR | What | Base | PR head | Qodo open on head | wip branch (commit) | Qodo findings the wip fixes | Still open | Tests on wip |
|---|---|---|---|---|---|---|---|---|
| #469 | Lazy push steps | #462 | 0a96d62 (round 1: all 4 fixed, 6952/6952) | 1 (round 2: "stock users can fake required transfers", `missingPush` in syncStockValuation.js) | wip/duet-469 (6d5eb0f) | round 2 only partly: unfinished code and test edits | round-2 finding; also update the PR body: the skip check is now per line, and a new difference is that it never joins a transfer whose step before isn't done | not run (suite stopped part way, no failures in the part that ran) |
| #470 | Consignment | main | b6bc538 | 0 | none (nothing unsaved) | all 5 handled in b6bc538 (4 fixed; for finding 5, unreserve and backorders drop the owner as in Odoo 20) | PR body: remove "Not done: owner on scrap orders" (now done) | 6863/6863 |
| #471 | Lots on invoices, auto-print, two dialogs | main | 518fa22 | 6 | wip/duet-471 (c2bb741) | 1 package report empty; 2 credit-note lots (tests only, it already followed Odoo); 3 labels auto-print; 4 cancelled invoices (kept as in Odoo, with a test); 5 earlier invoices; 6 PDF columns | check each against Qodo's text | not run (suite stopped part way, no failures so far) |
| #472 | Lot expiry alerts | #455 | 6d392a6 | 1 | wip/duet-472 (9b542e6) | the API create passes the caller as Responsible | none known | lint clean; suite stopped part way, no failures so far |
| #473 | Lot recall email | #454 | 791e2d8 | 1 | wip/duet-473 (496c8b9) | the wizard starts from the recall text, with no template preselected | none known | lint clean; suite stopped part way, no failures so far |
| #474 | Availability on deliveries | main | 50a8cf6 | 7 | wip/duet-474 (3caa9fb) | all 7 addressed (per-line route steps, reserved-line checks, package compare, unsaved edits, by-day report, undated receipt, link title) | check against Qodo's text | not run (suite stopped part way, no failures so far) |
| #475 | Rest of negative stock | #456 | 888746c | 4 | wip/duet-475 (abb2b41) | 1 lot identity, 2 release only affected lines, 3 user-set lines; 4 lowered receipt frees nothing, as in Odoo | finding 4 needs a PR comment with the Odoo reasoning | not run (suite stopped part way, no failures so far) |
| #476 | Lead time, Stock Rules Report, vendor exchange | #469 | a07a66b | 8 | wip/duet-476 (7d552e9; it includes the merge of #469's 0a96d62, commit 025a302) | 1 variants, 2 expected date from the confirmation day, 3 bought goods dated for the sale, 4 whole days only, 6 other company's rules, 8 delivery dated by its own lines | 5 unselected warehouses in the report, 7 rule arrows end at the wrong place: not seen in the wip commits; verify | not run (suite stopped part way, no failures so far) |

Stacks: #469 sits on the routes stack (#446 → #457 → #458 → #460 → #461 → #462 → #469 → #476). #472 is on #455, #473 on #454, and #475 on #456 (which is on #442). Merge fixes up the stack; never rebase.

Likely conflicts to settle when merging:
- #470 with #455/#456 in quant.js, with #442 in valuation.js, and in picking.js/sales.js.
- #474 touches ui.jsx/List.jsx.
- #471 touches picking-actions.js.
- Product form: #472 (responsible_id) and #476 (sale_delay).

Inventory not done, waiting for Hussein's word:
- gap 10: units on transfer lines (large);
- gap 11: allocation report.

## Other open PRs (read 16:03 UTC)

- **CI:** green on every one.
- **Qodo:** 0 open on #442, #443, #445–#457, #459, #460, #462–#468.
  - #458 has 1 and #461 has 4: all kept as Odoo 20 behaviour, explained in PR comments.
  - On #449, Qodo last reviewed a68aac4; the head is 03f91e9.
- **Heads:**
  - #442 d7da787, #443 555570e, #445 dc31d9a, #446 3770298, #447 e4b527b, #448 c4673d2, #449 03f91e9, #450 0ed7723, #451 b778cc9
  - #452 af0ca32, #453 9d13089, #454 9b789c1, #455 8278704, #456 628f295, #457 a617814, #458 d47eb2c, #459 5a33248, #460 6358fc2, #461 96d1b45, #462 b747b83
  - #463 d34edcf, #464 7eae173, #465 10cb788, #466 383b147, #467 9d2583d, #468 989f71f

## Worktrees on the Duet machine (all checked with git status, local commits vs remotes, and stashes)

All have nothing unsaved after the wip pushes. There are no stashes, and no local branch has commits missing from GitHub.
- **mizan** (claude/project-thread-ikh2ah): nothing unsaved.
- **Gap and lazy-push worktrees:** gap-a, gap-b1, gap-b2, gap-c, gap-d, gap-e and inv-lazy all match their wip/duet-<PR> branch above.
- **inv-consign:** nothing unsaved (PR head b6bc538).
- **The rest:** inv-a, inv-a2, inv-a3, inv-a4, inv-b, inv-c, inv-d, inv-e, inv-f, inv-g, inv-g1, sf-misc, sf-move, sf-partner, sf-rest, sf-stock, sf-tax, w442, w443, w446, w448, w449, wcq, wdoc and wflick: nothing unsaved.

The handoff file HANDOFF-2026-12-21.md (docs/handoff-2026-12-21, 693c931) was not updated with the Dec 22 work. This file and reports/REPORT-FOR-CLAUDE-CODE-2026-12-22.md cover it.
