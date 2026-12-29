const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const config = require("./config");

const FILE = path.join(config.dataDir, "database.json");
const snapshots = new WeakMap();
const memoryAttempts = new Map();
const MAX_LOCAL_AUDIT = 2000;
const GZIP_PREFIX = "gz:";
const GZIP_THRESHOLD_BYTES = 32768;

const empty = () => ({ users: [], leads: [], audit: [] });
const conflict = () =>
  Object.assign(
    new Error("Workspace changed while saving. Refresh and try again."),
    { status: 409 },
  );
const unavailable = (
  message = "Database is temporarily unavailable. Please try again.",
) => Object.assign(new Error(message), { status: 503 });

function parse(raw) {
  const db = raw === null ? empty() : JSON.parse(raw);
  if (
    !db ||
    !["users", "leads", "audit"].every((key) => Array.isArray(db[key]))
  )
    throw new Error(
      "Invalid CRM database: expected users, leads and audit arrays",
    );
  return db;
}

function decodeRedisPayload(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && raw.startsWith(GZIP_PREFIX)) {
    try {
      return zlib
        .gunzipSync(Buffer.from(raw.slice(GZIP_PREFIX.length), "base64"))
        .toString("utf8");
    } catch {
      throw new Error("Invalid compressed CRM database payload");
    }
  }
  return raw;
}

function encodeRedisPayload(json) {
  const shouldCompress =
    config.redisCompress === "true" ||
    (config.redisCompress === "auto" &&
      Buffer.byteLength(json, "utf8") > GZIP_THRESHOLD_BYTES);
  if (!shouldCompress) return json;
  return (
    GZIP_PREFIX + zlib.gzipSync(Buffer.from(json, "utf8")).toString("base64")
  );
}

function rawFile() {
  try {
    return fs.readFileSync(FILE, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

// Synchronous helpers are for offline local fixtures and migration tools only.
function read() {
  return parse(rawFile());
}
function save(db) {
  parse(JSON.stringify(db));
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const temporary = FILE + "." + crypto.randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(db, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    fs.renameSync(temporary, FILE);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

async function kv(command) {
  config.validateStorage();
  let response, result;
  try {
    response = await fetch(config.kvUrl, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + config.kvToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(10000),
    });
    result = await response.json();
  } catch {
    throw unavailable();
  }
  if (
    !response.ok ||
    !result ||
    typeof result !== "object" ||
    result.error ||
    !Object.hasOwn(result, "result")
  )
    throw unavailable(
      "Database request failed. Check the Redis connection and permissions.",
    );
  return result.result;
}

// ---- Turso / libSQL Hrana v2 HTTP Pipeline ----
function tursoArg(value) {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "number")
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) }
      : { type: "float", value };
  return { type: "text", value: String(value) };
}

function tursoCell(cell) {
  if (!cell || cell.type === "null") return null;
  if (cell.type === "integer" || cell.type === "float")
    return Number(cell.value);
  if (cell.type === "blob") return cell.base64;
  return cell.value;
}

async function tursoPipeline(requests, baton = null) {
  config.validateStorage();
  let response, data;
  try {
    response = await fetch(config.tursoUrl + "/v2/pipeline", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + config.tursoToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ baton, requests }),
      signal: AbortSignal.timeout(15000),
    });
    data = await response.json();
  } catch {
    throw unavailable();
  }
  if (
    !response.ok ||
    !data ||
    typeof data !== "object" ||
    !Array.isArray(data.results)
  )
    throw unavailable(
      "Database request failed. Check the Turso URL and auth token.",
    );
  for (const item of data.results) {
    if (item.type === "error") {
      const msg = item.error?.message || "Turso query failed";
      const err = unavailable("Database query error: " + msg);
      err.tursoMessage = msg;
      throw err;
    }
  }
  return data;
}

