// What happens between signing a service transaction and knowing its result: errors that hide a delivery, lagging nodes,
// a number taken by another sender, and requests repeated in the meantime. Runs against the local Hardhat node only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup } = require("./helpers");
const cfg = require("../src/config");
const chain = require("../src/services/chain");
const ops = require("../src/services/chainOps");
const db = require("../src/db");

const PHRASE = "test test test test test test test test test test test junk"; // Hardhat's public development keys
let env, saved, wallet;
const hangUp = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
const rpc = (method, ...params) => chain.provider.send(method, params);
const stub = (name, make) => {
  const real = Object.getPrototypeOf(chain.provider)[name].bind(chain.provider);
  chain.provider[name] = make(real);
};
const nonce = async () => Number(await env.provider.send("eth_getTransactionCount", [wallet.address, "latest"])); // a second connection: never stubbed
const roleEvents = async (account) => (await chain.findEvents("RoleChanged", null, account)).length;

test.before(async () => {
  env = await setup();
  saved = chain.roles.admin;
  wallet = ethers.HDNodeWallet.fromPhrase(PHRASE).connect(chain.provider);
  chain.roles.admin = wallet; // signs like CHAIN_MODE=keys
});
test.afterEach(async () => {
  for (const name of ["broadcastTransaction", "getTransaction", "getTransactionCount", "send"]) delete chain.provider[name];
  chain.sent.clear();
  await rpc("evm_setAutomine", true);
  await rpc("evm_mine");
});
test.after(async () => {
  chain.roles.admin = saved;
  await env.close();
});

test("the error hides a delivery: the transaction is found by its hash and not sent again", async () => {
  const before = await nonce();
  let sends = 0;
  stub("broadcastTransaction", (real) => async (raw) => {
    sends++;
    await real(raw);
    throw hangUp();
  });
  const out = await (await chain.setRegistrar(env.accounts[8], true)).wait();
  assert.equal((await chain.receiptFor(out.txHash)).status, "CONFIRMED");
  assert.deepEqual([sends, (await nonce()) - before, await roleEvents(env.accounts[8])], [1, 1, 1]);
});

test("a send that was lost is repeated with the same signed bytes", async () => {
  const raws = [];
  stub("broadcastTransaction", (real) => (raw) => {
    raws.push(raw);
    return raws.length === 1 ? Promise.reject(hangUp()) : real(raw);
  });
  await (await chain.setRegistrar(env.accounts[9], true)).wait();
  assert.equal(raws.length, 2);
  assert.equal(raws[0], raws[1]);
  assert.equal(await roleEvents(env.accounts[9]), 1);
});

test("still unknown: the caller gets the hash, and nothing else is sent until the same bytes got through", async () => {
  const before = await nonce(),
    raws = [];
  stub("broadcastTransaction", () => (raw) => {
    raws.push(raw);
    return Promise.reject(hangUp());
  });
  const lost = await chain.setRegistrar(env.accounts[10], true);
  assert.equal(lost.nonce, before);
  await assert.rejects(lost.wait(), (e) => e.unknown && e.timeout && !e.permanent && e.txHash === lost.hash);
  await assert.rejects(
    chain.setRegistrar(env.accounts[11], true),
    (e) => e.notSent && !e.permanent && /nothing new is sent/.test(e.message)
  );
  assert.equal(new Set(raws).size, 1, "another transaction with this number could replace the first one");
  delete chain.provider.broadcastTransaction;
  const next = await chain.setRegistrar(env.accounts[11], true);
  await next.wait();
  assert.equal(next.nonce, before + 1);
  assert.equal((await chain.receiptFor(lost.hash)).status, "CONFIRMED");
});

test("an unknown transaction that arrives late keeps its number", async () => {
  const before = await nonce();
  let raw;
  stub("broadcastTransaction", () => (r) => {
    raw = r;
    return Promise.reject(hangUp());
  });
  const late = await chain.setRegistrar(env.accounts[10], false);
  delete chain.provider.broadcastTransaction;
  await rpc("evm_setAutomine", false);
  await env.provider.send("eth_sendRawTransaction", [raw]); // another node had it all along
  stub("getTransactionCount", () => async () => before); // and this one still does not count it
  const next = await chain.setRegistrar(env.accounts[11], false);
  assert.equal(next.nonce, before + 1);
  await rpc("evm_mine");
  assert.deepEqual([(await chain.receiptFor(late.hash)).status, (await chain.receiptFor(next.hash)).status], ["CONFIRMED", "CONFIRMED"]);
});

