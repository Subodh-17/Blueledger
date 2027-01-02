// backend/src/services/chain.js — client for the BlueCarbonRegistry smart contract (ethers v6).
//
// Signing model: the backend signs as configured signing accounts.
//   CHAIN_MODE=local  Local development node only. Uses the node's unlocked accounts: [0] registry administrator,
//                     [1] verifier, [2] registrar. A user whose wallet_address is one of the unlocked accounts signs their own actions.
//   CHAIN_MODE=keys   Uses CHAIN_*_PRIVATE_KEY from the environment (never stored in the repository). The backend
//                     holds no holder keys: holders sign transfers and retirements in their own wallet (prepareFor / holderTx).
//
// Reliability: the deployment artifact is validated (shape, chain ID, contract code, required ABI), RPC calls have a timeout,
// submissions are split into "submit" (returns a transaction hash) and "wait" (receipt), and failures are classified as
// permanent (contract rejection) or transient (network). See chainOps.js for durable operations and reconciliation.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const appCfg = require("../config");
const cfg = appCfg.chain;
const { HttpError } = require("../utils/http");

const DECISION = { VERIFIED: 0, REJECTED: 1, NEEDS_REVISION: 2 };
const REC_STATUS = ["NONE", "ANCHORED", "VERIFIED", "REJECTED", "NEEDS_REVISION", "CREDITED"];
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

/** Free providers answer for at most 10,000 blocks per request; the gap leaves room for blocks that arrive while reading. */
const BLOCKS_PER_READ = 9000;
/** Blocks this far behind the newest one are no longer replaced, so their events can be remembered. */
const SETTLED_AFTER = 100;

/** Permanent = the contract/signer rejected the call (retrying the same call will not help). Transient = network/RPC problem. */
class ChainError extends Error {
  constructor(message, { permanent = false, timeout = false, unknown = false } = {}) {
    super(message);
    this.permanent = permanent;
    this.timeout = timeout;
    this.unknown = unknown;
  }
}
/** A provider's address contains its access key, and the long form of an ethers error quotes that address. */
const publicMessage = (e) => {
  const m = String(e.shortMessage || e.message || "");
  return cfg.rpcUrl ? m.replaceAll(cfg.rpcUrl, redact(cfg.rpcUrl)) : m;
};
function classify(e) {
  const reason = e.reason || e.revert?.args?.[0] || publicMessage(e) || "unknown error";
  if (e instanceof ChainError) return e;
  if (e.code === "TRANSACTION_REPLACED") return new ChainError(`Transaction was replaced or cancelled (${e.reason || "replaced"})`);
  if (e.code === "CALL_EXCEPTION" || e.code === "ACTION_REJECTED" || e.code === "INSUFFICIENT_FUNDS" || e.revert)
    return new ChainError(reason, { permanent: true });
  if (e.code === "NONCE_EXPIRED" || e.code === "REPLACEMENT_UNDERPRICED")
    return new ChainError(
      "Another transaction already holds this account's next transaction number; a new number is read before the next attempt"
    );
  if (e.code === "TIMEOUT") return new ChainError("Timed out waiting for the blockchain network", { timeout: true });
  return new ChainError(`Blockchain network error: ${reason}`);
}

class Mutex {
  constructor() {
    this.tail = Promise.resolve();
  }
  run(fn) {
    const r = this.tail.then(fn, fn);
    this.tail = r.catch(() => {});
    return r;
  }
}

class ChainService {
  constructor() {
    this.ready = false;
    this.error = "not initialised";
    this.lastTry = 0;
    this.mutex = new Mutex();
    this.historyMutex = new Mutex();
    this.history = null;
    this.deployment = null;
    this.canRead = false;
    this.failedCheck = null;
    this.sent = new Map();
    this.unsettled = async () => [];
  }

