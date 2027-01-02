// backend/src/services/chainOps.js — durable, idempotent blockchain operations with crash recovery.
//
// CONSISTENCY MODEL (what is and is not guaranteed)
//   PostgreSQL and a blockchain cannot be updated atomically. Every consequential on-chain action is stored as an operation row BEFORE
//   any external side effect, and driven through explicit states:
//     PENDING   intent stored; no transaction known
//     SUBMITTED transaction hash stored
//     CONFIRMED receipt successful at the required depth on the canonical chain; registry update not yet applied
//     COMPLETED registry updated (one database transaction that also records the audit entry)
//     FAILED    rejected/reverted or quarantined; reconciliation watches any unresolved op_ref broadcast until settled
//   RECOVERY INVARIANTS (each is exercised by tests/recovery.test.js & tests/ledger-integrity.test.js)
//     I1  An operation's economic effect happens at most once on-chain: state-based probes (anchor/verify/issue/role) and unique
//         on-chain references (transfer/retire/cancel) make re-submission safe after any crash. Financial op_ref payloads and actors
//         are immutable after creation.
//     I2  The registry applies the effect of a confirmed operation exactly once (finalize is idempotent, COMPLETED is terminal, and all
//         state transitions fence on claim attempt counts).
//     I3  Funds for a transfer/retirement/cancellation are reserved atomically with the operation and kept ACTIVE until on-chain outcome
//         is provably dead or reconciled.
//     I4  A transaction that is dropped or reorganised away is detected (receipt unknown/non-canonical) and re-submitted only after probe
//         shows its effect is absent; CHAIN_CONFIRMATIONS is enforced before finalizing.
//     I5  A timeout never means "failed": it leaves the operation SUBMITTED/PENDING for reconciliation.
const db = require("../db");
const chain = require("./chain");
const { ChainError } = chain;
const { HttpError } = require("../utils/http");
const { canonical } = require("../utils/hash");
const cfg = require("../config");
const log = require("../utils/log");

const handlers = {};
const register = (type, h) => {
  handlers[type] = h;
};

/** Fault injection (tests only): simulates a process crash at a named boundary. A crash leaves state exactly as it was. */
class SimulatedCrash extends Error {
  constructor(point) {
    super(`simulated crash at ${point}`);
    this.point = point;
  }
}
class FenceError extends Error {
  constructor() {
    super("Operation claim superseded by another worker");
  }
}

const testHooks = { fault: null, failFinalizeOnce: false };
function fault(point) {
  const f = testHooks.fault;
  if (f && f.point === point && f.times > 0) {
    f.times--;
    throw new SimulatedCrash(point);
  }
}

// After a restart the chain client no longer knows what it sent. The stored hashes and numbers do.
chain.unsettled = async (from) =>
  (
    await db.query(
      `SELECT e.detail->>'txHash' AS hash, (e.detail->>'nonce')::int AS nonce, e.at FROM chain_operation_events e JOIN chain_operations o ON o.id=e.op_id
   WHERE e.event IN ('SUBMITTED','SUBMITTED_STALE') AND o.status <> 'COMPLETED' AND lower(e.detail->>'from')=lower($1) AND e.detail->>'nonce' IS NOT NULL ORDER BY e.id`,
      [from]
    )
  ).rows.map((r) => ({ ...r, at: r.at.getTime(), accepted: false }));

const LOCK_SECONDS = 120;
const same = (a, b) => canonical(a) === canonical(b);
const isFinancialOp = (type, curOpRef, argOpRef) =>
  curOpRef != null || argOpRef != null || type === "CREDIT_TRANSFER" || type === "CREDIT_RETIRE" || type === "CREDIT_CANCEL";
const logEvent = (opId, event, detail = {}) =>
  db
    .query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,$2,$3)", [opId, event, JSON.stringify(detail)])
    .catch(log.failed("operation event not stored", { opId, event }));

async function claim(key) {
  const { rows } = await db.query(
    `UPDATE chain_operations SET locked_until = NOW() + ($2 || ' seconds')::interval, attempts = attempts + 1, updated_at = NOW()
     WHERE idempotency_key=$1 AND status <> 'COMPLETED' AND (locked_until IS NULL OR locked_until < NOW()) RETURNING *`,
    [key, String(LOCK_SECONDS)]
  );
  return rows[0] || null;
}

async function patch(id, attempts, fields) {
  const cols = Object.keys(fields);
  const { rowCount } = await db.query(
    `UPDATE chain_operations SET ${cols
      .map((c, i) => `${c}=$${i + 3}`)
      .join(", ")}, updated_at=NOW() WHERE id=$1 AND attempts=$2 AND status <> 'COMPLETED'`,
    [id, attempts, ...Object.values(fields)]
  );
  if (rowCount === 0) throw new FenceError();
}

const release = (id, attempts, err) =>
  db.query(
    "UPDATE chain_operations SET locked_until=NULL, last_error=$3, updated_at=NOW() WHERE id=$1 AND attempts=$2 AND status NOT IN ('COMPLETED','FAILED')",
    [id, attempts, err || null]
  );

const releaseFailedLock = (id, attempts) =>
  db.query("UPDATE chain_operations SET locked_until=NULL, updated_at=NOW() WHERE id=$1 AND attempts=$2 AND status='FAILED'", [
    id,
    attempts,
  ]);

const releaseReservation = (id, client = db) =>
  client.query("UPDATE credit_reservations SET status='RELEASED', updated_at=NOW() WHERE op_id=$1 AND status='ACTIVE'", [id]);

