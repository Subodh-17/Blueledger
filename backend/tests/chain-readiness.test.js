// backend/tests/chain-readiness.test.js — verifies ChainService readiness diagnostics without leaks.
// Covers: missing config, invalid chain ID, unreachable RPC, missing contract code, healthy config, and URL redaction.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const REQUIRED_FUNCTIONS = [
  "admin",
  "registerProject",
  "anchorRecord",
  "reanchorRecord",
  "recordVerification",
  "issueCredits",
  "transfer",
  "retire",
  "getRecord",
  "getProject",
  "batchBalanceOf",
  "setVerifier",
  "setRegistrar",
  "isVerifier",
  "isRegistrar",
  "usedRef",
  "proposeAdmin",
  "acceptAdmin",
  "isBatchFrozen",
  "setBatchFrozen",
  "cancelCredits",
  "batchCancelled",
  "totalCancelled",
];

function loadFresh(envOverrides) {
  const cfgPath = require.resolve("../src/config");
  const chainPath = require.resolve("../src/services/chain");
  delete require.cache[cfgPath];
  delete require.cache[chainPath];
  const saved = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete require.cache[cfgPath];
    delete require.cache[chainPath];
  };
  const cfg = require("../src/config");
  const { ChainService } = require("../src/services/chain");
  return { cfg, svc: new ChainService(), restore };
}

function writeDeployment(dir, extra = {}) {
  const abi = REQUIRED_FUNCTIONS.map((name) => ({ type: "function", name, inputs: [], outputs: [] }));
  const file = path.join(dir, "sepolia-test.json");
  const dep = {
    address: "0x000000000000000000000000000000000000dEaD",
    chainId: 11155111,
    network: "sepolia",
    abi,
    codeHash: ethers.keccak256("0x6001"),
    ...extra,
  };
  fs.writeFileSync(file, JSON.stringify(dep));
  return file;
}

const prodBase = {
  NODE_ENV: "production",
  JWT_SECRET: "x".repeat(48),
  CORS_ORIGINS: "https://blueledger-nine.vercel.app",
  CHAIN_MODE: "keys",
  EXPECTED_CHAIN_ID: "11155111",
};

test("production missing DEPLOYMENT_FILE fails closed without localhost.json fallback or path leak", async () => {
  const { cfg, svc, restore } = loadFresh({ ...prodBase, DEPLOYMENT_FILE: undefined, ETH_RPC_URL: undefined });
  try {
    assert.equal(cfg.chain.deploymentFile, null);
    assert.equal(cfg.chain.rpcUrl, null);
    const st = await svc.init();
    assert.equal(st.ready, false);
    assert.equal(st.connection, "NOT_CONNECTED");
    assert.match(st.error, /DEPLOYMENT_FILE is not configured/);
    assert.doesNotMatch(st.error, /localhost\.json|\/app\//);
    assert.equal(st.rpcEndpoint, null);
  } finally {
    restore();
  }
});

test("missing deployment file redacts full server path and RPC URL path key", async () => {
  const secretPath = path.join(os.tmpdir(), "nonexistent-secret-dir", "sepolia-missing.json");
  const { svc, restore } = loadFresh({
    ...prodBase,
    DEPLOYMENT_FILE: secretPath,
    ETH_RPC_URL: "https://eth-sepolia.g.alchemy.com/v2/SUPER_SECRET_KEY_12345",
  });
  try {
    const st = await svc.init();
    assert.equal(st.ready, false);
    assert.match(st.error, /sepolia-missing\.json/);
    assert.doesNotMatch(st.error, /nonexistent-secret-dir|SUPER_SECRET_KEY_12345/);
    assert.equal(st.rpcEndpoint, "https://eth-sepolia.g.alchemy.com");
  } finally {
    restore();
  }
});

test("invalid/mismatched chain ID is rejected cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-chain-"));
  const depFile = writeDeployment(dir);
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ result: "0x1" }) }); // mainnet != 11155111
  const { svc, restore } = loadFresh({
    ...prodBase,
    DEPLOYMENT_FILE: depFile,
    ETH_RPC_URL: "https://rpc.example.test/v2/secretKey",
  });
  try {
    const st = await svc.init();
    assert.equal(st.ready, false);
    assert.match(st.error, /chain ID mismatch/i);
    assert.equal(st.rpcEndpoint, "https://rpc.example.test");
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
    restore();
  }
});

test("unreachable RPC reports NOT_CONNECTED without leaking secret URL", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-chain-"));
  const depFile = writeDeployment(dir);
  const origFetch = global.fetch;
  global.fetch = async () => {
    throw new Error("ECONNREFUSED");
  };
  const { svc, restore } = loadFresh({
    ...prodBase,
    DEPLOYMENT_FILE: depFile,
    ETH_RPC_URL: "https://rpc.example.test/v2/secretKey999?apikey=abc",
  });
  try {
    const st = await svc.init();
    assert.equal(st.ready, false);
    assert.match(st.error, /RPC endpoint unreachable/i);
    assert.doesNotMatch(st.error, /secretKey999|apikey=abc/);
    assert.equal(st.rpcEndpoint, "https://rpc.example.test");
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
    restore();
  }
});

