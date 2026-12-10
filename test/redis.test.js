// Tests the REST contract against an isolated double, never a real cloud store.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
const {
  root,
  environment,
  temporary,
  cleanup,
  startServer,
} = require("./helpers");
const values = new Map();
const directory = temporary();
let connection,
  storage,
  failRequests = false;
const mock = http.createServer(async (req, res) => {
  if (failRequests) {
    res.writeHead(503);
    return res.end("unavailable");
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  try {
    assert.equal(req.headers.authorization, "Bearer test-token");
    const command = JSON.parse(raw);
    const [name, key, value, option] = command;
    let result;
    if (name === "GET") result = values.get(key) ?? null;
    else if (name === "DEL") result = Number(values.delete(key));
    else if (name === "SET") {
      if (option === "NX" && values.has(key)) result = null;
      else {
        values.set(key, value);
        result = "OK";
      }
    } else if (name === "EVAL") {
      const [, script, keyCount, scriptKey, previous, next] = command;
      assert.equal(keyCount, 1);
      if (script.includes("redis.call('INCR'")) {
        assert.match(script, /EXPIRE/);
        result = (values.get(scriptKey) || 0) + 1;
        values.set(scriptKey, result);
      } else {
        assert.match(script, /GET/);
        assert.match(script, /ARGV\[1\]/);
        assert.match(script, /SET/);
        if ((values.get(scriptKey) ?? "") !== previous) result = 0;
        else {
          values.set(scriptKey, next);
          result = 1;
        }
      }
    } else throw new Error("Unsupported test command: " + name);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ result }));
  } catch (error) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: error.message }));
  }
});
before(async () => {
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  connection = environment({
    CRM_STORAGE: "redis",
    UPSTASH_REDIS_REST_URL: "http://127.0.0.1:" + mock.address().port,
    UPSTASH_REDIS_REST_TOKEN: "test-token",
    CRM_KV_KEY: "test-db",
    SESSION_SECRET: "redis-test-secret-01234567890123456789",
    CRM_DATA_DIR: directory,
    CRM_LEGACY_DIR: path.join(directory, "legacy"),
  });
  for (const key of Object.keys(process.env))
    if (/^(CRM_|KV_|UPSTASH_|VERCEL|SESSION_SECRET$|NODE_ENV$)/.test(key))
      delete process.env[key];
  Object.assign(process.env, connection);
  storage = require("../lib/storage");
});
beforeEach(() => {
  values.clear();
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

test("Redis atomic writes reject stale snapshots and unavailable storage returns 503", async () => {
  const first = await storage.load(),
    second = await storage.load();
  first.leads.push({ id: "a", name: "First" });
  second.leads.push({ id: "b", name: "Second" });
  const results = await Promise.allSettled([
    storage.persist(first),
    storage.persist(second),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.status, 409);
  assert.equal((await storage.load()).leads.length, 1);
  failRequests = true;
  await assert.rejects(storage.load(), { status: 503 });
});

test("two Node instances share sessions, lead changes, logout revocations and login throttling", async () => {
  await run("scripts/setup.js", [], {
    CRM_ADMIN_EMAIL: "admin@example.test",
    CRM_ADMIN_PASSWORD: "redis-test-password",
  });
  const apps = [];
  try {
    apps.push(await startServer(connection), await startServer(connection));
    const login = await fetch(apps[0].url + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "admin@example.test",
        password: "redis-test-password",
      }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal(
      (await fetch(apps[1].url + "/api/workspace", { headers: { cookie } }))
        .status,
      200,
    );
    const created = await fetch(apps[0].url + "/api/leads", {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "Shared lead" }),
    });
    assert.equal(created.status, 201);
    const workspace = await fetch(apps[1].url + "/api/workspace", {
      headers: { cookie },
    });
    assert.equal((await workspace.json()).leads[0].name, "Shared lead");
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

test("setup, backup and legacy import use Redis; repeat imports and pushes preserve existing records", async () => {
  await run("scripts/setup.js", [], {
    CRM_ADMIN_EMAIL: "admin@example.test",
    CRM_ADMIN_PASSWORD: "redis-test-password",
  });
  fs.mkdirSync(connection.CRM_LEGACY_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(connection.CRM_LEGACY_DIR, "leads.json"),
    JSON.stringify([{ id: "legacy-one", clientName: "Imported client" }]),
  );
  fs.writeFileSync(
    path.join(connection.CRM_LEGACY_DIR, "call_logs.json"),
    JSON.stringify([{ id: "call-one", recruiterName: "Workspace Admin" }]),
  );
  fs.writeFileSync(
    path.join(connection.CRM_LEGACY_DIR, "messages.json"),
    JSON.stringify([
      {
        id: "message-one",
        salesPerson: "Workspace Admin",
        text: "Imported message",
      },
    ]),
  );
  await run("scripts/import-legacy.js");
  await run("scripts/import-legacy.js");
  const db = await storage.load();
  assert.equal(db.leads.length, 1);
  assert.equal(db.legacyHistory.call_logs.length, 1);
  assert.equal(db.legacyHistory.messages.length, 1);
  const backupDirectory = path.join(directory, "redis-backups");
  await run("scripts/backup.js", [backupDirectory]);
  const backup = JSON.parse(
    fs.readFileSync(
      path.join(backupDirectory, fs.readdirSync(backupDirectory)[0]),
      "utf8",
    ),
  );
  assert.equal(backup.leads[0].name, "Imported client");
  fs.writeFileSync(
    storage.FILE,
    JSON.stringify({ users: [], leads: [], audit: [] }),
  );
  await assert.rejects(run("scripts/push-to-kv.js"), (error) =>
    /Nothing was overwritten/.test(error.stderr),
  );
  assert.equal((await storage.load()).leads.length, 1);
  await assert.rejects(run("scripts/setup.js"), (error) =>
    /already initialized/.test(error.stderr),
  );
  values.delete("test-db");
  await run("scripts/push-to-kv.js");
  assert.deepEqual(await storage.load(), { users: [], leads: [], audit: [] });
});
