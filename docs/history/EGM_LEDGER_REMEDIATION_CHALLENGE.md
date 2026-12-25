# EGM Design & Implementation Challenge Report (`fix/ledger-chain-integrity`)

**Scope Challenged:** `reports/LEDGER_INTEGRITY_REMEDIATION_PLAN.md` against the BlueLedger codebase in `E:\Projects\blueledger-ledger-chain-integrity` (base commit `49066e4ba6ef444bb66699d848bcdd6535550320`).  
**Process:** Before modifying production code, the remediation design was challenged read-only from three independent architectural viewpoints (`egm-design`, `egm-codebase-details`, and `egm-inventive-catalyst`), exposing concrete failure modes that were resolved directly in the final implementation.

---

## Subagent Challenges Executed

| Subagent Type | Role Focus | Key Artifact / Session |
|---|---|---|
| `egm-design` | Ledger state machine, reservation safety, concurrency, depth & probe failure modes | `3211d6c5-fb93-450e-8467-2de661a4d904` |
| `egm-inventive-catalyst` | TRIZ / minimality audit, false compromises, secondary liabilities | `a176487f-74bc-41b8-875a-a4fa810407e3` |
| `egm-codebase-details` | Line-by-line codebase, test helper, SQL, contract & UI verification | `ad32f37f-752b-4b03-9820-b3c57bc76d12` |

---

## Material Findings & Concrete Resolutions

### 1. Dropped `UNKNOWN` Broadcast Reservation Deadlock & Unbounded Reconcile Polling (`egm-design` #1, #3; `egm-inventive-catalyst` #1; `egm-codebase-details` #4)
- **Critique Raised:** Retaining `credit_reservations.status='ACTIVE'` whenever a prior broadcast hash returns `UNKNOWN` without an exit path causes dropped mempool transactions (which never produce a `FAILED` EVM receipt) to lock reserved credits forever. Simultaneously, scanning all `FAILED` `op_ref` rows that ever had a `SUBMITTED` event in a single `LIMIT 50` `reconcile()` query would re-poll settled failures indefinitely and starve live `PENDING`/`SUBMITTED`/`CONFIRMED` ops; additionally, `drive()` throws `Unexpected operation state FAILED` if handed a `FAILED` row.
- **Resolution Implemented:**
  - `chain.submit()` now captures `{ txHash, from, nonce }` and `markSubmitted()` stores `from` and `nonce` in `chain_operation_events` (`SUBMITTED`).
  - `chainOps.inspectBroadcasts()` verifies whether any `UNKNOWN` broadcast has been superseded on-chain using `chain.nonceOf(b.from) > b.nonce` before concluding `provablyDead`.
  - `reconcile()` splits into two independent `LIMIT 50` queries: Pass 1 (`PENDING`/`SUBMITTED`/`CONFIRMED`) and Pass 2 (`FAILED` `op_ref` rows that have not been closed with `ON_CHAIN_MISMATCH` or `LATE_CHECK_CLOSED` and still carry an `ACTIVE` reservation or open broadcast history).
  - Pass 2 calls dedicated fenced `reconcileFailedOp()` — never `drive()`. Once proven dead (`FAILED` receipt or superseded nonce) with `probe() === null`, it releases the reservation and writes terminal marker `LATE_CHECK_CLOSED`.

### 2. Restarting `FAILED` Financial `op_ref` Operations Self-Blocks in `availableBalance()` (`egm-design` #2; `egm-codebase-details` #3)
- **Critique Raised:** Allowing `run()` to restart a `FAILED` `op_ref` operation (`FAILED -> PENDING`) that retained an `ACTIVE` reservation would invoke `reserve()`, causing `availableBalance()` to double-count the operation's own retained reservation (`op_id`), falsely reject valid retries, or race `reconcile()`.
- **Resolution Implemented:** `chainOps.run()` forbids `FAILED -> PENDING` restarts for all `op_ref` operations (`CREDIT_TRANSFER`, `CREDIT_RETIRE`, `CREDIT_CANCEL`). Same-key changed payloads return `409 IDEMPOTENCY_CONFLICT`; same-key identical retries return `409 OPERATION_DIVERGENT` (if `ON_CHAIN_MISMATCH` exists) or `409 OPERATION_FAILED`. Late-mined resolution happens safely in Pass 2 `reconcileFailedOp()` with the preserved `ACTIVE` reservation, and browser callers clear `bcr_idem` slot on `OPERATION_FAILED` so a human retry uses a clean new key.

