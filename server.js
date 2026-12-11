const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const config = require("./lib/config");
const {
  DIR,
  read,
  save,
  load,
  persist,
  throttleCheck,
  throttleClear,
  storageStats,
} = require("./lib/storage");
const routes = require("./public/routes");
const SECRET = config.secret;

const stages = [
  "New",
  "Contacted",
  "Qualified",
  "Proposal",
  "Negotiation",
  "Won",
  "Lost",
];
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

// ---- stateless sessions ----
function sign(payload) {
  if (!SECRET) fail(500, "SESSION_SECRET is not set on the server");
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(b).digest("base64url");
  return b + "." + sig;
}
function unsign(token) {
  if (!SECRET || typeof token !== "string") return null;
  const [b, sig, extra] = token.split(".");
  if (!b || !sig || extra !== undefined) return null;
  const expected = crypto
    .createHmac("sha256", SECRET)
    .update(b)
    .digest("base64url");
  const a = Buffer.from(sig),
    e = Buffer.from(expected);
  if (a.length !== e.length || !crypto.timingSafeEqual(a, e)) return null;
  try {
    const p = JSON.parse(Buffer.from(b, "base64url").toString("utf8"));
    return p &&
      typeof p.id === "string" &&
      Number.isInteger(p.v) &&
      Number.isFinite(p.exp) &&
      p.exp > Date.now()
      ? p
      : null;
  } catch {
    return null;
  }
}
const cookieFlags = () =>
  "; HttpOnly; SameSite=Strict; Path=/" +
  (config.secureCookies ? "; Secure" : "");

function hash(password, salt = crypto.randomBytes(16).toString("hex")) {
  return salt + ":" + crypto.scryptSync(password, salt, 64).toString("hex");
}
function verify(password, stored) {
  const [salt, key, extra] = String(stored).split(":");
  return (
    !!salt &&
    /^[a-f\d]{128}$/i.test(key || "") &&
    extra === undefined &&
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
const stamp = (previous) =>
  new Date(Math.max(Date.now(), (Date.parse(previous) || 0) + 1)).toISOString();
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
  // Vercel may provide a parsed body; native Node supplies a readable stream.
  if (req.body !== undefined) {
    const raw =
      typeof req.body === "string" || Buffer.isBuffer(req.body)
        ? req.body.toString()
        : JSON.stringify(req.body);
    if (Buffer.byteLength(raw) > 262144) fail(413, "Request too large");
    try {
      return JSON.parse(raw);
    } catch {
      fail(400, "Invalid JSON");
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 262144) fail(413, "Request too large");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    fail(400, "Invalid JSON");
  }
}
const services = ["", "Recruitment", "BGV"];
function leadForUser(lead, user) {
  if (user.role === "admin") return lead;
  const copy = { ...lead };
  delete copy.value;
  return copy;
}
function leadFields(input, existing, db, user) {
  const out = { ...existing };
  for (const key of [
    "name",
    "company",
    "phone",
    "email",
    "service",
    "source",
    "priority",
    "stage",
    "ownerId",
    "followUpAt",
    "expectedCloseAt",
    "tags",
    "lostReason",
    "notes",
  ])
    if (input[key] !== undefined) {
      if (typeof input[key] !== "string") fail(400, key + " must be text");
      out[key] = text(input[key], key === "notes" ? 5000 : 300);
    }
  if (!out.name) fail(400, "Contact person is required");
  if (out.service) {
    const match = services.find(
      (s) => s && s.toLowerCase() === out.service.toLowerCase(),
    );
    if (!match) fail(400, "Service must be Recruitment or BGV");
    out.service = match;
  } else {
    out.service = "";
  }
  if (!stages.includes(out.stage)) fail(400, "Invalid pipeline stage");
  if (!["Low", "Medium", "High"].includes(out.priority))
    fail(400, "Invalid priority");
  if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email))
    fail(400, "Invalid email");
  for (const [dateKey, label] of [
    ["followUpAt", "Invalid follow-up date"],
    ["expectedCloseAt", "Invalid expected close date"],
  ]) {
    if (out[dateKey]) {
      if (!Number.isFinite(Date.parse(out[dateKey]))) fail(400, label);
      out[dateKey] = new Date(out[dateKey]).toISOString();
    }
  }
  if (input.createdAt !== undefined) {
    if (typeof input.createdAt !== "string")
      fail(400, "createdAt must be text");
    const rawCreated = input.createdAt.trim();
    if (rawCreated) {
      if (!Number.isFinite(Date.parse(rawCreated)))
        fail(400, "Invalid lead created date");
      out.createdAt = new Date(rawCreated).toISOString();
    }
  }
  if (input.customFields !== undefined) {
    if (
      !input.customFields ||
      typeof input.customFields !== "object" ||
      Array.isArray(input.customFields)
    )
      fail(400, "Invalid custom fields");
    const defs = new Map(
      (Array.isArray(db.customFields) ? db.customFields : []).map((f) => [
        f.id,
        f,
      ]),
    );
    const nextCustom = { ...(existing.customFields || {}) };
    for (const [key, rawVal] of Object.entries(input.customFields)) {
      const def = defs.get(key);
      if (!def) continue;
      if (!["string", "number"].includes(typeof rawVal))
        fail(400, def.label + " must be text");
      const val = text(rawVal, def.type === "textarea" ? 2000 : 500);
      if (val) {
        if (def.type === "number" && !Number.isFinite(Number(val)))
          fail(400, def.label + " must be a number");
        if (def.type === "date" && !Number.isFinite(Date.parse(val)))
          fail(400, def.label + " must be a valid date");
        nextCustom[key] = val;
      } else {
        delete nextCustom[key];
      }
    }
    out.customFields = nextCustom;
  }
  if (["Won", "Lost"].includes(out.stage)) {
    if (!out.closedAt) out.closedAt = stamp();
  } else {
    out.closedAt = "";
  }
  if (user.role === "admin" && input.value !== undefined) {
    if (
      !["string", "number"].includes(typeof input.value) ||
      input.value === ""
    )
      fail(400, "Invalid deal value");
    out.value = Number(input.value);
  }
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

