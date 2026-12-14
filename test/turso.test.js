// Tests Turso Hrana v2 HTTP pipeline storage, gzip Redis compression, and storage migration.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
const {
  root,
  environment,
  temporary,
  cleanup,
  startServer,
} = require("./helpers");

// Lightweight in-memory SQLite-like mock for Turso /v2/pipeline endpoints used by lib/storage.js
function createTursoMockState() {
  return {
    meta: new Map([["version", "0"]]),
    users: new Map(),
    leads: new Map(),
    audit: new Map(),
    revoked: new Map(),
    legacy: new Map(),
    rateLimits: new Map(),
  };
}
let state = createTursoMockState();
const batons = new Map();
let txLock = Promise.resolve();
let txRelease = null;
let failRequests = false;
const directory = temporary();
let connection, storage;

const valOf = (arg) => {
  if (!arg || arg.type === "null") return null;
  if (arg.type === "integer" || arg.type === "float") return Number(arg.value);
  return arg.value;
};
const encodeCell = (v) => {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "number")
    return Number.isInteger(v)
      ? { type: "integer", value: String(v) }
      : { type: "float", value: v };
  return { type: "text", value: String(v) };
};
const makeExecResult = (cols, rows = [], affected = 0) => ({
  type: "ok",
  response: {
    type: "execute",
    result: {
      cols: cols.map((name) => ({ name, decltype: "TEXT" })),
      rows: rows.map((r) => r.map(encodeCell)),
      affected_row_count: affected,
      last_insert_rowid: null,
    },
  },
});

function cloneState(s) {
  return {
    meta: new Map(s.meta),
    users: new Map(s.users),
    leads: new Map(s.leads),
    audit: new Map(s.audit),
    revoked: new Map(s.revoked),
    legacy: new Map(s.legacy),
    rateLimits: new Map(s.rateLimits),
  };
}

function runSql(target, sql, args = []) {
  const s = sql.trim();
  const a = args.map(valOf);
  if (/^CREATE TABLE IF NOT EXISTS/i.test(s)) return makeExecResult([]);
  if (/^INSERT OR IGNORE INTO crm_meta/i.test(s)) {
    if (!target.meta.has("version")) target.meta.set("version", "0");
    return makeExecResult([], [], 1);
  }
  if (/^SELECT key, value FROM crm_meta WHERE key IN/i.test(s)) {
    const rows = [];
    for (const key of [
      "version",
      "customFields",
      "fieldConfig",
      "wonConfig",
      "wonCustomFields",
    ]) {
      if (target.meta.has(key)) rows.push([key, target.meta.get(key)]);
    }
    return makeExecResult(["key", "value"], rows);
  }
  if (/^INSERT OR REPLACE INTO crm_meta \(key, value\) VALUES \(\?, \?\)/i.test(s)) {
    target.meta.set(String(a[0]), String(a[1]));
    return makeExecResult([], [], 1);
  }
  if (/^SELECT value FROM crm_meta WHERE key = 'version'/i.test(s)) {
    const v = target.meta.get("version");
    return makeExecResult(["value"], v !== undefined ? [[v]] : []);
  }
  if (/^UPDATE crm_meta SET value = \? WHERE key = 'version' AND value = \?/i.test(s)) {
    const [nextV, prevV] = a;
    if (target.meta.get("version") !== String(prevV))
      return makeExecResult([], [], 0);
    target.meta.set("version", String(nextV));
    return makeExecResult([], [], 1);
  }
  for (const tbl of ["users", "leads", "audit"]) {
    const table = "crm_" + tbl;
    if (new RegExp(`^SELECT id, idx, json FROM ${table}`, "i").test(s)) {
      const sorted = [...target[tbl].entries()]
        .map(([id, row]) => [id, row.idx, row.json])
        .sort((x, y) => x[1] - y[1]);
      return makeExecResult(["id", "idx", "json"], sorted);
    }
    if (new RegExp(`^INSERT OR REPLACE INTO ${table}`, "i").test(s)) {
      target[tbl].set(String(a[0]), { idx: Number(a[1]), json: String(a[2]) });
      return makeExecResult([], [], 1);
    }
    if (new RegExp(`^DELETE FROM ${table} WHERE id = \\?`, "i").test(s)) {
      const existed = target[tbl].delete(String(a[0]));
      return makeExecResult([], [], existed ? 1 : 0);
    }
  }
  if (/^SELECT token_hash, exp FROM crm_revoked/i.test(s)) {
    const now = Number(a[0]);
    const rows = [...target.revoked.entries()].filter(([, exp]) => exp > now);
    return makeExecResult(["token_hash", "exp"], rows);
  }
  if (/^INSERT OR REPLACE INTO crm_revoked/i.test(s)) {
    target.revoked.set(String(a[0]), Number(a[1]));
    return makeExecResult([], [], 1);
  }
  if (/^DELETE FROM crm_revoked WHERE token_hash = \?/i.test(s)) {
    target.revoked.delete(String(a[0]));
    return makeExecResult([], [], 1);
  }
  if (/^SELECT kind, id, idx, json FROM crm_legacy/i.test(s)) {
    const rows = [...target.legacy.values()]
      .map((r) => [r.kind, r.id, r.idx, r.json])
      .sort((x, y) => x[2] - y[2]);
    return makeExecResult(["kind", "id", "idx", "json"], rows);
  }
  if (/^INSERT OR REPLACE INTO crm_legacy/i.test(s)) {
    const [kind, id, idx, json] = a;
    target.legacy.set(`${kind}\0${id}`, {
      kind: String(kind),
      id: String(id),
      idx: Number(idx),
      json: String(json),
    });
    return makeExecResult([], [], 1);
  }
  if (/^DELETE FROM crm_legacy WHERE kind = \? AND id = \?/i.test(s)) {
    target.legacy.delete(`${a[0]}\0${a[1]}`);
    return makeExecResult([], [], 1);
  }
  if (/^DELETE FROM crm_rate_limits WHERE key = \? AND until <= \?/i.test(s)) {
    const entry = target.rateLimits.get(String(a[0]));
    if (entry && entry.until <= Number(a[1])) target.rateLimits.delete(String(a[0]));
    return makeExecResult([], [], 1);
  }
  if (/^INSERT OR IGNORE INTO crm_rate_limits/i.test(s)) {
    if (!target.rateLimits.has(String(a[0])))
      target.rateLimits.set(String(a[0]), {
        count: 0,
        until: Number(a[1]),
      });
    return makeExecResult([], [], 1);
  }
  if (/^UPDATE crm_rate_limits SET count = count \+ 1/i.test(s)) {
    const entry = target.rateLimits.get(String(a[0]));
    if (entry) entry.count += 1;
    return makeExecResult([], [], entry ? 1 : 0);
  }
  if (/^SELECT count FROM crm_rate_limits WHERE key = \?/i.test(s)) {
    const entry = target.rateLimits.get(String(a[0]));
    return makeExecResult(["count"], entry ? [[entry.count]] : []);
  }
  if (/^DELETE FROM crm_rate_limits WHERE key = \?/i.test(s)) {
    target.rateLimits.delete(String(a[0]));
    return makeExecResult([], [], 1);
  }
  throw new Error("Unsupported mock SQL: " + s);
}

