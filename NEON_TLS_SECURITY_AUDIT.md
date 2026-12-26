# Neon PostgreSQL TLS Security Audit

**Audit Timestamp (UTC):** `2026-12-26T07:56Z`  
**Worktree:** `E:\Projects\blueledger-render-connect`  
**Branch:** `feat/connect-render-backend` @ `e0cc2cf` *(local TLS hardening implemented & verified uncommitted; not committed/pushed/deployed)*  
**Target Provider:** Neon PostgreSQL (`*.neon.tech`, pooled or direct)  
**Final Status:** **`IMPLEMENTED & VERIFIED LOCALLY`** *(live Render/Neon env vars & production deploy still require owner approval)*

---

## 1. Executive Summary

Both BlueLedger's application pool and migration runner currently **disable TLS certificate and hostname verification** on every remote PostgreSQL connection by unconditionally passing `ssl: { rejectUnauthorized: false }`. In addition, the installed `pg@8.23.1` / `pg-connection-string@2.14.1` driver silently lets URL query parameters (`sslmode=no-verify`, `sslmode=disable`, `ssl=false`) **overwrite** an explicit `ssl` object, and ignores `channel_binding=require` in the URL.

**No custom CA bundle is required for Neon PostgreSQL.** Neon endpoints present publicly trusted certificates (e.g., Let's Encrypt ISRG Root X1) that validate cleanly against Node.js's built-in trusted CA roots when `rejectUnauthorized: true` (or unset default) is used.

---

## 2. Inventory of Every PostgreSQL Connection Site

Verified via `git grep` across `backend/`, `database/`, `api/`, and `scripts/`:

| File & Line | Role | Current TLS Behavior | Vulnerability |
|---|---|---|---|
| `backend/src/config.js:27-28` | Supplies `cfg.db` (`connectionString`, `ssl`) to app pool | Sets `ssl: { rejectUnauthorized: false }` if `DB_SSL === "true"` or URL lacks `localhost`/`127.0.0.1` | **HIGH:** Disables CA chain & hostname verification on all remote DBs (MITM risk). Does not recognize `::1` / `[::1]` as localhost. Does not validate or strip URL SSL query params. |
| `backend/src/db/index.js:7-11` | App `new Pool(poolConfig)` (also backs `/health` `SELECT 1`) | Passes `{ connectionString: cfg.connectionString, ssl: cfg.ssl, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 30000, options: "-c timezone=UTC" }` | Inherits `rejectUnauthorized: false` from `config.js`; also vulnerable to URL query param override in `pg`. |
| `database/migrate.js:13-25` | Standalone migration runner (also executed on boot by `backend/src/index.js:18`) | Sets `ssl: { rejectUnauthorized: false }` if URL lacks `localhost`/`127.0.0.1` | **HIGH:** Duplicate TLS logic that disables CA chain & hostname verification. Ignores `DB_SSL`. Line 17 masks password with naive regex (`/:[^:@]+@/`), potentially leaking userinfo/query params or unencoded passwords. |
| `database/seed.js:15` | Dev-only seed script | Imports `backend/src/db` | Inherits `config.js` / `db/index.js`. Refuses `NODE_ENV=production`. |
| `database/create-admin.js:7` | First-admin bootstrap CLI | Imports `backend/src/db` | Inherits `config.js` / `db/index.js`. |
| `scripts/backup-restore-drill.js:32` | Isolated local restore drill | Connects only via `host: env.DB_HOST || "localhost"` (no `connectionString`, no `ssl`) | Local-only dev script; separate from hosted Neon path. |

**Consistency gap:** `backend/src/config.js` and `database/migrate.js` duplicate connection-string parsing and diverge slightly (`config.js` honors `DB_SSL === "true"`, `migrate.js` ignores `DB_SSL`; neither recognizes IPv6 loopback `::1` / `[::1]`).

---

## 3. Exact Installed Driver Versions

Verified directly in `backend/package-lock.json` and read-only installed `node_modules`:

| Package | Manifest (`package.json` & `backend/package.json`) | Lockfile & Installed Version | Notes |
|---|---|---|---|
| `pg` | `^8.11.5` | **`8.23.1`** | Supports `enableChannelBinding`, SNI `servername`, direct/postgres SSL negotiation |
| `pg-connection-string` | transitive | **`2.14.1`** | Emits v3 deprecation warning on `sslmode=require`/`prefer`/`verify-ca` |
| `pg-pool` | transitive | **`3.14.0`** | Wraps `pg.Client` |
| Root `package-lock.json` | — | Missing | Only `backend/package-lock.json` exists |

---

## 4. Verified `pg@8.23.1` Connection-String Parsing Behavior

Executed directly against the installed `pg-connection-string@2.14.1` and inspected `pg@8.23.1` source (`lib/connection-parameters.js`, `lib/connection.js`, `lib/client.js`):

### A. `pg-connection-string.parse()` Output

| URL Query Parameter | `parsed.ssl` | `parsed.sslmode` | `parsed.channel_binding` | Effective Behavior in `pg@8.23.1` |
|---|---|---|---|---|
| *(none)* | `undefined` | `undefined` | `undefined` | Falls back to `PGSSLMODE` env or explicit `config.ssl` |
| `sslmode=require` | `{}` | `"require"` | `undefined` | Verifies CA & hostname (Node `tls` default), **emits deprecation warning** (v3 changes to libpq non-verifying!) |
| `sslmode=verify-full` | `{}` | `"verify-full"` | `undefined` | Verifies CA & hostname; no warning |
| `sslmode=verify-ca` | `{}` | `"verify-ca"` | `undefined` | Currently aliases `verify-full`; emits warning |
| `sslmode=require&channel_binding=require` | `{}` | `"require"` | `"require"` | **Ignores `channel_binding`!** (`enableChannelBinding` stays `false`) |
| `sslmode=verify-full&channel_binding=require` | `{}` | `"verify-full"` | `"require"` | **Ignores `channel_binding`!** (`enableChannelBinding` stays `false`) |
| `sslmode=no-verify` | `{ rejectUnauthorized: false }` | `"no-verify"` | `undefined` | **Disables cert & hostname verification!** |
| `sslmode=disable` | `false` | `"disable"` | `undefined` | **Disables TLS completely!** |
| `ssl=true` | `true` | `undefined` | `undefined` | Verifies CA & hostname (Node `tls` default) |

### B. Exact Override Hazard (`pg/lib/connection-parameters.js:60`)
```js
config = Object.assign({}, config, parse(config.connectionString))
```
Because `parse(config.connectionString)` is spread **after** `config`, any `sslmode=...` or `ssl=...` parameter in `DATABASE_URL` **silently overwrites** an explicit `ssl` object passed to `new Pool({ connectionString, ssl: { rejectUnauthorized: true } })`. For example, `?sslmode=no-verify` or `?sslmode=disable` completely defeats `{ rejectUnauthorized: true }`.

### C. SNI & Hostname Verification (`pg/lib/connection.js:107-124`)
- `pg` copies `self.ssl` into `tls.connect(options)` and sets `options.servername = host` for DNS hostnames.
- Setting `servername` enables both **TLS SNI** (required by Neon routing) and **hostname verification** (`tls.checkServerIdentity`) whenever `rejectUnauthorized` is not `false`.

### D. `channel_binding=require` (`pg/lib/client.js:87, 330-361`)
- `pg-connection-string` parses `channel_binding` into `parsed.channel_binding`, which `pg@8.23.1` **never reads**.
- `pg@8.23.1` only enables `SCRAM-SHA-256-PLUS` when `enableChannelBinding: true` is passed explicitly as a boolean config property.

### E. Runtime Security Warning Verified
Running `pg-connection-string@2.14.1` against `?sslmode=require` printed:
> `SECURITY WARNING: The SSL modes 'prefer', 'require', and 'verify-ca' are treated as aliases for 'verify-full'. In the next major version (pg-connection-string v3.0.0 and pg v9.0.0), these modes will adopt standard libpq semantics, which have weaker security guarantees. ... explicitly use 'sslmode=verify-full'`

---

## 5. Neon-Specific Security Requirements (`neon.com/docs/connect/connect-securely`)

1. **TLS mandatory:** Neon enforces SSL/TLS on all endpoints and rejects unencrypted clients.
2. **Preferred mode:** `sslmode=verify-full` (encrypts + verifies CA chain + verifies hostname against SAN/CN).
3. **System CA roots:** Neon certificates chain to publicly trusted roots (e.g., Let's Encrypt ISRG Root X1). Standard Node.js trusted CA roots work out of the box — **no custom CA bundle is required**.
4. **TLS 1.3 & SNI:** Supported on all Neon endpoints (`pg@8.23.1` sets `options.servername = host` automatically).
5. **Channel binding:** Neon supports `channel_binding=require` (`SCRAM-SHA-256-PLUS`). Passing `enableChannelBinding: true` in `pg@8.23.1` activates it cleanly when offered by the server.
6. **Pooler compatibility:** Neon's pooled endpoints (`-pooler`) use standard TLS + SNI on port `5432` and work with `ssl: { rejectUnauthorized: true }` and stripped/clean query parameters (do **not** alter `max`, `connectionTimeoutMillis`, `idleTimeoutMillis`, `statement_timeout`, or `options`).

---

## 6. Additional Findings

1. **Password-masking gap (`database/migrate.js:17`):** `connectionString.replace(/:[^:@]+@/, ":***@")` can leak query strings, usernames, or malformed passwords to stdout. Replace with `new URL()` logging only `host` and database name.
2. **Error classification gap (`backend/src/middleware/security.js:36`):** `DB_DOWN` does not include Node TLS verification failure codes (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `CERT_HAS_EXPIRED`, `SELF_SIGNED_CERT_IN_CHAIN`, `ERR_TLS_CERT_ALTNAME_INVALID`, `DEPTH_ZERO_SELF_SIGNED_CERT`). `/health` still truthfully returns `503`, while `/api/*` returns `500` instead of `503` (both fail closed).
3. **Host limitation:** No access to Render Dashboard env vars or the real `DATABASE_URL`, so I cannot confirm whether the live URL currently contains `?sslmode=require`, `?sslmode=verify-full`, `?sslmode=no-verify`, or `?channel_binding=require`. Note: if the URL contains `sslmode=disable` or `sslmode=no-verify`, the proposed fail-closed parser will intentionally refuse startup until the Render env var is corrected to `sslmode=verify-full`.
4. **Related doc discrepancy:** Older docs (`docs/history/BLUELEDGER_RELEASE_REPORT.md` and `database/migrate.js:15`) reference Supabase/Render DB, whereas the active database provider is confirmed as **Neon PostgreSQL**. Update stale comment only if desired during implementation.
