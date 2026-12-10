const { test, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
process.env.CRM_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "orbit-test-"),
);
const { server, save, hash, read } = require("../server");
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
    { updatedAt: lead.updatedAt, stage: "Qualified" },
    sales,
  );
  assert.equal(result.status, 200);
  lead = result.data.lead;
  result = await request(
    "/leads/" + lead.id + "/activities",
    "POST",
    { type: "call", text: "Discussed requirements", completeFollowUp: true },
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