const mock = http.createServer(async (req, res) => {
  if (failRequests) {
    res.writeHead(503);
    return res.end("unavailable");
  }
  if (req.url !== "/v2/pipeline" || req.method !== "POST") {
    res.writeHead(404);
    return res.end();
  }
  if (req.headers.authorization !== "Bearer test-turso-token") {
    res.writeHead(401);
    return res.end();
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  let baton = body.baton;
  let tx = baton ? batons.get(baton) : null;
  let closed = false;
  const results = [];
  for (const item of body.requests || []) {
    if (item.type === "close") {
      if (baton) batons.delete(baton);
      if (txRelease) {
        const r = txRelease;
        txRelease = null;
        r();
      }
      baton = null;
      closed = true;
      results.push({ type: "ok", response: { type: "close" } });
      continue;
    }
    const sql = item.stmt?.sql?.trim() || "";
    if (/^BEGIN IMMEDIATE$/i.test(sql)) {
      const prev = txLock;
      let release;
      txLock = new Promise((r) => {
        release = r;
      });
      await prev;
      txRelease = release;
      baton = crypto.randomUUID();
      tx = cloneState(state);
      batons.set(baton, tx);
      results.push(makeExecResult([]));
    } else if (/^COMMIT$/i.test(sql)) {
      if (tx) state = tx;
      tx = null;
      if (txRelease) {
        const r = txRelease;
        txRelease = null;
        r();
      }
      results.push(makeExecResult([]));
    } else if (/^ROLLBACK$/i.test(sql)) {
      tx = null;
      if (txRelease) {
        const r = txRelease;
        txRelease = null;
        r();
      }
      results.push(makeExecResult([]));
    } else {
      results.push(runSql(tx || state, sql, item.stmt?.args || []));
    }
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ baton: closed ? null : baton, results }));
});

