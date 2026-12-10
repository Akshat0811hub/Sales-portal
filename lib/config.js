const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

// Auto-load .env when started directly via `node server.js` (e.g. Hostinger / PM2)
// without overriding explicit environment variables or test fixtures.
function loadDotEnv() {
  if (
    process.env.NODE_ENV === "test" ||
    ["1", "true"].includes(process.env.VERCEL)
  )
    return;
  const envPath = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(envPath)) return;
  let content;
  try {
    content = fs.readFileSync(envPath, "utf8");
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.hasOwn(process.env, key) && process.env[key] !== "") continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    )
      val = val.slice(1, -1);
    process.env[key] = val;
  }
}

loadDotEnv();

const onVercel = ["1", "true"].includes(process.env.VERCEL);
const production = onVercel || process.env.NODE_ENV === "production";
const kvUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const kvToken =
  process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const tursoRawUrl =
  process.env.TURSO_DATABASE_URL || process.env.LIBSQL_URL || "";
const tursoUrl = tursoRawUrl
  .trim()
  .replace(/^libsql:\/\//i, "https://")
  .replace(/\/+$/, "");
const tursoToken = (
  process.env.TURSO_AUTH_TOKEN ||
  process.env.LIBSQL_AUTH_TOKEN ||
  ""
).trim();
const storage = process.env.CRM_STORAGE || "auto";
const storageMode =
  storage === "auto"
    ? tursoUrl || tursoToken
      ? "turso"
      : kvUrl || kvToken
        ? "redis"
        : "file"
    : storage;
const useTurso = storageMode === "turso";
const useKV = storageMode === "redis";
const redisCompress = (process.env.CRM_REDIS_COMPRESS || "auto").toLowerCase();
const dataDir = path.resolve(
  process.env.CRM_DATA_DIR || path.join(__dirname, "..", "data", "crm"),
);
const legacyDir = path.resolve(
  process.env.CRM_LEGACY_DIR || path.join(__dirname, "..", "data", "sales"),
);
const secret =
  process.env.SESSION_SECRET ||
  (production || useKV || useTurso
    ? ""
    : crypto.randomBytes(32).toString("hex"));
const appOrigin = process.env.APP_ORIGIN || "";

function configurationError(message) {
  throw Object.assign(new Error(message), { status: 503 });
}

function validateRemoteUrl(raw, label) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    configurationError(`Invalid ${label}`);
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (production && url.protocol !== "https:")
  )
    configurationError(`${label} must use HTTPS in production`);
}

function validateStorage() {
  if (!["auto", "file", "redis", "turso"].includes(storage))
    configurationError("CRM_STORAGE must be auto, file, redis or turso");
  if (!["auto", "true", "false"].includes(redisCompress))
    configurationError("CRM_REDIS_COMPRESS must be auto, true or false");
  if (useKV) {
    if (!kvUrl || !kvToken)
      configurationError("Configure both Redis REST URL and token");
    validateRemoteUrl(kvUrl, "Redis REST URL");
  }
  if (useTurso) {
    if (!tursoUrl || !tursoToken)
      configurationError("Configure both Turso database URL and auth token");
    validateRemoteUrl(tursoUrl, "Turso database URL");
  }
  if (onVercel && !useKV && !useTurso)
    configurationError(
      "Vercel requires persistent Redis or Turso storage; configure database credentials",
    );
  if (
    production &&
    storageMode === "file" &&
    (!process.env.CRM_DATA_DIR || !path.isAbsolute(process.env.CRM_DATA_DIR))
  )
    configurationError(
      "File storage in production requires CRM_DATA_DIR as an absolute persistent private directory",
    );
}

function validateRuntime() {
  validateStorage();
  if ((production || useKV || useTurso) && secret.length < 32)
    configurationError(
      "Set SESSION_SECRET to a random secret of at least 32 characters",
    );
  if (appOrigin) {
    let url;
    try {
      url = new URL(appOrigin);
    } catch {
      configurationError("Invalid APP_ORIGIN");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== appOrigin)
      configurationError(
        "APP_ORIGIN must be an origin such as https://sales.example.com, without a trailing slash",
      );
  }
}

module.exports = {
  onVercel,
  production,
  kvUrl,
  kvToken,
  tursoUrl,
  tursoToken,
  storage,
  storageMode,
  useKV,
  useTurso,
  redisCompress,
  dataDir,
  legacyDir,
  secret,
  appOrigin,
  kvKey: process.env.CRM_KV_KEY || "orbit-sales-db",
  secureCookies: production || process.env.COOKIE_SECURE === "true",
  trustProxy: onVercel || process.env.TRUST_PROXY === "true",
  validateStorage,
  validateRuntime,
};
