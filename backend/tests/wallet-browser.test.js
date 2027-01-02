// frontend/js/wallet.js against a wallet that behaves like MetaMask: a transaction naming another network than the active one is refused.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "js", "wallet.js"), "utf8");
const HOLDER = "0x00000000000000000000000000000000000000Aa",
  TX = { chainId: 11155111, from: HOLDER, to: "0x00000000000000000000000000000000000000bb", data: "0x1234" };
const fail = (code, message) => Object.assign(new Error(message), { code });

async function signWith({ active = TX.chainId, known = [active], beforeSend = () => {}, decline = false } = {}) {
  const w = { active, sent: [] };
  global.window = {
    ethereum: {
      request: async ({ method, params }) => {
        if (method === "eth_requestAccounts") return [HOLDER.toLowerCase()];
        if (method === "eth_chainId") return `0x${w.active.toString(16)}`;
        if (method === "wallet_switchEthereumChain") {
          const id = Number(params[0].chainId);
          if (!known.includes(id)) throw fail(4902, "Unrecognized chain ID");
          w.active = id;
          return null;
        }
        assert.equal(method, "eth_sendTransaction");
        beforeSend(w);
        if (params[0].chainId !== undefined && Number(params[0].chainId) !== w.active)
          throw fail(-32602, "Provided chainId does not match the currently active chain");
        if (decline) throw fail(4001, "User rejected the request.");
        w.sent.push({ network: w.active, ...params[0] });
        return "0xhash";
      },
    },
  };
  try {
    const { signInWallet } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
    return { w, hash: await signInWallet(TX) };
  } catch (error) {
    return { w, error };
  } finally {
    delete global.window;
  }
}

test("the transaction names its network, and is signed on that network", async () => {
  const { w, hash, error } = await signWith();
  assert.ifError(error);
  assert.equal(hash, "0xhash");
  assert.deepEqual(w.sent, [{ network: TX.chainId, from: HOLDER.toLowerCase(), to: TX.to, data: TX.data, chainId: "0xaa36a7" }]);
  assert.equal((await signWith({ active: 1, known: [1, TX.chainId] })).w.sent[0].network, TX.chainId, "the wallet is switched first");
});

test("nothing is signed when the network changes after the check", async () => {
  const { w, error } = await signWith({
    beforeSend: (x) => {
      x.active = 1;
    },
  });
  assert.match(error.message, /does not match/);
  assert.equal(w.sent.length, 0);
});

test("an unknown network and a refusal are explained, and nothing is signed", async () => {
  const unknown = await signWith({ active: 1, known: [1] });
  assert.match(unknown.error.message, /does not have network 11155111 added/);
  assert.equal(unknown.w.sent.length, 0);
  const declined = await signWith({ decline: true });
  assert.match(declined.error.message, /declined in the wallet/);
  assert.equal(declined.w.sent.length, 0);
});
