// Client IP behind proxies (rate limiting and the sign-in throttle key on req.ip): TRUST_PROXY is a hop count, never "trust everything".
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { trustProxy } = require("../src/middleware/security");

async function ipSeen(setting, forwardedFor) {
  const app = express(); app.set("trust proxy", setting); app.get("/ip", (req, res) => res.json({ ip: req.ip }));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/ip`, { headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {} });
    return (await res.json()).ip.replace(/^::ffff:/, "");
  } finally { server.close(); }
}

test("TRUST_PROXY parses only a hop count; anything else trusts no proxy", () => {
  assert.equal(trustProxy("1"), 1); assert.equal(trustProxy("2"), 2); assert.equal(trustProxy(" 1 "), 1);
  for (const v of [undefined, "", "0", "true", "TRUE", "yes", "-1", "1.5", "10", "loopback"]) assert.equal(trustProxy(v), v === "0" ? 0 : false, String(v));
});

test("with one trusted hop a forged leftmost X-Forwarded-For cannot choose the client address", async () => {
  // The client forged 6.6.6.6; the one trusted proxy (the test socket peer) appended the real client 203.0.113.9.
  assert.equal(await ipSeen(trustProxy("1"), "6.6.6.6, 203.0.113.9"), "203.0.113.9");
  assert.equal(await ipSeen(trustProxy("2"), "6.6.6.6, 203.0.113.9, 198.51.100.7"), "203.0.113.9", "two hops: the address the outer proxy saw");
  assert.equal(await ipSeen(trustProxy(undefined), "6.6.6.6"), "127.0.0.1", "unset: the socket peer, headers ignored");
  assert.equal(await ipSeen(trustProxy("true"), "6.6.6.6"), "127.0.0.1", "'true' is not accepted as trust-everything");
});
