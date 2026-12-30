const { test, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
process.env.CRM_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "orbit-test-"),
);
process.env.CRM_STORAGE = "file";
process.env.NODE_ENV = "test";
process.env.VERCEL = "0";
process.env.APP_ORIGIN = "";
process.env.COOKIE_SECURE = "false";
process.env.CRM_LEGACY_DIR = path.join(process.env.CRM_DATA_DIR, "legacy");
const { server, handler, save, hash, read } = require("../server");
save({
  users: [
    {
      id: "admin",
      name: "Admin",
      email: "admin@test.com",
      role: "admin",
      active: true,
      passwordHash: hash("test-password-123"),
    },
    {
      id: "sales",
      name: "Sales",
      email: "sales@test.com",
      role: "sales",
      active: true,
      passwordHash: hash("test-password-123"),
    },
    {
      id: "other",
      name: "Other",
      email: "other@test.com",
      role: "sales",
      active: true,
      passwordHash: hash("test-password-123"),
    },
  ],
  leads: [],
  audit: [],
});
const fixture = JSON.stringify(read());
beforeEach(() => save(JSON.parse(fixture)));
test("Admin account editing, password resets, session revocation and granular candidate access", async () => {
  const signIn = async (email, password = "test-password-123") =>
    request("/login", "POST", { email, password });
  const admin = (await signIn("admin@test.com")).cookie;
  let other = (await signIn("other@test.com")).cookie;
  assert.equal(
    (
      await request(
        "/users/admin",
        "PATCH",
        { password: "new-password-123" },
        other,
      )
    ).status,
    403,
  );
  assert.equal(
    (await request("/users/admin", "PATCH", { role: "sales" }, admin)).status,
    400,
  );
  assert.equal(
    (await request("/users/other", "PATCH", { email: "admin@test.com" }, admin))
      .status,
    409,
  );
  assert.equal(
    (await request("/users/other", "PATCH", { role: "root" }, admin)).status,
    400,
  );
  assert.equal(
    (
      await request(
        "/users/other",
        "PATCH",
        { permissions: { editLeads: "yes" } },
        admin,
      )
    ).status,
    400,
  );
  assert.equal(
    (await request("/users/other", "PATCH", { password: "short" }, admin))
      .status,
    400,
  );
  assert.equal(
    (
      await request(
        "/users/other",
        "PATCH",
        {
          name: "Renamed Rep",
          email: "renamed@test.com",
          password: "changed-password-123",
        },
        admin,
      )
    ).status,
    200,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, other)).status,
    401,
  );
  assert.equal((await signIn("other@test.com")).status, 401);
  assert.equal((await signIn("renamed@test.com")).status, 401);
  other = (await signIn("renamed@test.com", "changed-password-123")).cookie;
  assert.ok(other);
  let lead = (
    await request(
      "/leads",
      "POST",
      { name: "Admin managed candidate", ownerId: "other" },
      admin,
    )
  ).data.lead;
  assert.equal(
    (
      await request(
        "/users/other",
        "PATCH",
        {
          permissions: {
            createLeads: false,
            editLeads: false,
            archiveLeads: false,
            logActivities: false,
          },
        },
        admin,
      )
    ).status,
    200,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, other)).status,
    401,
  );
  other = (await signIn("renamed@test.com", "changed-password-123")).cookie;
  assert.equal(
    (await request("/leads", "POST", { name: "Blocked" }, other)).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/leads/" + lead.id,
        "PATCH",
        { updatedAt: lead.updatedAt, name: "Blocked" },
        other,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/leads/" + lead.id,
        "PATCH",
        { updatedAt: lead.updatedAt, archived: true },
        other,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/leads/" + lead.id + "/activities",
        "POST",
        { type: "note", text: "Blocked" },
        other,
      )
    ).status,
    403,
  );
  let result = await request(
    "/leads/" + lead.id,
    "PATCH",
    {
      updatedAt: lead.updatedAt,
      name: "Admin edited candidate",
      ownerId: "admin",
      stage: "Won",
    },
    admin,
  );
  assert.equal(result.status, 200);
  assert.equal(result.data.lead.name, "Admin edited candidate");
  assert.equal(
    (await request("/users/other", "PATCH", { role: "admin" }, admin)).status,
    200,
  );
  other = (await signIn("renamed@test.com", "changed-password-123")).cookie;
  assert.equal(
    (
      await request(
        "/leads",
        "POST",
        { name: "Admin permissions override" },
        other,
      )
    ).status,
    201,
  );
  assert.equal(
    (
      await request(
        "/users/other",
        "PATCH",
        { role: "sales", active: false },
        admin,
      )
    ).status,
    200,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, other)).status,
    401,
  );
  assert.equal(
    (await request("/users/other", "PATCH", { active: true }, admin)).status,
    200,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, other)).status,
    401,
  );
  other = (await signIn("renamed@test.com", "changed-password-123")).cookie;
  assert.equal(
    (await request("/users/other", "PATCH", { revokeSessions: true }, admin))
      .status,
    200,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, other)).status,
    401,
  );
  const db = read();
  assert.equal(db.users.find((u) => u.id === "other").legacyOwnerName, "Other");
  assert.ok(!JSON.stringify(db.audit).includes("changed-password-123"));
  result = await request(
    "/users/admin",
    "PATCH",
    { password: "new-admin-password-123" },
    admin,
  );
  assert.equal(result.data.signInRequired, true);
  assert.equal(
    (await request("/workspace", "GET", undefined, admin)).status,
    401,
  );
  assert.equal(
    (await signIn("admin@test.com", "new-admin-password-123")).status,
    200,
  );
});
let base;
const ready = new Promise((r) =>
  server.listen(0, "127.0.0.1", () => {
    base = "http://127.0.0.1:" + server.address().port;
    r();
  }),
);
after(
  () =>
    new Promise((r) =>
      server.close(() => {
        fs.rmSync(process.env.CRM_DATA_DIR, { recursive: true, force: true });
        r();
      }),
    ),
);
async function request(url, method = "GET", data, cookie, extra = {}) {
  await ready;
  const response = await fetch(base + "/api" + url, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...extra,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return {
    status: response.status,
    data: await response.json(),
    cookie: response.headers.get("set-cookie")?.split(";")[0],
  };
}
test("Authentication, ownership, lifecycle, follow-ups, audit, persistence and revocation", async () => {
  assert.equal((await request("/workspace")).status, 401);
  assert.equal(
    (
      await request("/workspace", "GET", undefined, undefined, {
        "x-user-role": "admin",
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request("/login", "POST", {
        email: "admin@test.com",
        password: "wrong",
      })
    ).status,
    401,
  );
  const admin = (
    await request("/login", "POST", {
      email: "admin@test.com",
      password: "test-password-123",
    })
  ).cookie;
  const sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;
  const other = (
    await request("/login", "POST", {
      email: "other@test.com",
      password: "test-password-123",
    })
  ).cookie;
  assert.ok(admin);
  let result = await request(
    "/leads",
    "POST",
    {
      name: "Candidate lead",
      ownerId: "sales",
      value: 125000,
      followUpAt: "2026-12-11T10:30:00+05:30",
    },
    admin,
  );
  assert.equal(result.status, 201);
  let lead = result.data.lead;
  assert.equal(
    (await request("/workspace", "GET", undefined, other)).data.leads.length,
    0,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, sales)).data.leads.length,
    1,
  );
  assert.equal(
    (
      await request(
        "/leads/" + lead.id,
        "PATCH",
        { updatedAt: lead.updatedAt, stage: "Won" },
        other,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/leads/" + lead.id,
        "PATCH",
        { updatedAt: lead.updatedAt, ownerId: "other" },
        sales,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/leads/" + lead.id,
        "PATCH",
        { updatedAt: "stale", stage: "Won" },
        sales,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await request(
        "/leads/" + lead.id,
        "PATCH",
        { updatedAt: lead.updatedAt, stage: "Invalid" },
        sales,
      )
    ).status,
    400,
  );
  result = await request(
    "/leads/" + lead.id,
    "PATCH",
    { updatedAt: lead.updatedAt, stage: "Contacted" },
    sales,
  );
  assert.equal(result.status, 200);
  lead = result.data.lead;
  result = await request(
    "/leads/" + lead.id + "/activities",
    "POST",
    {
      type: "call",
      text: "Discussed requirements",
      completeFollowUp: true,
      updatedAt: lead.updatedAt,
    },
    sales,
  );
  assert.equal(result.data.lead.followUpAt, "");
  lead = result.data.lead;
  result = await request(
    "/leads/" + lead.id,
    "PATCH",
    { updatedAt: lead.updatedAt, archived: true },
    sales,
  );
  assert.equal(result.data.lead.archived, true);
  lead = result.data.lead;
  result = await request(
    "/leads/" + lead.id,
    "PATCH",
    { updatedAt: lead.updatedAt, archived: false },
    sales,
  );
  assert.equal(result.data.lead.archived, false);
  assert.equal(
    (await request("/users", "POST", { name: "Bad" }, sales)).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/users",
        "POST",
        {
          name: "New rep",
          email: "new@test.com",
          password: "strong-password-123",
          role: "sales",
        },
        admin,
      )
    ).status,
    201,
  );
  assert.equal(
    (
      await request(
        "/users",
        "POST",
        {
          name: "New rep",
          email: "new@test.com",
          password: "strong-password-123",
          role: "sales",
        },
        admin,
      )
    ).status,
    409,
  );
  assert.equal(
    (await request("/users/admin", "PATCH", { active: false }, admin)).status,
    400,
  );
  assert.equal(
    (await request("/users/sales", "PATCH", { active: false }, admin)).status,
    200,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, sales)).status,
    401,
  );
  const workspace = (await request("/workspace", "GET", undefined, admin)).data;
  assert.ok(workspace.audit.length >= 6);
  assert.ok(!JSON.stringify(workspace).includes("passwordHash"));
  assert.equal(read().leads[0].activities[0].type, "updated");
  assert.equal(
    (
      await request("/logout", "POST", {}, admin, {
        Origin: "https://evil.test",
      })
    ).status,
    403,
  );
  assert.equal((await request("/logout", "POST", {}, admin)).status, 200);
  assert.equal(
    (await request("/workspace", "GET", undefined, admin)).status,
    401,
  );
});

