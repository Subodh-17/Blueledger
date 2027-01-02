// backend/src/services/credits.js — carbon estimate -> NCCR approval -> registry credit -> transfer / retirement / cancellation.
const disputes = require("./disputes");
const db = require("../db");
const audit = require("./audit");
const chain = require("./chain");
const ops = require("./chainOps");
const { moves } = require("./chainHandlers");
const crypto = require("crypto");
const page = require("../utils/page");
const carbon = require("./carbon");
const methodology = require("./methodology");
const log = require("../utils/log");
const notify = require("./notify");
const { HttpError, validator } = require("../utils/http");
const { canonical } = require("../utils/hash");
const C = require("./common");

async function calculate(actor, recordId) {
  return db.tx(async (c) => {
    const rec = await C.getRecord(c, recordId, { lock: true });
    if (rec.status !== "VERIFIED") throw new HttpError(409, `A carbon assessment requires a VERIFIED record (record is ${rec.status})`);
    if ((await C.fromPg(c, "SELECT 1 FROM carbon_credits WHERE record_id=$1", [recordId])).length)
      throw new HttpError(409, "Credits were already issued for this record");
    // The issue sends the amount of the assessment it started from, so that assessment must not change underneath it.
    if (
      (
        await c.query(
          "SELECT 1 FROM chain_operations WHERE record_id=$1 AND op_type='CREDIT_ISSUE' AND status NOT IN ('COMPLETED','FAILED')",
          [recordId]
        )
      ).rows.length
    )
      throw new HttpError(409, "Credits for this record are being issued; it cannot be assessed again until that finishes");
    const project = await C.getProject(c, rec.project_id, { lock: true });
    const version =
      project.methodology_version ||
      (project.data_origin === "ILLUSTRATIVE" ? carbon.definitions.DEFAULT_ILLUSTRATIVE : carbon.definitions.DEFAULT_REAL);
    // The assessed period starts where the previous (non-rejected) assessment of the project ended, so no period is counted twice.
    // A period whose canopy was too thin for any removals also ends there when it is rejected: a later good survey must not credit it.
    const history = (
      await c.query(
        `SELECT * FROM carbon_calculations WHERE project_id=$1 AND record_id<>$2 AND is_current AND (approval_status<>'REJECTED' OR inputs->>'canopyGatePassed'='false') ORDER BY period_end`,
        [project.id, recordId]
      )
    ).rows;
    const prev = history.at(-1);
    const period = { start: prev ? prev.period_end : project.start_date, end: rec.activity_date };
    // Otherwise a good survey would also credit the months in which an earlier one found too little canopy.
    const skipped = (
      await c.query(
        `SELECT code FROM monitoring_records r WHERE project_id=$1 AND status='VERIFIED' AND activity_date > $2 AND activity_date < $3
      AND NOT EXISTS (SELECT 1 FROM carbon_calculations k WHERE k.record_id=r.id AND k.is_current) ORDER BY activity_date LIMIT 1`,
        [project.id, period.start, period.end]
      )
    ).rows[0];
    if (skipped)
      throw new HttpError(
        409,
        `Assess the earlier verified record ${skipped.code} first; assessments must follow the order of the surveys`
      );
    const acc = await methodology.acceptedByKind(project.id, c);
    const previous = prev
      ? {
          cumulative: {
            biomassTcPerHa: prev.result?.perHectare?.biomassTcCumulative || 0,
            soilTcPerHa: prev.result?.perHectare?.soilTcCumulative || 0,
          },
          baselineShortfallTCO2e: carbon.baselineOwed(history, acc.BASELINE?.baseline_tco2e_ha_yr),
        }
      : null;
    const est = carbon.estimate(version, {
      project: {
        ...project,
        bufferPercent: acc.NON_PERMANENCE_RISK?.buffer_percent ?? null,
        baselineTco2eHaYr: acc.BASELINE?.baseline_tco2e_ha_yr ?? null,
        leakagePercent: acc.LEAKAGE?.leakage_percent ?? null,
      },
      record: rec,
      period,
      previous,
    });
    await c.query("UPDATE carbon_calculations SET is_current=FALSE, superseded_at=NOW() WHERE record_id=$1 AND is_current", [recordId]);
    const no = Number((await c.query("SELECT COUNT(*) AS n FROM carbon_calculations WHERE record_id=$1", [recordId])).rows[0].n) + 1;
    const pseudo = {
      methodology_version: est.methodologyVersion,
      methodology_hash: est.methodologyHash,
      buffer_percent: est.result.bufferPercent,
      inputs: est.inputs,
      eligible_credits: est.estimate.eligible,
    };
    const iss = await methodology.issuability(pseudo, project, c);
    const blockers = [...est.blockers, ...iss.blockers.filter((b) => !est.blockers.some((x) => x.code === b.code))];
    const { rows } = await c.query(
      `INSERT INTO carbon_calculations (record_id, project_id, methodology_version, methodology_hash, inputs, assumptions, result, estimate_tco2e, low_tco2e, high_tco2e, central_tco2e, conservative_tco2e, buffer_percent,
         eligible_credits, input_hash, calculated_by, assessment_no, period_start, period_end, blockers)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
      [
        recordId,
        project.id,
        est.methodologyVersion,
        est.methodologyHash,
        est.inputs,
        { parametersUsed: est.parametersUsed, methodologyStatus: est.methodologyStatus },
        est.result,
        est.estimate.central,
        est.estimate.low,
        est.estimate.high,
        est.estimate.central,
        est.estimate.conservative,
        est.result.bufferPercent,
        est.estimate.eligible,
        est.inputHash,
        actor.id,
        no,
        est.inputs.periodStart,
        est.inputs.periodEnd,
        JSON.stringify(blockers),
      ]
    );
    await c.query("UPDATE projects SET latest_estimate_tco2e=$1, credit_status=$2, updated_at=NOW() WHERE id=$3", [
      est.estimate.central,
      est.estimate.eligible > 0 && !blockers.length ? "ELIGIBLE" : "NONE",
      project.id,
    ]);
    await audit.record(c, {
      actor,
      action: "CARBON_CALCULATED",
      entityType: "carbon_calculation",
      entityId: rows[0].id,
      projectId: project.id,
      recordId,
      details: {
        methodology: est.methodologyVersion,
        label: "Illustrative estimate",
        assessmentNo: no,
        centralTCO2e: est.estimate.central,
        conservativeTCO2e: est.estimate.conservative,
        eligibleCredits: est.estimate.eligible,
        period: [est.inputs.periodStart, est.inputs.periodEnd],
        blockers: blockers.map((b) => b.code),
        inputHash: est.inputHash,
      },
    });
    await notify.toRole(c, "NCCR_ADMIN", {
      type: "ASSESSMENT_AWAITING_APPROVAL",
      title: `Assessment for ${rec.code} is awaiting approval`,
      body: blockers.length
        ? `${blockers.length} issuance blocker(s) must be resolved first.`
        : `${est.estimate.eligible} whole tonne(s) eligible.`,
      href: "#/assessments",
      entityType: "carbon_calculation",
      entityId: rows[0].id,
      severity: "ACTION",
      dedupeKey: `assessment:${rows[0].id}`,
    });
    return rows[0];
  });
}

async function approve(actor, calcId, body) {
  const v = validator();
  const decision = v.str(body, "decision", { oneOf: ["APPROVED", "REJECTED"] });
  const notes = v.str(body, "notes", { optional: decision === "APPROVED", min: 5, max: 2000 });
  v.done();
  return db.tx(async (c) => {
    const calc = await C.one(c, "SELECT * FROM carbon_calculations WHERE id=$1 FOR UPDATE", [calcId], "Calculation not found");
    if (!calc.is_current) throw new HttpError(409, "This calculation has been superseded by a newer one");
    if (calc.approval_status !== "PENDING") throw new HttpError(409, `Calculation already ${calc.approval_status}`);
    if ((await C.fromPg(c, "SELECT 1 FROM carbon_credits WHERE record_id=$1", [calc.record_id])).length)
      throw new HttpError(409, "Credits already issued for this record");
    const ver = (
      await C.fromPg(
        c,
        "SELECT verifier_id FROM verification_records WHERE record_id=$1 AND decision='VERIFIED' ORDER BY id DESC LIMIT 1",
        [calc.record_id]
      )
    )[0];
    if (!ver) throw new HttpError(409, "Record has no verification decision");
    if (ver.verifier_id === actor.id) throw new HttpError(403, "The verifier of a record cannot also approve its credits");
    if (decision === "APPROVED") {
      const iss = await methodology.issuability(calc, await C.getProject(c, calc.project_id), c);
      if (!iss.ok)
        throw new HttpError(422, `This assessment cannot be approved for issuance: ${iss.blockers.map((b) => b.detail).join("; ")}`, {
          blockers: iss.blockers,
        });
    }
    await c.query("UPDATE carbon_calculations SET approval_status=$1, approved_by=$2, approved_at=NOW(), approval_notes=$3 WHERE id=$4", [
      decision,
      actor.id,
      notes || null,
      calcId,
    ]);
    await c.query("UPDATE projects SET credit_status=$1, updated_at=NOW() WHERE id=$2", [
      decision === "APPROVED" ? "APPROVED" : "NONE",
      calc.project_id,
    ]);
    await audit.record(c, {
      actor,
      action: decision === "APPROVED" ? "NCCR_APPROVED" : "NCCR_REJECTED",
      entityType: "carbon_calculation",
      entityId: calcId,
      projectId: calc.project_id,
      recordId: calc.record_id,
      previousStatus: "PENDING",
      newStatus: decision,
      details: { eligibleCredits: calc.eligible_credits, notes: notes || null },
    });
    await notify.create(c, [calc.calculated_by], {
      type: decision === "APPROVED" ? "ASSESSMENT_APPROVED" : "ASSESSMENT_NOT_APPROVED",
      title: `Assessment ${decision === "APPROVED" ? "approved" : "not approved"}`,
      body: notes || undefined,
      href: `#/records/${calc.record_id}`,
      entityType: "carbon_calculation",
      entityId: calcId,
      dedupeKey: `approval:${calcId}`,
    });
    return { ...calc, approval_status: decision };
  });
}

