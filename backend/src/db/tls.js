// backend/src/db/tls.js — single source of truth for PostgreSQL TLS configuration.
// Zero dependency on config.js so standalone scripts (e.g. database/migrate.js) never require JWT_SECRET.
// Strips URL SSL/channel-binding params so pg-connection-string cannot overwrite explicit TLS settings.
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const INSECURE_SSLMODES = new Set(["disable", "allow", "prefer", "no-verify"]);
const STRIPPED_PARAMS = [
  "ssl",
  "sslmode",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "sslnegotiation",
  "uselibpqcompat",
  "channel_binding",
];

function isLocalHost(hostname) {
  return LOCAL_HOSTS.has((hostname || "").toLowerCase());
}

// A one-word name such as the "db" service of docker-compose.yml cannot be an internet host, so DB_SSL=false may turn TLS off for it.
function mayUsePlaintext(hostname, env) {
  return isLocalHost(hostname) || (env.DB_SSL === "false" && /^[a-z][a-z0-9_-]*$/i.test(hostname || ""));
}

function getRawConnectionString(env = process.env) {
  return env.DATABASE_URL || env.POSTGRES_URL || env.SUPABASE_DATABASE_URL || "";
}

function describePgTarget(connectionString, env = process.env) {
  if (!connectionString) {
    return `${env.DB_HOST || "localhost"}:${Number(env.DB_PORT || 5432)}/${env.DB_NAME || "blue_carbon_mrv"}`;
  }
  try {
    const u = new URL(connectionString);
    return `${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname || ""}`;
  } catch {
    return "[invalid-url]";
  }
}

function buildPgConnectionConfig(env = process.env) {
  const raw = getRawConnectionString(env);
  if (!raw) {
    const host = env.DB_HOST || "localhost";
    const port = Number(env.DB_PORT || 5432);
    const database = env.DB_NAME || "blue_carbon_mrv";
    const remote = !mayUsePlaintext(host, env);
    if (remote && env.DB_SSL === "false") {
      throw new Error("Refusing insecure PostgreSQL configuration: DB_SSL=false is not allowed for remote hosts.");
    }
    const useTls = remote || env.DB_SSL === "true";
    return {
      host,
      port,
      database,
      user: env.DB_USER || "postgres",
      password: env.DB_PASSWORD,
      ssl: useTls ? { rejectUnauthorized: true, minVersion: "TLSv1.2" } : undefined,
      target: `${host}:${port}/${database}`,
    };
  }

  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Invalid DATABASE_URL format.");
  }
  if (!u.hostname) throw new Error("DATABASE_URL is missing a hostname.");

  const local = mayUsePlaintext(u.hostname, env);
  const sslmode = (u.searchParams.get("sslmode") || "").toLowerCase();
  const sslParam = (u.searchParams.get("ssl") || "").toLowerCase();
  const channelBinding = (u.searchParams.get("channel_binding") || "").toLowerCase();

  if (!local) {
    if (INSECURE_SSLMODES.has(sslmode)) {
      throw new Error(`Refusing insecure PostgreSQL sslmode="${sslmode}" for remote host.`);
    }
    if (sslParam === "false" || sslParam === "0" || sslParam === "no-verify") {
      throw new Error(`Refusing insecure PostgreSQL ssl="${sslParam}" for remote host.`);
    }
    if (env.DB_SSL === "false") {
      throw new Error("Refusing insecure PostgreSQL configuration: DB_SSL=false is not allowed for remote hosts.");
    }
  }

  for (const key of STRIPPED_PARAMS) u.searchParams.delete(key);

  const enableTls =
    !local ||
    env.DB_SSL === "true" ||
    sslmode === "require" ||
    sslmode === "verify-ca" ||
    sslmode === "verify-full" ||
    sslParam === "true" ||
    sslParam === "1";

  return {
    connectionString: u.toString(),
    ssl: enableTls ? { rejectUnauthorized: true, minVersion: "TLSv1.2" } : undefined,
    enableChannelBinding: channelBinding === "require" ? true : undefined,
    target: describePgTarget(raw, env),
  };
}

module.exports = { buildPgConnectionConfig, describePgTarget, isLocalHost };
