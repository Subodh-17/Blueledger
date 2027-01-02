// Public evidence: an outsider can recompute the anchored hash from what is published, and nothing private is published.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { keccak256, toUtf8Bytes } = require("ethers");
const { setup, projectBody, recordBody, uniquePng } = require("./helpers");
const db = require("../src/db");
const C = require("../src/services/common");
const { hashJSON, canonical } = require("../src/utils/hash");

let env, P, R;
const f = () => env.as("fieldA"),
  v = () => env.as("verifier");
const verify = async (code) => {
  const r = await env.anon.get(`/api/public/verify/${code}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const NOTE = "Met Asha Example at the northern sluice gate; plots inspected.",
  REF = "https://files.example/asha-example/scene-7";

test.before(async () => {
  env = await setup();
  const made = await env
    .as("admin")
    .post(
      "/api/projects",
      projectBody(env.orgs.a, {
        dataOrigin: "USER_ENTERED",
        climateRegion: "TROPICAL_WET",
        revegetationMethod: "PLANTED",
        latitude: 16.912345,
        longitude: 82.234567,
      })
    );
  assert.equal(made.status, 201, JSON.stringify(made.body));
  P = made.body.project;
  R = (await f().post("/api/records", recordBody(P.id, { latitude: 16.913579, longitude: 82.235791, observations: NOTE }))).body.record;
  for (const [fields, buf] of [
    [{ kind: "FIELD_PHOTO", captureDate: "2026-06-01", latitude: 16.913579, longitude: 82.235791 }, uniquePng()],
    [{ kind: "REMOTE_SENSING", externalRef: REF }, null],
  ]) {
    const up = await f().upload({ projectId: P.id, recordId: R.id, ...fields }, buf, "asha-example.png");
    assert.equal(up.status, 201, JSON.stringify(up.body));
  }
  const s = await f().post(`/api/records/${R.id}/submit`);
  assert.equal(s.status, 200, JSON.stringify(s.body));
});
test.after(async () => {
  await env.close();
});

test("the published record alone reproduces the hash on the network, and one changed measurement does not", async () => {
  const r = await verify(R.code),
    rec = r.content.record;
  assert.equal(hashJSON(rec), r.onChain.contentHash);
  assert.equal(hashJSON(rec.evidence.map((e) => e.sha256 || `ref:${e.externalRefHash}`).sort()), r.onChain.evidenceRoot);
  assert.equal(r.consistent, true);
  assert.equal(r.provenance, "USER_ENTERED");
  assert.deepEqual(rec.measurements, { survival_rate_pct: 80, avg_height_cm: 210, canopy_cover_pct: 55, water_salinity_ppt: 28 });
  assert.equal(rec.evidence.length, 2);
  assert.notEqual(hashJSON({ ...rec, measurements: { ...rec.measurements, survival_rate_pct: 81 } }), r.onChain.contentHash);
  assert.equal(r.content.recordId, C.recordChainId(await C.getRecord(db, R.id)), "names the entry to look up in the smart contract");
});

test("no exact position, note, reference, file name or personal name is published", async () => {
  const sealed = (await C.getRecord(db, R.id)).report.privateSalt;
  assert.match(sealed, /^[0-9a-f]{64}$/);
  for (const p of [`/api/public/verify/${R.code}`, "/api/public/registry", "/api/public/transactions"]) {
    const text = JSON.stringify((await env.anon.get(p)).body);
    for (const secret of ["16.9135", "82.2357", "16.9123", "82.2345", "sluice", "asha", "fieldA", "files.example", sealed])
      assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `${p} publishes ${secret}`);
  }
});

test("the sealed values are covered by the hash, and equal values are sealed differently in each record", async () => {
  const rec = await C.getRecord(db, R.id),
    ev = await C.fromPg(db, "SELECT * FROM evidence WHERE record_id=$1 ORDER BY id", [R.id]);
  for (const change of [{ latitude: "16.913580" }, { longitude: "82.235792" }, { observations: NOTE + "." }])
    assert.notEqual(C.contentHashOf(P, { ...rec, ...change }, ev), rec.content_hash);
  const swapped = ev.map((e) => (e.external_ref ? { ...e, external_ref: "another reference" } : e));
  assert.notEqual(C.contentHashOf(P, rec, swapped), rec.content_hash);
  assert.notEqual(C.evidenceRootOf(swapped, rec), rec.evidence_root);
  const other = { ...rec, report: { privateSalt: "00".repeat(32) } };
  assert.notEqual(C.recordPayload(P, other, ev).privateHash, C.recordPayload(P, rec, ev).privateHash);
});

test("evidence replaced during a revision: edits stay unpublished until resubmitted, then only the current files are listed", async () => {
  assert.equal((await v().post(`/api/records/${R.id}/start-review`)).status, 200);
  assert.equal(
    (await v().post(`/api/records/${R.id}/decision`, { decision: "NEEDS_REVISION", comments: "Replace the photograph, please." })).status,
    200
  );
  const old = (await db.query("SELECT id, sha256 FROM evidence WHERE record_id=$1 AND kind='FIELD_PHOTO'", [R.id])).rows[0];
  const form = new FormData();
  form.append("file", new Blob([uniquePng()]), "new.png");
  form.append("captureDate", "2026-06-02");
  assert.equal(
    (
      await fetch(`${env.base}/api/evidence/${old.id}/replace`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.tokens.fieldA}` },
        body: form,
      })
    ).status,
    201
  );
  const editing = await env.anon.get(`/api/public/verify/${R.code}`);
  assert.equal(editing.status, 404, "NEEDS_REVISION record must not be exposed on public verify");
  const s = await f().post(`/api/records/${R.id}/submit`);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const again = await verify(R.code),
    shas = again.content.record.evidence.map((e) => e.sha256);
  assert.equal(again.content.record.revision, 2);
  assert.equal(hashJSON(again.content.record), again.onChain.contentHash);
  assert.equal(shas.length, 2);
  assert.ok(!shas.includes(old.sha256), "the superseded file is not listed");
});

