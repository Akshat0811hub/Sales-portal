const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const ON_VERCEL = Boolean(process.env.VERCEL);

// Local file storage (used on your PC, and by scripts/setup.js + import-legacy.js)
const DIR =
  process.env.CRM_DATA_DIR ||
  (ON_VERCEL ? "/tmp/crm" : path.join(__dirname, "data", "crm"));
try {
  fs.mkdirSync(DIR, { recursive: true });
} catch (e) {
  console.error("Could not create data dir:", e.message);
}
const FILE = path.join(DIR, "database.json");

// Cloud storage (Upstash Redis / Vercel KV) - used automatically when env vars exist
const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KV_TOKEN =
  process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KV_KEY = "orbit-sales-db";
const useKV = Boolean(KV_URL && KV_TOKEN);

// Stateless session signing (works across serverless instances)
const SECRET =
  process.env.SESSION_SECRET ||
  (ON_VERCEL ? "" : crypto.randomBytes(32).toString("hex"));

const stages = [
  "New",
  "Contacted",
  "Qualified",
  "Proposal",
  "Negotiation",
  "Won",
  "Lost",
];
const attempts = new Map();
const defaultPermissions = {
  createLeads: true,
  editLeads: true,
  archiveLeads: true,
  logActivities: true,
};
const permissionsFor = (u) =>
  u.role === "admin"
    ? { ...defaultPermissions }
    : { ...defaultPermissions, ...u.permissions };
function requirePermission(user, key) {
  if (!permissionsFor(user)[key])
    fail(403, "Your administrator has disabled this action");
}
function validatePermissions(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.entries(value).some(
      ([key, enabled]) =>
        !Object.hasOwn(defaultPermissions, key) || typeof enabled !== "boolean",
    )
  )
    fail(400, "Invalid access permissions");
  return value;
}

// ---- sync file storage (kept for scripts) ----
function read() {
  return fs.existsSync(FILE)
    ? JSON.parse(fs.readFileSync(FILE, "utf8"))
    : { users: [], leads: [], audit: [] };
}
function save(db) {
  fs.writeFileSync(FILE + ".tmp", JSON.stringify(db, null, 2));
  fs.renameSync(FILE + ".tmp", FILE);
}

// ---- async storage used by the server ----
async function kv(command) {
  const r = await fetch(KV_URL, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + KV_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error("KV error: " + (j.error || r.status));
  return j.result;
}
async function load() {
  if (useKV) {
    const v = await kv(["GET", KV_KEY]);
    return v ? JSON.parse(v) : { users: [], leads: [], audit: [] };
  }
  if (ON_VERCEL)
    fail(
      500,
      "Database not configured: connect an Upstash Redis / KV store to this Vercel project",
    );
  return read();
}
async function persist(db) {
  if (useKV) {
    await kv(["SET", KV_KEY, JSON.stringify(db)]);
    return;
  }
  save(db);
}

// ---- stateless sessions ----
function sign(payload) {
  if (!SECRET) fail(500, "SESSION_SECRET is not set on the server");
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(b).digest("base64url");
  return b + "." + sig;
}
function unsign(token) {
  if (!SECRET || typeof token !== "string") return null;
  const [b, sig] = token.split(".");
  if (!b || !sig) return null;
  const expected = crypto
    .createHmac("sha256", SECRET)
    .update(b)
    .digest("base64url");
  const a = Buffer.from(sig),
    e = Buffer.from(expected);
  if (a.length !== e.length || !crypto.timingSafeEqual(a, e)) return null;
  try {
    const p = JSON.parse(Buffer.from(b, "base64url").toString("utf8"));
    return p.exp > Date.now() ? p : null;
  } catch {
    return null;
  }
}
const cookieFlags = () =>
  "; HttpOnly; SameSite=Strict; Path=/" +
  (process.env.COOKIE_SECURE === "true" || ON_VERCEL ? "; Secure" : "");

function hash(password, salt = crypto.randomBytes(16).toString("hex")) {
  return salt + ":" + crypto.scryptSync(password, salt, 64).toString("hex");
}
function verify(password, stored) {
  const [salt, key] = String(stored).split(":");
  return (
    !!key &&
    crypto.timingSafeEqual(
      Buffer.from(hash(password, salt).split(":")[1], "hex"),
      Buffer.from(key, "hex"),
    )
  );
}
const clean = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: u.role,
  active: u.active,
  permissions: permissionsFor(u),
});
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
const text = (v, max = 200) =>
  String(v ?? "")
    .trim()
    .slice(0, max);
