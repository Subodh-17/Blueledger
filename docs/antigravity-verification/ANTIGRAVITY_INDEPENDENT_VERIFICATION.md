# Antigravity Independent Verification — Blueledger

**Date:** 2026-12-26  
**Worktree:** `E:\Projects_Archive\Historical_Workspaces\blue-carbon-registry-mrv-v3-wip\excellence`  
**Claude HEAD (preserved untouched):** `fix/engineering-excellence` @ `211b654` (pre-Claude base `7a4f1cb`, includes `bd4bd79`)  
**Antigravity upgrade branch:** `audit/antigravity-excellence` (branched off `211b654`)  
**Primary repo & `honest-core`:** Read-only, untouched.  
**Sepolia deployment status:** **NOT DEPLOYED.** `blockchain/deployments/` does not exist; `blockchain/hardhat.config.js` only defines a `sepolia` network entry reading `process.env.SEPOLIA_RPC_URL || ""`.

---

## Executive Summary

Claude's engineering-excellence pass (`bd4bd79..211b654`) is genuinely solid and unusually honest for a self-review. Every claimed test count that we re-executed passed (`241/241` backend on PostgreSQL 18 + Hardhat, `50/50` smart contracts, `35/35` Android JVM unit tests, frontend build/contrast check `26 files / 20 modules / 23 pairs`). Live probing confirmed Vercel serves the SPA (`200`), config/chain/methodology APIs (`200`), and `/health` degrades honestly (`503`, `database: "unavailable"`), while the old Render URL returns `404`.

However, our skeptical diff and code audit caught **2 concrete defects in Claude's changes + 1 pre-existing defect Claude missed** (plus several minor doc/config accuracy gaps):

1. **P1 (Introduced in `894c9e3`):** Area-cap bypass via oversized polygon rings (>1,500 vertices) — `geo.validate()` emits only a warning (`SELF_INTERSECTION_NOT_CHECKED`) above `RING_CHECK_MAX = 1500`, and `projects.js` checked only `errors[0]`. A 1,500+-vertex self-intersecting spiral ring multiplies `polygonHectares()`. Fixed on `audit/antigravity-excellence` alongside antimeridian wrap handling in `geo.polygonHectares()` and explicit rejection of non-positive net area (holes exceeding outer ring).
2. **P2 (Introduced in `894c9e3`):** `disputes.resolve()` returned a stale pre-unfreeze `dispute` row instead of reloading `credit_disputes` after `syncFreeze()`, unlike `raise()`, `decide()`, and `withdraw()`. Fixed on `audit/antigravity-excellence`.
3. **P2 (Pre-existing, missed by Claude):** `disputes.withdraw()` hardcoded `onchainFrozen: false` even when `syncFreeze()` failed (`!freeze.synced`). Fixed to `onchainFrozen: !freeze.synced` on `audit/antigravity-excellence`.

---

## Claude Claims vs. Independent Verification

| Claim (from `docs/engineering-quality/`) | Claude Reported | Antigravity Independent Check | Status |
|---|---|---|---|
| Quality score (out of 100) | `69 → 77.5` | `74.5` at `211b654` (`76.5` after fixes) | More critical (`−3.0` at `211b654`) |
| AI-slop score (0–100, lower is better) | `32 → 26.5` | `29.0` at `211b654` | Slightly more critical (`+2.5`) |
| Backend tests (PG + local chain) | `241 of 241` | `241 of 241` (`EXIT=0`, PG18 port `54329`, migrations `001`–`013`, `455.98 s` mocha / `466.44 s` wall) | **Confirmed** |
| Smart contract tests | `50 of 50` | `50 of 50` (`EXIT=0`, `6 s` mocha / `32.89 s` wall) | **Confirmed** |
| Frontend check | pass (wording check removed) | Pass (`26 files, 20 modules, 23 colour pairs`, `EXIT=0`, `1.37 s`) | **Confirmed** |
| Android unit tests | pass | `35 of 35` (`EXIT=0`, `40.82 s`, 2 deprecation warnings) | **Confirmed** |
| Browser E2E (Playwright) | `59 of 59` | **Not re-run in this pass** | Unverified here |
| Android emulator instrumented tests | `59 of 59` | **Not re-run in this pass** | Unverified here |
| Hosted Vercel `/health` | `503` (no database) | `HTTP 503` (`1.911 s`, `{"status":"degraded","database":"unavailable"}`) | **Confirmed** |
| Old Render URL | `404` | `HTTP 404` (`0.386 s`) | **Confirmed** |
| `npm audit` backend prod | `1 moderate` | `1 moderate` (`total: 1`) | **Confirmed** |
| `npm audit` backend all | `2 high` (dev) | `4 moderate, 2 high` (`total: 6`) | **Confirmed** |
| `npm audit` blockchain prod | `0` | `0` (`total: 0`) | **Confirmed** |
| `npm audit` blockchain all | `1 critical` + several high (dev) | `21 low, 13 moderate, 5 high, 1 critical` (`total: 40`) | **Confirmed** |
| Secret scan (`ci.yml`) | Fixed & clean | Regex run via `git grep`: 0 matches in tracked files | **Confirmed** |
| Encryption description | "Evidence is hashed and encrypted" | AES-256-GCM envelope encryption exists and is solid, **but defaults to `off` even in prod** (`backend/src/config.js:70`) | **Imprecise wording** |
| Sepolia deployment | "Not tested: a public blockchain network" | No `blockchain/deployments/` directory exists; no Sepolia deployment | **Confirmed (not deployed)** |

---

## Live Read-Only Probe (`https://blueledger-nine.vercel.app`)

| Endpoint | HTTP | Time (s) | Size (B) | Body Summary |
|---|---:|---:|---:|---|
| `/` | `200` | `0.205` | `936` | HTML SPA shell |
| `/health` | `503` | `1.911` | `78` | `{"status":"degraded","database":"unavailable",...}` |
| `/api/config` | `200` | `0.705` | `180` | `referenceAccounts: null`, `methodologyVersion: "IPCC-WS2013-T1-v1"`, OSM tile URL |
| `/api/chain/status` | `200` | `0.673` | `122` | `ready: false`, `connection: "NOT_CONNECTED"`, `error: "not initialised"`, `mode: "keys"`, `rpcEndpoint: "http://127.0.0.1:8545"` |
| `/api/carbon/methodology` | `200` | `0.426` | `7784` | `IPCC-WS2013-T1-v1`, `status: "PENDING_REVIEW"`, `certified: false` |
| Old Render `/health` | `404` | `0.386` | `10` | Gone |

Note: `/api/chain/status` shows the default local RPC URL (`http://127.0.0.1:8545`) because no chain RPC URL environment variable is configured on Vercel.

---

## Environment Note: Disposable PostgreSQL Port

Requested port `55441` falls inside a Windows Hyper-V/WinNAT TCP exclusion range (`55399–55498`), causing `bind IPv4 address "127.0.0.1": Permission denied`. We initialized PostgreSQL 18.6 on non-excluded disposable port **`54329`** (`%TEMP%\pg_bl_ag_e` and `%TEMP%\pg_bl_ag_e_fix`), applied migrations `001`–`013` (note: migration `013_dispute_resolution.sql` was added by Claude in `894c9e3`), stopped the cluster, killed the orphaned Hardhat node left by `node.kill()` on Windows port `18545`, deleted data + log files, and confirmed ports `54329`, `55441`, and `18545` are all closed.