const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
};
const apiRoutes = [
  [/^\/api\/health$/, ["GET", "HEAD"]],
  [/^\/api\/login$/, ["POST"]],
  [/^\/api\/logout$/, ["POST"]],
  [/^\/api\/account\/password$/, ["POST"]],
  [/^\/api\/(me|workspace)$/, ["GET", "HEAD"]],
  [/^\/api\/users$/, ["POST"]],
  [/^\/api\/users\/[^/]+$/, ["PATCH"]],
  [/^\/api\/custom-fields$/, ["POST"]],
  [/^\/api\/custom-fields\/[^/]+$/, ["DELETE"]],
  [/^\/api\/leads$/, ["POST"]],
  [/^\/api\/leads\/bulk$/, ["POST"]],
  [/^\/api\/leads\/[^/]+$/, ["PATCH"]],
  [/^\/api\/leads\/[^/]+\/activities$/, ["POST"]],
];
const tokenKey = (token) =>
  crypto.createHash("sha256").update(token).digest("hex");
async function throttle(req, email) {
  const forwarded = config.trustProxy
    ? String(req.headers["x-forwarded-for"] || "")
        .split(",")[0]
        .trim()
    : "";
  const ip = forwarded || req.socket?.remoteAddress || "unknown";
  for (const [identity, limit] of [
    ["ip:" + ip, 100],
    ["email:" + email, 20],
  ]) {
    const key = config.kvKey + ":login:" + tokenKey(identity);
    if (await throttleCheck(key, limit, 900000))
      fail(429, "Too many attempts. Try again in 15 minutes.");
  }
}
async function clearAccountThrottle(email) {
  const key = config.kvKey + ":login:" + tokenKey("email:" + email);
  await throttleClear(key);
}