test("a measurement changed in the database is published as it now stands and no longer matches the network", async () => {
  await db.query("UPDATE monitoring_records SET measurements = jsonb_set(measurements, '{survival_rate_pct}', '99') WHERE id=$1", [R.id]);
  const r = await verify(R.code);
  assert.equal(r.consistent, false);
  assert.equal(r.content.record.measurements.survival_rate_pct, 99);
  assert.notEqual(hashJSON(r.content.record), r.onChain.contentHash);
});

test("records submitted before this format keep their hash, and are not published", async () => {
  const p = { uuid: "11111111-1111-4111-8111-111111111111" };
  const r = {
    uuid: "22222222-2222-4222-8222-222222222222",
    revision: 1,
    activity_type: "MONITORING_SURVEY",
    activity_date: "2026-06-01",
    latitude: "16.900500",
    longitude: "82.200500",
    area_ha: "40.00",
    observations: "Plots inspected.",
    measurements: { survival_rate_pct: 80 },
    report: { indicators: {} },
  };
  const e = [
    { kind: "FIELD_PHOTO", sha256: "ab".repeat(32), captured_at: "2026-06-01T00:00:00Z" },
    { kind: "REMOTE_SENSING", external_ref: "scene-1" },
  ];
  assert.equal(C.contentHashOf(p, r, e), "0x824f35e433f4649004432e7ec526cdc7cbd33d84a45e203ad5b98e918b54f244"); // values from the previous release
  assert.equal(C.evidenceRootOf(e, r), "0x2a93f14786e2b9344274ffff537ce68ebee4cd5d734b6f41f5159eea71a687b3");
  await db.query("UPDATE monitoring_records SET report = report - 'privateSalt' WHERE id=$1", [R.id]);
  const out = await verify(R.code);
  assert.equal(out.content, null);
  assert.equal(out.contentWithheld, "OLDER_FORMAT");
});

test("the browser's hash function agrees with the server's", async () => {
  const b = await esbuild.build({
    entryPoints: [path.join(__dirname, "..", "..", "frontend", "js", "keccak.js")],
    bundle: true,
    format: "cjs",
    write: false,
  });
  const m = { exports: {} };
  new Function("module", "exports", b.outputFiles[0].text)(m, m.exports);
  for (const n of [...Array(300).keys(), 1000, 5000]) {
    const s = "aé✓".repeat(n).slice(0, n);
    assert.equal(m.exports.keccak256(s), keccak256(toUtf8Bytes(s)), `length ${n}`);
  }
  const value = { b: [1, null, { z: 'ü"\n', a: 1e21 }], a: -0.5, skip: undefined };
  assert.equal(m.exports.canonical(value), canonical(value));
  assert.equal(m.exports.hashJSON(value), hashJSON(value));
});

test("DRAFT records return 404 on public verify and evidence sort uses deterministic code-unit order", async () => {
  const draft = (await f().post("/api/records", recordBody(P.id, { activityDate: "2026-07-01" }))).body.record;
  assert.equal(draft.status, "DRAFT");
  const pubDraft = await env.anon.get(`/api/public/verify/${draft.code}`);
  assert.equal(pubDraft.status, 404, "DRAFT record must not be exposed on public verify");
  const mixed = [
    { kind: "REMOTE_SENSING", external_ref: "a" },
    { kind: "REMOTE_SENSING", external_ref: "B" },
  ];
  const payload = C.recordPayload(
    P,
    { uuid: draft.uuid, revision: 1, activity_type: "MONITORING_SURVEY", activity_date: "2026-07-01", area_ha: 1, measurements: {} },
    mixed
  );
  assert.deepEqual(
    payload.evidence.map((e) => e.externalRef),
    ["B", "a"],
    "code-unit order places 'B' (66) before 'a' (97)"
  );
});
