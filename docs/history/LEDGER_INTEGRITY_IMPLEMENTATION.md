# Ledger Integrity Implementation Summary (`fix/ledger-chain-integrity`)

**Branch:** `fix/ledger-chain-integrity` (branched from `49066e4ba6ef444bb66699d848bcdd6535550320` on PR #7)  
**Worktree:** `E:\Projects\blueledger-ledger-chain-integrity`  

---

## Implemented Changes by Component

### 1. [`backend/src/services/chain.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/backend/src/services/chain.js)
- **`classify(e)` & `TRANSACTION_REPLACED` in `submit().wait()`:**
  - Removed the broad `|| e.reason` permanent-error fallback so non-revert EVM reason strings (e.g., `"replaced"`, `"cancelled"`) never fail permanently.
  - Added explicit `TRANSACTION_REPLACED` handling inside `submit().wait()` before `classify()`: when `e.reason === "repriced" && e.receipt?.hash`, delegates to `this.receiptFor(e.receipt.hash)` (`CONFIRMED` returns canonical replacement tx info; `FAILED` throws `ChainError(..., { permanent: true })`; `PENDING`/`UNKNOWN` throws transient `ChainError(..., { timeout: true })`). Replacement reasons `"replaced"` / `"cancelled"` throw transient `ChainError(..., { timeout: true })`.
- **Confirmation Depth Order in `receiptFor(hash)`:**
  - Verified canonical block hash (`blk.hash === rc.blockHash`) and required confirmation depth (`head - num + 1 < cfg.confirmations`) **before** inspecting `rc.status !== "0x1"`, preventing premature revert or confirmation decisions below `CHAIN_CONFIRMATIONS`.
- **Nonce Tracking & Cross-Type Reference Lookup:**
  - `submit()` returns `from` and `nonce` alongside `hash`/`wait`.
  - Extended `findRefEvent(kind, ref)` to support `"cancel"` (`CreditsCancelled`) and added `findAnyRefEvent(ref)` (transfer/retire/cancel) + `nonceOf(address)`.

### 2. [`backend/src/services/chainOps.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/backend/src/services/chainOps.js)
- **Strict Separation of Financial `op_ref` vs Non-`op_ref` Workflow Operations:**
  - `isFinancialOp(type, storedRef, incomingRef)` identifies `CREDIT_TRANSFER`, `CREDIT_RETIRE`, `CREDIT_CANCEL`, and any row with non-null `op_ref`.
  - Under `run()`, existing rows are inspected & claimed inside a single `SELECT ... FOR UPDATE` transaction:
    - Any changed payload under an existing key (`!same(cur.payload, incoming)` in `PENDING`, `SUBMITTED`, `CONFIRMED`, `COMPLETED`, or `FAILED`) returns `409 IDEMPOTENCY_CONFLICT` without mutating state.
    - Existing `FAILED` financial `op_ref` rows return `409 OPERATION_DIVERGENT` (if `ON_CHAIN_MISMATCH` exists) or `409 OPERATION_FAILED` and never restart via `run()`, avoiding double-counting retained reservations or duplicate submission.
    - Existing `FAILED` non-`op_ref` workflow rows may restart `FAILED -> PENDING` inside an atomic locked transaction (clearing `tx_hash`, `block_number`, `block_hash`, `submitted_at`, `last_error`, updating `payload`/`actor_id`, bumping `attempts` and setting `locked_until`) **only after** `verifyProbe()` confirms no on-chain execution/conflict and `inspectBroadcasts()` proves zero unresolved mempool/unknown broadcasts remain.
- **Fencing (`attempts` + `rowCount === 1`) Across All Transitions:**
  - Introduced `FenceError` caught cleanly and mapped to `409 OPERATION_IN_PROGRESS` without calling `release()` or altering another worker's lock/reservation.
  - Fenced `patch()`, `release()`, `markSubmitted()` (recording `{ txHash, from, nonce }` in `SUBMITTED` event detail), `markDroppedResubmit()` (writing `DROPPED_RESUBMIT` atomically with `tx_hash=NULL`), `finalizeConfirmed()` (serializing on `FOR UPDATE`, asserting `attempts`, marking `credit_reservations` `CONSUMED`, committing `COMPLETED`), and `quarantineMismatch()`.
- **Confirmation-Aware Probing & Pre-`FAILED` Late-Mining Protection:**
  - Added centralized `verifyProbe(hit)` evaluating `CONFIRMED` / `PENDING` / `UNKNOWN` through `chain.receiptFor(hit.txHash)` against `CHAIN_CONFIRMATIONS`.
  - In `SUBMITTED`, `receiptFor(op.tx_hash) -> PENDING` throws `503` directly without falling through to `h.probe()`.
  - Before transitioning to `FAILED` on permanent `ChainError`, `drive()` re-probes (`verifyProbe`), inspects all prior broadcasts (`broadcastsOf` + `inspectBroadcasts`), preserves `ACTIVE` reservations when prior broadcasts remain `UNKNOWN` without nonce supersession (`latestNonce <= nonce`), quarantines mismatches (`OPERATION_DIVERGENT`), or releases reservations and logs `LATE_CHECK_CLOSED` when proven dead.
- **Two-Pass Bounded `reconcile()`:**
  - Pass 1 sweeps up to 50 `PENDING`/`SUBMITTED`/`CONFIRMED` ops.
  - Pass 2 sweeps up to 50 unclosed `FAILED` `op_ref` rows (excluding `ON_CHAIN_MISMATCH` and `LATE_CHECK_CLOSED`) using dedicated `reconcileFailedOp()`, finalizing late-mined matches cleanly or closing provably dead broadcasts.

### 3. [`backend/src/services/chainHandlers.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/backend/src/services/chainHandlers.js)
- **Replaced `txOf(ev)` with Domain-Only `{ status: "FOUND" | "CONFLICT" }` Return Protocol:**
  - `PROJECT_REGISTER`: validates `oc.metadataHash === projectMeta(p)` (`CONFLICT` on mismatch).
  - `RECORD_ANCHOR`: validates `oc.revision`, `contentHash`, `evidenceRoot`, and matching `RecordAnchored` event args.
  - `VERIFICATION`: validates `oc.status === decision`, `oc.revision`, `oc.verificationHash`, and `sameAddr(oc.verifier, signerAddr)`.
  - `CREDIT_ISSUE`: validates `estimateHash`, `creditQuantity`, and `sameAddr(oc.creditHolder, org.wallet_address)`.
  - `CREDIT_TRANSFER` / `CREDIT_RETIRE`: validates `refUsed(p.ref)`, `findRefEvent` (and `findAnyRefEvent` cross-type conflict), `recordId`, `amount`, and `from`/`to` (or `holder`/`reason` for retirements without touching `toOrgId`).
  - `ROLE_CHANGE`: checks `rolesOf(account)[role] === granted` paired with matching `RoleChanged` event `txHash` (never `{ tx: null }`).
  - `CREDIT_FREEZE`: validates live active dispute count inside `submit()` under `chainOps` attempt fencing; `probe()` returns `null` when unmatched instead of reusing unrelated historical `BatchFrozen` events.
  - `CREDIT_CANCEL`: checks `refUsed(p.ref)` + `CreditsCancelled` events (never returning truthy `{ tx: null }` when empty), checks `findAnyRefEvent(p.ref)` for cross-type/cross-batch conflicts, and verifies `holder`, `amount`, and `caseHash`.

### 4. [`backend/src/services/consistency.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/backend/src/services/consistency.js)
- Single-pass partition of `chain_operations` `op_ref` rows into `nonFailedRefs` and `failedByRef`.
- Emits `FAILED_WITH_CHAIN_EFFECT` once (with `chain.refUsed(ref)` fallback) for `FAILED` rows carrying on-chain effects, without double-emitting `UNKNOWN_CHAIN_EVENT`.

### 5. [`backend/src/services/credits.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/backend/src/services/credits.js), [`backend/src/services/disputes.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/backend/src/services/disputes.js), [`backend/src/routes/index.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/backend/src/routes/index.js)
- Enforced `idemKey(req)` (`400` if missing/invalid, and `400` on mismatched `Idempotency-Key` header vs `body.idempotencyKey`) on `POST /api/credits/:id/cancel` in `routes/index.js:351` and `credits.cancelCredits()`.
- Added structured `details.code = "PRECONDITION_FAILED"` on hold/freeze/insufficient-balance `409`s in `credits.js` and `disputes.assertNoHold()`.
- Updated `credit_reservations` `ON CONFLICT (op_id) DO UPDATE` to synchronize `org_id=$3` alongside `status='ACTIVE'` and `amount=$4`.
- Removed out-of-band `cancelUnsentPendingFreeze` mutation on `chain_operations` from `disputes.syncFreeze()` so superseded dispute freezes cancel cleanly inside `CREDIT_FREEZE.submit()`.

### 6. [`frontend/js/api.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/frontend/js/api.js), [`frontend/js/pages/credits.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/frontend/js/pages/credits.js), [`frontend/js/pages/disputes.js`](file:///E:/Projects/blueledger-ledger-chain-integrity/frontend/js/pages/disputes.js), [`docs/API.md`](file:///E:/Projects/blueledger-ledger-chain-integrity/docs/API.md)
- Filtered internal `code` key from `details` in `api.js` `fail()` so machine-readable `details.code` values do not pollute user toast messages.
- Exported shared `postIdempotent(ctx, scope, path, body, btn)` using user-scoped `bcr_idem:<uid>:<scope>:<bodyJson>` keys: preserves pending slots on `network`, `!status`, `>=500`, `401`, `429`, and `409 OPERATION_IN_PROGRESS`; deletes slots on `2xx`, `400`, `403`, `422`, and terminal/conflict `409`s (`OPERATION_FAILED`, `OPERATION_DIVERGENT`, `IDEMPOTENCY_CONFLICT`, `PRECONDITION_FAILED`).
- Wired `postIdempotent()` into both `credits.js` (`transfer`/`retire`) and `disputes.js` (`cancel-credits`).
- Updated [`docs/API.md`](file:///E:/Projects/blueledger-ledger-chain-integrity/docs/API.md) to reflect `/credits/:id/cancel` `Idempotency-Key` enforcement, immutable financial key payloads, confirmation depth gating, and automatic late-mined reconciliation.