const adminLogin = async () =>
  (
    await request("/login", "POST", {
      email: "admin@test.com",
      password: "test-password-123",
    })
  ).cookie;

test("named pages, assets, HEAD, strict endpoint methods and Vercel routing", async () => {
  await ready;
  for (const route of [
    "/",
    "/index.html",
    "/sales",
    "/admin/",
    "/leads/",
    "/recruitment",
    "/bgv",
    "/pipeline",
    "/follow-ups",
    "/team",
    "/activity",
  ]) {
    const response = await fetch(base + route);
    assert.equal(response.status, 200, route);
    assert.match(response.headers.get("content-type"), /text\/html/);
    assert.match(await response.text(), /\/routes.js/);
    assert.match(
      response.headers.get("content-security-policy"),
      /frame-ancestors 'none'/,
    );
  }
  for (const route of ["/app.js", "/routes.js", "/style.css"]) {
    const response = await fetch(base + route, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
  }
  for (const route of [
    "/missing",
    "/data/crm/database.json",
    "/.env",
    "/legacy/sales-backend.js",
  ])
    assert.equal((await fetch(base + route)).status, 404, route);
  assert.equal(
    (await fetch(base + "/?p=health")).headers.get("content-type"),
    "text/html; charset=utf-8",
  );
  assert.equal((await request("/workspace?p=health")).status, 401);
  assert.equal((await request("/index?p=health")).status, 200);
  assert.equal((await request("?p=health")).status, 200);
  const wrong = await fetch(base + "/api/health", { method: "POST" });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "GET, HEAD");
  assert.equal((await request("/me", "POST", {})).status, 405);
  const cookie = await adminLogin();
  assert.equal(
    (await request("/leads/not-an-id/activities", "PATCH", {}, cookie)).status,
    405,
  );
  assert.equal(
    (await request("/leads/not-an-id/extra", "PATCH", {}, cookie)).status,
    404,
  );
  const head = await fetch(base + "/api/workspace", {
    method: "HEAD",
    headers: { cookie },
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("logout invalidates just that token and rejects replay and malformed signatures", async () => {
  const first = await adminLogin(),
    second = await adminLogin();
  assert.notEqual(first, second);
  assert.equal((await request("/logout", "POST", {}, first)).status, 200);
  assert.equal(
    (await request("/workspace", "GET", undefined, first)).status,
    401,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, second)).status,
    200,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, second + ".suffix")).status,
    401,
  );
  const db = read();
  db.users[0].passwordHash = "bad:short";
  save(db);
  assert.equal(
    (
      await request("/login", "POST", {
        email: "admin@test.com",
        password: "test-password-123",
      })
    ).status,
    401,
  );
});

test("concurrent edits cannot overwrite each other and timestamps always advance", async () => {
  const cookie = await adminLogin();
  let lead = (
    await request("/leads", "POST", { name: "Concurrent lead" }, cookie)
  ).data.lead;
  const outcomes = await Promise.all([
    request(
      "/leads/" + lead.id,
      "PATCH",
      { name: "Edit A", updatedAt: lead.updatedAt },
      cookie,
    ),
    request(
      "/leads/" + lead.id,
      "PATCH",
      { name: "Edit B", updatedAt: lead.updatedAt },
      cookie,
    ),
  ]);
  assert.deepEqual(outcomes.map((r) => r.status).sort(), [200, 409]);
  const winner = outcomes.find((r) => r.status === 200).data.lead;
  assert.equal(read().leads[0].name, winner.name);
  assert.ok(winner.updatedAt > lead.updatedAt);
  const { load, persist } = require("../lib/storage");
  const first = await load(),
    second = await load();
  first.leads[0].name = "First save";
  await persist(first);
  second.leads[0].name = "Stale save";
  await assert.rejects(persist(second), { status: 409 });
  assert.equal(read().leads[0].name, "First save");
});

test("finishing an old follow-up cannot erase a newly rescheduled one", async () => {
  const cookie = await adminLogin();
  const lead = (
    await request(
      "/leads",
      "POST",
      { name: "Follow-up", followUpAt: "2030-01-01T10:00:00Z" },
      cookie,
    )
  ).data.lead;
  const updated = (
    await request(
      "/leads/" + lead.id,
      "PATCH",
      { updatedAt: lead.updatedAt, followUpAt: "2030-02-01T10:00:00Z" },
      cookie,
    )
  ).data.lead;
  assert.equal(
    (
      await request(
        "/leads/" + lead.id + "/activities",
        "POST",
        {
          type: "follow-up",
          text: "Done",
          completeFollowUp: true,
          updatedAt: lead.updatedAt,
        },
        cookie,
      )
    ).status,
    409,
  );
  assert.equal(read().leads[0].followUpAt, updated.followUpAt);
  assert.equal(
    (
      await request(
        "/leads/" + lead.id + "/activities",
        "POST",
        {
          type: "follow-up",
          text: "Done",
          completeFollowUp: true,
          updatedAt: updated.updatedAt,
        },
        cookie,
      )
    ).status,
    200,
  );
  assert.equal(read().leads[0].followUpAt, "");
});

