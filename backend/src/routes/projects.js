// backend/src/routes/projects.js — organizations, users, on-chain roles of users, and projects.
const router = require("express").Router();
const bcrypt = require("bcryptjs");
const { isAddress } = require("ethers");
const db = require("../db");
const cfg = require("../config");
const chain = require("../services/chain");
const ops = require("../services/chainOps");
const projects = require("../services/projects");
const audit = require("../services/audit");
const page = require("../utils/page");
const password = require("../utils/password");
const { requireRole } = require("../middleware/auth");
const { wrap, HttpError, validator, intParam } = require("../utils/http");
const { FIELD, VERIFIER, ADMIN, auth, userOut, emailOk } = require("./shared");

// ── Organizations & users ────────────────────────────────────────
router.get(
  "/organizations",
  ...auth,
  wrap(async (_req, res) =>
    res.json({
      organizations: (await db.query("SELECT id, name, org_type, wallet_address, is_synthetic FROM organizations ORDER BY name")).rows,
    })
  )
);
router.post(
  "/organizations",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    const v = validator();
    const name = v.str(req.body, "name", { min: 3, max: 200 });
    const orgType = v.str(req.body, "orgType", { oneOf: projects.ORG_TYPES });
    const wallet = v.str(req.body, "walletAddress", { optional: true, max: 42 });
    if (wallet && !isAddress(wallet)) v.errors.walletAddress = "invalid address";
    v.done();
    try {
      const o = await db.tx(async (c) => {
        const { rows } = await c.query(
          "INSERT INTO organizations (name, org_type, wallet_address) SELECT $1,$2,$3::text WHERE NOT EXISTS (SELECT 1 FROM organizations WHERE lower(wallet_address)=lower($3::text)) RETURNING *",
          [name, orgType, wallet || null]
        );
        if (!rows[0]) throw new HttpError(409, "Another organization already uses this wallet address");
        await audit.record(c, {
          actor: req.user,
          action: "ORGANIZATION_CREATED",
          entityType: "organization",
          entityId: rows[0].id,
          details: { name, orgType },
        });
        return rows[0];
      });
      res.status(201).json({ organization: o });
    } catch (e) {
      if (e.code === "23505") throw new HttpError(409, "Organization name already exists");
      throw e;
    }
  })
);

