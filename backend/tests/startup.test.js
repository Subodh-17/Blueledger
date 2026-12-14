// The real server entry point starts, connects to the chain and serves the API and the UI.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");

test("backend process starts, reports health and chain status, and serves the frontend", async () => {
  const port = 30000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "index.js")], { env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  try {
    let ok = false;
    for (let i = 0; i < 40 && !ok; i++) { try { ok = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 250)); } }
    assert.ok(ok, "server did not become healthy");
    const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
    assert.equal(readyRes.status, 200, "readiness endpoint reports 200 when database is connected");
    const readyBody = await readyRes.json();
    assert.equal(readyBody.status, "ready");
    assert.equal(readyBody.database, "connected");
    const st = await (await fetch(`http://127.0.0.1:${port}/api/chain/status`)).json();
    assert.equal(st.ready, true);
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Blue Carbon Registry/);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/projects`)).status, 401);
  } finally { child.kill(); }
});

test("server handles missing blockchain deployment file gracefully without crashing", async () => {
  const port = 30000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "index.js")], {
    env: { ...process.env, PORT: String(port), DEPLOYMENT_FILE: path.join(__dirname, "nonexistent-deployment.json") },
    stdio: "ignore",
  });
  try {
    let ok = false;
    for (let i = 0; i < 40 && !ok; i++) {
      try { ok = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
    assert.ok(ok, "server starts and responds to /health even without blockchain deployment");
    const st = await (await fetch(`http://127.0.0.1:${port}/api/chain/status`)).json();
    assert.equal(st.ready, false, "chain status is truthfully not ready");
    assert.match(st.error, /Deployment file not found/);
  } finally {
    child.kill();
  }
});

test("production configuration validation enforces security invariants", () => {
  const cfgPath = path.join(__dirname, "..", "src", "config.js");
  const origEnv = { ...process.env };
  try {
    // Test CORS wildcard rejection in production
    assert.throws(() => {
      delete require.cache[require.resolve(cfgPath)];
      process.env.NODE_ENV = "production";
      process.env.CORS_ORIGINS = "https://example.com,*";
      process.env.JWT_SECRET = "abcdefghijklmnopqrstuvwxyz0123456789";
      require(cfgPath);
    }, /CORS_ORIGINS must list explicit origins in production/);

    // Test short JWT secret rejection in production
    assert.throws(() => {
      delete require.cache[require.resolve(cfgPath)];
      process.env.NODE_ENV = "production";
      process.env.CORS_ORIGINS = "https://example.com";
      process.env.JWT_SECRET = "short-secret";
      require(cfgPath);
    }, /JWT_SECRET must be at least 32 characters in production/);
  } finally {
    process.env = origEnv;
    delete require.cache[require.resolve(cfgPath)];
  }
});