before(async () => {
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  connection = environment({
    CRM_STORAGE: "turso",
    TURSO_DATABASE_URL: "http://127.0.0.1:" + mock.address().port,
    TURSO_AUTH_TOKEN: "test-turso-token",
    SESSION_SECRET: "turso-test-secret-01234567890123456789",
    CRM_DATA_DIR: directory,
    CRM_LEGACY_DIR: path.join(directory, "legacy"),
  });
  for (const key of Object.keys(process.env))
    if (/^(CRM_|KV_|UPSTASH_|TURSO_|LIBSQL_|VERCEL|SESSION_SECRET$|NODE_ENV$)/.test(key))
      delete process.env[key];
  Object.assign(process.env, connection);
  storage = require("../lib/storage");
});

beforeEach(() => {
  state = createTursoMockState();
  batons.clear();
  failRequests = false;
});

after(async () => {
  await new Promise((resolve) => mock.close(resolve));
  cleanup(directory);
});

const run = (script, args = [], extra = {}) =>
  execFile(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...connection, ...extra },
    windowsHide: true,
  });

test("Turso atomic transactions reject stale snapshots and unavailable store returns 503", async () => {
  const first = await storage.load();
  const second = await storage.load();
  first.leads.push({ id: "a", name: "First" });
  second.leads.push({ id: "b", name: "Second" });
  const results = await Promise.allSettled([
    storage.persist(first),
    storage.persist(second),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.status, 409);
  assert.equal((await storage.load()).leads.length, 1);

  const loaded = await storage.load();
  loaded.customFields = [{ id: "cf1", label: "City", type: "text" }];
  loaded.leads.unshift({ id: "c", name: "Prepended" });
  await storage.persist(loaded);
  const reloaded = await storage.load();
  assert.deepEqual(
    reloaded.leads.map((l) => l.id),
    ["c", reloaded.leads[1].id],
  );
  assert.equal(reloaded.customFields[0].label, "City");

  failRequests = true;
  await assert.rejects(storage.load(), { status: 503 });
});

test("two Node instances share Turso sessions, leads, revocations and login throttling", async () => {
  await run("scripts/setup.js", [], {
    CRM_ADMIN_EMAIL: "admin@example.test",
    CRM_ADMIN_PASSWORD: "turso-test-password",
  });
  const apps = [];
  try {
    apps.push(await startServer(connection), await startServer(connection));
    const login = await fetch(apps[0].url + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "admin@example.test",
        password: "turso-test-password",
      }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const ws = await (
      await fetch(apps[1].url + "/api/workspace", { headers: { cookie } })
    ).json();
    assert.equal(ws.storage.backend, "turso");

    const created = await fetch(apps[0].url + "/api/leads", {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "Turso shared lead" }),
    });
    assert.equal(created.status, 201);
    const ws2 = await (
      await fetch(apps[1].url + "/api/workspace", { headers: { cookie } })
    ).json();
    assert.equal(ws2.leads[0].name, "Turso shared lead");

    assert.equal(
      (
        await fetch(apps[1].url + "/api/logout", {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: "{}",
        })
      ).status,
      200,
    );
    assert.equal(
      (await fetch(apps[0].url + "/api/workspace", { headers: { cookie } }))
        .status,
      401,
    );
    for (let i = 0; i < 21; i++) {
      const attempt = await fetch(apps[i % 2].url + "/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "unknown@example.test",
          password: "wrong",
        }),
      });
      assert.equal(attempt.status, i === 20 ? 429 : 401);
    }
  } finally {
    await Promise.all(apps.map((app) => app.stop()));
  }
});

test("Redis gzip compression round-trips cleanly and storage migration transfers file -> turso safely", async () => {
  const bigJson = JSON.stringify({
    users: [],
    leads: [{ id: "1", notes: "x".repeat(40000) }],
    audit: [],
  });
  const encoded = storage.encodeRedisPayload(bigJson);
  assert.ok(encoded.startsWith("gz:"));
  assert.ok(encoded.length < bigJson.length / 2);
  assert.equal(storage.decodeRedisPayload(encoded), bigJson);

  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "database.json"),
    JSON.stringify({
      users: [{ id: "u1", name: "Admin", email: "a@b.com", role: "admin", active: true }],
      leads: [{ id: "l1", name: "Migrated Lead", stage: "New", priority: "Medium", value: 100, ownerId: "u1", activities: [] }],
      audit: [{ id: "a1", actor: "Admin", action: "Init", time: "2026-01-01T00:00:00Z" }],
    }),
  );
  await run("scripts/migrate-storage.js", ["--from=file", "--to=turso"]);
  const loaded = await storage.load();
  assert.equal(loaded.users.length, 1);
  assert.equal(loaded.leads[0].name, "Migrated Lead");

  await assert.rejects(
    run("scripts/migrate-storage.js", ["--from=file", "--to=turso"]),
    (err) => /already has data/.test(err.stderr),
  );
});