test("sales accounts receive only their own workspace slice and removed /history returns 404", async () => {
  const cookie = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;
  assert.equal((await fetch(base + "/history")).status, 404);
  assert.equal((await request("/history", "GET", undefined, cookie)).status, 404);
  const workspace = (await request("/workspace", "GET", undefined, cookie))
    .data;
  assert.equal(workspace.users.length, 1);
  assert.equal(workspace.users[0].id, "sales");
  assert.equal(workspace.audit.length, 0);
});

test("JSON types, content types, oversized bodies and malformed origins fail cleanly", async () => {
  const cookie = await adminLogin();
  for (const data of [
    null,
    [],
    "text",
    { name: {} },
    { name: "Lead", value: true },
    { name: "Lead", followUpAt: [] },
  ])
    assert.equal((await request("/leads", "POST", data, cookie)).status, 400);
  assert.equal(
    (
      await request(
        "/leads",
        "POST",
        { name: "Lead", notes: "x".repeat(262145) },
        cookie,
      )
    ).status,
    413,
  );
  assert.equal(
    (
      await request("/leads", "POST", { name: "Lead" }, cookie, {
        "content-type": "text/plain",
      })
    ).status,
    415,
  );
  for (const origin of ["null", "not a URL", "https://evil.test"])
    assert.equal(
      (await request("/logout", "POST", {}, cookie, { origin })).status,
      403,
    );
  assert.equal(
    (
      await request("/logout", "POST", {}, cookie, {
        "sec-fetch-site": "cross-site",
      })
    ).status,
    403,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, cookie)).status,
    200,
  );
  // Vercel-style req.body getter throwing on malformed JSON must return 400, not 500
  let getterStatus = 0;
  const fakeReq = {
    url: "/api/login",
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
  };
  Object.defineProperty(fakeReq, "body", {
    get() {
      throw new Error("Invalid JSON");
    },
  });
  await handler(fakeReq, {
    writeHead(s) {
      getterStatus = s;
    },
    end() {},
  });
  assert.equal(getterStatus, 400);
});

test("Vercel parsed JSON body is supported by the same handler", async () => {
  const { handler } = require("../server");
  let status, response;
  await handler(
    {
      method: "POST",
      url: "/api/index?p=login",
      headers: { "content-type": "application/json" },
      body: { email: "admin@test.com", password: "test-password-123" },
      socket: { remoteAddress: "adapter-test" },
    },
    {
      writeHead(code) {
        status = code;
      },
      end(value) {
        response = JSON.parse(value);
      },
    },
  );
  assert.equal(status, 200);
  assert.equal(response.user.role, "admin");
});

test("login throttling persists despite spoofed forwarding headers", async () => {
  for (let i = 0; i < 20; i++)
    assert.equal(
      (
        await request(
          "/login",
          "POST",
          { email: "unknown@test.com", password: "wrong" },
          undefined,
          { "x-forwarded-for": "192.0.2." + i },
        )
      ).status,
      401,
    );
  assert.equal(
    (
      await request(
        "/login",
        "POST",
        { email: "unknown@test.com", password: "wrong" },
        undefined,
        { "x-forwarded-for": "198.51.100.1" },
      )
    ).status,
    429,
  );
});

test("bulk CSV import, closedAt/tags/lostReason, self-service password change and storage telemetry", async () => {
  const admin = await adminLogin();
  const sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;

  const fav = await fetch(base + "/favicon.ico");
  assert.equal(fav.status, 200);
  assert.match(fav.headers.get("content-type"), /image\/svg\+xml/);

  const adminWs = (await request("/workspace", "GET", undefined, admin)).data;
  const salesWs = (await request("/workspace", "GET", undefined, sales)).data;
  assert.equal(adminWs.storage.backend, "file");
  assert.equal(adminWs.storage.status, "ok");
  assert.equal(typeof adminWs.storage.breakdown.leadsBytes, "number");
  assert.equal(salesWs.storage, undefined);

  const adminCreated = await request(
    "/leads",
    "POST",
    { name: "Service Lead", service: "Recruitment", value: 250000, ownerId: "sales" },
    admin,
  );
  assert.equal(adminCreated.status, 201);
  assert.equal(adminCreated.data.lead.service, "Recruitment");
  assert.equal(adminCreated.data.lead.value, 250000);
  assert.equal(
    (
      await request(
        "/leads",
        "POST",
        { name: "Bad Service", service: "Other" },
        admin,
      )
    ).status,
    400,
  );
  const salesViewWs = (await request("/workspace", "GET", undefined, sales)).data;
  const salesLead = salesViewWs.leads.find((l) => l.name === "Service Lead");
  assert.equal(salesLead.service, "Recruitment");
  assert.equal(Object.hasOwn(salesLead, "value"), false);

  const bulk = await request(
    "/leads/bulk",
    "POST",
    {
      skipDuplicates: true,
      leads: [
        {
          name: "Bulk Lead 1",
          email: "bulk1@example.test",
          phone: "+91 98765 43210",
          value: 50000,
          tags: "Hot, Inbound",
        },
        {
          name: "Bulk Duplicate Email",
          email: "BULK1@example.test",
          phone: "9999999999",
        },
        {
          name: "Bulk Duplicate Phone",
          email: "unique@example.test",
          phone: "9876543210",
        },
        {
          name: "Bulk Lead 2",
          email: "bulk2@example.test",
          stage: "Won",
          value: 90000,
        },
      ],
    },
    sales,
  );
  assert.equal(bulk.status, 201);
  assert.equal(bulk.data.created, 2);
  assert.equal(bulk.data.skipped, 2);
  const wonLead = bulk.data.leads.find((l) => l.name === "Bulk Lead 2");
  assert.ok(wonLead.closedAt);

  const reopened = await request(
    "/leads/" + wonLead.id,
    "PATCH",
    {
      updatedAt: wonLead.updatedAt,
      stage: "Hold",
      lostReason: "",
    },
    sales,
  );
  assert.equal(reopened.status, 200);
  assert.equal(reopened.data.lead.closedAt, "");

  const lost = await request(
    "/leads/" + wonLead.id,
    "PATCH",
    {
      updatedAt: reopened.data.lead.updatedAt,
      stage: "Lost",
      lostReason: "Price / Budget",
    },
    sales,
  );
  assert.equal(lost.status, 200);
  assert.ok(lost.data.lead.closedAt);
  assert.equal(lost.data.lead.lostReason, "Price / Budget");

  assert.equal(
    (
      await request(
        "/account/password",
        "POST",
        {
          currentPassword: "wrong-password",
          newPassword: "new-sales-password-123",
        },
        sales,
      )
    ).status,
    401,
  );
  const pwChanged = await request(
    "/account/password",
    "POST",
    {
      currentPassword: "test-password-123",
      newPassword: "new-sales-password-123",
    },
    sales,
  );
  assert.equal(pwChanged.status, 200);
  assert.ok(pwChanged.cookie);
  assert.equal(
    (await request("/workspace", "GET", undefined, sales)).status,
    401,
  );
  assert.equal(
    (await request("/workspace", "GET", undefined, pwChanged.cookie)).status,
    200,
  );
});