### 3. `TRANSACTION_REPLACED` Handling in `chain.classify()` Cannot Return Confirmed Receipts (`egm-design` #4; `egm-inventive-catalyst` #2; `egm-codebase-details` Major #3)
- **Critique Raised:** `classify(e)` is only invoked to build an error thrown out of `submit().wait()`. Trying to treat `"repriced"` with `receipt.status === 1` as confirmed inside `classify(e)` cannot return a confirmed tx object, while `|| e.reason` in `classify(e)` wrongly turned `"replaced"` and `"cancelled"` strings into `permanent: true`.
- **Resolution Implemented:**
  - `chain.submit().wait()` catches `e.code === "TRANSACTION_REPLACED"` **before** `classify(e)`: for `e.reason === "repriced" && e.receipt?.hash`, it verifies canonical block membership and `cfg.confirmations` via `this.receiptFor(e.receipt.hash)` (returning the confirmed receipt, throwing permanent revert if `FAILED`, or throwing `timeout: true` `ChainError` if shallow/`PENDING`). Other replacement reasons (`"replaced"`, `"cancelled"`) throw transient `ChainError(..., { timeout: true })`.
  - Removed the overly broad `|| e.reason` condition in `classify(e)` so reverted contract errors classify by `CALL_EXCEPTION`, `ACTION_REJECTED`, `INSUFFICIENT_FUNDS`, `NONCE_EXPIRED`, `e.revert`, or `data`, never by generic reason strings.

### 4. Domain-Only Handler Probes + Centralized Confirmation Gate + `ROLE_CHANGE` Coverage (`egm-design` #5; `egm-inventive-catalyst` #3; `egm-codebase-details` Blocker #1 & #2)
- **Critique Raised:** Embedding `txOf(ev)` depth checks across every handler risked `{ tx: await txOf(...) }` double-nesting (`hit.matched === undefined`), while `ROLE_CHANGE.probe` returned `{ tx: null }` and ignored confirmation depth and `RoleChanged` events.
- **Resolution Implemented:**
  - Removed `txOf()` from `chainHandlers.js`. Every handler `probe(p, op)` (including `ROLE_CHANGE` querying `RoleChanged` with `grants` event validation and constructor admin edge-case handling) returns strictly `null`, `{ status: "FOUND", txHash }`, or `{ status: "CONFLICT", reason, txHash? }`.
  - Centralized `chain.receiptFor(hit.txHash)` inside `chainOps.verifyProbe()`, uniformly enforcing `cfg.chain.confirmations` and transitioning `PENDING` + `{ pending: true }` into `SUBMITTED` (`tx_hash` persisted) rather than dropping the recovered hash.

### 5. `CREDIT_FREEZE.probe` Conflict False-Positives & Cross-Module `cancelUnsentPendingFreeze` Mutation (`egm-design` #10, #12a; `egm-inventive-catalyst` #4; `egm-codebase-details` Major #4)
- **Critique Raised:** Falling back to earlier `BatchFrozen` events in `CREDIT_FREEZE.probe` caused cross-dispute false matches, whereas returning `CONFLICT` when another dispute's `caseHash` froze the batch breaks raising a second dispute. Meanwhile, `disputes.cancelUnsentPendingFreeze()` performed raw unlocked SQL `UPDATE chain_operations` outside `chainOps.js` fencing.
- **Resolution Implemented:**
  - `CREDIT_FREEZE.probe` strictly matches `e.args.caseHash === p.caseHash`, returning `null` if unmatched so `setBatchFrozen` submits the new dispute's `caseHash` idempotently (or `null` when empty).
  - Removed `syncFreeze`'s call to `cancelUnsentPendingFreeze` (and deleted the dead helper) in `disputes.js`, enforcing `disputes.countActive(db, creditId) === 0` directly inside `CREDIT_FREEZE.submit()` under attempt fencing.