async function markSubmitted(op, handle) {
  // The transaction is already broadcast: its hash is stored even when this worker lost its claim (SUBMITTED_STALE), so the
  // worker that now owns the operation can still see it before deciding the operation had no on-chain effect.
  const owned = await db.tx(async (c) => {
    const { rowCount } = await c.query(
      "UPDATE chain_operations SET status='SUBMITTED', tx_hash=$3, submitted_at=NOW(), last_error=NULL, updated_at=NOW() WHERE id=$1 AND attempts=$2 AND status='PENDING'",
      [op.id, op.attempts, handle.hash]
    );
    await c.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,$2,$3)", [
      op.id,
      rowCount ? "SUBMITTED" : "SUBMITTED_STALE",
      JSON.stringify({ txHash: handle.hash, from: handle.from || null, nonce: handle.nonce ?? null, attempt: Number(op.attempts) }),
    ]);
    return rowCount === 1;
  });
  if (!owned) throw new FenceError();
}

// Broadcast intent. Written (and committed) before every submission, so a broadcast whose hash never reached the database
// (crash, database error or lost claim between sending and markSubmitted) still blocks a "provably dead" verdict.
const recordSubmitIntent = (op) =>
  db.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'SUBMIT_INTENT',$2)", [
    op.id,
    JSON.stringify({ attempt: Number(op.attempts) }),
  ]);

/** submit() that settles its intent when the error proves nothing was broadcast. A transient error may follow a broadcast, so it stays unsettled. */
async function submitWithIntent(op, h) {
  await recordSubmitIntent(op);
  try {
    return await h.submit(op.payload, op);
  } catch (e) {
    // Nothing was broadcast when: chain.submit failed before the send (notSent), the node or contract refused it (permanent),
    // or the error is not a ChainError (handler lookups and "network not connected" both happen before any send).
    if (e.notSent || !(e instanceof ChainError) || e.permanent) {
      await db
        .query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'SUBMIT_REJECTED',$2)", [
          op.id,
          JSON.stringify({ attempt: Number(op.attempts) }),
        ])
        .catch(log.failed("operation event not stored", { opId: op.id, event: "SUBMIT_REJECTED" }));
    }
    throw e;
  }
}

/** True when some submission attempt may have broadcast a transaction whose hash was never stored. */
async function hasUnrecordedBroadcast(op) {
  const { rows } = await db.query(
    "SELECT event, detail FROM chain_operation_events WHERE op_id=$1 AND event IN ('SUBMIT_INTENT','SUBMIT_REJECTED','SUBMITTED','SUBMITTED_STALE') ORDER BY id",
    [op.id]
  );
  // One attempt can submit more than once (drop and resubmit), so each outcome settles the earliest open intent of its attempt.
  const open = new Map();
  for (const r of rows) {
    const a = String(r.detail?.attempt);
    if (r.event === "SUBMIT_INTENT") open.set(a, (open.get(a) || 0) + 1);
    else if (open.get(a) > 0) open.set(a, open.get(a) - 1);
  }
  return [...open.values()].some((n) => n > 0);
}

async function markDroppedResubmit(op, reason, graceMs) {
  await db.tx(async (c) => {
    const { rowCount } = await c.query(
      `UPDATE chain_operations SET status='PENDING', tx_hash=NULL, block_number=NULL, block_hash=NULL,
       last_error=$3, updated_at=NOW() WHERE id=$1 AND attempts=$2 AND status='SUBMITTED'`,
      [op.id, op.attempts, `Transaction ${op.tx_hash} was not found after ${graceMs} ms; re-submitting`]
    );
    if (rowCount === 0) throw new FenceError();
    await c.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'DROPPED_RESUBMIT',$2)", [
      op.id,
      JSON.stringify({ previousTxHash: op.tx_hash, reason: reason || "not found" }),
    ]);
  });
}

/**
 * Normalize handler domain probes against CHAIN_CONFIRMATIONS via a single receiptFor gate.
 * null means "effect absent" and is the only result that allows a submission or a "provably dead" verdict; an effect the chain
 * shows but that cannot be tied to a confirmed transaction is { unverified } and holds the operation (and its reservation).
 */
async function verifyProbe(hit) {
  if (!hit) return null;
  if (hit.status === "CONFLICT") {
    return { conflict: true, reason: hit.reason || "On-chain state conflicts with operation payload", txHash: hit.txHash || null };
  }
  if (hit.status === "UNVERIFIED")
    return { unverified: true, reason: hit.reason || "On-chain effect present but unverified", txHash: hit.txHash || null };
  if (hit.status === "FOUND" && hit.txHash) {
    const r = await chain.receiptFor(hit.txHash);
    if (r.status === "CONFIRMED") return { matched: true, tx: r };
    if (r.status === "PENDING") return { pending: true, tx: { txHash: hit.txHash } };
    return { unverified: true, reason: `On-chain effect found in ${hit.txHash}, but its receipt is ${r.status}`, txHash: hit.txHash };
  }
  if (hit.status === "FOUND") return { unverified: true, reason: "On-chain effect found without its transaction", txHash: null };
  return null;
}

/** Hold an operation whose effect the chain shows but cannot be verified: no submission, no FAILED, reservation kept. */
async function holdUnverified(op, hit) {
  await logEvent(op.id, "UNVERIFIED_ON_CHAIN", { reason: hit.reason, txHash: hit.txHash });
  return new HttpError(
    503,
    "The blockchain shows this operation's effect, but it cannot be verified yet. It is held for reconciliation and will not be submitted again.",
    { operationId: Number(op.id), txHash: hit.txHash || undefined, code: "OPERATION_UNVERIFIED" }
  );
}

