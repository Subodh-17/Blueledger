// Transfers and retirements signed by the holder's own wallet. The buyer's key is generated here and never given to the registry.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { setup, projectBody, recordBody } = require("./helpers");
const cfg = require("../src/config");
const chain = require("../src/services/chain");
const ops = require("../src/services/chainOps");
const db = require("../src/db");

cfg.rateLimit.max = 1e6;
cfg.rateLimit.authMax = 1e6;
cfg.scan.policy = "off";
cfg.ipfs.provider = "none";

let env, credit, buyer;
const key = () => "ws-" + crypto.randomUUID();
async function post(who, path, body, idem) {
  const r = await fetch(`${env.base}/api/credits/${credit.id}/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.tokens[who]}`, "content-type": "application/json", "idempotency-key": idem },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const holding = async (org) => (await env.as("admin").get(`/api/credits/${credit.id}`)).body.balances.find((b) => b.org_id === org);
const nonce = () => env.provider.send("eth_getTransactionCount", [buyer.address, "latest"]).then(Number);
const sign = async (w, over = {}) =>
  (await buyer.sendTransaction({ to: w.to, data: w.data, chainId: w.chainId, nonce: await nonce(), ...over })).hash;
const automine = (on) => env.provider.send("evm_setAutomine", [on]);
const reserved = async () =>
  Number((await db.query("SELECT COALESCE(SUM(amount),0) s FROM credit_reservations WHERE status='ACTIVE'")).rows[0].s);
const operations = async () => (await db.query("SELECT COUNT(*)::int n FROM chain_operations")).rows[0].n;

test.before(async () => {
  env = await setup();
  buyer = ethers.Wallet.createRandom().connect(env.provider);
  const address = buyer.address;
  await (await (await env.provider.getSigner(0)).sendTransaction({ to: address, value: ethers.parseEther("5") })).wait();
  await db.query("UPDATE organizations SET wallet_address=$1 WHERE id=$2", [address, env.orgs.buyer]);
  const a = env.as("admin"),
    f = env.as("fieldA"),
    v = env.as("verifier");
  const p = (await a.post("/api/projects", projectBody(env.orgs.a))).body.project;
  const r = (await f.post("/api/records", recordBody(p.id))).body.record;
  await f.upload({ projectId: p.id, recordId: r.id, kind: "FIELD_PHOTO", captureDate: "2026-06-01" });
  await f.post(`/api/records/${r.id}/submit`);
  await v.post(`/api/records/${r.id}/start-review`);
  for (const e of (await v.get(`/api/evidence?recordId=${r.id}`)).body.evidence)
    await v.post(`/api/evidence/${e.id}/review`, { decision: "VERIFIED" });
  await v.post(`/api/records/${r.id}/decision`, { decision: "VERIFIED", comments: "Evidence and measurements verified." });
  const calc = (await v.post(`/api/records/${r.id}/carbon-estimate`)).body.calculation;
  await a.post(`/api/carbon/calculations/${calc.id}/approve`, { decision: "APPROVED", notes: "Approved for wallet tests." });
  credit = (await a.post(`/api/carbon/calculations/${calc.id}/issue`)).body.credit;
  assert.equal((await post("fieldA", "transfer", { amount: 9, toOrgId: env.orgs.buyer }, key())).status, 201);
});
test.after(async () => {
  await env.close();
});

test("the registry signs for a wallet it holds and asks every other holder to sign", async () => {
  assert.equal((await holding(env.orgs.a)).walletSignature, false);
  assert.equal((await holding(env.orgs.buyer)).walletSignature, true);
  assert.deepEqual((await post("fieldA", "transfer/prepare", { amount: 1, toOrgId: env.orgs.buyer }, key())).body, { wallet: null });
  const before = await operations(),
    r = await post("buyer", "transfer", { amount: 1, toOrgId: env.orgs.a }, key());
  assert.equal(r.status, 409);
  assert.equal(r.body.details.code, "WALLET_SIGNATURE_REQUIRED");
  assert.equal(r.body.details.wallet.from, buyer.address);
  assert.equal(await operations(), before, "nothing is stored before the holder signs");
});

test("a transfer signed by the holder moves the credits on-chain and in the registry, once", async () => {
  const k = key(),
    body = { amount: 2, toOrgId: env.orgs.a };
  const { wallet } = (await post("buyer", "transfer/prepare", body, k)).body;
  const txHash = await sign(wallet),
    done = await post("buyer", "transfer", { ...body, txHash }, k);
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.tx.txHash, txHash);
  const h = await holding(env.orgs.buyer);
  assert.equal(h.balance, 7);
  assert.equal(h.onChainBalance, 7);
  assert.equal((await post("buyer", "transfer", { ...body, txHash }, k)).status, 201, "a repeated report replays the result");
  assert.equal((await holding(env.orgs.buyer)).balance, 7);
});