const tursoExec = (sql, args = []) => ({
  type: "execute",
  stmt: { sql, args: args.map(tursoArg) },
});

const tursoRows = (executeResult) => {
  const res = executeResult?.response?.result;
  if (!res || !Array.isArray(res.rows)) return [];
  const cols = res.cols.map((c) => c.name);
  return res.rows.map((row) =>
    Object.fromEntries(cols.map((name, i) => [name, tursoCell(row[i])])),
  );
};

let schemaReadyFor = "";
async function ensureTursoSchema(force = false) {
  if (!force && schemaReadyFor === config.tursoUrl) return;
  const statements = [
    "CREATE TABLE IF NOT EXISTS crm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS crm_users (id TEXT PRIMARY KEY, idx INTEGER NOT NULL, json TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS crm_leads (id TEXT PRIMARY KEY, idx INTEGER NOT NULL, json TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS crm_audit (id TEXT PRIMARY KEY, idx INTEGER NOT NULL, json TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS crm_revoked (token_hash TEXT PRIMARY KEY, exp INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS crm_legacy (kind TEXT NOT NULL, id TEXT NOT NULL, idx INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (kind, id))",
    "CREATE TABLE IF NOT EXISTS crm_rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL)",
    "INSERT OR IGNORE INTO crm_meta (key, value) VALUES ('version', '0')",
  ];
  await tursoPipeline([
    ...statements.map((sql) => tursoExec(sql)),
    { type: "close" },
  ]);
  schemaReadyFor = config.tursoUrl;
}

function assignOrderedIndices(items, prevMap, keyFn) {
  const existing = items
    .map((item) => prevMap.get(keyFn(item)))
    .filter(Boolean);
  let minIdx = existing.length
    ? Math.min(...existing.map((e) => e.idx))
    : 0;
  let maxIdx = existing.length
    ? Math.max(...existing.map((e) => e.idx))
    : 0;
  const result = new Array(items.length);
  // Keep unchanged relative indices when possible; pack cleanly if order inverted.
  let prev = -Infinity;
  let needsRepack = false;
  const knownIdx = items.map((item) => prevMap.get(keyFn(item))?.idx ?? null);
  for (let i = 0; i < items.length; i++) {
    if (knownIdx[i] !== null) {
      if (knownIdx[i] <= prev) {
        needsRepack = true;
        break;
      }
      prev = knownIdx[i];
    }
  }
  if (needsRepack) {
    for (let i = 0; i < items.length; i++) result[i] = i * 1000;
    return result;
  }
  // Fill gaps around anchored indices cleanly.
  let lastKnownPos = -1;
  for (let i = 0; i <= items.length; i++) {
    const isEnd = i === items.length;
    if (!isEnd && knownIdx[i] === null) continue;
    const count = i - lastKnownPos - 1;
    if (count > 0) {
      const leftIdx = lastKnownPos >= 0 ? knownIdx[lastKnownPos] : null;
      const rightIdx = !isEnd ? knownIdx[i] : null;
      if (leftIdx === null && rightIdx === null) {
        for (let k = 0; k < count; k++) result[k] = k * 1000;
      } else if (leftIdx === null) {
        for (let k = 0; k < count; k++)
          result[lastKnownPos + 1 + k] = rightIdx - (count - k) * 1000;
      } else if (rightIdx === null) {
        for (let k = 0; k < count; k++)
          result[lastKnownPos + 1 + k] = leftIdx + (k + 1) * 1000;
      } else {
        const step = (rightIdx - leftIdx) / (count + 1);
        if (step < 1) {
          for (let j = 0; j < items.length; j++) result[j] = j * 1000;
          return result;
        }
        for (let k = 0; k < count; k++)
          result[lastKnownPos + 1 + k] = Math.floor(leftIdx + step * (k + 1));
      }
    }
    if (!isEnd) result[i] = knownIdx[i];
    lastKnownPos = i;
  }
  void minIdx;
  void maxIdx;
  return result;
}

