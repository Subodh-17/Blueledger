# Ledger Integrity Test & Mutation Evidence (`fix/ledger-chain-integrity`)

**Branch:** `fix/ledger-chain-integrity` (branched from `49066e4ba6ef444bb66699d848bcdd6535550320`)  
**Worktree:** `E:\Projects\blueledger-ledger-chain-integrity`  
**Isolated Test Database:** Docker container `bcmrv-test-pg` (`127.0.0.1:55432`, `blue_carbon_mrv_test`, verified `shobj_description = 'bcmrv:disposable-test-database'`)

---

## 1. Final Suite Verification Commands & Observed Results (Unmodified Final Tree)

| Check Scope | Command Executed | Outcome / Counts | Duration |
|---|---|---|---|
| Full Backend + UI Suite | `node backend/tests/run.js` (against verified `bcmrv-test-pg`, Hardhat ephemeral chain + Playwright/jsdom) | **223 tests, 223 passed, 0 failed, 0 skipped** (`exit 0`) — includes `ledger-integrity.test.js` (`ok 67`–`ok 80`) & `ui.test.js` `Case 12 (UI)` (`ok 200`) | `391427.91 ms` |
| Smart Contract Suite | `Set-Location blockchain && npx hardhat test` | **50 passing, 0 failing** (`exit 0`) | `8 s` |
| Frontend Integrity Check | `node scripts/check-frontend.js` | **Passed** (`25 files, 19 modules parsed, imports and assets resolved, no external origins or inline styles, wording audit clean, contrast audit passed for 23 colour pairs`) (`exit 0`) | `< 1 s` |
| Static JS Syntax Checks | `node --check` on all 10 modified/added `.js` files (`chain.js`, `chainOps.js`, `chainHandlers.js`, `consistency.js`, `credits.js`, `disputes.js`, `routes/index.js`, `tests/helpers.js`, `tests/ledger-integrity.test.js`, `tests/ui.test.js`) | **10/10 OK** (`exit 0`) | `< 1 s` |
| Patch Hygiene & Secret Scan | `git diff --check` + secret regex scan across `git diff` + `git -C E:\Projects\blueledger-ledger-idempotency-only status --short` | **`git diff --check` OK**, zero secret patterns, PR #7 HEAD `49066e4ba6ef444bb66699d848bcdd6535550320` unmodified | `< 1 s` |

---

## 2. Red Baseline vs Green Post-Fix Progression

1. **Red Baseline on unmodified PR #7 (`49066e4ba6ef444bb66699d848bcdd6535550320`):**
   - Running `ledger-integrity.test.js` + `ui.test.js` produced **39 tests, 27 passed, 12 failed** (`Case 1`, `Case 1b`, `Case 2`, `Case 3 & 4`, `Case 5`, `Case 6`, `Case 7`, `Case 8`, `Case 8b`, `Case 9`, `Case 12 (API)`, and `Case 12 (UI)` failed; existing `ui.test.js` tests plus `Case 10` and `Case 11` passed).
2. **Green Final Run on `fix/ledger-chain-integrity`:**
   - All 14 adversarial subtests in `backend/tests/ledger-integrity.test.js` (`ok 67`–`ok 80` inside `run.js`) plus `Case 12 (UI)` (`ok 200` inside `ui.test.js`) and all existing tests passed (**223 / 223**, `0` failures).

---

## 3. Isolated `%TEMP%` Mutation Testing Evidence

Every mutation ran inside an isolated temporary copy (`%TEMP%\blueledger-mut-*`, removed in `finally`), leaving the repository working tree untouched.