async function issue(actor, calcId, body = {}) {
  const calc = await C.one(db, "SELECT * FROM carbon_calculations WHERE id=$1", [calcId], "Calculation not found");
  if (!calc.is_current) throw new HttpError(409, "This calculation has been superseded");
  if ((await C.fromPg(db, "SELECT 1 FROM carbon_credits WHERE record_id=$1", [calc.record_id])).length)
    throw new HttpError(409, "Credits were already issued for this record (duplicate issuance blocked)");
  if (calc.approval_status !== "APPROVED")
    throw new HttpError(409, `NCCR approval required before issuance (calculation is ${calc.approval_status})`);
  const rec = await C.getRecord(db, calc.record_id);
  if (rec.status !== "VERIFIED") throw new HttpError(409, "Record is not VERIFIED");
  const project = await C.getProject(db, calc.project_id);
  if (project.status !== "ACTIVE") throw new HttpError(409, "Project is not active");
  const iss = await methodology.issuability(calc, project);
  if (!iss.ok)
    throw new HttpError(422, `Credits cannot be issued: ${iss.blockers.map((b) => b.detail).join("; ")}`, { blockers: iss.blockers });
  const holderOrgId = body.holderOrgId ? Number(body.holderOrgId) : project.organization_id;
  const org = await C.one(db, "SELECT * FROM organizations WHERE id=$1", [holderOrgId], "Holder organization not found");
  if (!org.wallet_address) throw new HttpError(422, "Holder organization has no wallet address");

  const out = await ops.run(
    "CREDIT_ISSUE",
    `issue:${calc.record_id}`,
    { calcId, holderOrgId, quantity: calc.eligible_credits, estimateHash: C.estimateHashOf(calc), adminId: actor.id },
    {
      actor,
      projectId: project.id,
      recordId: rec.id,
      reserve: async (c) => {
        await C.getRecord(c, calc.record_id, { lock: true }); // calculate() takes the same lock
        const now = await C.one(c, "SELECT is_current, approval_status FROM carbon_calculations WHERE id=$1", [calcId]);
        if (!now.is_current || now.approval_status !== "APPROVED") throw new HttpError(409, "This calculation has been superseded");
      },
    }
  );
  const credit = (await db.query("SELECT * FROM carbon_credits WHERE record_id=$1", [calc.record_id])).rows[0];
  return { credit, tx: { txHash: out.tx?.txHash || credit.tx_hash, blockNumber: out.tx?.blockNumber ?? credit.block_number } };
}

