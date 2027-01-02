// Adversarial regression suite for PR #7 ledger-chain integrity remediation.
// Covers all 12 required cases: late-mined tx + FAILED key isolation, concurrent idempotency/balances,
// probe strictness (CREDIT_CANCEL, CREDIT_FREEZE, CREDIT_ISSUE, CREDIT_TRANSFER, CREDIT_RETIRE),
// CHAIN_CONFIRMATIONS (1, 2, 3) & reorg, attempt fencing, DB failures, non-op_ref workflow recovery, and /cancel idempotency.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { setup, projectBody, recordBody } = require("./helpers");
const cfg = require("../src/config");
const chain = require("../src/services/chain");
const ops = require("../src/services/chainOps");
const consistency = require("../src/services/consistency");
const db = require("../src/db");
const { bytes32Id } = require("../src/utils/hash");

cfg.rateLimit.max = 1e6;
cfg.rateLimit.authMax = 1e6;
cfg.scan.policy = "off";
cfg.ipfs.provider = "none";

let env, P, credit, rec32;
const key = () => "li-" + crypto.randomUUID();
const opOf = async (k) =>
  (await db.query("SELECT * FROM chain_operations WHERE idempotency_key LIKE $1 ORDER BY id DESC LIMIT 1", [`%:${k}`])).rows[0];
const bal = async (orgId, cid = credit.id) =>
  Number(
    (await db.query("SELECT COALESCE(SUM(balance),0)::float b FROM credit_balances WHERE credit_id=$1 AND org_id=$2", [cid, orgId])).rows[0]
      .b
  );
const onChain = (wallet, r32 = rec32) => chain.batchBalance(r32, wallet);

