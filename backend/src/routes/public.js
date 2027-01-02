// backend/src/routes/public.js — public registry, configuration and verification, plus the overview, search and reports of signed-in users.
const router = require("express").Router();
const db = require("../db");
const cfg = require("../config");
const chain = require("../services/chain");
const carbon = require("../services/carbon");
const methodology = require("../services/methodology");
const projects = require("../services/projects");
const registry = require("../services/registry");
const insights = require("../services/insights");
const reports = require("../services/reports");
const { requireRole } = require("../middleware/auth");
const { wrap, HttpError, intParam } = require("../utils/http");
const { VERIFIER, ADMIN, auth } = require("./shared");

// ── Public configuration, registry and verification ──────────────
router.get(
  "/config",
  wrap(async (_req, res) => {
    const out = {
      map: { tileUrl: cfg.map.tileUrl || null, attribution: cfg.map.attribution },
      referenceAccounts: null,
      methodologyVersion: carbon.METHODOLOGY_VERSION,
    };
    if (cfg.showReferenceAccounts) {
      const rows = (
        await db.query(
          `SELECT u.name, u.email, u.role, o.name AS organization FROM users u JOIN organizations o ON o.id=u.organization_id WHERE o.is_synthetic AND u.is_active ORDER BY u.role DESC, u.id LIMIT 12`
        )
      ).rows;
      if (rows.length) out.referenceAccounts = { password: cfg.referencePassword, accounts: rows };
    }
    res.json(out);
  })
);
router.get(
  "/public/registry",
  wrap(async (_req, res) => res.json(await registry.publicRegistry()))
);
router.get(
  "/public/verify/:code",
  wrap(async (req, res) => res.json(await registry.verifyRecord(req.params.code)))
);
router.get(
  "/public/transactions",
  wrap(async (req, res) =>
    res.json({ disclaimer: registry.DISCLAIMER, ...(await registry.transactions({ pageSize: 25, page: req.query.page })) })
  )
);
router.get(
  "/chain/status",
  wrap(async (_req, res) => res.json(await chain.status()))
);
router.get("/carbon/methodology", (req, res) => {
  const m = carbon.describeMethodology(req.query.version);
  if (!m) throw new HttpError(404, "Unknown methodology version");
  res.json(m);
});
router.get(
  "/methodologies",
  wrap(async (_req, res) =>
    res.json({
      methodologies: await Promise.all(
        carbon.definitions.list().map(async (d) => ({
          version: d.version,
          title: d.title,
          status: d.status,
          illustrativeOnly: d.illustrativeOnly,
          approval: await methodology.approvalState(d.version),
        }))
      ),
    })
  )
);
router.get(
  "/methodologies/:version/reviews",
  ...auth,
  requireRole(ADMIN, VERIFIER),
  wrap(async (req, res) =>
    res.json({
      reviews: (
        await db.query(
          "SELECT r.*, u.name AS recorded_by_name FROM methodology_reviews r JOIN users u ON u.id=r.recorded_by WHERE methodology_version=$1 ORDER BY r.id DESC",
          [req.params.version]
        )
      ).rows,
    })
  )
);
router.post(
  "/methodologies/:version/review",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.status(201).json({ review: await methodology.recordReview(req.user, req.params.version, req.body || {}) }))
);
router.get(
  "/projects/:id/determinations",
  ...auth,
  wrap(async (req, res) => {
    await projects.detail(req.user, intParam(req.params.id));
    res.json({ determinations: await methodology.listDeterminations(intParam(req.params.id)) });
  })
);
router.post(
  "/projects/:id/determinations",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) =>
    res.status(201).json({ determination: await methodology.submitDetermination(req.user, intParam(req.params.id), req.body || {}) })
  )
);
router.post(
  "/determinations/:id/review",
  ...auth,
  requireRole(VERIFIER),
  wrap(async (req, res) =>
    res.json({ determination: await methodology.reviewDetermination(req.user, intParam(req.params.id), req.body || {}) })
  )
);

// ── Overview, tasks, search ──────────────────────────────────────
router.get(
  "/overview",
  ...auth,
  wrap(async (req, res) => res.json(await insights.overview(req.user)))
);
// Registry reporting. Any signed-in role may ask; field users are scoped to their own organization inside the service.
router.get(
  "/reports/registry",
  ...auth,
  wrap(async (req, res) => {
    const report = await reports.registryReport(req.user, req.query);
    if (req.query.format === "csv") {
      res.set({
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="registry-report-${report.groupBy}.csv"`,
        "cache-control": "no-store",
      });
      return res.send(reports.toCsv(report));
    }
    if (req.query.format && req.query.format !== "json") throw new HttpError(400, "format must be json or csv");
    res.json(report);
  })
);
router.get(
  "/tasks",
  ...auth,
  wrap(async (req, res) => res.json({ tasks: await insights.tasks(req.user) }))
);
router.get(
  "/search",
  ...auth,
  wrap(async (req, res) => res.json(await insights.search(req.user, req.query.q)))
);

module.exports = router;