test("editable lead created date and workspace-wide custom fields", async () => {
  const admin = await adminLogin();
  const sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;

  const cfRes = await request(
    "/custom-fields",
    "POST",
    { label: "Location", type: "text" },
    sales,
  );
  assert.equal(cfRes.status, 201);
  const cfId = cfRes.data.field.id;

  assert.equal(
    (
      await request(
        "/custom-fields",
        "POST",
        { label: "location", type: "text" },
        admin,
      )
    ).status,
    409,
  );

  const customDateLead = await request(
    "/leads",
    "POST",
    {
      name: "Backdated Lead",
      createdAt: "2025-05-10T09:15:00.000Z",
      customFields: { [cfId]: "Mumbai" },
    },
    sales,
  );
  assert.equal(customDateLead.status, 201);
  assert.equal(
    customDateLead.data.lead.createdAt,
    "2025-05-10T09:15:00.000Z",
  );
  assert.equal(customDateLead.data.lead.customFields[cfId], "Mumbai");

  const defaultDateLead = await request(
    "/leads",
    "POST",
    { name: "Auto Date Lead", createdAt: "" },
    sales,
  );
  assert.equal(defaultDateLead.status, 201);
  assert.ok(Date.parse(defaultDateLead.data.lead.createdAt) > Date.parse("2026-01-01T00:00:00Z"));

  const adminWs = (await request("/workspace", "GET", undefined, admin)).data;
  assert.equal(adminWs.customFields.length, 1);
  assert.equal(adminWs.customFields[0].label, "Location");

  assert.equal(
    (await request("/custom-fields/" + cfId, "DELETE", undefined, sales)).status,
    403,
  );
  const delRes = await request(
    "/custom-fields/" + cfId,
    "DELETE",
    undefined,
    admin,
  );
  assert.equal(delRes.status, 200);
  assert.equal(delRes.data.customFields.length, 0);
  const afterDel = (await request("/workspace", "GET", undefined, sales)).data;
  assert.equal(afterDel.customFields.length, 0);
  assert.equal(afterDel.leads[0].customFields?.[cfId], undefined);
});

test("phone authenticator 2FA setup, verify, replay guard, backup codes, disable, and admin reset", async () => {
  const { totpAtStep } = require("../lib/totp");
  const admin = await adminLogin();
  let sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;

  const setup = await request("/account/2fa/setup", "POST", {}, sales);
  assert.equal(setup.status, 200);
  assert.ok(setup.data.qrDataUrl.startsWith("data:image/png;base64,"));
  assert.ok(setup.data.secret && setup.data.secret.length >= 16);

  const step = Math.floor(Date.now() / 30000);
  const code = totpAtStep(setup.data.secret, step);
  const wrongCode = String((Number(code) + 1) % 1000000).padStart(6, "0");

  assert.equal(
    (await request("/account/2fa/enable", "POST", { code: wrongCode }, sales))
      .status,
    400,
  );

  const enable = await request("/account/2fa/enable", "POST", { code }, sales);
  assert.equal(enable.status, 200);
  assert.equal(enable.data.ok, true);
  assert.equal(enable.data.backupCodes.length, 8);
  assert.equal(enable.data.user.twoFactorEnabled, true);

  const loginStep1 = await request("/login", "POST", {
    email: "sales@test.com",
    password: "test-password-123",
  });
  assert.equal(loginStep1.status, 200);
  assert.equal(loginStep1.data.mfaRequired, true);
  assert.ok(loginStep1.data.mfaToken);
  assert.equal(loginStep1.cookie, undefined);

  // Reusing the exact TOTP step used during enable must be rejected (replay guard)
  assert.equal(
    (
      await request("/login/verify-2fa", "POST", {
        mfaToken: loginStep1.data.mfaToken,
        code,
      })
    ).status,
    401,
  );

  // Logging in with a one-time backup code succeeds and sets session cookie
  const backupCode = enable.data.backupCodes[0];
  const verifyBackup = await request("/login/verify-2fa", "POST", {
    mfaToken: loginStep1.data.mfaToken,
    code: backupCode,
  });
  assert.equal(verifyBackup.status, 200);
  assert.ok(verifyBackup.cookie);

  // Used backup code cannot be reused
  const loginStep2 = await request("/login", "POST", {
    email: "sales@test.com",
    password: "test-password-123",
  });
  assert.equal(
    (
      await request("/login/verify-2fa", "POST", {
        mfaToken: loginStep2.data.mfaToken,
        code: backupCode,
      })
    ).status,
    401,
  );

  // Next TOTP step succeeds
  const nextCode = totpAtStep(setup.data.secret, step + 1);
  const verifyTotpStep = await request("/login/verify-2fa", "POST", {
    mfaToken: loginStep2.data.mfaToken,
    code: nextCode,
  });
  assert.equal(verifyTotpStep.status, 200);
  assert.ok(verifyTotpStep.cookie);

  // Admin can reset teammate 2FA cleanly
  const adminReset = await request(
    "/users/sales",
    "PATCH",
    { reset2fa: true },
    admin,
  );
  assert.equal(adminReset.status, 200);
  assert.equal(adminReset.data.user.twoFactorEnabled, false);

  // Sales signs back in directly without 2FA and tests self-disable
  sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;
  const setup2 = await request("/account/2fa/setup", "POST", {}, sales);
  assert.equal(setup2.status, 200);
  const s2 = Math.floor(Date.now() / 30000);
  const enable2 = await request(
    "/account/2fa/enable",
    "POST",
    { code: totpAtStep(setup2.data.secret, s2) },
    sales,
  );
  assert.equal(enable2.status, 200);
  sales = enable2.cookie || sales;
  assert.equal(
    (
      await request(
        "/account/2fa/disable",
        "POST",
        {
          currentPassword: "wrong-password",
          code: totpAtStep(setup2.data.secret, s2 + 1),
        },
        sales,
      )
    ).status,
    401,
  );
  const disabled = await request(
    "/account/2fa/disable",
    "POST",
    {
      currentPassword: "test-password-123",
      code: totpAtStep(setup2.data.secret, s2 + 1),
    },
    sales,
  );
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.user.twoFactorEnabled, false);
});

test("admin can delete teammate account and reassign leads", async () => {
  const admin = await adminLogin();
  const sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;

  const createdUser = await request(
    "/users",
    "POST",
    {
      name: "Temp Recruiter",
      email: "temp@test.com",
      role: "sales",
      active: true,
      password: "temp-password-123",
    },
    admin,
  );
  assert.equal(createdUser.status, 201);
  const wsBefore = (await request("/workspace", "GET", undefined, admin)).data;
  const tempId = wsBefore.users.find((u) => u.email === "temp@test.com").id;

  const createdLead = await request(
    "/leads",
    "POST",
    { name: "Temp User Lead", ownerId: tempId },
    admin,
  );
  assert.equal(createdLead.status, 201);
  const leadId = createdLead.data.lead.id;

  assert.equal(
    (await request("/users/" + tempId, "DELETE", { reassignTo: "sales" }, sales))
      .status,
    403,
  );
  assert.equal(
    (await request("/users/admin", "DELETE", { reassignTo: "sales" }, admin))
      .status,
    400,
  );

  const deleted = await request(
    "/users/" + tempId,
    "DELETE",
    { reassignTo: "sales" },
    admin,
  );
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.ok, true);
  assert.equal(deleted.data.reassignedLeads, 1);

  const ws = (await request("/workspace", "GET", undefined, admin)).data;
  assert.ok(!ws.users.some((u) => u.id === tempId));
  assert.equal(ws.leads.find((l) => l.id === leadId).ownerId, "sales");

  const tempLogin = await request("/login", "POST", {
    email: "temp@test.com",
    password: "temp-password-123",
  });
  assert.equal(tempLogin.status, 401);
});

