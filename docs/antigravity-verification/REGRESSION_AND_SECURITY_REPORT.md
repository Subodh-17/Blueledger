# Regression & Security Report — Blueledger

**Branch audited:** `fix/engineering-excellence` @ `211b654`  
**Audit date:** 2026-12-26

---

## Security Control Checklist

| Control | Location | Verified Result |
|---|---|---|
| `BLU-01` actor-scoped idempotency key | `backend/src/services/credits.js:120` | **PASS** — `${kind === "TRANSFERRED" ? "transfer" : "retire"}:${creditId}:${actor.id}:${idempotencyKey \|\| crypto.randomUUID()}`. |
| `BLU-03` public verify hides drafts/revisions | `backend/src/services/registry.js:31` | **PASS** — returns `404` when `!rec \|\| ["DRAFT", "NEEDS_REVISION"].includes(rec.status)`. |
| `chainOps.js` `uq_chain_ops_ref` race | `backend/src/services/chainOps.js:463-490` | **PASS** — `ON CONFLICT DO NOTHING` followed by `SELECT ... WHERE idempotency_key=$1 OR ($2::text IS NOT NULL AND op_ref=$2) ... FOR UPDATE`; throws `409 IDEMPOTENCY_CONFLICT` if keys differ. |
| `RecordCreateScreen.kt` blank defaults | `android/.../ui/screens/RecordCreateScreen.kt:38-42` | **PASS** — `areaHaText`, `canopyCoverText`, `seedlingsText`, `notes` initialize to `""` with strict validation before save. |
| Evidence encryption at rest | `backend/src/services/crypto.js` | **PASS (Caveat)** — AES-256-GCM envelope encryption, random 12B IV, AAD bound to `plainSha256`, key rotation (`rewrapAll()`). **Caveat:** `EVIDENCE_ENCRYPTION` defaults to `off` even in production (`config.js:70`), logging only a warning. |
| Malware scanning honesty | `backend/src/services/scanner.js` | **PASS** — real ClamAV `zINSTREAM` protocol; returns honest `NOT_SCANNED`/`SCAN_UNAVAILABLE`/`SCAN_ERROR`/`CLEAN`/`INFECTED`. Defaults to `required` in prod (`config.js:69`). |
| IPFS pinning honesty | `backend/src/services/ipfs.js` | **PASS** — Kubo/Pinata upload + round-trip `fetchHash()` SHA-256 check + `pin/ls`; honest `NOT_CONFIGURED`/`PENDING`/`PINNED`/`UNAVAILABLE`/`VERIFY_FAILED`. |
| Secret scan (`ci.yml`) | `.github/workflows/ci.yml:135` | **PASS** — `if grep -rlE ...; then ... exit 1; fi` actually fails on match. `git grep` across tracked files: 0 matches. |
| Default `JWT_SECRET` in compose | `docker-compose.yml:36` | **PASS** — `${JWT_SECRET:?...}` required. |
| `/metrics` protection | `backend/src/app.js:34-38` | **PASS** — requires `METRICS_TOKEN` (`crypto.timingSafeEqual`) or `NCCR_ADMIN` JWT. |
| Security headers / CSP | `backend/src/middleware/security.js:24-34` | **PASS** — `nosniff`, `DENY`, strict CSP (`script-src 'self'`, `style-src 'self'`, `frame-ancestors 'none'`), HSTS in prod, numeric `trustProxy` hop count (0–9). |
| Room quarantine isolation | `android/.../data/db/Daos.kt` | **PASS** — `ownerUserId != ''` enforced on owner queries; `@Upsert` on `local_projects` prevents cascade wipes. |

---

## Smart Contract Review (`BlueCarbonRegistry.sol`)

- **Access control:** `onlyAdmin`, `onlyVerifier`, `onlyRegistrar`; two-step `proposeAdmin`/`acceptAdmin` handover.
- **Separation of duties:** `msg.sender != r.verifier` enforced on `issueCredits`, `setBatchFrozen`, and `cancelCredits`.
- **Reentrancy:** Zero external calls in contract — immune to reentrancy.
- **Arithmetic & conservation:** Solidity `^0.8.20` checked math, `decimals = 0` (whole tonnes), `outstanding() = totalIssued - totalRetired - totalCancelled`.
- **Replay protection:** `usedRef[ref]` enforced across `transfer`, `retire`, `retireHashed`, and `cancelCredits`.
- **Chain ID / bytecode checks:** `backend/src/services/chain.js:69-80` validates `EXPECTED_CHAIN_ID`, forbids local chains in prod unless explicitly overridden, and verifies `codeHash` in prod.
- **Proposal contract note:** `blockchain/contracts/proposals/BlueCarbonRegistryCancellation.sol` is accurately labeled `PROPOSAL — NOT DEPLOYED`, though its features are now already merged into `BlueCarbonRegistry.sol` (minor stale duplicate).
- **Sepolia status:** **Not deployed.** Zero deployment files exist in `blockchain/deployments/`.

