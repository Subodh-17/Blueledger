// backend/src/routes/records.js — monitoring records, evidence, geospatial imports and species.
const router = require("express").Router();
const db = require("../db");
const records = require("../services/records");
const evidence = require("../services/evidence");
const credits = require("../services/credits");
const geospatial = require("../services/geospatial");
const species = require("../services/species");
const storage = require("../services/storage");
const { requireRole } = require("../middleware/auth");
const { wrap, HttpError, intParam } = require("../utils/http");
const { FIELD, VERIFIER, ADMIN, uploadFile, auth } = require("./shared");

// ── Monitoring records ───────────────────────────────────────────
router.get(
  "/records",
  ...auth,
  wrap(async (req, res) => res.json(await records.list(req.user, req.query)))
);
router.post(
  "/records",
  ...auth,
  requireRole(FIELD),
  wrap(async (req, res) => res.status(201).json({ record: await records.create(req.user, req.body || {}) }))
);
router.get(
  "/records/:id",
  ...auth,
  wrap(async (req, res) => res.json(await records.get(req.user, intParam(req.params.id))))
);
router.put(
  "/records/:id",
  ...auth,
  requireRole(FIELD),
  wrap(async (req, res) => res.json({ record: await records.update(req.user, intParam(req.params.id), req.body || {}) }))
);
router.post(
  "/records/:id/submit",
  ...auth,
  requireRole(FIELD),
  wrap(async (req, res) => res.json({ record: await records.submit(req.user, intParam(req.params.id)) }))
);
router.post(
  "/records/:id/anchor",
  ...auth,
  requireRole(ADMIN, VERIFIER),
  wrap(async (req, res) => res.json({ record: await records.anchorRecord(req.user, intParam(req.params.id)) }))
);
router.post(
  "/records/:id/start-review",
  ...auth,
  requireRole(VERIFIER),
  wrap(async (req, res) => res.json({ record: await records.startReview(req.user, intParam(req.params.id)) }))
);
router.post(
  "/records/:id/decision",
  ...auth,
  requireRole(VERIFIER),
  wrap(async (req, res) => res.json(await records.decide(req.user, intParam(req.params.id), req.body || {})))
);
router.post(
  "/records/:id/carbon-estimate",
  ...auth,
  requireRole(VERIFIER, ADMIN),
  wrap(async (req, res) => res.status(201).json({ calculation: await credits.calculate(req.user, intParam(req.params.id)) }))
);

// ── Evidence ─────────────────────────────────────────────────────
router.get(
  "/evidence",
  ...auth,
  wrap(async (req, res) => res.json(await evidence.list(req.user, req.query)))
);
router.post(
  "/evidence",
  ...auth,
  requireRole(FIELD),
  uploadFile,
  wrap(async (req, res) => {
    const e = await evidence.add(req.user, req.body || {}, req.file);
    res.status(201).json({ evidence: evidence.present(e) });
  })
);
router.get(
  "/evidence/:id",
  ...auth,
  wrap(async (req, res) => {
    const e = await evidence.get(req.user, intParam(req.params.id));
    delete e.storage_uri;
    delete e.enc_key_id;
    delete e.enc_wrapped_key;
    res.json({ evidence: e });
  })
);
router.get(
  "/evidence/:id/file",
  ...auth,
  wrap(async (req, res) => {
    const e = await evidence.get(req.user, intParam(req.params.id));
    if (!e.storage_uri) throw new HttpError(404, "No file is held for this evidence item (reference only)");
    if (!storage.exists(e.storage_uri)) throw new HttpError(404, "The stored file is missing from evidence storage");
    let bytes;
    try {
      bytes = storage.readStored(e);
    } catch (err) {
      if (err.code === "INTEGRITY")
        throw new HttpError(409, "The stored file no longer matches its recorded content hash; it was not served");
      if (err.code === "KEY_UNAVAILABLE") throw new HttpError(503, "The encryption key for this file is unavailable");
      throw err;
    }
    const safeName = (e.filename || e.code).replace(/[^\w.\- ]/g, "_");
    res.set({
      "Content-Type": e.mime_type || "application/octet-stream",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `${req.query.download === "1" ? "attachment" : "inline"}; filename="${safeName}"`,
      "Cache-Control": "private, no-store",
      "Content-Length": String(bytes.length),
    });
    res.end(bytes);
  })
);
// Geospatial import (GeoJSON from field surveys or processed drone products). /validate is a dry run that stores nothing.
router.post(
  "/geospatial/validate",
  ...auth,
  requireRole(FIELD),
  uploadFile,
  wrap(async (req, res) => res.json(await geospatial.check(req.user, req.body || {}, req.file)))
);
router.post(
  "/geospatial/import",
  ...auth,
  requireRole(FIELD),
  uploadFile,
  wrap(async (req, res) => res.status(201).json(await geospatial.importFile(req.user, req.body || {}, req.file)))
);
router.get(
  "/geospatial/imports",
  ...auth,
  wrap(async (req, res) => res.json(await geospatial.list(req.user, req.query)))
);
router.get(
  "/geospatial/imports/:evidenceId",
  ...auth,
  wrap(async (req, res) => res.json(await geospatial.describe(req.user, intParam(req.params.evidenceId))))
);
// Planting by species for a record (editable by the submitting collector while the record is a draft or awaiting revision).
router.get(
  "/records/:id/species",
  ...auth,
  wrap(async (req, res) => res.json(await species.get(req.user, intParam(req.params.id))))
);
router.put(
  "/records/:id/species",
  ...auth,
  requireRole(FIELD),
  wrap(async (req, res) => res.json(await species.set(req.user, intParam(req.params.id), req.body || {})))
);
router.post(
  "/evidence/:id/rescan",
  ...auth,
  requireRole(VERIFIER, ADMIN),
  wrap(async (req, res) => res.json({ scan: await evidence.rescan(req.user, intParam(req.params.id)) }))
);
router.post(
  "/evidence/:id/replace",
  ...auth,
  requireRole(FIELD),
  uploadFile,
  wrap(async (req, res) =>
    res
      .status(201)
      .json({ evidence: evidence.present(await evidence.replace(req.user, intParam(req.params.id), req.body || {}, req.file)) })
  )
);
router.get(
  "/evidence/:id/history",
  ...auth,
  wrap(async (req, res) => res.json(await evidence.history(req.user, intParam(req.params.id))))
);
router.post(
  "/system/ipfs/retry",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    if (req.body?.resetAttempts)
      await db.query("UPDATE evidence SET ipfs_attempts=0, ipfs_status='PENDING', ipfs_next_retry_at=NULL WHERE ipfs_status='UNAVAILABLE'");
    res.json(await require("../services/ipfs").processPending({ force: true }));
  })
);
router.post(
  "/evidence/:id/review",
  ...auth,
  requireRole(VERIFIER),
  wrap(async (req, res) => res.json({ evidence: await evidence.review(req.user, intParam(req.params.id), req.body || {}) }))
);
router.post(
  "/evidence/:id/extract-metadata",
  ...auth,
  requireRole(VERIFIER, ADMIN),
  wrap(async (req, res) => res.json({ metadata: await evidence.extractMetadata(req.user, intParam(req.params.id)) }))
);

module.exports = router;
