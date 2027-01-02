// backend/tests/pg-tls.test.js — DB-free regression tests for Neon PostgreSQL TLS hardening.
// Uses synthetic placeholder URLs and ephemeral local TLS certs only; never contacts Neon or production.
const test = require("node:test");
const assert = require("node:assert/strict");
const tls = require("node:tls");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { Pool, Client } = require("pg");
const { buildPgConnectionConfig, describePgTarget } = require("../src/db/tls");
const { isDbDown } = require("../src/middleware/security");

const NEON_HOST = "ep-demo-pooler.ap-southeast-1.aws.neon.tech";
const NEON_URI = (qs = "") => `postgresql://demo_user:placeholder_secret@${NEON_HOST}:5432/neondb${qs ? `?${qs}` : ""}`;

function findOpenSsl() {
  const candidates = ["openssl", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe"];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["version"], { stdio: "ignore" });
      return bin;
    } catch {
      /* try next */
    }
  }
  return null;
}

function makeTestCerts(dir, sanDns) {
  const openssl = findOpenSsl();
  assert.ok(openssl, "openssl must be available to run TLS certificate rejection tests");
  const env = { ...process.env, MSYS_NO_PATHCONV: "1" };
  delete env.OPENSSL_CONF;
  const cnfFile = path.join(dir, "openssl.cnf");
  fs.writeFileSync(
    cnfFile,
    "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=BlueLedger-Test\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
    "utf8"
  );
  const caKey = path.join(dir, "ca.key");
  const caCert = path.join(dir, "ca.crt");
  const srvKey = path.join(dir, "srv.key");
  const srvCsr = path.join(dir, "srv.csr");
  const srvCert = path.join(dir, "srv.crt");
  const extFile = path.join(dir, "ext.cnf");
  fs.writeFileSync(extFile, `subjectAltName=DNS:${sanDns}\nbasicConstraints=CA:FALSE\n`, "utf8");
  execFileSync(
    openssl,
    [
      "req",
      "-x509",
      "-config",
      cnfFile,
      "-extensions",
      "v3_ca",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      caKey,
      "-out",
      caCert,
      "-days",
      "1",
      "-subj",
      "/CN=BlueLedger-Test-CA",
    ],
    { stdio: "ignore", env }
  );
  execFileSync(
    openssl,
    ["req", "-config", cnfFile, "-newkey", "rsa:2048", "-nodes", "-keyout", srvKey, "-out", srvCsr, "-subj", `/CN=${sanDns}`],
    { stdio: "ignore", env }
  );
  execFileSync(
    openssl,
    ["x509", "-req", "-in", srvCsr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial", "-out", srvCert, "-days", "1", "-extfile", extFile],
    { stdio: "ignore", env }
  );
  return { ca: fs.readFileSync(caCert), key: fs.readFileSync(srvKey), cert: fs.readFileSync(srvCert) };
}

function withTlsServer({ key, cert }, fn) {
  return new Promise((resolve, reject) => {
    const server = tls.createServer({ key, cert }, (socket) => socket.end("ok"));
    server.on("tlsClientError", () => {
      /* expected during negative tests */
    });
    server.listen(0, "127.0.0.1", async () => {
      try {
        const { port } = server.address();
        await fn(port);
        resolve();
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

function connectTls({ port, servername, ssl }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: "127.0.0.1", port, servername, ...ssl }, () => {
      socket.end();
      resolve();
    });
    socket.on("error", reject);
  });
}

test("1. Neon pooled URL produces verified TLS config with channel binding and sanitized target", () => {
  const cfg = buildPgConnectionConfig({ DATABASE_URL: NEON_URI("sslmode=verify-full&channel_binding=require") });
  assert.deepEqual(cfg.ssl, { rejectUnauthorized: true, minVersion: "TLSv1.2" });
  assert.equal(cfg.enableChannelBinding, true);
  assert.ok(!cfg.connectionString.includes("sslmode="), "sslmode must be stripped before pg parses it");
  assert.ok(!cfg.connectionString.includes("channel_binding="), "channel_binding must be stripped before pg parses it");
  assert.equal(cfg.target, `${NEON_HOST}:5432/neondb`);
  assert.ok(!cfg.target.includes("demo_user") && !cfg.target.includes("placeholder_secret") && !cfg.target.includes("?"));
});

test("2. Certificate verification stays enabled across all safe remote URL variants without pg warnings", async () => {
  const warnings = [];
  const onWarn = (w) => warnings.push(w.message || String(w));
  process.on("warning", onWarn);
  try {
    for (const qs of ["", "sslmode=require", "sslmode=verify-full", "sslmode=verify-ca", "ssl=true", "ssl=1"]) {
      const cfg = buildPgConnectionConfig({ DATABASE_URL: NEON_URI(qs) });
      assert.equal(cfg.ssl.rejectUnauthorized, true, `qs=${qs}`);
      assert.equal(cfg.ssl.minVersion, "TLSv1.2", `qs=${qs}`);
      const client = new Client({
        connectionString: cfg.connectionString,
        ssl: cfg.ssl,
        ...(cfg.enableChannelBinding ? { enableChannelBinding: true } : {}),
      });
      assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true, `Client ssl for qs=${qs}`);
      const pool = new Pool({
        connectionString: cfg.connectionString,
        ssl: cfg.ssl,
      });
      assert.equal(pool.options.ssl.rejectUnauthorized, true, `Pool ssl for qs=${qs}`);
      await pool.end();
    }
  } finally {
    process.removeListener("warning", onWarn);
  }
  const pgSslWarnings = warnings.filter((m) => /SECURITY WARNING: The SSL modes/i.test(m));
  assert.equal(pgSslWarnings.length, 0, "stripping SSL query params must prevent pg v3 deprecation warning");
});

test("3. Invalid (untrusted) TLS certificate is rejected fail-closed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcr-tls-untrusted-"));
  try {
    const { key, cert } = makeTestCerts(dir, NEON_HOST);
    const cfg = buildPgConnectionConfig({ DATABASE_URL: NEON_URI("sslmode=verify-full") });
    await withTlsServer({ key, cert }, async (port) => {
      await assert.rejects(
        () => connectTls({ port, servername: NEON_HOST, ssl: cfg.ssl }),
        (err) => ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT"].includes(err.code)
      );
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4. TLS hostname mismatch is rejected while matching SAN succeeds", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcr-tls-san-"));
  try {
    const { ca, key, cert } = makeTestCerts(dir, NEON_HOST);
    const cfg = buildPgConnectionConfig({ DATABASE_URL: NEON_URI("sslmode=verify-full") });
    await withTlsServer({ key, cert }, async (port) => {
      // Positive control: matching SAN against trusted test CA succeeds
      await connectTls({ port, servername: NEON_HOST, ssl: { ...cfg.ssl, ca } });
      // Negative check: mismatched hostname fails closed
      await assert.rejects(
        () => connectTls({ port, servername: "wrong-host.example.test", ssl: { ...cfg.ssl, ca } }),
        (err) => err.code === "ERR_TLS_CERT_ALTNAME_INVALID"
      );
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("5. Missing DATABASE_URL fails cleanly in production without leaking secrets", async () => {
  const cfg = buildPgConnectionConfig({ NODE_ENV: "production" });
  assert.equal(cfg.connectionString, undefined);
  assert.equal(cfg.host, "localhost");
  assert.equal(cfg.ssl, undefined);

  // Verify describePgTarget handles invalid URL safely without echoing input
  assert.equal(describePgTarget("postgresql://secret_user:secret_pass@[bad"), "[invalid-url]");

  // Verify migrate.js refuses missing DATABASE_URL / DB_HOST in production
  const prevEnv = { ...process.env };
  const migPath = path.join(__dirname, "..", "..", "database", "migrate.js");
  const origReq = require.cache[migPath];
  delete require.cache[migPath];
  try {
    process.env.NODE_ENV = "production";
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.SUPABASE_DATABASE_URL;
    delete process.env.DB_HOST;
    const { migrate } = require(migPath);
    await assert.rejects(() => migrate(), /DATABASE_URL is not set in production/);
  } finally {
    if (origReq) require.cache[migPath] = origReq;
    else delete require.cache[migPath];
    for (const k of Object.keys(process.env)) if (!(k in prevEnv)) delete process.env[k];
    Object.assign(process.env, prevEnv);
  }
});

test("6. Localhost development behavior stays separated from remote TLS policy", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const localCfg = buildPgConnectionConfig({ DATABASE_URL: `postgresql://u:p@${host}:5432/blue_carbon_mrv` });
    assert.equal(localCfg.ssl, undefined, `localhost=${host} defaults off`);
    const localTls = buildPgConnectionConfig({ DATABASE_URL: `postgresql://u:p@${host}:5432/blue_carbon_mrv`, DB_SSL: "true" });
    assert.deepEqual(localTls.ssl, { rejectUnauthorized: true, minVersion: "TLSv1.2" }, `localhost=${host} DB_SSL=true`);
  }
  const remoteHost = buildPgConnectionConfig({ DB_HOST: NEON_HOST, DB_NAME: "neondb" });
  assert.deepEqual(remoteHost.ssl, { rejectUnauthorized: true, minVersion: "TLSv1.2" });
  assert.throws(() => buildPgConnectionConfig({ DB_HOST: NEON_HOST, DB_SSL: "false" }), /DB_SSL=false is not allowed for remote hosts/);
  const ipv6Local = buildPgConnectionConfig({ DB_HOST: "::1" });
  assert.equal(ipv6Local.ssl, undefined);
});

test("6b. DB_SSL=false turns TLS off for a container name only, never for a remote host", () => {
  assert.equal(buildPgConnectionConfig({ DB_HOST: "db", DB_SSL: "false" }).ssl, undefined);
  assert.equal(buildPgConnectionConfig({ DATABASE_URL: "postgresql://u:p@db:5432/x", DB_SSL: "false" }).ssl, undefined);
  assert.equal(buildPgConnectionConfig({ DB_HOST: "db" }).ssl.rejectUnauthorized, true, "TLS stays the default");
  for (const host of ["10.0.0.5", "2130706433", "2001:db8::1", "db.example.com"]) {
    assert.throws(() => buildPgConnectionConfig({ DB_HOST: host, DB_SSL: "false" }), /not allowed for remote hosts/, host);
  }
  const compose = fs.readFileSync(path.join(__dirname, "..", "..", "docker-compose.yml"), "utf8");
  assert.match(compose, /DB_HOST: db\r?\n\s+DB_SSL: "false"/, "the compose database has no TLS");
});

test("6c. Only the project's own Vercel site uses the hosted API; other copies use their own address", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "js", "config.js"), "utf8");
  const base = (hostname) => {
    const window = { location: { hostname } };
    new Function("window", src)(window);
    return window.__API_BASE__;
  };
  assert.equal(base("blueledger-nine.vercel.app"), "https://blueledger-backend-ihtb.onrender.com");
  for (const h of ["localhost", "127.0.0.1", "192.168.1.20", "registry.example.org", "blueledger-backend-ihtb.onrender.com"])
    assert.equal(base(h), undefined, h);
  // The Android release build must reach the same server.
  for (const f of ["build.gradle", "src/main/java/org/bluecarbon/mrv/data/api/ServerConfig.kt"])
    assert.ok(
      fs.readFileSync(path.join(__dirname, "..", "..", "android", "app", f), "utf8").includes(`"${base("blueledger-nine.vercel.app")}/"`),
      f
    );
});

