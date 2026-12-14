# Test Database Safety Report

**Date:** 2026-11-13
**Scope:** Backend test runner (`backend/tests/run.js`) and schema reset (`database/migrate.js --reset`)
**Status:** Fixed and verified against a throwaway PostgreSQL instance. Nothing committed or pushed.

---

## 1. Original risk

`npm --prefix backend test` could wipe whatever database the developer's normal configuration pointed at, with no confirmation. The reset runs `DROP SCHEMA public CASCADE; CREATE SCHEMA public;`.

## 2. Root cause (exact execution path)

1. **`backend/tests/run.js` auto-loaded `backend/.env`** whenever `DB_PASSWORD` was not already in the shell. That brought in the development `DB_HOST`, `DB_PORT`, `DB_USER` and `DB_PASSWORD`. Only `DB_NAME` was overridden (with `TEST_DB_NAME`, or `blue_carbon_mrv_test` by default). Every other shell variable was inherited through `...process.env`.
2. The runner then spawned **`node database/migrate.js --reset`** with that environment.
3. **`database/migrate.js` loaded `backend/.env` again on its own** (`dotenv.config`, which fills in any missing key). It then chose its target in this order: **`DATABASE_URL` → `POSTGRES_URL` → `SUPABASE_DATABASE_URL`**, and only then `DB_*`. So any connection string in the shell or in `backend/.env`, such as a hosted Supabase or Render URL, became the reset target. The test database name was ignored completely.
4. The only safeguard was `NODE_ENV === "production"`. The runner forces `NODE_ENV=test`, so that check could never fire during a test run.
5. With the target chosen, `--reset` ran `DROP SCHEMA public CASCADE`. Afterwards `backend/tests/helpers.js` ran `TRUNCATE ... CASCADE` through `backend/src/config.js`, which also loads `backend/.env` and prefers connection-string variables.

Result: there was no independent check of which server or database was about to be wiped.

## 3. Implemented protection

### 3.1 `database/test-db-guard.js` (new)
This module holds all the fail-closed checks. Messages never include passwords or connection strings.

**Static checks (`checkTestDbConfig` / `assertTestDbConfig`)** run before any connection is opened. Every condition must hold:

| Rule | Purpose |
|---|---|
| `NODE_ENV === "test"` | Blocks development and production runs |
| `DATABASE_URL`, `POSTGRES_URL`, `SUPABASE_DATABASE_URL` all empty | Blocks connection-string (hosted) targets |
| `DB_HOST` set explicitly and loopback (`localhost`, `127.0.0.1`, `::1`) | Blocks remote servers |
| `DB_PORT` set to a number | No implicit defaults |
| `DB_NAME` explicit, matching `^[a-z0-9_]+_test(_[a-z0-9]+)?$` | Requires an explicitly named test database |
| `DB_NAME` has no production-like word (`prod`, `production`, `live`, `staging`, `stage`, `master`, `primary`, `backup`, `replica`, `real`) | Rejects production-like names |
| `DB_NAME` differs from `DB_NAME` in `backend/.env` (parsed in isolation, never logged) | Cannot target the development database |
| `TEST_DB_ALLOW_RESET` equals `DB_NAME` exactly | Requires an explicit confirmation for each database |

**Live check (`verifyLiveTestDb`)** runs against the server actually connected to:
- `current_database()` must equal the expected name.
- The database must carry the comment marker `bcmrv:disposable-test-database`.
- Any query error, missing row or mismatch throws. The check fails closed.

**`buildTestEnv`** builds the test environment from `TEST_DB_*` settings only. It reads the process environment first, then the optional, git-ignored `backend/.env.test`, taking only `TEST_DB_*` keys from it. It also:
- deletes every inherited `DB_*` and `PG*` variable;
- sets `DATABASE_URL`, `POSTGRES_URL`, `SUPABASE_DATABASE_URL` and `DB_SSL` to `""`. dotenv never overrides an existing key, so the `backend/.env` load inside the pre-existing `backend/src/config.js` cannot fill these in. This protects the in-test `TRUNCATE` too, without editing `config.js`.

### 3.2 `backend/tests/run.js` (modified)
- The `backend/.env` auto-load is removed.
- The environment comes from `guard.buildTestEnv(process.env)`.
- A new **preflight** step runs the static and live checks before Hardhat, migrations or tests start. On failure it prints the reasons and **exits with code 3**.

### 3.3 `database/migrate.js` (modified, defence in depth)
- `--reset` from the command line **never loads `backend/.env`**. Neither does any run with `BCMRV_TEST_ISOLATION=1`, which the runner sets.
- `migrate({ reset: true })` calls `assertTestDbConfig` **before creating the pool**, and `verifyLiveTestDb` **immediately before `DROP SCHEMA`**.
- Running migrations without reset, including the boot-time migrations in `index.js`, is unchanged.