test("delete lead enforces ownership, archiveLeads permission, and concurrency", async () => {
  const admin = await adminLogin();
  const sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;

  const created = await request(
    "/leads",
    "POST",
    { name: "Deletable Lead", ownerId: "admin" },
    admin,
  );
  assert.equal(created.status, 201);
  const lead = created.data.lead;

  // Sales user cannot delete another owner's lead
  assert.equal(
    (
      await request(
        "/leads/" + lead.id,
        "DELETE",
        { updatedAt: lead.updatedAt },
        sales,
      )
    ).status,
    403,
  );

  // Stale updatedAt rejected with 409
  assert.equal(
    (
      await request(
        "/leads/" + lead.id,
        "DELETE",
        { updatedAt: "2020-01-01T00:00:00.000Z" },
        admin,
      )
    ).status,
    409,
  );

  // Admin can delete permanently
  const deleted = await request(
    "/leads/" + lead.id,
    "DELETE",
    { updatedAt: lead.updatedAt },
    admin,
  );
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.ok, true);

  const ws = (await request("/workspace", "GET", undefined, admin)).data;
  assert.ok(!ws.leads.some((l) => l.id === lead.id));
  assert.equal(
    (await request("/leads/" + lead.id, "DELETE", undefined, admin)).status,
    404,
  );

  // Sales rep with archiveLeads disabled cannot delete own lead; enabled can delete
  const salesLead = (
    await request("/leads", "POST", { name: "Sales Deletable" }, sales)
  ).data.lead;
  assert.equal(
    (
      await request(
        "/users/sales",
        "PATCH",
        { permissions: { archiveLeads: false } },
        admin,
      )
    ).status,
    200,
  );
  const salesAfterRevoke = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;
  assert.equal(
    (await request("/leads/" + salesLead.id, "DELETE", undefined, salesAfterRevoke))
      .status,
    403,
  );
  assert.equal(
    (
      await request(
        "/users/sales",
        "PATCH",
        { permissions: { archiveLeads: true } },
        admin,
      )
    ).status,
    200,
  );
  const salesRestored = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;
  assert.equal(
    (await request("/leads/" + salesLead.id, "DELETE", undefined, salesRestored))
      .status,
    200,
  );
});

test("contact person optional by default and form field customization (rename, mandatory, hide/delete)", async () => {
  const admin = await adminLogin();
  const sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;

  // Creating a lead without Contact person succeeds when optional by default
  const noContact = await request(
    "/leads",
    "POST",
    { name: "", company: "Acme Without Contact", email: "info@acme.test" },
    sales,
  );
  assert.equal(noContact.status, 201);
  assert.equal(noContact.data.lead.name, "");
  assert.equal(noContact.data.lead.company, "Acme Without Contact");

  // Customize standard fields: rename Contact person -> HR Name, make Company mandatory, hide Source
  const cfgRes = await request(
    "/field-config",
    "PATCH",
    {
      fields: [
        { key: "name", label: "HR Name", required: false, hidden: false },
        { key: "company", label: "Client Company", required: true, hidden: false },
        { key: "source", hidden: true },
      ],
    },
    admin,
  );
  assert.equal(cfgRes.status, 200);
  assert.equal(
    cfgRes.data.fieldConfig.find((f) => f.key === "name").label,
    "HR Name",
  );
  assert.equal(
    cfgRes.data.fieldConfig.find((f) => f.key === "company").required,
    true,
  );
  assert.equal(
    cfgRes.data.fieldConfig.find((f) => f.key === "source").hidden,
    true,
  );

  // Enforces Client Company mandatory
  const missingCo = await request(
    "/leads",
    "POST",
    { name: "Rahul" },
    sales,
  );
  assert.equal(missingCo.status, 400);

  // Add mandatory custom field, verify enforcement, rename & make optional, then delete
  const cfAdd = await request(
    "/custom-fields",
    "POST",
    { label: "Budget", type: "text", required: true },
    sales,
  );
  assert.equal(cfAdd.status, 201);
  const cfId = cfAdd.data.field.id;

  const missingCf = await request(
    "/leads",
    "POST",
    { company: "Required Check Ltd" },
    sales,
  );
  assert.equal(missingCf.status, 400);

  const patchCf = await request(
    "/custom-fields/" + cfId,
    "PATCH",
    { label: "Estimated Budget", required: false },
    sales,
  );
  assert.equal(patchCf.status, 200);
  assert.equal(patchCf.data.field.label, "Estimated Budget");
  assert.equal(patchCf.data.field.required, false);

  const okWithOptional = await request(
    "/leads",
    "POST",
    { company: "Required Check Ltd" },
    sales,
  );
  assert.equal(okWithOptional.status, 201);

  assert.equal(
    (await request("/custom-fields/" + cfId, "DELETE", undefined, admin)).status,
    200,
  );
});

test("updated stages (Hold instead of Negotiation, no Qualified) and admin current password visibility", async () => {
  const admin = await adminLogin();

  // Qualified and Negotiation are rejected; Hold is accepted
  assert.equal(
    (await request("/leads", "POST", { name: "Q Test", stage: "Qualified" }, admin))
      .status,
    400,
  );
  assert.equal(
    (await request("/leads", "POST", { name: "N Test", stage: "Negotiation" }, admin))
      .status,
    400,
  );
  const holdLead = await request(
    "/leads",
    "POST",
    { name: "Hold Stage Lead", stage: "Hold" },
    admin,
  );
  assert.equal(holdLead.status, 201);
  assert.equal(holdLead.data.lead.stage, "Hold");

  // Created user password is visible to admin cleanly, never to sales
  const pw1 = "InitialPass#1234";
  const pw2 = "SelfChanged#5678";
  assert.equal(
    (
      await request(
        "/users",
        "POST",
        {
          name: "Visible Pw User",
          email: "vispw@test.com",
          role: "sales",
          active: true,
          password: pw1,
        },
        admin,
      )
    ).status,
    201,
  );

  let adminWs = (await request("/workspace", "GET", undefined, admin)).data;
  assert.deepEqual(adminWs.stages, [
    "New",
    "Contacted",
    "Proposal",
    "Hold",
    "Won",
    "Lost",
  ]);
  const createdUser = adminWs.users.find((u) => u.email === "vispw@test.com");
  assert.equal(createdUser.currentPassword, pw1);

  const userCookie = (
    await request("/login", "POST", {
      email: "vispw@test.com",
      password: pw1,
    })
  ).cookie;
  const salesWs = (await request("/workspace", "GET", undefined, userCookie)).data;
  assert.equal(salesWs.users[0].currentPassword, undefined);

  // Self-service password change updates admin-visible currentPassword too
  const pwChange = await request(
    "/account/password",
    "POST",
    { currentPassword: pw1, newPassword: pw2 },
    userCookie,
  );
  assert.equal(pwChange.status, 200);
  adminWs = (await request("/workspace", "GET", undefined, admin)).data;
  assert.equal(
    adminWs.users.find((u) => u.email === "vispw@test.com").currentPassword,
    pw2,
  );
  // Pre-existing seeded account gets currentPassword captured on sign-in
  await request("/login", "POST", {
    email: "sales@test.com",
    password: "test-password-123",
  });
  adminWs = (await request("/workspace", "GET", undefined, admin)).data;
  assert.equal(
    adminWs.users.find((u) => u.email === "sales@test.com").currentPassword,
    "test-password-123",
  );
});