const handler = async (req, res) => {
  const method = req.method === "HEAD" ? "GET" : req.method;
  const reply = (status, data, headers = {}) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...securityHeaders,
      ...headers,
    });
    res.end(req.method === "HEAD" ? undefined : JSON.stringify(data));
  };
  try {
    const u = new URL(req.url, "http://localhost");
    // Only the Vercel adapter path consumes p; query strings cannot change real endpoints.
    const adapter = ["/api", "/api/index", "/api/index.js"].includes(
      u.pathname,
    );
    const p = adapter ? u.searchParams.get("p") : null;
    const route = routes.normalize(
      p !== null ? "/api/" + p.replace(/^\/+/, "") : u.pathname,
    );
    if (!route.startsWith("/api/") && route !== "/api") {
      if (route === "/favicon.ico") {
        if (method !== "GET")
          return reply(
            405,
            { error: "Method not allowed" },
            { Allow: "GET, HEAD" },
          );
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="11" fill="none" stroke="#244f40" stroke-width="6"/><path d="M16 5a11 11 0 0 1 11 11" fill="none" stroke="#c7db85" stroke-width="6" stroke-linecap="round"/></svg>';
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
          ...securityHeaders,
        });
        return res.end(req.method === "HEAD" ? undefined : svg);
      }
      const files = {
        "/app.js": "app.js",
        "/routes.js": "routes.js",
        "/style.css": "style.css",
      };
      const file = routes.pageFor(route) ? "index.html" : files[route];
      if (!file) return reply(404, { error: "Not found" });
      if (method !== "GET")
        return reply(
          405,
          { error: "Method not allowed" },
          { Allow: "GET, HEAD" },
        );
      const contents = fs.readFileSync(path.join(__dirname, "public", file));
      res.writeHead(200, {
        "Content-Type": route.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : route.endsWith(".css")
            ? "text/css; charset=utf-8"
            : "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        ...securityHeaders,
      });
      return res.end(req.method === "HEAD" ? undefined : contents);
    }
    const endpoint = apiRoutes.find(([pattern]) => pattern.test(route));
    if (!endpoint) return reply(404, { error: "Endpoint not found" });
    if (!endpoint[1].includes(req.method))
      return reply(
        405,
        { error: "Method not allowed" },
        { Allow: endpoint[1].join(", ") },
      );
    config.validateRuntime();
    if (method !== "GET") {
      if (req.headers["sec-fetch-site"] === "cross-site")
        fail(403, "Cross-origin request blocked");
      if (req.headers.origin) {
        let origin;
        try {
          origin = new URL(req.headers.origin);
        } catch {
          fail(403, "Cross-origin request blocked");
        }
        const expectedHost = config.trustProxy
          ? String(req.headers["x-forwarded-host"] || "")
              .split(",")[0]
              .trim() || req.headers.host
          : req.headers.host;
        if (
          !["http:", "https:"].includes(origin.protocol) ||
          (config.appOrigin
            ? origin.origin !== config.appOrigin
            : origin.host !== expectedHost)
        )
          fail(403, "Cross-origin request blocked");
      }
      if (
        !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")
      )
        fail(415, "Content-Type must be application/json");
    }
    const payload = ["POST", "PATCH", "PUT"].includes(method)
      ? await body(req)
      : {};
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      fail(400, "Expected a JSON object");
    let db = await load();
    if (route === "/api/health")
      return reply(200, { status: "ok", setupRequired: !db.users.length });
    if (route === "/api/login" && method === "POST") {
      const now = Date.now();
      const b = payload,
        email = text(b.email).toLowerCase(),
        user = db.users.find((u) => u.email === email && u.active);
      await throttle(req, email);
      if (
        !user ||
        typeof b.password !== "string" ||
        b.password.length > 200 ||
        !verify(b.password, user.passwordHash)
      )
        fail(401, "Email or password is incorrect");
      await clearAccountThrottle(email);
      const token = sign({
        id: user.id,
        v: user.sessionVersion || 0,
        nonce: crypto.randomUUID(),
        exp: now + 43200000,
      });
      return reply(
        200,
        { user: clean(user) },
        { "Set-Cookie": `crm_session=${token}${cookieFlags()}; Max-Age=43200` },
      );
    }
    const token = (req.headers.cookie || "").match(
      /(?:^|;\s*)crm_session=([^;]+)/,
    )?.[1];
    const session = unsign(token);
    if (!session || db.revokedSessions?.[tokenKey(token)])
      fail(401, "Please sign in");
    const user = db.users.find((u) => u.id === session.id && u.active);
    if (!user) fail(401, "Account is inactive");
    if ((user.sessionVersion || 0) !== session.v) fail(401, "Please sign in");
    if (route === "/api/logout" && method === "POST") {
      const revokeToken = (targetDb) => {
        targetDb.revokedSessions = Object.fromEntries(
          Object.entries(targetDb.revokedSessions || {}).filter(
            ([, exp]) => exp > Date.now(),
          ),
        );
        targetDb.revokedSessions[tokenKey(token)] = session.exp;
      };
      revokeToken(db);
      try {
        await persist(db);
      } catch (err) {
        if (err.status !== 409) throw err;
        db = await load();
        revokeToken(db);
        await persist(db);
      }
      return reply(
        200,
        { ok: true },
        { "Set-Cookie": `crm_session=${cookieFlags()}; Max-Age=0` },
      );
    }
    if (route === "/api/account/password" && method === "POST") {
      const b = payload;
      if (
        typeof b.currentPassword !== "string" ||
        !verify(b.currentPassword, user.passwordHash)
      )
        fail(401, "Current password is incorrect");
      if (
        typeof b.newPassword !== "string" ||
        b.newPassword.length < 12 ||
        b.newPassword.length > 200
      )
        fail(400, "New password must be 12-200 characters");
      if (b.newPassword === b.currentPassword)
        fail(400, "Choose a different new password");
      user.passwordHash = hash(b.newPassword);
      user.sessionVersion = (user.sessionVersion || 0) + 1;
      audit(db, user, "Updated own password");
      await persist(db);
      const nextToken = sign({
        id: user.id,
        v: user.sessionVersion,
        nonce: crypto.randomUUID(),
        exp: Date.now() + 43200000,
      });
      return reply(
        200,
        { ok: true },
        {
          "Set-Cookie": `crm_session=${nextToken}${cookieFlags()}; Max-Age=43200`,
        },
      );
    }
    if (route === "/api/me") return reply(200, { user: clean(user) });
    if (route === "/api/workspace" && method === "GET")
      return reply(200, {
        user: clean(user),
        stages,
        customFields: Array.isArray(db.customFields) ? db.customFields : [],
        users: db.users
          .filter((u) => user.role === "admin" || u.id === user.id)
          .map(clean),
        leads: db.leads
          .filter((l) => user.role === "admin" || l.ownerId === user.id)
          .map((l) => leadForUser(l, user)),
        audit: user.role === "admin" ? db.audit.slice(0, 200) : [],
        ...(user.role === "admin" ? { storage: storageStats(db) } : {}),
      });
    if (route === "/api/custom-fields" && req.method === "POST") {
      const perms = permissionsFor(user);
      if (!perms.createLeads && !perms.editLeads)
        fail(403, "Your administrator has disabled lead editing");
      const label = text(payload.label, 60);
      const type = payload.type || "text";
      if (!label) fail(400, "Field name is required");
      if (!["text", "number", "date", "textarea"].includes(type))
        fail(400, "Invalid field type");
      db.customFields ||= [];
      if (
        db.customFields.some(
          (f) => f.label.toLowerCase() === label.toLowerCase(),
        )
      )
        fail(409, "A field with this name already exists");
      if (db.customFields.length >= 30)
        fail(400, "Maximum 30 custom fields reached");
      const fieldDef = {
        id: crypto.randomUUID(),
        label,
        type,
        createdBy: user.name,
        createdAt: stamp(),
      };
      db.customFields.push(fieldDef);
      audit(db, user, "Added custom field " + label);
      await persist(db);
      return reply(201, { field: fieldDef, customFields: db.customFields });
    }
    if (
      /^\/api\/custom-fields\/[^/]+$/.test(route) &&
      req.method === "DELETE"
    ) {
      if (user.role !== "admin") fail(403, "Administrator access required");
      const id = route.split("/")[3];
      db.customFields ||= [];
      const idx = db.customFields.findIndex((f) => f.id === id);
      if (idx === -1) fail(404, "Custom field not found");
      const [removed] = db.customFields.splice(idx, 1);
      for (const l of db.leads) {
        if (l.customFields && Object.hasOwn(l.customFields, id))
          delete l.customFields[id];
      }
      audit(db, user, "Removed custom field " + removed.label);
      await persist(db);
      return reply(200, { customFields: db.customFields });
    }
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
        fail(400, "Name, email and password (12-200 characters) required");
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
          fail(400, "Password must be 12-200 characters");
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
    if (route === "/api/leads/bulk" && req.method === "POST") {
      requirePermission(user, "createLeads");
      const b = payload;
      if (!Array.isArray(b.leads) || !b.leads.length || b.leads.length > 200)
        fail(400, "Supply between 1 and 200 leads to import");
      if (b.skipDuplicates !== undefined && typeof b.skipDuplicates !== "boolean")
        fail(400, "skipDuplicates must be a boolean");
      const skipDuplicates = Boolean(b.skipDuplicates);
      const normPhone = (p) => {
        const d = String(p || "").replace(/\D/g, "");
        return d.length >= 7 ? d.slice(-10) : d;
      };
      const seenEmails = new Set(
        db.leads.map((l) => text(l.email).toLowerCase()).filter(Boolean),
      );
      const seenPhones = new Set(
        db.leads.map((l) => normPhone(l.phone)).filter(Boolean),
      );
      const created = [];
      let skipped = 0;
      let cursorTime = stamp();
      for (const item of b.leads) {
        if (!item || typeof item !== "object" || Array.isArray(item))
          fail(400, "Each imported lead must be an object");
        const candidateEmail = text(item.email).toLowerCase();
        const candidatePhone = normPhone(item.phone);
        if (
          skipDuplicates &&
          ((candidateEmail && seenEmails.has(candidateEmail)) ||
            (candidatePhone && seenPhones.has(candidatePhone)))
        ) {
          skipped++;
          continue;
        }
        const lead = leadFields(
          item,
          {
            id: crypto.randomUUID(),
            name: "",
            service: "",
            stage: "New",
            priority: "Medium",
            value: 0,
            ownerId: user.id,
            createdAt: cursorTime,
            activities: [],
            archived: false,
          },
          db,
          user,
        );
        cursorTime = stamp(cursorTime);
        lead.updatedAt = cursorTime;
        lead.activities.unshift({
          id: crypto.randomUUID(),
          type: "created",
          text: "Imported via CSV",
          actor: user.name,
          time: cursorTime,
        });
        if (candidateEmail) seenEmails.add(candidateEmail);
        if (candidatePhone) seenPhones.add(candidatePhone);
        created.push(lead);
      }
      for (let i = created.length - 1; i >= 0; i--) db.leads.unshift(created[i]);
      if (created.length)
        audit(db, user, `Imported ${created.length} leads via CSV`);
      await persist(db);
      return reply(201, {
        created: created.length,
        skipped,
        leads: created.map((l) => leadForUser(l, user)),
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
            service: "",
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
      return reply(201, { lead: leadForUser(lead, user) });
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
        if (
          b.completeFollowUp !== undefined &&
          typeof b.completeFollowUp !== "boolean"
        )
          fail(400, "Complete follow-up must be a boolean");
        if (b.completeFollowUp === true) {
          if (b.updatedAt !== lead.updatedAt)
            fail(409, "This follow-up changed. Refresh and try again.");
          lead.followUpAt = "";
        }
        audit(db, user, "Logged " + b.type + " on " + lead.name, id);
      } else if (req.method === "PATCH") {
        const b = payload;
        const archiveOnly = Object.keys(b).every((k) =>
          ["updatedAt", "archived"].includes(k),
        );
        if (!archiveOnly) requirePermission(user, "editLeads");
        if (b.archived !== undefined) {
          requirePermission(user, "archiveLeads");
          if (typeof b.archived !== "boolean")
            fail(400, "Archived must be a boolean");
        }
        if (b.updatedAt !== lead.updatedAt)
          fail(409, "This lead changed. Refresh and try again.");
        const previous = { ...lead };
        lead = archiveOnly ? { ...lead } : leadFields(b, lead, db, user);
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
      lead.updatedAt = stamp(lead.updatedAt);
      await persist(db);
      return reply(200, { lead: leadForUser(lead, user) });
    }
    return reply(404, { error: "Endpoint not found" });
  } catch (err) {
    if (!err.status) console.error("CRM request failed:", err.message);
    reply(err.status || 500, {
      error: err.status ? err.message : "Server error",
    });
  }
};

const server = http.createServer(
  { requestTimeout: 30000, headersTimeout: 15000 },
  handler,
);
if (require.main === module) {
  try {
    config.validateRuntime();
    const port = Number(process.env.PORT || 3100);
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new Error("PORT must be an integer from 0 to 65535");
    const host =
      process.env.HOST || (config.production ? "0.0.0.0" : "127.0.0.1");
    server.on("error", (err) => {
      console.error("CRM failed to start:", err.message);
      process.exitCode = 1;
    });
    server.listen(port, host, () =>
      console.log(`Orbit Sales listening on ${host}:${server.address().port}`),
    );
    for (const signal of ["SIGINT", "SIGTERM"])
      process.once(signal, () => {
        server.close(() => process.exit(0));
        setTimeout(() => {
          server.closeAllConnections();
          process.exit(1);
        }, 10000).unref();
      });
  } catch (err) {
    console.error("CRM configuration error:", err.message);
    process.exitCode = 1;
  }
}
module.exports = Object.assign(handler, {
  server,
  handler,
  read,
  save,
  hash,
  DIR,
});