async function reqWithKey(who, p, body, idemKey) {
  const headers = { authorization: `Bearer ${env.tokens[who]}`, "content-type": "application/json" };
  if (idemKey !== undefined) headers["idempotency-key"] = idemKey;
  const res = await fetch(`${env.base}${p}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function createCreditBatch(tag) {
  const a = env.as("admin"),
    f = env.as("fieldA"),
    v = env.as("verifier");
  const proj = (await a.post("/api/projects", projectBody(env.orgs.a, { name: `Ledger Integrity ${tag}` }))).body.project;
  const r = (await f.post("/api/records", recordBody(proj.id, { activityDate: "2026-06-05" }))).body.record;
  await f.upload({ projectId: proj.id, recordId: r.id, kind: "FIELD_PHOTO", captureDate: "2026-06-05" });
  await f.post(`/api/records/${r.id}/submit`);
  await v.post(`/api/records/${r.id}/start-review`);
  for (const e of (await v.get(`/api/evidence?recordId=${r.id}`)).body.evidence) {
    await v.post(`/api/evidence/${e.id}/review`, { decision: "VERIFIED" });
  }
  await v.post(`/api/records/${r.id}/decision`, { decision: "VERIFIED", comments: "Evidence and measurements verified." });
  const calc = (await v.post(`/api/records/${r.id}/carbon-estimate`)).body.calculation;
  await a.post(`/api/carbon/calculations/${calc.id}/approve`, { decision: "APPROVED", notes: "Approved for ledger tests." });
  const cred = (await a.post(`/api/carbon/calculations/${calc.id}/issue`)).body.credit;
  return { proj, r, calc, cred, r32: bytes32Id("record", r.uuid) };
}

test.before(async () => {
  env = await setup();
  const res = await createCreditBatch("base");
  P = res.proj;
  credit = res.cred;
  rec32 = res.r32;
});

test.afterEach(() => {
  ops.testHooks.fault = null;
  ops.testHooks.failFinalizeOnce = false;
});
test.after(async () => {
  await env.close();
});

test("Case 1: pending tx -> dropped/failed resubmission -> late mining is prevented or reconciled cleanly without reservation leak", async () => {
  const k = key();
  const cA0 = await onChain(env.accounts[4]),
    cB0 = await onChain(env.accounts[6]);
  const dA0 = await bal(env.orgs.a),
    dB0 = await bal(env.orgs.buyer);
  const savedTimeout = cfg.txConfirmTimeoutMs,
    savedGrace = cfg.chain.dropGraceMs;
  const origReceiptFor = chain.receiptFor.bind(chain);

  cfg.txConfirmTimeoutMs = 150;
  cfg.chain.dropGraceMs = 0;
  await env.provider.send("evm_setAutomine", [false]);
  try {
    const r1 = await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 5 }, k);
    assert.equal(r1.status, 503);
    const op1 = await opOf(k);
    assert.equal(op1.status, "SUBMITTED");

    let hideOnce = true;
    chain.receiptFor = async (h) => {
      if (hideOnce && h === op1.tx_hash) {
        hideOnce = false;
        return { status: "UNKNOWN", txHash: h };
      }
      return origReceiptFor(h);
    };

    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op1.id]);
    const rec1 = await ops.reconcile();
    const afterReconcile = await opOf(k);
    // Under hardening, tx1 still pending in mempool keeps op SUBMITTED or preserves ACTIVE reservation (never released!)
    assert.notEqual(afterReconcile.status, "COMPLETED");
    const resRow = (await db.query("SELECT status FROM credit_reservations WHERE op_id=$1", [op1.id])).rows[0];
    assert.equal(resRow.status, "ACTIVE", "reservation must stay ACTIVE while tx1 is unresolved");

    // Late mine tx1!
    await env.provider.send("evm_mine", []);
    await env.provider.send("evm_setAutomine", [true]);
    chain.receiptFor = origReceiptFor;
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op1.id]);
    const rec2 = await ops.reconcile();
    assert.ok(rec2.completed >= 1 || (await opOf(k)).status === "COMPLETED");

    const done = await opOf(k);
    assert.equal(done.status, "COMPLETED");
    assert.equal(await onChain(env.accounts[4]), cA0 - 5);
    assert.equal(await onChain(env.accounts[6]), cB0 + 5);
    assert.equal(await bal(env.orgs.a), dA0 - 5);
    assert.equal(await bal(env.orgs.buyer), dB0 + 5);
    assert.equal((await consistency.check()).ok, true);
    void rec1;
  } finally {
    await env.provider.send("evm_setAutomine", [true]).catch(() => {});
    chain.receiptFor = origReceiptFor;
    cfg.txConfirmTimeoutMs = savedTimeout;
    cfg.chain.dropGraceMs = savedGrace;
  }
});

test("Case 1b: genuine FAILED op_ref row with late-mined tx is caught by consistency.check (FAILED_WITH_CHAIN_EFFECT) and reconciled by reconcile()", async () => {
  const k = key();
  const ref = ethers.id(`transfer:${credit.id}:${env.users.fieldA}:${k}`);
  const dA0 = await bal(env.orgs.a),
    dB0 = await bal(env.orgs.buyer);

  ops.testHooks.fault = { point: "before_submit", times: 1 };
  const r1 = await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 2 }, k);
  assert.equal(r1.status, 500);
  ops.testHooks.fault = null;
  const op = await opOf(k);

  // Force op into FAILED with SUBMITTED event (simulating post-revert late-mining)
  await db.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'SUBMITTED',$2)", [
    op.id,
    JSON.stringify({ txHash: "0x" + "11".repeat(32) }),
  ]);
  await db.query("UPDATE chain_operations SET status='FAILED', locked_until=NULL, last_error='simulated revert' WHERE id=$1", [op.id]);
  await db.query("UPDATE credit_reservations SET status='RELEASED' WHERE op_id=$1", [op.id]);

  // Late tx1 mines on-chain
  const signerA = await env.provider.getSigner(env.accounts[4]);
  const c = new ethers.Contract(chain.address, chain.abi, signerA);
  await (await c.transfer(rec32, env.accounts[6], 2, ref)).wait();

  const rep = await consistency.check();
  assert.equal(rep.ok, false);
  assert.ok(
    rep.mismatches.some((m) => m.type === "FAILED_WITH_CHAIN_EFFECT" && m.operation === Number(op.id)),
    JSON.stringify(rep.mismatches)
  );
  assert.equal(
    rep.mismatches.some((m) => m.type === "UNKNOWN_CHAIN_EVENT" && m.ref === ref),
    false,
    "no duplicate UNKNOWN_CHAIN_EVENT when FAILED_WITH_CHAIN_EFFECT is reported"
  );

  // reconcile() heals late-mined FAILED row!
  const sum = await ops.reconcile();
  assert.ok(sum.completed >= 1, JSON.stringify(sum));
  assert.equal((await opOf(k)).status, "COMPLETED");
  assert.equal(await bal(env.orgs.a), dA0 - 2);
  assert.equal(await bal(env.orgs.buyer), dB0 + 2);
  assert.equal((await consistency.check()).ok, true);
});

test("Case 2: changed payload under an existing FAILED op_ref key is refused with 409 IDEMPOTENCY_CONFLICT (never overwrites payload or completes)", async () => {
  const k = key();
  const origBal = await bal(env.orgs.a);
  // Real contract revert (no tx broadcast): exceed balance by inflating DB locally
  await db.query("UPDATE credit_balances SET balance = balance + 100 WHERE credit_id=$1 AND org_id=$2", [credit.id, env.orgs.a]);
  const rFail = await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: origBal + 50 }, k);
  assert.equal(rFail.status, 409);
  assert.equal((await opOf(k)).status, "FAILED");
  await db.query("UPDATE credit_balances SET balance = balance - 100 WHERE credit_id=$1 AND org_id=$2", [credit.id, env.orgs.a]);

  // Retry with DIFFERENT body (affordable amount=1, different org B) under SAME key k
  const rChanged = await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.b, amount: 1 }, k);
  assert.equal(rChanged.status, 409);
  assert.equal(rChanged.body?.details?.code, "IDEMPOTENCY_CONFLICT");
  assert.equal((await opOf(k)).payload.toOrgId, env.orgs.buyer, "payload must stay immutable");
  assert.equal(await bal(env.orgs.b), 0);
});

test("Case 3 & 4: concurrent same-key requests (same & different bodies) and different-key balance contention", async () => {
  // Case 3a: same key + same body
  const k1 = key(),
    b0 = await bal(env.orgs.a);
  const sameRs = await Promise.all(
    [1, 2, 3].map(() => reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, k1))
  );
  assert.ok(sameRs.some((r) => r.status === 201));
  assert.ok(sameRs.every((r) => r.status === 201 || (r.status === 409 && r.body?.details?.code === "OPERATION_IN_PROGRESS")));
  assert.equal(await bal(env.orgs.a), b0 - 1);

  // Case 3b: same key + different body concurrently
  const k2 = key();
  const diffRs = await Promise.all([
    reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, k2),
    reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.b, amount: 2 }, k2),
  ]);
  assert.deepEqual(diffRs.map((r) => r.status).sort(), [201, 409]);
  assert.equal(diffRs.find((r) => r.status === 409).body?.details?.code, "IDEMPOTENCY_CONFLICT", JSON.stringify(diffRs));

  // Case 4: different keys racing on remaining balance
  const curA = await bal(env.orgs.a),
    amt = Math.floor(curA * 0.6) + 1;
  const raceRs = await Promise.all(
    [1, 2].map(() => reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: amt }, key()))
  );
  assert.deepEqual(raceRs.map((r) => r.status).sort(), [201, 409]);
  assert.equal(raceRs.find((r) => r.status === 409).body?.details?.code, "PRECONDITION_FAILED");
  assert.equal(await bal(env.orgs.a), curA - amt);
});

test("Case 5: CREDIT_CANCEL empty event list returns null (never truthy {tx:null}) and validates args cleanly", async () => {
  const b2 = await createCreditBatch("cancel-probe");
  // Create a transfer ref that is used on-chain for batch b2, then probe CREDIT_CANCEL with that transfer ref!
  const tk = key();
  const tr = await reqWithKey("fieldA", `/api/credits/${b2.cred.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, tk);
  assert.equal(tr.status, 201);
  const usedTransferRef = ethers.id(`transfer:${b2.cred.id}:${env.users.fieldA}:${tk}`);

  const fakeKey = `cancel:${b2.cred.id}:admin:empty-${Date.now()}`;
  const ins = await db.query(
    `INSERT INTO chain_operations (idempotency_key, op_type, project_id, record_id, actor_id, payload, op_ref, status)
     VALUES ($1,'CREDIT_CANCEL',$2,$3,$4,$5,NULL,'PENDING') RETURNING id`,
    [
      fakeKey,
      b2.proj.id,
      b2.r.id,
      env.users.admin,
      JSON.stringify({
        creditId: b2.cred.id,
        holderOrgId: env.orgs.a,
        amount: 1,
        caseHash: "0x" + "bb".repeat(32),
        ref: usedTransferRef,
        adminId: env.users.admin,
        reason: "Probe test",
        disputeId: null,
      }),
    ]
  );
  // Stop submission from actually sending on-chain; inspect probe / reconcile behavior
  const origCancel = chain.cancelCredits.bind(chain);
  let submitCalled = false;
  chain.cancelCredits = async () => {
    submitCalled = true;
    throw new chain.ChainError("Reference already used", { permanent: true });
  };
  try {
    await ops.reconcile();
  } finally {
    chain.cancelCredits = origCancel;
  }

  const after = (await db.query("SELECT * FROM chain_operations WHERE id=$1", [ins.rows[0].id])).rows[0];
  assert.notEqual(after.status, "COMPLETED", "empty CreditsCancelled event list must NEVER mark operation COMPLETED");
  assert.equal(submitCalled, false, "usedTransferRef must trigger CONFLICT rather than empty fallback or re-submit");
  assert.equal((await db.query("SELECT COUNT(*)::int n FROM credit_cancellations WHERE op_ref=$1", [usedTransferRef])).rows[0].n, 0);
  // Also verify an empty event list + unused ref returns null from probe() so submit() IS called
  const freshKey = `cancel:${b2.cred.id}:admin:fresh-${Date.now()}`;
  const ins2 = await db.query(
    `INSERT INTO chain_operations (idempotency_key, op_type, project_id, record_id, actor_id, payload, op_ref, status)
     VALUES ($1,'CREDIT_CANCEL',$2,$3,$4,$5,NULL,'PENDING') RETURNING id`,
    [
      freshKey,
      b2.proj.id,
      b2.r.id,
      env.users.admin,
      JSON.stringify({
        creditId: b2.cred.id,
        holderOrgId: env.orgs.a,
        amount: 1,
        caseHash: "0x" + "cc".repeat(32),
        ref: ethers.id(freshKey),
        adminId: env.users.admin,
        reason: "Fresh probe test",
        disputeId: null,
      }),
    ]
  );
  let submitCalled2 = false;
  chain.cancelCredits = async () => {
    submitCalled2 = true;
    throw new chain.ChainError("Simulated RPC down", { transient: true });
  };
  try {
    await ops.reconcile();
  } finally {
    chain.cancelCredits = origCancel;
  }
  assert.equal(submitCalled2, true, "empty CreditsCancelled events + unused ref must return null from probe() and call submit()");
  await db.query("DELETE FROM chain_operations WHERE id=$1", [ins2.rows[0].id]);
  await db.query("DELETE FROM chain_operations WHERE id=$1", [ins.rows[0].id]);
});

