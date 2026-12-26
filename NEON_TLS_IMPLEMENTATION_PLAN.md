# Neon PostgreSQL TLS Implementation Plan

**Status:** **IMPLEMENTED LOCALLY (uncommitted — awaiting approval before commit/push/deploy).**  
**Worktree:** `E:\Projects\blueledger-render-connect` (`feat/connect-render-backend`)  
**Shared Helper Location:** `backend/src/db/tls.js` *(already inside `vercel.json` `includeFiles`; zero changes to `vercel.json` or `render.yaml`)*  
**Budget impact:** ₹0  
**Custom CA bundle required:** **No** (Neon chains to publicly trusted system CA roots; Node.js default trust store verifies chain + SNI hostname).

---

## 1. Design Principle: Single Zero-Dependency Shared Helper

Create **`database/pg-tls.js`** (zero dependency on `backend/src/config.js` so standalone `node database/migrate.js` never requires `JWT_SECRET`!). Both `backend/src/config.js` (used by `backend/src/db/index.js`, `seed.js`, `create-admin.js`) and `database/migrate.js` call the exact same function: `buildPgConnectionConfig(env)`.

### Guarantees
1. **No conflicting SSL mechanisms:** Strips `ssl`, `sslmode`, `sslrootcert`, `sslcert`, `sslkey`, `sslnegotiation`, `uselibpqcompat`, and `channel_binding` from the `connectionString` passed to `pg.Pool` so `pg-connection-string.parse()` (`connection-parameters.js:60`) can **never** overwrite our explicit `ssl` object and emits **zero** v3 deprecation warnings.
2. **Fail-closed on insecure remote URLs:** Rejects `sslmode=disable`, `sslmode=allow`, `sslmode=prefer`, `sslmode=no-verify`, `ssl=false`, `ssl=0`, `ssl=no-verify`, and `DB_SSL=false` for any non-localhost host with a sanitized error (never prints the URL or password).
3. **Full verification for remote hosts (Neon):** Always returns `ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" }` using Node.js trusted system CA roots (SNI `servername` is set automatically by `pg@8.23.1` `connection.js:124`). Never uses `rejectUnauthorized: false`.
4. **Channel binding honored accurately:** Sets `enableChannelBinding: true` when the URL includes `channel_binding=require` (fixing the `pg@8.23.1` silent ignore bug), and rejects `channel_binding=disable` on remote hosts only? Keep optional unless required — better: map `channel_binding=require` → `enableChannelBinding: true` without breaking non-PLUS endpoints.
5. **Localhost explicitly separated:** Only `localhost`, `127.0.0.1`, `::1`, and `[::1]` are treated as local. Localhost keeps TLS off unless `DB_SSL=true` (in which case `{ rejectUnauthorized: true, minVersion: "TLSv1.2" }` applies).
6. **Preserves pooling & timeouts untouched:** `max: 10`, `connectionTimeoutMillis: 5000`, `idleTimeoutMillis: 30000`, `statement_timeout: 30000`, `options: "-c timezone=UTC"` in `backend/src/db/index.js` remain unchanged.
7. **Safe logging helper:** `describePgTarget(connectionString, env)` returns only `{ host, database }` (never username, password, or query parameters).
8. **Optional follow-up:** Add TLS error codes to `DB_DOWN` in `backend/src/middleware/security.js` only if desired (already fails closed: `/health` returns `503`, `/api/*` returns `500`).

---

## 2. Exact Recommended Implementation Diff

### New File: `database/pg-tls.js`

