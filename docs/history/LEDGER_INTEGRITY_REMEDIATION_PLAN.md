# Ledger Integrity Remediation Plan — BlueLedger (`fix/ledger-chain-integrity`)

**Base Commit:** `49066e4ba6ef444bb66699d848bcdd6535550320` (`upgrade/ledger-idempotency-only`, PR #7)  
**Target Branch & Worktree:** `fix/ledger-chain-integrity` in `E:\Projects\blueledger-ledger-chain-integrity`  
**Audit References:** `reports/ANTIGRAVITY_PR7_INDEPENDENT_REVIEW.md`, `reports/PR7_LATE_MINED_TRANSACTION_ANALYSIS.md`

---

## Final Architecture & Invariants (Post-EGM Refinement)

1. **Two Distinct Operation Regimes in `chainOps.js`:**
   - **Financial `op_ref`-bound operations (`CREDIT_TRANSFER`, `CREDIT_RETIRE`, `CREDIT_CANCEL`):** `(idempotency_key) -> (canonical payload, actor_id, op_ref)` is **immutable** once inserted. A changed payload/actor on an existing key in **any** state (`PENDING`, `SUBMITTED`, `CONFIRMED`, `COMPLETED`, `FAILED`) returns `409` (`details.code = "IDEMPOTENCY_CONFLICT"`). Failed `op_ref` rows never mutate or restart via `run()`; they return `409` (`OPERATION_FAILED` or `OPERATION_DIVERGENT`), while late-mined resolution runs through `reconcile()`.
   - **Deterministic workflow operations without `op_ref` (`PROJECT_REGISTER`, `RECORD_ANCHOR`, `VERIFICATION`, `CREDIT_ISSUE`, `CREDIT_FREEZE`, `ROLE_CHANGE`):** When `status='FAILED'` and `probe()` confirms no on-chain effect and no unresolved prior broadcast (`inspectBroadcasts()` proves dead/absent), retry may atomically claim and reset `FAILED -> PENDING` (updating `payload`/`actor_id`, clearing stale `tx_hash`, `block_number`, `block_hash`, `submitted_at`, `last_error`) inside the locked restart transaction.

2. **Domain-Only Handler Probes + Centralized Confirmation Gate (`chainHandlers.js` + `chainOps.js`):**
   - Every handler `probe(payload, op)` checks only domain facts (on-chain state + exact event arguments + cross-type reference conflicts via `chain.findAnyRefEvent`) and returns strictly `null`, `{ status: "FOUND", txHash }`, or `{ status: "CONFLICT", reason, txHash? }`. Empty event lists never return a truthy `{ tx: null }` object.
   - `chainOps.verifyProbe(hit)` performs the single centralized `chain.receiptFor(hit.txHash)` check against `cfg.chain.confirmations` across `PENDING`, `SUBMITTED`, and `FAILED` flows (`CONFIRMED` -> `{ matched: true, tx }`, `PENDING` -> `{ pending: true, tx }`, `UNKNOWN`/`FAILED` -> `null`).

3. **Confirmation Depth & Exception Classification (`chain.js`, `chainOps.js`):**
   - `chain.receiptFor(hash)` verifies canonical block membership AND `head - num + 1 >= cfg.confirmations` **before** checking `rc.status !== "0x1"`, so neither confirmed success nor revert is finalized before required confirmation depth.
   - In `SUBMITTED`, `receiptFor(op.tx_hash)` returning `PENDING` immediately throws `503` without falling through to `h.probe()`; only `UNKNOWN` calls `verifyProbe(await h.probe(...))`.
   - `chain.submit().wait()` handles `TRANSACTION_REPLACED` before `classify(e)`: `reason === "repriced"` with `e.receipt?.hash` delegates to `receiptFor(e.receipt.hash)` (returning confirmed receipt, failing permanent on reverted replacement at depth, or throwing transient timeout when still shallow); `"replaced"`/`"cancelled"` throw transient `ChainError(..., { timeout: true })`. `classify(e)` removes the overly broad `|| e.reason` permanent catch-all.

4. **Attempt Fencing, Reservations & Late-Mined Reconciliation (`chainOps.js`, `credits.js`, `disputes.js`, `consistency.js`):**
   - `claim(key)` and atomic restart bump `attempts`; `patch`, `release`, `markSubmitted`, `markDroppedResubmit`, `finalizeConfirmed`, `quarantineMismatch`, and `reconcileFailedOp` all fence on `WHERE id=$1 AND attempts=$2` (`rowCount === 1`, throwing `FenceError` -> `409 OPERATION_IN_PROGRESS` without touching locks or reservations of the winning worker).
   - `markSubmitted` records `{ txHash, from, nonce }` in `SUBMITTED` event metadata, and `markDroppedResubmit` inserts `DROPPED_RESUBMIT` atomically inside the same `db.tx` that resets `tx_hash=NULL`.
   - Before declaring `FAILED` on a permanent error, `drive()` inspects prior broadcasts (`op.tx_hash` + `SUBMITTED`/`DROPPED_RESUBMIT` events) and re-probes on-chain state:
     - `matched` -> `CONFIRMED -> finalizeConfirmed`
     - `pending` or live mempool `PENDING` receipt -> stays `SUBMITTED` (`ACTIVE` reservation kept), returns `503`
     - `conflict` -> `quarantineMismatch` (`FAILED` + `ON_CHAIN_MISMATCH` event + `ACTIVE` reservation retained + admin alert, `409 OPERATION_DIVERGENT`)
     - `UNKNOWN` prior broadcast where `nonceOf(from) <= nonce` -> marks `FAILED`, retains reservation `ACTIVE` for Pass 2 `reconcile()` (`reservationRetained: true`), returns `409 OPERATION_FAILED`
     - Zero broadcasts OR all broadcasts proven `FAILED` / nonce-superseded (`nonceOf(from) > nonce`) -> marks `FAILED`, releases reservation, logs `LATE_CHECK_CLOSED`.
   - `reconcile()` runs Pass 1 (`PENDING`/`SUBMITTED`/`CONFIRMED` `LIMIT 50`) and Pass 2 (`FAILED` `op_ref` with unresolved `ACTIVE` reservations or unclosed broadcasts lacking `ON_CHAIN_MISMATCH`/`LATE_CHECK_CLOSED` `LIMIT 50`), using `reconcileFailedOp()` (never `drive()`).
   - `consistency.check()` partitions `chain_operations` `op_ref` rows into `nonFailedRefs` and `failedByRef` in one pass, reporting `FAILED_WITH_CHAIN_EFFECT` once without double-emitting `UNKNOWN_CHAIN_EVENT`.
   - `disputes.syncFreeze` removes out-of-band `cancelUnsentPendingFreeze` mutation on `chain_operations` in favor of a live `disputes.countActive(db, creditId)` guard inside `CREDIT_FREEZE.submit()`. `credit_reservations` `ON CONFLICT (op_id)` updates `org_id=$3, status='ACTIVE', amount=$4, updated_at=NOW()`.

5. **Cancellation Idempotency & Browser `409` Handling (`routes/index.js`, `credits.js`, `frontend/js/`):**
   - `POST /api/credits/:id/cancel` requires `idemKey(req)` (`400` if missing/invalid, and `400` if `body.idempotencyKey` conflicts with header).
   - Structured `409` `details.code` (`PRECONDITION_FAILED`, `OPERATION_IN_PROGRESS`, `IDEMPOTENCY_CONFLICT`, `OPERATION_FAILED`, `OPERATION_DIVERGENT`).
   - `frontend/js/api.js` strips `code` from `fail()` toast messages and exports `postIdempotent()`, shared by both `credits.js` (transfer/retire) and `disputes.js` (cancel-credits), preserving `bcr_idem:` on `5xx`/network/`401`/`429`/`409 OPERATION_IN_PROGRESS` and clearing on `2xx`, `400`, `403`, `422`, and all other `409`s.
