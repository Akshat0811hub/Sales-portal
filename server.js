const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const QRCode = require("qrcode");
const nodemailer = require("nodemailer");
const { appendImapDraft } = require("./lib/imap-draft");
let webpushPromise = null;
async function getWebPush() {
  if (!webpushPromise) {
    webpushPromise = import("web-push").then((m) => m.default || m);
  }
  return webpushPromise;
}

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
const totp = require("./lib/totp");
const routes = require("./public/routes");
const SECRET = config.secret;

const stages = [
  "New",
  "Contacted",
  "Proposal",
  "Hold",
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
function unsign(token, expectedPurpose = "session") {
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
    const purposeOk =
      expectedPurpose === "session"
        ? !p?.purpose || p.purpose === "session"
        : p?.purpose === expectedPurpose;
    return p &&
      purposeOk &&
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
function encryptAdminPassword(pw) {
  return SECRET && typeof pw === "string" && pw
    ? totp.encryptSecret(pw, SECRET)
    : "";
}
function decryptAdminPassword(enc) {
  if (!SECRET || !enc) return "";
  try {
    return totp.decryptSecret(enc, SECRET);
  } catch {
    return "";
  }
}
const clean = (u, includeAdminPassword = false) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: u.role,
  active: u.active,
  twoFactorEnabled: Boolean(u.totp?.enabled),
  smtpConfigured: Boolean(
    (u.smtpEmail && u.smtpPassEnc) ||
      (process.env.SMTP_USER && process.env.SMTP_PASS),
  ),
  smtpEmail: u.smtpEmail || process.env.SMTP_USER || "",
  smtpHost: u.smtpHost || process.env.SMTP_HOST || "smtp.gmail.com",
  smtpPort: u.smtpPort || Number(process.env.SMTP_PORT || 465),
  permissions: permissionsFor(u),
  ...(includeAdminPassword
    ? { currentPassword: decryptAdminPassword(u.adminPasswordEnc) }
    : {}),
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
async function body(req, maxBytes = 262144, allowFormEncoded = false) {
  const isFormEncoded =
    allowFormEncoded &&
    /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(
      req.headers["content-type"] || "",
    );
  // Vercel may provide a parsed body getter that throws on invalid JSON.
  let parsedBody;
  try {
    parsedBody = req.body;
  } catch {
    fail(400, "Invalid JSON");
  }
  if (parsedBody !== undefined) {
    if (isFormEncoded && typeof parsedBody === "object" && !Buffer.isBuffer(parsedBody)) {
      return parsedBody;
    }
    const raw =
      typeof parsedBody === "string" || Buffer.isBuffer(parsedBody)
        ? parsedBody.toString()
        : JSON.stringify(parsedBody);
    if (Buffer.byteLength(raw) > maxBytes) fail(413, "Request too large");
    if (isFormEncoded) return Object.fromEntries(new URLSearchParams(raw));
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
    if (size > maxBytes) fail(413, "Request too large");
    chunks.push(buffer);
  }
  const rawText = Buffer.concat(chunks).toString("utf8");
  if (isFormEncoded) return Object.fromEntries(new URLSearchParams(rawText));
  try {
    return JSON.parse(rawText || "{}");
  } catch {
    fail(400, "Invalid JSON");
  }
}
const DEFAULT_WEBSITES = [
  {
    id: "site_1",
    name: "Website 1",
    domain: "",
    defaultService: "Recruitment",
    defaultOwnerId: "",
    active: true,
  },
  {
    id: "site_2",
    name: "Website 2",
    domain: "",
    defaultService: "BGV",
    defaultOwnerId: "",
    active: true,
  },
];
const FREE_PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com", "gmail.co.in", "gmail.con", "gmil.com", "gamil.com",
  "gmai.com", "gmial.com", "gmal.com", "hmail.com", "googlemail.com",
  "yahoo.com", "yahoo.co.in", "yahoo.in", "ymail.com", "rocketmail.com",
  "rediffmail.com", "rediff.com", "hotmail.com", "hotmail.co.in",
  "outlook.com", "live.com", "live.in", "msn.com", "icloud.com",
  "me.com", "mac.com", "protonmail.com", "proton.me", "aol.com",
  "zohomail.in", "zohomail.com", "mail.com", "gmx.com",
  "orbitouch-hr.com", "orbitverify.com", "wix.com", "as.as", "test.com", "example.com",
]);
function isBusinessWebsiteEmail(email) {
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;
  const dom = email.split("@")[1].toLowerCase().trim();
  if (FREE_PERSONAL_EMAIL_DOMAINS.has(dom)) return false;
  if (/^(gmail|gmai|gmil|gamil|gmial|yahoo|hotmail|outlook|rediff)/.test(dom)) return false;
  return true;
}
function ensureWebsiteConfig(db) {
  let changed = false;
  if (!db.websiteConfig || typeof db.websiteConfig !== "object") {
    db.websiteConfig = {};
    changed = true;
  }
  if (typeof db.websiteConfig.businessEmailOnly !== "boolean") {
    db.websiteConfig.businessEmailOnly = true;
    changed = true;
  }
  if (
    typeof db.websiteConfig.webhookSecret !== "string" ||
    db.websiteConfig.webhookSecret.length < 16
  ) {
    db.websiteConfig.webhookSecret = crypto
      .randomBytes(18)
      .toString("base64url");
    changed = true;
  }
  if (
    !Array.isArray(db.websiteConfig.websites) ||
    !db.websiteConfig.websites.length
  ) {
    db.websiteConfig.websites = DEFAULT_WEBSITES.map((w) => ({ ...w }));
    changed = true;
  }
  return { config: db.websiteConfig, changed };
}
function ensurePushConfig(db) {
  let changed = false;
  if (
    !db.pushConfig ||
    typeof db.pushConfig !== "object" ||
    !db.pushConfig.publicKey ||
    !db.pushConfig.privateKey
  ) {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    db.pushConfig = {
      publicKey: ecdh.getPublicKey().toString("base64url"),
      privateKey: ecdh.getPrivateKey().toString("base64url"),
    };
    changed = true;
  }
  return { config: db.pushConfig, changed };
}
async function sendPushNotifications(db, lead, customPayload = null, targetUserOnly = null) {
  const { config: pushCfg } = ensurePushConfig(db);
  const publicKey = process.env.VAPID_PUBLIC_KEY || pushCfg.publicKey;
  const privateKey = process.env.VAPID_PRIVATE_KEY || pushCfg.privateKey;
  if (!publicKey || !privateKey) return false;
  const webpush = await getWebPush();
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@orbitouch-hr.com";
  const targets = targetUserOnly
    ? [targetUserOnly]
    : db.users.filter(
        (u) =>
          u.active &&
          Array.isArray(u.pushSubscriptions) &&
          u.pushSubscriptions.length > 0 &&
          (!lead.ownerId || u.role === "admin" || u.id === lead.ownerId),
      );
  if (!targets.length) return false;
  const bodyParts = [
    lead.name || "Website Visitor",
    lead.company || "",
    lead.phone || lead.email || "",
  ].filter(Boolean);
  const msg = JSON.stringify(
    customPayload || {
      title: `🌐 New Website Lead · ${lead.websiteName || "Website"}`,
      body: bodyParts.join(" · ") || "Open CRM to view details",
      tag: "web:" + lead.id,
      leadId: lead.id,
      url: "/website-leads",
    },
  );
  let pruned = false;
  const jobs = [];
  for (const u of targets) {
    const subs = Array.isArray(u.pushSubscriptions) ? u.pushSubscriptions : [];
    for (const sub of subs) {
      if (!sub?.endpoint) continue;
      jobs.push(
        webpush
          .sendNotification(sub, msg, {
            TTL: 3600,
            urgency: "high",
            timeout: 5000,
            vapidDetails: { subject, publicKey, privateKey },
          })
          .catch((err) => {
            if (err && (err.statusCode === 404 || err.statusCode === 410)) {
              u.pushSubscriptions = (u.pushSubscriptions || []).filter(
                (s) => s.endpoint !== sub.endpoint,
              );
              pruned = true;
            }
          }),
      );
    }
  }
  await Promise.allSettled(jobs);
  return pruned;
}
function flattenWebhookFields(obj, out = {}, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 4) return out;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item && typeof item === "object") {
        const k = text(item.label || item.name || item.key || item.fieldName || "", 80);
        const v = item.value ?? item.answer ?? item.text ?? item.content;
        if (k && v !== undefined && v !== null && typeof v !== "object") {
          out[k] = text(v, 1000);
        } else {
          flattenWebhookFields(item, out, depth + 1);
        }
      }
    }
    return out;
  }
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined || val === null || val === "") continue;
    if (typeof val === "object") {
      flattenWebhookFields(val, out, depth + 1);
    } else if (!Object.hasOwn(out, key)) {
      out[key] = text(val, 1000);
    }
  }
  return out;
}
function pickField(flat, keys) {
  const entries = Object.entries(flat);
  for (const k of keys) {
    const target = k.toLowerCase().replace(/[^a-z0-9]/g, "");
    const found = entries.find(
      ([ek, ev]) =>
        ev && ek.toLowerCase().replace(/[^a-z0-9]/g, "") === target,
    );
    if (found) return found[1];
  }
  return "";
}
function parseWebsiteLeadPayload(raw) {
  const flat = flattenWebhookFields(raw);
  const firstName = pickField(flat, ["firstName", "first_name", "fname"]);
  const lastName = pickField(flat, ["lastName", "last_name", "lname"]);
  const fullName =
    pickField(flat, [
      "contactPerson",
      "contact_person",
      "fullName",
      "full_name",
      "name",
      "contactName",
      "contact_name",
      "yourName",
      "clientName",
    ]) || [firstName, lastName].filter(Boolean).join(" ").trim();
  const phone = pickField(flat, [
    "phone",
    "phoneNumber",
    "phone_number",
    "mobile",
    "mobileNumber",
    "tel",
    "whatsapp",
    "contactNumber",
  ]);
  const email = pickField(flat, [
    "email",
    "emailAddress",
    "email_address",
    "workEmail",
  ]);
  const company = pickField(flat, [
    "company",
    "companyName",
    "company_name",
    "organization",
    "organisation",
    "businessName",
  ]);
  const rawService = pickField(flat, [
    "service",
    "serviceType",
    "service_type",
    "category",
    "interest",
    "lookingFor",
  ]);
  const rawMessage = pickField(flat, [
    "notes",
    "message",
    "comments",
    "comment",
    "description",
    "inquiry",
    "enquiry",
    "requirements",
    "details",
  ]);
  const websiteHint = pickField(flat, [
    "site",
    "siteId",
    "siteName",
    "website",
    "websiteName",
    "sourceSite",
    "siteUrl",
    "site_url",
    "pageUrl",
    "page_url",
    "url",
  ]);
  const ignoredKeys = new Set([
    "firstname",
    "lastname",
    "fname",
    "lname",
    "contactperson",
    "fullname",
    "name",
    "contactname",
    "yourname",
    "clientname",
    "phone",
    "phonenumber",
    "mobile",
    "mobilenumber",
    "tel",
    "whatsapp",
    "contactnumber",
    "email",
    "emailaddress",
    "workemail",
    "company",
    "companyname",
    "organization",
    "organisation",
    "businessname",
    "service",
    "servicetype",
    "category",
    "interest",
    "lookingfor",
    "notes",
    "message",
    "comments",
    "comment",
    "description",
    "inquiry",
    "enquiry",
    "requirements",
    "details",
    "site",
    "siteid",
    "sitename",
    "website",
    "websitename",
    "sourcesite",
    "token",
    "secret",
    "webhooksecret",
  ]);
  const extraLines = [];
  for (const [k, v] of Object.entries(flat)) {
    const norm = k.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (ignoredKeys.has(norm) || !v) continue;
    if (extraLines.length < 15) extraLines.push(`- ${k}: ${v}`);
  }
  const notesParts = [];
  if (rawMessage) notesParts.push(rawMessage);
  if (extraLines.length)
    notesParts.push("Website form details:\n" + extraLines.join("\n"));
  let service = "";
  if (/bgv|background|verif/i.test(rawService)) service = "BGV";
  else if (/recruit|hiring|staff|talent|hr/i.test(rawService))
    service = "Recruitment";
  return {
    name: text(fullName || company || email || phone || "Website Visitor", 140),
    company: text(company, 140),
    phone: text(phone, 60),
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? text(email, 140) : "",
    service,
    notes: text(notesParts.join("\n\n"), 5000),
    websiteHint: text(websiteHint, 200),
  };
}
function matchWebsite(cfg, hint, referer = "") {
  const list = Array.isArray(cfg?.websites) ? cfg.websites : DEFAULT_WEBSITES;
  const candidates = [hint, referer].filter(Boolean);
  for (const raw of candidates) {
    const low = raw.toLowerCase().trim();
    const host = (() => {
      try {
        return new URL(raw.includes("://") ? raw : "https://" + raw).hostname
          .replace(/^www\./, "")
          .toLowerCase();
      } catch {
        return "";
      }
    })();
    const matched = list.find((w) => {
      if (w.id.toLowerCase() === low || w.name.toLowerCase() === low)
        return true;
      if (w.domain) {
        const wDom = w.domain
          .replace(/^https?:\/\//i, "")
          .replace(/^www\./, "")
          .split("/")[0]
          .toLowerCase();
        if (wDom && (low.includes(wDom) || host === wDom)) return true;
      }
      return false;
    });
    if (matched) return matched;
  }
  if (hint) {
    return {
      id: text(hint, 60).toLowerCase().replace(/[^a-z0-9_-]+/g, "_") || "site_custom",
      name: text(hint, 80),
      domain: "",
      defaultService: "",
      defaultOwnerId: "",
      active: true,
    };
  }
  return list[0] || DEFAULT_WEBSITES[0];
}
const isWebsiteLead = (l) =>
  Boolean(l && (l.source === "Website" || l.websiteName || l.websiteId));
const normLeadName = (n) =>
  String(n || "").trim().toLowerCase().replace(/\s+/g, " ");
const normLeadEmail = (e) => String(e || "").trim().toLowerCase();
const normLeadPhone = (p) => {
  const d = String(p || "").replace(/\D/g, "");
  return d.length >= 7 ? d.slice(-10) : d;
};
function leadDuplicateKeys(l) {
  const n = normLeadName(l?.name || l?.company);
  const e = normLeadEmail(l?.email);
  const p = normLeadPhone(l?.phone);
  const keys = [];
  if (e) keys.push(`email:${e}`);
  if (n && p) keys.push(`np:${n}|${p}`);
  return keys;
}
function findExactDuplicateLead(db, candidate, excludeId = "") {
  const keys = new Set(leadDuplicateKeys(candidate));
  if (!keys.size) return null;
  return (
    db.leads.find(
      (l) =>
        !l.archived &&
        l.id !== excludeId &&
        leadDuplicateKeys(l).some((k) => keys.has(k)),
    ) || null
  );
}
const DEFAULT_MESSAGE_TEMPLATES = [
  {
    id: "tpl-first-intro",
    title: "First Intro (Nothing Sent)",
    channel: "both",
    subject: "Regarding {service} support for {company}",
    body: "Hi {name}, this is {sender} from Orbitouch. We help organizations like {company} with {service}. Would love to connect for 2 minutes to understand your requirements.",
    ownerId: "",
    ownerName: "Team Default",
  },
  {
    id: "tpl-already-sent",
    title: "Already Sent (Follow-up)",
    channel: "both",
    subject: "Following up on {service} details – {company}",
    body: "Hi {name}, following up on the {service} details/proposal we shared earlier for {company}. Please let me know if you had a chance to review or if you need any updates.",
    ownerId: "",
    ownerName: "Team Default",
  },
  {
    id: "tpl-pending-info",
    title: "Details / Docs Pending",
    channel: "both",
    subject: "Quick reminder: Pending details for {company}",
    body: "Hi {name}, gentle reminder — we are awaiting the pending details/documents from {company} so we can proceed smoothly with {service}. Please share when convenient.",
    ownerId: "",
    ownerName: "Team Default",
  },
  {
    id: "tpl-callback",
    title: "Missed Call / Callback",
    channel: "both",
    subject: "Tried reaching you – {company}",
    body: "Hi {name}, tried calling you regarding {service} for {company}. Please let me know a convenient time to connect today.",
    ownerId: "",
    ownerName: "Team Default",
  },
];
function ensureMessageTemplates(db) {
  if (!Array.isArray(db.messageTemplates) || !db.messageTemplates.length) {
    const now = stamp();
    db.messageTemplates = DEFAULT_MESSAGE_TEMPLATES.map((t) => ({
      ...t,
      createdAt: now,
      updatedAt: now,
    }));
    return true;
  }
  return false;
}
function templatesForUser(db, user) {
  const list = Array.isArray(db.messageTemplates) ? db.messageTemplates : [];
  if (user.role === "admin") return list;
  return list.filter((t) => !t.ownerId || t.ownerId === user.id);
}
function createWebsiteLead(db, website, parsed, actorLabel = "Website Form") {
  const explicitOwner = website.defaultOwnerId
    ? db.users.find((u) => u.active && u.id === website.defaultOwnerId)
    : null;
  if (!db.users.some((u) => u.active))
    fail(500, "No active user available to receive website leads");
  const service = parsed.service || website.defaultService || "Recruitment";
  const now = stamp();
  const lead = {
    id: crypto.randomUUID(),
    name: parsed.name || "Website Visitor",
    company: parsed.company || "",
    phone: parsed.phone || "",
    email: parsed.email || "",
    service: services.includes(service) ? service : "",
    value: 0,
    source: "Website",
    websiteId: website.id,
    websiteName: website.name,
    priority: "High",
    stage: "New",
    ownerId: explicitOwner ? explicitOwner.id : "",
    claimedAt: explicitOwner ? now : "",
    followUpAt: "",
    expectedCloseAt: "",
    tags: "Website",
    lostReason: "",
    closedAt: "",
    notes: parsed.notes || "",
    customFields: {},
    archived: false,
    createdAt: now,
    updatedAt: now,
    activities: [
      {
        id: crypto.randomUUID(),
        type: "note",
        text: `Lead received from ${website.name}`,
        by: actorLabel,
        at: now,
      },
    ],
  };
  db.leads.unshift(lead);
  audit(
    db,
    { name: website.name },
    `received website lead: ${lead.name}${lead.company ? ` (${lead.company})` : ""}`,
    lead.id,
  );
  return lead;
}
const services = ["", "Recruitment", "BGV"];
const defaultFieldDefs = [
  { key: "name", label: "Contact person", required: false, hidden: false },
  { key: "company", label: "Company", required: false, hidden: false },
  { key: "service", label: "Service", required: false, hidden: false },
  { key: "email", label: "Email", required: false, hidden: false },
  { key: "phone", label: "Phone", required: false, hidden: false },
  {
    key: "value",
    label: "Deal value (INR)",
    required: false,
    hidden: false,
    adminOnly: true,
  },
  { key: "source", label: "Source", required: false, hidden: false },
  { key: "stage", label: "Stage", required: false, hidden: false },
  { key: "priority", label: "Priority", required: false, hidden: false },
  {
    key: "ownerId",
    label: "Owner",
    required: false,
    hidden: false,
    adminOnly: true,
  },
  {
    key: "createdAt",
    label: "Lead created (optional, your local time)",
    required: false,
    hidden: false,
  },
  {
    key: "followUpAt",
    label: "Next follow-up (your local time)",
    required: false,
    hidden: false,
  },
  {
    key: "expectedCloseAt",
    label: "Target close date",
    required: false,
    hidden: false,
  },
  {
    key: "tags",
    label: "Tags (comma separated)",
    required: false,
    hidden: false,
  },
  {
    key: "lostReason",
    label: "Lost reason (if Lost)",
    required: false,
    hidden: false,
  },
  { key: "notes", label: "Notes", required: false, hidden: false },
];
const DEFAULT_BGV_CHECKS = [
  "Address Verification",
  "Court Record Check",
  "Police Verification",
  "Global Database",
  "Gap Analysis",
  "Credit History Check",
  "UAN",
  "Social Media Screening",
  "Directorship Check",
  "Drug Panel Tests",
  "Other Documents",
  "Aadhaar Card",
  "PAN Card",
  "Employment Verification 1",
  "Employment Verification 2",
  "Employment Verification 3",
  "Employment Verification 4",
  "Education Verification 1",
  "Education Verification 2",
  "Education Verification 3",
  "Education Verification 4",
  "Reference 1",
  "Reference 2",
];
const defaultWonDefs = {
  recruitment: [
    { key: "dealPercent", label: "Final deal percentage (%)", required: false, hidden: false },
    { key: "resume", label: "Resume attachment", required: false, hidden: false },
    { key: "replacementPeriod", label: "Replacement period", required: false, hidden: false },
    { key: "assignedManager", label: "Assigned manager", required: false, hidden: false },
    { key: "workingStartDate", label: "Working start date", required: false, hidden: false },
  ],
  bgv: [
    { key: "dealPercent", label: "Final deal percentage (%)", required: false, hidden: false },
    { key: "checks", label: "BGV checks & pricing", required: false, hidden: false },
  ],
};
function resolveConfigList(defs, overrides) {
  const ovMap = overrides && typeof overrides === "object" ? overrides : {};
  return defs.map((def) => {
    const ov = ovMap[def.key];
    if (!ov || typeof ov !== "object") return { ...def };
    return {
      ...def,
      label: typeof ov.label === "string" && text(ov.label, 80) ? text(ov.label, 80) : def.label,
      required: typeof ov.required === "boolean" ? ov.required : def.required,
      hidden: typeof ov.hidden === "boolean" ? ov.hidden : def.hidden,
    };
  });
}
function resolvedFieldConfig(db) {
  return resolveConfigList(defaultFieldDefs, db.fieldConfig);
}
function resolvedWonConfig(db) {
  const wc = db.wonConfig && typeof db.wonConfig === "object" ? db.wonConfig : {};
  return {
    recruitment: resolveConfigList(defaultWonDefs.recruitment, wc.recruitment),
    bgv: resolveConfigList(defaultWonDefs.bgv, wc.bgv),
    bgvChecks: DEFAULT_BGV_CHECKS,
  };
}
function applyFieldConfigUpdates(targetMap, defs, payload) {
  const updates = Array.isArray(payload.fields) ? payload.fields : [payload];
  if (!updates.length || updates.length > defs.length)
    fail(400, "Invalid field configuration");
  for (const item of updates) {
    if (!item || typeof item !== "object")
      fail(400, "Invalid field configuration entry");
    const key = text(item.key, 40);
    const def = defs.find((d) => d.key === key);
    if (!def) fail(404, "Unknown field: " + key);
    const next = { ...(targetMap[key] || {}) };
    if (item.label !== undefined) {
      const lbl = text(item.label, 80);
      if (!lbl) fail(400, "Field name cannot be empty");
      next.label = lbl;
    }
    if (item.required !== undefined) {
      if (typeof item.required !== "boolean")
        fail(400, "required must be a boolean");
      next.required = item.required;
    }
    if (item.hidden !== undefined) {
      if (typeof item.hidden !== "boolean")
        fail(400, "hidden must be a boolean");
      next.hidden = item.hidden;
      if (next.hidden) next.required = false;
    }
    targetMap[key] = next;
  }
}
function validateCustomValues(defs, inputMap, existingMap) {
  let out = { ...(existingMap || {}) };
  if (inputMap !== undefined) {
    if (!inputMap || typeof inputMap !== "object" || Array.isArray(inputMap))
      fail(400, "Invalid custom fields");
    const byId = new Map((Array.isArray(defs) ? defs : []).map((f) => [f.id, f]));
    for (const [key, rawVal] of Object.entries(inputMap)) {
      const def = byId.get(key);
      if (!def) continue;
      if (!["string", "number"].includes(typeof rawVal))
        fail(400, def.label + " must be text");
      const val = text(rawVal, def.type === "textarea" ? 2000 : 500);
      if (val) {
        if (def.type === "number" && !Number.isFinite(Number(val)))
          fail(400, def.label + " must be a number");
        if (def.type === "date" && !Number.isFinite(Date.parse(val)))
          fail(400, def.label + " must be a valid date");
        out[key] = val;
      } else {
        delete out[key];
      }
    }
  }
  for (const def of Array.isArray(defs) ? defs : []) {
    if (!def.required || def.hidden) continue;
    if (!String(out[def.id] ?? "").trim()) fail(400, def.label + " is required");
  }
  return out;
}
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
  const fieldCfg = resolvedFieldConfig(db);
  for (const cfg of fieldCfg) {
    if (!cfg.required || cfg.hidden) continue;
    if (cfg.adminOnly && user.role !== "admin") continue;
    if (cfg.key === "value") {
      if (
        !existing.id &&
        (input.value === undefined || String(input.value).trim() === "")
      )
        fail(400, cfg.label + " is required");
      continue;
    }
    if (cfg.key === "createdAt") {
      if (
        !existing.id &&
        input.createdAt !== undefined &&
        !String(input.createdAt).trim()
      )
        fail(400, cfg.label + " is required");
      continue;
    }
    if (!String(out[cfg.key] ?? "").trim())
      fail(400, cfg.label + " is required");
  }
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
  if (input.followUpReminders !== undefined) {
    if (!Array.isArray(input.followUpReminders))
      fail(400, "followUpReminders must be a list");
    const minsSet = new Set();
    for (const rawM of input.followUpReminders) {
      const m = Number(rawM);
      if (!Number.isInteger(m) || m < 1 || m > 43200)
        fail(400, "Each follow-up reminder must be between 1 and 43200 minutes");
      minsSet.add(m);
    }
    if (minsSet.size > 10) fail(400, "Maximum 10 follow-up reminders allowed");
    out.followUpReminders = Array.from(minsSet).sort((a, b) => b - a);
  } else if (out.followUpAt && !Array.isArray(out.followUpReminders)) {
    out.followUpReminders = [15];
  }
  if (!out.followUpAt) out.followUpReminders = [];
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
  out.customFields = validateCustomValues(
    db.customFields,
    input.customFields,
    existing.customFields,
  );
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
  if (!out.ownerId && user.role === "admin") {
    out.unclaimedPool = true;
    out.claimedAt = "";
  } else if (out.ownerId) {
    out.unclaimedPool = false;
  }
  if (
    (out.ownerId || (!isWebsiteLead(out) && !out.unclaimedPool)) &&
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
  ...(config.production
    ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" }
    : {}),
};
const apiRoutes = [
  [/^\/api\/health$/, ["GET", "HEAD"]],
  [/^\/api\/login$/, ["POST"]],
  [/^\/api\/login\/verify-2fa$/, ["POST"]],
  [/^\/api\/logout$/, ["POST"]],
  [/^\/api\/account\/password$/, ["POST"]],
  [/^\/api\/account\/smtp$/, ["POST"]],
  [/^\/api\/account\/2fa\/(setup|enable|disable)$/, ["POST"]],
  [/^\/api\/(me|workspace)$/, ["GET", "HEAD"]],
  [/^\/api\/users$/, ["POST"]],
  [/^\/api\/users\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/custom-fields$/, ["POST"]],
  [/^\/api\/custom-fields\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/templates$/, ["POST"]],
  [/^\/api\/templates\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/field-config$/, ["PATCH"]],
  [/^\/api\/won-config\/(recruitment|bgv)$/, ["PATCH"]],
  [/^\/api\/won-custom-fields\/(recruitment|bgv)$/, ["POST"]],
  [/^\/api\/won-custom-fields\/(recruitment|bgv)\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/leads$/, ["POST"]],
  [/^\/api\/leads\/bulk$/, ["POST"]],
  [/^\/api\/leads\/bulk-action$/, ["POST"]],
  [/^\/api\/leads\/[^/]+$/, ["PATCH", "DELETE"]],
  [/^\/api\/leads\/[^/]+\/claim$/, ["POST"]],
  [/^\/api\/leads\/[^/]+\/unclaim$/, ["POST"]],
  [/^\/api\/leads\/[^/]+\/won$/, ["PATCH"]],
  [/^\/api\/leads\/[^/]+\/activities$/, ["POST"]],
  [/^\/api\/leads\/[^/]+\/send-email$/, ["POST"]],
  [/^\/api\/leads\/[^/]+\/draft-email$/, ["POST"]],
  [/^\/api\/webhooks\/website$/, ["POST"]],
  [/^\/api\/website-config$/, ["PATCH"]],
  [/^\/api\/website-config\/rotate-secret$/, ["POST"]],
  [/^\/api\/website-config\/test$/, ["POST"]],
  [/^\/api\/push\/(subscribe|unsubscribe|test)$/, ["POST"]],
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
    const baseHeaders = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...securityHeaders,
      ...headers,
    };
    if (req.method === "HEAD") {
      res.writeHead(status, baseHeaders);
      return res.end();
    }
    const json = JSON.stringify(data);
    const acceptEnc = String(req.headers["accept-encoding"] || "");
    if (json.length >= 1024 && /\bgzip\b/i.test(acceptEnc)) {
      const gz = zlib.gzipSync(json);
      res.writeHead(status, {
        ...baseHeaders,
        "Content-Encoding": "gzip",
        Vary: "Accept-Encoding",
      });
      return res.end(gz);
    }
    res.writeHead(status, baseHeaders);
    res.end(json);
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
        "/sw.js": "sw.js",
        "/favicon.svg": "favicon.svg",
        "/docs/OrbiTouch-Corporate-Profile.pdf": "docs/OrbiTouch-Corporate-Profile.pdf",
        "/docs/OrbiTouch-Recruitment-MSA.pdf": "docs/OrbiTouch-Recruitment-MSA.pdf",
        "/docs/OrbitVerify-Company-Profile.pdf": "docs/OrbitVerify-Company-Profile.pdf",
        "/docs/OrbitVerify-Sample-Agreement.pdf": "docs/OrbitVerify-Sample-Agreement.pdf",
        "/docs/OrbitVerify-Sample-Report.pdf": "docs/OrbitVerify-Sample-Report.pdf",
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
            : route.endsWith(".svg")
              ? "image/svg+xml; charset=utf-8"
              : route.endsWith(".pdf")
                ? "application/pdf"
                : "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        ...(route === "/sw.js" ? { "Service-Worker-Allowed": "/" } : {}),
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
    const isWebhook = route === "/api/webhooks/website";
    if (method !== "GET") {
      if (!isWebhook) {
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
      }
      let hasBody = Number(req.headers["content-length"] || 0) > 0;
      if (!hasBody) {
        try {
          hasBody = req.body !== undefined;
        } catch {
          fail(400, "Invalid JSON");
        }
      }
      const ct = req.headers["content-type"] || "";
      const validCt = isWebhook
        ? /^application\/(?:json|x-www-form-urlencoded)(?:\s*;|$)/i.test(ct)
        : /^application\/json(?:\s*;|$)/i.test(ct);
      if ((method !== "DELETE" || hasBody) && !validCt)
        fail(415, "Content-Type must be application/json");
    }
    const maxBodyBytes = /^\/api\/leads\/[^/]+\/won$/.test(route)
      ? 3145728
      : 262144;
    let needsBody = ["POST", "PATCH", "PUT"].includes(method);
    if (!needsBody && method === "DELETE") {
      needsBody = Number(req.headers["content-length"] || 0) > 0;
      if (!needsBody) {
        try {
          needsBody = req.body !== undefined;
        } catch {
          fail(400, "Invalid JSON");
        }
      }
    }
    const payload = needsBody ? await body(req, maxBodyBytes, isWebhook) : {};
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      fail(400, "Expected a JSON object");
    let db = await load();
    if (route === "/api/health")
      return reply(200, { status: "ok", setupRequired: !db.users.length });
    if (route === "/api/webhooks/website" && method === "POST") {
      const { config: siteCfg } = ensureWebsiteConfig(db);
      const authHeader = String(req.headers.authorization || "");
      const bearer = /^Bearer\s+(.+)$/i.test(authHeader)
        ? authHeader.replace(/^Bearer\s+/i, "").trim()
        : "";
      const providedSecret = text(
        u.searchParams.get("token") ||
          u.searchParams.get("secret") ||
          req.headers["x-webhook-secret"] ||
          bearer ||
          "",
        200,
      );
      const expectedSecret =
        process.env.WEBSITE_WEBHOOK_SECRET || siteCfg.webhookSecret;
      const a = Buffer.from(providedSecret);
      const b = Buffer.from(String(expectedSecret || ""));
      if (!providedSecret || a.length !== b.length || !crypto.timingSafeEqual(a, b))
        fail(401, "Invalid website webhook token");
      const parsed = parseWebsiteLeadPayload(payload);
      if (siteCfg.businessEmailOnly !== false && !isBusinessWebsiteEmail(parsed.email)) {
        return reply(200, {
          ok: true,
          ignored: true,
          reason: "Personal or missing email domain rejected",
        });
      }
      const siteHint = text(
        u.searchParams.get("site") ||
          u.searchParams.get("website") ||
          parsed.websiteHint ||
          "",
        200,
      );
      const website = matchWebsite(
        siteCfg,
        siteHint,
        String(req.headers.referer || req.headers.origin || ""),
      );
      const existingDup = findExactDuplicateLead(db, parsed);
      if (existingDup) {
        const at = stamp(existingDup.updatedAt);
        existingDup.updatedAt = at;
        existingDup.activities.unshift({
          id: crypto.randomUUID(),
          type: "note",
          text: `Re-submitted website form on ${website.name} (duplicate prevented)`,
          by: "Wix / Website",
          at,
        });
        await persist(db);
        return reply(200, {
          ok: true,
          duplicate: true,
          id: existingDup.id,
          name: existingDup.name,
          websiteId: existingDup.websiteId || website.id,
          websiteName: existingDup.websiteName || website.name,
        });
      }
      const lead = createWebsiteLead(db, website, parsed, "Wix / Website");
      try {
        await sendPushNotifications(db, lead);
      } catch {}
      await persist(db);
      return reply(201, {
        ok: true,
        id: lead.id,
        name: lead.name,
        websiteId: lead.websiteId,
        websiteName: lead.websiteName,
      });
    }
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
      if (!decryptAdminPassword(user.adminPasswordEnc)) {
        try {
          user.adminPasswordEnc = encryptAdminPassword(b.password);
          await persist(db);
        } catch (err) {
          if (err.status === 409) {
            try {
              db = await load();
              const fresh = db.users.find((u) => u.id === user.id && u.active);
              if (fresh && !decryptAdminPassword(fresh.adminPasswordEnc)) {
                fresh.adminPasswordEnc = encryptAdminPassword(b.password);
                await persist(db);
              }
            } catch {}
          }
        }
      }
      if (user.totp?.enabled) {
        const mfaToken = sign({
          id: user.id,
          v: user.sessionVersion || 0,
          purpose: "mfa",
          nonce: crypto.randomUUID(),
          exp: now + 300000,
        });
        return reply(200, {
          mfaRequired: true,
          mfaToken,
          userName: user.name,
        });
      }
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
    if (route === "/api/login/verify-2fa" && method === "POST") {
      const now = Date.now();
      const b = payload;
      const challenge = unsign(b.mfaToken, "mfa");
      if (!challenge)
        fail(401, "2FA session expired. Sign in with password again.");
      const mfaKey = config.kvKey + ":mfa:" + tokenKey(challenge.id);
      if (await throttleCheck(mfaKey, 10, 900000))
        fail(429, "Too many 2FA attempts. Try again in 15 minutes.");
      const targetUser = db.users.find(
        (u) => u.id === challenge.id && u.active,
      );
      if (
        !targetUser ||
        !targetUser.totp?.enabled ||
        (targetUser.sessionVersion || 0) !== challenge.v
      )
        fail(401, "Account 2FA is no longer valid. Please sign in again.");
      const rawCode = text(b.code, 32);
      const secretBase32 = totp.decryptSecret(
        targetUser.totp.secretEnc,
        SECRET,
      );
      const totpCheck = totp.verifyTotp(
        secretBase32,
        rawCode,
        targetUser.totp.lastUsedStep ?? -1,
        now,
      );
      if (totpCheck.ok) {
        targetUser.totp.lastUsedStep = totpCheck.step;
      } else {
        const hashes = Array.isArray(targetUser.totp.backupHashes)
          ? targetUser.totp.backupHashes
          : [];
        const matchIdx = hashes.findIndex((h) =>
          totp.verifyBackupCode(rawCode, h),
        );
        if (matchIdx === -1)
          fail(401, "Invalid authenticator or backup code");
        hashes.splice(matchIdx, 1);
        targetUser.totp.backupHashes = hashes;
        audit(db, targetUser, "Signed in using a 2FA backup code");
      }
      await persist(db);
      await throttleClear(mfaKey);
      const sessionToken = sign({
        id: targetUser.id,
        v: targetUser.sessionVersion || 0,
        nonce: crypto.randomUUID(),
        exp: now + 43200000,
      });
      return reply(
        200,
        { user: clean(targetUser) },
        {
          "Set-Cookie": `crm_session=${sessionToken}${cookieFlags()}; Max-Age=43200`,
        },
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
      user.adminPasswordEnc = encryptAdminPassword(b.newPassword);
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
    if (route === "/api/account/2fa/setup" && method === "POST") {
      const secretBase32 = totp.generateSecret();
      const otpauthUrl = totp.otpauthUri({
        email: user.email,
        secret: secretBase32,
      });
      user.totpPending = {
        secretEnc: totp.encryptSecret(secretBase32, SECRET),
        exp: Date.now() + 600000,
      };
      await persist(db);
      const qrDataUrl = await QRCode.toDataURL(otpauthUrl, {
        width: 220,
        margin: 1,
      });
      return reply(200, {
        qrDataUrl,
        secret: secretBase32,
        otpauthUrl,
      });
    }
    if (route === "/api/account/2fa/enable" && method === "POST") {
      if (!user.totpPending || user.totpPending.exp <= Date.now())
        fail(400, "2FA setup expired. Start setup again.");
      const secretBase32 = totp.decryptSecret(
        user.totpPending.secretEnc,
        SECRET,
      );
      const check = totp.verifyTotp(secretBase32, text(payload.code, 16), -1);
      if (!check.ok)
        fail(400, "Invalid 6-digit code. Check your phone clock and try again.");
      const { plainCodes, hashedCodes } = totp.generateBackupCodes(8);
      user.totp = {
        enabled: true,
        secretEnc: user.totpPending.secretEnc,
        lastUsedStep: check.step,
        backupHashes: hashedCodes,
        enabledAt: stamp(),
      };
      delete user.totpPending;
      user.sessionVersion = (user.sessionVersion || 0) + 1;
      audit(db, user, "Enabled 2FA on account");
      await persist(db);
      const nextToken = sign({
        id: user.id,
        v: user.sessionVersion,
        nonce: crypto.randomUUID(),
        exp: Date.now() + 43200000,
      });
      return reply(
        200,
        { ok: true, backupCodes: plainCodes, user: clean(user) },
        {
          "Set-Cookie": `crm_session=${nextToken}${cookieFlags()}; Max-Age=43200`,
        },
      );
    }
    if (route === "/api/account/2fa/disable" && method === "POST") {
      if (!user.totp?.enabled) fail(400, "2FA is not enabled");
      if (
        typeof payload.currentPassword !== "string" ||
        !verify(payload.currentPassword, user.passwordHash)
      )
        fail(401, "Current password is incorrect");
      const rawCode = text(payload.code, 32);
      const secretBase32 = totp.decryptSecret(user.totp.secretEnc, SECRET);
      const check = totp.verifyTotp(
        secretBase32,
        rawCode,
        user.totp.lastUsedStep ?? -1,
      );
      const backupMatch = (user.totp.backupHashes || []).some((h) =>
        totp.verifyBackupCode(rawCode, h),
      );
      if (!check.ok && !backupMatch)
        fail(401, "Invalid authenticator or backup code");
      delete user.totp;
      delete user.totpPending;
      user.sessionVersion = (user.sessionVersion || 0) + 1;
      audit(db, user, "Disabled 2FA on account");
      await persist(db);
      const nextToken = sign({
        id: user.id,
        v: user.sessionVersion,
        nonce: crypto.randomUUID(),
        exp: Date.now() + 43200000,
      });
      return reply(
        200,
        { ok: true, user: clean(user) },
        {
          "Set-Cookie": `crm_session=${nextToken}${cookieFlags()}; Max-Age=43200`,
        },
      );
    }
    if (route === "/api/me") return reply(200, { user: clean(user) });
    if (route === "/api/account/smtp" && method === "POST") {
      const b = payload;
      const targetUser =
        user.role === "admin" && b.targetUserId
          ? db.users.find((u) => u.id === text(b.targetUserId, 80))
          : user;
      if (!targetUser) fail(404, "User not found");
      if (b.clear) {
        delete targetUser.smtpEmail;
        delete targetUser.smtpPassEnc;
        delete targetUser.smtpHost;
        delete targetUser.smtpPort;
        audit(db, user, "Cleared SMTP email settings for " + targetUser.name);
        await persist(db);
        return reply(200, { ok: true, user: clean(user) });
      }
      const smtpEmail = text(b.smtpEmail, 160).toLowerCase();
      const smtpHost = text(b.smtpHost || "smtp.gmail.com", 120);
      const smtpPort = Number(b.smtpPort || 465);
      const rawPass = typeof b.smtpPass === "string" ? b.smtpPass.trim() : "";
      const smtpPass = smtpHost.toLowerCase().includes("gmail")
        ? rawPass.replace(/\s+/g, "")
        : rawPass;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smtpEmail))
        fail(400, "Enter a valid sender email address");
      if (!smtpHost) fail(400, "SMTP host is required");
      if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535)
        fail(400, "Invalid SMTP port");
      const effectivePass =
        smtpPass ||
        (targetUser.smtpPassEnc
          ? decryptAdminPassword(targetUser.smtpPassEnc)
          : "");
      if (!effectivePass)
        fail(400, "App Password / SMTP password is required");
      if (b.verify !== false) {
        try {
          const t = nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpPort === 465,
            auth: { user: smtpEmail, pass: effectivePass },
            connectionTimeout: 10000,
            greetingTimeout: 10000,
          });
          await t.verify();
        } catch (err) {
          fail(
            400,
            "SMTP login failed: " +
              (err?.message ||
                "For Gmail/Workspace, use a 16-char Google App Password (not normal login password)."),
          );
        }
      }
      targetUser.smtpEmail = smtpEmail;
      targetUser.smtpHost = smtpHost;
      targetUser.smtpPort = smtpPort;
      if (smtpPass) targetUser.smtpPassEnc = encryptAdminPassword(smtpPass);
      audit(
        db,
        user,
        "Updated SMTP email settings for " + targetUser.name + " (" + smtpEmail + ")",
      );
      await persist(db);
      return reply(200, { ok: true, user: clean(user) });
    }
    if (route === "/api/workspace" && method === "GET") {
      const { config: siteCfg, changed: siteCfgChanged } = ensureWebsiteConfig(db);
      const { config: pushCfg, changed: pushCfgChanged } = ensurePushConfig(db);
      const tplSeeded = ensureMessageTemplates(db);
      if ((siteCfgChanged && user.role === "admin") || pushCfgChanged || tplSeeded) {
        try {
          await persist(db);
        } catch {}
      }
      return reply(200, {
        user: clean(user),
        stages,
        fieldConfig: resolvedFieldConfig(db),
        customFields: Array.isArray(db.customFields) ? db.customFields : [],
        messageTemplates: templatesForUser(db, user),
        wonConfig: resolvedWonConfig(db),
        wonCustomFields: {
          recruitment: Array.isArray(db.wonCustomFields?.recruitment)
            ? db.wonCustomFields.recruitment
            : [],
          bgv: Array.isArray(db.wonCustomFields?.bgv)
            ? db.wonCustomFields.bgv
            : [],
        },
        pushPublicKey: process.env.VAPID_PUBLIC_KEY || pushCfg.publicKey,
        websiteConfig:
          user.role === "admin"
            ? {
                webhookSecret:
                  process.env.WEBSITE_WEBHOOK_SECRET || siteCfg.webhookSecret,
                businessEmailOnly: siteCfg.businessEmailOnly !== false,
                websites: siteCfg.websites,
              }
            : {
                businessEmailOnly: siteCfg.businessEmailOnly !== false,
                websites: siteCfg.websites.map((w) => ({
                  id: w.id,
                  name: w.name,
                  domain: w.domain,
                  defaultService: w.defaultService,
                })),
              },
        users: db.users
          .filter((u) => user.role === "admin" || u.id === user.id)
          .map((u) => clean(u, user.role === "admin")),
        leads: db.leads
          .filter(
            (l) =>
              user.role === "admin" ||
              l.ownerId === user.id ||
              (!l.ownerId && (isWebsiteLead(l) || l.unclaimedPool)),
          )
          .map((l) => leadForUser(l, user)),
        audit: user.role === "admin" ? db.audit.slice(0, 200) : [],
        ...(user.role === "admin" ? { storage: storageStats(db) } : {}),
      });
    }
    if (route === "/api/website-config" && req.method === "PATCH") {
      if (user.role !== "admin") fail(403, "Administrator access required");
      const { config: siteCfg } = ensureWebsiteConfig(db);
      if (!Array.isArray(payload.websites) || !payload.websites.length)
        fail(400, "At least one website is required");
      if (payload.websites.length > 20)
        fail(400, "Maximum 20 websites supported");
      const nextSites = payload.websites.map((raw, idx) => {
        if (!raw || typeof raw !== "object")
          fail(400, "Invalid website entry");
        const name = text(raw.name, 80);
        if (!name) fail(400, "Website name is required");
        const id =
          text(raw.id, 60).replace(/[^a-zA-Z0-9_-]/g, "") ||
          `site_${idx + 1}`;
        const rawSvc = text(raw.defaultService || "", 40);
        const svc = rawSvc
          ? services.find((s) => s && s.toLowerCase() === rawSvc.toLowerCase()) ||
            fail(400, "Default service must be Recruitment or BGV")
          : "";
        const ownerId = text(raw.defaultOwnerId || "", 80);
        if (
          ownerId &&
          !db.users.some((u) => u.id === ownerId && u.active)
        )
          fail(400, "Choose an active default owner");
        return {
          id,
          name,
          domain: text(raw.domain || "", 140),
          defaultService: svc,
          defaultOwnerId: ownerId,
          active: raw.active !== false,
        };
      });
      siteCfg.websites = nextSites;
      if (payload.businessEmailOnly !== undefined) {
        if (typeof payload.businessEmailOnly !== "boolean")
          fail(400, "businessEmailOnly must be a boolean");
        siteCfg.businessEmailOnly = payload.businessEmailOnly;
      }
      audit(
        db,
        user,
        `Updated connected websites (${nextSites.map((s) => s.name).join(", ")})`,
      );
      await persist(db);
      return reply(200, {
        websiteConfig: {
          webhookSecret:
            process.env.WEBSITE_WEBHOOK_SECRET || siteCfg.webhookSecret,
          businessEmailOnly: siteCfg.businessEmailOnly !== false,
          websites: siteCfg.websites,
        },
      });
    }
    if (
      route === "/api/website-config/rotate-secret" &&
      req.method === "POST"
    ) {
      if (user.role !== "admin") fail(403, "Administrator access required");
      const { config: siteCfg } = ensureWebsiteConfig(db);
      siteCfg.webhookSecret = crypto.randomBytes(18).toString("base64url");
      audit(db, user, "Rotated website webhook secret token");
      await persist(db);
      return reply(200, {
        websiteConfig: {
          webhookSecret:
            process.env.WEBSITE_WEBHOOK_SECRET || siteCfg.webhookSecret,
          businessEmailOnly: siteCfg.businessEmailOnly !== false,
          websites: siteCfg.websites,
        },
      });
    }
    if (route === "/api/website-config/test" && req.method === "POST") {
      if (user.role !== "admin") fail(403, "Administrator access required");
      const { config: siteCfg } = ensureWebsiteConfig(db);
      const siteId = text(payload.siteId || "", 80);
      const website = matchWebsite(siteCfg, siteId);
      const parsed = {
        name: text(payload.name || "Test Website Lead", 140),
        company: text(payload.company || "Sample Client Pvt Ltd", 140),
        phone: text(payload.phone || "9876543210", 60),
        email: "hr@sampleclient.in",
        service: website.defaultService || "Recruitment",
        notes: `Test submission from ${website.name} webhook setup.`,
        websiteHint: website.id,
      };
      const lead = createWebsiteLead(db, website, parsed, user.name);
      try {
        await sendPushNotifications(db, lead);
      } catch {}
      await persist(db);
      return reply(201, { ok: true, lead: leadForUser(lead, user) });
    }
    if (route === "/api/push/subscribe" && req.method === "POST") {
      const sub = payload.subscription;
      if (
        !sub ||
        typeof sub !== "object" ||
        typeof sub.endpoint !== "string" ||
        !sub.endpoint.startsWith("https://") ||
        !sub.keys ||
        typeof sub.keys.p256dh !== "string" ||
        typeof sub.keys.auth !== "string"
      )
        fail(400, "Invalid push subscription");
      ensurePushConfig(db);
      const list = Array.isArray(user.pushSubscriptions)
        ? user.pushSubscriptions.filter((s) => s.endpoint !== sub.endpoint)
        : [];
      list.unshift({
        endpoint: text(sub.endpoint, 1000),
        keys: {
          p256dh: text(sub.keys.p256dh, 300),
          auth: text(sub.keys.auth, 300),
        },
        updatedAt: stamp(),
      });
      user.pushSubscriptions = list.slice(0, 5);
      await persist(db);
      return reply(200, { ok: true, count: user.pushSubscriptions.length });
    }
    if (route === "/api/push/unsubscribe" && req.method === "POST") {
      const endpoint = text(payload.endpoint || "", 1000);
      if (endpoint && Array.isArray(user.pushSubscriptions)) {
        user.pushSubscriptions = user.pushSubscriptions.filter(
          (s) => s.endpoint !== endpoint,
        );
        await persist(db);
      }
      return reply(200, { ok: true });
    }
    if (route === "/api/push/test" && req.method === "POST") {
      const hasSubs =
        Array.isArray(user.pushSubscriptions) && user.pushSubscriptions.length > 0;
      if (hasSubs) {
        const pruned = await sendPushNotifications(
          db,
          { id: "test-alert", ownerId: user.id },
          {
            title: "🔔 Orbit CRM Priority Alert Active",
            body: "Desktop alerts will pop up on top of all apps whenever a new website lead or follow-up arrives.",
            tag: "orbit-test-" + Date.now(),
            leadId: "",
            url: "/website-leads",
          },
          user,
        );
        if (pruned) await persist(db);
      }
      return reply(200, { ok: true, pushSent: hasSubs });
    }
    if (route === "/api/field-config" && req.method === "PATCH") {
      const perms = permissionsFor(user);
      if (user.role !== "admin" && !perms.createLeads && !perms.editLeads)
        fail(403, "Your administrator has disabled lead editing");
      db.fieldConfig ||= {};
      applyFieldConfigUpdates(db.fieldConfig, defaultFieldDefs, payload);
      audit(db, user, "Updated lead form field settings");
      await persist(db);
      return reply(200, { fieldConfig: resolvedFieldConfig(db) });
    }
    if (
      /^\/api\/won-config\/(recruitment|bgv)$/.test(route) &&
      req.method === "PATCH"
    ) {
      const perms = permissionsFor(user);
      if (user.role !== "admin" && !perms.createLeads && !perms.editLeads)
        fail(403, "Your administrator has disabled lead editing");
      const svc = route.split("/")[3];
      db.wonConfig ||= {};
      db.wonConfig[svc] ||= {};
      applyFieldConfigUpdates(db.wonConfig[svc], defaultWonDefs[svc], payload);
      audit(db, user, `Updated ${svc.toUpperCase()} Won form fields`);
      await persist(db);
      return reply(200, { wonConfig: resolvedWonConfig(db) });
    }
    if (
      /^\/api\/won-custom-fields\/(recruitment|bgv)$/.test(route) &&
      req.method === "POST"
    ) {
      const perms = permissionsFor(user);
      if (!perms.createLeads && !perms.editLeads)
        fail(403, "Your administrator has disabled lead editing");
      const svc = route.split("/")[3];
      const label = text(payload.label, 60);
      const type = payload.type || "text";
      const required = Boolean(payload.required);
      if (!label) fail(400, "Field name is required");
      if (!["text", "number", "date", "textarea"].includes(type))
        fail(400, "Invalid field type");
      db.wonCustomFields ||= { recruitment: [], bgv: [] };
      const list = (db.wonCustomFields[svc] ||= []);
      if (list.some((f) => f.label.toLowerCase() === label.toLowerCase()))
        fail(409, "A field with this name already exists");
      if (list.length >= 30) fail(400, "Maximum 30 custom fields reached");
      const fieldDef = {
        id: crypto.randomUUID(),
        label,
        type,
        required,
        hidden: false,
        createdBy: user.name,
        createdAt: stamp(),
      };
      list.push(fieldDef);
      audit(db, user, `Added ${svc.toUpperCase()} Won field ${label}`);
      await persist(db);
      return reply(201, {
        field: fieldDef,
        wonCustomFields: db.wonCustomFields,
      });
    }
    if (
      /^\/api\/won-custom-fields\/(recruitment|bgv)\/[^/]+$/.test(route) &&
      ["PATCH", "DELETE"].includes(req.method)
    ) {
      const [, , , svc, cfId] = route.split("/");
      db.wonCustomFields ||= { recruitment: [], bgv: [] };
      const list = (db.wonCustomFields[svc] ||= []);
      if (req.method === "DELETE") {
        if (user.role !== "admin") fail(403, "Administrator access required");
        const idx = list.findIndex((f) => f.id === cfId);
        if (idx === -1) fail(404, "Custom field not found");
        const [removed] = list.splice(idx, 1);
        for (const l of db.leads) {
          if (
            l.wonDetails?.customFields &&
            Object.hasOwn(l.wonDetails.customFields, cfId)
          )
            delete l.wonDetails.customFields[cfId];
        }
        audit(db, user, `Removed ${svc.toUpperCase()} Won field ${removed.label}`);
        await persist(db);
        return reply(200, { wonCustomFields: db.wonCustomFields });
      }
      const perms = permissionsFor(user);
      if (user.role !== "admin" && !perms.createLeads && !perms.editLeads)
        fail(403, "Your administrator has disabled lead editing");
      const cf = list.find((f) => f.id === cfId);
      if (!cf) fail(404, "Custom field not found");
      if (payload.label !== undefined) {
        const label = text(payload.label, 60);
        if (!label) fail(400, "Field name is required");
        if (
          list.some(
            (f) => f.id !== cfId && f.label.toLowerCase() === label.toLowerCase(),
          )
        )
          fail(409, "A field with this name already exists");
        cf.label = label;
      }
      if (payload.required !== undefined) {
        if (typeof payload.required !== "boolean")
          fail(400, "required must be a boolean");
        cf.required = payload.required;
      }
      if (payload.hidden !== undefined) {
        if (typeof payload.hidden !== "boolean")
          fail(400, "hidden must be a boolean");
        cf.hidden = payload.hidden;
        if (cf.hidden) cf.required = false;
      }
      audit(db, user, `Updated ${svc.toUpperCase()} Won field ${cf.label}`);
      await persist(db);
      return reply(200, { field: cf, wonCustomFields: db.wonCustomFields });
    }
    if (route === "/api/custom-fields" && req.method === "POST") {
      const perms = permissionsFor(user);
      if (!perms.createLeads && !perms.editLeads)
        fail(403, "Your administrator has disabled lead editing");
      const label = text(payload.label, 60);
      const type = payload.type || "text";
      const required = Boolean(payload.required);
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
        required,
        hidden: false,
        createdBy: user.name,
        createdAt: stamp(),
      };
      db.customFields.push(fieldDef);
      audit(db, user, "Added custom field " + label);
      await persist(db);
      return reply(201, { field: fieldDef, customFields: db.customFields });
    }
    if (/^\/api\/custom-fields\/[^/]+$/.test(route) && req.method === "PATCH") {
      const perms = permissionsFor(user);
      if (user.role !== "admin" && !perms.createLeads && !perms.editLeads)
        fail(403, "Your administrator has disabled lead editing");
      const id = route.split("/")[3];
      db.customFields ||= [];
      const cf = db.customFields.find((f) => f.id === id);
      if (!cf) fail(404, "Custom field not found");
      if (payload.label !== undefined) {
        const label = text(payload.label, 60);
        if (!label) fail(400, "Field name is required");
        if (
          db.customFields.some(
            (f) => f.id !== id && f.label.toLowerCase() === label.toLowerCase(),
          )
        )
          fail(409, "A field with this name already exists");
        cf.label = label;
      }
      if (payload.required !== undefined) {
        if (typeof payload.required !== "boolean")
          fail(400, "required must be a boolean");
        cf.required = payload.required;
      }
      if (payload.hidden !== undefined) {
        if (typeof payload.hidden !== "boolean")
          fail(400, "hidden must be a boolean");
        cf.hidden = payload.hidden;
        if (cf.hidden) cf.required = false;
      }
      audit(db, user, "Updated custom field " + cf.label);
      await persist(db);
      return reply(200, { field: cf, customFields: db.customFields });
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
    if (route === "/api/templates" && req.method === "POST") {
      ensureMessageTemplates(db);
      const title = text(payload.title, 60);
      const body = text(payload.body, 4000);
      const subject = text(payload.subject, 160);
      const htmlBody = typeof payload.htmlBody === "string" ? payload.htmlBody.slice(0, 20000) : "";
      const serviceFilter = ["BGV", "Recruitment"].includes(payload.serviceFilter)
        ? payload.serviceFilter
        : "";
      const attachments = Array.isArray(payload.attachments)
        ? payload.attachments
            .slice(0, 5)
            .filter((a) => a && typeof a.name === "string" && typeof a.url === "string" && a.url.startsWith("/docs/"))
            .map((a) => ({ name: text(a.name, 120), url: text(a.url, 200) }))
        : [];
      const channel = ["both", "whatsapp", "email"].includes(payload.channel)
        ? payload.channel
        : "both";
      if (!title) fail(400, "Template title is required");
      if (!body) fail(400, "Template message is required");
      if (db.messageTemplates.length >= 60)
        fail(400, "Maximum 60 templates reached");
      let ownerId = user.id;
      let ownerName = user.name;
      if (user.role === "admin" && payload.ownerId !== undefined) {
        const reqOwner = text(payload.ownerId, 80);
        if (!reqOwner) {
          ownerId = "";
          ownerName = "Team Default";
        } else {
          const targetUser = db.users.find((u) => u.id === reqOwner);
          if (!targetUser) fail(404, "Target user not found");
          ownerId = targetUser.id;
          ownerName = targetUser.name;
        }
      }
      const now = stamp();
      const tpl = {
        id: crypto.randomUUID(),
        title,
        channel,
        subject,
        body,
        ...(htmlBody ? { htmlBody } : {}),
        ...(serviceFilter ? { serviceFilter } : {}),
        ...(attachments.length ? { attachments } : {}),
        ownerId,
        ownerName,
        createdAt: now,
        updatedAt: now,
      };
      db.messageTemplates.push(tpl);
      audit(db, user, "Added message template " + title);
      await persist(db);
      return reply(201, { template: tpl, messageTemplates: templatesForUser(db, user) });
    }
    if (/^\/api\/templates\/[^/]+$/.test(route) && req.method === "PATCH") {
      ensureMessageTemplates(db);
      const id = route.split("/")[3];
      const tpl = db.messageTemplates.find((t) => t.id === id);
      if (!tpl) fail(404, "Template not found");
      if (user.role !== "admin" && tpl.ownerId !== user.id)
        fail(403, "You can only edit your own templates");
      if (payload.title !== undefined) {
        const title = text(payload.title, 60);
        if (!title) fail(400, "Template title is required");
        tpl.title = title;
      }
      if (payload.body !== undefined) {
        const body = text(payload.body, 4000);
        if (!body) fail(400, "Template message is required");
        tpl.body = body;
      }
      if (payload.htmlBody !== undefined) {
        tpl.htmlBody = typeof payload.htmlBody === "string" ? payload.htmlBody.slice(0, 20000) : "";
      }
      if (payload.serviceFilter !== undefined) {
        tpl.serviceFilter = ["BGV", "Recruitment"].includes(payload.serviceFilter)
          ? payload.serviceFilter
          : "";
      }
      if (payload.subject !== undefined) tpl.subject = text(payload.subject, 160);
      if (payload.channel !== undefined) {
        if (!["both", "whatsapp", "email"].includes(payload.channel))
          fail(400, "Invalid template channel");
        tpl.channel = payload.channel;
      }
      if (user.role === "admin" && payload.ownerId !== undefined) {
        const reqOwner = text(payload.ownerId, 80);
        if (!reqOwner) {
          tpl.ownerId = "";
          tpl.ownerName = "Team Default";
        } else {
          const targetUser = db.users.find((u) => u.id === reqOwner);
          if (!targetUser) fail(404, "Target user not found");
          tpl.ownerId = targetUser.id;
          tpl.ownerName = targetUser.name;
        }
      }
      tpl.updatedAt = stamp();
      audit(db, user, "Updated message template " + tpl.title);
      await persist(db);
      return reply(200, { template: tpl, messageTemplates: templatesForUser(db, user) });
    }
    if (/^\/api\/templates\/[^/]+$/.test(route) && req.method === "DELETE") {
      ensureMessageTemplates(db);
      const id = route.split("/")[3];
      const idx = db.messageTemplates.findIndex((t) => t.id === id);
      if (idx === -1) fail(404, "Template not found");
      const tpl = db.messageTemplates[idx];
      if (user.role !== "admin" && tpl.ownerId !== user.id)
        fail(403, "You can only delete your own templates");
      db.messageTemplates.splice(idx, 1);
      audit(db, user, "Removed message template " + tpl.title);
      await persist(db);
      return reply(200, { messageTemplates: templatesForUser(db, user) });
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
        adminPasswordEnc: encryptAdminPassword(b.password),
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
        next.adminPasswordEnc = encryptAdminPassword(b.password);
      }
      if (
        b.revokeSessions !== undefined &&
        typeof b.revokeSessions !== "boolean"
      )
        fail(400, "Invalid session action");
      if (b.reset2fa !== undefined && typeof b.reset2fa !== "boolean")
        fail(400, "Invalid 2FA reset option");
      const resetting2fa = Boolean(
        b.reset2fa && (target.totp || target.totpPending),
      );
      if (resetting2fa) {
        delete next.totp;
        delete next.totpPending;
      }
      const changed = Object.keys(next).filter(
        (k) => JSON.stringify(next[k]) !== JSON.stringify(target[k]),
      );
      if (!changed.length && !b.revokeSessions && !resetting2fa)
        fail(400, "No account changes supplied");
      const revoke =
        b.revokeSessions ||
        resetting2fa ||
        changed.some((k) =>
          ["passwordHash", "role", "active", "permissions", "email"].includes(
            k,
          ),
        );
      Object.assign(target, next);
      if (resetting2fa) {
        delete target.totp;
        delete target.totpPending;
      }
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
            .concat(resetting2fa ? ["reset 2FA"] : [])
            .concat(b.revokeSessions ? ["signed out all sessions"] : [])
            .join(", "),
      );
      await persist(db);
      return reply(200, {
        ok: true,
        user: clean(target, true),
        signInRequired: Boolean(revoke && target.id === user.id),
      });
    }
    if (/^\/api\/users\/[^/]+$/.test(route) && req.method === "DELETE") {
      if (user.role !== "admin") fail(403, "Administrator access required");
      const id = route.split("/")[3];
      const idx = db.users.findIndex((u) => u.id === id);
      if (idx === -1) fail(404, "User not found");
      const target = db.users[idx];
      if (target.id === user.id)
        fail(400, "You cannot delete your own administrator account");
      if (
        target.role === "admin" &&
        db.users.filter(
          (u) => u.role === "admin" && u.active && u.id !== target.id,
        ).length === 0
      )
        fail(400, "At least one active administrator account is required");
      const reassignTo = text(payload.reassignTo) || user.id;
      const recipient = db.users.find(
        (u) => u.id === reassignTo && u.id !== target.id && u.active,
      );
      if (!recipient)
        fail(400, "Choose an active teammate to reassign leads to");
      let reassignedLeads = 0;
      for (const l of db.leads) {
        if (l.ownerId === target.id) {
          l.ownerId = recipient.id;
          l.updatedAt = stamp(l.updatedAt);
          reassignedLeads++;
        }
      }
      db.users.splice(idx, 1);
      audit(
        db,
        user,
        `Deleted account ${target.name} (${target.email}); reassigned ${reassignedLeads} leads to ${recipient.name}`,
      );
      await persist(db);
      return reply(200, { ok: true, reassignedLeads });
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
      const seenIdentityKeys = new Set(
        db.leads
          .filter((l) => !l.archived)
          .flatMap(leadDuplicateKeys),
      );
      const { config: siteCfg } = ensureWebsiteConfig(db);
      const defaultSiteHint = text(b.websiteId || b.websiteName || "", 80);
      const defaultUnclaimed = Boolean(b.unclaimed);
      const bulkBatchId = crypto.randomUUID();
      const created = [];
      let skipped = 0;
      let skippedPersonal = 0;
      let cursorTime = stamp();
      for (const item of b.leads) {
        if (!item || typeof item !== "object" || Array.isArray(item))
          fail(400, "Each imported lead must be an object");
        const candidateEmail = text(item.email).toLowerCase();
        const candidatePhone = normPhone(item.phone);
        const candidateKeys = leadDuplicateKeys(item);
        const siteHint = text(
          item.websiteId || item.websiteName || defaultSiteHint,
          80,
        );
        const siteMatch = siteHint ? matchWebsite(siteCfg, siteHint) : null;
        if (
          siteMatch &&
          siteCfg.businessEmailOnly !== false &&
          !isBusinessWebsiteEmail(candidateEmail)
        ) {
          skippedPersonal++;
          continue;
        }
        if (
          candidateKeys.some((k) => seenIdentityKeys.has(k)) ||
          (skipDuplicates &&
            ((candidateEmail && seenEmails.has(candidateEmail)) ||
              (candidatePhone && seenPhones.has(candidatePhone))))
        ) {
          skipped++;
          continue;
        }
        const leadInput = { ...item };
        if (siteMatch) {
          leadInput.source = "Website";
          if (!leadInput.service && siteMatch.defaultService)
            leadInput.service = siteMatch.defaultService;
        }
        const lead = leadFields(
          leadInput,
          {
            id: crypto.randomUUID(),
            name: "",
            service: "",
            stage: "New",
            priority: "Medium",
            value: 0,
            ownerId:
              siteMatch && (defaultUnclaimed || !siteMatch.defaultOwnerId)
                ? ""
                : siteMatch?.defaultOwnerId || user.id,
            websiteId: siteMatch ? siteMatch.id : "",
            websiteName: siteMatch ? siteMatch.name : "",
            createdAt: cursorTime,
            activities: [],
            archived: false,
          },
          db,
          user,
        );
        cursorTime = stamp(cursorTime);
        lead.updatedAt = cursorTime;
        lead.bulkBatchId = bulkBatchId;
        lead.activities.unshift({
          id: crypto.randomUUID(),
          type: "created",
          text: "Imported via CSV",
          actor: user.name,
          time: cursorTime,
        });
        if (candidateEmail) seenEmails.add(candidateEmail);
        if (candidatePhone) seenPhones.add(candidatePhone);
        for (const k of candidateKeys) seenIdentityKeys.add(k);
        created.push(lead);
      }
      for (let i = created.length - 1; i >= 0; i--) db.leads.unshift(created[i]);
      if (created.length) {
        audit(db, user, `Imported ${created.length} leads via CSV`);
        const poolSample = created.find((l) => isWebsiteLead(l) || l.unclaimedPool);
        if (poolSample) {
          try {
            await sendPushNotifications(db, poolSample, {
              title: `🌐 Bulk Import: ${created.length} lead${created.length === 1 ? "" : "s"} added`,
              body: `${poolSample.websiteName ? poolSample.websiteName + " · " : ""}Click to open Website Leads`,
              tag: "bulk:" + bulkBatchId,
              leadId: "",
              url: "/website-leads",
            });
          } catch {}
        }
      }
      await persist(db);
      return reply(201, {
        created: created.length,
        skipped,
        skippedPersonal,
        leads: created.map((l) => leadForUser(l, user)),
      });
    }
    if (route === "/api/leads/bulk-action" && req.method === "POST") {
      const b = payload;
      const ids = Array.isArray(b.ids)
        ? [...new Set(b.ids.map((x) => text(x, 80)).filter(Boolean))]
        : [];
      if (!ids.length || ids.length > 200)
        fail(400, "Select between 1 and 200 leads");
      const action = text(b.action, 30);
      if (!["stage", "followUp", "unclaim", "delete"].includes(action))
        fail(400, "Invalid bulk action");
      if (action === "unclaim" && user.role !== "admin")
        fail(403, "Administrator access required to unclaim leads");
      if (action === "delete") requirePermission(user, "archiveLeads");
      if (action === "stage" || action === "followUp")
        requirePermission(user, "editLeads");
      let stageVal = "";
      if (action === "stage") {
        stageVal = text(b.stage, 40);
        if (!stages.includes(stageVal)) fail(400, "Invalid pipeline stage");
      }
      let followUpVal = "";
      if (action === "followUp" && b.followUpAt) {
        const d = new Date(b.followUpAt);
        if (Number.isNaN(d.getTime())) fail(400, "Invalid follow-up date");
        followUpVal = d.toISOString();
      }
      const idSet = new Set(ids);
      const targets = db.leads.filter((l) => idSet.has(l.id));
      for (const l of targets) {
        if (user.role !== "admin" && l.ownerId !== user.id)
          fail(403, "You do not have access to one or more selected leads");
      }
      let count = 0;
      const updated = [];
      if (action === "delete") {
        const before = db.leads.length;
        db.leads = db.leads.filter((l) => !idSet.has(l.id));
        count = before - db.leads.length;
      } else {
        for (const l of targets) {
          const at = stamp(l.updatedAt);
          if (action === "stage") {
            if (l.stage !== stageVal) {
              l.activities.unshift({
                id: crypto.randomUUID(),
                type: "stage",
                text: `Moved stage from ${l.stage} to ${stageVal} (bulk)`,
                actor: user.name,
                time: at,
              });
              l.stage = stageVal;
            }
          } else if (action === "followUp") {
            l.followUpAt = followUpVal;
            l.followUpReminderAt = "";
            l.activities.unshift({
              id: crypto.randomUUID(),
              type: "follow-up",
              text: followUpVal
                ? `Bulk scheduled follow-up for ${followUpVal}`
                : "Cleared follow-up (bulk)",
              actor: user.name,
              time: at,
            });
          } else if (action === "unclaim") {
            l.ownerId = "";
            l.unclaimedPool = true;
            l.claimedBy = "";
            l.claimedAt = "";
            l.activities.unshift({
              id: crypto.randomUUID(),
              type: "note",
              text: `Returned to Unclaimed Pool by ${user.name} (bulk)`,
              actor: user.name,
              time: at,
            });
          }
          l.updatedAt = at;
          updated.push(leadForUser(l, user));
          count++;
        }
      }
      audit(db, user, `Bulk ${action} on ${count} lead(s)`);
      await persist(db);
      return reply(200, { ok: true, count, action, leads: updated });
    }
    if (/^\/api\/leads\/[^/]+\/(send-email|draft-email)$/.test(route) && req.method === "POST") {
      const isDraft = route.endsWith("/draft-email");
      const id = route.split("/")[3];
      const lead = db.leads.find((l) => l.id === id);
      if (!lead || (user.role !== "admin" && lead.ownerId !== user.id))
        fail(404, "Lead not found");
      const b = payload;
      const to = text(b.to || lead.email, 160);
      const subject = text(b.subject, 200);
      const body = text(b.body, 8000);
      const htmlBody = typeof b.htmlBody === "string" ? b.htmlBody.slice(0, 20000) : "";
      const templateTitle = text(b.templateTitle || "Email", 80);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))
        fail(400, "Enter a valid recipient email address");
      if (!subject) fail(400, "Email subject is required");
      if (!body) fail(400, "Email message is required");

      const smtpUser = user.smtpEmail || process.env.SMTP_USER || "";
      const smtpPass =
        (user.smtpPassEnc ? decryptAdminPassword(user.smtpPassEnc) : "") ||
        process.env.SMTP_PASS ||
        "";
      const smtpHost = user.smtpHost || process.env.SMTP_HOST || "smtp.gmail.com";
      const smtpPort = Number(user.smtpPort || process.env.SMTP_PORT || 465);
      if (!smtpUser || !smtpPass)
        fail(
          400,
          "Direct Email (SMTP) is not set up yet. Click '⚙ Setup Direct Send' to add your email & App Password.",
        );

      const docsDir = path.join(__dirname, "public", "docs");
      const rawAtts = Array.isArray(b.attachments) ? b.attachments : [];
      const attachments = [];
      for (const a of rawAtts.slice(0, 5)) {
        const url = String(a?.url || "");
        if (!url.startsWith("/docs/")) continue;
        const base = path.basename(url);
        const full = path.join(docsDir, base);
        if (fs.existsSync(full)) {
          attachments.push({
            filename: text(a?.name || base, 120),
            path: full,
          });
        }
      }

      const brandLabel =
        lead.service === "BGV" || smtpUser.includes("orbitverify")
          ? "Orbit Verify"
          : "OrbiTouch HR";
      const mailPayload = {
        from: `"${user.name} – ${brandLabel}" <${smtpUser}>`,
        to,
        subject,
        text: body,
        ...(htmlBody ? { html: htmlBody } : {}),
        ...(attachments.length ? { attachments } : {}),
      };

      let info;
      if (isDraft) {
        try {
          const escHtml = (s) =>
            String(s || "")
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;");
          const draftHtml =
            htmlBody ||
            `<div style="font-family:Arial,Helvetica,sans-serif;white-space:pre-wrap;line-height:1.5;">${escHtml(body)}</div>`;
          const compiler = nodemailer.createTransport({
            streamTransport: true,
            buffer: true,
            newline: "windows",
          });
          const compiled = await compiler.sendMail({
            from: mailPayload.from,
            to,
            subject,
            html: draftHtml,
            textEncoding: "base64",
            ...(attachments.length ? { attachments } : {}),
          });
          info = await appendImapDraft({
            smtpHost,
            user: smtpUser,
            pass: smtpPass,
            rawMessage: compiled.message,
          });
        } catch (err) {
          fail(
            400,
            "Could not create Gmail Draft: " +
              (err?.message || "Ensure IMAP is enabled in Gmail Settings → Forwarding and POP/IMAP."),
          );
        }
      } else {
        const transporter = nodemailer.createTransport({
          host: smtpHost,
          port: smtpPort,
          secure: smtpPort === 465,
          auth: { user: smtpUser, pass: smtpPass },
        });
        try {
          info = await transporter.sendMail(mailPayload);
        } catch (err) {
          fail(
            400,
            "Could not send email: " + (err?.message || "Check SMTP host/App Password"),
          );
        }
      }

      const at = stamp(lead.updatedAt);
      if (!lead.email) lead.email = to;
      lead.updatedAt = at;
      lead.activities.unshift({
        id: crypto.randomUUID(),
        type: "email",
        text: `${isDraft ? "Saved Gmail Draft" : "Sent Email"} (${templateTitle} → ${to}${attachments.length ? `, ${attachments.length} PDFs attached` : ""})`,
        actor: user.name,
        time: at,
      });
      audit(
        db,
        user,
        `${isDraft ? "Created Gmail draft for" : "Sent email to"} ${to} (${lead.name || lead.company || "lead"})`,
        id,
      );
      await persist(db);
      return reply(200, {
        ok: true,
        drafted: isDraft,
        draftsBox: info?.draftsBox || "",
        messageId: info?.messageId || "",
        lead: leadForUser(lead, user),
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
      if (findExactDuplicateLead(db, lead))
        fail(
          409,
          "Duplicate lead: a lead with the same name, email, and phone already exists",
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
      const labelName = lead.name || lead.company || lead.email || "lead";
      audit(db, user, "Created " + labelName, lead.id);
      if (lead.ownerId && lead.ownerId !== user.id) {
        const assignee = db.users.find((u) => u.active && u.id === lead.ownerId);
        if (assignee) {
          try {
            await sendPushNotifications(
              db,
              lead,
              {
                title: `📌 New Lead Assigned: ${lead.name || lead.company || "Lead"}`,
                body: `${user.name} assigned a lead to you${lead.followUpAt ? " · Follow-up scheduled" : ""}`,
                tag: "assign:" + lead.id,
                leadId: lead.id,
                url: "/leads",
              },
              assignee,
            );
          } catch {}
        }
      }
      await persist(db);
      return reply(201, { lead: leadForUser(lead, user) });
    }
    if (route.startsWith("/api/leads/")) {
      const id = route.split("/")[3],
        index = db.leads.findIndex((l) => l.id === id);
      let lead = db.leads[index];
      if (!lead) fail(404, "Lead not found");
      if (route.endsWith("/claim") && req.method === "POST") {
        if (!isWebsiteLead(lead) && !lead.unclaimedPool)
          fail(400, "Only pool/website leads can be claimed");
        if (lead.ownerId) {
          if (lead.ownerId === user.id)
            return reply(200, {
              ok: true,
              alreadyYours: true,
              lead: leadForUser(lead, user),
            });
          const ownerUser = db.users.find((u) => u.id === lead.ownerId);
          fail(
            409,
            "Already claimed by " + (ownerUser ? ownerUser.name : "another recruiter"),
          );
        }
        const claimTime = stamp(lead.updatedAt);
        lead.ownerId = user.id;
        lead.unclaimedPool = false;
        lead.claimedAt = claimTime;
        lead.updatedAt = claimTime;
        lead.activities.unshift({
          id: crypto.randomUUID(),
          type: "note",
          text: `Claimed lead (${lead.websiteName || lead.source || "Pool"})`,
          by: user.name,
          at: claimTime,
        });
        audit(db, user, "Claimed lead: " + (lead.name || "lead"), lead.id);
        await persist(db);
        return reply(200, { ok: true, lead: leadForUser(lead, user) });
      }
      if (route.endsWith("/unclaim") && req.method === "POST") {
        if (user.role !== "admin") fail(403, "Administrator access required");
        const prevOwner = db.users.find((u) => u.id === lead.ownerId);
        const unclaimTime = stamp(lead.updatedAt);
        lead.ownerId = "";
        lead.claimedAt = "";
        lead.unclaimedPool = true;
        lead.updatedAt = unclaimTime;
        lead.activities.unshift({
          id: crypto.randomUUID(),
          type: "note",
          text: prevOwner
            ? `Unclaimed from ${prevOwner.name} — returned to pool`
            : "Returned lead to unclaimed pool",
          by: user.name,
          at: unclaimTime,
        });
        audit(
          db,
          user,
          `Unclaimed lead ${lead.name || "lead"}${prevOwner ? " from " + prevOwner.name : ""}`,
          lead.id,
        );
        try {
          await sendPushNotifications(db, lead, {
            title: `🔓 Lead Available: ${lead.name || lead.company || "Lead"}`,
            body: `${user.name} returned this lead to the unclaimed pool`,
            tag: "unclaim:" + lead.id,
            leadId: lead.id,
            url: isWebsiteLead(lead) ? "/website-leads" : "/leads",
          });
        } catch {}
        await persist(db);
        return reply(200, { ok: true, lead: leadForUser(lead, user) });
      }
      if (user.role !== "admin" && lead.ownerId !== user.id)
        fail(403, "This lead belongs to another owner");
      if (route.endsWith("/won") && req.method === "PATCH") {
        requirePermission(user, "editLeads");
        const b = payload;
        if (b.updatedAt !== undefined && b.updatedAt !== lead.updatedAt)
          fail(409, "This lead changed. Refresh and try again.");
        const rawSvc = text(b.service || lead.service || "Recruitment", 40);
        const svc =
          /^bgv$/i.test(rawSvc)
            ? "BGV"
            : /^recruitment$/i.test(rawSvc)
              ? "Recruitment"
              : "";
        if (!svc) fail(400, "Service must be Recruitment or BGV");
        const svcKey = svc.toLowerCase();
        const cfgList = resolvedWonConfig(db)[svcKey];
        const cfgByKey = Object.fromEntries(cfgList.map((f) => [f.key, f]));
        const prev =
          lead.wonDetails && lead.wonDetails.service === svc
            ? lead.wonDetails
            : {};

        const dealPercent =
          b.dealPercent !== undefined
            ? text(b.dealPercent, 40)
            : text(prev.dealPercent || "", 40);
        if (dealPercent) {
          const numPct = Number(String(dealPercent).replace(/%$/, ""));
          if (!Number.isFinite(numPct) || numPct < 0 || numPct > 100)
            fail(
              400,
              `${cfgByKey.dealPercent?.label || "Deal percentage"} must be between 0 and 100`,
            );
        }
        if (
          cfgByKey.dealPercent?.required &&
          !cfgByKey.dealPercent?.hidden &&
          !dealPercent
        )
          fail(400, `${cfgByKey.dealPercent.label} is required`);

        let nextWon = {
          service: svc,
          dealPercent,
          customFields: validateCustomValues(
            db.wonCustomFields?.[svcKey] || [],
            b.customFields,
            prev.customFields,
          ),
          updatedAt: stamp(),
        };

        if (svc === "Recruitment") {
          const replacementPeriod =
            b.replacementPeriod !== undefined
              ? text(b.replacementPeriod, 80)
              : text(prev.replacementPeriod || "", 80);
          const assignedManager =
            b.assignedManager !== undefined
              ? text(b.assignedManager, 120)
              : text(prev.assignedManager || "", 120);
          const workingStartDate =
            b.workingStartDate !== undefined
              ? text(b.workingStartDate, 40)
              : text(prev.workingStartDate || "", 40);
          if (workingStartDate && !Number.isFinite(Date.parse(workingStartDate)))
            fail(400, "Invalid working start date");

          let resume = b.clearResume ? null : prev.resume || null;
          if (b.resume !== undefined && b.resume !== null) {
            if (typeof b.resume !== "object" || Array.isArray(b.resume))
              fail(400, "Invalid resume attachment");
            const rName = text(b.resume.name, 160);
            const rDataUrl = String(b.resume.dataUrl || "");
            const validDataUrl =
              /^data:(application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|text\/plain|image\/png|image\/jpeg);base64,[A-Za-z0-9+/=]+$/.test(
                rDataUrl,
              );
            if (!rName || !validDataUrl)
              fail(
                400,
                "Resume must be a PDF, Word doc, text, PNG, or JPG file",
              );
            const approxBytes = Math.ceil((rDataUrl.length * 3) / 4);
            if (approxBytes > 2200000)
              fail(400, "Resume file must be 2 MB or smaller");
            resume = {
              name: rName,
              mimeType: text(b.resume.mimeType, 120),
              size: Number(b.resume.size || approxBytes),
              dataUrl: rDataUrl,
            };
          }
          for (const [k, v] of [
            ["resume", resume],
            ["replacementPeriod", replacementPeriod],
            ["assignedManager", assignedManager],
            ["workingStartDate", workingStartDate],
          ]) {
            if (cfgByKey[k]?.required && !cfgByKey[k]?.hidden && !v)
              fail(400, `${cfgByKey[k].label} is required`);
          }
          nextWon = {
            ...nextWon,
            resume,
            replacementPeriod,
            assignedManager,
            workingStartDate,
          };
        } else {
          const checksIn = Array.isArray(b.checks)
            ? b.checks
            : Array.isArray(prev.checks)
              ? prev.checks
              : [];
          const checks = [];
          let checksTotal = 0;
          for (const c of checksIn) {
            if (!c || typeof c !== "object") continue;
            const name = text(c.name, 80);
            if (!name) continue;
            const selected = Boolean(c.selected);
            const rawPrice =
              c.price === "" || c.price === null || c.price === undefined
                ? 0
                : Number(c.price);
            if (!Number.isFinite(rawPrice) || rawPrice < 0 || rawPrice > 1e8)
              fail(400, `Invalid price for ${name}`);
            const price = Math.round(rawPrice * 100) / 100;
            if (selected) checksTotal += price;
            checks.push({ name, selected, price });
          }
          checksTotal = Math.round(checksTotal * 100) / 100;
          if (
            cfgByKey.checks?.required &&
            !cfgByKey.checks?.hidden &&
            !checks.some((c) => c.selected)
          )
            fail(400, "Select at least one BGV check");
          nextWon = { ...nextWon, checks, checksTotal };
        }

        lead.service = svc;
        lead.stage = "Won";
        if (!lead.closedAt) lead.closedAt = stamp();
        lead.wonDetails = nextWon;
        const summaryNote =
          svc === "BGV"
            ? `Saved BGV Won handover (${nextWon.checks.filter((c) => c.selected).length} checks · ₹${nextWon.checksTotal}${dealPercent ? ` · ${dealPercent}%` : ""})`
            : `Saved Recruitment Won handover (${dealPercent ? dealPercent + "%" : "Won"}${nextWon.assignedManager ? " · Mgr: " + nextWon.assignedManager : ""})`;
        lead.activities.unshift({
          id: crypto.randomUUID(),
          type: "note",
          text: summaryNote,
          actor: user.name,
          time: stamp(),
        });
        const labelName = lead.name || lead.company || lead.email || "lead";
        audit(db, user, "Updated Won details for " + labelName, id);
      } else if (route.endsWith("/activities") && req.method === "POST") {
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
          lead.followUpReminders = [];
        }
        const labelName = lead.name || lead.company || lead.email || "lead";
        audit(db, user, "Logged " + b.type + " on " + labelName, id);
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
        const labelName = lead.name || lead.company || lead.email || "lead";
        audit(db, user, "Updated " + labelName, id);
        if (lead.ownerId && lead.ownerId !== user.id) {
          const reassigned = lead.ownerId !== previous.ownerId;
          const followUpChanged =
            Boolean(lead.followUpAt) && lead.followUpAt !== previous.followUpAt;
          if (reassigned || followUpChanged) {
            const assignee = db.users.find((u) => u.active && u.id === lead.ownerId);
            if (assignee) {
              try {
                await sendPushNotifications(
                  db,
                  lead,
                  {
                    title: reassigned
                      ? `📌 Lead Assigned: ${labelName}`
                      : `⏰ Follow-up Scheduled: ${labelName}`,
                    body: reassigned
                      ? `${user.name} assigned ${labelName} to you`
                      : `${user.name} set a follow-up for ${labelName}`,
                    tag: (reassigned ? "assign:" : "fu:") + lead.id,
                    leadId: lead.id,
                    url: reassigned ? "/leads" : "/follow-ups",
                  },
                  assignee,
                );
              } catch {}
            }
          }
        }
      } else if (req.method === "DELETE") {
        requirePermission(user, "archiveLeads");
        if (
          payload?.updatedAt !== undefined &&
          payload.updatedAt !== lead.updatedAt
        )
          fail(409, "This lead changed. Refresh and try again.");
        db.leads.splice(index, 1);
        const labelName = lead.name || lead.company || lead.email || "lead";
        audit(db, user, "Deleted lead " + labelName, id);
        await persist(db);
        return reply(200, { ok: true, id });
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