### 6. FenceError Safety, `COMPLETED` Row-Count Check, `DROPPED_RESUBMIT` Atomicity & `actor_id` Workflow Recovery (`egm-design` #8, #9; `egm-codebase-details` Blocker #3b & Major #8)
- **Critique Raised:** A fence failure inside `drive()`'s `catch` calling `release()` would mask `OPERATION_IN_PROGRESS` as `500`, `finalizeConfirmed()` lacked an atomic `status`/`attempts` guard inside its transaction, `logEvent` swallowed `DROPPED_RESUBMIT` insert failures, and `records.submit()` -> `startReview()` changes `actor_id` across `RECORD_ANCHOR` retries.
- **Resolution Implemented:**
  - All state updates (`patch`, `release`, `markSubmitted`, `markDroppedResubmit`, `finalizeConfirmed`, `quarantineMismatch`, `reconcileFailedOp`) assert `attempts = $n` (`rowCount === 1`) and throw `FenceError`, which `drive()`/`reconcileFailedOp()` convert directly to `409 OPERATION_IN_PROGRESS` without altering locks or reservations.
  - `markDroppedResubmit()` records `DROPPED_RESUBMIT` inside the same `db.tx` that resets `tx_hash=NULL`.
  - Non-`op_ref` workflow operations preserve cross-actor recovery on `PENDING`/`SUBMITTED` (e.g., `RECORD_ANCHOR` during review) and allow `FAILED -> PENDING` parameter/actor updates inside a single locked atomic transaction when prior broadcasts are proven dead.

### 7. `consistency.js` Single-Pass Ref Partition (`egm-design` #11; `egm-inventive-catalyst` #5; `egm-codebase-details` Major #5)
- **Critique Raised:** Simply filtering `status <> 'FAILED'` out of `refs` while checking `FAILED` rows separately causes late-mined `FAILED` txs to emit both `UNKNOWN_CHAIN_EVENT` and `FAILED_WITH_CHAIN_EFFECT`.
- **Resolution Implemented:** `consistency.check()` partitions `op_ref` rows once into `nonFailedRefs` and `failedByRef`, emitting `FAILED_WITH_CHAIN_EFFECT` once (with `chain.refUsed(ref)` fallback if events are outside window) and eliminating duplicate `UNKNOWN_CHAIN_EVENT`.

### 8. Frontend Toast Leak, `401`/`429` Slot Retention & `/credits/:id/cancel` Test Helper Compatibility (`egm-design` #6; `egm-codebase-details` Major #1, #2, #7, #9, Nit #3)
- **Critique Raised:** Adding `details.code` to `409`s without `operationId`/`txHash` caused `api.js:28` `fail()` to append raw `code: PRECONDITION_FAILED` strings to UI toasts; purging `bcr_idem` on all `4xx` would break `401`/`429` safe retries; enforcing `Idempotency-Key` on `/credits/:id/cancel` required updating `helpers.js:34` so `disputes.test.js` wouldn't break, plus checking `check-frontend.js` banned terminology.
- **Resolution Implemented:**
  - Filtered `code` out of formatted detail entries in `frontend/js/api.js` `fail()`.
  - Implemented `postIdempotent()` preserving `bcr_idem:<uid>:<scope>:<bodyJson>` on `5xx`, network/`!status`, `401`, `429`, and `409 OPERATION_IN_PROGRESS`, clearing on `2xx`, `400`, `403`, `422`, and terminal/conflict `409`s (`OPERATION_FAILED`, `OPERATION_DIVERGENT`, `IDEMPOTENCY_CONFLICT`, `PRECONDITION_FAILED`).
  - Updated `backend/tests/helpers.js` regex to `/(transfer|retire|cancel)$/`, enforced `idemKey(req)` on `POST /credits/:id/cancel` (and explicit header-vs-body mismatch rejection), and verified `scripts/check-frontend.js` passes cleanly.