test("Case 6: CREDIT_FREEZE probe does not reuse unrelated earlier dispute BatchFrozen event", async () => {
  const b3 = await createCreditBatch("freeze-probe");
  // Raise Dispute 1 -> freezes batch on-chain with caseHash1
  const d1 = await env
    .as("verifier")
    .post(`/api/credits/${b3.cred.id}/disputes`, { category: "EVIDENCE", reason: "Dispute one freezes batch cleanly." });
  assert.equal(d1.status, 201);
  assert.equal(d1.body.onchainFrozen, true);

  // Raise Dispute 2 -> pending freeze op with caseHash2; crash before_submit so tx2 hasn't submitted yet!
  ops.testHooks.fault = { point: "before_submit", times: 1 };
  const d2 = await env
    .as("verifier")
    .post(`/api/credits/${b3.cred.id}/disputes`, { category: "CALCULATION", reason: "Dispute two checks freeze isolation." });
  assert.equal(d2.status, 201);
  assert.equal(d2.body.onchainFrozen, false);
  ops.testHooks.fault = null;

  const freezeOp2 = (
    await db.query("SELECT * FROM chain_operations WHERE op_type='CREDIT_FREEZE' AND (payload->>'disputeId')::int=$1", [d2.body.dispute.id])
  ).rows[0];
  assert.equal(freezeOp2.status, "PENDING");
  await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [freezeOp2.id]);

  // Reconcile must NOT falsely claim d1's BatchFrozen event for d2; it must submit d2's own caseHash!
  await ops.reconcile();
  const freezeDone2 = (await db.query("SELECT * FROM chain_operations WHERE id=$1", [freezeOp2.id])).rows[0];
  assert.equal(freezeDone2.status, "COMPLETED");
  assert.notEqual(freezeDone2.tx_hash, d1.body.freezeTxHash, "Dispute 2 must not hijack Dispute 1's freeze txHash");
});

test("Case 7: CREDIT_ISSUE probe rejects wrong creditHolder against expected organization wallet", async () => {
  const a = env.as("admin"),
    f = env.as("fieldA"),
    v = env.as("verifier");
  const r = (await f.post("/api/records", recordBody(P.id, { activityDate: "2026-06-08" }))).body.record;
  await f.upload({ projectId: P.id, recordId: r.id, kind: "FIELD_PHOTO", captureDate: "2026-06-08" });
  await f.post(`/api/records/${r.id}/submit`);
  await v.post(`/api/records/${r.id}/start-review`);
  for (const e of (await v.get(`/api/evidence?recordId=${r.id}`)).body.evidence)
    await v.post(`/api/evidence/${e.id}/review`, { decision: "VERIFIED" });
  await v.post(`/api/records/${r.id}/decision`, { decision: "VERIFIED", comments: "Checks verified." });
  const calc = (await v.post(`/api/records/${r.id}/carbon-estimate`)).body.calculation;
  await a.post(`/api/carbon/calculations/${calc.id}/approve`, { decision: "APPROVED", notes: "Approved for holder probe check." });

  // Issue on-chain to Org A while crashing before DB finalize (after_submit_before_hash)
  ops.testHooks.fault = { point: "after_submit_before_hash", times: 1 };
  const issCrash = await a.post(`/api/carbon/calculations/${calc.id}/issue`, { holderOrgId: env.orgs.a });
  assert.equal(issCrash.status, 500);
  ops.testHooks.fault = null;

  // Simulate operation was marked FAILED and someone retries with WRONG holderOrgId = buyer!
  const op = (await db.query("SELECT * FROM chain_operations WHERE idempotency_key=$1", [`issue:${r.id}`])).rows[0];
  await db.query("UPDATE chain_operations SET status='FAILED', locked_until=NULL WHERE id=$1", [op.id]);

  const wrongRetry = await a.post(`/api/carbon/calculations/${calc.id}/issue`, { holderOrgId: env.orgs.buyer });
  assert.equal(wrongRetry.status, 409, "wrong holderOrgId must NOT finalize DB credits using Org A's on-chain issuance");
  assert.equal(
    wrongRetry.body?.details?.code,
    "OPERATION_DIVERGENT",
    "wrong holderOrgId must be rejected by probe as divergent rather than falling through to submit"
  );
  assert.equal((await db.query("SELECT COUNT(*)::int n FROM carbon_credits WHERE record_id=$1", [r.id])).rows[0].n, 0);

  // Clean recovery with true holderOrgId = Org A
  const rightRetry = await a.post(`/api/carbon/calculations/${calc.id}/issue`, { holderOrgId: env.orgs.a });
  assert.equal(rightRetry.status, 201);
});