  async init() {
    this.lastTry = Date.now();
    let step = "SETTINGS"; // the check under way: named in status() when it fails
    try {
      if (cfg.problem) throw new Error(cfg.problem);
      step = "DEPLOYMENT_FILE";
      if (!cfg.deploymentFile) throw new Error("DEPLOYMENT_FILE is not configured for this environment.");
      if (!fs.existsSync(cfg.deploymentFile))
        throw new Error(`Deployment file not found (${path.basename(cfg.deploymentFile)}). Deploy the contract first.`);
      let dep;
      try {
        dep = JSON.parse(fs.readFileSync(cfg.deploymentFile, "utf8"));
      } catch {
        throw new Error("Deployment file is not valid JSON");
      }
      const address = cfg.contractAddress || dep.address;
      if (!ethers.isAddress(address || "")) throw new Error("Deployment file has no valid contract address");
      if (!Array.isArray(dep.abi)) throw new Error("Deployment file has no ABI");
      step = "ABI";
      const names = new Set(dep.abi.filter((f) => f.type === "function").map((f) => f.name));
      const missing = REQUIRED_FUNCTIONS.filter((n) => !names.has(n));
      if (missing.length) throw new Error(`Deployment ABI is missing functions: ${missing.join(", ")}`);

      // Probe the chain ID with a bounded raw call first: ethers' own network detection retries forever when the node is unreachable.
      step = "RPC";
      if (!cfg.rpcUrl) throw new Error("ETH_RPC_URL is not configured for this environment.");
      let probe;
      try {
        probe = await fetch(cfg.rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
          signal: AbortSignal.timeout(appCfg.rpcTimeoutMs),
        });
        if (!probe.ok) throw new Error(`HTTP ${probe.status}`);
      } catch (e) {
        throw new Error(`RPC endpoint unreachable (${e.cause?.code || publicMessage(e)})`);
      }
      const hex = (await probe.json()).result;
      if (!hex) throw new Error("RPC endpoint did not return a chain ID");
      step = "CHAIN_ID";
      this.chainId = Number(BigInt(hex));
      const network = ethers.Network.from(this.chainId);
      const req = new ethers.FetchRequest(cfg.rpcUrl);
      req.timeout = appCfg.rpcTimeoutMs;
      if (this.provider?.destroy) this.provider.destroy();
      // no response cache: after a failed send the next transaction number must be read afresh, not repeated from a moment ago
      this.provider = new ethers.JsonRpcProvider(req, network, { staticNetwork: network, cacheTimeout: -1 });
      if (appCfg.isProd) {
        if (cfg.mode !== "keys") throw new Error("Production requires CHAIN_MODE=keys (service signing keys from the environment)");
        if (!cfg.expectedChainId)
          throw new Error("Production requires EXPECTED_CHAIN_ID so the application never falls back to an unintended network");
        if (this.chainId !== cfg.expectedChainId)
          throw new Error(`Production chain ID mismatch: expected ${cfg.expectedChainId}, the RPC endpoint reports ${this.chainId}`);
        if ([31337, 1337].includes(this.chainId) && !cfg.allowLocalChain)
          throw new Error(
            "Refusing to run production against a local development chain (set ALLOW_LOCAL_CHAIN=1 to override deliberately)"
          );
        if (!dep.codeHash) throw new Error("Production requires a deployment file with a codeHash");
      }
      if (cfg.expectedChainId && this.chainId !== cfg.expectedChainId)
        throw new Error(`Chain ID ${this.chainId} does not match EXPECTED_CHAIN_ID ${cfg.expectedChainId}`);
      if (dep.chainId != null && Number(dep.chainId) !== this.chainId)
        throw new Error(
          `Chain ID mismatch: deployment was made on chain ${dep.chainId} but the RPC endpoint reports chain ${this.chainId}`
        );
      step = "CONTRACT_CODE";
      if ((await this.provider.getCode(address)) === "0x") throw new Error(`No contract code at ${address} on chain ${this.chainId}`);
      if (dep.codeHash && ethers.keccak256(await this.provider.getCode(address)) !== dep.codeHash)
        throw new Error(`The bytecode at ${address} does not match the deployment file (code hash mismatch)`);
      this.address = address;
      this.abi = dep.abi;
      this.deployBlock = dep.deployBlock || 0;
      this.deployment = { network: dep.network, deployedAt: dep.deployedAt, admin: dep.admin, codeHashVerified: !!dep.codeHash };
      this.readContract = new ethers.Contract(address, dep.abi, this.provider);
      this.adminAddress = await this.readContract.admin();

      step = "SIGNING_KEYS"; // everything before this is enough to read the chain
      this.accounts = [];
      if (cfg.mode === "local") {
        this.accounts = await this.provider.listAccounts();
        if (this.accounts.length < 3) throw new Error("Local mode needs at least 3 unlocked accounts (start a local development node)");
        this.roles = { admin: this.accounts[0], verifier: this.accounts[1], registrar: this.accounts[2] };
      } else {
        const mk = (k, n) => {
          if (!k) throw new Error(`${n} is required when CHAIN_MODE=keys`);
          return new ethers.Wallet(k, this.provider);
        };
        this.roles = {
          admin: mk(cfg.adminKey, "CHAIN_ADMIN_PRIVATE_KEY"),
          verifier: mk(cfg.verifierKey, "CHAIN_VERIFIER_PRIVATE_KEY"),
          registrar: mk(cfg.registrarKey, "CHAIN_REGISTRAR_PRIVATE_KEY"),
        };
      }
      const signerAdmin = await this.roles.admin.getAddress();
      if (signerAdmin.toLowerCase() !== this.adminAddress.toLowerCase())
        throw new Error("The configured administrator signing account is not the contract administrator");
      this.ready = this.canRead = true;
      this.error = this.failedCheck = null;
    } catch (e) {
      this.ready = false;
      this.canRead = step === "SIGNING_KEYS";
      this.error = publicMessage(e);
      this.failedCheck = step;
    }
    return this.status();
  }

  /** Reading needs the verified contract only; sending also needs the signing accounts. */
  async ensure({ write = false } = {}) {
    const usable = () => this.ready || (this.canRead && !write);
    if (usable()) return;
    if (Date.now() - this.lastTry > 3000) await this.init();
    if (!usable()) throw new HttpError(503, `Blockchain network not connected: ${this.error}`);
  }

  async status() {
    const base = {
      ready: this.ready,
      connection: this.ready ? "CONNECTED" : "NOT_CONNECTED",
      canRead: this.canRead,
      canWrite: this.ready,
      failedCheck: this.failedCheck,
      error: this.error,
      mode: cfg.mode,
      rpcEndpoint: redact(cfg.rpcUrl),
    };
    if (!this.canRead) return base;
    try {
      return {
        ...base,
        chainId: this.chainId,
        contractAddress: this.address,
        blockNumber: await this.provider.getBlockNumber(),
        admin: this.adminAddress,
        tokenName: await this.readContract.name(),
        tokenSymbol: await this.readContract.symbol(),
        totalIssued: Number(await this.readContract.totalIssued()),
        totalRetired: Number(await this.readContract.totalRetired()),
        deployment: this.deployment,
      };
    } catch (e) {
      this.ready = this.canRead = false;
      this.error = publicMessage(e);
      this.failedCheck = "RPC";
      return { ...base, ready: false, canRead: false, canWrite: false, failedCheck: "RPC", connection: "NOT_CONNECTED", error: this.error };
    }
  }

  signerFor(role, wallet) {
    if (cfg.mode === "local" && wallet) {
      const hit = this.accounts.find((a) => a.address.toLowerCase() === wallet.toLowerCase());
      if (hit) return hit;
    }
    return this.roles[role];
  }
  canSignFor(wallet) {
    return cfg.mode === "local" && !!wallet && this.accounts?.some((a) => a.address.toLowerCase() === wallet.toLowerCase());
  }

  /** True when only the holder can sign: always with service keys, and in local mode for a wallet that the node does not hold. */
  needsWallet(wallet) {
    return cfg.mode === "keys" || (this.ready && !this.canSignFor(wallet));
  }

  /** Send a transaction. Resolves as soon as the network accepted it (transaction hash known); call wait() for the receipt. */
  async submit(role, wallet, method, args) {
    await this.ensure({ write: true });
    return this.mutex.run(async () => {
      const signer = this.signerFor(role, wallet);
      try {
        const contract = this.readContract.connect(signer);
        // Every failure before the actual send is known not to have broadcast anything (notSent).
        let signed;
        try {
          const gasLimit = await contract[method].estimateGas(...args);
          if (signer instanceof ethers.BaseWallet)
            signed = await this.sign(signer, { ...(await contract[method].populateTransaction(...args)), gasLimit });
        } catch (e) {
          throw Object.assign(classify(e), { notSent: true });
        }
        if (signed) return await this.broadcast(signed);
        return this.handleFor(await contract[method](...args), await signer.getAddress()); // CHAIN_MODE=local: the development node signs
      } catch (e) {
        throw classify(e);
      }
    });
  }

  /** Sign with the next free transaction number. Signing here, not in the node, gives the hash before anything is sent. */
  async sign(signer, tx) {
    const from = await signer.getAddress(),
      nonce = await this.nextNonce(from);
    const { from: _from, ...full } = await signer.populateTransaction({ ...tx, nonce });
    const raw = await signer.signTransaction(full);
    return { raw, hash: ethers.keccak256(raw), from, nonce };
  }

  /**
   * The node's pending count, moved past our own transactions that this node does not count yet (load-balanced providers lag).
   * A transaction with an unknown outcome may still arrive, so its number is neither used again (that could replace it) nor
   * skipped (that would stall every later one): the same signed bytes are sent again, and until the network has them nothing new
   * is sent. Only after dropGraceMs, when its operation is also sent again, is the number used for something else; from then on
   * at most one of the two can be mined.
   */
  async nextNonce(from) {
    let nonce = await this.provider.getTransactionCount(from, "pending");
    const sent = new Map((await this.unsettled(from)).map((t) => [t.nonce, t])); // what an earlier process left open
    for (const [n, t] of this.sent.get(from) || [])
      if (n < nonce) this.sent.get(from).delete(n);
      else sent.set(n, t);
    for (let t; (t = sent.get(nonce)); nonce++) {
      if ((await this.receiptFor(t.hash)).status !== "UNKNOWN") continue;
      if (Date.now() - t.at >= cfg.dropGraceMs) break;
      if (t.accepted) continue;
      if (t.raw && (await this.provider.broadcastTransaction(t.raw).catch(() => null))) {
        t.accepted = true;
        continue;
      }
      throw new ChainError(
        "It is not known whether an earlier transaction of this account arrived; nothing new is sent until that is settled"
      );
    }
    return nonce;
  }

  /**
   * Send a signed transaction. An error does not mean that it was not sent, so its hash is looked up, and the same signed
   * bytes are sent once more (a node takes one transaction once). Still unknown: the caller gets the hash, and the operation
   * is settled from the chain later (chainOps.js), never by sending something new now.
   */
  async broadcast({ raw, hash, from, nonce }) {
    const note = (accepted) => {
      if (!this.sent.has(from)) this.sent.set(from, new Map());
      this.sent.get(from).set(nonce, { hash, raw, accepted, at: Date.now() });
    };
    for (const first of [true, false]) {
      let tx;
      try {
        tx = await this.provider.broadcastTransaction(raw);
      } catch (e) {
        tx = await this.provider.getTransaction(hash).catch(() => null);
        // Only a first refusal proves that no node has it: too little money, or another transaction holds the number.
        if (!tx && first && ["INSUFFICIENT_FUNDS", "REPLACEMENT_UNDERPRICED"].includes(e.code))
          throw Object.assign(classify(e), { notSent: true });
      }
      if (tx) {
        note(true);
        return this.handleFor(tx, from);
      }
    }
    note(false);
    return {
      hash,
      from,
      nonce,
      chainId: this.chainId,
      contract: this.address,
      wait: async () => {
        throw Object.assign(
          new ChainError("It is not known whether the network received the transaction", { timeout: true, unknown: true }),
          { txHash: hash }
        );
      },
    };
  }

  /** A broadcast transaction: its identity, and wait() for the receipt at the required depth. */
  handleFor(tx, from) {
    const info = { hash: tx.hash, from, nonce: tx.nonce ?? null, chainId: this.chainId, contract: this.address };
    return {
      ...info,
      wait: async (timeoutMs = appCfg.txConfirmTimeoutMs) => {
        try {
          const rc = await tx.wait(cfg.confirmations, timeoutMs);
          if (!rc || rc.status !== 1) throw new ChainError("Transaction reverted", { permanent: true });
          const blk = await this.provider.getBlock(rc.blockNumber);
          if (!blk || blk.hash !== rc.blockHash)
            throw new ChainError("The block containing the transaction is no longer part of the canonical chain");
          return {
            txHash: rc.hash,
            blockNumber: rc.blockNumber,
            blockHash: rc.blockHash,
            gasUsed: rc.gasUsed.toString(),
            from,
            chainId: this.chainId,
            contract: this.address,
          };
        } catch (e) {
          if (e.code === "TRANSACTION_REPLACED") {
            if (e.reason === "repriced" && e.receipt?.hash) {
              const rep = await this.receiptFor(e.receipt.hash);
              if (rep.status === "CONFIRMED") return rep;
              if (rep.status === "FAILED")
                throw Object.assign(new ChainError("Transaction reverted", { permanent: true }), { txHash: e.receipt.hash });
              throw Object.assign(new ChainError("Transaction is still pending or awaiting confirmations", { timeout: true }), {
                txHash: e.receipt.hash,
              });
            }
            throw Object.assign(new ChainError(`Transaction was ${e.reason || "replaced"}`, { timeout: true }), {
              txHash: e.receipt?.hash,
            });
          }
          throw classify(e);
        }
      },
    };
  }

  /** The transaction a holder has to sign in their own wallet. Estimated from the holder's address first, so a call the contract would refuse is reported before anyone signs. */
  async prepareFor(wallet, method, args) {
    await this.ensure();
    try {
      await this.readContract[method].estimateGas(...args, { from: wallet });
    } catch (e) {
      throw classify(e);
    }
    return { chainId: this.chainId, from: wallet, to: this.address, data: this.readContract.interface.encodeFunctionData(method, args) };
  }

  /** A transaction that calls this contract with a movement reference, whoever sent it. null = the network does not know it (yet). */
  async contractCall(hash) {
    await this.ensure();
    let tx;
    try {
      tx = await this.provider.getTransaction(hash);
    } catch (e) {
      throw classify(e);
    }
    if (!tx) return null;
    const call =
      String(tx.to).toLowerCase() === String(this.address).toLowerCase()
        ? this.readContract.interface.parseTransaction({ data: tx.data })
        : null;
    if (!call?.args.toObject().ref) throw new ChainError("The transaction does not move credits of this registry", { permanent: true });
    return { ...this.handleFor(tx, tx.from), ref: call.args.ref };
  }

  /** The holder's transaction, accepted only when it is exactly this call to this contract from the holder's own address. null = the network does not know it (yet). */
  async holderTx(hash, wallet, method, args) {
    await this.ensure();
    let tx;
    try {
      tx = await this.provider.getTransaction(hash);
    } catch (e) {
      throw classify(e);
    }
    if (!tx) return null;
    const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
    if (
      !same(tx.to, this.address) ||
      !same(tx.from, wallet) ||
      !same(tx.data, this.readContract.interface.encodeFunctionData(method, args))
    )
      throw new ChainError("The transaction is not the requested call from the holder's wallet", { permanent: true });
    return this.handleFor(tx, tx.from);
  }

  /** Status of a transaction as reported by the network: CONFIRMED (success, required depth, canonical block) | FAILED | PENDING (not mined or not deep enough) | UNKNOWN (not found, dropped or reorganised away). */
  async receiptFor(hash) {
    await this.ensure();
    try {
      // Raw JSON-RPC calls: the high-level provider caches lookups for a short time, which would hide a dropped or reorganised transaction.
      const rc = await this.provider.send("eth_getTransactionReceipt", [hash]);
      if (rc) {
        const head = Number(await this.provider.send("eth_blockNumber", [])),
          num = Number(rc.blockNumber);
        const blk = await this.provider.send("eth_getBlockByNumber", [rc.blockNumber, false]);
        if (!blk || blk.hash !== rc.blockHash) return { status: "UNKNOWN", txHash: hash, reason: "reorganised" };
        // Depth before outcome: a failure in a block that can still be reorganised away is not final either.
        if (head - num + 1 < cfg.confirmations) return { status: "PENDING", txHash: hash, confirmations: head - num + 1 };
        if (rc.status !== "0x1") return { status: "FAILED", txHash: hash, blockNumber: num };
        return {
          status: "CONFIRMED",
          txHash: hash,
          blockNumber: num,
          blockHash: rc.blockHash,
          gasUsed: BigInt(rc.gasUsed).toString(),
          from: rc.from,
          chainId: this.chainId,
          contract: this.address,
        };
      }
      return { status: (await this.provider.send("eth_getTransactionByHash", [hash])) ? "PENDING" : "UNKNOWN", txHash: hash };
    } catch (e) {
      throw classify(e);
    }
  }

  registerProject(projectId32, metadataHash) {
    return this.submit("registrar", null, "registerProject", [projectId32, metadataHash]);
  }
  anchorRecord(projectId32, recordId32, contentHash, evidenceRoot) {
    return this.submit("registrar", null, "anchorRecord", [projectId32, recordId32, contentHash, evidenceRoot]);
  }
  reanchorRecord(recordId32, contentHash, evidenceRoot) {
    return this.submit("registrar", null, "reanchorRecord", [recordId32, contentHash, evidenceRoot]);
  }
  recordVerification(recordId32, decision, verificationHash, wallet) {
    return this.submit("verifier", wallet, "recordVerification", [recordId32, DECISION[decision], verificationHash]);
  }
  issueCredits(recordId32, quantity, estimateHash, holder, wallet) {
    return this.submit("admin", wallet, "issueCredits", [recordId32, quantity, estimateHash, holder]);
  }
  async transfer(recordId32, fromWallet, to, amount, ref) {
    await this.ensure();
    if (!this.canSignFor(fromWallet)) throw new ChainError("Transfers must be signed by the holder's own wallet", { permanent: true });
    return this.submit("holder", fromWallet, "transfer", [recordId32, to, amount, ref]);
  }
  async retire(recordId32, holderWallet, amount, reason, ref) {
    await this.ensure();
    if (!this.canSignFor(holderWallet)) throw new ChainError("Retirement must be signed by the holder's own wallet", { permanent: true });
    return this.submit("holder", holderWallet, "retire", [recordId32, amount, reason, ref]);
  }
  /**
   * The contract's events that match a filter, oldest first. Settled history is read once, in pieces, and remembered, so a failure part-way resumes where it stopped.
   * shortcut: the memory is lost at restart (about 300 requests to read one year of Sepolia again), store the events in the database when that gets too slow.
   */
  async events(filter) {
    const topics = await filter.getTopicFilter();
    const all = await this.historyMutex.run(async () => {
      const source = [this.chainId, this.address, this.deployment?.deployedAt, this.deployBlock].join(); // reconnecting to the same contract keeps what was read
      if (this.history?.source !== source) this.history = { source, events: [], next: this.deployBlock };
      const h = this.history,
        latest = await this.provider.getBlockNumber();
      while (latest - h.next >= BLOCKS_PER_READ) {
        const to = Math.min(h.next + BLOCKS_PER_READ - 1, latest - SETTLED_AFTER);
        h.events.push(...(await this.readContract.queryFilter("*", h.next, to)));
        h.next = to + 1;
      }
      return [...h.events, ...(await this.readContract.queryFilter("*", h.next))];
    });
    return all.filter((e) => topics.every((t, i) => t === null || [t].flat().includes(e.topics[i])));
  }
  /** On-chain idempotency: has a transfer/retirement with this reference already executed? */
  async refUsed(ref) {
    await this.ensure();
    try {
      return await this.readContract.usedRef(ref);
    } catch (e) {
      throw classify(e);
    }
  }
  /** The event proving a reference was used (to recover its transaction hash). */
  async findRefEvent(kind, ref) {
    await this.ensure();
    try {
      if (kind === "retireHashed" && !this.hasEvent("CreditsRetiredHashed")) return null; // older deployments have no hashed retirement
      const f =
        kind === "transfer"
          ? this.readContract.filters.CreditsTransferred(null, null, null, null, ref)
          : kind === "cancel"
          ? this.readContract.filters.CreditsCancelled(null, null, null, null, ref)
          : kind === "retireHashed"
          ? this.readContract.filters.CreditsRetiredHashed(null, null, null, null, ref)
          : this.readContract.filters.CreditsRetired(null, null, null, null, ref);
      return (await this.events(f))[0] || null;
    } catch (e) {
      throw classify(e);
    }
  }
  async findAnyRefEvent(ref) {
    for (const kind of ["transfer", "retire", "retireHashed", "cancel"]) {
      const ev = await this.findRefEvent(kind, ref);
      if (ev) return { kind, event: ev };
    }
    return null;
  }
  hasEvent(name) {
    return Array.isArray(this.abi) && this.abi.some((f) => f.type === "event" && f.name === name);
  }
  async nonceOf(address) {
    await this.ensure();
    try {
      return await this.provider.getTransactionCount(address, "latest");
    } catch (e) {
      throw classify(e);
    }
  }
  /** Contract events by name and indexed arguments (null = any), oldest first. Used by recovery to find the transaction behind a state that already holds on-chain. */
  async findEvents(name, ...args) {
    await this.ensure();
    try {
      return await this.events(this.readContract.filters[name](...args));
    } catch (e) {
      throw classify(e);
    }
  }
  async allRefEvents() {
    await this.ensure();
    try {
      const t = await this.events(this.readContract.filters.CreditsTransferred()),
        r = await this.events(this.readContract.filters.CreditsRetired()),
        c = await this.events(this.readContract.filters.CreditsCancelled());
      const rh = this.hasEvent("CreditsRetiredHashed") ? await this.events(this.readContract.filters.CreditsRetiredHashed()) : [];
      return [
        ...rh.map((e) => ({
          kind: "retire",
          ref: e.args.ref,
          tx: e.transactionHash,
          amount: Number(e.args.amount),
          recordId: e.args.recordId,
        })),
        ...t.map((e) => ({
          kind: "transfer",
          ref: e.args.ref,
          tx: e.transactionHash,
          amount: Number(e.args.amount),
          recordId: e.args.recordId,
        })),
        ...r.map((e) => ({
          kind: "retire",
          ref: e.args.ref,
          tx: e.transactionHash,
          amount: Number(e.args.amount),
          recordId: e.args.recordId,
        })),
        ...c.map((e) => ({
          kind: "cancel",
          ref: e.args.ref,
          tx: e.transactionHash,
          amount: Number(e.args.amount),
          recordId: e.args.recordId,
        })),
      ];
    } catch (e) {
      throw classify(e);
    }
  }
  setBatchFrozen(recordId32, frozen, caseHash32, adminWallet) {
    return this.submit("admin", adminWallet, "setBatchFrozen", [recordId32, frozen, caseHash32]);
  }
  cancelCredits(recordId32, holderWallet, amount, caseHash32, ref, adminWallet) {
    return this.submit("admin", adminWallet, "cancelCredits", [recordId32, holderWallet, amount, caseHash32, ref]);
  }
  async pendingAdmin() {
    await this.ensure();
    try {
      return await this.readContract.pendingAdmin();
    } catch (e) {
      throw classify(e);
    }
  }
  proposeAdmin(account) {
    return this.submit("admin", null, "proposeAdmin", [account]);
  }
  /** Current on-chain role holders, reconstructed from RoleChanged events and candidate wallets, confirmed live against the contract. */
  async roleHolders(extraCandidates = []) {
    await this.ensure({ write: true }); // names the service registrar account
    try {
      const seen = new Map();
      const evs = await this.events(this.readContract.filters.RoleChanged()).catch(() => []);
      for (const e of evs) {
        if (e.args?.role && e.args?.account) {
          seen.set(`${e.args.role}:${e.args.account.toLowerCase()}`, { role: e.args.role, account: e.args.account });
        }
      }
      for (const c of extraCandidates) {
        if (c?.role && c?.account) {
          seen.set(`${c.role}:${c.account.toLowerCase()}`, { role: c.role, account: c.account });
        }
      }
      if (Array.isArray(this.deployment?.verifiers)) {
        for (const v of this.deployment.verifiers) if (v) seen.set(`verifier:${v.toLowerCase()}`, { role: "verifier", account: v });
      }
      if (this.deployment?.registrar) {
        seen.set(`registrar:${this.deployment.registrar.toLowerCase()}`, { role: "registrar", account: this.deployment.registrar });
      }
      const holders = [];
      for (const h of seen.values()) {
        const on = h.role === "verifier" ? await this.readContract.isVerifier(h.account) : await this.readContract.isRegistrar(h.account);
        if (on) holders.push(h);
      }
      return {
        admin: await this.readContract.admin(),
        pendingAdmin: await this.readContract.pendingAdmin(),
        serviceRegistrar: await this.roles.registrar.getAddress(),
        holders,
      };
    } catch (e) {
      throw classify(e);
    }
  }
  setVerifier(account, granted) {
    return this.submit("admin", null, "setVerifier", [account, granted]);
  }
  setRegistrar(account, granted) {
    return this.submit("admin", null, "setRegistrar", [account, granted]);
  }

  // ── reads ──
  async getRecord(recordId32) {
    await this.ensure();
    try {
      const r = await this.readContract.getRecord(recordId32);
      return {
        projectId: r.projectId,
        contentHash: r.contentHash,
        evidenceRoot: r.evidenceRoot,
        status: REC_STATUS[Number(r.status)],
        revision: Number(r.revision),
        anchoredAt: Number(r.anchoredAt),
        verifier: r.verifier,
        verifiedAt: Number(r.verifiedAt),
        verificationHash: r.verificationHash,
        estimateHash: r.estimateHash,
        creditQuantity: Number(r.creditQuantity),
        creditHolder: r.creditHolder,
        issuedAt: Number(r.issuedAt),
      };
    } catch (e) {
      throw classify(e);
    }
  }
  async getProject(projectId32) {
    await this.ensure();
    try {
      const p = await this.readContract.getProject(projectId32);
      return { exists: p.exists, active: p.active, metadataHash: p.metadataHash, totalIssued: Number(p.totalIssued) };
    } catch (e) {
      throw classify(e);
    }
  }
  async batchRetired(recordId32) {
    await this.ensure();
    try {
      return Number(await this.readContract.batchRetired(recordId32));
    } catch (e) {
      throw classify(e);
    }
  }
  async batchCancelled(recordId32) {
    await this.ensure();
    try {
      return Number(await this.readContract.batchCancelled(recordId32));
    } catch (e) {
      throw classify(e);
    }
  }
  async totalCancelled() {
    await this.ensure();
    try {
      return Number(await this.readContract.totalCancelled());
    } catch (e) {
      throw classify(e);
    }
  }
  async isBatchFrozen(recordId32) {
    await this.ensure();
    try {
      return await this.readContract.isBatchFrozen(recordId32);
    } catch (e) {
      throw classify(e);
    }
  }
  async batchBalance(recordId32, holder) {
    await this.ensure();
    try {
      return Number(await this.readContract.batchBalanceOf(recordId32, holder));
    } catch (e) {
      throw classify(e);
    }
  }
  async rolesOf(address) {
    await this.ensure();
    return {
      verifier: await this.readContract.isVerifier(address),
      registrar: await this.readContract.isRegistrar(address),
      admin: (await this.readContract.admin()).toLowerCase() === address.toLowerCase(),
    };
  }
}

const redact = (u) => {
  if (!u) return null;
  try {
    const parsed = new URL(u);
    return parsed.origin;
  } catch {
    return "<invalid-rpc-url>";
  }
};

module.exports = new ChainService();
module.exports.ChainService = ChainService;
module.exports.ChainError = ChainError;