| ID | Target File | Mutation Injected | Test Suite Run | Observed Result |
|---|---|---|---|---|
| `M1_FAILED_changed_payload` | `backend/src/services/chainOps.js` | Disabled `!same(cur.payload, incoming)` conflict guard on `FAILED` `op_ref` rows | `backend/tests/ledger-integrity.test.js` | **Killed** (`exitCode: 1`, `killed: true`) |
| `M2_CREDIT_CANCEL_empty_probe` | `backend/src/services/chainHandlers.js` | Replaced empty-event `findAnyRefEvent` conflict check with truthy `{ status: "FOUND", txHash: null }` | `backend/tests/ledger-integrity.test.js` | **Killed** (`exitCode: 1`, `killed: true`) |
| `M3_CREDIT_ISSUE_holder_check` | `backend/src/services/chainHandlers.js` | Dropped `!sameAddr(oc.creditHolder, org.wallet_address)` check | `backend/tests/ledger-integrity.test.js` | **Killed** (`exitCode: 1`, `killed: true`) |
| `M4_receiptFor_depth_guard` | `backend/src/services/chain.js` | Bypassed `head - num + 1 < cfg.confirmations` `PENDING` guard in `receiptFor()` | `backend/tests/ledger-integrity.test.js` | **Killed** (`exitCode: 1`, `killed: true`) |
| `M5_attempts_fence_patch` | `backend/src/services/chainOps.js` | Removed `AND attempts=$2` predicate from `patch()` `UPDATE` | `backend/tests/ledger-integrity.test.js` | **Killed** (`exitCode: 1`, `killed: true`) |
| `M6_frontend_slot_keep_inverted` | `frontend/js/api.js` | Inverted `keep` rule in `postIdempotent()` (`OPERATION_IN_PROGRESS` removed slot; `OPERATION_FAILED` kept slot) | `backend/tests/ui.test.js` | **Killed** (`exitCode: 1, signal: null`; failed `ui.test.js:607` `OPERATION_IN_PROGRESS keeps pending key slot: 0 !== 1`) |

---

## 4. Audit Finding Traceability Matrix