---

## Dependency Audit (`npm audit`, read-only)

| Package | Scope | Critical | High | Moderate | Low | Total |
|---|---|---:|---:|---:|---:|---:|
| `backend` | prod (`--omit=dev`) | 0 | 0 | 1 | 0 | 1 |
| `backend` | all | 0 | 2 | 4 | 0 | 6 |
| `blockchain` | prod (`--omit=dev`) | 0 | 0 | 0 | 0 | 0 |
| `blockchain` | all | 1 | 5 | 13 | 21 | 40 |

Matches Claude's reported advisory summary (`semver` mod in prod backend, `jsdom`/`parse5` high in dev backend, `cross-spawn` critical in dev blockchain toolchain). Not upgraded here to avoid unapproved lockfile changes.

---

## Defects & Regressions Found

| ID | Severity | Origin | File(s) | Description | Resolution |
|---|---|---|---|---|---|
| **AG-1** | P1 | Introduced in `894c9e3` | `backend/src/services/projects.js`, `geo.js` | Rings >1,500 vertices skipped `selfIntersects()` with only a warning (`SELF_INTERSECTION_NOT_CHECKED`), letting a self-intersecting spiral multiply `polygonHectares()` and bypass the 10% mapped-area cap. | **Fixed** on `audit/antigravity-excellence` (reject oversized rings on project creation). |
| **AG-2** | P2 | Introduced in `894c9e3` | `backend/src/services/geo.js` | `polygonHectares()` did not wrap `dlon` across ±180° antimeridian. | **Fixed** on `audit/antigravity-excellence`. |
| **AG-3** | P2 | Introduced in `894c9e3` | `backend/src/services/projects.js` | Holes larger than outer ring produced a negative `mapped` value and misleading area-comparison error instead of an invalid-boundary error. | **Fixed** on `audit/antigravity-excellence` (`if (!(mapped > 0))`). |
| **AG-4** | P2 | Introduced in `894c9e3` | `backend/src/services/disputes.js` | `resolve()` returned the pre-`syncFreeze` `dispute` row (stale `onchain_frozen`) instead of reloading it. | **Fixed** on `audit/antigravity-excellence`. |
| **AG-5** | P2 | Pre-existing (missed by Claude) | `backend/src/services/disputes.js` | `withdraw()` hardcoded `onchainFrozen: false` even when `syncFreeze()` failed (`!freeze.synced`). | **Fixed** on `audit/antigravity-excellence`. |
| **AG-6** | Low | Pre-existing | `backend/src/config.js:28` | Remote PostgreSQL SSL uses `{ rejectUnauthorized: false }`, disabling certificate verification. | **Open (noted)** — depends on target DB CA config. |
| **AG-7** | Low | Pre-existing | `backend/src/config.js:70` | `EVIDENCE_ENCRYPTION` defaults to `off` even when `NODE_ENV=production` (warning only). | **Open (noted)** — docs should state optional/off-by-default. |
| **AG-8** | Low | Docs (`bd4bd79`/`9a7e213`) | `docs/ZERO_DOLLAR_HOSTING_ARCHITECTURE.md` | Still describes Render backend rewrites after `bd4bd79` switched Vercel to same-origin `/api/index`. | **Open (noted)**. |
| **AG-9** | Low | Repo hygiene | `blockchain/contracts/proposals/BlueCarbonRegistryCancellation.sol` | Stale 311-line proposal copy kept even though merged into `BlueCarbonRegistry.sol`. | **Open (noted)**. |
| **AG-10** | Open (owner) | Pre-existing | Hosting / wallet signing / rules / licence | B11 (Vercel has no DB/chain), B12 (no wallet signing for public transfer/retire), B13 (cross-project duplicate site/photo rule), B14 (`npm audit` upgrades), B15 (no `LICENSE`). | **Open (owner decisions)**. |
