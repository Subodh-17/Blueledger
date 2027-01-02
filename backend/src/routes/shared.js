// backend/src/routes/shared.js — small helpers used by more than one route file.
const multer = require("multer");
const bcrypt = require("bcryptjs");
const cfg = require("../config");
const C = require("../services/common");
const { authenticate } = require("../middleware/auth");
const { HttpError } = require("../utils/http");

const { FIELD, VERIFIER, ADMIN } = C.ROLES;
// Built per request because administrators can change the size limit while the server runs. Files are held in memory, so the limit stops the read itself.
const uploadFile = (req, res, next) => {
  const limit = cfg.runtimeMaxUploadBytes || cfg.maxUploadBytes;
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: limit, files: 1, fields: 50, parts: 51, fieldSize: 1048576, fieldNestingDepth: 1 },
  }).single("file")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE")
      return next(new HttpError(413, `The file is larger than the ${Math.round(limit / 1048576)} MB limit for one evidence file`));
    next(new HttpError(400, `The upload could not be read: ${err.message}`));
  });
};
const auth = [authenticate];
const userOut = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: u.role,
  organizationId: u.organization_id,
  organization: u.organization_name,
  wallet: u.wallet_address,
});
const idemKey = (req) => {
  const k = req.get("Idempotency-Key");
  if (!k)
    throw new HttpError(
      400,
      "An Idempotency-Key header (8-100 characters) is required for credit movements and on-chain role changes so that retries can never repeat the transaction"
    );
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(k)) throw new HttpError(400, "Idempotency-Key must be 8-100 characters (letters, digits, - or _)");
  return k;
};
const DUMMY_HASH = bcrypt.hashSync("unused-password-for-timing", cfg.bcryptRounds);
const emailOk = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length <= 200;

module.exports = { FIELD, VERIFIER, ADMIN, uploadFile, auth, userOut, idemKey, DUMMY_HASH, emailOk };