function diffTableStatements(table, items, prevMap, keyFn) {
  const stmts = [];
  const nextMap = new Map();
  const indices = assignOrderedIndices(items, prevMap, keyFn);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const id = String(keyFn(item));
    const idx = indices[i];
    const json = JSON.stringify(item);
    nextMap.set(id, { idx, json });
    const prev = prevMap.get(id);
    if (!prev || prev.idx !== idx || prev.json !== json)
      stmts.push(
        tursoExec(
          `INSERT OR REPLACE INTO ${table} (id, idx, json) VALUES (?, ?, ?)`,
          [id, idx, json],
        ),
      );
  }
  for (const id of prevMap.keys()) {
    if (!nextMap.has(id))
      stmts.push(tursoExec(`DELETE FROM ${table} WHERE id = ?`, [id]));
  }
  return { stmts, nextMap };
}

const TURSO_META_KEYS = [
  "customFields",
  "fieldConfig",
  "wonConfig",
  "wonCustomFields",
  "websiteConfig",
  "pushConfig",
  "messageTemplates",
];

async function loadTursoWithMeta() {
  await ensureTursoSchema();
  const now = Date.now();
  const data = await tursoPipeline([
    tursoExec(
      "SELECT key, value FROM crm_meta WHERE key IN ('version', 'customFields', 'fieldConfig', 'wonConfig', 'wonCustomFields', 'websiteConfig', 'pushConfig', 'messageTemplates')",
    ),
    tursoExec("SELECT id, idx, json FROM crm_users ORDER BY idx ASC"),
    tursoExec("SELECT id, idx, json FROM crm_leads ORDER BY idx ASC"),
    tursoExec("SELECT id, idx, json FROM crm_audit ORDER BY idx ASC"),
    tursoExec("SELECT token_hash, exp FROM crm_revoked WHERE exp > ?", [now]),
    tursoExec("SELECT kind, id, idx, json FROM crm_legacy ORDER BY idx ASC"),
    { type: "close" },
  ]);
  const metaRows = new Map(
    tursoRows(data.results[0]).map((r) => [r.key, r.value]),
  );
  const version = Number(metaRows.get("version") || 0);
  const metaJson = {};
  for (const key of TURSO_META_KEYS) {
    metaJson[key] = metaRows.get(key) || "";
  }
  const usersMap = new Map();
  const leadsMap = new Map();
  const auditMap = new Map();
  const revokedMap = new Map();
  const legacyMap = new Map();

  const users = tursoRows(data.results[1]).map((r) => {
    usersMap.set(r.id, { idx: Number(r.idx), json: r.json });
    return JSON.parse(r.json);
  });
  const leads = tursoRows(data.results[2]).map((r) => {
    leadsMap.set(r.id, { idx: Number(r.idx), json: r.json });
    return JSON.parse(r.json);
  });
  const audit = tursoRows(data.results[3]).map((r) => {
    auditMap.set(r.id, { idx: Number(r.idx), json: r.json });
    return JSON.parse(r.json);
  });
  const db = { users, leads, audit };
  for (const key of TURSO_META_KEYS) {
    if (!metaRows.has(key)) continue;
    const parsed = JSON.parse(metaRows.get(key));
    if (Array.isArray(parsed) ? parsed.length : parsed && Object.keys(parsed).length)
      db[key] = parsed;
  }

  const revokedRows = tursoRows(data.results[4]);
  if (revokedRows.length) {
    db.revokedSessions = {};
    for (const r of revokedRows) {
      const exp = Number(r.exp);
      db.revokedSessions[r.token_hash] = exp;
      revokedMap.set(r.token_hash, exp);
    }
  }

  const legacyRows = tursoRows(data.results[5]);
  if (legacyRows.length) {
    db.legacyHistory = {};
    for (const r of legacyRows) {
      db.legacyHistory[r.kind] ||= [];
      db.legacyHistory[r.kind].push(JSON.parse(r.json));
      legacyMap.set(r.kind + "\0" + r.id, {
        kind: r.kind,
        id: r.id,
        idx: Number(r.idx),
        json: r.json,
      });
    }
  }

  snapshots.set(db, {
    kind: "turso",
    version,
    metaJson,
    usersMap,
    leadsMap,
    auditMap,
    revokedMap,
    legacyMap,
  });
  return db;
}