test("a transaction that never arrived gives its number back after the waiting time, and can then never be mined", async () => {
  const before = await nonce(),
    grace = cfg.chain.dropGraceMs;
  let raw;
  stub("broadcastTransaction", () => (r) => {
    raw = r;
    return Promise.reject(hangUp());
  });
  const lost = await chain.setRegistrar(env.accounts[10], true);
  delete chain.provider.broadcastTransaction;
  try {
    cfg.chain.dropGraceMs = 0;
    const next = await chain.setRegistrar(env.accounts[11], true);
    await next.wait();
    assert.equal(next.nonce, before, "a skipped number would stall every later transaction");
  } finally {
    cfg.chain.dropGraceMs = grace;
  }
  await assert.rejects(env.provider.send("eth_sendRawTransaction", [raw]), /nonce/i);
  assert.equal((await chain.receiptFor(lost.hash)).status, "UNKNOWN");
});

test("a restart does not forget a transaction with an unknown outcome", async () => {
  const before = await nonce(),
    account = env.accounts[16],
    key = "role:restart",
    actor = { id: env.users.admin };
  let raw;
  const run = () => ops.run("ROLE_CHANGE", key, { userId: null, account, role: "registrar", granted: true }, { actor });
  stub("broadcastTransaction", () => (r) => {
    raw = r;
    return Promise.reject(hangUp());
  });
  await assert.rejects(run(), (e) => e.status === 503);
  delete chain.provider.broadcastTransaction;
  chain.sent.clear(); // a new process knows only what the database holds
  await assert.rejects(chain.setRegistrar(env.accounts[15], true), (e) => e.notSent && /nothing new is sent/.test(e.message));
  assert.equal(await nonce(), before);
  await env.provider.send("eth_sendRawTransaction", [raw]);
  await ops.reconcile({ minAgeMs: 0 });
  assert.deepEqual((await db.query("SELECT status FROM chain_operations WHERE idempotency_key=$1", [key])).rows, [{ status: "COMPLETED" }]);
  assert.equal(await roleEvents(account), 1);
  assert.equal((await chain.setRegistrar(env.accounts[15], true)).nonce, before + 1);
});

test("a node that lags behind does not make the next transaction reuse the number of an accepted one", async () => {
  const before = await nonce();
  await rpc("evm_setAutomine", false);
  stub("getTransactionCount", () => async () => before); // never counts what was just sent
  stub(
    "send",
    (real) => (method, params) =>
      ["eth_getTransactionReceipt", "eth_getTransactionByHash"].includes(method) ? Promise.resolve(null) : real(method, params)
  ); // nor finds it
  const a = await chain.setRegistrar(env.accounts[12], true),
    b = await chain.setRegistrar(env.accounts[13], true);
  assert.deepEqual([a.nonce, b.nonce], [before, before + 1]);
  delete chain.provider.send;
  await rpc("evm_mine");
  assert.deepEqual([(await chain.receiptFor(a.hash)).status, (await chain.receiptFor(b.hash)).status], ["CONFIRMED", "CONFIRMED"]);
});

test("a dropped transaction's number is filled again after the waiting time", async () => {
  const before = await nonce(),
    grace = cfg.chain.dropGraceMs;
  await rpc("evm_setAutomine", false);
  const gone = await chain.setRegistrar(env.accounts[14], true);
  await rpc("hardhat_dropTransaction", gone.hash);
  try {
    cfg.chain.dropGraceMs = 0;
    assert.equal((await chain.setRegistrar(env.accounts[14], true)).nonce, before);
  } finally {
    cfg.chain.dropGraceMs = grace;
  }
});

test("another sender holds the number: refused for certain, nothing sent, and the next attempt works", async () => {
  await rpc("evm_setAutomine", false);
  const before = await nonce();
  await wallet.sendTransaction({
    to: wallet.address,
    nonce: before,
    gasLimit: 21000,
    maxFeePerGas: ethers.parseUnits("500", "gwei"),
    maxPriorityFeePerGas: ethers.parseUnits("100", "gwei"),
  });
  stub("getTransactionCount", () => async () => before);
  await assert.rejects(
    chain.setRegistrar(env.accounts[15], true),
    (e) => e.notSent === true && !e.permanent && /transaction number/.test(e.message)
  );
  delete chain.provider.getTransactionCount;
  const ok = await chain.setRegistrar(env.accounts[15], true);
  assert.equal(ok.nonce, before + 1);
});

test("a number that was already mined is not reported as a failure or as success", async () => {
  const before = await nonce();
  await (await wallet.sendTransaction({ to: wallet.address })).wait();
  stub("getTransactionCount", () => async () => before);
  const h = await chain.setRegistrar(env.accounts[16], true);
  await assert.rejects(h.wait(), (e) => e.unknown && !e.permanent);
});