test("Case 8: CHAIN_CONFIRMATIONS = 1, 2, 3 and reorg behavior are strictly respected without premature SUBMITTED->probe finalization", async () => {
  const savedConf = cfg.chain.confirmations;
  try {
    // 2 confirmations: stays PENDING at depth 1, completes at depth 2
    cfg.chain.confirmations = 2;
    const k2 = key();
    ops.testHooks.fault = { point: "after_hash", times: 1 };
    assert.equal(
      (await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, k2)).status,
      500
    );
    ops.testHooks.fault = null;
    const op2 = await opOf(k2);
    assert.equal(op2.status, "SUBMITTED");

    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op2.id]);
    const recDepth1 = await ops.reconcile();
    assert.equal((await opOf(k2)).status, "SUBMITTED", "must NOT finalize at depth 1 when confirmations=2");
    assert.ok(recDepth1.stillPending >= 1);

    // Advance 1 block -> depth 2!
    await env.provider.send("evm_mine", []);
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op2.id]);
    await ops.reconcile();
    assert.equal((await opOf(k2)).status, "COMPLETED", "completes once 2 confirmations are reached");

    // >2 confirmations (confirmations = 3): stays SUBMITTED at depths 1 & 2, completes at depth 3
    cfg.chain.confirmations = 3;
    const k3 = key();
    ops.testHooks.fault = { point: "after_hash", times: 1 };
    assert.equal(
      (await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, k3)).status,
      500
    );
    ops.testHooks.fault = null;
    const op3 = await opOf(k3);

    await env.provider.send("evm_mine", []); // depth 2
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op3.id]);
    await ops.reconcile();
    assert.equal((await opOf(k3)).status, "SUBMITTED", "must NOT finalize at depth 2 when confirmations=3");

    await env.provider.send("evm_mine", []); // depth 3
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op3.id]);
    await ops.reconcile();
    assert.equal((await opOf(k3)).status, "COMPLETED", "completes once 3 confirmations are reached");

    // Reorg: block holding tx disappears -> receiptFor returns UNKNOWN -> stays SUBMITTED within grace, resubmits & completes after grace
    cfg.chain.confirmations = 1;
    const snap = await env.provider.send("evm_snapshot", []);
    const kR = key();
    ops.testHooks.fault = { point: "after_hash", times: 1 };
    assert.equal(
      (await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, kR)).status,
      500
    );
    ops.testHooks.fault = null;
    const opR = await opOf(kR);
    await env.provider.send("evm_revert", [snap]);
    await env.provider.send("hardhat_dropTransaction", [opR.tx_hash]);
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [opR.id]);
    const savedGrace = cfg.chain.dropGraceMs;
    try {
      cfg.chain.dropGraceMs = 600000;
      const w = await ops.reconcile();
      assert.equal(w.completed, 0);
      assert.equal((await opOf(kR)).status, "SUBMITTED");
      cfg.chain.dropGraceMs = 0;
      await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [opR.id]);
      await ops.reconcile();
      assert.equal((await opOf(kR)).status, "COMPLETED");
    } finally {
      cfg.chain.dropGraceMs = savedGrace;
    }
  } finally {
    cfg.chain.confirmations = savedConf;
  }
});

