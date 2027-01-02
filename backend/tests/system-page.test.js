// frontend/js/pages/admin.js: the website goes live before the API, so the System page must also render the older API's answer.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

async function render(encryption) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "system-page-"));
  try {
    fs.cpSync(path.join(__dirname, "..", "..", "frontend", "js"), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    global.sessionStorage = { getItem: () => null };
    const { page } = await import(pathToFileURL(path.join(dir, "pages", "admin.js")).href);
    const status = {
      version: "2.1.0",
      environment: "test",
      operations: null,
      database: { connected: true, latencyMs: 1, migrationsApplied: 1 },
      blockchain: { ready: false, error: "none" },
      evidenceStorage: { writable: true, ipfs: { configured: false }, ...(encryption && { encryption }) },
      configuration: {},
    };
    return String((await page({ api: { get: async () => status } }, null, { tab: "system" })).body);
  } finally {
    delete global.sessionStorage;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the System page renders with an API that does not report encryption yet", async () => {
  const body = await render();
  assert.match(body, /Evidence storage \(server\)/);
  assert.doesNotMatch(body, /Evidence encryption/);
});

test("the System page shows the encryption state", async () => {
  assert.match(await render({ enabled: false, problem: null }), /Evidence encryption.*Off.*Files are stored unencrypted/s);
  assert.match(await render({ enabled: true, problem: null }), /Evidence encryption.*>On</s);
  assert.match(await render({ enabled: false, problem: "Key missing" }), /Uploads refused.*Key missing/s);
});
