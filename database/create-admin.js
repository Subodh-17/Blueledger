// database/create-admin.js — creates the FIRST administrator of a new installation; refuses when one already exists.
// Usage: ADMIN_NAME="..." ADMIN_EMAIL=... ADMIN_PASSWORD=... node database/create-admin.js   (database settings from backend/.env)
const path = require("path");
const BACKEND = path.join(__dirname, "..", "backend");
const from = (m) => require(path.join(BACKEND, "src", m));
const bcrypt = require(require.resolve("bcryptjs", { paths: [BACKEND] }));
const db = from("db"),
  cfg = from("config"),
  audit = from("services/audit"),
  password = from("utils/password");

async function createAdmin({ name, email, password: pw }) {
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || "")) throw new Error("ADMIN_NAME and a valid ADMIN_EMAIL are required");
  const problem = password.check(pw, { email, name });
  if (problem) throw new Error(`ADMIN_PASSWORD: ${problem}`);
  const hash = await bcrypt.hash(pw, cfg.bcryptRounds);
  return db.tx(async (c) => {
    await c.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE"); // two runs at once must not both see "no administrator"
    if ((await c.query("SELECT 1 FROM users WHERE role='NCCR_ADMIN' LIMIT 1")).rows.length)
      throw new Error("An administrator already exists. Sign in with that account to add others.");
    const u = (
      await c.query("INSERT INTO users (name,email,password_hash,role) VALUES ($1,$2,$3,'NCCR_ADMIN') RETURNING id, name, email, role", [
        name,
        email.toLowerCase(),
        hash,
      ])
    ).rows[0];
    await audit.record(c, {
      actor: u,
      action: "USER_CREATED",
      entityType: "user",
      entityId: u.id,
      newStatus: u.role,
      details: { firstAdministrator: true },
    });
    return u;
  });
}
module.exports = { createAdmin };

if (require.main === module) {
  createAdmin({ name: process.env.ADMIN_NAME, email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    .then((u) => {
      console.log(`Created administrator ${u.email}`);
      process.exit(0);
    })
    .catch((e) => {
      console.error("Not created:", e.message);
      process.exit(1);
    });
}
