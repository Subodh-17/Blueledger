// Client IP behind proxies (rate limiting and the sign-in throttle key on req.ip): TRUST_PROXY is a hop count, never "trust everything".
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { trustProxy } = require("../src/middleware/security");

async function ipSeen(setting, forwardedFor) {
  const app = express();
  app.set("trust proxy", setting);
  app.get("/ip", (req, res) => res.json({ ip: req.ip }));
  const server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/ip`, {
      headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {},
    });
    return (await res.json()).ip.replace(/^::ffff:/, "");
  } finally {
    server.close();
  }
}

test("TRUST_PROXY parses only a hop count; anything else trusts no proxy", () => {
  assert.equal(trustProxy("1"), 1);
  assert.equal(trustProxy("2"), 2);
  assert.equal(trustProxy(" 1 "), 1);
  for (const v of [undefined, "", "0", "true", "TRUE", "yes", "-1", "1.5", "10", "loopback"])
    assert.equal(trustProxy(v), v === "0" ? 0 : false, String(v));
});

test("with one trusted hop a forged leftmost X-Forwarded-For cannot choose the client address", async () => {
  // The client forged 6.6.6.6; the one trusted proxy (the test socket peer) appended the real client 203.0.113.9.
  assert.equal(await ipSeen(trustProxy("1"), "6.6.6.6, 203.0.113.9"), "203.0.113.9");
  assert.equal(
    await ipSeen(trustProxy("2"), "6.6.6.6, 203.0.113.9, 198.51.100.7"),
    "203.0.113.9",
    "two hops: the address the outer proxy saw"
  );
  assert.equal(await ipSeen(trustProxy(undefined), "6.6.6.6"), "127.0.0.1", "unset: the socket peer, headers ignored");
  assert.equal(await ipSeen(trustProxy("true"), "6.6.6.6"), "127.0.0.1", "'true' is not accepted as trust-everything");
});

// The real application, loaded in a fresh process with the given TRUST_PROXY: returns the trust setting it applied and the
// rate-limit counter its own limiter reports for each X-Forwarded-For value. This exercises app.js wiring, not the helper alone.
function realApp(trust, forwardedFor) {
  const { spawnSync } = require("child_process"),
    path = require("path");
  const env = { ...process.env, XFF: JSON.stringify(forwardedFor) };
  if (trust === undefined) delete env.TRUST_PROXY;
  else env.TRUST_PROXY = trust;
  const script = `const app = require(${JSON.stringify(path.join(__dirname, "..", "src", "app"))});
const s = app.listen(0, "127.0.0.1", async () => {
  const out = { trust: app.get("trust proxy"), remaining: [] };
  for (const x of JSON.parse(process.env.XFF)) {
    const r = await fetch("http://127.0.0.1:" + s.address().port + "/api/__no_such_route", { headers: { "x-forwarded-for": x } });
    out.remaining.push(Number(r.headers.get("ratelimit-remaining")));
  }
  console.log("RESULT " + JSON.stringify(out)); process.exit(0);
});`;
  const r = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(
    r.stdout
      .split(/\r?\n/)
      .find((l) => l.startsWith("RESULT "))
      .slice(7)
  );
}

test("the real app applies TRUST_PROXY=1 as one hop: a forged X-Forwarded-For neither moves nor splits the client's rate-limit bucket", () => {
  const r = realApp("1", ["6.6.6.6, 203.0.113.1", "7.7.7.7, 203.0.113.1", "6.6.6.6, 203.0.113.2"]);
  assert.equal(r.trust, 1, "app.js applies the parsed hop count, not unrestricted trust");
  const [first, sameClientNewForgery, otherClient] = r.remaining;
  assert.equal(sameClientNewForgery, first - 1, "the same client with a different forged value is counted in the same bucket");
  assert.equal(otherClient, first, "a different client behind the same proxy gets its own bucket");
});

test("the real app never falls back to trusting every proxy: unset, 0, true and malformed values key on the socket address", () => {
  for (const v of [undefined, "0", "true", "yes", "1.5", "10", "loopback"]) {
    const r = realApp(v, ["6.6.6.6", "7.7.7.7"]);
    assert.notEqual(r.trust, true, `TRUST_PROXY=${v} must not become trust-everything`);
    assert.equal(
      r.remaining[1],
      r.remaining[0] - 1,
      `TRUST_PROXY=${v}: different forged X-Forwarded-For values share the socket peer's bucket`
    );
  }
});