test("an operation whose broadcast is unknown stays open, takes effect once, and says what is known", async () => {
  const account = env.accounts[17],
    key = "role:unknown-broadcast",
    payload = { userId: null, account, role: "registrar", granted: true };
  const grace = cfg.chain.dropGraceMs;
  stub("broadcastTransaction", () => () => Promise.reject(hangUp()));
  await assert.rejects(
    ops.run("ROLE_CHANGE", key, payload, { actor: { id: env.users.admin } }),
    (e) => e.status === 503 && /not known yet/.test(e.message)
  );
  const row = async () => (await db.query("SELECT status, tx_hash FROM chain_operations WHERE idempotency_key=$1", [key])).rows[0];
  const first = await row();
  assert.equal(first.status, "SUBMITTED");
  assert.match(first.tx_hash, /^0x[0-9a-f]{64}$/);
  // Repeated at once: the first transaction may still arrive, so nothing new is sent.
  let sends = 0;
  stub("broadcastTransaction", (real) => (raw) => {
    sends++;
    return real(raw);
  });
  await assert.rejects(ops.run("ROLE_CHANGE", key, payload, { actor: { id: env.users.admin } }), (e) => e.status === 503);
  assert.equal(sends, 0);
  try {
    cfg.chain.dropGraceMs = 0;
    await ops.run("ROLE_CHANGE", key, payload, { actor: { id: env.users.admin } });
  } finally {
    cfg.chain.dropGraceMs = grace;
  }
  assert.deepEqual([sends, (await row()).status, await roleEvents(account)], [1, "COMPLETED", 1]);
});

test("proposing an administrator survives an unknown broadcast and is not sent twice", async () => {
  const account = env.accounts[18],
    a = env.as("admin");
  stub("broadcastTransaction", (real) => async (raw) => {
    await real(raw);
    throw hangUp();
  });
  stub("getTransaction", () => async () => null); // the node does not find it yet
  const r = await a.post("/api/chain/admin/propose", { account });
  assert.equal(r.status, 503, JSON.stringify(r.body));
  assert.match(r.body.error, /not known yet/);
  delete chain.provider.broadcastTransaction;
  delete chain.provider.getTransaction;
  await ops.reconcile({ minAgeMs: 0 });
  const op = (await db.query("SELECT status FROM chain_operations WHERE op_type='ADMIN_PROPOSE'")).rows;
  assert.deepEqual(op, [{ status: "COMPLETED" }]);
  assert.equal((await chain.findEvents("AdminProposed", null, account)).length, 1);
  assert.equal((await db.query("SELECT COUNT(*)::int n FROM audit_logs WHERE action='ADMIN_HANDOVER_PROPOSED'")).rows[0].n, 1);
});

test("a repeated request to change on-chain control is the same request, not a second transaction", async () => {
  const post = async (path, body, key) => {
    const r = await fetch(env.base + path, {
      method: "POST",
      headers: { authorization: `Bearer ${env.tokens.admin}`, "content-type": "application/json", ...(key && { "idempotency-key": key }) },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const account = env.accounts[19],
    other = env.accounts[14],
    proposals = async (a) => (await chain.findEvents("AdminProposed", null, a)).length;
  const path = "/api/chain/admin/propose",
    before = await nonce();
  assert.equal((await post(path, { account })).status, 400, "without a key a repeat cannot be recognised");
  const both = (await Promise.all([post(path, { account }, "propose-0001"), post(path, { account }, "propose-0001")]))
    .map((r) => r.status)
    .sort();
  assert.ok(both[0] === 200 && [200, 409].includes(both[1]), both.join());
  const again = await post(path, { account }, "propose-0001");
  assert.equal(again.status, 200);
  assert.match(again.body.tx, /^0x/);
  assert.deepEqual([await proposals(account), (await nonce()) - before], [1, 1]);
  assert.equal((await post(path, { account: other }, "propose-0001")).status, 409, "one key, two different requests");
  assert.equal((await post(path, { account: other }, "propose-0002")).status, 200);
  assert.equal((await post(path, { account }, "propose-0003")).status, 200, "a new request may propose the first account again");
  assert.equal(await proposals(account), 2);
  const role = { account, role: "registrar", granted: true },
    roles = await roleEvents(account);
  for (let i = 0; i < 2; i++) assert.equal((await post("/api/chain/roles", role, "grant-0001")).status, 200);
  assert.equal((await roleEvents(account)) - roles, 1);
});

test("without signing keys the chain can be read but not written", async () => {
  const svc = new chain.ChainService(),
    mode = cfg.chain.mode;
  try {
    cfg.chain.mode = "keys";
    const st = await svc.init();
    assert.deepEqual([st.ready, st.canRead, st.canWrite, st.failedCheck], [false, true, false, "SIGNING_KEYS"]);
    assert.equal((await svc.rolesOf(env.accounts[0])).admin, true);
    await assert.rejects(svc.setRegistrar(env.accounts[9], true), (e) => e.status === 503 && /CHAIN_ADMIN_PRIVATE_KEY/.test(e.message));
  } finally {
    cfg.chain.mode = mode;
    svc.provider?.destroy();
  }
});