test("Case 8b: probe validates full event arguments for CREDIT_TRANSFER and CREDIT_RETIRE (rejects mismatched amount/party/reason)", async () => {
  const bP = await createCreditBatch("probe-args");
  const tk = key(),
    rk = key();
  assert.equal((await reqWithKey("fieldA", `/api/credits/${bP.cred.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 3 }, tk)).status, 201);
  assert.equal(
    (await reqWithKey("fieldA", `/api/credits/${bP.cred.id}/retire`, { amount: 2, reason: "Exact retirement reason" }, rk)).status,
    201
  );

  const tRef = ethers.id(`transfer:${bP.cred.id}:${env.users.fieldA}:${tk}`);
  const rRef = ethers.id(`retire:${bP.cred.id}:${env.users.fieldA}:${rk}`);
  const opT = await opOf(tk);
  const opR = await opOf(rk);

  // Tamper DB payload to simulate mismatched amount/recipient under reused ref -> must detect CONFLICT, NEVER finalize!
  await db.query("DELETE FROM credit_events WHERE tx_hash IN ($1,$2)", [opT.tx_hash, opR.tx_hash]);
  await db.query(
    "UPDATE chain_operations SET status='PENDING', tx_hash=NULL, block_number=NULL, block_hash=NULL, locked_until=NULL, payload=$1 WHERE id=$2",
    [JSON.stringify({ ...opT.payload, amount: 1, toOrgId: env.orgs.b }), opT.id]
  );
  await db.query(
    "UPDATE chain_operations SET status='PENDING', tx_hash=NULL, block_number=NULL, block_hash=NULL, locked_until=NULL, payload=$1 WHERE id=$2",
    [JSON.stringify({ ...opR.payload, amount: 1 }), opR.id]
  );

  await db.query("UPDATE credit_reservations SET status='ACTIVE' WHERE op_id IN ($1,$2)", [opT.id, opR.id]);
  const origSend = cfg.reconcileIntervalMs;
  void origSend;
  await ops.reconcile();
  const afterT = (await db.query("SELECT status, last_error FROM chain_operations WHERE id=$1", [opT.id])).rows[0];
  const afterR = (await db.query("SELECT status, last_error FROM chain_operations WHERE id=$1", [opR.id])).rows[0];
  assert.equal(afterT.status, "FAILED", `mismatched transfer probe must quarantine/fail, got ${afterT.status}`);
  assert.equal(afterR.status, "FAILED", `mismatched retire probe must quarantine/fail, got ${afterR.status}`);
  assert.equal(
    (await db.query("SELECT status FROM credit_reservations WHERE op_id=$1", [opT.id])).rows[0].status,
    "ACTIVE",
    "divergent transfer reservation stays retained"
  );

  // Restore clean DB state so consistency holds
  await db.query("UPDATE chain_operations SET status='COMPLETED', payload=$1 WHERE id=$2", [JSON.stringify(opT.payload), opT.id]);
  await db.query("UPDATE chain_operations SET status='COMPLETED', payload=$1 WHERE id=$2", [JSON.stringify(opR.payload), opR.id]);
  await db.query("UPDATE credit_reservations SET status='CONSUMED' WHERE op_id IN ($1,$2)", [opT.id, opR.id]);
  await db.query(
    `INSERT INTO credit_events (credit_id, event_type, from_org_id, to_org_id, amount, tx_hash) VALUES ($1,'TRANSFERRED',$2,$3,3,$4), ($1,'RETIRED',$2,NULL,2,$5)`,
    [bP.cred.id, env.orgs.a, env.orgs.buyer, opT.tx_hash, opR.tx_hash]
  );
  void tRef;
  void rRef;
});

test("Case 9: stale attempt cannot overwrite, release, or finalize a newer attempt (fencing on attempts)", async () => {
  const k = key();
  const d0 = await bal(env.orgs.a);
  ops.testHooks.fault = { point: "before_submit", times: 1 };
  assert.equal((await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, k)).status, 500);
  ops.testHooks.fault = null;
  const opStale = await opOf(k);

  // Inject a stall during h.submit for worker 1, expire lock, let worker 2 complete it, then let worker 1 resume!
  const origTransfer = chain.transfer.bind(chain);
  let releaseWorker1;
  const worker1Blocked = new Promise((r) => {
    releaseWorker1 = r;
  });
  let worker1InSubmit;
  const entered = new Promise((r) => {
    worker1InSubmit = r;
  });

  chain.transfer = async (...args) => {
    chain.transfer = origTransfer;
    worker1InSubmit();
    await worker1Blocked;
    // Simulate worker 1's RPC/tx failing permanently AFTER worker 2 already completed the op!
    throw new chain.ChainError("Stale attempt reverted", { permanent: true });
  };

  await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [opStale.id]);
  const w1 = reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, k);
  await entered;

  // Expire lock cleanly to emulate >120s stall, run worker 2 (reconcile) to completion
  await db.query("UPDATE chain_operations SET locked_until=NOW() - interval '1 second' WHERE id=$1", [opStale.id]);
  const w2 = await ops.reconcile();
  assert.ok(w2.completed >= 1);
  assert.equal((await opOf(k)).status, "COMPLETED");

  // Unblock stale worker 1 -> w1's submit throws Reference already used, or patch/release attempts to write: must NOT corrupt COMPLETED or release anything!
  releaseWorker1();
  const r1 = await w1;
  assert.notEqual(r1.status, 201);
  const finalOp = await opOf(k);
  assert.equal(finalOp.status, "COMPLETED", "stale worker must NEVER revert COMPLETED back to FAILED/PENDING");
  assert.equal((await db.query("SELECT status FROM credit_reservations WHERE op_id=$1", [finalOp.id])).rows[0].status, "CONSUMED");
  assert.equal(await bal(env.orgs.a), d0 - 1);
});

test("Case 10: database failure after on-chain confirmation keeps CONFIRMED + ACTIVE reservation and completes once on recovery", async () => {
  const k = key(),
    d0 = await bal(env.orgs.a),
    c0 = await onChain(env.accounts[4]);
  ops.testHooks.failFinalizeOnce = true;
  const r1 = await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 2 }, k);
  assert.equal(r1.status, 503);
  const mid = await opOf(k);
  assert.equal(mid.status, "CONFIRMED");
  assert.equal((await db.query("SELECT status FROM credit_reservations WHERE op_id=$1", [mid.id])).rows[0].status, "ACTIVE");
  assert.equal(await onChain(env.accounts[4]), c0 - 2);
  assert.equal(await bal(env.orgs.a), d0);

  const r2 = await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 2 }, k);
  assert.equal(r2.status, 201);
  assert.equal(await onChain(env.accounts[4]), c0 - 2);
  assert.equal(await bal(env.orgs.a), d0 - 2);
});

test("Case 11: legitimate non-op_ref workflow retries work across PROJECT_REGISTER, RECORD_ANCHOR, VERIFICATION, CREDIT_ISSUE, CREDIT_FREEZE", async () => {
  const a = env.as("admin"),
    f = env.as("fieldA"),
    v = env.as("verifier");
  // Add a second admin so verifier->admin handover tests non-op_ref actor change
  const hash = (await db.query("SELECT password_hash FROM users WHERE name='admin'")).rows[0].password_hash;
  await db.query(
    "INSERT INTO users (name,email,password_hash,role,organization_id) VALUES ('admin_handover','admin_ho@test.invalid',$1,'NCCR_ADMIN',$2) ON CONFLICT DO NOTHING",
    [hash, env.orgs.nccr]
  );
  const a2Tok = (await env.anon.post("/api/auth/login", { email: "admin_ho@test.invalid", password: "test-password-1234" })).body.token;

  const proj = (await a.post("/api/projects", projectBody(env.orgs.a, { name: "Non-OpRef Recovery" }))).body.project;
  const r = (await f.post("/api/records", recordBody(proj.id, { activityDate: "2026-06-10" }))).body.record;
  await f.upload({ projectId: proj.id, recordId: r.id, kind: "FIELD_PHOTO", captureDate: "2026-06-10" });

  // 1) PROJECT_REGISTER permanent fail then retry succeeds
  const origReg = chain.registerProject.bind(chain);
  chain.registerProject = async () => {
    chain.registerProject = origReg;
    throw new chain.ChainError("Transient-config-revert", { permanent: true });
  };
  const s1 = await f.post(`/api/records/${r.id}/submit`);
  assert.equal(s1.status, 200);
  assert.equal(
    (await db.query("SELECT status FROM chain_operations WHERE op_type='PROJECT_REGISTER' AND project_id=$1", [proj.id])).rows[0].status,
    "FAILED"
  );

  // 2) Re-anchor/register recovery (verifier startReview triggers ensureChainRegistered + anchorRecord)
  const sr = await v.post(`/api/records/${r.id}/start-review`);
  assert.equal(sr.status, 200);
  assert.equal(
    (await db.query("SELECT status FROM chain_operations WHERE op_type='PROJECT_REGISTER' AND project_id=$1", [proj.id])).rows[0].status,
    "COMPLETED"
  );
  assert.equal(
    (await db.query("SELECT status FROM chain_operations WHERE op_type='RECORD_ANCHOR' AND record_id=$1", [r.id])).rows[0].status,
    "COMPLETED"
  );

  for (const e of (await v.get(`/api/evidence?recordId=${r.id}`)).body.evidence)
    await v.post(`/api/evidence/${e.id}/review`, { decision: "VERIFIED" });

  // 3) VERIFICATION FAILED with decision/comments change on retry succeeds!
  const origVer = chain.recordVerification.bind(chain);
  chain.recordVerification = async () => {
    chain.recordVerification = origVer;
    throw new chain.ChainError("Role temporarily missing", { permanent: true });
  };
  assert.equal((await v.post(`/api/records/${r.id}/decision`, { decision: "VERIFIED", comments: "First attempt comments." })).status, 409);
  assert.equal(
    (await db.query("SELECT status FROM chain_operations WHERE op_type='VERIFICATION' AND record_id=$1", [r.id])).rows[0].status,
    "FAILED"
  );
  assert.equal(
    (await v.post(`/api/records/${r.id}/decision`, { decision: "VERIFIED", comments: "Revised verification comments." })).status,
    200
  );

  // 4) CREDIT_ISSUE FAILED under wrong/blocked admin, then retried by second admin succeeds!
  const calc = (await v.post(`/api/records/${r.id}/carbon-estimate`)).body.calculation;
  await a.post(`/api/carbon/calculations/${calc.id}/approve`, { decision: "APPROVED", notes: "Approved." });
  const origIss = chain.issueCredits.bind(chain);
  chain.issueCredits = async () => {
    chain.issueCredits = origIss;
    throw new chain.ChainError("Signer revert", { permanent: true });
  };
  assert.equal((await a.post(`/api/carbon/calculations/${calc.id}/issue`, { holderOrgId: env.orgs.a })).status, 409);
  assert.equal(
    (await db.query("SELECT status FROM chain_operations WHERE op_type='CREDIT_ISSUE' AND record_id=$1", [r.id])).rows[0].status,
    "FAILED"
  );
  const iss2 = await fetch(`${env.base}/api/carbon/calculations/${calc.id}/issue`, {
    method: "POST",
    headers: { authorization: `Bearer ${a2Tok}`, "content-type": "application/json" },
    body: JSON.stringify({ holderOrgId: env.orgs.a }),
  });
  assert.equal(iss2.status, 201);
  const newCred = (await iss2.json()).credit;

  // 5) CREDIT_FREEZE crash/retry recovers cleanly
  ops.testHooks.fault = { point: "before_submit", times: 1 };
  const dsp = await v.post(`/api/credits/${newCred.id}/disputes`, { category: "OTHER", reason: "Testing CREDIT_FREEZE recovery." });
  assert.equal(dsp.status, 201);
  assert.equal(dsp.body.onchainFrozen, false);
  ops.testHooks.fault = null;
  await db.query("UPDATE chain_operations SET locked_until=NULL WHERE op_type='CREDIT_FREEZE'");
  await ops.reconcile();
  assert.equal(await chain.isBatchFrozen(bytes32Id("record", r.uuid)), true);
});

test("Case 12 (API): POST /credits/:id/cancel requires Idempotency-Key header, replays same payload, rejects conflict & FAILED payload change", async () => {
  const b4 = await createCreditBatch("cancel-idem");
  // Missing Idempotency-Key -> 400
  const missing = await reqWithKey(
    "admin",
    `/api/credits/${b4.cred.id}/cancel`,
    { holderOrgId: env.orgs.a, amount: 1, reason: "Missing key should fail" },
    undefined
  );
  assert.equal(missing.status, 400);

  // Valid key -> 201, replay -> 201 same txHash, changed body -> 409 IDEMPOTENCY_CONFLICT
  const ck1 = key();
  const ok1 = await reqWithKey(
    "admin",
    `/api/credits/${b4.cred.id}/cancel`,
    { holderOrgId: env.orgs.a, amount: 1, reason: "Valid cancel operation" },
    ck1
  );
  assert.equal(ok1.status, 201);
  const rep1 = await reqWithKey(
    "admin",
    `/api/credits/${b4.cred.id}/cancel`,
    { holderOrgId: env.orgs.a, amount: 1, reason: "Valid cancel operation" },
    ck1
  );
  assert.equal(rep1.status, 201);
  assert.equal(rep1.body.tx.txHash, ok1.body.tx.txHash);
  const conf = await reqWithKey(
    "admin",
    `/api/credits/${b4.cred.id}/cancel`,
    { holderOrgId: env.orgs.a, amount: 2, reason: "Valid cancel operation" },
    ck1
  );
  assert.equal(conf.status, 409);
  assert.equal(conf.body?.details?.code, "IDEMPOTENCY_CONFLICT");

  // Reverted cancel -> FAILED -> changed payload under same key returns 409 IDEMPOTENCY_CONFLICT
  const ckFail = key();
  const tooMuch = await reqWithKey(
    "admin",
    `/api/credits/${b4.cred.id}/cancel`,
    { holderOrgId: env.orgs.a, amount: 999999, reason: "Over-balance revert" },
    ckFail
  );
  // Note: over-balance hits reserve precondition 409 before op insert; force contract revert after reserve:
  assert.equal(tooMuch.status, 409);
  const ckFail2 = key();
  const origCancel = chain.cancelCredits.bind(chain);
  chain.cancelCredits = async () => {
    chain.cancelCredits = origCancel;
    throw new chain.ChainError("Verifier cannot cancel", { permanent: true });
  };
  const rev = await reqWithKey(
    "admin",
    `/api/credits/${b4.cred.id}/cancel`,
    { holderOrgId: env.orgs.a, amount: 1, reason: "Reverted cancel" },
    ckFail2
  );
  assert.equal(rev.status, 409);
  assert.equal((await opOf(ckFail2)).status, "FAILED");
  const changedAfterFail = await reqWithKey(
    "admin",
    `/api/credits/${b4.cred.id}/cancel`,
    { holderOrgId: env.orgs.a, amount: 2, reason: "Changed after fail" },
    ckFail2
  );
  assert.equal(changedAfterFail.status, 409);
  assert.equal(changedAfterFail.body?.details?.code, "IDEMPOTENCY_CONFLICT");

  // Conflicting Idempotency-Key header vs body.idempotencyKey -> 400
  const mismatched = await reqWithKey(
    "admin",
    `/api/credits/${b4.cred.id}/cancel`,
    { holderOrgId: env.orgs.a, amount: 1, reason: "Mismatch key check", idempotencyKey: key() },
    key()
  );
  assert.equal(mismatched.status, 400);
});

test("Case 13: TRANSACTION_REPLACED (repriced vs cancelled/replaced) and credit_reservations ON CONFLICT org_id update", async () => {
  const b5 = await createCreditBatch("tx-replaced");
  const kRep = key();
  const resReal = await reqWithKey("fieldA", `/api/credits/${b5.cred.id}/transfer`, { toOrgId: env.orgs.buyer, amount: 1 }, kRep);
  assert.equal(resReal.status, 201);
  const rcReal = await env.provider.send("eth_getTransactionReceipt", [resReal.body.tx.txHash]);
  const withEstimate = (fn) => Object.assign(fn, { estimateGas: async () => 21000n }); // like a real ethers contract method

  // 1) Repriced with confirmed receipt -> chain.submit().wait() recovers replacement receipt cleanly
  const origRc = chain.readContract;
  chain.readContract = Object.create(origRc);
  chain.readContract.connect = () => ({
    registerProject: withEstimate(async () => ({
      hash: "0x" + "1".repeat(64),
      nonce: 99,
      wait: async () => {
        const err = new Error("replaced");
        err.code = "TRANSACTION_REPLACED";
        err.reason = "repriced";
        err.receipt = { hash: rcReal.transactionHash };
        throw err;
      },
    })),
  });
  try {
    const out = await (await chain.submit("registrar", null, "registerProject", ["0x" + "1".repeat(64), "0x" + "2".repeat(64)])).wait();
    assert.equal(out.status, "CONFIRMED");
    assert.equal(out.txHash, rcReal.transactionHash);
  } finally {
    chain.readContract = origRc;
  }

  // 2) Replaced / cancelled (not repriced) -> throws transient ChainError (timeout: true) rather than permanent FAILED
  chain.readContract = Object.create(origRc);
  chain.readContract.connect = () => ({
    registerProject: withEstimate(async () => ({
      hash: "0x" + "2".repeat(64),
      nonce: 100,
      wait: async () => {
        const err = new Error("cancelled");
        err.code = "TRANSACTION_REPLACED";
        err.reason = "cancelled";
        throw err;
      },
    })),
  });
  try {
    await assert.rejects(
      async () => (await chain.submit("registrar", null, "registerProject", ["0x" + "1".repeat(64), "0x" + "2".repeat(64)])).wait(),
      (e) => e instanceof chain.ChainError && e.permanent === false && e.timeout === true
    );
  } finally {
    chain.readContract = origRc;
  }

  // 3) credit_reservations ON CONFLICT (op_id) updates org_id cleanly
  const insOp = await db.query(
    `INSERT INTO chain_operations (idempotency_key, op_type, project_id, record_id, actor_id, payload, status)
     VALUES ($1,'CREDIT_TRANSFER',$2,$3,$4,'{}','PENDING') RETURNING id`,
    [`resv-test-${Date.now()}`, b5.proj.id, b5.r.id, env.users.fieldA]
  );
  const opId = insOp.rows[0].id;
  await db.query("INSERT INTO credit_reservations (op_id, credit_id, org_id, amount, status) VALUES ($1,$2,$3,1,'RELEASED')", [
    opId,
    b5.cred.id,
    env.orgs.a,
  ]);
  await db.query(
    "INSERT INTO credit_reservations (op_id, credit_id, org_id, amount) VALUES ($1,$2,$3,$4) ON CONFLICT (op_id) DO UPDATE SET org_id=$3, status='ACTIVE', amount=$4, updated_at=NOW()",
    [opId, b5.cred.id, env.orgs.b, 2]
  );
  const rRow = (await db.query("SELECT org_id, amount, status FROM credit_reservations WHERE op_id=$1", [opId])).rows[0];
  assert.equal(Number(rRow.org_id), env.orgs.b);
  assert.equal(Number(rRow.amount), 2);
  assert.equal(rRow.status, "ACTIVE");
  await db.query("DELETE FROM credit_reservations WHERE op_id=$1", [opId]);
  await db.query("DELETE FROM chain_operations WHERE id=$1", [opId]);
});

// ── Review findings MJ-1 / MJ-2 (reports/CLAUDE_INDEPENDENT_LEDGER_REMEDIATION_REVIEW.md) ──
const eventCount = async (opId, event) =>
  (await db.query("SELECT COUNT(*)::int n FROM chain_operation_events WHERE op_id=$1 AND event=$2", [opId, event])).rows[0].n;
const reservationOf = async (opId) => (await db.query("SELECT status FROM credit_reservations WHERE op_id=$1", [opId])).rows[0].status;

test("MJ-1: a broadcast whose hash was never stored keeps the reservation when a resubmission fails permanently, and completes once mined", async () => {
  const k = key(),
    body = { toOrgId: env.orgs.buyer, amount: 1 };
  const dA0 = await bal(env.orgs.a),
    dB0 = await bal(env.orgs.buyer),
    cA0 = await onChain(env.accounts[4]);
  const origTransfer = chain.transfer;
  await env.provider.send("evm_setAutomine", [false]);
  let op;
  try {
    ops.testHooks.fault = { point: "after_submit_before_hash", times: 1 };
    assert.equal((await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, body, k)).status, 500); // tx1 sits in the mempool; its hash was never stored
    ops.testHooks.fault = null;
    op = await opOf(k);
    assert.equal(op.status, "PENDING");
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op.id]);
    chain.transfer = async () => {
      throw new chain.ChainError("insufficient funds for gas * price + value", { permanent: true });
    };
    const r2 = await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, body, k);
    chain.transfer = origTransfer;
    assert.equal(r2.status, 409, JSON.stringify(r2.body));
    assert.equal((await opOf(k)).status, "FAILED");
    assert.equal(await reservationOf(op.id), "ACTIVE", "the reservation must stay ACTIVE while tx1 can still be mined");
    assert.equal(await eventCount(op.id, "LATE_CHECK_CLOSED"), 0, "the operation must stay under reconciliation");
    await env.provider.send("evm_mine", []); // tx1 is mined late
  } finally {
    chain.transfer = origTransfer;
    ops.testHooks.fault = null;
    await env.provider.send("evm_setAutomine", [true]);
  }
  await ops.reconcile();
  assert.equal((await opOf(k)).status, "COMPLETED");
  assert.equal(await reservationOf(op.id), "CONSUMED");
  assert.equal(await bal(env.orgs.a), dA0 - 1);
  assert.equal(await bal(env.orgs.buyer), dB0 + 1);
  assert.equal(await onChain(env.accounts[4]), cA0 - 1);
  assert.equal((await consistency.check()).ok, true);
});

test("MJ-1: a worker that loses its claim after broadcasting still records the transaction hash", async () => {
  const k = key(),
    body = { toOrgId: env.orgs.buyer, amount: 1 };
  const dA0 = await bal(env.orgs.a);
  const origTransfer = chain.transfer;
  let entered, gate;
  const inSubmit = new Promise((r) => {
      entered = r;
    }),
    open = new Promise((r) => {
      gate = r;
    });
  chain.transfer = async (...args) => {
    chain.transfer = origTransfer;
    entered();
    await open;
    return origTransfer.apply(chain, args);
  };
  try {
    const w1 = reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, body, k);
    await inSubmit;
    await db.query("UPDATE chain_operations SET attempts=attempts+1 WHERE id=$1", [(await opOf(k)).id]); // another worker claims it meanwhile
    gate();
    const r1 = await w1;
    assert.equal(r1.status, 409, JSON.stringify(r1.body));
    assert.equal(r1.body?.details?.code, "OPERATION_IN_PROGRESS");
  } finally {
    chain.transfer = origTransfer;
    gate();
  }
  const op = await opOf(k);
  const stale = (await db.query("SELECT detail FROM chain_operation_events WHERE op_id=$1 AND event='SUBMITTED_STALE'", [op.id])).rows;
  assert.equal(stale.length, 1, "the broadcast hash must be stored even though the claim was lost");
  assert.match(stale[0].detail.txHash, /^0x[0-9a-f]{64}$/);
  assert.equal(op.status, "PENDING");
  await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op.id]);
  await ops.reconcile();
  assert.equal((await opOf(k)).status, "COMPLETED");
  assert.equal(await bal(env.orgs.a), dA0 - 1);
  assert.equal((await consistency.check()).ok, true);
});

test("MJ-2: a used reference whose event cannot be found is held as unverified: never resubmitted, never failed, reservation kept", async () => {
  const k = key(),
    body = { toOrgId: env.orgs.buyer, amount: 1 };
  const dA0 = await bal(env.orgs.a);
  ops.testHooks.fault = { point: "after_submit_before_hash", times: 1 };
  assert.equal((await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, body, k)).status, 500); // tx1 mined; its hash was never stored
  ops.testHooks.fault = null;
  const op = await opOf(k);
  const orig = { findRefEvent: chain.findRefEvent, findAnyRefEvent: chain.findAnyRefEvent, transfer: chain.transfer };
  let submits = 0;
  chain.findRefEvent = async () => null; // event logs unavailable for this reference (log-range limit, lagging node, unknown event)
  chain.findAnyRefEvent = async () => null;
  chain.transfer = async (...args) => {
    submits++;
    return orig.transfer.apply(chain, args);
  };
  try {
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op.id]);
    const r2 = await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, body, k);
    assert.equal(r2.status, 503, JSON.stringify(r2.body));
    assert.equal(r2.body?.details?.code, "OPERATION_UNVERIFIED");
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op.id]);
    await ops.reconcile();
    assert.equal(submits, 0, "a reference already used on-chain must never be submitted again");
    assert.equal((await opOf(k)).status, "PENDING");
    assert.equal(await reservationOf(op.id), "ACTIVE");
    assert.ok((await eventCount(op.id, "UNVERIFIED_ON_CHAIN")) >= 1);
  } finally {
    Object.assign(chain, orig);
  }
  await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op.id]);
  await ops.reconcile(); // logs readable again: the original transaction is found and applied once
  assert.equal((await opOf(k)).status, "COMPLETED");
  assert.equal(await bal(env.orgs.a), dA0 - 1);
  assert.equal((await consistency.check()).ok, true);
});

test("MJ-1: an attempt known to have sent nothing (failed before the send) does not hold the reservation", async () => {
  // chain.submit marks every failure before the actual send as notSent (here: the gas estimate reverts)
  const err = await chain
    .submit("holder", env.accounts[4], "transfer", [rec32, env.accounts[6], 10n ** 12n, ethers.id(`never-${key()}`)])
    .catch((e) => e);
  assert.ok(err instanceof chain.ChainError && err.notSent === true, String(err));
  // chainOps: a transient failure before the send, then a permanent one, closes the operation and releases the credits
  const k = key(),
    body = { toOrgId: env.orgs.buyer, amount: 1 },
    origTransfer = chain.transfer;
  try {
    chain.transfer = async () => {
      throw Object.assign(new chain.ChainError("Blockchain network error: connection reset"), { notSent: true });
    };
    assert.equal((await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, body, k)).status, 503);
    const op = await opOf(k);
    await db.query("UPDATE chain_operations SET locked_until=NULL WHERE id=$1", [op.id]);
    chain.transfer = async () => {
      throw new chain.ChainError("execution reverted", { permanent: true });
    };
    assert.equal((await reqWithKey("fieldA", `/api/credits/${credit.id}/transfer`, body, k)).status, 409);
    assert.equal(await reservationOf(op.id), "RELEASED");
    assert.equal(await eventCount(op.id, "LATE_CHECK_CLOSED"), 1);
  } finally {
    chain.transfer = origTransfer;
  }
});