/** Funds not already promised to a pending transfer, retirement, or cancellation. */
async function availableBalance(client, creditId, orgId) {
  const bal = (
    await client.query("SELECT balance::float AS b FROM credit_balances WHERE credit_id=$1 AND org_id=$2 FOR UPDATE", [creditId, orgId])
  ).rows[0];
  if (!bal) return { balance: 0, reserved: 0, available: 0 };
  const reserved = Number(
    (
      await client.query(
        "SELECT COALESCE(SUM(amount),0) AS s FROM credit_reservations WHERE credit_id=$1 AND org_id=$2 AND status='ACTIVE'",
        [creditId, orgId]
      )
    ).rows[0].s
  );
  return { balance: bal.b, reserved, available: bal.b - reserved };
}

const insufficient = (a) =>
  new HttpError(
    409,
    `Insufficient available balance (holder has ${a.balance}, of which ${a.reserved} is reserved for pending operations)`,
    { code: "PRECONDITION_FAILED" }
  );
const OP_TYPE = { TRANSFERRED: "CREDIT_TRANSFER", RETIRED: "CREDIT_RETIRE" };
const moved = (creditId, kind, amount, out) => ({
  creditId,
  event: kind,
  amount,
  tx: out.tx?.txHash ? { txHash: out.tx.txHash, blockNumber: out.tx.blockNumber } : null,
});