test("7. Application config.js and database/migrate.js share identical TLS policy (and migrate.js needs no JWT_SECRET)", async () => {
  const prevEnv = { ...process.env };
  const cfgPath = require.resolve("../src/config");
  const migPath = path.join(__dirname, "..", "..", "database", "migrate.js");
  let capturedPoolOpts = null;
  let logged = "";
  const origLog = console.log;
  try {
    process.env.NODE_ENV = "production";
    process.env.JWT_SECRET = "test-jwt-secret-long-enough-32-chars-minimum";
    process.env.DATABASE_URL = NEON_URI("sslmode=verify-full&channel_binding=require");
    delete require.cache[cfgPath];
    const appCfg = require(cfgPath);

    // Confirm migrate.js succeeds even with JWT_SECRET deleted and captures identical pool options
    delete process.env.JWT_SECRET;
    delete require.cache[migPath];
    console.log = (m) => {
      logged += String(m);
    };
    const fakePool = {
      query: async () => ({ rows: [{ 1: 1 }] }),
      connect: async () => ({ query: async () => ({}), release: () => {} }),
      end: async () => {},
    };
    const origPool = require("pg").Pool;
    require("pg").Pool = function (opts) {
      capturedPoolOpts = opts;
      return fakePool;
    };
    try {
      const { migrate } = require(migPath);
      await migrate();
    } finally {
      require("pg").Pool = origPool;
    }

    assert.deepEqual(capturedPoolOpts.ssl, appCfg.db.ssl);
    assert.equal(capturedPoolOpts.connectionString, appCfg.db.connectionString);
    assert.equal(capturedPoolOpts.enableChannelBinding, appCfg.db.enableChannelBinding);
    assert.equal(capturedPoolOpts.ssl.rejectUnauthorized, true);
    assert.ok(!logged.includes("placeholder_secret") && !logged.includes("demo_user"), "migrate log must not leak credentials");
    assert.ok(logged.includes(`${NEON_HOST}:5432/neondb`), "migrate log should print host/db target");
  } finally {
    console.log = origLog;
    delete require.cache[cfgPath];
    delete require.cache[migPath];
    for (const k of Object.keys(process.env)) if (!(k in prevEnv)) delete process.env[k];
    Object.assign(process.env, prevEnv);
  }
});

