const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  root,
  environment,
  temporary,
  cleanup,
  startServer,
} = require("./helpers");
const secret = "production-test-secret-01234567890123456789";

test("production rejects missing secrets, incomplete Redis, and ephemeral file defaults", () => {
  const validate = (env) =>
    spawnSync(
      process.execPath,
      ["-e", "require('./lib/config').validateRuntime()"],
      { cwd: root, env: environment(env), encoding: "utf8", windowsHide: true },
    );
  const directory = temporary();
  try {
    assert.notEqual(
      validate({ NODE_ENV: "production", SESSION_SECRET: secret }).status,
      0,
    );
    assert.notEqual(
      validate({ NODE_ENV: "production", CRM_DATA_DIR: directory }).status,
      0,
    );
    assert.notEqual(
      validate({ VERCEL: "1", SESSION_SECRET: secret, CRM_DATA_DIR: directory })
        .status,
      0,
    );
    assert.notEqual(
      validate({
        CRM_STORAGE: "redis",
        KV_REST_API_URL: "https://example.test",
        SESSION_SECRET: secret,
      }).status,
      0,
    );
    assert.notEqual(
      validate({
        CRM_STORAGE: "redis",
        KV_REST_API_URL: "http://example.test",
        KV_REST_API_TOKEN: "test",
        SESSION_SECRET: secret,
        NODE_ENV: "production",
      }).status,
      0,
    );
    assert.notEqual(
      validate({
        CRM_STORAGE: "file",
        APP_ORIGIN: "https://sales.example.com/",
      }).status,
      0,
    );
    assert.equal(
      validate({
        NODE_ENV: "production",
        CRM_DATA_DIR: directory,
        SESSION_SECRET: secret,
        APP_ORIGIN: "https://sales.example.com",
      }).status,
      0,
    );
    assert.equal(
      validate({
        VERCEL: "1",
        CRM_STORAGE: "redis",
        KV_REST_API_URL: "https://example.test",
        KV_REST_API_TOKEN: "test",
        SESSION_SECRET: secret,
      }).status,
      0,
    );
    assert.notEqual(
      validate({
        CRM_STORAGE: "turso",
        TURSO_DATABASE_URL: "https://example.turso.io",
        SESSION_SECRET: secret,
      }).status,
      0,
    );
    assert.notEqual(
      validate({
        CRM_STORAGE: "turso",
        TURSO_DATABASE_URL: "http://example.turso.io",
        TURSO_AUTH_TOKEN: "test",
        SESSION_SECRET: secret,
        NODE_ENV: "production",
      }).status,
      0,
    );
    assert.equal(
      validate({
        VERCEL: "1",
        CRM_STORAGE: "auto",
        TURSO_DATABASE_URL: "libsql://example.turso.io",
        TURSO_AUTH_TOKEN: "test",
        SESSION_SECRET: secret,
      }).status,
      0,
    );
  } finally {
    cleanup(directory);
  }
});

test("Hostinger-style startup binds publicly, accepts proxy origin and retains records and sessions after restart", async () => {
  const directory = temporary();
  const env = {
    NODE_ENV: "production",
    HOST: "",
    CRM_DATA_DIR: directory,
    SESSION_SECRET: secret,
    APP_ORIGIN: "https://sales.example.test",
  };
  let app;
  try {
    const setup = spawnSync(process.execPath, ["scripts/setup.js"], {
      cwd: root,
      env: environment({
        ...env,
        CRM_ADMIN_EMAIL: "admin@example.test",
        CRM_ADMIN_PASSWORD: "deployment-password",
      }),
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(setup.status, 0, setup.stderr);
    app = await startServer(env);
    assert.equal(app.host, "0.0.0.0");
    const login = await fetch(app.url + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: env.APP_ORIGIN },
      body: JSON.stringify({
        email: "admin@example.test",
        password: "deployment-password",
      }),
    });
    assert.equal(login.status, 200);
    assert.match(login.headers.get("set-cookie"), /; Secure/);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const created = await fetch(app.url + "/api/leads", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie,
        Origin: env.APP_ORIGIN,
      },
      body: JSON.stringify({ name: "Survives restart" }),
    });
    assert.equal(created.status, 201);
    await app.stop();
    app = await startServer(env);
    const workspace = await fetch(app.url + "/api/workspace", {
      headers: { cookie },
    });
    assert.equal(workspace.status, 200);
    assert.equal((await workspace.json()).leads[0].name, "Survives restart");
    const blocked = await fetch(app.url + "/api/logout", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie,
        Origin: "https://evil.example.test",
      },
      body: "{}",
    });
    assert.equal(blocked.status, 403);
    assert.equal(
      (await fetch(app.url + "/data/crm/database.json")).status,
      404,
    );
    const backup = spawnSync(
      process.execPath,
      ["scripts/backup.js", path.join(directory, "backups")],
      { cwd: root, env: environment(env), encoding: "utf8", windowsHide: true },
    );
    assert.equal(backup.status, 0, backup.stderr);
    const files = fs.readdirSync(path.join(directory, "backups"));
    const backedUp = JSON.parse(
      fs.readFileSync(path.join(directory, "backups", files[0]), "utf8"),
    );
    assert.equal(backedUp.leads[0].name, "Survives restart");
    const repeat = spawnSync(process.execPath, ["scripts/setup.js"], {
      cwd: root,
      env: environment(env),
      encoding: "utf8",
      windowsHide: true,
    });
    assert.notEqual(repeat.status, 0);
    assert.match(repeat.stderr, /already initialized/);
  } finally {
    if (app) await app.stop();
    cleanup(directory);
  }
});