async function broadcastsOf(op, extraTxHash = null) {
  const { rows } = await db.query(
    "SELECT detail FROM chain_operation_events WHERE op_id=$1 AND event IN ('SUBMITTED','SUBMITTED_STALE','DROPPED_RESUBMIT') ORDER BY id",
    [op.id]
  );
  const byHash = new Map();
  for (const row of rows) {
    const d = row.detail || {};
    const h = d.txHash || d.previousTxHash;
    if (h) {
      const prev = byHash.get(h) || {};
      byHash.set(h, { txHash: h, from: d.from ?? prev.from ?? null, nonce: d.nonce ?? prev.nonce ?? null });
    }
  }
  if (op.tx_hash && !byHash.has(op.tx_hash)) byHash.set(op.tx_hash, { txHash: op.tx_hash, from: null, nonce: null });
  if (extraTxHash && !byHash.has(extraTxHash)) byHash.set(extraTxHash, { txHash: extraTxHash, from: null, nonce: null });
  return [...byHash.values()];
}

async function inspectBroadcasts(op, extraTxHash = null) {
  const list = await broadcastsOf(op, extraTxHash);
  let provablyDead = !(await hasUnrecordedBroadcast(op));
  for (const b of list) {
    const r = await chain.receiptFor(b.txHash);
    if (r.status === "PENDING") return { alivePendingHash: b.txHash, provablyDead: false };
    if (r.status === "CONFIRMED") return { aliveConfirmedHash: b.txHash, provablyDead: false };
    if (r.status === "UNKNOWN") {
      let superseded = false;
      if (b.from && b.nonce != null) {
        const latestNonce = await chain.nonceOf(b.from);
        if (latestNonce > b.nonce) superseded = true;
      }
      if (!superseded) provablyDead = false;
    }
  }
  return { alivePendingHash: null, provablyDead };
}

async function finalizeConfirmed(op, h, txInfo) {
  fault("before_db_transition");
  if (testHooks.failFinalizeOnce) {
    testHooks.failFinalizeOnce = false;
    throw Object.assign(new Error("simulated registry failure"), { registry: true });
  }
  const result = await db.tx(async (c) => {
    const cur = (
      await c.query("SELECT id, status, attempts, result, tx_hash, block_number FROM chain_operations WHERE id=$1 FOR UPDATE", [op.id])
    ).rows[0];
    if (!cur) throw new Error("Operation missing");
    if (cur.status === "COMPLETED") return { alreadyCompleted: true, result: cur.result };
    if (Number(cur.attempts) !== Number(op.attempts)) throw new FenceError();
    const r = await h.finalize(c, op.payload, txInfo || {}, op);
    await c.query("UPDATE credit_reservations SET status='CONSUMED', updated_at=NOW() WHERE op_id=$1 AND status='ACTIVE'", [op.id]);
    const upd = await c.query(
      "UPDATE chain_operations SET status='COMPLETED', result=$2, completed_at=NOW(), locked_until=NULL, last_error=NULL, updated_at=NOW() WHERE id=$1 AND attempts=$3 AND status <> 'COMPLETED'",
      [op.id, JSON.stringify(r ?? {}), op.attempts]
    );
    if (upd.rowCount === 0) throw new FenceError();
    await c.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'COMPLETED',$2)", [
      op.id,
      JSON.stringify({ txHash: txInfo?.txHash || null }),
    ]);
    return r;
  });
  if (result?.alreadyCompleted) return { result: result.result, tx: txInfo };
  return { result, tx: txInfo };
}

async function quarantineMismatch(op, reason, txHash) {
  await db
    .tx(async (c) => {
      const upd = await c.query(
        "UPDATE chain_operations SET status='FAILED', last_error=$2, locked_until=NULL, updated_at=NOW() WHERE id=$1 AND attempts=$3 AND status <> 'COMPLETED'",
        [op.id, `DIVERGENT: ${reason}`, op.attempts]
      );
      if (upd.rowCount === 0) throw new FenceError();
      await c.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'ON_CHAIN_MISMATCH',$2)", [
        op.id,
        JSON.stringify({ reason, txHash: txHash || null }),
      ]);
      await require("./notify").toRole(c, "NCCR_ADMIN", {
        type: "OPERATION_DIVERGENT",
        severity: "ALERT",
        title: `Blockchain operation #${op.id} (${op.op_type.replaceAll("_", " ").toLowerCase()}) has an on-chain mismatch`,
        body: reason,
        href: "#/network",
        entityType: "chain_operation",
        entityId: op.id,
        dedupeKey: `opmismatch:${op.id}`,
      });
    })
    .catch((err) => {
      if (err instanceof FenceError) throw err;
    });
}

