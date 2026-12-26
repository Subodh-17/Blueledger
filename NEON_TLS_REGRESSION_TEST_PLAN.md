# Neon PostgreSQL TLS Regression Test Plan

**Status:** **IMPLEMENTED & PASSED LOCALLY (`9/9 PASS`, `1.37s`, `2026-12-26T08:01Z`).**  
**Test file:** `backend/tests/pg-tls.test.js` (DB-free, uses synthetic URLs and ephemeral `openssl` certs with isolated temp `openssl.cnf` — zero Neon or Docker dependency!)

---

## 1. Required Test Cases (9/9)

| # | Test Scenario | Method (Isolated / Zero Neon Mutations) | Expected Result |
|---|---|---|---|
| 1 | **Neon connection with valid TLS config** | Pass synthetic `postgresql://u:p@ep-demo-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full&channel_binding=require` to `buildPgConnectionConfig()` | Returns `ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" }`, `enableChannelBinding: true`, stripped `connectionString` (no `sslmode`/`channel_binding`), safe `target` without user/password/query |
| 2 | **Certificate verification enabled** | Assert `pgCfg.ssl.rejectUnauthorized === true` across `?sslmode=require`, `?sslmode=verify-full`, `?sslmode=verify-ca`, `?ssl=true`, and bare remote URL; also assert `new Pool(pgCfg)` preserves `rejectUnauthorized: true` inside `pool.options` / `Client.connectionParameters.ssl` | `rejectUnauthorized === true` in every case; zero `pg-connection-string` deprecation warning emitted |
| 3 | **Invalid certificate rejection** | Start local ephemeral `node:tls` mock server using a self-signed certificate (generated in-memory/temp dir with `node:crypto` or OpenSSL fixture); connect via `tls.connect({ host: "127.0.0.1", port, servername: "ep-demo.neon.tech", ...pgCfg.ssl })` | Connection fails closed with `DEPTH_ZERO_SELF_SIGNED_CERT` / `SELF_SIGNED_CERT_IN_CHAIN` / `UNABLE_TO_VERIFY_LEAF_SIGNATURE` |
| 4 | **Hostname mismatch rejection** | Connect to local mock TLS server with a CA-trusted cert whose SAN does not match requested `servername` (or mock `tls.checkServerIdentity` check via `servername: "wrong.example.test"`) | Connection fails closed with `ERR_TLS_CERT_ALTNAME_INVALID` |
| 5 | **Missing `DATABASE_URL` handling** | Call `buildPgConnectionConfig({ NODE_ENV: "production" })` and invoke `migrate()` with no `DATABASE_URL` and no `DB_HOST` | `migrate()` throws clear sanitized error naming `DATABASE_URL`; never leaks credentials |
| 6 | **Localhost development behavior** | Test `localhost`, `127.0.0.1`, `::1`, `[::1]` both without `DB_SSL` and with `DB_SSL=true`; also test remote `DB_HOST` without `DATABASE_URL` | Localhost leaves `ssl: undefined` by default; `DB_SSL=true` enables `{ rejectUnauthorized: true, minVersion: "TLSv1.2" }`; remote `DB_HOST` forces TLS (`rejectUnauthorized: true`) |
| 7 | **Application / migration TLS consistency** | Assert `backend/src/config.js` (`cfg.db`) and `database/migrate.js` both import and produce identical `{ ssl, enableChannelBinding, connectionString }` for identical `env` (and verify `migrate.js` does not require `JWT_SECRET` in production) | 100% parity; `migrate.js` cannot bypass TLS verification; `target` log never contains password/userinfo/query |
| 8 | **Connection-string SSL parameter conflicts** | Test `sslmode=no-verify`, `sslmode=disable`, `sslmode=allow`, `sslmode=prefer`, `ssl=false`, `ssl=0`, `ssl=no-verify`, and `DB_SSL=false` against remote URLs | `buildPgConnectionConfig()` throws fail-closed error (without echoing `DATABASE_URL` or password); confirms `pg-connection-string` cannot override `ssl` |
| 9 | **Startup & readiness behavior on TLS failure** | Mock `db.query` rejecting with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `ERR_TLS_CERT_ALTNAME_INVALID` and call `GET /health` + `GET /api/config` / `GET /api/projects`; also run `migrate()` against failing TLS mock | `GET /health` returns HTTP `503` `{"status":"degraded","database":"unavailable"}`; `migrate()` rejects so `backend/src/index.js` exits `1` without serving half-migrated traffic; zero fallback to insecure TLS |

---

## 2. Optional Post-Deploy Read-Only Live Verification (After Approved Deploy)

Executed **only** after explicit approval and Render deployment:
1. `GET https://blueledger-backend-ihtb.onrender.com/health` → `200`, `{"status":"ok","database":"connected"}`.
2. Inspect Render startup logs manually (owner) to confirm:
   - `[migrate] Connecting to database: <host>/<db>` (zero username, zero password, zero query string)
   - Zero `SECURITY WARNING: The SSL modes 'prefer', 'require', and 'verify-ca'...` warnings
   - Zero TLS errors
3. No writes, no resets, no schema mutations against Neon.

---

## 3. Actual Execution Results (`2026-12-26T08:01Z`)

| Command | Result | Duration |
|---|---|---:|
| `node --test backend/tests/pg-tls.test.js` | **9/9 PASS** (`0` fail, `0` skipped) | `1.37s` |
| `node --test backend/tests/{carbon,geo,proxy,storage}.test.js` | **31/31 PASS** (`0` fail, `0` skipped) | `7.30s` |
| `node scripts/check-frontend.js` | **PASS** (`27 files, 21 modules`, 23 WCAG AA pairs) | `< 1s` |
| `node --check` (all 6 TLS JS files) | **6/6 OK** | `< 1s` |
| Secret scan & `rejectUnauthorized: false` grep | **CLEAN / NONE** | `< 1s` |

*Note on test harness portability:* `makeTestCerts()` generates a self-contained temp `openssl.cnf` and clears `OPENSSL_CONF` plus sets `MSYS_NO_PATHCONV=1` so tests 3 & 4 pass cleanly on Windows (even with a broken global `OPENSSL_CONF` path or Git Bash MSYS path conversion) as well as Linux/macOS CI.

## 4. Execution Prerequisites

- **Tests 1–9 (`backend/tests/pg-tls.test.js`):** Zero Docker dependency, zero Neon network dependency, runs in `< 2s` via `node --test backend/tests/pg-tls.test.js` with existing `NODE_PATH`.
- **Full existing suite (`backend/tests/run.js`):** Still requires Docker Desktop / local Postgres for the 23 DB/Hardhat suites.
- **Safety:** Zero destructive operations, zero secrets in fixtures (use obviously fake placeholder hosts/passwords like `ep-demo.us-east-2.aws.neon.tech` and `placeholder`).
