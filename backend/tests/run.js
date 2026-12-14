// backend/tests/run.js — end-to-end test runner.
// Starts a local Hardhat node, deploys the contract, RESETS a dedicated test database and runs node:test.
//
// Database settings come ONLY from TEST_DB_* variables (process env, then the optional, git-ignored
// backend/.env.test). The normal backend/.env is never loaded for the database target, and every inherited
// DB_* / DATABASE_URL-style variable is replaced. Before anything is wiped the target must pass
// database/test-db-guard.js: loopback host, name ending in "_test", TEST_DB_ALLOW_RESET == TEST_DB_NAME,
// and a live check that the server-side database carries the disposable-test marker
// (set once with: node database/mark-test-db.js). See backend/tests/test-db.env.example.
const { spawn, spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");

const ROOT = path.join(__dirname, "..", "..");
const isWin = process.platform === "win32";
const guard = require(path.join(ROOT, "database", "test-db-guard"));

const PORT = process.env.TEST_CHAIN_PORT || "18545";
const RPC = `http://127.0.0.1:${PORT}`;
const env = {
  ...guard.buildTestEnv(process.env), JWT_SECRET: "test-secret-not-for-production", BCRYPT_ROUNDS: "4",
  ETH_RPC_URL: RPC, CHAIN_MODE: "local", IPFS_PROVIDER: "none",
};

// Static + live verification of the database target. Exits before Hardhat, migrations or tests run.
async function preflight() {
  const r = guard.checkTestDbConfig(env);
  if (!env.DB_PASSWORD) r.problems.push("TEST_DB_PASSWORD is not set");
  if (r.problems.length) throw new guard.UnsafeTestDatabaseError(r.problems);
  const { Client } = require(path.join(ROOT, "backend", "node_modules", "pg"));
  const client = new Client(guard.pgConfig(env));
  try {
    await client.connect();
  } catch (e) {
    throw new guard.UnsafeTestDatabaseError([`could not connect to ${r.target.host}:${r.target.port}/${r.target.database} to verify it (${e.code || e.message})`]);
  }
  try {
    const id = await guard.verifyLiveTestDb(client, r.target.database);
    console.log(`[test-db] Verified isolated test database: ${r.target.host}:${r.target.port}/${id.database} ` +
      `(PostgreSQL ${id.serverVersion}, marker ok, connection-string vars cleared, backend/.env not used for DB)`);
  } finally { await client.end().catch(() => {}); }
}

async function waitRpc() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Hardhat node did not start");
}

(async () => {
  try { await preflight(); } catch (e) { console.error(e.message); process.exit(3); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bcmrv-test-"));
  Object.assign(env, { DEPLOYMENT_FILE: path.join(tmp, "deployment.json"), UPLOAD_DIR: path.join(tmp, "uploads") });
  const argsOnly = process.argv.slice(2);
  const node = spawn("npx", ["hardhat", "node", "--port", PORT], { cwd: path.join(ROOT, "blockchain"), env, stdio: "ignore", shell: isWin });
  let code = 1;
  try {
    await waitRpc();
    let r = spawnSync("npx", ["hardhat", "run", "scripts/deploy.js", "--network", "localhost"], { cwd: path.join(ROOT, "blockchain"), env, stdio: "inherit", shell: isWin });
    if (r.status) throw new Error("deploy failed");
    r = spawnSync("node", [path.join(ROOT, "database", "migrate.js"), "--reset"], { env, stdio: "inherit" });
    if (r.status) throw new Error("migration failed");
    const files = argsOnly.length ? argsOnly : fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.js")).map((f) => path.join(__dirname, f));
    r = spawnSync("node", ["--test", "--test-concurrency=1", ...files], { env, stdio: "inherit" });
    code = r.status ?? 1;
  } catch (e) { console.error(e.message); }
  finally { node.kill(); fs.rmSync(tmp, { recursive: true, force: true }); }
  process.exit(code);
})();