/** Reconcile a FAILED op_ref row safely without ever re-submitting on-chain. */
async function reconcileFailedOp(op, h) {
  try {
    const hit = h.probe ? await verifyProbe(await h.probe(op.payload, op)) : null;
    if (hit?.conflict) {
      await quarantineMismatch(op, hit.reason, hit.txHash);
      return { outcome: "CONFLICT", reason: hit.reason, txHash: hit.txHash };
    }
    if (hit?.unverified) {
      await logEvent(op.id, "UNVERIFIED_ON_CHAIN", { reason: hit.reason, txHash: hit.txHash });
      await releaseFailedLock(op.id, op.attempts);
      return { outcome: "UNRESOLVED", reason: hit.reason };
    }
    if (hit?.matched) {
      await logEvent(op.id, "RECONCILED_LATE_MINED", { txHash: hit.tx.txHash });
      await patch(op.id, op.attempts, {
        status: "CONFIRMED",
        tx_hash: hit.tx.txHash || op.tx_hash,
        block_number: hit.tx.blockNumber ?? null,
        block_hash: hit.tx.blockHash ?? null,
        last_error: null,
      });
      op.status = "CONFIRMED";
      const out = await finalizeConfirmed(op, h, hit.tx);
      return { outcome: "COMPLETED", ...out };
    }
    if (hit?.pending) {
      await patch(op.id, op.attempts, { status: "SUBMITTED", tx_hash: hit.tx.txHash, last_error: null });
      await release(op.id, op.attempts, "Transaction awaiting required confirmations");
      return { outcome: "PENDING", txHash: hit.tx.txHash };
    }
    const br = await inspectBroadcasts(op);
    if (br.aliveConfirmedHash) {
      const r = await chain.receiptFor(br.aliveConfirmedHash);
      if (r.status === "CONFIRMED") {
        await patch(op.id, op.attempts, { status: "SUBMITTED", tx_hash: br.aliveConfirmedHash, last_error: null });
        await release(op.id, op.attempts, "Confirmed transaction ready for reconciliation");
        return { outcome: "PENDING", txHash: br.aliveConfirmedHash };
      }
    }
    if (br.alivePendingHash) {
      await patch(op.id, op.attempts, { status: "SUBMITTED", tx_hash: br.alivePendingHash, last_error: null });
      await release(op.id, op.attempts, "Prior broadcast still pending in mempool");
      return { outcome: "PENDING", txHash: br.alivePendingHash };
    }
    if (br.provablyDead) {
      await db.tx(async (c) => {
        const chk = await c.query("SELECT id FROM chain_operations WHERE id=$1 AND attempts=$2 AND status='FAILED' FOR UPDATE", [
          op.id,
          op.attempts,
        ]);
        if (chk.rowCount === 0) throw new FenceError();
        await releaseReservation(op.id, c);
        await c.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'LATE_CHECK_CLOSED','{}')", [op.id]);
        await c.query("UPDATE chain_operations SET locked_until=NULL, updated_at=NOW() WHERE id=$1 AND attempts=$2", [op.id, op.attempts]);
      });
      return { outcome: "DEAD" };
    }
    await releaseFailedLock(op.id, op.attempts);
    return { outcome: "UNRESOLVED" };
  } catch (e) {
    if (e instanceof FenceError)
      throw new HttpError(409, "This operation is already being processed", { operationId: Number(op.id), code: "OPERATION_IN_PROGRESS" });
    await releaseFailedLock(op.id, op.attempts).catch(log.failed("operation lock not released", { opId: op.id }));
    throw e;
  }
}

