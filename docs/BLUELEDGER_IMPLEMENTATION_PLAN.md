# BlueLedger: Implementation Plan (2026-12-14)

The findings come from `BLUELEDGER_CURRENT_STATE_AUDIT.md`. Each item is fixed test-first: a failing test, the smallest correct change, then the focused suite and the full suite. Nothing is committed, pushed, deployed or migrated without owner approval.

## Phase A: Critical correctness

### A1. D-01 (P1): browser transfers and retirements send an Idempotency-Key

- **Scope:** the web client only. The server contract is unchanged.
- **Files:**
  - `frontend/js/api.js`: `post` accepts optional headers.
  - `frontend/js/pages/credits.js`: send a key; reuse it while the same request is being retried; drop it on success.
- **Key lifetime:** the key is kept in `sessionStorage`, keyed by credit, action and request body. A retry after a `503` ("submitted, not confirmed"), including after a page reload, therefore reuses the key and can never start a second transfer.
- **Acceptance:**
  - A signed-in holder transfers 1 credit through the real UI; it completes and the event is listed.
  - Repeating the identical submission after a `503` reuses the key.
- **Tests:** a new `ui.test.js` case using the real API, database and chain. Red before the fix (`400`), green after.
- **Rollback:** revert the two frontend files. No data is involved.

### A2. D-02 (P2): a COMPLETED operation replays only for an identical request

- **Scope:** `backend/src/services/chainOps.js` `run()`. Compare the stored payload before returning a COMPLETED replay. A mismatch gives `409`, as in-progress operations already do.
- **Dependencies and risk:** every other key is server-derived, and its callers reject repeats before `ops.run` (audit §4). For those, the change only turns a race loser's false success into `409`.
- **Acceptance:** same key and same body → `201` with the original transaction (the existing test). Same key and a different body → `409`, with no second movement.
- **Tests:** a new case in `recovery.test.js`.
- **Rollback:** revert one condition.

## Phase B: Security

### B1. S-01 (P1, release blocker): explicit proxy hop count

- **Scope:** `backend/src/app.js`. `TRUST_PROXY` is read as a hop count (`0`-`9`). Anything else means *not trusted*. Nothing in this deployment needs a CIDR trust list, so none is added. `"1"` now means one hop, not *every* hop.
- **Acceptance:**
  - With `TRUST_PROXY=1`, `req.ip` is the address appended by the nearest proxy, and a forged leftmost `X-Forwarded-For` has no effect.
  - Unset means the socket address, as today.
- **Tests:** a unit test on the parser, plus an HTTP test that forged headers don't change the rate-limit key.
- **Owner action (not done here):** measure the real hop count on Render, with and without the Vercel rewrite, and set `TRUST_PROXY` in the Render service. That is a production configuration change.

### B2. S-02 (P3): `/ready` doesn't echo internal error text

- **Scope:** `backend/src/app.js`. Log the error server-side; respond with a status only.
- **Tests:** an existing or new readiness test.

## Phase C: Backend and database

- C1. D-03 (P3): allow `PARTIALLY_CANCELLED` / `CANCELLED` in the `GET /credits?status=` filter. **Proposal:** derive the display status from the quantities. That changes a stored field's meaning, so it needs an owner decision.
- C2. D-04 (P3): a migration `012` CHECK (`retired + cancelled <= amount`). **Proposal only**: a migration needs owner approval.

## Phase D: Performance

- Measure the main read endpoints and a transfer at 1, 2, 4 and 8 concurrent clients against the isolated stack. Record latency, errors and pool use. Optimise only a demonstrated bottleneck.

## Phase E-F: Frontend/UX and integrations

- Covered by A1 for the one broken workflow. A wider visual redesign isn't justified by a verified defect and is out of scope for this pass. The existing contrast, wording and accessibility audits stay as the gate.

## Phase G: Release readiness

- Full suites before and after, with exact counts and exit codes (`BLUELEDGER_TEST_EVIDENCE.md`).
- Owner gates:
  - B1 production value;
  - Android release gates (`docs/NEXT_TASK.md`);
  - the C-02 backend proposal;
  - commit, push and deploy approval.