async function persistTurso(db, snap) {
  await ensureTursoSchema();
  const nextVersion = snap.version + 1;
  const openRes = await tursoPipeline([
    tursoExec("BEGIN IMMEDIATE"),
    tursoExec("UPDATE crm_meta SET value = ? WHERE key = 'version' AND value = ?", [
      String(nextVersion),
      String(snap.version),
    ]),
  ]);
  const baton = openRes.baton;
  const affected = openRes.results[1]?.response?.result?.affected_row_count ?? 0;
  if (affected !== 1) {
    if (baton) {
      await tursoPipeline(
        [tursoExec("ROLLBACK"), { type: "close" }],
        baton,
      ).catch(() => {});
    }
    throw conflict();
  }

  const stmts = [];
  const uDiff = diffTableStatements("crm_users", db.users, snap.usersMap, (u) => u.id);
  const lDiff = diffTableStatements("crm_leads", db.leads, snap.leadsMap, (l) => l.id);
  const aDiff = diffTableStatements("crm_audit", db.audit, snap.auditMap, (a) => a.id);
  stmts.push(...uDiff.stmts, ...lDiff.stmts, ...aDiff.stmts);

  // Revoked sessions
  const nextRevokedMap = new Map();
  const now = Date.now();
  for (const [hash, exp] of Object.entries(db.revokedSessions || {})) {
    if (exp <= now) continue;
    nextRevokedMap.set(hash, exp);
    if (snap.revokedMap.get(hash) !== exp)
      stmts.push(
        tursoExec(
          "INSERT OR REPLACE INTO crm_revoked (token_hash, exp) VALUES (?, ?)",
          [hash, exp],
        ),
      );
  }
  for (const hash of snap.revokedMap.keys()) {
    if (!nextRevokedMap.has(hash))
      stmts.push(
        tursoExec("DELETE FROM crm_revoked WHERE token_hash = ?", [hash]),
      );
  }

  // Legacy history
  const nextLegacyMap = new Map();
  for (const [kind, list] of Object.entries(db.legacyHistory || {})) {
    if (!Array.isArray(list)) continue;
    const prevKindMap = new Map();
    for (const [, entry] of snap.legacyMap)
      if (entry.kind === kind) prevKindMap.set(entry.id, entry);
    const keyOf = (record, fallback) =>
      record?.id == null ? "row-" + fallback : String(record.id);
    const seen = new Set();
    const keyed = list.map((record, i) => {
      let id = keyOf(record, i);
      if (seen.has(id)) id = id + "#" + i;
      seen.add(id);
      return { id, record };
    });
    const indices = assignOrderedIndices(keyed, prevKindMap, (x) => x.id);
    for (let i = 0; i < keyed.length; i++) {
      const { id, record } = keyed[i];
      const idx = indices[i];
      const json = JSON.stringify(record);
      const mapKey = kind + "\0" + id;
      nextLegacyMap.set(mapKey, { kind, id, idx, json });
      const prev = prevKindMap.get(id);
      if (!prev || prev.idx !== idx || prev.json !== json)
        stmts.push(
          tursoExec(
            "INSERT OR REPLACE INTO crm_legacy (kind, id, idx, json) VALUES (?, ?, ?, ?)",
            [kind, id, idx, json],
          ),
        );
    }
  }
  for (const [mapKey, entry] of snap.legacyMap) {
    if (!nextLegacyMap.has(mapKey))
      stmts.push(
        tursoExec("DELETE FROM crm_legacy WHERE kind = ? AND id = ?", [
          entry.kind,
          entry.id,
        ]),
      );
  }

  const nextMetaJson = {};
  for (const key of TURSO_META_KEYS) {
    const emptyDefault = key === "customFields" || key === "messageTemplates" ? "[]" : "{}";
    const val = db[key];
    nextMetaJson[key] = val !== undefined ? JSON.stringify(val) : emptyDefault;
    if (nextMetaJson[key] !== (snap.metaJson?.[key] || emptyDefault)) {
      stmts.push(
        tursoExec("INSERT OR REPLACE INTO crm_meta (key, value) VALUES (?, ?)", [
          key,
          nextMetaJson[key],
        ]),
      );
    }
  }

  try {
    await tursoPipeline(
      [...stmts, tursoExec("COMMIT"), { type: "close" }],
      baton,
    );
  } catch (err) {
    if (baton) {
      await tursoPipeline(
        [tursoExec("ROLLBACK"), { type: "close" }],
        baton,
      ).catch(() => {});
    }
    throw err;
  }

  snapshots.set(db, {
    kind: "turso",
    version: nextVersion,
    metaJson: nextMetaJson,
    usersMap: uDiff.nextMap,
    leadsMap: lDiff.nextMap,
    auditMap: aDiff.nextMap,
    revokedMap: nextRevokedMap,
    legacyMap: nextLegacyMap,
  });
}

