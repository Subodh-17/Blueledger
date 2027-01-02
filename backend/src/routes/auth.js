// backend/src/routes/auth.js — sign-in, registration, password reset and the signed-in user's own account.
const router = require("express").Router();
const bcrypt = require("bcryptjs");
const db = require("../db");
const cfg = require("../config");
const audit = require("../services/audit");
const password = require("../utils/password");
const { sign } = require("../middleware/auth");
const { wrap, HttpError, validator } = require("../utils/http");
const { FIELD, auth, userOut, DUMMY_HASH, emailOk } = require("./shared");

// ── Auth ─────────────────────────────────────────────────────────
const failures = new Map(); // login throttle per client + account (per process)
const LOGIN_WINDOW_MS = 15 * 60000;
const MAX_FAILURE_BUCKETS = 5000;
function pruneFailures(now = Date.now()) {
  if (failures.size <= MAX_FAILURE_BUCKETS) return;
  for (const [k, v] of failures) if (now - v.t >= LOGIN_WINDOW_MS) failures.delete(k);
  while (failures.size > MAX_FAILURE_BUCKETS) {
    const oldest = failures.keys().next().value;
    if (oldest === undefined) break;
    failures.delete(oldest);
  }
}
router.post(
  "/auth/login",
  wrap(async (req, res) => {
    const { email, password: pw } = req.body || {};
    if (typeof email !== "string" || typeof pw !== "string") throw new HttpError(400, "Email and password are required");

    const key = `${req.ip}|${email.toLowerCase()}`,
      now = Date.now();
    let f = failures.get(key);
    if (f && now - f.t >= LOGIN_WINDOW_MS) {
      failures.delete(key);
      f = undefined;
    }
    if (f && f.n >= 10) throw new HttpError(429, "Too many failed sign-in attempts. Try again later.");
    const { rows } = await db.query(
      `SELECT u.*, o.name AS organization_name FROM users u LEFT JOIN organizations o ON o.id=u.organization_id WHERE lower(u.email)=lower($1)`,
      [email]
    );
    const u = rows[0];
    // compare against a dummy hash when the account does not exist so timing does not reveal valid emails
    const ok = await bcrypt.compare(pw, u?.password_hash || DUMMY_HASH);
    if (!u || !u.is_active || !ok) {
      failures.set(key, { n: (f?.n || 0) + 1, t: Date.now() });
      pruneFailures();
      throw new HttpError(401, "Invalid email or password");
    }
    failures.delete(key);
    res.json({ token: sign(u), user: userOut(u) });
  })
);

// Self-registration creates a FIELD_USER with no organization: no project is accessible until administration assigns one.
router.post(
  "/auth/register",
  wrap(async (req, res) => {
    const v = validator();
    const name = v.str(req.body, "name", { min: 2, max: 120 });
    const email = v.str(req.body, "email", { max: 200 });
    const pw = req.body?.password;
    if (email && !emailOk(email)) v.errors.email = "invalid email";
    const pwErr = password.check(pw, { email, name });
    if (pwErr) v.errors.password = pwErr;
    v.done();
    try {
      const { rows } = await db.query("INSERT INTO users (name,email,password_hash,role) VALUES ($1,$2,$3,'FIELD_USER') RETURNING *", [
        name,
        email.toLowerCase(),
        await bcrypt.hash(pw, cfg.bcryptRounds),
      ]);
      await db.tx((c) =>
        audit.record(c, {
          actor: { id: rows[0].id, name, role: FIELD },
          action: "USER_REGISTERED",
          entityType: "user",
          entityId: rows[0].id,
          newStatus: "FIELD_USER",
          details: { selfRegistered: true },
        })
      );
      res.status(201).json({ token: sign(rows[0]), user: userOut(rows[0]) });
    } catch (e) {
      if (e.code === "23505") throw new HttpError(409, "Email already registered");
      throw e;
    }
  })
);