test("a transaction that is not exactly the requested call is refused and changes nothing", async () => {
  const k = key(),
    { wallet } = (await post("buyer", "transfer/prepare", { amount: 1, toOrgId: env.orgs.a }, k)).body;
  const txHash = await sign(wallet),
    before = await operations();
  for (const [body, idem] of [
    [{ amount: 3, toOrgId: env.orgs.a, txHash }, k],
    [{ amount: 1, toOrgId: env.orgs.b, txHash }, k],
  ]) {
    const r = await post("buyer", "transfer", body, idem);
    assert.equal(r.status, 409, JSON.stringify(r.body));
  }
  assert.equal((await post("buyer", "transfer", { amount: 1, toOrgId: env.orgs.a, txHash: "0x12" }, k)).status, 400);
  assert.equal(
    (await post("buyer", "transfer", { amount: 1, toOrgId: env.orgs.a, txHash: "0x" + "ab".repeat(32) }, k)).body.details.code,
    "TX_NOT_VISIBLE"
  );
  assert.equal(await operations(), before);
  assert.equal((await holding(env.orgs.buyer)).balance, 7);
  // The tab closed before reporting, so the browser asks again under a new identity: it gets the signed transaction back, not a second one to sign.
  const k2 = key(),
    again = (await post("buyer", "transfer/prepare", { amount: 1, toOrgId: env.orgs.a }, k2)).body;
  assert.deepEqual(again, { wallet: { txHash } });
  assert.equal((await post("buyer", "transfer", { amount: 1, toOrgId: env.orgs.a, ...again.wallet }, k2)).status, 201);
  assert.equal((await holding(env.orgs.buyer)).balance, 6);
});

test("more than the holding cannot be prepared, and another account's transaction is refused", async () => {
  assert.equal((await post("buyer", "retire/prepare", { amount: 99, reason: "Offset of the 2026 report" }, key())).status, 409);
  const k = key(),
    body = { amount: 1, reason: "Offset of the 2026 report" },
    { wallet } = (await post("buyer", "retire/prepare", body, k)).body;
  // A real transaction with the same call, sent by a different account: the contract reverts it, and the registry must not accept it either.
  const other = await env.provider.getSigner(7);
  await env.provider
    .send("eth_sendTransaction", [{ from: await other.getAddress(), to: wallet.to, data: wallet.data, gas: "0x7a120" }])
    .catch(() => {}); // the node mines it and reports the revert
  const hash = (await env.provider.send("eth_getBlockByNumber", ["latest", false])).transactions[0];
  assert.match(String(hash), /^0x[0-9a-f]{64}$/);
  assert.equal((await post("buyer", "retire", { ...body, txHash: hash }, k)).status, 409);
  const ok = await post("buyer", "retire", { ...body, txHash: await sign(wallet) }, k);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const h = await holding(env.orgs.buyer);
  assert.equal(h.balance, 5);
  assert.equal(h.onChainBalance, 5);
});

test("a signed movement that no browser reported is recorded by the reconciler, once", async () => {
  const body = { amount: 1, reason: "Offset of the 2026 report" },
    { wallet } = (await post("buyer", "retire/prepare", body, key())).body;
  const { wallet: same } = (await post("buyer", "retire/prepare", body, key())).body;
  assert.equal(same.data, wallet.data, "asking again while unsigned gives the same reference, so signing both cannot retire twice");
  await sign(wallet);
  assert.equal((await holding(env.orgs.buyer)).balance, 5);
  assert.equal((await ops.reconcile()).completed, 1);
  const h = await holding(env.orgs.buyer);
  assert.equal(h.balance, 4);
  assert.equal(h.onChainBalance, 4);
  assert.equal((await ops.reconcile()).examined, 0);
});