/** What the holder has to sign, or { txHash } when this movement is already on-chain. An open request for the same movement is reused, so it can never be executed twice. */
async function requestSignature(kind, key, p) {
  if (key && String(key).length > 200) throw new HttpError(400, "Idempotency-Key must be 200 characters or fewer.");
  const same = ({ ref: _ref, ...rest }) => rest;
  const known = (
    await db.query(
      "SELECT * FROM wallet_requests WHERE ref=$1 OR idempotency_key=$2 OR (recorded_at IS NULL AND kind=$3 AND actor_id=$4 AND payload - 'ref' = $5::jsonb) ORDER BY (ref=$1) DESC, (idempotency_key=$2) DESC, created_at LIMIT 1",
      [p.ref, key, kind, p.actorId, JSON.stringify(same(p))]
    )
  ).rows[0];
  if (known && canonical(same(known.payload)) !== canonical(same(p)))
    throw new HttpError(409, "This request identity was already used for a different movement", { code: "IDEMPOTENCY_CONFLICT" });
  const wallet = await moves.prepare(kind, known ? known.payload : p);
  if (wallet.txHash) return wallet;
  await disputes.assertNoHold(db, p.creditId);
  const a = await availableBalance(db, p.creditId, p.fromOrgId);
  // Credits already reserved for this very request are its own: the holder may have to sign again after the network dropped the first transaction.
  const own = known
    ? Number(
        (
          await db.query(
            "SELECT COALESCE(SUM(r.amount),0) AS n FROM credit_reservations r JOIN chain_operations o ON o.id=r.op_id WHERE o.op_ref=$1 AND r.status='ACTIVE'",
            [known.ref]
          )
        ).rows[0].n
      )
    : 0;
  if (a.available + own < p.amount) throw insufficient(a);
  if (!known) {
    const ins = await db.query(
      "INSERT INTO wallet_requests (ref, idempotency_key, kind, credit_id, actor_id, payload) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING ref",
      [p.ref, key, kind, p.creditId, p.actorId, JSON.stringify(p)]
    );
    if (!ins.rows[0]) {
      const winner = (await db.query("SELECT * FROM wallet_requests WHERE idempotency_key=$1 OR ref=$2 LIMIT 1", [key, p.ref])).rows[0];
      if (!winner || canonical(same(winner.payload)) !== canonical(same(p)) || winner.recorded_at != null) {
        throw new HttpError(409, "This request identity was already used for a different or completed movement", {
          code: "IDEMPOTENCY_CONFLICT",
        });
      }
      return moves.prepare(kind, winner.payload);
    }
  }
  return wallet;
}