/** Move one operation as far forward as possible. Throws HttpError describing where it stopped. */
async function drive(op, h) {
  let handle = null,
    txInfo = null;
  try {
    for (let guard = 0; guard < 4; guard++) {
      if (op.status === "PENDING") {
        const hit = h.probe ? await verifyProbe(await h.probe(op.payload, op)) : null;
        if (hit?.conflict) throw Object.assign(new ChainError(hit.reason, { permanent: true }), { conflict: true, txHash: hit.txHash });
        if (hit?.unverified) throw await holdUnverified(op, hit);
        if (hit?.matched) {
          txInfo = hit.tx;
          await patch(op.id, op.attempts, {
            status: "CONFIRMED",
            tx_hash: txInfo?.txHash || null,
            block_number: txInfo?.blockNumber ?? null,
            block_hash: txInfo?.blockHash ?? null,
            last_error: null,
          });
          op.status = "CONFIRMED";
          await logEvent(op.id, "FOUND_ON_CHAIN", { txHash: txInfo?.txHash || null });
        } else if (hit?.pending) {
          await patch(op.id, op.attempts, {
            status: "SUBMITTED",
            tx_hash: hit.tx.txHash,
            submitted_at: op.submitted_at || new Date(),
            last_error: null,
          });
          op.status = "SUBMITTED";
          op.tx_hash = hit.tx.txHash;
          handle = null;
          await logEvent(op.id, "FOUND_PENDING_ON_CHAIN", { txHash: hit.tx.txHash });
        } else {
          fault("before_submit");
          handle = await submitWithIntent(op, h);
          fault("after_submit_before_hash");
          await markSubmitted(op, handle);
          op.status = "SUBMITTED";
          op.tx_hash = handle.hash;
          op.submitted_at = new Date();
          fault("after_hash");
        }
      }
      if (op.status === "SUBMITTED") {
        if (handle) txInfo = await handle.wait();
        else {
          const r = await chain.receiptFor(op.tx_hash);
          if (r.status === "FAILED") throw new ChainError("Transaction reverted", { permanent: true });
          if (r.status === "CONFIRMED") txInfo = r;
          else if (r.status === "PENDING") {
            throw new ChainError("Transaction is still pending or awaiting confirmations", { timeout: true });
          } else {
            const hit = h.probe ? await verifyProbe(await h.probe(op.payload, op)) : null;
            if (hit?.conflict) throw Object.assign(new ChainError(hit.reason, { permanent: true }), { conflict: true, txHash: hit.txHash });
            if (hit?.unverified) throw await holdUnverified(op, hit);
            if (hit?.matched) txInfo = hit.tx;
            else if (hit?.pending) {
              if (hit.tx?.txHash && hit.tx.txHash !== op.tx_hash) {
                await patch(op.id, op.attempts, { tx_hash: hit.tx.txHash });
                op.tx_hash = hit.tx.txHash;
              }
              throw new ChainError("Transaction is still pending or awaiting confirmations", { timeout: true });
            } else if (Date.now() - new Date(op.submitted_at || op.updated_at).getTime() >= cfg.chain.dropGraceMs) {
              // Dropped, replaced or reorganised away, and probe shows effect is absent on-chain: safe to submit again.
              await markDroppedResubmit(op, r.reason || "not found", cfg.chain.dropGraceMs);
              op.status = "PENDING";
              op.tx_hash = null;
              handle = null;
              continue;
            } else throw new ChainError("Transaction is not visible on the network yet", { timeout: true });
          }
        }
        fault("after_confirm");
        await patch(op.id, op.attempts, {
          status: "CONFIRMED",
          tx_hash: txInfo.txHash || op.tx_hash,
          block_number: txInfo.blockNumber ?? null,
          block_hash: txInfo.blockHash ?? null,
          last_error: null,
        });
        op.status = "CONFIRMED";
        await logEvent(op.id, "CONFIRMED", { txHash: txInfo.txHash || op.tx_hash, block: txInfo.blockNumber ?? null });
      }
      if (op.status === "CONFIRMED") {
        if (!txInfo && op.tx_hash)
          txInfo = {
            txHash: op.tx_hash,
            blockNumber: op.block_number == null ? null : Number(op.block_number),
            blockHash: op.block_hash || undefined,
          };
        return await finalizeConfirmed(op, h, txInfo);
      }
    }
    throw new Error(`Unexpected operation state ${op.status}`);
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e; // a crash changes nothing: the operation stays exactly where it was (lock included)
    if (e instanceof FenceError) {
      throw new HttpError(409, "This operation is already being processed", { operationId: Number(op.id), code: "OPERATION_IN_PROGRESS" });
    }
    if (e instanceof HttpError) {
      await release(op.id, op.attempts, e.message).catch(log.failed("operation lock not released", { opId: op.id }));
      await logEvent(op.id, "RETRYABLE_ERROR", { message: e.message });
      throw e;
    }
    if (e instanceof ChainError && e.permanent) {
      try {
        if (e.conflict) {
          await quarantineMismatch(op, e.message, e.txHash);
          throw new HttpError(409, `On-chain reference conflict: ${e.message}`, {
            operationId: Number(op.id),
            code: "OPERATION_DIVERGENT",
          });
        }
        const hit = h.probe ? await verifyProbe(await h.probe(op.payload, op)) : null;
        if (hit?.conflict) {
          await quarantineMismatch(op, hit.reason, hit.txHash);
          throw new HttpError(409, `On-chain reference conflict: ${hit.reason}`, {
            operationId: Number(op.id),
            code: "OPERATION_DIVERGENT",
          });
        }
        if (hit?.unverified) {
          await release(op.id, op.attempts, hit.reason);
          throw await holdUnverified(op, hit);
        }
        if (hit?.matched) {
          await logEvent(op.id, "FOUND_ON_CHAIN", { txHash: hit.tx.txHash });
          await patch(op.id, op.attempts, {
            status: "CONFIRMED",
            tx_hash: hit.tx.txHash || op.tx_hash,
            block_number: hit.tx.blockNumber ?? null,
            block_hash: hit.tx.blockHash ?? null,
            last_error: null,
          });
          op.status = "CONFIRMED";
          return await finalizeConfirmed(op, h, hit.tx);
        }
        if (hit?.pending) {
          await patch(op.id, op.attempts, {
            status: "SUBMITTED",
            tx_hash: hit.tx.txHash,
            submitted_at: op.submitted_at || new Date(),
            last_error: null,
          });
          await release(op.id, op.attempts, "Transaction awaiting required confirmations");
          throw new HttpError(
            503,
            "The transaction was submitted but is not confirmed yet. It will be completed automatically once confirmed.",
            { operationId: Number(op.id), txHash: hit.tx.txHash }
          );
        }
        const br = await inspectBroadcasts(op, e.txHash || null);
        if (br.alivePendingHash || br.aliveConfirmedHash) {
          const liveHash = br.aliveConfirmedHash || br.alivePendingHash;
          await patch(op.id, op.attempts, {
            status: "SUBMITTED",
            tx_hash: liveHash,
            submitted_at: op.submitted_at || new Date(),
            last_error: null,
          });
          await release(op.id, op.attempts, "Prior broadcast transaction still active on network");
          throw new HttpError(
            503,
            "The transaction was submitted but is not confirmed yet. It will be completed automatically once confirmed.",
            { operationId: Number(op.id), txHash: liveHash }
          );
        }
        const upd = await db.query(
          "UPDATE chain_operations SET status='FAILED', last_error=$2, locked_until=NULL, updated_at=NOW() WHERE id=$1 AND attempts=$3 AND status NOT IN ('COMPLETED','FAILED') RETURNING id",
          [op.id, e.message, op.attempts]
        );
        if (upd.rowCount === 0) throw new FenceError();
        if (br.provablyDead) {
          await releaseReservation(op.id);
          await logEvent(op.id, "LATE_CHECK_CLOSED", { message: e.message });
        }
        await logEvent(op.id, "FAILED", { message: e.message, reservationRetained: !br.provablyDead });
        await db
          .tx((c) =>
            require("./notify").toRole(c, "NCCR_ADMIN", {
              type: "OPERATION_FAILED",
              severity: "ALERT",
              title: `Blockchain operation #${op.id} (${op.op_type.replaceAll("_", " ").toLowerCase()}) failed`,
              body: e.message,
              href: "#/network",
              entityType: "chain_operation",
              entityId: op.id,
              dedupeKey: `opfail:${op.id}`,
            })
          )
          .catch(log.failed("administrators not notified", { opId: op.id }));
        throw new HttpError(409, `The blockchain network rejected the transaction: ${e.message}`, {
          operationId: Number(op.id),
          code: "OPERATION_FAILED",
        });
      } catch (inner) {
        if (inner instanceof HttpError) throw inner;
        if (inner instanceof FenceError) {
          throw new HttpError(409, "This operation is already being processed", {
            operationId: Number(op.id),
            code: "OPERATION_IN_PROGRESS",
          });
        }
        // Transient RPC error while re-probing before FAILED: preserve current status & ACTIVE reservation
        await release(op.id, op.attempts, inner.message).catch(log.failed("operation lock not released", { opId: op.id }));
        await logEvent(op.id, "NETWORK_ERROR", { message: inner.message });
        throw new HttpError(
          503,
          `Blockchain network unavailable: ${inner.message}. The operation is stored and will be retried automatically.`,
          { operationId: Number(op.id), txHash: op.tx_hash || undefined }
        );
      }
    }
    await release(op.id, op.attempts, e.message).catch(log.failed("operation lock not released", { opId: op.id }));
    await logEvent(op.id, e instanceof ChainError ? "NETWORK_ERROR" : "REGISTRY_ERROR", { message: e.message });
    if (e instanceof ChainError) {
      throw new HttpError(
        503,
        e.unknown
          ? "It is not known yet whether the blockchain network received the transaction. It will be checked and completed automatically; do not repeat the action."
          : e.timeout
          ? "The transaction was submitted but is not confirmed yet. It will be completed automatically once confirmed."
          : `Blockchain network unavailable: ${e.message}. The operation is stored and will be retried automatically.`,
        { operationId: Number(op.id), txHash: op.tx_hash || undefined }
      );
    }
    console.error("[chainOps] registry update failed for operation", op.id, e.message);
    throw new HttpError(
      503,
      "The transaction is confirmed on the blockchain, but the registry update did not complete. It will be retried automatically.",
      { operationId: Number(op.id), txHash: op.tx_hash || undefined }
    );
  }
}

