// database/mark-test-db.js — one-time step that labels a freshly created, EMPTY local database as disposable,
// so the backend test runner (and migrate.js --reset) will agree to wipe it.
//
// Usage (settings come from TEST_DB_* in the environment or backend/.env.test — never from backend/.env):
//   TEST_DB_NAME=blue_carbon_mrv_test TEST_DB_ALLOW_RESET=blue_carbon_mrv_test TEST_DB_PASSWORD=... node database/mark-test-db.js
//
// Refuses unless the static guard passes, the server confirms the database name, and the database is
// either already marked or contains no tables in the public schema. It never drops or alters data.
const path = require("path");
const guard = require("./test-db-guard");
const { Client } = require(require.resolve("pg", { paths: [path.join(__dirname, "..", "backend")] }));

(async () => {
  const env = guard.buildTestEnv();
  const target = guard.assertTestDbConfig(env);
  if (!env.DB_PASSWORD) throw new Error("TEST_DB_PASSWORD is not set");
  const client = new Client(guard.pgConfig(env));
  await client.connect();
  try {
    const id = await guard.verifyLiveTestDb(client, target.database, { requireMarker: false });
    if (id.marker === guard.MARKER) { console.log(`[mark-test-db] ${id.database} is already marked as a disposable test database`); return; }
    const { rows: [{ n }] } = await client.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
    if (n > 0) throw new guard.UnsafeTestDatabaseError([`${id.database} already contains ${n} table(s) and is not marked; only an empty, freshly created database can be marked`]);
    await client.query(`COMMENT ON DATABASE ${client.escapeIdentifier(id.database)} IS ${client.escapeLiteral(guard.MARKER)}`);
    console.log(`[mark-test-db] Marked ${id.database} on ${target.host}:${target.port} as a disposable test database`);
  } finally { await client.end(); }
})().catch((e) => { console.error(e.message); process.exit(1); });