/** Record a movement the holder signed. It has happened or will happen on-chain, so holds and balances no longer decide; a movement during a dispute is reported to the administrators. */
async function recordSigned(request, tx) {
  const p = request.payload,
    credit = await C.one(db, "SELECT * FROM carbon_credits WHERE id=$1", [p.creditId]);
  const reserve = async (client, opId) => {
    await client.query(
      "INSERT INTO credit_reservations (op_id, credit_id, org_id, amount) VALUES ($1,$2,$3,$4) ON CONFLICT (op_id) DO UPDATE SET status='ACTIVE', updated_at=NOW()",
      [opId, p.creditId, p.fromOrgId, p.amount]
    );
    await client.query("UPDATE chain_operations SET status='SUBMITTED', tx_hash=$2, submitted_at=NOW() WHERE id=$1", [opId, tx.hash]);
    await client.query("INSERT INTO chain_operation_events (op_id, event, detail) VALUES ($1,'SUBMITTED',$2)", [
      opId,
      JSON.stringify({ txHash: tx.hash, from: tx.from || null, nonce: tx.nonce ?? null, attempt: 0, signedBy: "HOLDER" }),
    ]);
    if (await disputes.countActive(client, p.creditId))
      await notify.toRole(client, "NCCR_ADMIN", {
        type: "MOVED_UNDER_DISPUTE",
        severity: "ALERT",
        title: `Credits of batch ${credit.batch_code} moved while under dispute`,
        body: `The holder signed a movement of ${p.amount} credit(s) before the on-chain freeze took effect.`,
        href: `#/credits/${p.creditId}`,
        entityType: "carbon_credit",
        entityId: p.creditId,
        dedupeKey: `heldmove:${request.ref}`,
      });
  };
  // The holder signed again after an earlier transaction was cancelled or dropped: the same operation continues with the new one.
  await db.tx(async (c) => {
    const { rows } = await c.query(
      "SELECT id FROM chain_operations WHERE idempotency_key=$1 AND status IN ('SUBMITTED','FAILED') AND tx_hash IS DISTINCT FROM $2 AND NOT EXISTS (SELECT 1 FROM chain_operation_events e WHERE e.op_id = chain_operations.id AND e.event = 'ON_CHAIN_MISMATCH') AND (locked_until IS NULL OR locked_until < NOW()) FOR UPDATE",
      [request.idempotency_key, tx.hash]
    );
    if (rows[0]) await reserve(c, rows[0].id);
  });
  return moved(
    p.creditId,
    request.kind,
    p.amount,
    await ops.run(OP_TYPE[request.kind], request.idempotency_key, p, {
      actor: { id: p.actorId },
      projectId: credit.project_id,
      recordId: credit.record_id,
      reserve,
      opRef: request.ref,
    })
  );
}

/** Signed movements that no browser reported (closed tab, lost connection, transaction replaced in the wallet), found by their reference. Run by the reconciler. */
async function recordUnreported() {
  const out = { completed: 0, errors: [] };
  // shortcut: 50 per run, longest unchecked first; raise it when thousands of requests stay unsigned
  const { rows } = await db.query(
    `UPDATE wallet_requests SET checked_at=NOW() WHERE ref IN (SELECT ref FROM wallet_requests WHERE recorded_at IS NULL ORDER BY checked_at NULLS FIRST LIMIT 50) RETURNING *`
  );
  for (const request of rows) {
    try {
      // The reference alone proves nothing: the holder can use it for another amount, address or kind of movement.
      const hit = await moves.probe(request.kind, request.payload);
      if (!hit) continue;
      if (hit.status === "UNVERIFIED") throw new Error(hit.reason);
      if (hit.status === "CONFLICT") {
        await db.tx(async (c) => {
          await c.query("UPDATE wallet_requests SET recorded_at=NOW() WHERE ref=$1", [request.ref]);
          await notify.toRole(c, "NCCR_ADMIN", {
            type: "MOVED_DIFFERENTLY",
            severity: "ALERT",
            title: "A holder signed a different movement than requested",
            body: `The registry did not record transaction ${hit.txHash}. The reconciliation report shows the difference.`,
            href: `#/credits/${request.credit_id}`,
            entityType: "carbon_credit",
            entityId: request.credit_id,
            dedupeKey: `mismatch:${request.ref}`,
          });
        });
        continue;
      }
      await recordSigned(request, { hash: hit.txHash });
      out.completed++;
    } catch (e) {
      out.errors.push(`wallet request ${request.ref.slice(0, 10)}: ${e.message}`);
    }
  }
  return out;
}