/**
 * @param meta { actor, projectId, recordId, reserve?: async (client, opId) => void }  reserve() runs in the SAME transaction that stores the operation
 */
async function run(type, key, payload, { actor, projectId, recordId, reserve, opRef } = {}) {
  const h = handlers[type];
  if (!h) throw new Error(`No handler for ${type}`);
  const json = JSON.stringify(payload);
  const incoming = JSON.parse(json);

  const created = await db.tx(async (c) => {
    const ins = await c.query(
      `INSERT INTO chain_operations (idempotency_key, op_type, project_id, record_id, actor_id, payload, op_ref) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT DO NOTHING RETURNING id`,
      [key, type, projectId ?? null, recordId ?? null, actor?.id ?? null, json, opRef ?? null]
    );
    if (ins.rows[0]) {
      if (reserve) await reserve(c, ins.rows[0].id);
      await c.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'STORED',$2)", [
        ins.rows[0].id,
        JSON.stringify({ type }),
      ]);
    }
    return !!ins.rows[0];
  });

  if (created) {
    const op = await claim(key);
    if (!op) throw new HttpError(409, "This operation is already being processed", { code: "OPERATION_IN_PROGRESS" });
    return drive(op, h);
  }

  // Existing operation: inspect & claim atomically under row lock so concurrent callers cannot race FAILED->PENDING or overwrite COMPLETED.
  const action = await db.tx(async (c) => {
    const cur = (
      await c.query(
        "SELECT * FROM chain_operations WHERE idempotency_key=$1 OR ($2::text IS NOT NULL AND op_ref=$2) ORDER BY (idempotency_key=$1) DESC LIMIT 1 FOR UPDATE",
        [key, opRef ?? null]
      )
    ).rows[0];
    if (!cur) throw new Error(`Missing chain_operation for ${key}`);
    if (cur.idempotency_key !== key) {
      throw new HttpError(409, "This on-chain reference is already used by a different operation", {
        operationId: Number(cur.id),
        code: "IDEMPOTENCY_CONFLICT",
      });
    }
    if (cur.status === "COMPLETED") {
      if (!same(cur.payload, incoming)) {
        throw new HttpError(409, "This request identity was already used for a different completed operation", {
          operationId: Number(cur.id),
          code: "IDEMPOTENCY_CONFLICT",
        });
      }
      return {
        kind: "REPLAY",
        out: {
          result: cur.result,
          tx: cur.tx_hash ? { txHash: cur.tx_hash, blockNumber: cur.block_number == null ? null : Number(cur.block_number) } : null,
          replayed: true,
        },
      };
    }

    const financial = isFinancialOp(type, cur.op_ref, opRef);
    const locked = cur.locked_until && new Date(cur.locked_until).getTime() >= Date.now();
    if (cur.status !== "FAILED") {
      if (!same(cur.payload, incoming)) {
        throw new HttpError(409, "A different operation with the same identity is already in progress for this item", {
          operationId: Number(cur.id),
          code: "IDEMPOTENCY_CONFLICT",
        });
      }
      if (locked)
        throw new HttpError(409, "This operation is already being processed", {
          operationId: Number(cur.id),
          code: "OPERATION_IN_PROGRESS",
        });
      const claimed = (
        await c.query(
          `UPDATE chain_operations SET locked_until = NOW() + ($2 || ' seconds')::interval, attempts = attempts + 1, updated_at = NOW()
         WHERE id=$1 AND status <> 'COMPLETED' RETURNING *`,
          [cur.id, String(LOCK_SECONDS)]
        )
      ).rows[0];
      return { kind: "DRIVE", op: claimed };
    }

    // cur.status === "FAILED"
    if (financial) {
      if (!same(cur.payload, incoming)) {
        throw new HttpError(409, "This request identity was already used for a different failed operation", {
          operationId: Number(cur.id),
          code: "IDEMPOTENCY_CONFLICT",
        });
      }
      const mismatch =
        (await c.query("SELECT 1 FROM chain_operation_events WHERE op_id=$1 AND event='ON_CHAIN_MISMATCH' LIMIT 1", [cur.id])).rows.length >
        0;
      if (mismatch) {
        throw new HttpError(409, cur.last_error || "On-chain reference conflict requires manual reconciliation", {
          operationId: Number(cur.id),
          code: "OPERATION_DIVERGENT",
        });
      }
      if (locked)
        throw new HttpError(409, "This operation is already being processed", {
          operationId: Number(cur.id),
          code: "OPERATION_IN_PROGRESS",
        });
      const claimed = (
        await c.query(
          `UPDATE chain_operations SET locked_until = NOW() + ($2 || ' seconds')::interval, attempts = attempts + 1, updated_at = NOW()
         WHERE id=$1 AND status='FAILED' RETURNING *`,
          [cur.id, String(LOCK_SECONDS)]
        )
      ).rows[0];
      return { kind: "RECONCILE_FAILED", op: claimed };
    }

    // Deterministic non-op_ref workflow operation: allow actor/payload recovery under lock when no conflict was flagged.
    if (locked)
      throw new HttpError(409, "This operation is already being processed", { operationId: Number(cur.id), code: "OPERATION_IN_PROGRESS" });
    const restarted = (
      await c.query(
        `UPDATE chain_operations SET status='PENDING', tx_hash=NULL, block_number=NULL, block_hash=NULL, submitted_at=NULL,
       payload=$2, actor_id=$3, last_error=NULL, locked_until = NOW() + ($5 || ' seconds')::interval, attempts = attempts + 1, updated_at=NOW()
       WHERE id=$1 AND status='FAILED' AND attempts=$4 RETURNING *`,
        [cur.id, json, actor?.id ?? null, cur.attempts, String(LOCK_SECONDS)]
      )
    ).rows[0];
    if (!restarted)
      throw new HttpError(409, "This operation is already being processed", { operationId: Number(cur.id), code: "OPERATION_IN_PROGRESS" });
    if (reserve) await reserve(c, restarted.id);
    await c.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'RESTARTED_AFTER_FAILURE','{}')", [restarted.id]);
    return { kind: "DRIVE", op: restarted };
  });

  if (action.kind === "REPLAY") return action.out;
  if (action.kind === "RECONCILE_FAILED") {
    const res = await reconcileFailedOp(action.op, h);
    if (res.outcome === "COMPLETED") return { result: res.result, tx: res.tx };
    if (res.outcome === "PENDING") {
      throw new HttpError(
        503,
        "The transaction was submitted but is not confirmed yet. It will be completed automatically once confirmed.",
        { operationId: Number(action.op.id), txHash: res.txHash }
      );
    }
    if (res.outcome === "CONFLICT") {
      throw new HttpError(409, `On-chain reference conflict: ${res.reason}`, {
        operationId: Number(action.op.id),
        code: "OPERATION_DIVERGENT",
      });
    }
    throw new HttpError(
      409,
      action.op.last_error
        ? `The blockchain network rejected the transaction: ${action.op.last_error}`
        : "This failed operation cannot be restarted under the same identity; reconcile and use a new key.",
      { operationId: Number(action.op.id), code: "OPERATION_FAILED" }
    );
  }
  return drive(action.op, h);
}