test("won handover popup data for Recruitment and BGV (23 checks total, resume, and custom won fields)", async () => {
  const admin = await adminLogin();
  const sales = (
    await request("/login", "POST", {
      email: "sales@test.com",
      password: "test-password-123",
    })
  ).cookie;

  const ws0 = (await request("/workspace", "GET", undefined, sales)).data;
  assert.equal(ws0.wonConfig.bgvChecks.length, 23);
  assert.ok(ws0.wonConfig.bgvChecks.includes("Address Verification"));
  assert.ok(ws0.wonConfig.bgvChecks.includes("Reference 2"));

  // Customize Recruitment Won fields: make dealPercent mandatory + add custom field
  assert.equal(
    (
      await request(
        "/won-config/recruitment",
        "PATCH",
        { fields: [{ key: "dealPercent", label: "Final Rate %", required: true }] },
        sales,
      )
    ).status,
    200,
  );
  const wonCfRes = await request(
    "/won-custom-fields/recruitment",
    "POST",
    { label: "Notice Period Buyout", type: "text", required: true },
    sales,
  );
  assert.equal(wonCfRes.status, 201);
  const wonCfId = wonCfRes.data.field.id;

  const recLead = (
    await request(
      "/leads",
      "POST",
      { name: "Rec Win Client", service: "Recruitment" },
      sales,
    )
  ).data.lead;

  // Missing mandatory Final Rate % rejected
  assert.equal(
    (
      await request(
        "/leads/" + recLead.id + "/won",
        "PATCH",
        {
          service: "Recruitment",
          dealPercent: "",
          replacementPeriod: "90 days",
          assignedManager: "Jinendra",
          workingStartDate: "2026-12-20",
        },
        sales,
      )
    ).status,
    400,
  );

  // Full Recruitment Won save with PDF resume dataUrl
  const recWon = await request(
    "/leads/" + recLead.id + "/won",
    "PATCH",
    {
      service: "Recruitment",
      updatedAt: recLead.updatedAt,
      dealPercent: "8.33",
      replacementPeriod: "90 days",
      assignedManager: "Jinendra",
      workingStartDate: "2026-12-20",
      resume: {
        name: "candidate-cv.pdf",
        mimeType: "application/pdf",
        size: 16,
        dataUrl: "data:application/pdf;base64,JVBERi0xLjQK",
      },
      customFields: { [wonCfId]: "30 days waived" },
    },
    sales,
  );
  assert.equal(recWon.status, 200);
  assert.equal(recWon.data.lead.stage, "Won");
  assert.equal(recWon.data.lead.wonDetails.dealPercent, "8.33");
  assert.equal(recWon.data.lead.wonDetails.resume.name, "candidate-cv.pdf");
  assert.equal(recWon.data.lead.wonDetails.replacementPeriod, "90 days");
  assert.equal(recWon.data.lead.wonDetails.assignedManager, "Jinendra");
  assert.equal(recWon.data.lead.wonDetails.workingStartDate, "2026-12-20");
  assert.equal(recWon.data.lead.wonDetails.customFields[wonCfId], "30 days waived");

  // BGV Won save with selected checks and computed total
  const bgvLead = (
    await request(
      "/leads",
      "POST",
      { name: "BGV Win Client", service: "BGV" },
      sales,
    )
  ).data.lead;
  const bgvWon = await request(
    "/leads/" + bgvLead.id + "/won",
    "PATCH",
    {
      service: "BGV",
      updatedAt: bgvLead.updatedAt,
      dealPercent: "12",
      checks: [
        { name: "Address Verification", selected: true, price: 450 },
        { name: "Court Record Check", selected: true, price: 350.5 },
        { name: "UAN", selected: false, price: 999 },
      ],
    },
    sales,
  );
  assert.equal(bgvWon.status, 200);
  assert.equal(bgvWon.data.lead.stage, "Won");
  assert.equal(bgvWon.data.lead.wonDetails.dealPercent, "12");
  assert.equal(bgvWon.data.lead.wonDetails.checksTotal, 800.5);
});