const USORT = { name: { sql: "lower(u.name)", dir: "ASC" }, role: { sql: "u.role", dir: "ASC" }, created: { sql: "u.created_at" } };
router.get(
  "/users",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    const where = [],
      params = [];
    const add = (sql, v) => {
      params.push(v);
      where.push(sql.replaceAll("?", `$${params.length}`));
    };
    if (req.query.q) add("(u.name ILIKE ? OR u.email ILIKE ?)", page.like(req.query.q));
    if ([FIELD, VERIFIER, ADMIN].includes(req.query.role)) add("u.role=?", req.query.role);
    if (req.query.active === "1" || req.query.active === "0") add("u.is_active=?", req.query.active === "1");
    const r = await page.run(
      {
        select:
          "SELECT u.id, u.name, u.email, u.role, u.organization_id, o.name AS organization_name, u.wallet_address, u.is_active, u.created_at",
        from: "FROM users u LEFT JOIN organizations o ON o.id=u.organization_id",
        where,
        params,
      },
      page.parse(req.query, USORT, "name", "u.id")
    );
    res.json({ users: r.rows, pagination: r.pagination });
  })
);
router.post(
  "/users",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    const v = validator();
    const name = v.str(req.body, "name", { min: 2, max: 120 });
    const email = v.str(req.body, "email", { max: 200 });
    const role = v.str(req.body, "role", { oneOf: [FIELD, VERIFIER, ADMIN] });
    const organizationId = v.num(req.body, "organizationId", { optional: true, int: true, min: 1 });
    const wallet = v.str(req.body, "walletAddress", { optional: true, max: 42 });
    if (email && !emailOk(email)) v.errors.email = "invalid email";
    if (wallet && !isAddress(wallet)) v.errors.walletAddress = "invalid address";
    const pwErr = password.check(req.body?.password, { email, name });
    if (pwErr) v.errors.password = pwErr;
    v.done();
    try {
      const u = await db.tx(async (c) => {
        const { rows } = await c.query(
          "INSERT INTO users (name,email,password_hash,role,organization_id,wallet_address) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
          [name, email.toLowerCase(), await bcrypt.hash(req.body.password, cfg.bcryptRounds), role, organizationId || null, wallet || null]
        );
        await audit.record(c, {
          actor: req.user,
          action: "USER_CREATED",
          entityType: "user",
          entityId: rows[0].id,
          newStatus: role,
          details: { email, role, organizationId: organizationId || null },
        });
        return rows[0];
      });
      res.status(201).json({ user: userOut(u) });
    } catch (e) {
      if (e.code === "23505") throw new HttpError(409, "Email already registered");
      if (e.code === "23503") throw new HttpError(400, "Unknown organization");
      throw e;
    }
  })
);
router.patch(
  "/users/:id",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    const id = intParam(req.params.id),
      b = req.body || {};
    const u = (await db.query("SELECT * FROM users WHERE id=$1", [id])).rows[0];
    if (!u) throw new HttpError(404, "User not found");
    if (id === req.user.id && (b.isActive === false || (b.role && b.role !== ADMIN)))
      throw new HttpError(400, "You cannot deactivate your own account or lower your own role");
    if (b.walletAddress && !isAddress(b.walletAddress)) throw new HttpError(400, "Invalid wallet address");
    if (b.role && ![FIELD, VERIFIER, ADMIN].includes(b.role)) throw new HttpError(400, "Invalid role");
    await db.tx(async (c) => {
      await c.query(
        "UPDATE users SET is_active=COALESCE($1,is_active), organization_id=COALESCE($2,organization_id), wallet_address=COALESCE($3,wallet_address), role=COALESCE($4,role), token_version=token_version + CASE WHEN $1 IS FALSE OR ($4 IS NOT NULL AND $4 <> role) THEN 1 ELSE 0 END WHERE id=$5",
        [typeof b.isActive === "boolean" ? b.isActive : null, b.organizationId || null, b.walletAddress || null, b.role || null, id]
      );
      await audit.record(c, {
        actor: req.user,
        action: "USER_UPDATED",
        entityType: "user",
        entityId: id,
        previousStatus: u.role,
        newStatus: b.role || u.role,
        details: { isActive: b.isActive, organizationId: b.organizationId, role: b.role },
      });
    });
    res.json({ ok: true });
  })
);
// Grant or revoke the on-chain verifier / registrar role for a user's wallet (registry administrator signs).
router.post(
  "/users/:id/chain-role",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => {
    const id = intParam(req.params.id),
      { role, granted } = req.body || {};
    if (!["verifier", "registrar"].includes(role) || typeof granted !== "boolean")
      throw new HttpError(400, "role must be 'verifier' or 'registrar' and granted must be true or false");
    const u = (await db.query("SELECT * FROM users WHERE id=$1", [id])).rows[0];
    if (!u) throw new HttpError(404, "User not found");
    if (!u.wallet_address) throw new HttpError(422, "The user has no wallet address");
    if (role === "verifier" && u.role !== VERIFIER)
      throw new HttpError(422, "Only users with the Verifier role can be given the on-chain verifier role");
    const out = await ops.run(
      "ROLE_CHANGE",
      `role:${id}:${role}:${granted}:${require("crypto").randomUUID()}`,
      { userId: id, account: u.wallet_address, role, granted },
      { actor: req.user }
    );
    res.json({ ok: true, tx: out.tx?.txHash || null, roles: await chain.rolesOf(u.wallet_address) });
  })
);

// ── Projects ─────────────────────────────────────────────────────
router.get(
  "/projects",
  ...auth,
  wrap(async (req, res) => res.json(await projects.list(req.user, req.query)))
);
router.post(
  "/projects",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) => res.status(201).json({ project: await projects.create(req.user, req.body || {}) }))
);
router.get(
  "/projects/:id",
  ...auth,
  wrap(async (req, res) => res.json(await projects.detail(req.user, intParam(req.params.id))))
);
router.patch(
  "/projects/:id/status",
  ...auth,
  requireRole(ADMIN),
  wrap(async (req, res) =>
    res.json({ project: await projects.setStatus(req.user, intParam(req.params.id), req.body?.status, req.body?.reason) })
  )
);

module.exports = router;