/**
 * Move credits between holders or retire them. When the registry cannot sign for the holder, the holder signs in their own wallet:
 * with `prepareOnly` the transaction to sign is returned; afterwards the same request with `txHash` records it.
 */
async function moveCredits(actor, creditId, kind, body, idempotencyKey, { prepareOnly = false } = {}) {
  const v = validator();
  const amount = v.num(body, "amount", { int: true, min: 1 });
  const toOrgId = kind === "TRANSFERRED" ? v.num(body, "toOrgId", { int: true, min: 1 }) : undefined;
  const reason = kind === "RETIRED" ? v.str(body, "reason", { min: 5, max: 500 }) : undefined;
  const txHash = v.str(body, "txHash", { optional: true, max: 66 });
  v.done();
  if (txHash && !/^0x[0-9a-fA-F]{64}$/.test(txHash))
    throw new HttpError(400, "Validation failed", { txHash: "must be a transaction hash" });
  const fromOrgId = actor.role === C.ROLES.FIELD ? actor.organization_id : Number(body.fromOrgId);
  if (!fromOrgId)
    throw new HttpError(400, "Validation failed", { fromOrgId: "required for NCCR administrators acting on behalf of a holder" });
  if (kind === "TRANSFERRED" && toOrgId === fromOrgId) throw new HttpError(400, "Cannot transfer to the same organization");

  const credit = await C.one(db, "SELECT * FROM carbon_credits WHERE id=$1", [creditId], "Credit not found");
  const frozen = () =>
    new HttpError(409, "This credit batch is frozen on-chain under dispute; transfers and retirements are paused until it is resolved.", {
      code: "PRECONDITION_FAILED",
    });
  if (!prepareOnly && !txHash) {
    await disputes.assertNoHold(db, creditId); // fail fast; checked again inside the reservation transaction below
    if (credit.is_frozen) throw frozen();
  }
  if (kind === "TRANSFERRED") {
    const to = await C.one(db, "SELECT * FROM organizations WHERE id=$1", [toOrgId], "Destination organization not found");
    if (!to.wallet_address) throw new HttpError(422, "Destination organization has no wallet address");
  }
  const key = `${kind === "TRANSFERRED" ? "transfer" : "retire"}:${creditId}:${actor.id}:${idempotencyKey || crypto.randomUUID()}`;
  const ref = require("ethers").id(key); // unique on-chain reference: the contract refuses to execute the same reference twice
  const payload = { creditId, fromOrgId, toOrgId: toOrgId || null, amount, reason: reason || null, actorId: actor.id, ref };
  const from = await C.one(db, "SELECT wallet_address FROM organizations WHERE id=$1", [fromOrgId], "Holder organization not found");
  if (prepareOnly || txHash) await moves.ready(); // whether the registry can sign is only known once the network is connected
  if (chain.needsWallet(from.wallet_address)) {
    if (!from.wallet_address) throw new HttpError(422, "The holder organization has no wallet address");
    if (!txHash) {
      const wallet = await requestSignature(kind, key, { ...payload, wallet: true });
      if (prepareOnly) return { wallet };
      throw new HttpError(409, "The holder must sign this transaction with their own wallet", {
        code: "WALLET_SIGNATURE_REQUIRED",
        wallet,
      });
    }
    const tx = await moves.signed(txHash);
    const request = (await db.query("SELECT * FROM wallet_requests WHERE ref=$1 AND kind=$2 AND actor_id=$3", [tx.ref, kind, actor.id]))
      .rows[0];
    if (!request || Object.keys(payload).some((k) => k !== "ref" && payload[k] !== request.payload[k]))
      throw new HttpError(409, "The transaction is not the requested movement", { code: "PRECONDITION_FAILED" });
    await moves.check(kind, request.payload, txHash);
    return recordSigned(request, tx);
  }
  if (txHash) throw new HttpError(400, "This holder's transactions are signed by the registry; do not send a transaction hash");
  if (prepareOnly) return { wallet: null };
  const reserve = async (client, opId) => {
    await disputes.assertNoHold(client, creditId);
    const locked = await C.one(client, "SELECT is_frozen FROM carbon_credits WHERE id=$1 FOR SHARE", [creditId], "Credit not found");
    if (locked.is_frozen) throw frozen();
    const a = await availableBalance(client, creditId, fromOrgId);
    if (a.available < amount) throw insufficient(a);
    await client.query(
      `INSERT INTO credit_reservations (op_id, credit_id, org_id, amount) VALUES ($1,$2,$3,$4) ON CONFLICT (op_id) DO UPDATE SET org_id=$3, status='ACTIVE', amount=$4, updated_at=NOW()`,
      [opId, creditId, fromOrgId, amount]
    );
  };
  return moved(
    creditId,
    kind,
    amount,
    await ops.run(OP_TYPE[kind], key, payload, { actor, projectId: credit.project_id, recordId: credit.record_id, reserve, opRef: ref })
  );
}

