# Engineering Upgrade Report — `audit/antigravity-excellence`

**Base branch (preserved untouched):** `fix/engineering-excellence` @ `211b654`  
**Upgrade branch:** `audit/antigravity-excellence`  
**Date:** 2026-12-26

---

## Changes Applied (5 files, `+48 / -7`)

### 1. Close Oversized-Ring Area-Cap Bypass & Invalid-Hole Edge Case (`AG-1`, `AG-3`)
- **File:** `backend/src/services/projects.js`
- **Before:** Only `geo.validate(...).errors[0]?.message` was checked. Rings with >1,500 vertices emit only the warning `SELF_INTERSECTION_NOT_CHECKED`, letting a self-intersecting spiral ring multiply `polygonHectares()` arbitrarily. Holes larger than the outer ring yielded negative `mapped` and a confusing error message.
- **After:** Rejects project boundaries carrying `SELF_INTERSECTION_NOT_CHECKED` (`"boundary ring has too many positions to verify it does not cross itself (max 1500)"`) and explicitly rejects `!(mapped > 0)` (`"mapped boundary has no positive net area (check holes)"`).

### 2. Antimeridian Wrap-Around in `polygonHectares` (`AG-2`)
- **File:** `backend/src/services/geo.js`
- **Before:** `(r[i + 1][0] - r[i][0])` wrapped ~359.99° for polygons crossing ±180° longitude.
- **After:** Normalizes `dlon` into `[-180, 180]` before accumulating spherical excess.

### 3. Reload Dispute Row After Unfreeze in `resolve()` & Fix `withdraw()` `onchainFrozen` Flag (`AG-4`, `AG-5`)
- **File:** `backend/src/services/disputes.js`
- **Before:**
  - `resolve()` returned the pre-`syncFreeze()` `out.dispute` row (stale `onchain_frozen: true`).
  - `withdraw()` returned hardcoded `onchainFrozen: false` even when `syncFreeze()` failed (`!freeze.synced`).
- **After:**
  - `resolve()` reloads `latest` from `credit_disputes` after `syncFreeze()` (matching `raise()`, `decide()`, and `withdraw()`).
  - `withdraw()` returns `onchainFrozen: !freeze.synced` (matching `resolve()`).

### 4. Regression Tests
- **File:** `backend/tests/validation.test.js`
  - 1,505-vertex spiral ring rejected (`400`, matches `/max 1500/`).
  - Hole larger than outer ring rejected (`400`, matches `/no positive net area/`).
  - Antimeridian-crossing polygon computes ~1.2 ha (between 1 and 2 ha).
- **File:** `backend/tests/disputes.test.js`
  - Asserts `ok.body.dispute.onchain_frozen === false` after `resolve()`.

---

## Verification After Fixes

| Command | Exit | Result | Timing |
|---|---:|---|---|
| `node tests/run.js tests/validation.test.js tests/disputes.test.js` (disposable PG18 port `54329` + Hardhat `18545`, migrations `001`–`013`) | `0` | **19/19 passed** (0 fail, 0 skip) | `8.16 s` mocha (`13.28 s` wall) |

Cleanup verified: `PORT_54329_LISTENING=False`, `PORT_55441_LISTENING=False`, `PORT_18545_LISTENING=False`, `PGDATA_EXISTS=False`, `PGLOG_EXISTS=False`.

---

## Deferred (Owner Decisions / Out of Scope)

- **B11 (High):** Connect a free database + chain RPC on Vercel (currently `/health` returns `503` and `/api/chain/status` defaults to `http://127.0.0.1:8545`).
- **B12 (High):** Client-side wallet signing for public transfer/retirement.
- **B13 (Medium):** Cross-project duplicate site/photo policy (refuse vs. warn).
- **B14 (Medium):** Lockfile dependency upgrades (`npm audit`: 1 mod prod / 2 high dev in `backend`, 1 crit / 5 high dev in `blockchain`).
- **B15 (Medium):** Add a repository `LICENSE`.
- **AG-6 / AG-7 / AG-8 / AG-9 (Low):** Remote PG SSL `rejectUnauthorized: false` (`config.js:28`), `EVIDENCE_ENCRYPTION` defaulting `off` (`config.js:70`), stale Render notes in `docs/ZERO_DOLLAR_HOSTING_ARCHITECTURE.md`, and stale duplicate `blockchain/contracts/proposals/BlueCarbonRegistryCancellation.sol`.