async function load() {
  config.validateStorage();
  if (config.useTurso) return loadTursoWithMeta();
  const raw = config.useKV ? await kv(["GET", config.kvKey]) : rawFile();
  const db = parse(config.useKV ? decodeRedisPayload(raw) : raw);
  snapshots.set(db, raw);
  return db;
}

// Compare-and-set prevents a second process/request from overwriting newer data.
const compareAndSet = `
  local current = redis.call('GET', KEYS[1])
  if (current or '') ~= ARGV[1] then return 0 end
  redis.call('SET', KEYS[1], ARGV[2])
  return 1
`;
async function persist(db) {
  if (!snapshots.has(db)) throw new Error("Load the database before saving it");
  if (Array.isArray(db.audit) && db.audit.length > MAX_LOCAL_AUDIT)
    db.audit.length = MAX_LOCAL_AUDIT;
  const snap = snapshots.get(db);
  if (config.useTurso) {
    parse(JSON.stringify(db));
    return persistTurso(db, snap);
  }
  const previous = snap;
  const nextJson = JSON.stringify(db);
  parse(nextJson);
  if (config.useKV) {
    const nextRaw = encodeRedisPayload(nextJson);
    if (
      (await kv([
        "EVAL",
        compareAndSet,
        1,
        config.kvKey,
        previous ?? "",
        nextRaw,
      ])) !== 1
    )
      throw conflict();
    snapshots.set(db, nextRaw);
  } else {
    // No await between comparison and rename: atomic within the supported single process.
    if (rawFile() !== previous) throw conflict();
    save(db);
    snapshots.set(db, rawFile());
  }
}

async function throttleCheck(key, limit, windowMs = 900000) {
  const now = Date.now();
  if (config.useKV) {
    const ttlSec = Math.max(1, Math.ceil(windowMs / 1000));
    const count = await kv([
      "EVAL",
      `local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], ${ttlSec}) end; return n`,
      1,
      key,
    ]);
    return count > limit;
  }
  if (config.useTurso) {
    await ensureTursoSchema();
    const until = now + windowMs;
    const res = await tursoPipeline([
      tursoExec("DELETE FROM crm_rate_limits WHERE key = ? AND until <= ?", [
        key,
        now,
      ]),
      tursoExec(
        "INSERT OR IGNORE INTO crm_rate_limits (key, count, until) VALUES (?, 0, ?)",
        [key, until],
      ),
      tursoExec(
        "UPDATE crm_rate_limits SET count = count + 1 WHERE key = ?",
        [key],
      ),
      tursoExec("SELECT count FROM crm_rate_limits WHERE key = ?", [key]),
      { type: "close" },
    ]);
    const count = Number(tursoRows(res.results[3])[0]?.count || 1);
    return count > limit;
  }
  for (const [k, value] of memoryAttempts)
    if (value.until <= now) memoryAttempts.delete(k);
  const rate = memoryAttempts.get(key) || { count: 0, until: now + windowMs };
  const count = ++rate.count;
  memoryAttempts.set(key, rate);
  return count > limit;
}

