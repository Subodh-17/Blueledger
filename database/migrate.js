// database/migrate.js
// Applies every SQL file in database/migrations in filename order, once each.
// Usage: node database/migrate.js            (uses backend/.env or process env)
//        node database/migrate.js --reset    (DROP SCHEMA public CASCADE first; refuses in production)
const path = require("path");
const fs = require("fs");
const BACKEND = path.join(__dirname, "..", "backend");
const req = (m) => require(require.resolve(m, { paths: [BACKEND] }));
req("dotenv").config({ path: path.join(BACKEND, ".env") });
const { Pool } = req("pg");
const { buildPgConnectionConfig } = require(path.join(BACKEND, "src", "db", "tls"));

async function migrate({ reset = false, pool: given } = {}) {
  const pgCfg = buildPgConnectionConfig(process.env);
  if (process.env.NODE_ENV === "production" && !pgCfg.connectionString && !process.env.DB_HOST) {
    throw new Error("DATABASE_URL is not set in production. Please configure your Neon PostgreSQL connection string in the service environment variables.");
  }
  console.log(`[migrate] Connecting to database: ${pgCfg.target}`);
  const pool = given || new Pool(
    pgCfg.connectionString
      ? {
          connectionString: pgCfg.connectionString,
          ssl: pgCfg.ssl,
          ...(pgCfg.enableChannelBinding ? { enableChannelBinding: true } : {}),
          connectionTimeoutMillis: 10000,
        }
      : {
          host: pgCfg.host,
          port: pgCfg.port,
          database: pgCfg.database,
          user: pgCfg.user,
          password: pgCfg.password,
          ssl: pgCfg.ssl,
        }
  );
  try {
    if (reset) {
      if (process.env.NODE_ENV === "production") throw new Error("Refusing to reset a production database");
      await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    }
    await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())`);
    const dir = path.join(__dirname, "migrations");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const applied = [];
    for (const f of files) {
      const { rows } = await pool.query("SELECT 1 FROM schema_migrations WHERE filename=$1", [f]);
      if (rows.length) continue;
      const client = await pool.connect();
      try {
        await client.query(fs.readFileSync(path.join(dir, f), "utf8"));
        await client.query("INSERT INTO schema_migrations(filename) VALUES ($1)", [f]);
        applied.push(f);
      } finally { client.release(); }
    }
    return applied;
  } finally {
    if (!given) await pool.end();
  }
}

module.exports = { migrate };

if (require.main === module) {
  migrate({ reset: process.argv.includes("--reset") })
    .then((a) => { console.log(a.length ? `Applied: ${a.join(", ")}` : "Database already up to date"); process.exit(0); })
    .catch((e) => { console.error("Migration failed:", e.message); process.exit(1); });
}