const CREDIT_COLS = `SELECT cc.*, p.code AS project_code, p.name AS project_name, p.ecosystem_type, p.region, r.code AS record_code, r.uuid AS record_uuid, o.name AS holder_org_name, o.wallet_address AS holder_wallet,
  cal.methodology_version, cal.estimate_tco2e, cal.low_tco2e, cal.high_tco2e, cal.assessment_no`;
const CREDIT_FROM = `FROM carbon_credits cc JOIN projects p ON p.id=cc.project_id JOIN monitoring_records r ON r.id=cc.record_id JOIN organizations o ON o.id=cc.holder_org_id
  JOIN carbon_calculations cal ON cal.id=cc.calculation_id`;
const CREDIT_SQL = `${CREDIT_COLS} ${CREDIT_FROM}`;
const CSORTS = {
  issued: { sql: "cc.issued_at" },
  quantity: { sql: "cc.amount_tonnes" },
  batch: { sql: "cc.batch_code", dir: "ASC" },
  project: { sql: "p.code", dir: "ASC" },
};
async function list(actor, query = {}) {
  const where = [],
    params = [];
  const add = (sql, v) => {
    params.push(v);
    where.push(sql.replaceAll("?", `$${params.length}`));
  };
  if (actor?.role === C.ROLES.FIELD)
    add(
      "(p.organization_id=? OR EXISTS (SELECT 1 FROM credit_balances b WHERE b.credit_id=cc.id AND b.org_id=? AND b.balance>0))",
      actor.organization_id
    );
  if (["ISSUED", "PARTIALLY_RETIRED", "RETIRED", "PARTIALLY_CANCELLED", "CANCELLED"].includes(query.status))
    add("cc.status=?", query.status);
  if (Number(query.projectId) > 0) add("cc.project_id=?", Number(query.projectId));
  if (query.q) add("(cc.batch_code ILIKE ? OR p.code ILIKE ? OR r.code ILIKE ?)", page.like(query.q));
  const pg = page.parse(query, CSORTS, "issued", "cc.id");
  const res = await page.run({ select: CREDIT_COLS, from: CREDIT_FROM, where, params }, pg);
  return { credits: res.rows, pagination: res.pagination };
}

async function detail(creditId, { live = true } = {}) {
  const credit = (await db.query(`${CREDIT_SQL} WHERE cc.id=$1`, [creditId])).rows[0];
  if (!credit) throw new HttpError(404, "Credit not found");
  const events = (
    await db.query(
      `SELECT e.*, fo.name AS from_org, tor.name AS to_org FROM credit_events e LEFT JOIN organizations fo ON fo.id=e.from_org_id LEFT JOIN organizations tor ON tor.id=e.to_org_id WHERE credit_id=$1 ORDER BY e.id`,
      [creditId]
    )
  ).rows;
  const balances = (
    await db.query(
      `SELECT b.org_id, o.name, o.wallet_address, b.balance::float AS balance FROM credit_balances b JOIN organizations o ON o.id=b.org_id WHERE b.credit_id=$1 ORDER BY b.org_id`,
      [creditId]
    )
  ).rows;
  if (live) {
    try {
      for (const b of balances)
        b.onChainBalance = await chain.batchBalance(C.recordChainId({ uuid: credit.record_uuid }), b.wallet_address);
    } catch (e) {
      log.failed("on-chain balances not read: shown without them", { creditId: credit.id })(e);
    }
  }
  // Whether the registry can sign for each holder, or the holder has to use their own wallet.
  for (const b of balances) b.walletSignature = chain.needsWallet(b.wallet_address);
  const activeDisputes = await disputes.countActive(db, creditId);
  return { credit, events, balances, activeDisputes };
}