const stamp = () => new Date().toISOString();
function audit(db, user, action, leadId) {
  db.audit.unshift({
    id: crypto.randomUUID(),
    actor: user.name,
    action,
    leadId,
    time: stamp(),
  });
}
async function body(req) {
  let data = "";
  for await (const chunk of req) {
    data += chunk;
    if (Buffer.byteLength(data) > 262144) fail(413, "Request too large");
  }
  try {
    return JSON.parse(data || "{}");
  } catch {
    fail(400, "Invalid JSON");
  }
}
function leadFields(input, existing, db, user) {
  const out = { ...existing };
  for (const key of [
    "name",
    "company",
    "phone",
    "email",
    "source",
    "priority",
    "stage",
    "ownerId",
    "nextAction",
    "followUpAt",
    "notes",
  ])
    if (input[key] !== undefined)
      out[key] = text(input[key], key === "notes" ? 5000 : 300);
  if (!out.name) fail(400, "Lead name is required");
  if (!stages.includes(out.stage)) fail(400, "Invalid pipeline stage");
  if (!["Low", "Medium", "High"].includes(out.priority))
    fail(400, "Invalid priority");
  if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email))
    fail(400, "Invalid email");
  if (out.followUpAt) {
    if (!Number.isFinite(Date.parse(out.followUpAt)))
      fail(400, "Invalid follow-up date");
    out.followUpAt = new Date(out.followUpAt).toISOString();
  }
  if (input.value !== undefined) out.value = Number(input.value);
  if (!Number.isFinite(out.value) || out.value < 0 || out.value > 1e12)
    fail(400, "Invalid deal value");
  if (user.role !== "admin" && out.ownerId !== user.id)
    fail(403, "Only administrators can reassign leads");
  if (
    !db.users.some(
      (u) =>
        u.id === out.ownerId &&
        (u.active || (existing.id && existing.ownerId === out.ownerId)),
    )
  )
    fail(400, "Choose an active owner");
  return out;
}