### 3.4 `database/mark-test-db.js` (new)
This is the one-time step that adds the disposable marker. It requires the full static guard and a confirmed `current_database()`. It **refuses any unmarked database that already contains tables**, so a populated database cannot be marked by accident. It never drops or alters data.

### 3.5 Reproducibility
- `backend/tests/test-db.env.example` is a documented template for `backend/.env.test` and includes a throwaway Docker command.
- `.github/workflows/ci.yml`: the backend job now passes `TEST_DB_*` and `TEST_DB_ALLOW_RESET`, and runs `node database/mark-test-db.js` before `npm --prefix backend test`. The CI service database is fresh and empty, so marking succeeds there.
- `backend/tests/db-guard.test.js` holds 5 unit tests covering the guard and the refusal path in `migrate`. They use fake clients and never touch a real database.

## 4. Verification evidence

### 4.1 Pre-flight environment checks (read-only)
- The shell had no `DB_*`, `PG*`, `DATABASE_URL`-style, `TEST_DB_*` or `NODE_ENV` variables.
- Docker was installed, but its daemon was **not running**. I did not start it.
- Windows service `postgresql-x64-18` (presumably the development server) was **Running** on `0.0.0.0:5432` as PID 11260. **I did not connect to it, stop it or change it.** It was still `Running` at the end.
- Port 55432 was free.

### 4.2 Refusals before any database connection (no server contacted)

| # | Scenario | Result |
|---|---|---|
| R1 | `node tests/run.js` with no `TEST_DB_*`. Previously this auto-loaded `backend/.env` and reset. | Refused, **exit 3**: `DB_NAME is not set explicitly`, `TEST_DB_ALLOW_RESET is not set`, `TEST_DB_PASSWORD is not set` |
| R2 | The original dangerous command `node database/migrate.js --reset`, with `backend/.env` present | Refused, **exit 1** (NODE_ENV, DB_HOST, DB_PORT, DB_NAME, TEST_DB_ALLOW_RESET) |
| R3 | Remote host `db.example.com`, name `blue_carbon_mrv_prod`, plus a `DATABASE_URL` in the shell | `DATABASE_URL` cleared to `""` by `buildTestEnv`. Refused, **exit 3**: not loopback, does not end in `_test`, production-like word |
| R4 | Valid test name but no `TEST_DB_ALLOW_RESET` | Refused, **exit 3** |
| R5 | `migrate.js --reset` with `NODE_ENV=test` and `DATABASE_URL` set | Refused, **exit 1**: `DATABASE_URL is set` |

The development `backend/.env` also fails the guard on name: its `DB_NAME` does not end in `_test`. I checked this as a boolean only; the value was not printed.

### 4.3 The throwaway isolated PostgreSQL instance
I created a fresh cluster with PostgreSQL 18's own `initdb` in the session scratchpad. This is a separate data directory, separate port and separate process from the development service:

| Property | Value |
|---|---|
| data_directory | `…/scratchpad/pg/data` (session temp directory, created by this run) |
| port / listen_addresses | `55432` / `127.0.0.1` only |
| postmaster PID | 4444 (development service: 11260 on 5432) |
| system_identifier | 7707704075780023012 (new cluster) |
| databases at creation | `blue_carbon_mrv_test, postgres, template0, template1` |
| auth | scram-sha-256 with a random password, generated to a file and passed by environment variable, never printed or written into the repo. A grep of the repo found no copy. |

### 4.4 Live-check refusals on the throwaway server
- The runner against `blue_carbon_mrv_test` **before marking** was refused, exit 3: `database is missing the disposable-test marker`.
- `mark-test-db.js` against a database `populated_test` holding 1 table was refused: `already contains 1 table(s) and is not marked`.
- `migrate.js --reset` against `populated_test`, with every static check passing, was refused **after connecting but before DROP**: marker missing. Afterwards `SELECT count(*) FROM keep_me` returned **1**, so the data survived.
- `mark-test-db.js` against the empty `blue_carbon_mrv_test` succeeded.

### 4.5 Full backend test run

**Exact command** (from `backend/`; password supplied from a scratch file):
```bash
TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=55432 TEST_DB_NAME=blue_carbon_mrv_test TEST_DB_ALLOW_RESET=blue_carbon_mrv_test TEST_DB_USER=postgres TEST_DB_PASSWORD=<throwaway> npm test
```