test("a transaction that the wallet speeds up or cancels never moves credits twice and never blocks them", async () => {
  const timeout = cfg.txConfirmTimeoutMs,
    grace = cfg.chain.dropGraceMs;
  cfg.txConfirmTimeoutMs = 300;
  cfg.chain.dropGraceMs = 0;
  const fee = (gwei) => ({
    maxFeePerGas: ethers.parseUnits(String(gwei), "gwei"),
    maxPriorityFeePerGas: ethers.parseUnits(String(gwei / 10), "gwei"),
    gasLimit: 400000,
  });
  try {
    const n = await nonce(),
      body = { amount: 1, reason: "Offset of the 2026 report" },
      k = key();
    const { wallet } = (await post("buyer", "retire/prepare", body, k)).body;
    await automine(false);
    const first = await sign(wallet, { nonce: n, ...fee(20) });
    await sign(wallet, { nonce: n, ...fee(60) }); // sped up before the browser could report it
    assert.equal((await post("buyer", "retire", { ...body, txHash: first }, k)).body.details.code, "TX_NOT_VISIBLE");
    await env.provider.send("evm_mine", []);
    assert.equal((await ops.reconcile()).completed, 1);
    let h = await holding(env.orgs.buyer);
    assert.equal(h.balance, 3);
    assert.equal(h.onChainBalance, 3);

    const second = (await post("buyer", "retire/prepare", body, key())).body.wallet;
    assert.notEqual(second.data, wallet.data, "a recorded request is not reused");
    const tx = await sign(second, { nonce: n + 1, ...fee(20) });
    const pending = await post("buyer", "retire", { ...body, txHash: tx }, key());
    assert.equal(pending.status, 503);
    assert.equal(await reserved(), 1);
    await sign({ to: buyer.address, data: "0x", chainId: second.chainId }, { nonce: n + 1, ...fee(60) }); // cancelled in the wallet
    await env.provider.send("evm_mine", []);
    await ops.reconcile();
    h = await holding(env.orgs.buyer);
    assert.equal(h.balance, 3);
    assert.equal(h.onChainBalance, 3);
    assert.equal(await reserved(), 0, "a cancelled transaction releases the reserved credits");
  } finally {
    await automine(true);
    cfg.txConfirmTimeoutMs = timeout;
    cfg.chain.dropGraceMs = grace;
  }
});

test("a holder can sign the same request again after the network dropped or the wallet cancelled the first transaction", async () => {
  const timeout = cfg.txConfirmTimeoutMs,
    grace = cfg.chain.dropGraceMs;
  cfg.txConfirmTimeoutMs = 300;
  cfg.chain.dropGraceMs = 0;
  const fee = (gwei) => ({
    maxFeePerGas: ethers.parseUnits(String(gwei), "gwei"),
    maxPriorityFeePerGas: ethers.parseUnits(String(gwei / 10), "gwei"),
    gasLimit: 400000,
  });
  try {
    const body = { amount: 2, reason: "Offset of the 2028 report" },
      k = key(),
      n = await nonce();
    const { wallet } = (await post("buyer", "retire/prepare", body, k)).body;
    await automine(false);
    const first = await sign(wallet, { nonce: n, ...fee(20) });
    assert.equal((await post("buyer", "retire", { ...body, txHash: first }, k)).status, 503);
    assert.equal(await reserved(), 2);
    await env.provider.send("hardhat_dropTransaction", [first]);
    const again = await post("buyer", "retire/prepare", body, k);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.wallet.data, wallet.data);
    await sign({ to: buyer.address, data: "0x", chainId: wallet.chainId }, { nonce: n, ...fee(60) });
    await env.provider.send("evm_mine", []);
    await ops.reconcile();
    assert.equal(await reserved(), 0);
    const { wallet: retry } = (await post("buyer", "retire/prepare", body, k)).body;
    const second = await sign(retry, { nonce: n + 1, ...fee(20) });
    assert.equal((await post("buyer", "retire", { ...body, txHash: second }, k)).status, 503, "waiting, not failed");
    await sign({ to: buyer.address, data: "0x", chainId: wallet.chainId }, { nonce: n + 1, ...fee(60) }); // cancelled, and signed again before the reconciler has noticed
    await env.provider.send("evm_mine", []);
    const third = await sign((await post("buyer", "retire/prepare", body, k)).body.wallet, { nonce: n + 2, ...fee(20) });
    assert.equal((await post("buyer", "retire", { ...body, txHash: third }, k)).status, 503, "waiting, not failed");
    assert.equal(await reserved(), 2);
    await env.provider.send("evm_mine", []);
    await ops.reconcile();
    const h = await holding(env.orgs.buyer);
    assert.equal(h.balance, 1);
    assert.equal(await reserved(), 0);
  } finally {
    await automine(true);
    cfg.txConfirmTimeoutMs = timeout;
    cfg.chain.dropGraceMs = grace;
  }
});

test("the same request sent several times at once gives one movement to sign", async () => {
  let k, body;
  for (let i = 0; i < 8; i++) {
    // several bursts, because the inserts only sometimes meet
    k = key();
    body = { amount: 1, reason: `Offset of the 2029 report, part ${i}` };
    const all = await Promise.all(Array.from({ length: 10 }, () => post("buyer", "retire/prepare", body, k)));
    assert.deepEqual(
      all.map((r) => r.status),
      Array(10).fill(200),
      JSON.stringify(all.map((r) => r.body))
    );
    assert.equal(new Set(all.map((r) => r.body.wallet.data)).size, 1);
    assert.equal((await db.query("SELECT COUNT(*)::int n FROM wallet_requests WHERE idempotency_key LIKE '%' || $1", [k])).rows[0].n, 1);
  }
  const other = await post("buyer", "retire/prepare", { ...body, reason: "Another movement, same key" }, k);
  assert.equal(other.status, 409);
  assert.equal(other.body.details.code, "IDEMPOTENCY_CONFLICT");
  assert.equal((await post("buyer", "retire/prepare", body, "x".repeat(300))).status, 400);
});