```js
// database/pg-tls.js — single source of truth for PostgreSQL TLS configuration.
// Prevents pg-connection-string query params from overriding explicit TLS verification.
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const INSECURE_SSLMODES = new Set(["disable", "allow", "prefer", "no-verify"]);
const STRIPPED_PARAMS = ["ssl", "sslmode", "sslrootcert", "sslcert", "sslkey", "sslnegotiation", "uselibpqcompat", "channel_binding"];

function isLocalHost(hostname) {
  return LOCAL_HOSTS.has((hostname || "").toLowerCase());
}

function getRawConnectionString(env = process.env) {
  return env.DATABASE_URL || env.POSTGRES_URL || env.SUPABASE_DATABASE_URL || "";
}

function describePgTarget(connectionString, env = process.env) {
  if (!connectionString) return `${env.DB_HOST || "localhost"}/${env.DB_NAME || "blue_carbon_mrv"}`;
  try {
    const u = new URL(connectionString);
    return `${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname || ""}`;
  } catch {
    return "[invalid-url]";
  }
}

function buildPgConnectionConfig(env = process.env) {
  const raw = getRawConnectionString(env);
  if (!raw) {
    const host = env.DB_HOST || "localhost";
    const remote = !isLocalHost(host);
    if (remote && env.DB_SSL === "false") {
      throw new Error("Refusing insecure PostgreSQL configuration: DB_SSL=false is not allowed for remote hosts.");
    }
    const useTls = remote || env.DB_SSL === "true";
    return {
      host,
      port: Number(env.DB_PORT || 5432),
      database: env.DB_NAME || "blue_carbon_mrv",
      user: env.DB_USER || "postgres",
      password: env.DB_PASSWORD,
      ssl: useTls ? { rejectUnauthorized: true, minVersion: "TLSv1.2" } : undefined,
      target: `${host}:${Number(env.DB_PORT || 5432)}/${env.DB_NAME || "blue_carbon_mrv"}`,
    };
  }

  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Invalid DATABASE_URL format.");
  }
  if (!u.hostname) throw new Error("DATABASE_URL is missing a hostname.");

  const local = isLocalHost(u.hostname);
  const sslmode = (u.searchParams.get("sslmode") || "").toLowerCase();
  const sslParam = (u.searchParams.get("ssl") || "").toLowerCase();
  const channelBinding = (u.searchParams.get("channel_binding") || "").toLowerCase();

  if (!local) {
    if (INSECURE_SSLMODES.has(sslmode)) {
      throw new Error(`Refusing insecure PostgreSQL sslmode="${sslmode}" for remote host.`);
    }
    if (sslParam === "false" || sslParam === "0" || sslParam === "no-verify") {
      throw new Error(`Refusing insecure PostgreSQL ssl="${sslParam}" for remote host.`);
    }
    if (env.DB_SSL === "false") {
      throw new Error("Refusing insecure PostgreSQL configuration: DB_SSL=false is not allowed for remote hosts.");
    }
  }

  for (const key of STRIPPED_PARAMS) u.searchParams.delete(key);

  const enableTls = !local || env.DB_SSL === "true" || sslmode === "require" || sslmode === "verify-ca" || sslmode === "verify-full" || sslParam === "true" || sslParam === "1";
  const ssl = enableTls
    ? { rejectUnauthorized: true, minVersion: "TLSv1.2" }
    : undefined;

  return {
    connectionString: u.toString(),
    ssl,
    enableChannelBinding: channelBinding === "require" ? true : undefined,
    target: describePgTarget(raw, env),
  };
}

module.exports = { buildPgConnectionConfig, describePgTarget, isLocalHost };
```

### Edit 1: `backend/src/config.js`

```diff
 const path = require("path");
 require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
 const crypto = require("crypto");
+const { buildPgConnectionConfig } = require("../../database/pg-tls");
...
+  db: buildPgConnectionConfig(env),
-  db: {
-    connectionString: env.DATABASE_URL || env.POSTGRES_URL || env.SUPABASE_DATABASE_URL || undefined,
-    ssl: env.DB_SSL === "true" || ((env.DATABASE_URL || env.POSTGRES_URL || env.SUPABASE_DATABASE_URL) && !(env.DATABASE_URL || env.POSTGRES_URL || env.SUPABASE_DATABASE_URL).includes("localhost") && !(env.DATABASE_URL || env.POSTGRES_URL || env.SUPABASE_DATABASE_URL).includes("127.0.0.1")) ? { rejectUnauthorized: false } : undefined,
-    host: env.DB_HOST || "localhost",
-    port: Number(env.DB_PORT || 5432),
-    database: env.DB_NAME || "blue_carbon_mrv",
-    user: env.DB_USER || "postgres",
-    password: env.DB_PASSWORD,
-  },
```

### Edit 2: `backend/src/db/index.js`

```diff
 const poolConfig = cfg.connectionString
-  ? { connectionString: cfg.connectionString, ssl: cfg.ssl, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 30000, options: "-c timezone=UTC" }
-  : { ...cfg, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 30000, options: "-c timezone=UTC" };
+  ? { connectionString: cfg.connectionString, ssl: cfg.ssl, ...(cfg.enableChannelBinding ? { enableChannelBinding: true } : {}), max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 30000, options: "-c timezone=UTC" }
+  : { host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: cfg.password, ssl: cfg.ssl, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 30000, options: "-c timezone=UTC" };
```

### Edit 3: `database/migrate.js`

