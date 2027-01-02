// backend/src/routes/admin.js — registry activity, notifications, runtime settings, on-chain roles and the audit log.
const router = require("express").Router();
const { isAddress } = require("ethers");
const db = require("../db");
const chain = require("../services/chain");
const ops = require("../services/chainOps");
const notify = require("../services/notify");
const settings = require("../services/settings");
const registry = require("../services/registry");
const insights = require("../services/insights");
const audit = require("../services/audit");
const page = require("../utils/page");
const { requireRole } = require("../middleware/auth");
const { wrap, HttpError, intParam } = require("../utils/http");
const { VERIFIER, ADMIN, auth, idemKey } = require("./shared");

// ── Registry activity, administration, audit ─────────────────────
router.get(
  "/chain/transactions",
  ...auth,
  wrap(async (req, res) => res.json(await registry.transactions(req.query)))
);
router.get(
  "/chain/operations",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    const where = [],
      params = [];
    if (["PENDING", "SUBMITTED", "CONFIRMED", "COMPLETED", "FAILED"].includes(req.query.status)) {
      params.push(req.query.status);
      where.push(`o.status=$${params.length}`);
    }
    const r = await page.run(
      {
        select:
          "SELECT o.id, o.op_type, o.status, o.tx_hash, o.attempts, o.last_error, o.created_at, o.updated_at, o.completed_at, p.code AS project_code, r.code AS record_code",
        from: "FROM chain_operations o LEFT JOIN projects p ON p.id=o.project_id LEFT JOIN monitoring_records r ON r.id=o.record_id",
        where,
        params,
      },
      page.parse(req.query, { created: { sql: "o.id" } }, "created", "o.id")
    );
    res.json({ operations: r.rows, pagination: r.pagination });
  })
);
router.get(
  "/admin/stats",
  ...auth,
  requireRole(ADMIN, VERIFIER),
  wrap(async (_req, res) => res.json({ stats: await registry.adminStats(), chain: await chain.status() }))
);
// ── notifications, runtime settings, on-chain roles ──
router.get(
  "/notifications",
  ...auth,
  wrap(async (req, res) =>
    res.json(await notify.list(req.user, { unread: req.query.unread === "1", page: req.query.page, pageSize: req.query.pageSize }))
  )
);
router.post(
  "/notifications/read",
  ...auth,
  wrap(async (req, res) => res.json({ marked: await notify.markRead(req.user, req.body || {}) }))
);
router.get(
  "/settings",
  ...auth,
  requireRole(ADMIN),
  wrap(async (_req, res) => res.json({ settings: await settings.list() }))
);
router.get(
  "/settings/history",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.json({ history: await settings.history(req.query.key) }))
);
router.put(
  "/settings/:key",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.json(await settings.set(req.user, req.params.key, req.body?.value, req.body?.reason)))
);
router.delete(
  "/settings/:key",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.json(await settings.reset(req.user, req.params.key, req.body?.reason)))
);
router.get(
  "/chain/roles",
  ...auth,
  requireRole(ADMIN),
  wrap(async (_req, res) => {
    const auditCandidates = (
      await db.query(
        "SELECT DISTINCT details->>'account' AS account, details->>'role' AS role FROM audit_logs WHERE action='CHAIN_ROLE_CHANGED' AND details->>'account' IS NOT NULL"
      )
    ).rows;
    const wallets = (await db.query("SELECT lower(wallet_address) AS w, name, role FROM users WHERE wallet_address IS NOT NULL")).rows;
    const userCandidates = wallets.map((u) => ({ account: u.w, role: u.role === "VERIFIER" ? "verifier" : "registrar" }));
    const r = await chain.roleHolders([...auditCandidates, ...userCandidates]);
    const owner = (a) => wallets.find((u) => u.w === String(a).toLowerCase());
    res.json({
      ...r,
      holders: r.holders.map((h) => ({
        ...h,
        user: owner(h.account) ? { name: owner(h.account).name, role: owner(h.account).role } : null,
      })),
      adminUser: owner(r.admin)?.name || null,
    });
  })
);
router.post(
  "/chain/roles",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    const { account, role, granted } = req.body || {};
    if (!isAddress(account || "")) throw new HttpError(400, "A valid wallet address is required");
    if (!["verifier", "registrar"].includes(role) || typeof granted !== "boolean")
      throw new HttpError(400, "role must be 'verifier' or 'registrar' and granted must be true or false");
    const out = await ops.run(
      "ROLE_CHANGE",
      `role:${req.user.id}:${idemKey(req)}`,
      { userId: null, account, role, granted },
      { actor: req.user }
    );
    res.json({ ok: true, tx: out.tx?.txHash || null, roles: await chain.rolesOf(account) });
  })
);
router.post(
  "/chain/admin/propose",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    const { account } = req.body || {};
    if (!isAddress(account || "")) throw new HttpError(400, "A valid wallet address is required");
    const out = await ops.run("ADMIN_PROPOSE", `propose:${req.user.id}:${idemKey(req)}`, { account }, { actor: req.user });
    res.json({
      ok: true,
      tx: out.tx?.txHash || null,
      note: "The proposed account must accept from its own wallet (acceptAdmin) before control changes.",
    });
  })
);
router.post(
  "/system/alerts/check",
  ...auth,
  requireRole(ADMIN),
  wrap(async (_req, res) => res.json({ raised: await require("../services/alerts").check() }))
);
router.get(
  "/system/consistency",
  ...auth,
  requireRole(ADMIN),
  wrap(async (_req, res) => res.json(await require("../services/consistency").check()))
);
router.get(
  "/chain/operations/:id/events",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) =>
    res.json({
      events: (await db.query("SELECT at, event, detail FROM chain_operation_events WHERE op_id=$1 ORDER BY id", [intParam(req.params.id)]))
        .rows,
    })
  )
);
router.get(
  "/system/status",
  ...auth,
  requireRole(ADMIN),
  wrap(async (_req, res) => res.json(await insights.systemStatus()))
);
router.post(
  "/system/reconcile-evidence",
  ...auth,
  requireRole(ADMIN),
  wrap(async (_req, res) => res.json(await require("../services/ipfs").processPending({ force: true })))
);
router.post(
  "/system/reconcile",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    await chain.ensure();
    const summary = await ops.reconcile();
    await db.tx((c) => audit.record(c, { actor: req.user, action: "RECONCILIATION_RUN", entityType: "system", details: summary }));
    res.json(summary);
  })
);
const ASORT = { created: { sql: "a.id" } };
router.get(
  "/audit",
  ...auth,
  requireRole(ADMIN, VERIFIER),
  wrap(async (req, res) => {
    const where = [],
      params = [];
    const add = (sql, v) => {
      params.push(v);
      where.push(sql.replaceAll("?", `$${params.length}`));
    };
    if (Number(req.query.projectId) > 0) add("a.project_id=?", Number(req.query.projectId));
    if (Number(req.query.recordId) > 0) add("a.record_id=?", Number(req.query.recordId));
    if (Number(req.query.actorId) > 0) add("a.actor_id=?", Number(req.query.actorId));
    if (req.query.action) add("a.action=?", String(req.query.action).slice(0, 40));
    if (req.query.entity) add("a.entity_type=?", String(req.query.entity).slice(0, 30));
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "")) add("a.created_at >= ?::date", req.query.from);
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "")) add("a.created_at < (?::date + 1)", req.query.to);
    const r = await page.run(
      {
        select: "SELECT a.*, p.code AS project_code, r.code AS record_code",
        from: "FROM audit_logs a LEFT JOIN projects p ON p.id=a.project_id LEFT JOIN monitoring_records r ON r.id=a.record_id",
        where,
        params,
      },
      page.parse({ pageSize: 50, ...req.query }, ASORT, "created", "a.id")
    );
    res.json({ entries: r.rows, pagination: r.pagination });
  })
);
router.get(
  "/audit/verify",
  ...auth,
  requireRole(ADMIN),
  wrap(async (_req, res) => res.json(await audit.verifyChain()))
);

module.exports = router;