test("a movement stopped because the chain shows something else is not continued with a new transaction", async () => {
  assert.equal((await post("fieldA", "transfer", { amount: 1, toOrgId: env.orgs.buyer }, key())).status, 201);
  const timeout = cfg.txConfirmTimeoutMs;
  cfg.txConfirmTimeoutMs = 300;
  const fee = { maxFeePerGas: ethers.parseUnits("20", "gwei"), maxPriorityFeePerGas: ethers.parseUnits("2", "gwei"), gasLimit: 400000 };
  try {
    const body = { amount: 1, reason: "Offset of the 2030 report" },
      k = key(),
      n = await nonce();
    const { wallet } = (await post("buyer", "retire/prepare", body, k)).body;
    await automine(false);
    const first = await sign(wallet, { nonce: n, ...fee }),
      second = await sign(wallet, { nonce: n + 1, ...fee });
    assert.equal((await post("buyer", "retire", { ...body, txHash: first }, k)).status, 503);
    const op = (await db.query("UPDATE chain_operations SET status='FAILED', locked_until=NULL WHERE tx_hash=$1 RETURNING id", [first]))
      .rows[0].id;
    await db.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'ON_CHAIN_MISMATCH','{}')", [op]);
    const r = await post("buyer", "retire", { ...body, txHash: second }, k);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.details.code, "OPERATION_DIVERGENT");
    assert.deepEqual((await db.query("SELECT status, tx_hash FROM chain_operations WHERE id=$1", [op])).rows[0], {
      status: "FAILED",
      tx_hash: first,
    });
    // Undo the staged mismatch, so that the movement completes like any other: once, although two transactions were signed.
    await db.query("DELETE FROM chain_operation_events WHERE op_id=$1 AND event='ON_CHAIN_MISMATCH'", [op]);
    await db.query("UPDATE chain_operations SET status='SUBMITTED' WHERE id=$1", [op]);
    await env.provider.send("evm_mine", []);
    await ops.reconcile();
    const h = await holding(env.orgs.buyer);
    assert.equal(h.balance, 1);
    assert.equal(h.onChainBalance, 1);
    assert.equal(await reserved(), 0);
  } finally {
    await automine(true);
    cfg.txConfirmTimeoutMs = timeout;
  }
});

test("a holder who uses the reference for a different movement is reported, and the requested one is not recorded", async () => {
  assert.equal((await post("fieldA", "transfer", { amount: 1, toOrgId: env.orgs.buyer }, key())).status, 201);
  const { wallet } = (await post("buyer", "retire/prepare", { amount: 1, reason: "Offset of the 2027 report" }, key())).body;
  const call = chain.readContract.interface.parseTransaction({ data: wallet.data }),
    args = call.args.toArray();
  args[call.fragment.inputs.findIndex((i) => i.name === "reason")] = "Another reason than requested";
  await sign({ ...wallet, data: chain.readContract.interface.encodeFunctionData(call.name, args) });
  const before = await operations();
  assert.deepEqual((await ops.reconcile()).errors, []);
  assert.equal(await operations(), before);
  assert.equal((await holding(env.orgs.buyer)).balance, 2, "what was signed is not what was requested, so it is not recorded");
  assert.equal((await db.query("SELECT COUNT(*)::int n FROM notifications WHERE type='MOVED_DIFFERENTLY'")).rows[0].n, 1);
  const { wallet: other } = (await post("buyer", "transfer/prepare", { amount: 1, toOrgId: env.orgs.a }, key())).body,
    sent = chain.readContract.interface.parseTransaction({ data: other.data }).args.toObject();
  await sign({
    ...other,
    data: chain.readContract.interface.encodeFunctionData("retire", [sent.recordId, 1n, "Used for a retirement instead", sent.ref]),
  });
  assert.deepEqual((await ops.reconcile()).errors, []);
  assert.equal(
    (await db.query("SELECT COUNT(*)::int n FROM notifications WHERE type='MOVED_DIFFERENTLY'")).rows[0].n,
    2,
    "also when the kind differs"
  );
  await ops.reconcile();
  assert.equal(await operations(), before, "it is not tried again");
});

test("two organizations cannot share a wallet address", async () => {
  const r = await env
    .as("admin")
    .post("/api/organizations", { name: "Second owner of one wallet", orgType: "NGO", walletAddress: buyer.address.toLowerCase() });
  assert.equal(r.status, 409);
});

test("with service keys the registry holds no key for any holder", () => {
  const mode = cfg.chain.mode;
  cfg.chain.mode = "keys";
  try {
    assert.equal(chain.needsWallet(env.accounts[4]), true);
  } finally {
    cfg.chain.mode = mode;
  }
});
