# BlueLedger: Current-State Audit (2026-12-14)

**Branch:** `upgrade/blueledger-hardening`, created from `main` @ `949eeb6`. It carries 50 modified and 36 untracked files, all uncommitted, and all preserved.
**Method:**
- Reading the source, with a Graphify code graph (§3).
- A baseline run of every suite against an isolated, throwaway test database (§10).
- Reproducing each defect before fixing it.

**Labels:**
- **Verified**: reproduced by a test, or proven by reading code paths end to end.
- **Assumption**: inferred, not demonstrated.
- **Proposal**: an improvement, not a defect.

## 1. What BlueLedger is

BlueLedger is a monitoring, reporting and verification (MRV) registry for blue-carbon restoration projects (mangrove, seagrass, salt marsh). It was built for SIH25038 (MoES / NCCR), and it anchors records and credit movements on an EVM contract.

**Who uses it:**
- field users (collectors in project organizations);
- verifiers (independent verification bodies);
- NCCR administrators (the registry authority);
- the public (registry and verification pages).

**Workflow:** field record and evidence → submission (canonical content hash anchored on-chain) → review → verification decision (on-chain) → versioned carbon assessment → NCCR approval (the approver must differ from the verifier) → credit batch issuance (once per record) → transfer / retirement / cancellation → public verification.

**What it stores:**
- projects and organizations;
- users and roles;
- monitoring records and their revisions;
- evidence (hashed, optionally encrypted, optionally pinned to IPFS);
- carbon calculations and approvals;
- credit batches, per-holder balances, reservations and events;
- disputes;
- chain operations and their events;
- an append-only, hash-chained audit log;
- notifications and runtime settings.

**Status (README):** development prototype, and not an accredited registry. The methodology coefficients are unvalidated placeholders, and the reference dataset is illustrative. Nothing in this audit changes those facts.

## 2. Architecture

| Layer | Implementation |
|---|---|
| Frontend | Static ES modules (`frontend/js`, 19 modules, no build step), served by Express or by Vercel. Vercel rewrites `/api/*` to Render. |
| Backend | Express 4 (`backend/src`): one route file (`routes/index.js`) and 27 service modules. `pg` pool (max 10, 30 s statement timeout, UTC). JWT auth with per-request user reload and `token_version` revocation. |
| Database | PostgreSQL. Eleven forward migrations (`database/migrations/001-011`), with CHECK constraints, unique keys and an audit trigger that blocks UPDATE/DELETE. |
| Blockchain | `BlueCarbonRegistry.sol` (Hardhat): record anchoring, verification, per-batch balances, transfer/retire with unique references, freeze and cancel. Local Hardhat network in tests. |
| Chain/DB consistency | `chainOps.js`: a durable operation log (PENDING → SUBMITTED → CONFIRMED → COMPLETED / FAILED), state probes, fund reservations and a reconciler. `consistency.js` compares the registry with the chain, read-only. |
| Android | Kotlin field client: offline-first Room store, WorkManager sync, CameraX evidence. Accepted with limitations (CP-02.2 re-review). |
| Deployment | `render.yaml` (free plan) and `vercel.json`. The README reports both deployments inactive (404) since 2026-12-06. |

## 3. Graphify findings (code-only AST graph, `graphify-out/`, not committed)

- **Size:** 223 files, 2,420 nodes, 5,920 edges, 128 communities.
- **Not extracted:** SQL and Solidity, because those Graphify extractors aren't installed. I read the migrations and the contract directly instead.
- **Most connected nodes:**
  - `HttpError` (76 edges): one error type across the services, which is good;
  - frontend `html()` (73): every page renders through one escaping template tag;
  - `AuthRepository` and `RecordRepository` (Android).
- **Import cycles:** `chainOps ↔ records`, `chainHandlers → chainOps → records → chainHandlers`, and `… → projects → chainOps`. They work because the cyclic uses are lazy `require()` calls inside functions (`chainOps.reconcile` → `require("./records")`). **Proposal, not a defect:** keep every new cross-call lazy, or move anchoring retry into `chainHandlers`. No refactor now, since nothing is broken.
- **Coupling hotspot:** `routes/index.js` (409 lines) holds route wiring plus inline SQL for users, organizations, audit and chain roles. It is readable and fully covered, so it stays as it is.

## 4. Data and ledger integrity

**Verified strengths (code reading plus existing tests):**
- **Issuance:**
  - one batch per record (`carbon_credits.record_id UNIQUE`, `calculation_id UNIQUE`);
  - the operation key is `issue:<record>`;
  - the on-chain state probe prevents double issuance after a crash.
- **Quantities:** whole tonnes only (validator `int: true`, `eligible_credits INTEGER`). Balances are `NUMERIC(12,2)` with `CHECK (balance >= 0)`. JavaScript `::float` reads are exact for integers below 2^53.
- **Concurrent spends:**
  - The balance row is locked (`FOR UPDATE`), and active reservations are subtracted.
  - The reservation is inserted in the same transaction that stores the operation (invariant I3, `recovery.test.js`).
- **Finalize is idempotent:** it keys on `tx_hash` and on unique `op_ref`. COMPLETED is terminal.
- **Audit log:** an append-only trigger, plus a SHA-256 hash chain under an advisory lock. `GET /audit/verify` recomputes the chain.
- **Reconciliation:** `consistency.check()` reports balance, retired, cancelled and supply mismatches, unknown chain events, and operations completed without an on-chain effect. It never repairs silently.

**Defects:**