async function cancelCredits(actor, creditId, body, headerKey) {
  if (actor.role !== C.ROLES.ADMIN) throw new HttpError(403, "Only NCCR admin can cancel credits");
  const v = validator();
  const orgId = v.num(body, "holderOrgId", { int: true, min: 1 });
  const amount = v.num(body, "amount", { int: true, min: 1 });
  const reason = v.str(body, "reason", { min: 5, max: 2000 });
  const disputeId = body.disputeId ? v.num(body, "disputeId", { int: true, min: 1 }) : null;
  v.done();

  const credit = await C.one(db, "SELECT * FROM carbon_credits WHERE id=$1", [creditId], "Credit not found");
  const rec = await C.getRecord(db, credit.record_id);
  const org = await C.one(db, "SELECT * FROM organizations WHERE id=$1", [orgId], "Holder organization not found");
  if (!org.wallet_address) throw new HttpError(422, "Holder organization has no wallet address");
  if (disputeId != null) {
    const disp = await C.one(db, "SELECT id, credit_id, status FROM credit_disputes WHERE id=$1", [disputeId], "Dispute not found");
    if (disp.credit_id !== creditId) throw new HttpError(400, "Dispute does not belong to this credit batch");
    if (disp.status !== "UPHELD")
      throw new HttpError(409, `Credits can be cancelled only for an upheld dispute (this one is ${disp.status})`);
  }
  const ver = (
    await db.query("SELECT verifier_id FROM verification_records WHERE record_id=$1 AND decision='VERIFIED' ORDER BY id DESC LIMIT 1", [
      credit.record_id,
    ])
  ).rows[0];
  if (ver && ver.verifier_id === actor.id)
    throw new HttpError(403, "The verifier of a record cannot cancel its credits (separation of duties)");

  if (headerKey && body.idempotencyKey != null && String(headerKey) !== String(body.idempotencyKey)) {
    throw new HttpError(400, "Idempotency-Key header does not match request body idempotencyKey");
  }
  const idempotencyKey = headerKey ?? body.idempotencyKey;
  if (idempotencyKey != null && !/^[A-Za-z0-9_-]{8,100}$/.test(String(idempotencyKey))) {
    throw new HttpError(400, "idempotencyKey must be 8-100 characters (letters, digits, - or _)");
  }
  const key = `cancel:${creditId}:${disputeId || "admin"}:${idempotencyKey || crypto.randomUUID()}`;
  const ref = require("ethers").id(key);
  const caseHash = crypto
    .createHash("sha256")
    .update(`cancel:${creditId}:${disputeId || "admin"}:${reason}`)
    .digest("hex");
  const caseHash32 = "0x" + caseHash;

  const reserve = async (client, opId) => {
    const a = await availableBalance(client, creditId, orgId);
    if (a.available < amount) {
      throw new HttpError(
        409,
        `Insufficient available balance for this organization (holder has ${a.balance}, of which ${a.reserved} is reserved for pending operations)`,
        { code: "PRECONDITION_FAILED" }
      );
    }
    await client.query(
      `INSERT INTO credit_reservations (op_id, credit_id, org_id, amount) VALUES ($1,$2,$3,$4)
       ON CONFLICT (op_id) DO UPDATE SET org_id=$3, status='ACTIVE', amount=$4, updated_at=NOW()`,
      [opId, creditId, orgId, amount]
    );
  };

  const out = await ops.run(
    "CREDIT_CANCEL",
    key,
    { creditId, holderOrgId: orgId, amount, caseHash: caseHash32, ref, adminId: actor.id, reason, disputeId },
    { actor, projectId: credit.project_id, recordId: rec.id, reserve, opRef: ref }
  );

  return { creditId, cancelledAmount: amount, ref, tx: out.tx };
}

module.exports = { availableBalance, calculate, approve, issue, moveCredits, recordUnreported, cancelCredits, list, detail };