test("missing contract code at configured address is rejected", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-chain-"));
  const depFile = writeDeployment(dir);
  const origFetch = global.fetch;
  const origGetCode = ethers.JsonRpcProvider.prototype.getCode;
  global.fetch = async () => ({ ok: true, json: async () => ({ result: "0xaa36a7" }) }); // 11155111
  ethers.JsonRpcProvider.prototype.getCode = async () => "0x";
  const { svc, restore } = loadFresh({
    ...prodBase,
    DEPLOYMENT_FILE: depFile,
    ETH_RPC_URL: "https://rpc.example.test/v2/secretKey",
  });
  try {
    const st = await svc.init();
    assert.equal(st.ready, false);
    assert.match(st.error, /No contract code/i);
  } finally {
    ethers.JsonRpcProvider.prototype.getCode = origGetCode;
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
    restore();
  }
});

test("missing ETH_RPC_URL fails closed in production", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-chain-"));
  const depFile = writeDeployment(dir);
  const { svc, restore } = loadFresh({
    ...prodBase,
    DEPLOYMENT_FILE: depFile,
    ETH_RPC_URL: undefined,
  });
  try {
    const st = await svc.init();
    assert.equal(st.ready, false);
    assert.match(st.error, /ETH_RPC_URL is not configured/);
    assert.equal(st.rpcEndpoint, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    restore();
  }
});

test("healthy configuration passes full codeHash, signer, and status validation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-chain-"));
  const depFile = writeDeployment(dir);
  const wallet = ethers.Wallet.createRandom();
  const origFetch = global.fetch;
  const origGetCode = ethers.JsonRpcProvider.prototype.getCode;
  const origGetBlock = ethers.JsonRpcProvider.prototype.getBlockNumber;
  const origCall = ethers.JsonRpcProvider.prototype.call;
  const adminAddr = wallet.address;
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  global.fetch = async () => ({ ok: true, json: async () => ({ result: "0xaa36a7" }) });
  ethers.JsonRpcProvider.prototype.getCode = async () => "0x6001";
  ethers.JsonRpcProvider.prototype.getBlockNumber = async () => 42;
  ethers.JsonRpcProvider.prototype.call = async (tx) => {
    const data = String(tx.data || "");
    if (data.startsWith(ethers.id("admin()").slice(0, 10))) return abiCoder.encode(["address"], [adminAddr]);
    if (data.startsWith(ethers.id("name()").slice(0, 10))) return abiCoder.encode(["string"], ["Blue Carbon"]);
    if (data.startsWith(ethers.id("symbol()").slice(0, 10))) return abiCoder.encode(["string"], ["BCR"]);
    if (data.startsWith(ethers.id("totalIssued()").slice(0, 10))) return abiCoder.encode(["uint256"], [10]);
    if (data.startsWith(ethers.id("totalRetired()").slice(0, 10))) return abiCoder.encode(["uint256"], [3]);
    return "0x";
  };
  const { svc, restore } = loadFresh({
    ...prodBase,
    DEPLOYMENT_FILE: depFile,
    ETH_RPC_URL: "https://rpc.example.test/v2/SUPER_SECRET",
    CHAIN_ADMIN_PRIVATE_KEY: wallet.privateKey,
    CHAIN_VERIFIER_PRIVATE_KEY: ethers.Wallet.createRandom().privateKey,
    CHAIN_REGISTRAR_PRIVATE_KEY: ethers.Wallet.createRandom().privateKey,
  });
  // Inject minimal read methods matching contract ABI
  const origContract = ethers.Contract;
  const { svc: s2, restore: r2 } = (() => {
    restore();
    return loadFresh({
      ...prodBase,
      DEPLOYMENT_FILE: depFile,
      ETH_RPC_URL: "https://rpc.example.test/v2/SUPER_SECRET",
      CHAIN_ADMIN_PRIVATE_KEY: wallet.privateKey,
      CHAIN_VERIFIER_PRIVATE_KEY: ethers.Wallet.createRandom().privateKey,
      CHAIN_REGISTRAR_PRIVATE_KEY: ethers.Wallet.createRandom().privateKey,
    });
  })();
  try {
    assert.ok(origContract);
    // Patch ABI with readContract views so status() works identically to live ABI
    const fullAbi = [
      ...REQUIRED_FUNCTIONS.map((name) =>
        name === "admin"
          ? { type: "function", name, stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }
          : { type: "function", name, inputs: [], outputs: [] }
      ),
      { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
      { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
      { type: "function", name: "totalIssued", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
      { type: "function", name: "totalRetired", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
    ];
    fs.writeFileSync(depFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(depFile, "utf8")), abi: fullAbi }));
    const st = await s2.init();
    assert.equal(st.ready, true);
    assert.equal(st.connection, "CONNECTED");
    assert.equal(st.chainId, 11155111);
    assert.equal(st.blockNumber, 42);
    assert.equal(st.totalIssued, 10);
    assert.equal(st.totalRetired, 3);
    assert.equal(st.rpcEndpoint, "https://rpc.example.test");
    assert.doesNotMatch(JSON.stringify(st), /SUPER_SECRET/);
    assert.ok(svc);
  } finally {
    ethers.JsonRpcProvider.prototype.call = origCall;
    ethers.JsonRpcProvider.prototype.getBlockNumber = origGetBlock;
    ethers.JsonRpcProvider.prototype.getCode = origGetCode;
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
    r2();
  }
});