// ── account recovery: expiring, single-use tokens (only a SHA-256 of the token is stored); the response never reveals whether an account exists ──
const GENERIC_RESET = { message: "If an account exists for that address, a password reset link has been sent." };
router.post(
  "/auth/forgot-password",
  wrap(async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 200) : "";
    res.status(202).json(GENERIC_RESET); // answered immediately and identically; the work below happens afterwards so timing reveals nothing
    if (!emailOk(email)) return;
    setImmediate(async () => {
      try {
        const u = (await db.query("SELECT id, name, email, is_active FROM users WHERE lower(email)=$1", [email])).rows[0];
        if (!u || !u.is_active) return;
        const recent = Number(
          (await db.query("SELECT COUNT(*) AS n FROM password_resets WHERE user_id=$1 AND created_at > NOW() - interval '1 hour'", [u.id]))
            .rows[0].n
        );
        if (recent >= 3) return; // silently limited per account
        const token = require("crypto").randomBytes(32).toString("base64url");
        await db.tx(async (c) => {
          await c.query("UPDATE password_resets SET used_at=NOW() WHERE user_id=$1 AND used_at IS NULL", [u.id]); // older links stop working
          await c.query(
            "INSERT INTO password_resets (user_id, token_hash, expires_at, requested_ip) VALUES ($1,$2,NOW() + ($3 || ' minutes')::interval,$4)",
            [u.id, require("../utils/hash").sha256Hex(token), String(cfg.mail.resetMinutes), req.ip]
          );
          await audit.record(c, {
            actor: { id: u.id, name: u.name, role: FIELD },
            action: "PASSWORD_RESET_REQUESTED",
            entityType: "user",
            entityId: u.id,
          });
        });
        await require("../services/mailer").send({
          to: u.email,
          subject: "Reset your Blue Carbon Registry password",
          body: `A password reset was requested for your account.\n\nOpen this link within ${cfg.mail.resetMinutes} minutes to choose a new password:\n${cfg.publicBaseUrl}/#/reset?token=${token}\n\nIf you did not request this, ignore this message; your password has not changed.`,
        });
      } catch (e) {
        console.error(`[${req.id}] password reset request failed:`, e.message);
      }
    });
  })
);
router.post(
  "/auth/reset-password",
  wrap(async (req, res) => {
    const { token, newPassword } = req.body || {};
    const invalid = () => new HttpError(400, "This reset link is invalid or has expired. Request a new one.");
    if (typeof token !== "string" || token.length < 20 || token.length > 200) throw invalid();
    await db.tx(async (c) => {
      const row = (
        await c.query(
          `SELECT pr.id, pr.used_at, pr.expires_at, u.id AS uid, u.email, u.name, u.is_active FROM password_resets pr JOIN users u ON u.id=pr.user_id WHERE pr.token_hash=$1 FOR UPDATE OF pr`,
          [require("../utils/hash").sha256Hex(token)]
        )
      ).rows[0];
      if (!row || row.used_at || new Date(row.expires_at) < new Date() || !row.is_active) throw invalid();
      const e = password.check(newPassword, { email: row.email, name: row.name });
      if (e) throw new HttpError(400, "Validation failed", { newPassword: e });
      await c.query("UPDATE users SET password_hash=$1, token_version=token_version+1 WHERE id=$2", [
        await bcrypt.hash(newPassword, cfg.bcryptRounds),
        row.uid,
      ]);
      await c.query("UPDATE password_resets SET used_at=NOW() WHERE user_id=$1 AND used_at IS NULL", [row.uid]);
      await audit.record(c, {
        actor: { id: row.uid, name: row.name, role: FIELD },
        action: "PASSWORD_RESET_COMPLETED",
        entityType: "user",
        entityId: row.uid,
        details: { sessionsRevoked: true },
      });
    });
    res.json({ ok: true });
  })
);
router.post(
  "/auth/logout",
  ...auth,
  wrap(async (req, res) => {
    await db.tx(async (c) => {
      await c.query("UPDATE users SET token_version=token_version+1 WHERE id=$1", [req.user.id]);
      await audit.record(c, { actor: req.user, action: "SESSIONS_REVOKED", entityType: "user", entityId: req.user.id });
    });
    res.json({ ok: true });
  })
);

router.get(
  "/auth/me",
  ...auth,
  wrap(async (req, res) => {
    const { rows } = await db.query(
      "SELECT u.*, o.name AS organization_name FROM users u LEFT JOIN organizations o ON o.id=u.organization_id WHERE u.id=$1",
      [req.user.id]
    );
    res.json({ user: userOut(rows[0]) });
  })
);
router.post(
  "/auth/change-password",
  ...auth,
  wrap(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    const u = (await db.query("SELECT * FROM users WHERE id=$1", [req.user.id])).rows[0];
    if (typeof currentPassword !== "string" || !(await bcrypt.compare(currentPassword, u.password_hash)))
      throw new HttpError(400, "Validation failed", { currentPassword: "is incorrect" });
    const e = password.check(newPassword, { email: u.email, name: u.name });
    if (e) throw new HttpError(400, "Validation failed", { newPassword: e });
    if (newPassword === currentPassword)
      throw new HttpError(400, "Validation failed", { newPassword: "must differ from the current password" });
    const updated = await db.tx(async (c) => {
      const { rows } = await c.query("UPDATE users SET password_hash=$1, token_version=token_version+1 WHERE id=$2 RETURNING *", [
        await bcrypt.hash(newPassword, cfg.bcryptRounds),
        u.id,
      ]);
      await audit.record(c, {
        actor: req.user,
        action: "PASSWORD_CHANGED",
        entityType: "user",
        entityId: u.id,
        details: { sessionsRevoked: true },
      });
      return rows[0];
    });
    res.json({ ok: true, token: sign(updated) }); // every other session is revoked; this one continues with a fresh token
  })
);

module.exports = router;