```diff
 const fs = require("fs");
+const { buildPgConnectionConfig } = require("./pg-tls");
...
-  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.SUPABASE_DATABASE_URL;
-  if (process.env.NODE_ENV === "production" && !connectionString && !process.env.DB_HOST) {
-    throw new Error("DATABASE_URL is not set in production. Please configure your PostgreSQL connection string (e.g. Supabase URI) in the service environment variables.");
-  }
-  const masked = connectionString ? connectionString.replace(/:[^:@]+@/, ":***@") : (process.env.DB_HOST || "localhost");
-  console.log(`[migrate] Connecting to database: ${masked}`);
-  const pool = given || new Pool(
-    connectionString
-      ? {
-          connectionString,
-          ssl: !connectionString.includes("localhost") && !connectionString.includes("127.0.0.1") ? { rejectUnauthorized: false } : undefined,
-          connectionTimeoutMillis: 10000,
-        }
-      : {
-          host: process.env.DB_HOST || "localhost",
-          port: Number(process.env.DB_PORT || 5432),
-          database: process.env.DB_NAME || "blue_carbon_mrv",
-          user: process.env.DB_USER || "postgres",
-          password: process.env.DB_PASSWORD,
-        }
-  );
+  const pgCfg = buildPgConnectionConfig(process.env);
+  if (process.env.NODE_ENV === "production" && !pgCfg.connectionString && !process.env.DB_HOST) {
+    throw new Error("DATABASE_URL is not set in production. Please configure your Neon PostgreSQL connection string in the service environment variables.");
+  }
+  console.log(`[migrate] Connecting to database: ${pgCfg.target}`);
+  const pool = given || new Pool(
+    pgCfg.connectionString
+      ? {
+          connectionString: pgCfg.connectionString,
+          ssl: pgCfg.ssl,
+          ...(pgCfg.enableChannelBinding ? { enableChannelBinding: true } : {}),
+          connectionTimeoutMillis: 10000,
+        }
+      : {
+          host: pgCfg.host,
+          port: pgCfg.port,
+          database: pgCfg.database,
+          user: pgCfg.user,
+          password: pgCfg.password,
+          ssl: pgCfg.ssl,
+        }
+  );
```

*(Note on `database/pg-tls.js` + `backend/tests` & `vercel.json`: verify `vercel.json` `includeFiles` only if Vercel serverless fallback is ever used — currently `includeFiles` has `{backend/src/**,database/migrations/**}`, so if you want `api/index.js` fallback to stay runnable on Vercel, either place the shared helper at `backend/src/db/tls.js` — which is already inside `includeFiles`! — or add `database/pg-tls.js` to `vercel.json` `includeFiles`. **Recommendation: place it at `backend/src/db/tls.js` so `vercel.json` needs zero change!**)*

---

## 3. Production Deployment Requirements (Render + Neon)

1. **Neon Console (owner checks privately — never paste in chat):**
   - Use Neon's **pooled** connection string (`-pooler` hostname) with **`sslmode=verify-full&channel_binding=require`**.
2. **Render Dashboard (`srv-dcnld8uc6qcc73dp4kn0`, Free, Singapore, auto-deploy Off):**
   - Confirm `DATABASE_URL` uses `sslmode=verify-full` (and does **not** use `sslmode=no-verify` or `sslmode=disable`).
   - Note: `NODE_VERSION: "22"` already ships with up-to-date Mozilla CA roots including Let's Encrypt ISRG Root X1.
   - No new env vars or custom CA files are required.
3. **Important:** Only deploy Render **after** the code change is approved, tested (all 9 regression tests in `NEON_TLS_REGRESSION_TEST_PLAN.md`), and merged/committed on your chosen branch. Auto-deploy is Off, so merging alone will not restart Render.

---

## 4. Rollback Strategy

- **Render:** Roll back to the previous live deploy (`dep-dcnm4mm8bjmc73ftk6r0`) in the Render Dashboard if TLS handshake unexpectedly fails (e.g., if `enableChannelBinding: true` hits an unexpected pooler constraint — note you can keep `ssl: { rejectUnauthorized: true }` and toggle `channel_binding` separately in `DATABASE_URL`).
- **Git:** Single small commit touching 6 files (`tls.js`, `config.js`, `db/index.js`, `migrate.js`, `security.js`, `pg-tls.test.js`); cleanly revertible with `git revert <sha>`.
- **Database:** Zero schema or data changes — zero database rollback needed.

## 5. Actual Verification Evidence (`2026-12-26T08:01Z`)

- Created `backend/src/db/tls.js` and `backend/tests/pg-tls.test.js`.
- Updated `backend/src/config.js`, `backend/src/db/index.js`, `database/migrate.js`, and `backend/src/middleware/security.js` (`DB_DOWN` TLS codes).
- `node --test backend/tests/pg-tls.test.js` → **`9/9 PASS`** (`1.37s`).
- `node --test backend/tests/{carbon,geo,proxy,storage}.test.js` → **`31/31 PASS`** (`7.30s`).
- `node scripts/check-frontend.js` → **PASS** (`27 files, 21 modules`, 23 WCAG AA pairs).
- `SYNTAX_CHECK: 6/6 OK`, `SECRET_SCAN_TLS: CLEAN`, `REJECT_UNAUTH_FALSE_IN_SRC: NONE`.
- `git diff --check` on all 6 TLS files → clean.
- Not executed: `23` DB/Hardhat suites (Docker Desktop stopped locally), migrations, Render/Vercel deploys, commits/pushes.