/** Resume interrupted operations and watch unresolved FAILED op_ref broadcasts. Safe to call from several processes. */
async function reconcile({ minAgeMs = 0 } = {}) {
  const summary = { examined: 0, completed: 0, failed: 0, stillPending: 0, errors: [] };
  const { rows } = await db.query(
    `SELECT idempotency_key FROM chain_operations WHERE status IN ('PENDING','SUBMITTED','CONFIRMED') AND (locked_until IS NULL OR locked_until < NOW())
       AND updated_at < NOW() - ($1 || ' milliseconds')::interval ORDER BY id LIMIT 50`,
    [String(minAgeMs)]
  );
  for (const r of rows) {
    const op = await claim(r.idempotency_key);
    if (!op) continue;
    summary.examined++;
    const h = handlers[op.op_type];
    try {
      fault("during_reconcile");
      if (!h) {
        const upd = await db.query(
          "UPDATE chain_operations SET status='FAILED', last_error=$2, locked_until=NULL, updated_at=NOW() WHERE id=$1 AND attempts=$3",
          [op.id, `No handler for ${op.op_type}`, op.attempts]
        );
        if (upd.rowCount > 0) await releaseReservation(op.id);
        summary.failed++;
        continue;
      }
      await logEvent(op.id, "RECONCILE_ATTEMPT", { status: op.status });
      await drive(op, h);
      summary.completed++;
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e;
      e.status === 409 ? summary.failed++ : summary.stillPending++;
      summary.errors.push(`#${op.id} ${op.op_type}: ${e.message}`);
    }
  }

  // Pass 2 (separate queue so open operations are never starved): inspect unresolved FAILED op_ref rows for late-mined transactions.
  const failedRows = (
    await db.query(
      `SELECT o.idempotency_key FROM chain_operations o
     WHERE o.status='FAILED' AND o.op_ref IS NOT NULL
       AND (o.locked_until IS NULL OR o.locked_until < NOW())
       AND NOT EXISTS (SELECT 1 FROM chain_operation_events e WHERE e.op_id=o.id AND e.event IN ('ON_CHAIN_MISMATCH','LATE_CHECK_CLOSED'))
       AND (EXISTS (SELECT 1 FROM credit_reservations r WHERE r.op_id=o.id AND r.status='ACTIVE')
            OR EXISTS (SELECT 1 FROM chain_operation_events e WHERE e.op_id=o.id AND e.event IN ('SUBMIT_INTENT','SUBMITTED','SUBMITTED_STALE','DROPPED_RESUBMIT')))
     ORDER BY o.id LIMIT 50`
    )
  ).rows;
  for (const r of failedRows) {
    const op = await claim(r.idempotency_key);
    if (!op || op.status !== "FAILED") continue;
    const h = handlers[op.op_type];
    if (!h) {
      await releaseFailedLock(op.id, op.attempts).catch(log.failed("operation lock not released", { opId: op.id }));
      continue;
    }
    summary.examined++;
    try {
      const res = await reconcileFailedOp(op, h);
      if (res.outcome === "COMPLETED") summary.completed++;
      else if (res.outcome === "CONFLICT") {
        summary.failed++;
        summary.errors.push(`#${op.id} ${op.op_type}: ${res.reason}`);
      } else if (res.outcome === "PENDING" || res.outcome === "UNRESOLVED") summary.stillPending++;
    } catch (e) {
      summary.stillPending++;
      summary.errors.push(`#${op.id} ${op.op_type}: ${e.message}`);
    }
  }

  // Pass 3: movements that a holder signed in their own wallet and no browser reported.
  const signed = await require("./credits").recordUnreported();
  summary.examined += signed.completed + signed.errors.length;
  summary.completed += signed.completed;
  summary.stillPending += signed.errors.length;
  summary.errors.push(...signed.errors);

  // Records whose anchoring was never started (for example the network was down at submission) are retried here too.
  const pending = (
    await db.query(
      "SELECT id FROM monitoring_records WHERE anchor_status='PENDING' AND status IN ('SUBMITTED','UNDER_REVIEW') ORDER BY id LIMIT 50"
    )
  ).rows;
  for (const r of pending) {
    summary.examined++;
    try {
      await require("./records").anchorRecord(null, r.id);
      summary.completed++;
    } catch (e) {
      e.status === 409 ? summary.failed++ : summary.stillPending++;
      summary.errors.push(`record ${r.id}: ${e.message}`);
    }
  }
  if (summary.failed || summary.errors.length) {
    await db
      .tx((c) =>
        require("./notify").toRole(c, "NCCR_ADMIN", {
          type: "RECONCILIATION_PROBLEM",
          severity: "WARNING",
          title: "Reconciliation could not finish some operations",
          body: summary.errors.slice(0, 3).join("; ") || `${summary.failed} operation(s) failed`,
          href: "#/network",
          dedupeKey: `reconcile:${new Date().toISOString().slice(0, 13)}`,
        })
      )
      .catch(log.failed("administrators not notified"));
  }
  return summary;
}

