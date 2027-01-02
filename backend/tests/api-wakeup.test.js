// frontend/js/api.js while the free host starts a sleeping server: it answers 502 with an HTML page before the server is up.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "js", "api.js"), "utf8");
const page502 = () => new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function call(answers, run) {
  const saved = { fetch: global.fetch, setTimeout: global.setTimeout };
  let calls = 0,
    waited = 0;
  global.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  global.window = { location: { origin: "http://localhost" }, dispatchEvent() {} };
  global.fetch = async () => answers[Math.min(calls++, answers.length - 1)]();
  global.setTimeout = (fn, ms) => {
    if (fn.length) waited += ms;
    return saved.setTimeout(fn, 0);
  }; // the waits take no time here
  try {
    const { api } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
    return { data: await run(api), calls, waited };
  } catch (error) {
    return { error, calls, waited };
  } finally {
    Object.assign(global, saved);
    delete global.window;
    delete global.sessionStorage;
  }
}

test("reads and sign-in wait for a sleeping server", async () => {
  const read = await call([page502, page502, () => json(200, { ok: 1 })], (api) => api.get("/projects"));
  assert.deepEqual([read.data, read.calls], [{ ok: 1 }, 3]);
  const login = await call([page502, () => json(200, { token: "t" })], (api) => api.post("/auth/login", {}));
  assert.deepEqual([login.data, login.calls], [{ token: "t" }, 2]);
});

test("an action is never sent twice", async () => {
  const { error, calls } = await call([page502], (api) => api.post("/credits/retire", {}));
  assert.equal(calls, 1);
  assert.equal(error.status, 502);
  assert.match(error.message, /not ready yet/);
});

test("the server's own 503 is shown at once, and waiting ends", async () => {
  const own = await call([() => json(503, { error: "The database is unavailable" })], (api) => api.get("/projects"));
  assert.equal(own.calls, 1);
  assert.match(own.error.message, /database is unavailable/);
  const never = await call([page502], (api) => api.get("/projects"));
  assert.equal(never.calls, 8);
  assert.match(never.error.message, /not ready yet/);
  assert.ok(never.waited >= 75000, "a start of 47 s was measured on 2026-12-29; leave room for a slower one");
});

test("a server that never answers is reported, and an action is not said to have failed", async () => {
  const late = () => {
    throw new DOMException("timed out", "TimeoutError");
  };
  const read = await call([late], (api) => api.get("/projects")),
    write = await call([late], (api) => api.post("/projects", {}));
  assert.match(read.error.message, /did not answer in time\. Try again/);
  assert.match(write.error.message, /may still have been saved/);
  assert.equal(write.calls, 1);
});

// The live site calls the API on another address. The host's own 502 has no CORS header, so the browser hides it and fetch rejects.
const blocked = () => {
  throw new TypeError("Failed to fetch");
};

test("reads and sign-in also wait when the browser hides the host's 502", async () => {
  const read = await call([blocked, blocked, () => json(200, { ok: 1 })], (api) => api.get("/config"));
  assert.deepEqual([read.data, read.calls], [{ ok: 1 }, 3]);
  const login = await call([blocked, page502, () => json(200, { token: "t" })], (api) => api.post("/auth/login", {}));
  assert.deepEqual([login.data, login.calls], [{ token: "t" }, 3]);
  const never = await call([blocked], (api) => api.get("/projects"));
  assert.equal(never.calls, 8);
  assert.equal(never.error.network, true);
  assert.match(never.error.message, /cannot be reached/);
});

test("a hidden answer to an action is not sent again, and an offline visitor does not wait", async () => {
  const write = await call([blocked], (api) => api.post("/credits/retire", {}));
  assert.equal(write.calls, 1);
  assert.equal(write.error.network, true);
  Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
  try {
    const offline = await call([blocked], (api) => api.get("/projects"));
    assert.equal(offline.calls, 1);
    assert.match(offline.error.message, /Check your connection/);
  } finally {
    delete navigator.onLine;
  }
});
