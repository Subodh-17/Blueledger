// backend/src/services/chainOpsStore.js — what chainOps.js reads and writes about one operation: its claim, its state, its
// broadcast history, and the check of an effect the chain shows. The rules (I1 to I5) are described in chainOps.js.
const db = require("../db");
const chain = require("./chain");
const { ChainError } = chain;
const { HttpError } = require("../utils/http");
const { canonical } = require("../utils/hash");
const log = require("../utils/log");

class FenceError extends Error {
  constructor() {
    super("Operation claim superseded by another worker");
  }
}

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

module.exports = {
  FenceError,
  LOCK_SECONDS,
  same,
  isFinancialOp,
  logEvent,
  claim,
  patch,
  release,
  releaseFailedLock,
  releaseReservation,
  markSubmitted,
  submitWithIntent,
  markDroppedResubmit,
  verifyProbe,
  holdUnverified,
  inspectBroadcasts,
};