test("a mistyped chain setting keeps the chain off instead of switching its check off", async () => {
  for (const [name, value] of [
    ["CHAIN_CONFIRMATIONS", "six"],
    ["TX_DROP_GRACE_MS", "2m"],
    ["EXPECTED_CHAIN_ID", "sepolia"],
    ["RPC_TIMEOUT_MS", "0"],
    ["CHAIN_MODE", "key"],
  ]) {
    const { cfg, svc, restore } = loadFresh({ ETH_RPC_URL: "http://127.0.0.1:1", [name]: value });
    try {
      const st = await svc.init();
      assert.deepEqual([st.ready, st.canRead, st.canWrite, st.failedCheck], [false, false, false, "SETTINGS"], name);
      assert.match(st.error, new RegExp(`^${name} must be`));
      assert.ok(cfg.chain.confirmations >= 1 && cfg.chain.dropGraceMs >= 0, "never NaN");
    } finally {
      restore();
    }
  }
});

test("status names the check that failed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-chain-"));
  const origFetch = global.fetch,
    chainIs = (id) => {
      global.fetch = async () => ({ ok: true, json: async () => ({ result: id }) });
    };
  const failed = async (overrides) => {
    const { svc, restore } = loadFresh({ ...prodBase, ETH_RPC_URL: "https://rpc.example.test/", ...overrides });
    try {
      return (await svc.init()).failedCheck;
    } finally {
      restore();
    }
  };
  try {
    const good = writeDeployment(dir);
    assert.equal(await failed({ DEPLOYMENT_FILE: undefined }), "DEPLOYMENT_FILE");
    global.fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    assert.equal(await failed({ DEPLOYMENT_FILE: good }), "RPC");
    chainIs("0x1");
    assert.equal(await failed({ DEPLOYMENT_FILE: good }), "CHAIN_ID");
    assert.equal(await failed({ DEPLOYMENT_FILE: writeDeployment(dir, { abi: [] }) }), "ABI");
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a provider that starts refusing requests does not put its access key into the public status", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcmrv-key-"));
  let refuse = false;
  const server = require("node:http").createServer((req, res) => {
    let body = "";
    req
      .on("data", (d) => {
        body += d;
      })
      .on("end", () => {
        if (refuse) {
          res.writeHead(402);
          return res.end("daily limit reached");
        }
        const reply = ({ id, method }) => ({
          jsonrpc: "2.0",
          id,
          result: method === "eth_chainId" ? "0xaa36a7" : method === "eth_getCode" ? "0x6001" : ethers.ZeroHash,
        });
        const q = JSON.parse(body);
        res.end(JSON.stringify(Array.isArray(q) ? q.map(reply) : reply(q)));
      });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const read = (name, type) => ({ type: "function", name, inputs: [], outputs: [{ type }], stateMutability: "view" });
  const abi = [
    read("admin", "address"),
    ...["name", "symbol", "totalIssued", "totalRetired"].map((n) => read(n, "uint256")),
    ...REQUIRED_FUNCTIONS.filter((n) => n !== "admin").map((name) => ({ type: "function", name, inputs: [], outputs: [] })),
  ];
  const { svc, restore } = loadFresh({
    ...prodBase,
    ETH_RPC_URL: `http://127.0.0.1:${server.address().port}/v3/SECRETKEY123`,
    DEPLOYMENT_FILE: writeDeployment(dir, { abi }),
  });
  try {
    await svc.init();
    assert.equal(svc.canRead, true, svc.error);
    refuse = true;
    const status = await svc.status();
    assert.equal(status.failedCheck, "RPC");
    assert.match(status.error, /402/);
    assert.doesNotMatch(JSON.stringify(status), /SECRETKEY123/);
    await assert.rejects(svc.nonceOf(ethers.ZeroAddress), (e) => !/SECRETKEY123/.test(e.message));
  } finally {
    restore();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
