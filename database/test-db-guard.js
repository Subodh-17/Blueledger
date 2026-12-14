// database/test-db-guard.js — fail-closed safety checks for destructive test-database operations.
//
// Anything that wipes a database (migrate.js --reset, the backend test runner) must pass BOTH:
//   1. assertTestDbConfig(env)   static checks on the connection settings, before any connection is opened
//   2. verifyLiveTestDb(client)  checks against the live server, before the first destructive statement
//
// A database only qualifies as a disposable test database when ALL of these hold:
//   - NODE_ENV is "test"
//   - no connection-string variable (DATABASE_URL / POSTGRES_URL / SUPABASE_DATABASE_URL) is set
//   - DB_HOST is a loopback address (localhost, 127.0.0.1, ::1)
//   - DB_NAME is explicit, ends in "_test" (optionally "_test_<suffix>"), and contains no production-like word
//   - DB_NAME differs from the development DB_NAME in backend/.env
//   - TEST_DB_ALLOW_RESET equals DB_NAME exactly (explicit, per-database confirmation)
//   - the live server reports current_database() == DB_NAME
//   - the live database carries the disposable-test marker comment (set once by database/mark-test-db.js)
// Any error while checking is treated as a failure. Messages never include passwords or connection strings.
const path = require("path");
const fs = require("fs");

const MARKER = "bcmrv:disposable-test-database";
const URL_VARS = ["DATABASE_URL", "POSTGRES_URL", "SUPABASE_DATABASE_URL"];
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const NAME_RE = /^[a-z0-9_]+_test(_[a-z0-9]+)?$/;
const FORBIDDEN_RE = /(prod|production|live|staging|stage|master|primary|backup|replica|real)/i;
const BACKEND = path.join(__dirname, "..", "backend");

class UnsafeTestDatabaseError extends Error {
  constructor(problems) {
    super(`Refusing destructive operation: database is not a verified isolated test database.\n  - ${problems.join("\n  - ")}`);
    this.name = "UnsafeTestDatabaseError";
    this.problems = problems;
  }
}

// DB_NAME from the normal development backend/.env, parsed without touching process.env. Never logged.
function devDbName() {
  try {
    const p = path.join(BACKEND, ".env");
    if (!fs.existsSync(p)) return null;
    const dotenv = require(require.resolve("dotenv", { paths: [BACKEND] }));
    return dotenv.parse(fs.readFileSync(p)).DB_NAME || null;
  } catch { return null; }
}

function checkTestDbConfig(env = process.env) {
  const problems = [];
  if (env.NODE_ENV !== "test") problems.push(`NODE_ENV must be "test" (is ${JSON.stringify(env.NODE_ENV || "")})`);
  for (const k of URL_VARS) if (env[k]) problems.push(`${k} is set; connection-string targets are never reset by tests`);
  const host = (env.DB_HOST || "").trim().toLowerCase();
  if (!host) problems.push("DB_HOST is not set explicitly");
  else if (!LOOPBACK.has(host)) problems.push(`DB_HOST ${JSON.stringify(host)} is not a loopback address`);
  if (!/^\d+$/.test(String(env.DB_PORT || ""))) problems.push("DB_PORT is not set to a number");
  const name = env.DB_NAME || "";
  if (!name) problems.push("DB_NAME is not set explicitly");
  else {
    if (!NAME_RE.test(name)) problems.push(`DB_NAME ${JSON.stringify(name)} must be lowercase and end in "_test" (or "_test_<suffix>")`);
    if (FORBIDDEN_RE.test(name)) problems.push(`DB_NAME ${JSON.stringify(name)} contains a production-like word`);
    const dev = devDbName();
    if (dev && dev === name) problems.push("DB_NAME equals the development database name configured in backend/.env");
  }
  if (!env.TEST_DB_ALLOW_RESET) problems.push("TEST_DB_ALLOW_RESET is not set (set it to the exact test database name to confirm it may be wiped)");
  else if (env.TEST_DB_ALLOW_RESET !== name) problems.push("TEST_DB_ALLOW_RESET does not match DB_NAME");
  return { ok: problems.length === 0, problems, target: { host, port: env.DB_PORT, database: name, user: env.DB_USER } };
}

function assertTestDbConfig(env = process.env) {
  const r = checkTestDbConfig(env);
  if (!r.ok) throw new UnsafeTestDatabaseError(r.problems);
  return r.target;
}

// `client` is a pg Pool or Client already configured from the checked env.
async function verifyLiveTestDb(client, expectedName, { requireMarker = true } = {}) {
  let row;
  try {
    ({ rows: [row] } = await client.query(
      `SELECT current_database() AS db, inet_server_port() AS port, current_setting('server_version') AS version,
              shobj_description(d.oid, 'pg_database') AS marker
         FROM pg_database d WHERE d.datname = current_database()`));
  } catch (e) {
    throw new UnsafeTestDatabaseError([`could not verify database identity (${e.code || e.message})`]);
  }
  const problems = [];
  if (!row) problems.push("could not read database identity");
  else {
    if (row.db !== expectedName) problems.push(`connected database ${JSON.stringify(row.db)} is not the expected ${JSON.stringify(expectedName)}`);
    if (requireMarker && row.marker !== MARKER) problems.push(`database is missing the disposable-test marker (run: node database/mark-test-db.js)`);
  }
  if (problems.length) throw new UnsafeTestDatabaseError(problems);
  return { database: row.db, serverPort: row.port, serverVersion: row.version, marker: row.marker };
}

// Builds the env for test processes from TEST_DB_* settings only (process env first, then backend/.env.test).
// Every DB_* and connection-string variable inherited from the shell is replaced, and connection-string
// variables are pinned to "" so backend/src/config.js's dotenv load of backend/.env cannot fill them in.
function buildTestEnv(base = process.env) {
  const fileVals = {};
  const p = path.join(BACKEND, ".env.test");
  if (fs.existsSync(p)) {
    const dotenv = require(require.resolve("dotenv", { paths: [BACKEND] }));
    for (const [k, v] of Object.entries(dotenv.parse(fs.readFileSync(p)))) if (k.startsWith("TEST_DB_")) fileVals[k] = v;
  }
  const pick = (k) => (base[k] !== undefined && base[k] !== "" ? base[k] : fileVals[k]);
  const env = { ...base };
  for (const k of Object.keys(env)) if (/^(DB_|PG)/.test(k)) delete env[k];
  for (const k of URL_VARS) env[k] = "";
  Object.assign(env, {
    NODE_ENV: "test",
    BCMRV_TEST_ISOLATION: "1",
    DB_HOST: pick("TEST_DB_HOST") || "127.0.0.1",
    DB_PORT: pick("TEST_DB_PORT") || "5432",
    DB_NAME: pick("TEST_DB_NAME") || "",
    DB_USER: pick("TEST_DB_USER") || "postgres",
    DB_PASSWORD: pick("TEST_DB_PASSWORD") || "",
    DB_SSL: "",
    TEST_DB_ALLOW_RESET: pick("TEST_DB_ALLOW_RESET") || "",
  });
  return env;
}

function pgConfig(env) {
  return { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, user: env.DB_USER, password: env.DB_PASSWORD, connectionTimeoutMillis: 5000 };
}

module.exports = { MARKER, UnsafeTestDatabaseError, checkTestDbConfig, assertTestDbConfig, verifyLiveTestDb, buildTestEnv, pgConfig };