async function counts() {
  const { rows } = await db.query("SELECT status, COUNT(*)::int AS n FROM chain_operations GROUP BY status");
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}
async function backlog() {
  const r = (
    await db.query(`SELECT COUNT(*) FILTER (WHERE status IN ('PENDING','SUBMITTED','CONFIRMED'))::int AS open, COUNT(*) FILTER (WHERE status='FAILED')::int AS failed,
    COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(created_at) FILTER (WHERE status IN ('PENDING','SUBMITTED','CONFIRMED')))), 0)::int AS oldest_open_seconds FROM chain_operations`)
  ).rows[0];
  return { open: r.open, failed: r.failed, oldestOpenSeconds: r.oldest_open_seconds };
}

let timer = null,
  lastProblem = null;
/** One timed run. onRun is told about a run that could not start too: that is when the administrators need the alert. */
async function tick(onRun) {
  let summary;
  try {
    await chain.ensure();
    summary = await reconcile({ minAgeMs: 5000 });
    lastProblem = null;
  } catch (e) {
    if (e.message !== lastProblem) log.warn("reconciliation did not run", { error: e.message }); // once per problem, not once per run
    lastProblem = e.message;
    summary = { failed: 0, errors: [e.message] };
  }
  onRun?.(summary);
}
function startReconciler(onRun) {
  if (timer || cfg.reconcileIntervalMs <= 0) return;
  timer = setInterval(() => {
    tick(onRun).catch(log.failed("reconciliation callback failed"));
  }, cfg.reconcileIntervalMs);
  timer.unref();
}

module.exports = { register, run, reconcile, counts, backlog, startReconciler, tick, testHooks, SimulatedCrash, logEvent };
