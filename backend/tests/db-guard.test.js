// backend/tests/db-guard.test.js — the destructive test-database guard refuses anything that is not a
// verified, isolated, explicitly confirmed test database. No real database is touched here.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
process.env.BCMRV_TEST_ISOLATION = "1"; // never let migrate.js load backend/.env in this process
const guard = require(path.join(__dirname, "..", "..", "database", "test-db-guard"));
const { migrate } = require(path.join(__dirname, "..", "..", "database", "migrate"));

const good = { NODE_ENV: "test", DB_HOST: "127.0.0.1", DB_PORT: "55432", DB_NAME: "blue_carbon_mrv_test", DB_USER: "postgres", TEST_DB_ALLOW_RESET: "blue_carbon_mrv_test" };
const problems = (over) => guard.checkTestDbConfig({ ...good, ...over }).problems.join("\n");

test("a loopback, *_test, explicitly confirmed target passes the static check", () => {
  assert.equal(guard.checkTestDbConfig(good).ok, true);
  assert.equal(guard.checkTestDbConfig({ ...good, DB_NAME: "bcmrv_test_ci", TEST_DB_ALLOW_RESET: "bcmrv_test_ci" }).ok, true);
});

test("production-like, remote, URL-based or unconfirmed targets are refused", () => {
  assert.match(problems({ NODE_ENV: "development" }), /NODE_ENV/);
  assert.match(problems({ NODE_ENV: "production" }), /NODE_ENV/);
  assert.match(problems({ DATABASE_URL: "postgres://u:p@db.example.com/x" }), /DATABASE_URL is set/);
  assert.match(problems({ SUPABASE_DATABASE_URL: "postgres://x" }), /SUPABASE_DATABASE_URL is set/);
  assert.match(problems({ DB_HOST: "db.example.com" }), /not a loopback/);
  assert.match(problems({ DB_HOST: "" }), /DB_HOST is not set/);
  assert.match(problems({ DB_NAME: "blue_carbon_mrv", TEST_DB_ALLOW_RESET: "blue_carbon_mrv" }), /must be lowercase and end in "_test"/);
  assert.match(problems({ DB_NAME: "prod_test", TEST_DB_ALLOW_RESET: "prod_test" }), /production-like/);
  assert.match(problems({ DB_NAME: "postgres", TEST_DB_ALLOW_RESET: "postgres" }), /end in "_test"/);
  assert.match(problems({ TEST_DB_ALLOW_RESET: "" }), /TEST_DB_ALLOW_RESET is not set/);
  assert.match(problems({ TEST_DB_ALLOW_RESET: "other_test" }), /does not match/);
  assert.throws(() => guard.assertTestDbConfig({}), guard.UnsafeTestDatabaseError);
});

test("buildTestEnv ignores inherited DB_* and connection strings and pins them empty", () => {
  const env = guard.buildTestEnv({ NODE_ENV: "development", DB_HOST: "dev.example.com", DB_NAME: "blue_carbon_mrv", DB_PASSWORD: "dev-secret",
    PGPASSWORD: "x", DATABASE_URL: "postgres://u:p@prod/x", TEST_DB_NAME: "t_test", TEST_DB_PASSWORD: "tp", TEST_DB_ALLOW_RESET: "t_test" });
  assert.equal(env.NODE_ENV, "test");
  assert.equal(env.DB_HOST, "127.0.0.1");
  assert.equal(env.DB_NAME, "t_test");
  assert.equal(env.DB_PASSWORD, "tp");
  assert.equal(env.DATABASE_URL, "");
  assert.equal(env.POSTGRES_URL, "");
  assert.equal(env.SUPABASE_DATABASE_URL, "");
  assert.equal(env.PGPASSWORD, undefined);
});

test("live verification fails closed on wrong database, missing marker or query error", async () => {
  const fake = (row) => ({ query: async () => ({ rows: row ? [row] : [] }) });
  const ok = { db: "x_test", port: 5432, version: "16", marker: guard.MARKER };
  assert.equal((await guard.verifyLiveTestDb(fake(ok), "x_test")).database, "x_test");
  await assert.rejects(guard.verifyLiveTestDb(fake({ ...ok, db: "blue_carbon_mrv" }), "x_test"), /is not the expected/);
  await assert.rejects(guard.verifyLiveTestDb(fake({ ...ok, marker: null }), "x_test"), /missing the disposable-test marker/);
  await assert.rejects(guard.verifyLiveTestDb(fake(null), "x_test"), /could not read database identity/);
  await assert.rejects(guard.verifyLiveTestDb({ query: async () => { throw Object.assign(new Error("boom"), { code: "ECONNREFUSED" }); } }, "x_test"), /could not verify/);
});

test("migrate --reset never issues DROP SCHEMA against an unverified database", async () => {
  const saved = { ...process.env };
  const seen = [];
  const pool = { query: async (sql) => { seen.push(sql); return { rows: [{ db: "blue_carbon_mrv_test", marker: null, version: "16" }] }; } };
  try {
    Object.assign(process.env, good, { NODE_ENV: "development" });
    await assert.rejects(migrate({ reset: true, pool }), guard.UnsafeTestDatabaseError);
    assert.equal(seen.length, 0, "static refusal happens before any query");
    Object.assign(process.env, good); // static check passes, but the live database is not marked
    await assert.rejects(migrate({ reset: true, pool }), /missing the disposable-test marker/);
    assert.ok(!seen.some((q) => /DROP SCHEMA/i.test(q)), "no DROP SCHEMA was sent");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
