// backend/tests/health-live.test.js — verifies GET /health/live is DB-free, RPC-free, minimal, and preserves /health.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const db = require("../src/db");
const app = require("../src/app");

function request(server, path) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
  });
}

test("GET /health/live returns 200 {status:'ok'} with zero DB or RPC access and no sensitive fields", async () => {
  const origQuery = db.query;
  const origFetch = global.fetch;
  let dbCalls = 0;
  let fetchCalls = 0;
  db.query = async () => {
    dbCalls++;
    throw new Error("DB must not be called by /health/live");
  };
  global.fetch = async () => {
    fetchCalls++;
    throw new Error("RPC must not be called by /health/live");
  };
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const res = await request(server, "/health/live");
    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"]), /application\/json/);
    const json = JSON.parse(res.body);
    assert.deepEqual(json, { status: "ok" });
    assert.equal(dbCalls, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    server.close();
    db.query = origQuery;
    global.fetch = origFetch;
  }
});

test("existing GET /health preserves 200 when DB answers and 503 when DB is unavailable", async () => {
  const origQuery = db.query;
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    db.query = async () => ({ rows: [{ "?column?": 1 }] });
    const ok = await request(server, "/health");
    assert.equal(ok.status, 200);
    const okJson = JSON.parse(ok.body);
    assert.equal(okJson.status, "ok");
    assert.equal(okJson.database, "connected");
    assert.ok(typeof okJson.ts === "string");

    db.query = async () => {
      throw new Error("db down");
    };
    const fail = await request(server, "/health");
    assert.equal(fail.status, 503);
    const failJson = JSON.parse(fail.body);
    assert.equal(failJson.status, "degraded");
    assert.equal(failJson.database, "unavailable");
    assert.doesNotMatch(fail.body, /db down/);
  } finally {
    server.close();
    db.query = origQuery;
  }
});
