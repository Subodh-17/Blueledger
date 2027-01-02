// Migrations: the change and its record commit together, and two servers starting at once do not collide.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const { migrate } = require("../../database/migrate");

const DIR = path.join(__dirname, "..", "..", "database", "migrations");
const BAD = path.join(DIR, "999_test_half_finished.sql");
const schema = "migrate_test";
const pool = new Pool({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME,
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASSWORD,
  options: `-c search_path=${schema},public`,
});
const reset = () => pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);

test.after(async () => {
  fs.rmSync(BAD, { force: true });
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

test("two servers migrating at the same time apply every file exactly once", async () => {
  // the race for the bookkeeping table is short, so give it several chances
  for (let i = 0; i < 10; i++) {
    await reset();
    await Promise.all([1, 2, 3].map(() => migrate({ pool })));
  }
  await reset();
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".sql"));
  const runs = await Promise.all([migrate({ pool }), migrate({ pool })]);
  assert.deepEqual(runs.flat().sort(), files.sort());
  assert.deepEqual(await migrate({ pool }), []);
});

test("a migration that fails half way leaves nothing behind and is tried again", async () => {
  fs.writeFileSync(BAD, "BEGIN;\nCREATE TABLE half_done (id INT);\nCOMMIT;\nSELECT 1/0;\n");
  await assert.rejects(() => migrate({ pool }), /division by zero/);
  assert.equal((await pool.query("SELECT to_regclass('half_done') AS t")).rows[0].t, null);
  fs.writeFileSync(BAD, "BEGIN;\nCREATE TABLE half_done (id INT);\nCOMMIT;\n");
  assert.deepEqual(await migrate({ pool }), [path.basename(BAD)]);
});