test("Wix website webhook receiver, multi-site tagging, secret rotation, and test lead", async () => {
  const admin = await adminLogin();
  const ws = await request("/workspace", "GET", undefined, admin);
  assert.equal(ws.status, 200);
  const secret = ws.data.websiteConfig?.webhookSecret;
  assert.ok(secret && secret.length >= 16);
  assert.equal(ws.data.websiteConfig.websites.length, 2);

  // Admin renames the 2 Wix websites
  const updatedCfg = await request(
    "/website-config",
    "PATCH",
    {
      websites: [
        {
          id: "site_1",
          name: "Orbitouch Hiring",
          domain: "orbitouchhiring.com",
          defaultService: "Recruitment",
        },
        {
          id: "site_2",
          name: "Orbitouch Verify",
          domain: "orbitouchverify.in",
          defaultService: "BGV",
        },
      ],
    },
    admin,
  );
  assert.equal(updatedCfg.status, 200);
  assert.equal(updatedCfg.data.websiteConfig.websites[0].name, "Orbitouch Hiring");

  // Missing or wrong token is rejected with 401
  const badHook = await request("/webhooks/website?site=site_1", "POST", {
    name: "Bad",
  });
  assert.equal(badHook.status, 401);

  // Wix-style nested payload for site_1
  const hook1 = await request(
    `/webhooks/website?site=site_1&token=${encodeURIComponent(secret)}`,
    "POST",
    {
      data: {
        contact: { firstName: "Riya", lastName: "Sharma", email: "riya@acme.in", phone: "9811122233" },
        submissions: [
          { label: "Company", value: "Acme Tech" },
          { label: "City", value: "Noida" },
          { label: "Message", value: "Need 5 recruiters" },
        ],
      },
    },
  );
  assert.equal(hook1.status, 201);
  assert.equal(hook1.data.websiteName, "Orbitouch Hiring");
  assert.equal(hook1.data.name, "Riya Sharma");

  // Personal/free email or missing email is automatically rejected when businessEmailOnly is active
  const personalHook = await request(
    `/webhooks/website?site=site_1&token=${encodeURIComponent(secret)}`,
    "POST",
    { fullName: "Personal User", email: "someone@gmail.com", phone: "9811100000" },
  );
  assert.equal(personalHook.status, 200);
  assert.equal(personalHook.data.ignored, true);

  // Domain-matched payload for site_2 with business email
  const hook2 = await request(
    `/webhooks/website?token=${encodeURIComponent(secret)}`,
    "POST",
    {
      fullName: "Karan Verma",
      email: "karan@acmecorp.in",
      phone: "9900112233",
      siteUrl: "https://www.orbitouchverify.in/contact",
      message: "Need BGV for 40 employees",
    },
  );
  assert.equal(hook2.status, 201);
  assert.equal(hook2.data.websiteName, "Orbitouch Verify");

  // Verify both leads appear in workspace with websiteName & extra details
  const ws2 = await request("/workspace", "GET", undefined, admin);
  const l1 = ws2.data.leads.find((l) => l.id === hook1.data.id);
  const l2 = ws2.data.leads.find((l) => l.id === hook2.data.id);
  assert.equal(l1.source, "Website");
  assert.equal(l1.websiteName, "Orbitouch Hiring");
  assert.equal(l1.service, "Recruitment");
  assert.match(l1.notes, /City: Noida/);
  assert.equal(l2.websiteName, "Orbitouch Verify");
  assert.equal(l2.service, "BGV");

  // Rotate secret invalidates old token and enables new token
  const rotated = await request("/website-config/rotate-secret", "POST", {}, admin);
  assert.equal(rotated.status, 200);
  const newSecret = rotated.data.websiteConfig.webhookSecret;
  assert.notEqual(newSecret, secret);
  assert.equal(
    (await request(`/webhooks/website?site=site_1&token=${encodeURIComponent(secret)}`, "POST", { name: "Old" })).status,
    401,
  );
  const testRes = await request("/website-config/test", "POST", { siteId: "site_2" }, admin);
  assert.equal(testRes.status, 201);
  assert.equal(testRes.data.lead.websiteName, "Orbitouch Verify");

  // First-to-claim pool: both recruiters see unclaimed website lead; once Recruiter 1 claims it, Recruiter 2 cannot see or claim it
  const r1User = await request(
    "/users",
    "POST",
    { name: "Recruiter One", email: "rec1@test.com", password: "test-password-123", role: "sales" },
    admin,
  );
  const r2User = await request(
    "/users",
    "POST",
    { name: "Recruiter Two", email: "rec2@test.com", password: "test-password-123", role: "sales" },
    admin,
  );
  assert.equal(r1User.status, 201);
  assert.equal(r2User.status, 201);
  const rec1Cookie = (await request("/login", "POST", { email: "rec1@test.com", password: "test-password-123" })).cookie;
  const rec2Cookie = (await request("/login", "POST", { email: "rec2@test.com", password: "test-password-123" })).cookie;

  const wsR1Before = await request("/workspace", "GET", undefined, rec1Cookie);
  const wsR2Before = await request("/workspace", "GET", undefined, rec2Cookie);
  assert.ok(wsR1Before.data.leads.some((l) => l.id === hook1.data.id));
  assert.ok(wsR2Before.data.leads.some((l) => l.id === hook1.data.id));

  const claimR1 = await request(`/leads/${hook1.data.id}/claim`, "POST", {}, rec1Cookie);
  assert.equal(claimR1.status, 200);
  assert.equal(claimR1.data.lead.ownerId, wsR1Before.data.user.id);

  // Recruiter 2 gets 409 on claim and no longer sees the lead in workspace
  const claimR2 = await request(`/leads/${hook1.data.id}/claim`, "POST", {}, rec2Cookie);
  assert.equal(claimR2.status, 409);
  const wsR2After = await request("/workspace", "GET", undefined, rec2Cookie);
  assert.equal(wsR2After.data.leads.some((l) => l.id === hook1.data.id), false);
  const wsAdminAfter = await request("/workspace", "GET", undefined, admin);
  assert.ok(wsAdminAfter.data.leads.some((l) => l.id === hook1.data.id));

  // Recruiter cannot unclaim; Admin can unclaim and return lead to all recruiters' pool
  assert.equal((await request(`/leads/${hook1.data.id}/unclaim`, "POST", {}, rec1Cookie)).status, 403);
  const unclaimRes = await request(`/leads/${hook1.data.id}/unclaim`, "POST", {}, admin);
  assert.equal(unclaimRes.status, 200);
  assert.equal(unclaimRes.data.lead.ownerId, "");
  const wsR2PoolAgain = await request("/workspace", "GET", undefined, rec2Cookie);
  assert.ok(wsR2PoolAgain.data.leads.some((l) => l.id === hook1.data.id));

  // Bulk import historical website leads with original submission date & unclaimed pool (rejects personal emails)
  const histImport = await request(
    "/leads/bulk",
    "POST",
    {
      websiteId: "site_1",
      unclaimed: true,
      leads: [
        { name: "Old Wix Lead", email: "hr@oldclient.in", phone: "9812345670", createdAt: "2026-10-05T09:15:00.000Z" },
        { name: "Personal Wix Lead", email: "personal@gmail.com", phone: "9812345671", createdAt: "2026-10-05T09:16:00.000Z" },
      ],
    },
    admin,
  );
  assert.equal(histImport.status, 201);
  assert.equal(histImport.data.created, 1);
  assert.equal(histImport.data.skippedPersonal, 1);
  assert.equal(histImport.data.leads[0].websiteName, "Orbitouch Hiring");
  assert.equal(histImport.data.leads[0].ownerId, "");
  assert.equal(histImport.data.leads[0].createdAt, "2026-10-05T09:15:00.000Z");

  // Service worker & Web Push subscription endpoints
  const swRes = await fetch(base + "/sw.js");
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get("content-type") || "", /javascript/);
  assert.ok(wsAdminAfter.data.pushPublicKey && wsAdminAfter.data.pushPublicKey.length > 20);
  assert.equal((await request("/push/subscribe", "POST", { subscription: {} }, rec1Cookie)).status, 400);
  const subOk = await request(
    "/push/subscribe",
    "POST",
    {
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/fake-endpoint-1",
        keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
      },
    },
    rec1Cookie,
  );
  assert.equal(subOk.status, 200);
  assert.equal(subOk.data.count, 1);
  const unsubOk = await request(
    "/push/unsubscribe",
    "POST",
    { endpoint: "https://fcm.googleapis.com/fcm/send/fake-endpoint-1" },
    rec1Cookie,
  );
  assert.equal(unsubOk.status, 200);

  // Custom multiple followUpReminders validation & clearing on completeFollowUp
  assert.equal(
    (
      await request(
        "/leads",
        "POST",
        { name: "Bad Reminder", followUpAt: "2030-01-01T10:00:00.000Z", followUpReminders: [0] },
        rec1Cookie,
      )
    ).status,
    400,
  );
  const remLead = await request(
    "/leads",
    "POST",
    {
      name: "Multi Reminder Lead",
      followUpAt: "2030-01-01T10:00:00.000Z",
      followUpReminders: [15, 1440, 60, 15],
    },
    rec1Cookie,
  );
  assert.equal(remLead.status, 201);
  assert.deepEqual(remLead.data.lead.followUpReminders, [1440, 60, 15]);
  const completedRem = await request(
    `/leads/${remLead.data.lead.id}/activities`,
    "POST",
    { type: "note", text: "Done", completeFollowUp: true, updatedAt: remLead.data.lead.updatedAt },
    rec1Cookie,
  );
  assert.equal(completedRem.status, 200);
  assert.deepEqual(completedRem.data.lead.followUpReminders, []);

  // Duplicate prevention: exact same (name, email, phone) cannot be created twice via POST /leads, /leads/bulk, or /webhooks/website
  const origLead = await request(
    "/leads",
    "POST",
    { name: "Dup Person", email: "dup@company.in", phone: "+91 98111 99999" },
    rec1Cookie,
  );
  assert.equal(origLead.status, 201);
  const dupManual = await request(
    "/leads",
    "POST",
    { name: "  dup   person ", email: "DUP@company.in", phone: "9811199999" },
    rec1Cookie,
  );
  assert.equal(dupManual.status, 409);
  const dupBulk = await request(
    "/leads/bulk",
    "POST",
    {
      skipDuplicates: false,
      leads: [{ name: "Dup Person", email: "dup@company.in", phone: "9811199999" }],
    },
    rec1Cookie,
  );
  assert.equal(dupBulk.status, 201);
  assert.equal(dupBulk.data.created, 0);
  assert.equal(dupBulk.data.skipped, 1);
  const dupHook = await request(
    `/webhooks/website?site=site_1&token=${encodeURIComponent(newSecret)}`,
    "POST",
    { fullName: "Dup Person", email: "dup@company.in", phone: "9811199999" },
  );
  assert.equal(dupHook.status, 200);
  assert.equal(dupHook.data.duplicate, true);
  assert.equal(dupHook.data.id, origLead.data.lead.id);

  // Recruiter can delete their own lead
  const delOwn = await request(
    `/leads/${origLead.data.lead.id}`,
    "DELETE",
    {},
    rec1Cookie,
  );
  assert.equal(delOwn.status, 200);

  // Duplicate prevention when contact person (name) is empty and company + email match
  const compLead = await request(
    "/leads",
    "POST",
    { name: "", company: "Florence Manpower", email: "hr@fmanpower.com", phone: "" },
    rec1Cookie,
  );
  assert.equal(compLead.status, 201);
  const compDup = await request(
    "/leads",
    "POST",
    { name: "", company: "Florence Manpower", email: "HR@fmanpower.com", phone: "" },
    rec1Cookie,
  );
  assert.equal(compDup.status, 409);

  // Same email with slightly different name OR same name+phone with different email is also blocked
  const emailDup = await request(
    "/leads",
    "POST",
    { name: "Florence HR", company: "Florence", email: "hr@fmanpower.com", phone: "" },
    rec1Cookie,
  );
  assert.equal(emailDup.status, 409);
  await request(`/leads/${compLead.data.lead.id}`, "DELETE", {}, rec1Cookie);

  const npLead = await request(
    "/leads",
    "POST",
    { name: "Same Phone Person", email: "one@company.in", phone: "9811188888" },
    rec1Cookie,
  );
  assert.equal(npLead.status, 201);
  const npDup = await request(
    "/leads",
    "POST",
    { name: "same phone person", email: "two@company.in", phone: "+91 98111 88888" },
    rec1Cookie,
  );
  assert.equal(npDup.status, 409);
  await request(`/leads/${npLead.data.lead.id}`, "DELETE", {}, rec1Cookie);

  // Message templates: recruiter can create/edit/delete own, cannot edit team default; admin can edit any
  const wsRec = await request("/workspace", "GET", undefined, rec1Cookie);
  assert.ok(wsRec.data.messageTemplates.length >= 4);
  const defaultTpl = wsRec.data.messageTemplates.find((t) => !t.ownerId);
  assert.ok(defaultTpl);
  const recEditDefault = await request(
    `/templates/${defaultTpl.id}`,
    "PATCH",
    { title: "Hacked" },
    rec1Cookie,
  );
  assert.equal(recEditDefault.status, 403);

  const recCreateTpl = await request(
    "/templates",
    "POST",
    { title: "Recruiter Custom", channel: "whatsapp", body: "Hi {name}!" },
    rec1Cookie,
  );
  assert.equal(recCreateTpl.status, 201);
  const recTplId = recCreateTpl.data.template.id;
  const recEditOwn = await request(
    `/templates/${recTplId}`,
    "PATCH",
    { title: "Recruiter Updated" },
    rec1Cookie,
  );
  assert.equal(recEditOwn.status, 200);
  const adminEditRec = await request(
    `/templates/${recTplId}`,
    "PATCH",
    { title: "Admin Edited Recruiter Template" },
    admin,
  );
  assert.equal(adminEditRec.status, 200);
  const adminDelRec = await request(
    `/templates/${recTplId}`,
    "DELETE",
    {},
    admin,
  );
  assert.equal(adminDelRec.status, 200);

  // Bulk lead actions: stage, followUp, unclaim, delete
  const b1 = await request(
    "/leads",
    "POST",
    { name: "Bulk One", email: "b1@company.in" },
    rec1Cookie,
  );
  const b2 = await request(
    "/leads",
    "POST",
    { name: "Bulk Two", email: "b2@company.in" },
    rec1Cookie,
  );
  const bulkStage = await request(
    "/leads/bulk-action",
    "POST",
    { ids: [b1.data.lead.id, b2.data.lead.id], action: "stage", stage: "Proposal" },
    rec1Cookie,
  );
  assert.equal(bulkStage.status, 200);
  assert.equal(bulkStage.data.count, 2);
  assert.equal(bulkStage.data.leads[0].stage, "Proposal");
  const recUnclaim = await request(
    "/leads/bulk-action",
    "POST",
    { ids: [b1.data.lead.id], action: "unclaim" },
    rec1Cookie,
  );
  assert.equal(recUnclaim.status, 403);
  const adminUnclaim = await request(
    "/leads/bulk-action",
    "POST",
    { ids: [b1.data.lead.id], action: "unclaim" },
    admin,
  );
  assert.equal(adminUnclaim.status, 200);
  const bulkDel = await request(
    "/leads/bulk-action",
    "POST",
    { ids: [b1.data.lead.id, b2.data.lead.id], action: "delete" },
    admin,
  );
  assert.equal(bulkDel.status, 200);
  assert.equal(bulkDel.data.count, 2);

  // SMTP setup & direct email validation (password never leaked in workspace)
  const smtpLead = await request(
    "/leads",
    "POST",
    { name: "SMTP Lead", email: "client@company.in" },
    rec1Cookie,
  );
  const noSmtpSend = await request(
    `/leads/${smtpLead.data.lead.id}/send-email`,
    "POST",
    { to: "client@company.in", subject: "Hi", body: "Hello" },
    rec1Cookie,
  );
  assert.equal(noSmtpSend.status, 400);
  const noSmtpDraft = await request(
    `/leads/${smtpLead.data.lead.id}/draft-email`,
    "POST",
    { to: "client@company.in", subject: "Hi", body: "Hello" },
    rec1Cookie,
  );
  assert.equal(noSmtpDraft.status, 400);
  const saveSmtp = await request(
    "/account/smtp",
    "POST",
    {
      smtpEmail: "recruiter@orbitouch-hr.com",
      smtpPass: "abcd efgh ijkl mnop",
      smtpHost: "smtp.gmail.com",
      smtpPort: 465,
      verify: false,
    },
    rec1Cookie,
  );
  assert.equal(saveSmtp.status, 200);
  assert.equal(saveSmtp.data.user.smtpConfigured, true);
  assert.equal(saveSmtp.data.user.smtpEmail, "recruiter@orbitouch-hr.com");
  assert.equal(saveSmtp.data.user.smtpPass, undefined);
  assert.equal(saveSmtp.data.user.smtpPassEnc, undefined);
  await request("/account/smtp", "POST", { clear: true }, rec1Cookie);
  await request(`/leads/${smtpLead.data.lead.id}`, "DELETE", {}, rec1Cookie);
});