const handler = async (req, res) => {
  const reply = (status, data, headers = {}) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    });
    res.end(JSON.stringify(data));
  };
  try {
    const u = new URL(req.url, "http://localhost"); const p = u.searchParams.get("p"); const route = p !== null ? "/api/" + p.replace(/^\/+/, "") : u.pathname;
    if (!route.startsWith("/api/")) {
      const files = {
        "/": "index.html",
        "/sales": "index.html",
        "/admin": "index.html",
        "/app.js": "app.js",
        "/style.css": "style.css",
      };
      if (!files[route] || req.method !== "GET")
        return reply(404, { error: "Not found" });
      res.writeHead(200, {
        "Content-Type": route.endsWith(".js")
          ? "text/javascript"
          : route.endsWith(".css")
            ? "text/css"
            : "text/html",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      });
      return res.end(
        fs.readFileSync(path.join(__dirname, "public", files[route])),
      );
    }
    if (
      req.method !== "GET" &&
      req.headers.origin &&
      new URL(req.headers.origin).host !== req.headers.host
    )
      fail(403, "Cross-origin request blocked");
    const payload = ["POST", "PATCH", "PUT"].includes(req.method)
      ? await body(req)
      : {};
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      fail(400, "Expected a JSON object");
    const db = await load();
    if (route === "/api/health")
      return reply(200, { status: "ok", setupRequired: !db.users.length });
    if (route === "/api/login" && req.method === "POST") {
      const ip =
          String(req.headers["x-forwarded-for"] || "")
            .split(",")[0]
            .trim() || req.socket.remoteAddress,
        now = Date.now();
      let rate = attempts.get(ip);
      if (!rate || now - rate.start > 900000) {
        rate = { start: now, count: 0 };
        attempts.set(ip, rate);
      }
      if (++rate.count > 20)
        fail(429, "Too many attempts. Try again in 15 minutes.");
      const b = payload,
        user = db.users.find(
          (u) => u.email === text(b.email).toLowerCase() && u.active,
        );
      if (
        !user ||
        typeof b.password !== "string" ||
        b.password.length > 200 ||
        !verify(b.password, user.passwordHash)
      )
        fail(401, "Email or password is incorrect");
      attempts.delete(ip);
      const token = sign({
        id: user.id,
        v: user.sessionVersion || 0,
        exp: now + 43200000,
      });
      return reply(
        200,
        { user: clean(user) },
        { "Set-Cookie": `crm_session=${token}${cookieFlags()}; Max-Age=43200` },
      );
    }
    const token = (req.headers.cookie || "").match(
      /(?:^|;\s*)crm_session=([A-Za-z0-9_.\-]+)/,
    )?.[1];
    const session = unsign(token);
    if (!session) fail(401, "Please sign in");
    const user = db.users.find((u) => u.id === session.id && u.active);
    if (!user) fail(401, "Account is inactive");
    if ((user.sessionVersion || 0) !== session.v) fail(401, "Please sign in");
    if (route === "/api/logout" && req.method === "POST") {
      return reply(
        200,
        { ok: true },
        { "Set-Cookie": `crm_session=${cookieFlags()}; Max-Age=0` },
      );
    }
    if (route === "/api/me") return reply(200, { user: clean(user) });
    if (route === "/api/history" && req.method === "GET") {
      const legacy = (name) => {
        const file = path.join(__dirname, "data", "sales", name + ".json");
        return fs.existsSync(file)
          ? JSON.parse(fs.readFileSync(file, "utf8"))
          : [];
      };
      const visible = (name) =>
        user.role === "admin" ||
        String(name).toLowerCase() ===
          (user.legacyOwnerName ?? user.name).toLowerCase();
      return reply(200, {
        calls: legacy("call_logs")
          .filter((c) => visible(c.recruiterName))
          .map((c) => ({
            id: c.id,
            name: c.candidateName,
            phone: c.candidatePhone,
            owner: c.recruiterName,
            direction: c.direction,
            status: c.callStatus,
            duration: c.durationFormatted,
            transcript: c.callTranscript,
            notes: c.notes,
            time: c.callStartDisplay || c.loggedAt,
          })),
        messages: legacy("messages")
          .filter((m) => visible(m.salesPerson))
          .map((m) => ({
            id: m.id,
            name: m.clientName,
            owner: m.salesPerson,
            channel: m.channel,
            sender: m.senderName,
            subject: m.subject,
            text: m.text,
            time: m.timestamp,
          })),
      });
    }
    if (route === "/api/workspace" && req.method === "GET")
      return reply(200, {
        user: clean(user),
        stages,
        users: db.users.map(clean),
        leads: db.leads.filter(
          (l) => user.role === "admin" || l.ownerId === user.id,
        ),
        audit: user.role === "admin" ? db.audit.slice(0, 200) : [],
      });
    if (route === "/api/users" && req.method === "POST") {
      if (user.role !== "admin") fail(403, "Administrator access required");
      const b = payload;
      const email = text(b.email).toLowerCase();
      if (
        !text(b.name) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof b.password !== "string" ||
        b.password.length < 12 ||
        b.password.length > 200
      )
        fail(400, "Name, email and password (12â€“200 characters) required");
      if (db.users.some((u) => u.email === email))
        fail(409, "Email already exists");
      if (!["admin", "sales"].includes(b.role)) fail(400, "Invalid role");
      if (b.active !== undefined && typeof b.active !== "boolean")
        fail(400, "Active must be a boolean");
      db.users.push({
        id: crypto.randomUUID(),
        name: text(b.name),
        email,
        role: b.role,
        active: b.active ?? true,
        legacyOwnerName: "",
        passwordHash: hash(b.password),
        permissions:
          b.permissions === undefined
            ? { ...defaultPermissions }
            : validatePermissions(b.permissions),
      });
      audit(db, user, "Added team member " + text(b.name));
      await persist(db);
      return reply(201, { ok: true });
    }
    if (/^\/api\/users\/[^/]+$/.test(route) && req.method === "PATCH") {
      if (user.role !== "admin") fail(403, "Administrator access required");
      const target = db.users.find((u) => u.id === route.split("/")[3]);
      if (!target) fail(404, "User not found");
      const b = payload;
      const next = { ...target };
      if (b.name !== undefined) {
        next.name = text(b.name);
        if (!next.name) fail(400, "Name is required");
        next.legacyOwnerName = target.legacyOwnerName ?? target.name;
      }
      if (b.email !== undefined) {
        next.email = text(b.email).toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email))
          fail(400, "Invalid email");
        if (db.users.some((u) => u.id !== target.id && u.email === next.email))
          fail(409, "Email already exists");
      }
      if (b.role !== undefined) {
        if (!["admin", "sales"].includes(b.role)) fail(400, "Invalid role");
        next.role = b.role;
      }
      if (b.active !== undefined) {
        if (typeof b.active !== "boolean")
          fail(400, "Active must be a boolean");
        next.active = b.active;
      }
      if (target.id === user.id && (!next.active || next.role !== "admin"))
        fail(
          400,
          "You cannot deactivate or demote your own administrator account",
        );
      if (b.permissions !== undefined)
        next.permissions = {
          ...defaultPermissions,
          ...target.permissions,
          ...validatePermissions(b.permissions),
        };
      if (b.password !== undefined) {
        if (
          typeof b.password !== "string" ||
          b.password.length < 12 ||
          b.password.length > 200
        )
          fail(400, "Password must be 12â€“200 characters");
        next.passwordHash = hash(b.password);
      }
      if (
        b.revokeSessions !== undefined &&
        typeof b.revokeSessions !== "boolean"
      )
        fail(400, "Invalid session action");
      const changed = Object.keys(next).filter(
        (k) => JSON.stringify(next[k]) !== JSON.stringify(target[k]),
      );
      if (!changed.length && !b.revokeSessions)
        fail(400, "No account changes supplied");
      const revoke =
        b.revokeSessions ||
        changed.some((k) =>
          ["passwordHash", "role", "active", "permissions", "email"].includes(
            k,
          ),
        );
      Object.assign(target, next);
      if (revoke) target.sessionVersion = (target.sessionVersion || 0) + 1;
      audit(
        db,
        user,
        "Updated account " +
          target.name +
          ": " +
          changed
            .filter((k) => k !== "legacyOwnerName")
            .map((k) => (k === "passwordHash" ? "password reset" : k))
            .concat(b.revokeSessions ? ["signed out all sessions"] : [])
            .join(", "),
      );
      await persist(db);
      return reply(200, {
        ok: true,
        user: clean(target),
        signInRequired: Boolean(revoke && target.id === user.id),
      });
    }
    if (route === "/api/leads" && req.method === "POST") {
      requirePermission(user, "createLeads");
      const b = payload,
        lead = leadFields(
          b,
          {
            id: crypto.randomUUID(),
            name: "",
            stage: "New",
            priority: "Medium",
            value: 0,
            ownerId: user.id,
            createdAt: stamp(),
            activities: [],
            archived: false,
          },
          db,
          user,
        );
      lead.updatedAt = stamp();
      lead.activities.unshift({
        id: crypto.randomUUID(),
        type: "created",
        text: "Lead created",
        actor: user.name,
        time: stamp(),
      });
      db.leads.unshift(lead);
      audit(db, user, "Created " + lead.name, lead.id);
      await persist(db);
      return reply(201, { lead });
    }
    if (route.startsWith("/api/leads/")) {
      const id = route.split("/")[3],
        index = db.leads.findIndex((l) => l.id === id);
      let lead = db.leads[index];
      if (!lead) fail(404, "Lead not found");
      if (user.role !== "admin" && lead.ownerId !== user.id)
        fail(403, "This lead belongs to another owner");
      if (route.endsWith("/activities") && req.method === "POST") {
        requirePermission(user, "logActivities");
        const b = payload;
        if (
          !["note", "call", "email", "meeting", "follow-up"].includes(b.type) ||
          !text(b.text)
        )
          fail(400, "Activity type and description required");
        lead.activities.unshift({
          id: crypto.randomUUID(),
          type: b.type,
          text: text(b.text, 5000),
          actor: user.name,
          time: stamp(),
        });
        if (b.completeFollowUp === true) lead.followUpAt = "";
        audit(db, user, "Logged " + b.type + " on " + lead.name, id);
      } else if (req.method === "PATCH") {
        const b = payload;
        if (Object.keys(b).some((k) => !["updatedAt", "archived"].includes(k)))
          requirePermission(user, "editLeads");
        if (b.archived !== undefined) {
          requirePermission(user, "archiveLeads");
          if (typeof b.archived !== "boolean")
            fail(400, "Archived must be a boolean");
        }
        if (b.updatedAt !== lead.updatedAt)
          fail(409, "This lead changed. Refresh and try again.");
        const previous = { ...lead };
        lead = leadFields(b, lead, db, user);
        if (typeof b.archived === "boolean") lead.archived = b.archived;
        const changes = Object.keys(lead).filter(
          (k) =>
            !["activities", "updatedAt"].includes(k) && lead[k] !== previous[k],
        );
        lead.activities.unshift({
          id: crypto.randomUUID(),
          type: "updated",
          text: "Updated: " + (changes.join(", ") || "details"),
          actor: user.name,
          time: stamp(),
        });
        db.leads[index] = lead;
        audit(db, user, "Updated " + lead.name, id);
      } else fail(405, "Method not allowed");
      lead.updatedAt = stamp();
      await persist(db);
      return reply(200, { lead });
    }
    return reply(404, { error: "Endpoint not found" });
  } catch (err) {
    if (!err.status) console.error(err);
    reply(err.status || 500, {
      error: err.status ? err.message : "Server error",
    });
  }
};

const server = http.createServer(handler);
if (require.main === module)
  server.listen(Number(process.env.PORT) || 3100, "127.0.0.1", () =>
    console.log("Orbit Sales: http://localhost:" + (process.env.PORT || 3100)),
  );
module.exports = Object.assign(handler, { server, handler, read, save, hash, DIR });