| ID | Sev | Status | Finding |
|---|---|---|---|
| **D-01** | **P1** | Verified (reproduced by a failing UI test) | **Browser transfers and retirements always fail.** The API requires an `Idempotency-Key` header (`routes/index.js:41-46`, `:339-340`). The web client never sends one: `frontend/js/pages/credits.js:95` calls `api.post`, which can't set headers (`api.js`). Every UI transfer or retire gets `400`. The test helper injects the header automatically (`backend/tests/helpers.js:34`), and no UI or e2e test submits a transfer, so the suites hide it. History: the server requirement arrived in `f9aa0a8`; the UI never had the header. |
| **D-02** | P2 | Verified (reproduced: `201` with a body claiming the new amount) | **Replay with a reused key and a different request is reported as success.** `chainOps.run` (`:142-143`) returns a COMPLETED operation before comparing payloads. A second request with the same Idempotency-Key and a different amount or destination gets `201` with the *first* transfer's result, and the new transfer never runs. For in-progress operations the same mismatch already gives `409` (`:151`). |
| D-03 | P3 | Verified | **The batch `status` is a lossy summary.** Mixed partial retirement and cancellation shows whichever happened last (`chainHandlers.js:155`, `:241`). Quantities stay correct in `retired_tonnes` and `cancelled_tonnes`. Also, `GET /credits?status=` can't filter `PARTIALLY_CANCELLED` / `CANCELLED` (`credits.js:142`). |
| D-04 | P3 | Proposal | No DB constraint `retired_tonnes + cancelled_tonnes <= amount_tonnes`. It is enforced today by balances (`CHECK balance >= 0`) and by finalize. A migration would need owner approval. |

## 5. Security and access control

**Verified strengths:**
- Server-side role checks on every write route.
- Field users are scoped to their organization in services and in `GET /credits/:id`.
- Separation of duties: a verifier can't approve, cancel or review their own record.
- bcrypt, with a dummy-hash comparison when the account doesn't exist.
- Revocation via `token_version`.
- Single-use, hashed, expiring reset tokens.
- Strict CSP, `nosniff`, `frame-ancestors 'none'`.
- Evidence is served sandboxed, with an integrity check.
- Production refuses to start with a weak `JWT_SECRET` or wildcard CORS.
- The structured access log omits bodies and tokens.

| ID | Sev | Status | Finding |
|---|---|---|---|
| **S-01** | **P1** (release blocker) | Verified (code and config; forged-header behaviour reproduced in `proxy.test.js`) | **Client IP handling behind proxies.** `app.js:17` sets `trust proxy` to `process.env.TRUST_PROXY === "1"`, which is either `false` or `true` (trust every hop). `render.yaml` doesn't set it, so it's `false`. In production, every request then appears to come from the Render/Vercel proxy, which has two effects:<br>(a) the login throttle key `ip\|email` (`routes/index.js:55`) lets anyone lock any account out for 15 minutes with 10 bad passwords;<br>(b) the 600/min API and 30/min auth buckets are shared by all users.<br>Setting `TRUST_PROXY=1` as written gives `true`, which trusts the client-controlled leftmost `X-Forwarded-For`, so both limits could be bypassed with forged headers. |
| S-02 | P3 | Verified | `GET /ready` (anonymous) returns the raw database error message (`app.js:42`). That can disclose the database host and user name. |
| S-03 | P3 | Assumption | `GET /public/verify/:code` answers for records in any status, including drafts, by sequential code. It exposes existence, status and project name, not content. This is a transparency choice for the owner. |
| S-04 | P3 | Verified | In-memory rate limiter and login throttle are per process (documented in `security.js`). Fine for the single free-plan instance. |

## 6. Backend and database reliability

- Pool: max 10, 5 s connect timeout, 30 s statement timeout, UTC sessions, DATE parsed as a string. A database outage is mapped to `503` (`isDbDown`).
- All multi-row writes go through `db.tx`, and the audit entry commits in the same transaction.
- Chain timeouts never mean "failed" (I5); the reconciler retries every `RECONCILE_INTERVAL_MS`.
- Pagination is used on list endpoints (`utils/page.js`).
- `consistency.check()` makes 3 + N chain calls per batch (N = holders). It's acceptable at prototype scale; measure before changing it.

## 7. Performance

No measurement existed before this audit. Measurements taken in this pass are recorded in `BLUELEDGER_TEST_EVIDENCE.md`. No optimisation is proposed without a measured bottleneck.

## 8. Frontend and UX

- The UI states transaction status truthfully: a `503` "submitted, not confirmed" shows as a warning, and success is shown only after COMPLETED.
- `ctx.run` disables the button while in flight.
- Contrast is checked for 23 colour pairs; the wording audit is clean.
- The transfer form is the broken workflow (D-01). Once it is fixed, the key must survive a retry after a `503`, or a retry could start a second real transfer.

## 9. Deployment

- Render (free) and Vercel; the README reports both inactive since 2026-12-06. CI runs the backend suite with a Postgres 16 service.
- **Before any redeploy:** S-01 needs a measured hop count. The Android release gates stay open (`docs/NEXT_TASK.md`).

## 10. Testing (baseline, before any change)

See `docs/evidence/upgrade_baseline/` and `BLUELEDGER_TEST_EVIDENCE.md` §1.

## 11. Leave untouched

- The chain-operation state machine and its recovery invariants (I1-I5).
- Audit hash chaining.
- The methodology definitions and their "illustrative" labelling.
- Migrations 001-011.
- Android CP-02.2.
- The test-database guard.

## 12. Priorities

1. D-01: browser transfer/retire (P1). Fix with a regression UI test.
2. D-02: idempotent replay must match the request (P2).
3. S-01: proxy-aware client IP with an explicit hop count (P1 release blocker). Code fix now; the production value needs owner measurement and approval.
4. S-02: no internal error text in `/ready` (P3).
5. D-03: status filter / summary (P3). Proposal only.
