// The first administrator of a new installation is created by a command, once.
const test = require("node:test");
const assert = require("node:assert/strict");
const { setup } = require("./helpers");
const db = require("../src/db");
const { createAdmin } = require("../../database/create-admin");

test("create-admin makes one working administrator and refuses to make a second", async () => {
  const env = await setup();
  try {
    const me = { name: "First Admin", email: "First@Registry.test", password: "mangrove-tide-4417" };
    await assert.rejects(createAdmin(me), /already exists/);
    await db.query("UPDATE users SET role='FIELD_USER' WHERE role='NCCR_ADMIN'");
    await assert.rejects(createAdmin({ ...me, password: "short" }), /ADMIN_PASSWORD/);
    await assert.rejects(createAdmin({ ...me, email: "nope" }), /ADMIN_EMAIL/);
    const both = await Promise.allSettled([createAdmin(me), createAdmin({ ...me, email: "other@registry.test" })]);
    assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
    const email = both.find((r) => r.status === "fulfilled").value.email;
    const login = await env.anon.post("/api/auth/login", { email, password: me.password });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.role, "NCCR_ADMIN");
  } finally {
    await env.close();
  }
});
