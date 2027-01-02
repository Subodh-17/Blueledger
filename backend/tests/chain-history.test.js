// Reading the contract's whole history through a provider that answers for at most 10,000 blocks per request, as free providers do.
const test = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { ChainService } = require("../src/services/chain");

const ABI = ["event ProjectRegistered(bytes32 indexed projectId)", "event RoleChanged(string role, address indexed account, bool granted)"];
const ADDRESS = "0x00000000000000000000000000000000000000c1",
  DEPLOYED = 5_000_000;
const iface = new ethers.Interface(ABI);
const id = (n) => ethers.zeroPadValue(ethers.toBeHex(n), 32);

/** Projects 0, 1, 2... were registered at the given blocks after deployment. */
function serviceWith(offsets, age) {
  const reads = [],
    chain = { latest: DEPLOYED + age, failAt: null };
  const log = (blockNumber, index, { data, topics }) => ({
    provider,
    address: ADDRESS,
    blockNumber,
    index,
    data,
    topics,
    transactionHash: id(blockNumber),
    blockHash: id(blockNumber),
    transactionIndex: 0,
    removed: false,
  });
  const provider = {
    getBlockNumber: async () => chain.latest,
    getLogs: async ({ fromBlock, toBlock }) => {
      const from = Number(fromBlock),
        to = toBlock === "latest" ? chain.latest : Number(toBlock);
      if (to - from > 10_000) throw new Error(`range ${to - from} exceeds limit of 10000`);
      if (reads.length === chain.failAt) {
        chain.failAt = null;
        throw new Error("rate limited");
      }
      reads.push([from, to]);
      return logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to);
    },
  };
  provider.provider = provider;
  const logs = offsets.map((o, i) => log(DEPLOYED + o, 0, iface.encodeEventLog("ProjectRegistered", [id(i)])));
  logs.push(log(DEPLOYED, 1, iface.encodeEventLog("RoleChanged", ["verifier", ADDRESS, true])));
  const s = new ChainService();
  Object.assign(s, {
    ready: true,
    canRead: true,
    provider,
    deployBlock: DEPLOYED,
    readContract: new ethers.Contract(ADDRESS, ABI, provider),
  });
  return { s, reads, chain };
}
const blocks = (events) => events.map((e) => e.blockNumber - DEPLOYED);

test("a long history is read in pieces without a gap, a repeat or a missing event, and only once", async () => {
  const offsets = [0, 8_999, 9_000, 17_999, 18_000, 44_899, 44_900, 44_901, 45_000]; // at the edges of the pieces and of the settled part
  const { s, reads, chain } = serviceWith(offsets, 45_000);
  const found = await s.findEvents("ProjectRegistered");
  assert.deepEqual(blocks(found), offsets);
  assert.deepEqual(
    found.map((e) => e.args.projectId),
    offsets.map((_, i) => id(i))
  );
  assert.equal(reads[0][0], DEPLOYED);
  assert.equal(reads.at(-1)[1], chain.latest);
  for (let i = 1; i < reads.length; i++) assert.equal(reads[i][0], reads[i - 1][1] + 1);

  const before = reads.length;
  assert.deepEqual(blocks(await s.findEvents("ProjectRegistered")), offsets);
  assert.equal(reads.length, before + 1, "only the newest part is read again");
});

test("events are matched by name and indexed arguments", async () => {
  const { s } = serviceWith([10, 20_000, 30_000], 30_050);
  assert.deepEqual(blocks(await s.findEvents("ProjectRegistered", id(1))), [20_000]);
  assert.deepEqual(blocks(await s.findEvents("ProjectRegistered", id(9))), []);
  assert.deepEqual(
    (await s.findEvents("RoleChanged", null, ADDRESS)).map((e) => e.args.role),
    ["verifier"]
  );
  assert.equal((await s.findEvents("RoleChanged", null, ethers.ZeroAddress)).length, 0);
});

test("the newest blocks are not remembered, because the network can still replace them", async () => {
  const { s } = serviceWith([17_990], 18_000);
  assert.deepEqual(blocks(await s.findEvents("ProjectRegistered")), [17_990]);
  assert.deepEqual(blocks(s.history.events), [0], "only the role change at deployment is settled");
  assert.ok(s.history.next <= DEPLOYED + 18_000 - 99);
});

test("a failed request is reported, and the next attempt goes on from there", async () => {
  const offsets = [1, 15_000, 39_000],
    { s, reads, chain } = serviceWith(offsets, 40_000);
  chain.failAt = 2;
  await assert.rejects(s.findEvents("ProjectRegistered"), /rate limited/);
  const done = reads.length;
  assert.deepEqual(blocks(await s.findEvents("ProjectRegistered")), offsets);
  assert.equal(reads[done][0], reads[done - 1][1] + 1);
});

test("moving the start of the history, or changing the contract, forgets what was read", async () => {
  const { s } = serviceWith([5, 30_000], 40_000);
  assert.deepEqual(blocks(await s.findEvents("ProjectRegistered")), [5, 30_000]);
  s.deployBlock = DEPLOYED + 20_000;
  assert.deepEqual(blocks(await s.findEvents("ProjectRegistered")), [30_000]);
  s.deployBlock = DEPLOYED;
  s.deployment = { deployedAt: "later" };
  assert.deepEqual(blocks(await s.findEvents("ProjectRegistered")), [5, 30_000]);
});

test("requests at the same time share one reading", async () => {
  const { s, reads } = serviceWith([5, 30_000], 40_000);
  const [a, b] = await Promise.all([s.findEvents("ProjectRegistered"), s.findEvents("ProjectRegistered")]);
  assert.deepEqual(blocks(a), [5, 30_000]);
  assert.deepEqual(blocks(b), [5, 30_000]);
  const settled = reads.filter(([, to]) => to !== DEPLOYED + 40_000);
  assert.equal(new Set(settled.map(String)).size, settled.length);
});