async function throttleClear(key) {
  if (config.useKV) {
    await kv(["DEL", key]);
    return;
  }
  if (config.useTurso) {
    await ensureTursoSchema();
    await tursoPipeline([
      tursoExec("DELETE FROM crm_rate_limits WHERE key = ?", [key]),
      { type: "close" },
    ]);
    return;
  }
  memoryAttempts.delete(key);
}

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}

function storageStats(db) {
  const jsonBytes = Buffer.byteLength(JSON.stringify(db), "utf8");
  const snap = snapshots.get(db);
  const breakdown = {
    leadsBytes: byteSize(db.leads || []),
    leadsCount: Array.isArray(db.leads) ? db.leads.length : 0,
    auditBytes: byteSize(db.audit || []),
    auditCount: Array.isArray(db.audit) ? db.audit.length : 0,
    usersBytes: byteSize(db.users || []),
    usersCount: Array.isArray(db.users) ? db.users.length : 0,
    customFieldsBytes: byteSize(db.customFields || []),
    customFieldsCount: Array.isArray(db.customFields)
      ? db.customFields.length
      : 0,
  };
  const summarize = (usedBytes, limitBytes) => {
    const remainingBytes =
      limitBytes > 0 ? Math.max(0, limitBytes - usedBytes) : null;
    const rawPct = limitBytes > 0 ? (usedBytes / limitBytes) * 100 : 0;
    const percentUsed =
      limitBytes > 0 ? Math.min(100, Number(rawPct.toFixed(2))) : 0;
    const status =
      limitBytes <= 0
        ? "ok"
        : rawPct >= 98
          ? "full"
          : rawPct >= 85
            ? "critical"
            : rawPct >= 70
              ? "warning"
              : "ok";
    return {
      limitBytes,
      remainingBytes,
      percentUsed,
      status,
      breakdown,
    };
  };
  if (config.useTurso)
    return {
      backend: "turso",
      approxBytes: jsonBytes,
      storedBytes: jsonBytes,
      limitLabel: "5 GB (Turso Cloud SQLite)",
      compressed: false,
      ...summarize(jsonBytes, 5 * 1024 * 1024 * 1024),
    };
  if (config.useKV) {
    const storedBytes =
      typeof snap === "string" ? Buffer.byteLength(snap, "utf8") : jsonBytes;
    const compressed = typeof snap === "string" && snap.startsWith(GZIP_PREFIX);
    return {
      backend: "redis",
      approxBytes: jsonBytes,
      storedBytes,
      limitLabel: compressed
        ? "256 MB Redis (gzip ~1 GB+ raw)"
        : "256 MB Upstash Redis",
      compressed,
      ...summarize(storedBytes, 256 * 1024 * 1024),
    };
  }
  return {
    backend: "file",
    approxBytes: jsonBytes,
    storedBytes: jsonBytes,
    limitLabel: "Host disk (local/VPS)",
    compressed: false,
    ...summarize(jsonBytes, null),
  };
}

module.exports = {
  DIR: config.dataDir,
  FILE,
  read,
  save,
  load,
  persist,
  kv,
  parse,
  tursoPipeline,
  decodeRedisPayload,
  encodeRedisPayload,
  throttleCheck,
  throttleClear,
  storageStats,
};
