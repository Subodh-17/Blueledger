// Concurrency benchmark and double-spend check (not part of `npm test`). Run against the isolated test stack:
//   node tests/run.js tests/bench/concurrency.bench.js
// Prints latency/throughput per endpoint at 1, 2, 4 and 8 concurrent clients, then fires 8 simultaneous transfers at a holder
// whose balance covers only some of them and asserts that exactly that many succeed and the registry still matches the chain.
const test = require("node:test");
const assert = require("node:assert/strict");
const { setup, projectBody, recordBody } = require("../helpers");
const cfg = require("../../src/config");
const db = require("../../src/db");
const consistency = require("../../src/services/consistency");

cfg.rateLimit.max = 1e6; cfg.rateLimit.authMax = 1e6;
let env, credit;
const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

test.before(async () => {
  env = await setup();
  const a = env.as("admin"), f = env.as("fieldA"), v = env.as("verifier");
  const P = (await a.post("/api/projects", projectBody(env.orgs.a))).body.project;
  for (let i = 0; i < 20; i++) await f.post("/api/records", recordBody(P.id, { activityDate: `2026-0${1 + (i % 9)}-1${i % 9}` })); // drafts give the list endpoints rows to page through
  const rec = (await f.post("/api/records", recordBody(P.id))).body.record;
  await f.upload({ projectId: P.id, recordId: rec.id, kind: "FIELD_PHOTO", captureDate: "2026-06-01" });
  await f.post(`/api/records/${rec.id}/submit`); await v.post(`/api/records/${rec.id}/start-review`);
  for (const e of (await v.get(`/api/evidence?recordId=${rec.id}`)).body.evidence) await v.post(`/api/evidence/${e.id}/review`, { decision: "VERIFIED" });
  await v.post(`/api/records/${rec.id}/decision`, { decision: "VERIFIED", comments: "Evidence and measurements are consistent." });
  const calc = (await v.post(`/api/records/${rec.id}/carbon-estimate`)).body.calculation;
  await a.post(`/api/carbon/calculations/${calc.id}/approve`, { decision: "APPROVED", notes: "Approved for issuance." });
  credit = (await a.post(`/api/carbon/calculations/${calc.id}/issue`)).body.credit;
  assert.ok(credit, "a credit batch was issued for the benchmark");
});
test.after(async () => { await env.close(); });

test("read latency at 1, 2, 4 and 8 concurrent clients", async () => {
  const f = env.as("fieldA"), a = env.as("admin");
  const endpoints = [["GET /api/projects", () => f.get("/api/projects")], ["GET /api/records", () => f.get("/api/records")], ["GET /api/credits", () => f.get("/api/credits")],
    ["GET /api/overview (admin)", () => a.get("/api/overview")], ["GET /api/public/registry", () => env.anon.get("/api/public/registry")]];
  const perClient = 25, out = [];
  for (const [name, call] of endpoints) {
    for (const c of [1, 2, 4, 8]) {
      const lat = []; let errors = 0, maxWaiting = 0;
      const sampler = setInterval(() => { maxWaiting = Math.max(maxWaiting, db.pool.waitingCount); }, 2);
      const t0 = process.hrtime.bigint();
      await Promise.all(Array.from({ length: c }, async () => {
        for (let i = 0; i < perClient; i++) { const s = process.hrtime.bigint(); const r = await call(); lat.push(Number(process.hrtime.bigint() - s) / 1e6); if (r.status !== 200) errors++; }
      }));
      clearInterval(sampler);
      const secs = Number(process.hrtime.bigint() - t0) / 1e9; lat.sort((x, y) => x - y);
      out.push({ endpoint: name, clients: c, requests: lat.length, p50ms: +pct(lat, 50).toFixed(1), p95ms: +pct(lat, 95).toFixed(1), maxms: +lat.at(-1).toFixed(1), reqPerSec: +(lat.length / secs).toFixed(0), errors, poolMaxWaiting: maxWaiting });
    }
  }
  console.log("BENCH_READS " + JSON.stringify(out));
  assert.ok(out.every((r) => r.errors === 0), "no request failed under concurrency");
});

test("8 simultaneous transfers against a balance that covers only some: no double spend, registry matches chain", async () => {
  const before = (await db.query("SELECT balance::int b FROM credit_balances WHERE credit_id=$1 AND org_id=$2", [credit.id, env.orgs.a])).rows[0].b;
  const each = Math.max(1, Math.floor(before / 3)), expectOk = Math.floor(before / each);
  const t0 = Date.now();
  const res = await Promise.all(Array.from({ length: 8 }, () => env.as("fieldA").post(`/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: each })));
  const ms = Date.now() - t0, codes = res.map((r) => r.status);
  const ok = codes.filter((s) => s === 201).length;
  const after = (await db.query("SELECT balance::int b FROM credit_balances WHERE credit_id=$1 AND org_id=$2", [credit.id, env.orgs.a])).rows[0].b;
  const chk = await consistency.check();
  console.log("BENCH_SPEND " + JSON.stringify({ balanceBefore: before, perTransfer: each, attempts: 8, succeeded: ok, statuses: codes, balanceAfter: after, wallMs: ms, consistent: chk.ok }));
  assert.equal(ok, Math.min(8, expectOk), "exactly as many transfers succeed as the balance covers");
  assert.ok(codes.every((s) => s === 201 || s === 409), `losers are refused with 409, not errors: ${codes}`);
  assert.equal(after, before - ok * each, "the balance dropped by exactly the successful transfers");
  assert.equal(chk.ok, true, JSON.stringify(chk.mismatches));
});