test("8. Conflicting/insecure SSL query parameters on remote URLs fail closed without leaking DATABASE_URL", () => {
  const badCases = [
    ["sslmode=no-verify", /sslmode="no-verify"/],
    ["sslmode=disable", /sslmode="disable"/],
    ["sslmode=allow", /sslmode="allow"/],
    ["sslmode=prefer", /sslmode="prefer"/],
    ["ssl=false", /ssl="false"/],
    ["ssl=0", /ssl="0"/],
    ["ssl=no-verify", /ssl="no-verify"/],
  ];
  for (const [qs, re] of badCases) {
    assert.throws(
      () => buildPgConnectionConfig({ DATABASE_URL: NEON_URI(qs) }),
      (err) => re.test(err.message) && !err.message.includes("placeholder_secret") && !err.message.includes("demo_user"),
      qs
    );
  }
  assert.throws(
    () => buildPgConnectionConfig({ DATABASE_URL: NEON_URI("sslmode=verify-full"), DB_SSL: "false" }),
    (err) => /DB_SSL=false/.test(err.message) && !err.message.includes("placeholder_secret")
  );
});

test("9. TLS verification failures are classified as DB-down and fail closed (HTTP 503 on /health and /api)", async () => {
  for (const code of [
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "CERT_HAS_EXPIRED",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "ERR_SSL_WRONG_VERSION_NUMBER",
    "ERR_TLS_HANDSHAKE_TIMEOUT",
  ]) {
    assert.equal(isDbDown({ code, message: "tls error" }), true, `isDbDown(${code})`);
  }

  const db = require("../src/db");
  const app = require("../src/app");
  const origQuery = db.query;
  db.query = async () => {
    const err = new Error("unable to verify the first certificate");
    err.code = "UNABLE_TO_VERIFY_LEAF_SIGNATURE";
    throw err;
  };
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const { port } = server.address();
    const h = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(h.status, 503);
    const hb = await h.json();
    assert.equal(hb.status, "degraded");
    assert.equal(hb.database, "unavailable");
    assert.ok(!JSON.stringify(hb).includes("certificate"), "health error must stay generic");

    const r = await fetch(`http://127.0.0.1:${port}/api/public/registry`);
    assert.equal(r.status, 503);
    const rb = await r.json();
    assert.equal(rb.error, "The registry database is unavailable. Please try again shortly.");
    assert.ok(!JSON.stringify(rb).includes("certificate"), "api error must not expose TLS internals");
  } finally {
    db.query = origQuery;
    server.close();
  }
});