Runner output, isolation lines:
```
[test-db] Verified isolated test database: 127.0.0.1:55432/blue_carbon_mrv_test (PostgreSQL 18.6, marker ok, connection-string vars cleared, backend/.env not used for DB)
[migrate] Connecting to database: 127.0.0.1
[migrate] Verified disposable test database blue_carbon_mrv_test (PostgreSQL 18.6); resetting schema
```

| Metric | Value |
|---|---|
| Collected | **203** (all 26 `*.test.js` files, including the new `db-guard.test.js`) |
| Passed | **203** |
| Failed | **0** |
| Skipped / todo / cancelled | **0 / 0 / 0** |
| Exit code | **0** |
| Duration | ~334 s |

**Post-run state of the throwaway database:** `current_database=blue_carbon_mrv_test`, marker still present, 30 public tables, 11 migrations applied, 6 `@test.invalid` users. `data_directory` was still the scratchpad cluster. This confirms the suite's writes went there.

**Cleanup:** I stopped the throwaway cluster (`pg_ctl stop -m fast`) and deleted its data directory. Port 55432 is no longer listening. `postgresql-x64-18` is still `Running`.

### 4.6 The normal development configuration was not used
- The runner no longer loads `backend/.env`. `buildTestEnv` replaced all `DB_*` and `PG*` variables and pinned connection-string variables to `""`.
- Every connection in this work went to `127.0.0.1:55432`, the only port configured in any command. The development server is on 5432.
- The reset was preceded by a live identity check on the 55432 cluster, and the post-run evidence shows the data landed in the scratchpad data directory.

## 5. Final review

- `node --check` passes on all new and modified JS files.
- `git diff --check`: clean (exit 0).
- **All six pre-existing modifications are unchanged.** Their SHA-256 hashes, taken before any work, all verify OK. Their `git diff` output is byte-identical to a snapshot taken before any work. The untracked `docs/RENDER_DEPLOYMENT_DIAGNOSTIC_REPORT.md` was not touched.
- Nothing is staged. HEAD is still `9e98a1a`. No commits, pushes, deployments, Render/Supabase/Vercel calls or other external database contact.
- No secret values were printed. `backend/.env` was inspected only with its values redacted. The development DB name and host were compared as booleans only.

## 6. Changed files

| File | Change |
|---|---|
| `database/test-db-guard.js` | **New.** Static and live guard, `buildTestEnv` |
| `database/mark-test-db.js` | **New.** One-time disposable marker, refuses populated databases |
| `database/migrate.js` | Modified. Reset guarded (static before connect, live before DROP). No `.env` load on reset or under test isolation |
| `backend/tests/run.js` | Modified. No `.env` auto-load, isolated env, preflight (exit 3) |
| `backend/tests/db-guard.test.js` | **New.** 5 guard unit tests |
| `backend/tests/test-db.env.example` | **New.** Template for `backend/.env.test` |
| `.github/workflows/ci.yml` | Modified. `TEST_DB_*` settings and a marking step |
| `docs/TEST_DATABASE_SAFETY_REPORT.md` | **New.** This report |

## 7. Remaining limitations

- **Hosted CI not yet run.** The `ci.yml` change is unverified until the next push. It relies on the runner image's Node to run `mark-test-db.js` (no `psql` needed) against the fresh `postgres:16-alpine` service.
- **Loopback-only.** A Postgres in another container reached by service name (for example in docker-compose) is refused. It must be published on `127.0.0.1`. This is deliberate.
- **The marker is a human assertion.** Someone who deliberately runs `COMMENT ON DATABASE <devdb> IS 'bcmrv:disposable-test-database'` on a database named `*_test` on localhost can defeat the guard. `mark-test-db.js` itself refuses populated databases.
- **Loopback does not prove "throwaway".** A developer's local server on 127.0.0.1 can hold other databases. The guard prevents touching anything except the one marked `*_test` database, but it cannot tell whether the server itself is disposable. Use a dedicated instance as in §4.3 or the Docker command in the template.
- **`backend/src/config.js` still loads `backend/.env`.** It is one of the six pre-existing modified files, so I did not edit it. Pinning DB and connection-string keys neutralises it for the database, but non-database keys from `backend/.env` that the runner does not set (for example `REFERENCE_PASSWORD`, `SHOW_REFERENCE_ACCOUNTS`, `PORT`) can still reach test processes, as before.
- **No direct proof the development server saw no connection.** I deliberately did not query the development server or its logs, because that would itself contact it. The evidence is configuration-level (only port 55432 was ever configured) plus the post-run data location.
- **New name rules.** `migrate({ reset: true })` now rejects any name not ending in `_test`. Workflows outside the test runner that relied on resetting other databases will now fail closed.