| Scope / Audit Finding | Confirmed Root Cause | Code Change (`E:\Projects\blueledger-ledger-chain-integrity`) | Regression Test (`ledger-integrity.test.js` / `ui.test.js`) | Mutation Evidence | Final Status |
|---|---|---|---|---|---|
| **2A. `FAILED` op retry & payload immutability** | `chainOps.run()` allowed `FAILED` restarts and overwrote `payload`/`actor_id` unconditionally even for financial `op_ref` operations (`CREDIT_TRANSFER`/`RETIRE`/`CANCEL`). | `chainOps.js`: partitioned `isFinancialOp`; forbid changed payloads across all states (`409 IDEMPOTENCY_CONFLICT`); reject `FAILED` financial retries (`409 OPERATION_FAILED`/`OPERATION_DIVERGENT`); atomic `FAILED -> PENDING` restart only for clean non-`op_ref` workflow ops. | `Case 1`, `Case 2`, `Case 3 & 4`, `Case 12 (API)` (`ok 67`, `ok 69`, `ok 70`, `ok 79`) | `M1_FAILED_changed_payload` killed | **Fixed & Verified** |
| **2A. Attempts fencing & reservation safety** | Stale workers could overwrite newer `attempts` in `patch`/`release`/`COMPLETED`/`FAILED`; `credit_reservations` `ON CONFLICT` omitted `org_id=$3`; `disputes.syncFreeze` executed raw unlocked SQL (`cancelUnsentPendingFreeze`). | `chainOps.js`: added `FenceError` + `attempts=$2` (`rowCount===1`) on all state updates; serialized `finalizeConfirmed`; retained `ACTIVE` reservation on `UNKNOWN` un-superseded broadcasts. `credits.js`: added `org_id=$3` in `ON CONFLICT`. `disputes.js` & `chainHandlers.js`: moved dispute-count check inside fenced `CREDIT_FREEZE.submit()`. | `Case 1`, `Case 9`, `Case 10`, `Case 13` (`ok 67`, `ok 76`, `ok 77`, `ok 80`) | `M5_attempts_fence_patch` killed | **Fixed & Verified** |
| **2B. Late-mined tx detection, quarantine & `reconcile()`** | Permanent error path skipped re-probe and blindly released reservations when earlier broadcasts mined or sat in mempool; `reconcile()` ignored `FAILED` rows with unresolved broadcasts; `consistency.js` hid `FAILED` `op_ref` chain effects. | `chainOps.js`: `inspectBroadcasts()` with `nonceOf(from)` check, pre-`FAILED` `verifyProbe()`, `quarantineMismatch()` (`ON_CHAIN_MISMATCH`), Pass 2 `reconcileFailedOp()` with `LATE_CHECK_CLOSED`. `consistency.js`: `failedByRef` vs `nonFailedRefs` + `FAILED_WITH_CHAIN_EFFECT`. | `Case 1`, `Case 1b`, `Case 10` (`ok 67`, `ok 68`, `ok 77`) | `M1_FAILED_changed_payload` + live Hardhat late-mining tests | **Fixed & Verified** |
| **2C. Handler probe correctness** | `CREDIT_CANCEL` probe returned `{ tx: null }` on empty event lists; `CREDIT_ISSUE` omitted `creditHolder`; `CREDIT_FREEZE` fell back to older dispute events; `CREDIT_TRANSFER`/`RETIRE`/`PROJECT_REGISTER`/`RECORD_ANCHOR`/`VERIFICATION`/`ROLE_CHANGE` lacked strict arg checks or depth normalization. | `chainHandlers.js`: all 9 handlers return strictly `null | { status: "FOUND" | "CONFLICT" }`; `CREDIT_CANCEL`/`TRANSFER`/`RETIRE` verify full args + `findAnyRefEvent`; `CREDIT_ISSUE` verifies `oc.creditHolder`; `CREDIT_FREEZE` verifies exact `caseHash`; `ROLE_CHANGE` matches `RoleChanged`. `chainOps.js`: centralized `verifyProbe()`. | `Case 5`, `Case 6`, `Case 7`, `Case 8b` (`ok 71`, `ok 72`, `ok 73`, `ok 75`) | `M2_CREDIT_CANCEL_empty_probe`, `M3_CREDIT_ISSUE_holder_check` killed | **Fixed & Verified** |
| **2D. `CHAIN_CONFIRMATIONS` & `TRANSACTION_REPLACED`** | Shallow confirmations (`1`, `2`, `>2`) fell through `SUBMITTED` -> `probe()`, `txOf()` bypassed `PENDING` depth, `receiptFor()` checked revert status before depth, and `classify()` marked `TRANSACTION_REPLACED` permanent via `\|\| e.reason`. | `chain.js`: depth & canonical block check before `rc.status !== "0x1"` in `receiptFor()`; removed `\|\| e.reason`; handled `TRANSACTION_REPLACED` in `wait()`. `chainOps.js`: `SUBMITTED` `PENDING` throws `503` directly; `verifyProbe()` gates `CONFIRMED` vs `PENDING` vs `UNKNOWN`. | `Case 8`, `Case 13` (`ok 74`, `ok 80`) | `M4_receiptFor_depth_guard` killed | **Fixed & Verified** |
| **2E. `/credits/:id/cancel` `Idempotency-Key` & browser slot handling** | `POST /api/credits/:id/cancel` lacked `idemKey(req)` middleware; `disputes.js` cancel UI omitted `Idempotency-Key`; permanent `409`s leaked `details.code` into UI toasts or deadlocked browser slots; `401`/`429` risk needed explicit preservation. | `routes/index.js`, `credits.js`: enforced `idemKey(req)` + mismatch `400` + `PRECONDITION_FAILED` codes. `frontend/js/api.js`: stripped `code` in `fail()` + shared `postIdempotent()` wired to `pages/credits.js` & `pages/disputes.js`. | `Case 12 (API)` (`ok 79`), `Case 12 (UI)` (`ok 200`), `disputes.test.js` (`ok 16`–`ok 24`) | `M6_frontend_slot_keep_inverted` killed | **Fixed & Verified** |
| **2F. Non-`op_ref` workflow recovery preserved** | Guardrails needed to preserve legitimate parameter/actor/retry recovery across workflow operations without `op_ref`. | `chainOps.js`: non-`op_ref` `FAILED -> PENDING` restarts allowed cleanly when `verifyProbe()` is `null` and broadcasts are dead, plus cross-actor `PENDING`/`SUBMITTED` recovery preserved. | `Case 11` (`ok 78`), `recovery.test.js`, `txrecovery.test.js` | `verifyProbe` + full `223/223` regression pass | **Verified** |
