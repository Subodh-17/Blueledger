// backend/src/routes/credits.js — carbon assessments, approval, credits and disputes.
const router = require("express").Router();
const db = require("../db");
const credits = require("../services/credits");
const disputes = require("../services/disputes");
const page = require("../utils/page");
const { requireRole } = require("../middleware/auth");
const { wrap, HttpError, intParam } = require("../utils/http");
const { FIELD, VERIFIER, ADMIN, auth, idemKey } = require("./shared");

// ── Carbon assessment, approval, credits ─────────────────────────
router.get(
  "/carbon/calculations",
  ...auth,
  requireRole(VERIFIER, ADMIN),
  wrap(async (req, res) => {
    const where = ["c.is_current"],
      params = [];
    if (["PENDING", "APPROVED", "REJECTED"].includes(req.query.approval)) {
      params.push(req.query.approval);
      where.push(`c.approval_status=$${params.length}`);
    }
    const r = await page.run(
      {
        select: `SELECT c.*, r.code AS record_code, p.code AS project_code, p.name AS project_name, p.ecosystem_type, u.name AS calculated_by_name, a.name AS approved_by_name,
      EXISTS (SELECT 1 FROM carbon_credits k WHERE k.record_id=c.record_id) AS credited`,
        from: `FROM carbon_calculations c JOIN monitoring_records r ON r.id=c.record_id JOIN projects p ON p.id=c.project_id JOIN users u ON u.id=c.calculated_by LEFT JOIN users a ON a.id=c.approved_by`,
        where,
        params,
      },
      page.parse(req.query, { calculated: { sql: "c.calculated_at" } }, "calculated", "c.id")
    );
    res.json({ calculations: r.rows, pagination: r.pagination });
  })
);
router.post(
  "/carbon/calculations/:id/approve",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.json({ calculation: await credits.approve(req.user, intParam(req.params.id), req.body || {}) }))
);
router.post(
  "/carbon/calculations/:id/issue",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.status(201).json(await credits.issue(req.user, intParam(req.params.id), req.body || {})))
);
router.get(
  "/credits",
  ...auth,
  wrap(async (req, res) => res.json(await credits.list(req.user, req.query)))
);
router.get(
  "/credits/:id",
  ...auth,
  wrap(async (req, res) => {
    const id = intParam(req.params.id);
    if (req.user.role === FIELD) {
      // cross-organization access check: project owner or current/previous holder only
      const ok = (
        await db.query(
          `SELECT 1 FROM carbon_credits cc JOIN projects p ON p.id=cc.project_id WHERE cc.id=$1 AND (p.organization_id=$2 OR EXISTS (SELECT 1 FROM credit_events e WHERE e.credit_id=cc.id AND (e.to_org_id=$2 OR e.from_org_id=$2)))`,
          [id, req.user.organization_id]
        )
      ).rows.length;
      if (!ok) throw new HttpError(403, "This credit batch is not associated with your organization");
    }
    res.json(await credits.detail(id));
  })
);
// Disputes against issued credit batches (registry control; see services/disputes.js for what this does and does not do).
router.post(
  "/credits/:id/disputes",
  ...auth,
  wrap(async (req, res) => res.status(201).json(await disputes.raise(req.user, intParam(req.params.id), req.body || {})))
);
router.get(
  "/credits/:id/disputes",
  ...auth,
  wrap(async (req, res) => res.json(await disputes.forCredit(req.user, intParam(req.params.id))))
);
router.get(
  "/disputes",
  ...auth,
  wrap(async (req, res) => res.json(await disputes.list(req.user, req.query)))
);
router.post(
  "/disputes/:id/start-review",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.json(await disputes.startReview(req.user, intParam(req.params.id))))
);
router.post(
  "/disputes/:id/decision",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.json(await disputes.decide(req.user, intParam(req.params.id), req.body || {})))
);
router.post(
  "/disputes/:id/resolve",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.json(await disputes.resolve(req.user, intParam(req.params.id), req.body || {})))
);
router.post(
  "/disputes/:id/withdraw",
  ...auth,
  wrap(async (req, res) => res.json(await disputes.withdraw(req.user, intParam(req.params.id), req.body || {})))
);
// What the holder has to sign when the registry holds no key for them ({ wallet: null } when it does). The request is stored, see credits.requestSignature.
router.post(
  "/credits/:id/:kind(transfer|retire)/prepare",
  ...auth,
  requireRole(FIELD, ADMIN),
  wrap(async (req, res) =>
    res.json(
      await credits.moveCredits(
        req.user,
        intParam(req.params.id),
        req.params.kind === "transfer" ? "TRANSFERRED" : "RETIRED",
        req.body || {},
        idemKey(req),
        { prepareOnly: true }
      )
    )
  )
);
router.post(
  "/credits/:id/transfer",
  ...auth,
  requireRole(FIELD, ADMIN),
  wrap(async (req, res) =>
    res.status(201).json(await credits.moveCredits(req.user, intParam(req.params.id), "TRANSFERRED", req.body || {}, idemKey(req)))
  )
);
router.post(
  "/credits/:id/retire",
  ...auth,
  requireRole(FIELD, ADMIN),
  wrap(async (req, res) =>
    res.status(201).json(await credits.moveCredits(req.user, intParam(req.params.id), "RETIRED", req.body || {}, idemKey(req)))
  )
);
router.post(
  "/credits/:id/cancel",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) =>
    res.status(201).json(await credits.cancelCredits(req.user, intParam(req.params.id), req.body || {}, idemKey(req)))
  )
);

module.exports = router;
