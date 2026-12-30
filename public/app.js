const $ = (s) => document.querySelector(s),
  app = $("#app"),
  modal = $("#modal");
let state = {
    leads: [],
    users: [],
    stages: [],
    audit: [],
    fieldConfig: [],
    customFields: [],
    messageTemplates: [],
    wonConfig: null,
    wonCustomFields: { recruitment: [], bgv: [] },
    websiteConfig: { webhookSecret: "", websites: [] },
  },
  page = CRM_ROUTES.pageFor(location.pathname) || "Overview",
  query = "",
  stageFilter = "",
  serviceFilter = "",
  websiteFilter = "",
  websiteSetupOpen = false,
  hideUnclaimed = false,
  priorityFilter = "",
  ownerFilter = "",
  sortBy = "updated",
  leadPage = 1,
  archived = false,
  pipelineQuery = "",
  pipelineOwner = "",
  followUpScope = "all",
  followUpUrgency = "all",
  selectedLeadIds = new Set();
const isWebsiteLead = (l) =>
  Boolean(l && (l.source === "Website" || l.websiteName || l.websiteId));
const isPoolLead = (l) => isWebsiteLead(l) || Boolean(l?.unclaimedPool);
const PAGE_SIZE = 50;
let sessionEpoch = 0,
  refreshVersion = 0,
  notifOpen = false,
  notifInterval = null,
  pollInterval = null,
  swRegistration = null,
  swMessageBound = false,
  pushBannerDismissed = false,
  pendingOpenLeadId = new URLSearchParams(location.search).get("openLead") || "";
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}
async function ensureServiceWorkerAndPush() {
  if (!("serviceWorker" in navigator) || !state.user) return;
  try {
    swRegistration =
      swRegistration || (await navigator.serviceWorker.register("/sw.js"));
    if (!swMessageBound) {
      swMessageBound = true;
      navigator.serviceWorker.addEventListener("message", (ev) => {
        if (ev.data?.type === "OPEN_LEAD" && ev.data.leadId && state.user) {
          claimAndOpenLead(ev.data.leadId);
        } else if (ev.data?.type === "OPEN_PAGE" && ev.data.url && state.user) {
          const targetPage = CRM_ROUTES.pageFor(ev.data.url);
          if (targetPage) navigate(targetPage);
        }
      });
    }
    if (
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      "PushManager" in window &&
      state.pushPublicKey
    ) {
      const reg = await navigator.serviceWorker.ready;
      swRegistration = reg;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(state.pushPublicKey),
        });
      }
      if (sub) {
        const subJson = sub.toJSON();
        const sigKey = "orbit_push_ep_" + state.user.id;
        if (sessionStorage.getItem(sigKey) !== subJson.endpoint) {
          await api("/push/subscribe", "POST", { subscription: subJson });
          sessionStorage.setItem(sigKey, subJson.endpoint);
        }
      }
    }
  } catch {}
}
async function showDesktopAlert(title, body, tag, leadId = "", url = "/website-leads") {
  if (typeof Notification === "undefined" || Notification.permission !== "granted")
    return;
  const opts = {
    body,
    tag,
    icon: "/favicon.svg",
    badge: "/favicon.svg",
    requireInteraction: true,
    renotify: true,
    data: { leadId, url: url || "/website-leads" },
  };
  try {
    if (swRegistration || ("serviceWorker" in navigator && navigator.serviceWorker.controller)) {
      const reg = swRegistration || (await navigator.serviceWorker.ready);
      await reg.showNotification(title, opts);
      return;
    }
  } catch {}
  try {
    const n = new Notification(title, opts);
    n.onclick = () => {
      window.focus();
      if (leadId) claimAndOpenLead(leadId);
      n.close();
    };
  } catch {}
}
const isAdmin = () => state.user?.role === "admin";
const DEFAULT_FIELDS = [
  { key: "name", label: "Contact person", required: false, hidden: false },
  { key: "company", label: "Company", required: false, hidden: false },
  { key: "service", label: "Service", required: false, hidden: false },
  { key: "email", label: "Email", required: false, hidden: false },
  { key: "phone", label: "Phone", required: false, hidden: false },
  { key: "value", label: "Deal value (INR)", required: false, hidden: false, adminOnly: true },
  { key: "source", label: "Source", required: false, hidden: false },
  { key: "stage", label: "Stage", required: false, hidden: false },
  { key: "priority", label: "Priority", required: false, hidden: false },
  { key: "ownerId", label: "Owner", required: false, hidden: false, adminOnly: true },
  { key: "createdAt", label: "Lead created (optional, your local time)", required: false, hidden: false },
  { key: "followUpAt", label: "Next follow-up (your local time)", required: false, hidden: false },
  { key: "expectedCloseAt", label: "Target close date", required: false, hidden: false },
  { key: "tags", label: "Tags (comma separated)", required: false, hidden: false },
  { key: "lostReason", label: "Lost reason (if Lost)", required: false, hidden: false },
  { key: "notes", label: "Notes", required: false, hidden: false },
];
const fieldCfg = (key) =>
  (state.fieldConfig && state.fieldConfig.length
    ? state.fieldConfig
    : DEFAULT_FIELDS
  ).find((f) => f.key === key) || {
    key,
    label: key,
    required: false,
    hidden: false,
  };
const fieldLabel = (key) => fieldCfg(key).label;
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
const DEFAULT_WON_DEFS = {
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
const wonCfg = (svc, key) => {
  const k = svc === "BGV" ? "bgv" : "recruitment";
  const list = state.wonConfig?.[k]?.length
    ? state.wonConfig[k]
    : DEFAULT_WON_DEFS[k];
  return (
    list.find((f) => f.key === key) || {
      key,
      label: key,
      required: false,
      hidden: false,
    }
  );
};
function downloadResumeFile(resume) {
  if (!resume?.dataUrl) return;
  try {
    const [hdr, b64] = String(resume.dataUrl).split(",");
    const mime = hdr.match(/data:([^;]+)/)?.[1] || "application/octet-stream";
    const bin = atob(b64 || "");
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const a = document.createElement("a");
    a.href = url;
    a.download = resume.name || "resume";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    toast("Could not open attached resume");
  }
}
const leadTitle = (l) =>
  String(l?.name || l?.company || l?.email || l?.phone || "Unnamed lead");

const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const money = (v) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(v || 0);
const date = (v) =>
  v && Number.isFinite(Date.parse(v))
    ? new Intl.DateTimeFormat("en-IN", {
        day: "numeric",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(v))
    : "Not scheduled";
const formatBytes = (bytes) => {
  const b = Number(bytes || 0);
  if (b < 1024) return b + " B";
  if (b < 1048576) return (b / 1024).toFixed(1) + " KB";
  if (b < 1073741824) return (b / 1048576).toFixed(2) + " MB";
  return (b / 1073741824).toFixed(2) + " GB";
};
function storageMeta(s) {
  if (!s) return null;
  const used = Number(s.storedBytes ?? s.approxBytes ?? 0);
  const limit = Number(s.limitBytes || 0);
  const hasLimit = limit > 0;
  const rawPct = hasLimit ? (used / limit) * 100 : 0;
  const pct = hasLimit ? Math.min(100, Number(rawPct.toFixed(2))) : 0;
  const pctLabel = !hasLimit
    ? "Disk-backed"
    : used > 0 && rawPct < 0.01
      ? "< 0.01% full"
      : `${pct}% full`;
  const barValue = hasLimit ? (used > 0 ? Math.max(1, pct) : 0) : 0;
  const status = s.status || "ok";
  const statusLabel =
    status === "full"
      ? "Storage full"
      : status === "critical"
        ? "Almost full"
        : status === "warning"
          ? "Filling up"
          : "Healthy";
  const b = s.breakdown || {};
  const avgLeadBytes =
    b.leadsCount > 0 ? Math.round(b.leadsBytes / b.leadsCount) : 700;
  const estRemainingLeads =
    hasLimit && s.remainingBytes != null
      ? Math.floor(s.remainingBytes / Math.max(avgLeadBytes, 200))
      : null;
  return {
    used,
    limit,
    hasLimit,
    pct,
    pctLabel,
    barValue,
    status,
    statusLabel,
    b,
    avgLeadBytes,
    estRemainingLeads,
  };
}
function openStorageModal() {
  const s = state.storage;
  const meta = storageMeta(s);
  if (!s || !meta) return;
  const rows = [
    ["Leads", meta.b.leadsCount ?? state.leads.length, meta.b.leadsBytes ?? 0],
    ["Activity logs", meta.b.auditCount ?? state.audit.length, meta.b.auditBytes ?? 0],
    ["Team accounts", meta.b.usersCount ?? state.users.length, meta.b.usersBytes ?? 0],
    [
      "Custom fields",
      meta.b.customFieldsCount ?? (state.customFields || []).length,
      meta.b.customFieldsBytes ?? 0,
    ],
  ];
  show(
    `<div class="modalhead"><div><div class="eyebrow">WORKSPACE CAPACITY</div><h2>Database storage</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><div class="storage-summary"><div class="storage-top"><div><strong>${esc(formatBytes(meta.used))} used</strong>${meta.hasLimit ? ` <span class="sub">of ${esc(formatBytes(meta.limit))} (${esc(meta.pctLabel)})</span>` : ""}</div><span class="pill storage-pill storage-${esc(meta.status)}">${esc(meta.statusLabel)}</span></div>${meta.hasLimit ? `<progress class="storage-progress storage-${esc(meta.status)}" value="${meta.barValue}" max="100" aria-label="Database storage used"></progress>` : ""}<div class="storage-meta-row sub small"><span>Engine: <strong>${esc(String(s.backend || "").toUpperCase())}</strong> · ${esc(s.limitLabel || "")}</span>${meta.hasLimit ? `<span>Free left: <strong>${esc(formatBytes(s.remainingBytes))}</strong></span>` : ""}</div></div><div class="sectiongap"><h2>What is using storage</h2><div class="tablewrap"><table><thead><tr><th>Section</th><th>Records</th><th>Size used</th></tr></thead><tbody>${rows.map(([label, count, bytes]) => `<tr><td>${esc(label)}</td><td>${count}</td><td>${esc(formatBytes(bytes))}</td></tr>`).join("")}</tbody></table></div>${meta.estRemainingLeads !== null ? `<p class="sub small sectiongap">At current average size (~${meta.avgLeadBytes} B per lead), roughly <strong>${new Intl.NumberFormat("en-IN").format(meta.estRemainingLeads)}</strong> more leads can fit in remaining free space.</p>` : ""}</div></div>`,
  );
}
const initials = (n) =>
  esc(
    String(n || "?")
      .split(" ")
      .map((x) => x[0])
      .slice(0, 2)
      .join("")
      .toUpperCase(),
  );
const owner = (id) =>
  id ? state.users.find((u) => u.id === id)?.name || "Unassigned" : "Unclaimed (Pool)";
function claimAndOpenLead(id) {
  openLead(id);
}
const active = () => state.leads.filter((l) => !l.archived);
const overdue = (l) => l.followUpAt && new Date(l.followUpAt) < new Date();
const isDueToday = (l) => {
  if (!l.followUpAt || overdue(l)) return false;
  const d = new Date(l.followUpAt);
  const now = new Date();
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
};
const pending = () =>
  active()
    .filter((l) => l.followUpAt && !["Won", "Lost"].includes(l.stage))
    .sort((a, b) => a.followUpAt.localeCompare(b.followUpAt));
const normPhone = (p) => {
  const d = String(p || "").replace(/\D/g, "");
  return d.length >= 7 ? d.slice(-10) : d;
};
const telHref = (phone) => {
  const clean = String(phone || "").replace(/[^\d+]/g, "");
  return clean.length >= 7 ? "tel:" + clean : "";
};
const waHref = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length < 7) return "";
  const full = digits.length === 10 ? "91" + digits : digits;
  return "https://wa.me/" + full;
};

function toast(message) {
  $("#toast").textContent = message;
  $("#toast").classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $("#toast").classList.remove("show"), 4000);
}
function readNotifSet(prefix) {
  try {
    const raw = localStorage.getItem(`${prefix}_${state.user?.id || "anon"}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}
function writeNotifSet(prefix, set) {
  try {
    localStorage.setItem(
      `${prefix}_${state.user?.id || "anon"}`,
      JSON.stringify([...set].slice(-400)),
    );
  } catch {}
}
const notifSoundEnabled = () => {
  try {
    return localStorage.getItem("orbit_notif_sound") !== "off";
  } catch {
    return true;
  }
};
function playNotifChime() {
  if (!notifSoundEnabled()) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    [587.33, 880].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.12);
      gain.gain.setValueAtTime(0.001, now + idx * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.12 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.12 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.12);
      osc.stop(now + idx * 0.12 + 0.3);
    });
    setTimeout(() => ctx.close().catch(() => {}), 800);
  } catch {}
}
function formatReminderOffset(mins) {
  const m = Number(mins) || 0;
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440}d`;
  if (m >= 60 && m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}
function notifItems() {
  if (!state.user)
    return {
      due: [],
      soon: [],
      urgent: [],
      later: [],
      websiteAlerts: [],
      unreadCount: 0,
      all: [],
    };
  const now = Date.now(),
    webCutoff = now - 7 * 86400000,
    ack = readNotifSet("orbit_notif_ack"),
    items = [];
  for (const l of pending()) {
    const t = Date.parse(l.followUpAt);
    if (!Number.isFinite(t)) continue;
    const reminders =
      Array.isArray(l.followUpReminders) && l.followUpReminders.length
        ? l.followUpReminders
        : [15];
    let bucket = null,
      statusText = "",
      key = "";
    if (t <= now) {
      bucket = "due";
      statusText = now - t < 15 * 60000 ? "Due now" : "Overdue";
      key = `${l.id}:${l.followUpAt}:due`;
    } else {
      const triggered = reminders
        .filter((m) => t - Number(m) * 60000 <= now)
        .sort((a, b) => a - b);
      if (triggered.length) {
        bucket = "soon";
        const minsLeft = Math.max(1, Math.ceil((t - now) / 60000));
        statusText = `In ${formatReminderOffset(minsLeft)}`;
        key = `${l.id}:${l.followUpAt}:rem:${triggered[0]}`;
      } else if (isDueToday(l)) {
        bucket = "today";
        statusText = "Later today";
        key = `${l.id}:${l.followUpAt}:today`;
      }
    }
    if (!bucket) continue;
    items.push({
      kind: "followup",
      lead: l,
      leadId: l.id,
      timeMs: t,
      bucket,
      urgent: bucket === "due" || bucket === "soon",
      unread: (bucket === "due" || bucket === "soon") && !ack.has(key),
      statusText,
      key,
    });
  }
  const rawWebLeads = state.leads.filter((l) => !l.archived && isWebsiteLead(l));
  const bulkGroups = new Map();
  const websiteAlerts = [];
  for (const l of rawWebLeads) {
    if (l.bulkBatchId) {
      const t = Date.parse(l.updatedAt || l.createdAt) || 0;
      if (t < webCutoff) continue;
      const existing = bulkGroups.get(l.bulkBatchId);
      if (existing) {
        existing.bulkCount++;
        if (t > existing.timeMs) existing.timeMs = t;
      } else {
        bulkGroups.set(l.bulkBatchId, {
          kind: "website",
          lead: l,
          leadId: l.id,
          timeMs: t,
          websiteName: l.websiteName || "Website",
          statusText: l.websiteName || "Website",
          bulkCount: 1,
          bulkBatchId: l.bulkBatchId,
          key: "web-bulk:" + l.bulkBatchId,
          unread: !ack.has("web-bulk:" + l.bulkBatchId),
        });
      }
      continue;
    }
    const t = Date.parse(l.createdAt || l.updatedAt) || 0;
    if (t < webCutoff) continue;
    const key = "web:" + l.id;
    websiteAlerts.push({
      kind: "website",
      lead: l,
      leadId: l.id,
      timeMs: t,
      websiteName: l.websiteName || "Website",
      statusText: l.websiteName || "Website",
      bulkCount: 0,
      unread: !ack.has(key),
      key,
    });
  }
  for (const grp of bulkGroups.values()) websiteAlerts.push(grp);
  websiteAlerts.sort((a, b) => b.timeMs - a.timeMs);
  if (websiteAlerts.length > 15) websiteAlerts.length = 15;
  const due = items
    .filter((x) => x.bucket === "due")
    .sort((a, b) => b.timeMs - a.timeMs);
  const soon = items
    .filter((x) => x.bucket === "soon")
    .sort((a, b) => a.timeMs - b.timeMs);
  const later = items
    .filter((x) => x.bucket === "today")
    .sort((a, b) => a.timeMs - b.timeMs);
  const urgent = [...due, ...soon];
  return {
    due,
    soon,
    urgent,
    later,
    websiteAlerts,
    all: [...urgent, ...later],
    unreadCount:
      urgent.filter((x) => x.unread).length +
      websiteAlerts.filter((x) => x.unread).length,
  };
}
function hideAlertBanner() {
  const banner = $("#alert-banner");
  if (!banner) return;
  banner.hidden = true;
  banner.innerHTML = "";
}
function showAlertBanner(item) {
  const banner = $("#alert-banner");
  if (!banner || !state.user) return;
  const ackKeys = Array.isArray(item.keys) && item.keys.length ? item.keys : [item.key];
  const ackAll = () => {
    const ack = readNotifSet("orbit_notif_ack");
    for (const k of ackKeys) ack.add(k);
    writeNotifSet("orbit_notif_ack", ack);
  };
  if (item.groupCount > 1 || item.bulkCount > 1) {
    const count = item.groupCount || item.bulkCount;
    const isWeb = item.kind === "website";
    const targetPage = isWeb ? "Website Leads" : "Follow-ups";
    banner.innerHTML = `<div class="alert-banner-top"><div><div class="eyebrow">${isWeb ? `🌐 ${count} New website leads` : `⏰ ${count} Follow-up reminders`}</div><strong>${isWeb ? `${count} new website leads added (${esc(item.websiteName || "Website")})` : `${count} follow-ups need your attention`}</strong><div class="small">${esc(item.summaryText || (isWeb ? "Open Website Leads to review & claim" : "Open Follow-ups to view all"))}</div></div><button type="button" class="alert-banner-close" id="alert-banner-close" aria-label="Dismiss reminder">✕</button></div><div class="alert-banner-actions"><button type="button" class="alert-banner-open" id="alert-banner-open">Open ${targetPage}</button></div>`;
    banner.hidden = false;
    $("#alert-banner-close").onclick = () => {
      ackAll();
      hideAlertBanner();
      updateNotifUI();
    };
    $("#alert-banner-open").onclick = () => {
      ackAll();
      hideAlertBanner();
      navigate(targetPage);
      updateNotifUI();
    };
    return;
  }
  const l = item.lead;
  const isWeb = item.kind === "website";
  const claimBtnText =
    isWeb && !l.ownerId && !isAdmin() ? "View & claim" : "Open lead";
  banner.innerHTML = isWeb
    ? `<div class="alert-banner-top"><div><div class="eyebrow">🌐 New website lead · ${esc(item.websiteName)}</div><strong>${esc(leadTitle(l))}</strong><div class="small">${esc(l.company || l.phone || l.email || l.service || "Website form")} · ${esc(date(l.createdAt))}</div></div><button type="button" class="alert-banner-close" id="alert-banner-close" aria-label="Dismiss reminder">✕</button></div><div class="alert-banner-actions"><button type="button" class="alert-banner-open" id="alert-banner-open">${claimBtnText}</button></div>`
    : `<div class="alert-banner-top"><div><div class="eyebrow">${esc(item.statusText)} · Follow-up reminder</div><strong>${esc(leadTitle(l))}</strong><div class="small">${esc(l.company || l.service || "Lead")} · ${esc(date(l.followUpAt))}</div></div><button type="button" class="alert-banner-close" id="alert-banner-close" aria-label="Dismiss reminder">✕</button></div><div class="alert-banner-actions"><button type="button" class="alert-banner-open" id="alert-banner-open">Open lead</button>${can("logActivities") ? '<button type="button" class="alert-banner-done" id="alert-banner-done">✓ Done</button>' : ""}</div>`;
  banner.hidden = false;
  $("#alert-banner-close").onclick = () => {
    ackAll();
    hideAlertBanner();
    updateNotifUI();
  };
  $("#alert-banner-open").onclick = () => {
    ackAll();
    hideAlertBanner();
    claimAndOpenLead(l.id);
    updateNotifUI();
  };
  $("#alert-banner-done")?.addEventListener("click", async (ev) => {
    ev.target.disabled = true;
    try {
      await api("/leads/" + l.id + "/activities", "POST", {
        type: "follow-up",
        text: "Follow-up completed",
        completeFollowUp: true,
        updatedAt: l.updatedAt,
      });
      hideAlertBanner();
      await refresh();
      toast("Follow-up marked complete");
    } catch (err) {
      toast(err.message);
      ev.target.disabled = false;
    }
  });
}
function renderNotifPanel() {
  const panel = $("#notif-panel");
  if (!panel) return;
  panel.hidden = !notifOpen;
  const btn = app.querySelector('[data-action="notifications"]');
  if (btn) btn.setAttribute("aria-expanded", notifOpen ? "true" : "false");
  if (!notifOpen) return;
  const { due, soon, later, websiteAlerts, all, unreadCount } = notifItems();
  const hasNotifApi = typeof Notification !== "undefined";
  const perm = hasNotifApi ? Notification.permission : "unsupported";
  const browserBtn = !hasNotifApi
    ? ""
    : perm === "default"
      ? `<button type="button" class="mini-btn" data-action="enable-browser-notifs">🔔 Allow desktop alerts</button>`
      : perm === "granted"
        ? `<span class="pill mfa-on">Desktop alerts: On</span><button type="button" class="mini-btn" data-action="test-desktop-alert" title="Send a test Windows desktop popup">⚡ Test alert</button>`
        : `<span class="sub small">Desktop alerts blocked in browser</span>`;
  const webSection = websiteAlerts.length
    ? `<div class="notif-group">🌐 New website leads (${websiteAlerts.reduce((s, x) => s + (x.bulkCount || 1), 0)})</div>${websiteAlerts
        .slice(0, 6)
        .map((x) =>
          x.bulkCount > 1
            ? `<div class="notif-item ${x.unread ? "unread" : ""}"><div class="notif-item-main"><button type="button" class="text-button" data-page="Website Leads"><strong>${x.bulkCount} bulk website leads added</strong></button><div class="notif-item-meta"><span class="pill website-pill">🌐 ${esc(x.websiteName)}</span><span class="sub small">${esc(date(x.timeMs))}</span></div></div></div>`
            : `<div class="notif-item ${x.unread ? "unread" : ""}"><div class="notif-item-main"><button type="button" class="text-button" data-lead="${x.leadId}"><strong>${esc(leadTitle(x.lead))}</strong></button><div class="sub small">${esc(x.lead.company || x.lead.phone || x.lead.email || "Website form")}</div><div class="notif-item-meta"><span class="pill website-pill">🌐 ${esc(x.websiteName)}</span><span class="sub small">${esc(date(x.lead.createdAt))}</span></div></div></div>`,
        )
        .join("")}`
    : "";
  const rowHtml = (x) =>
    `<div class="notif-item ${x.unread ? "unread" : ""}" data-followup="${x.leadId}"><div class="notif-item-main"><button type="button" class="text-button" data-lead="${x.leadId}"><strong>${esc(x.lead.name)}</strong></button><div class="sub small">${esc(x.lead.company || x.lead.service || "Follow-up")} · ${esc(owner(x.lead.ownerId))}</div><div class="notif-item-meta"><span class="pill ${x.bucket}">${esc(x.statusText)}</span><span class="sub small">${esc(date(x.lead.followUpAt))}</span></div></div>${can("logActivities") ? `<button type="button" class="mini-btn" data-quick-done="${x.leadId}" title="Mark follow-up complete">✓ Done</button>` : ""}</div>`;
  const sections = [
    ["Due now & overdue", due],
    ["Upcoming reminders", soon],
    ["Later today", later],
  ]
    .filter(([, list]) => list.length)
    .map(
      ([label, list]) =>
        `<div class="notif-group">${label} (${list.length})</div>${list.map(rowHtml).join("")}`,
    )
    .join("");
  const recentAudit =
    isAdmin() && state.audit?.length
      ? `<div class="notif-group">Recent workspace activity</div>${state.audit
          .slice(0, 4)
          .map(
            (a) =>
              `<div class="notif-item"><div class="notif-item-main"><strong>${esc(a.actor)}</strong> <span class="small">${esc(a.action)}</span><div class="sub small">${esc(date(a.time))}</div></div></div>`,
          )
          .join("")}`
      : "";
  panel.innerHTML = `<div class="notif-head"><strong>Notifications & reminders</strong>${unreadCount ? `<button type="button" class="mini-btn" data-action="mark-notifs-read">Mark all read</button>` : '<span class="sub small">All caught up</span>'}</div><div class="notif-controls">${browserBtn}<button type="button" class="mini-btn" data-action="toggle-notif-sound">${notifSoundEnabled() ? "🔊 Sound On" : "🔇 Muted"}</button></div>${webSection}${sections || (!webSection && !recentAudit ? empty("No alerts yet", "Website leads and scheduled follow-ups trigger alerts here and on your browser.") : "")}${all.length ? "" : ""}${recentAudit}`;
}
function updateNotifUI() {
  const badge = $("#notif-badge");
  const { unreadCount } = notifItems();
  if (badge) {
    badge.textContent = unreadCount > 99 ? "99+" : String(unreadCount);
    badge.hidden = unreadCount === 0;
  }
  renderNotifPanel();
}
function checkFollowUpAlerts(initialLoad = false) {
  if (!state.user) return;
  const now = Date.now();
  const { urgent, websiteAlerts } = notifItems();
  const ack = readNotifSet("orbit_notif_ack");
  const fired = readNotifSet("orbit_notif_fired");
  const newlyFiredWeb = [];
  const newlyFiredFu = [];
  const pendingWeb = [];
  const pendingFu = [];
  for (const item of websiteAlerts) {
    if (ack.has(item.key)) continue;
    if (!item.lead.ownerId && now - item.timeMs <= 2 * 3600000)
      pendingWeb.push(item);
    if (fired.has(item.key)) continue;
    const isOldOnLoad = initialLoad && now - item.timeMs > 2 * 3600000;
    fired.add(item.key);
    if (!isOldOnLoad) newlyFiredWeb.push(item);
  }
  for (const item of urgent) {
    if (ack.has(item.key)) continue;
    pendingFu.push(item);
    if (fired.has(item.key)) continue;
    const isAncientOverdue = initialLoad && now - item.timeMs > 2 * 3600000;
    fired.add(item.key);
    if (!isAncientOverdue) newlyFiredFu.push(item);
  }
  writeNotifSet("orbit_notif_fired", fired);
  updateNotifUI();

  const summarizeWeb = (list) => {
    if (!list.length) return null;
    const total = list.reduce((s, x) => s + (x.bulkCount || 1), 0);
    if (list.length === 1 && !(list[0].bulkCount > 1)) return list[0];
    return {
      kind: "website",
      groupCount: total,
      websiteName: list[0].websiteName,
      summaryText: `${leadTitle(list[0].lead)}${total > 1 ? ` & ${total - 1} more` : ""}`,
      keys: list.map((x) => x.key),
      key: list[0].key,
    };
  };
  const summarizeFu = (list) => {
    if (!list.length) return null;
    if (list.length === 1) return list[0];
    return {
      kind: "followup",
      groupCount: list.length,
      summaryText: `${leadTitle(list[0].lead)} & ${list.length - 1} more due/upcoming`,
      keys: list.map((x) => x.key),
      key: list[0].key,
    };
  };

  const webAlert = summarizeWeb(newlyFiredWeb);
  const fuAlert = summarizeFu(newlyFiredFu);
  if (webAlert || fuAlert) {
    showAlertBanner(webAlert || fuAlert);
    playNotifChime();
    if (webAlert) {
      if (webAlert.groupCount > 1) {
        showDesktopAlert(
          `🌐 ${webAlert.groupCount} New Website Leads Added`,
          webAlert.summaryText,
          "web-batch-" + Math.floor(now / 15000),
          "",
          "/website-leads",
        );
      } else {
        showDesktopAlert(
          `🌐 New Website Lead · ${webAlert.websiteName}`,
          `${leadTitle(webAlert.lead)}${webAlert.lead.company ? " · " + webAlert.lead.company : ""}${webAlert.lead.phone ? " · " + webAlert.lead.phone : ""}`,
          webAlert.key,
          webAlert.leadId,
          "/website-leads",
        );
      }
    }
    if (fuAlert) {
      if (fuAlert.groupCount > 1) {
        showDesktopAlert(
          `⏰ ${fuAlert.groupCount} Follow-up Reminders`,
          fuAlert.summaryText,
          "fu-batch-" + Math.floor(now / 15000),
          "",
          "/follow-ups",
        );
      } else {
        showDesktopAlert(
          `⏰ Orbit Follow-up (${fuAlert.statusText})`,
          `${leadTitle(fuAlert.lead)}${fuAlert.lead.company ? " · " + fuAlert.lead.company : ""} — ${date(fuAlert.lead.followUpAt)}`,
          fuAlert.key,
          fuAlert.leadId,
          "/follow-ups",
        );
      }
    }
  } else {
    const pendingBanner = summarizeWeb(pendingWeb) || summarizeFu(pendingFu);
    if (pendingBanner) showAlertBanner(pendingBanner);
  }
}
function stopNotifTimers() {
  clearInterval(notifInterval);
  clearInterval(pollInterval);
  notifInterval = null;
  pollInterval = null;
}
let focusSyncBound = false,
  syncInFlight = false,
  lastSyncAt = 0;
function upsertLocalLead(lead) {
  if (!lead?.id) return;
  const idx = state.leads.findIndex((x) => x.id === lead.id);
  if (idx >= 0) state.leads[idx] = lead;
  else state.leads.unshift(lead);
}
function syncTableScrollbars() {
  const top = $("#table-scroll-top");
  const wrap = $("#tablewrap-main");
  if (!top || !wrap) return;
  const tbl = wrap.querySelector("table");
  const spacer = top.querySelector(".table-scroll-spacer");
  if (!tbl || !spacer) return;
  const overflow = tbl.scrollWidth > wrap.clientWidth + 2;
  top.hidden = !overflow;
  if (!overflow) return;
  spacer.style.width = tbl.scrollWidth + "px";
  let lock = false;
  top.onscroll = () => {
    if (lock) return;
    lock = true;
    wrap.scrollLeft = top.scrollLeft;
    lock = false;
  };
  wrap.onscroll = () => {
    if (lock) return;
    lock = true;
    top.scrollLeft = wrap.scrollLeft;
    lock = false;
  };
}
async function silentWorkspaceSync() {
  if (!state.user || modal.open || syncInFlight) return;
  const now = Date.now();
  if (now - lastSyncAt < 15000) return;
  syncInFlight = true;
  lastSyncAt = now;
  const epoch = sessionEpoch;
  const sig = (ws) =>
    (ws?.leads || []).map((l) => `${l.id}:${l.updatedAt}:${l.ownerId}`).join("|");
  const prevSig = sig(state);
  try {
    const ws = await api("/workspace");
    if (!ws?.user || epoch !== sessionEpoch) return;
    state = ws;
    if (
      sig(ws) !== prevSig &&
      !document.activeElement?.matches("input, textarea, select")
    ) {
      render();
    }
    checkFollowUpAlerts(false);
  } catch {} finally {
    syncInFlight = false;
  }
}
function ensureNotifTimers() {
  if (!notifInterval)
    notifInterval = setInterval(() => {
      if (state.user) checkFollowUpAlerts(false);
    }, 15000);
  if (!pollInterval)
    pollInterval = setInterval(silentWorkspaceSync, 45000);
  if (!focusSyncBound) {
    window.addEventListener("resize", syncTableScrollbars);
    focusSyncBound = true;
    window.addEventListener("focus", silentWorkspaceSync);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") silentWorkspaceSync();
    });
  }
}
async function api(url, method = "GET", data) {
  const epoch = sessionEpoch;
  let r;
  try {
    r = await fetch("/api" + url, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: method === "GET" ? {} : { "Content-Type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error(
      "Could not reach the server. Check your connection and refresh before retrying a save.",
    );
  }
  const raw = await r.text();
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new Error(
      "Invalid server response (" +
        r.status +
        "). Please refresh and try again.",
    );
  }
  if (!result || typeof result !== "object")
    throw new Error("Invalid server response");
  if (!r.ok) {
    if (
      r.status === 401 &&
      url !== "/login" &&
      url !== "/login/verify-2fa" &&
      epoch === sessionEpoch
    )
      login("Your session ended. Please sign in again.");
    throw Object.assign(new Error(result.error || "Request failed"), {
      status: r.status,
    });
  }
  return result;
}
async function refresh() {
  const version = ++refreshVersion,
    epoch = sessionEpoch;
  const ws = await api("/workspace");
  if (!ws || !ws.user) throw new Error("Could not load workspace");
  if (version !== refreshVersion || epoch !== sessionEpoch) return false;
  state = ws;
  render();
  ensureNotifTimers();
  ensureServiceWorkerAndPush();
  checkFollowUpAlerts(true);
  if (pendingOpenLeadId) {
    const openId = pendingOpenLeadId;
    pendingOpenLeadId = "";
    if (state.leads.some((l) => l.id === openId)) claimAndOpenLead(openId);
  }
  return true;
}
function navigate(next, replace = false) {
  page = Object.hasOwn(CRM_ROUTES.pages, next) ? next : "Overview";
  if (state.user?.role !== "admin" && ["Team", "Activity"].includes(page))
    page = "Overview";
  const pathname = CRM_ROUTES.pages[page];
  if (location.pathname !== pathname)
    window.history[replace ? "replaceState" : "pushState"]({}, "", pathname);
  if (state.user) render();
}
window.addEventListener("popstate", () => {
  page = CRM_ROUTES.pageFor(location.pathname) || "Overview";
  if (state.user) navigate(page, true);
});
function formError(form, message) {
  const error = form.querySelector(".error");
  if (modal.open && form.isConnected && error) error.textContent = message;
  else toast(message);
}
async function afterSave(message, reopenLead) {
  modal.close();
  try {
    if (!(await refresh())) return;
    if (reopenLead) openLead(reopenLead);
    toast(message);
  } catch (err) {
    toast(message + ". Could not refresh: " + err.message);
  }
}
const options = (values, current) =>
  values
    .map(
      (v) =>
        `<option value="${esc(v)}" ${v === current ? "selected" : ""}>${esc(v)}</option>`,
    )
    .join("");
const empty = (title, detail) =>
  `<div class="empty"><strong>${title}</strong>${detail}</div>`;
const eyeIcon = (visible) =>
  visible
    ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`
    : `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`;
function enhancePasswords(root) {
  if (!root) return;
  root.querySelectorAll('input[type="password"]').forEach((input) => {
    if (input.dataset.pwEnhanced) return;
    input.dataset.pwEnhanced = "1";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pw-toggle";
    btn.setAttribute("aria-label", "Show value");
    btn.title = "Show value";
    btn.setAttribute("aria-pressed", "false");
    btn.innerHTML = eyeIcon(false);
    const parent = input.parentElement;
    if (parent?.tagName === "LABEL") {
      const host = document.createElement("div");
      host.className =
        "pw-host" + (parent.classList.contains("wide") ? " wide" : "");
      parent.classList.add("pw-label");
      parent.parentElement.insertBefore(host, parent);
      host.append(parent, btn);
    } else if (parent) {
      const wrap = document.createElement("div");
      wrap.className = "pw-wrap";
      parent.insertBefore(wrap, input);
      wrap.append(input, btn);
    }
    btn.onclick = () => {
      const showPw = input.type === "password";
      input.type = showPw ? "text" : "password";
      btn.setAttribute("aria-label", showPw ? "Hide value" : "Show value");
      btn.title = showPw ? "Hide value" : "Show value";
      btn.setAttribute("aria-pressed", String(showPw));
      btn.innerHTML = eyeIcon(showPw);
      input.focus({ preventScroll: true });
    };
  });
}
function login(message = "") {
  stopNotifTimers();
  notifOpen = false;
  hideAlertBanner();
  sessionEpoch++;
  refreshVersion++;
  state = {
    leads: [],
    users: [],
    stages: [],
    audit: [],
    customFields: [],
    websiteConfig: { webhookSecret: "", websites: [] },
  };
  query = stageFilter = serviceFilter = websiteFilter = priorityFilter = ownerFilter = pipelineQuery = pipelineOwner = "";
  websiteSetupOpen = false;
  hideUnclaimed = false;
  followUpScope = "all";
  sortBy = "updated";
  leadPage = 1;
  archived = false;
  modal.close();
  modal.innerHTML = "";
  app.onclick = app.onchange = null;
  app.innerHTML = `<div class="login"><section class="login-art"><div class="brand"><i></i>orbit<span class="small"> / SALES</span></div><div><div class="eyebrow">Less friction. More connection.</div><h1>Good relationships.<br>Great outcomes.</h1><p>A calmer place to move conversations forward. Your leads, next steps and team, in one thoughtful workspace.</p></div><div class="small">SALES WORKSPACE · BUILT FOR MOMENTUM</div></section><section class="login-form"><form id="login"><div class="eyebrow">ORBIT / SALES WORKSPACE</div><h1>Welcome back.</h1><p class="sub">Your next opportunity starts here.</p><label for="email">Work email</label><input id="email" type="email" name="email" autocomplete="username" required placeholder="you@company.com"><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required placeholder="Enter your password"><button class="primary">Sign in to workspace →</button><p class="error" id="login-error">${esc(message)}</p><p class="sub small">An invitation-only workspace. Contact your administrator for access.</p></form></section></div>`;
  enhancePasswords(app);
  $("#login").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button");
    button.disabled = true;
    try {
      const res = await api(
        "/login",
        "POST",
        Object.fromEntries(new FormData(e.target)),
      );
      if (res?.mfaRequired) {
        const box = $(".login-form");
        box.innerHTML = `<form id="mfa-form"><div class="eyebrow">TWO-FACTOR AUTHENTICATION</div><h1>Phone verification.</h1><p class="sub">Welcome back, ${esc(res.userName || "")}. Open the Authenticator app on your phone and enter the 6-digit OTP (or a backup code).</p><label for="mfa-code">Authenticator OTP or backup code</label><input id="mfa-code" name="code" autocomplete="one-time-code" required placeholder="123456"><button type="submit" class="primary">Verify & sign in →</button><button type="button" id="mfa-back">← Use another account</button><p class="error" id="login-error"></p></form>`;
        $("#mfa-code")?.focus();
        $("#mfa-back").onclick = () => login();
        $("#mfa-form").onsubmit = async (ev) => {
          ev.preventDefault();
          const verifyBtn = ev.target.querySelector('button[type="submit"]');
          verifyBtn.disabled = true;
          try {
            await api("/login/verify-2fa", "POST", {
              mfaToken: res.mfaToken,
              code: new FormData(ev.target).get("code"),
            });
            sessionEpoch++;
            await refresh();
          } catch (err) {
            if ($("#login-error")) $("#login-error").textContent = err.message;
            else toast(err.message);
          } finally {
            verifyBtn.disabled = false;
          }
        };
        return;
      }
      sessionEpoch++;
      await refresh();
    } catch (err) {
      if ($("#login-error")) $("#login-error").textContent = err.message;
      else toast(err.message);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  };
}
const forcedService = () =>
  page === "Recruitment" || page === "BGV" ? page : "";
function render() {
  if (!state.user) return;
  if (state.user.role !== "admin" && ["Team", "Activity"].includes(page))
    page = "Overview";
  if (location.pathname !== CRM_ROUTES.pages[page])
    window.history.replaceState({}, "", CRM_ROUTES.pages[page]);
  document.title = page + " — Orbit Sales";
  const admin = state.user.role === "admin",
    activeLeads = active(),
    serviceCounts = {
      Leads: activeLeads.length,
      Recruitment: activeLeads.filter((l) => l.service === "Recruitment").length,
      BGV: activeLeads.filter((l) => l.service === "BGV").length,
      "Website Leads": activeLeads.filter(isWebsiteLead).length,
    },
    nav = [
      ["Overview", "◫"],
      ["Leads", "◎"],
      ["Recruitment", "◈"],
      ["BGV", "◇"],
      ["Website Leads", "🌐"],
      ["Pipeline", "▥"],
      ["Follow-ups", "◷"],
      ...(admin
        ? [
            ["Team", "♧"],
            ["Activity", "≋"],
          ]
        : []),
    ];
  const storageInfo = admin && state.storage ? storageMeta(state.storage) : null;
  const storagePill = storageInfo
    ? `<button type="button" class="pill storage-pill storage-${esc(storageInfo.status)}" data-action="storage" title="${esc(state.storage.limitLabel)}" aria-label="Database storage usage">💾 ${esc(formatBytes(storageInfo.used))}${storageInfo.hasLimit ? ` / ${esc(formatBytes(storageInfo.limit))} (${esc(storageInfo.pctLabel)})` : ""}</button>`
    : "";
  const notifPerm =
    typeof Notification !== "undefined" ? Notification.permission : "unsupported";
  const pushOptInBar =
    notifPerm === "default" && !pushBannerDismissed
      ? `<div class="push-optin-bar" id="push-optin-bar"><span>🔔 <strong>Enable Desktop Priority Alerts</strong> — get website lead &amp; follow-up popups on top of Gmail, Files &amp; Desktop even when CRM is in the background.</span><div class="actions"><button type="button" class="mini-btn primary-mini" data-action="enable-browser-notifs">Enable Desktop Alerts</button><button type="button" class="mini-btn" data-action="dismiss-push-banner" aria-label="Dismiss">✕</button></div></div>`
      : notifPerm === "denied" && !pushBannerDismissed
        ? `<div class="push-optin-bar push-denied-bar" id="push-optin-bar"><span>🔕 <strong>Desktop alerts are blocked in this browser.</strong> Click the 🔒 lock icon in the address bar → <em>Notifications → Allow</em>, then reload so follow-ups &amp; website leads pop up everywhere.</span><button type="button" class="mini-btn" data-action="dismiss-push-banner" aria-label="Dismiss">✕</button></div>`
        : "";
  app.innerHTML = `<div class="layout"><aside class="sidebar"><div class="brand"><i></i>orbit<span class="small">sales</span></div><div class="workspace"><strong>Sales workspace ↗</strong><span class="sub small">${admin ? "Administrator" : "Sales representative"}</span></div><div class="eyebrow">WORKSPACE</div><nav class="nav">${nav.map(([n, i]) => `<button data-page="${n}" class="${page === n ? "active" : ""}"><span>${i}</span>${n}${Object.hasOwn(serviceCounts, n) ? `<em class="nav-count">${serviceCounts[n]}</em>` : ""}</button>`).join("")}</nav><div class="side-note"><strong>Make the next move.</strong>A timely follow-up can turn a conversation into an opportunity.<br><br><button data-page="Follow-ups">Your next steps ↗</button></div><div class="profile"><div class="avatar">${initials(state.user.name)}</div><div>${esc(state.user.name)}<div class="sub small">${admin ? "Admin" : "Sales"}</div></div><button data-action="my-2fa" aria-label="Two-factor authentication" title="2FA (${state.user.twoFactorEnabled ? "On" : "Off"})">🛡</button><button data-action="my-password" aria-label="Change password" title="Change password">⚙</button><button data-action="logout" aria-label="Sign out" title="Sign out">↪</button></div></aside><main class="main"><header class="topbar"><span>Workspace <span class="small"> / </span> <strong>${page}</strong></span><div class="actions">${storagePill}<span class="live">${admin ? "Team workspace" : "My workspace"}</span><div class="notif-wrap"><button type="button" data-action="notifications" class="notif-btn" aria-label="Follow-up notifications" aria-expanded="false" title="Follow-up notifications">🔔<span class="notif-badge" id="notif-badge" hidden>0</span></button><div class="notif-panel" id="notif-panel" hidden></div></div><button data-action="refresh" aria-label="Refresh workspace">↻</button><button data-action="my-2fa" class="mobile-only" aria-label="Two-factor authentication">🛡</button><button data-action="my-password" class="mobile-only" aria-label="Change password">⚙</button><button data-action="logout" aria-label="Sign out">↪</button></div></header><div class="content">${pushOptInBar}<div class="pagehead"><div><div class="eyebrow">${new Intl.DateTimeFormat("en-IN", { weekday: "long", day: "numeric", month: "long" }).format(new Date())}</div><h1>${page === "Overview" ? `Let’s move things forward, ${esc(state.user.name.split(" ")[0])}.` : page === "Recruitment" ? "Recruitment leads." : page === "BGV" ? "BGV leads." : page === "Website Leads" ? "Website leads." : page === "Follow-ups" ? "Every conversation deserves a next step." : page === "Team" ? "Better, together." : page === "Activity" ? "The full picture." : page === "Pipeline" ? "From hello to handshake." : "Your next opportunities."}</h1><div class="sub">${{ Overview: "A clear view of your relationships and what comes next.", Leads: "Every lead, every detail. Always within reach.", Recruitment: "Showing only leads mapped to Recruitment service.", BGV: "Showing only leads mapped to BGV service.", "Website Leads": "Incoming form submissions from your Wix websites, tagged by site.", Pipeline: "A little progress, at every stage.", "Follow-ups": "Keep your promises. Build stronger relationships.", Team: "People, ownership and performance in one place.", Activity: "A shared record of changes across your workspace." }[page]}</div></div>  <div class="actions">${page === "Team" ? '<button class="primary" data-action="add-user">＋ Add teammate</button>' : `${page === "Website Leads" && admin ? `<button data-action="toggle-wix-setup">${websiteSetupOpen ? "Hide Wix Setup" : "⚙ Wix Setup"}</button>` : ""}${can("createLeads") && ["Leads", "Recruitment", "BGV", "Website Leads"].includes(page) ? '<button data-action="import-csv">↑ Import CSV</button>' : ""}${["Leads", "Recruitment", "BGV", "Website Leads"].includes(page) ? '<button data-action="manage-templates">💬 Templates</button>' : ""}${["Leads", "Recruitment", "BGV", "Website Leads"].includes(page) && (can("createLeads") || can("editLeads")) ? '<button data-action="customize-fields">⚙ Fields</button>' : ""}<button data-action="export">↓ Export CSV</button><button class="primary" data-action="new">＋ New lead</button>`}</div></div><div id="view">${view()}</div></div></main></div>`;
  bind();
  updateNotifUI();
}
function view() {
  switch (page) {
    case "Overview":
      return overview();
    case "Leads":
      return leadsView();
    case "Recruitment":
      return leadsView("Recruitment");
    case "BGV":
      return leadsView("BGV");
    case "Website Leads":
      return websiteLeadsView();
    case "Pipeline":
      return pipeline();
    case "Follow-ups":
      return followups();
    case "Team":
      return team();
    case "Activity":
      return `<section class="panel"><div class="panelhead"><h2>Workspace activity</h2><span class="sub">Latest 200 changes</span></div><div class="panelbody">${state.audit.map((a) => `<div class="timeline"><strong>${esc(a.actor)}</strong> · ${esc(a.action)}<small>${date(a.time)}</small></div>`).join("") || empty("Nothing here yet", "Workspace changes will appear here.")}</div></section>`;
  }
}
function overview() {
  const admin = isAdmin(),
    leads = active(),
    open = leads.filter((l) => !["Won", "Lost"].includes(l.stage)),
    won = leads.filter((l) => l.stage === "Won"),
    lost = leads.filter((l) => l.stage === "Lost"),
    closedTotal = won.length + lost.length,
    winRate = closedTotal ? Math.round((won.length / closedTotal) * 100) : 0,
    now = new Date(),
    monthWon = won
      .filter((l) => {
        const d = new Date(l.closedAt || l.updatedAt);
        return (
          Number.isFinite(d.getTime()) &&
          d.getMonth() === now.getMonth() &&
          d.getFullYear() === now.getFullYear()
        );
      })
      .reduce((s, l) => s + (l.value || 0), 0),
    due = pending().filter(overdue);

  const teamPerf = admin
    ? `<section class="panel sectiongap"><div class="panelhead"><h2>Team performance</h2><span class="sub">${state.storage ? esc(state.storage.limitLabel) + " · " + esc(formatBytes(state.storage.approxBytes)) + " used" : "Active pipeline by teammate"}</span></div><div class="tablewrap"><table><thead><tr><th>Teammate</th><th>Total leads</th><th>Open leads</th><th>Open pipeline</th><th>Won deals</th><th>Won revenue</th><th>Overdue</th></tr></thead><tbody>${state.users
        .filter((u) => u.active)
        .map((u) => {
          const mine = leads.filter((l) => l.ownerId === u.id);
          const myOpen = mine.filter(
            (l) => !["Won", "Lost"].includes(l.stage),
          );
          const myWon = mine.filter((l) => l.stage === "Won");
          const myOverdue = myOpen.filter(overdue);
          return `<tr><td><strong>${esc(u.name)}</strong> <span class="sub small">${esc(u.role)}</span></td><td><strong>${mine.length}</strong></td><td>${myOpen.length}</td><td>${money(myOpen.reduce((s, l) => s + (l.value || 0), 0))}</td><td>${myWon.length}</td><td>${money(myWon.reduce((s, l) => s + (l.value || 0), 0))}</td><td><span class="${myOverdue.length ? "pill overdue" : "pill"}">${myOverdue.length}</span></td></tr>`;
        })
        .join("")}</tbody></table></div></section>`
    : "";

  const statCards = admin
    ? [
        [
          "Total leads",
          leads.length,
          `${winRate}% win rate (${won.length} won / ${lost.length} lost)`,
        ],
        [
          "Open pipeline",
          money(open.reduce((s, l) => s + (l.value || 0), 0)),
          open.length + " open opportunities",
        ],
        [
          "Won revenue",
          money(won.reduce((s, l) => s + (l.value || 0), 0)),
          `This month: ${money(monthWon)}`,
        ],
        ["Follow-ups overdue", due.length, "Time for a fresh conversation"],
      ]
    : [
        ["Total leads", leads.length, "All active relationships"],
        ["Open opportunities", open.length, "Active conversations in pipeline"],
        [
          "Won deals",
          won.length,
          `${winRate}% win rate (${lost.length} lost)`,
        ],
        ["Follow-ups overdue", due.length, "Time for a fresh conversation"],
      ];

  const storageInfo = admin && state.storage ? storageMeta(state.storage) : null;
  const storageSection = storageInfo
    ? `<section class="panel sectiongap storage-panel"><div class="panelhead"><div><h2>Database storage</h2><span class="sub small">${esc(state.storage.limitLabel)}</span></div><div class="actions"><span class="pill storage-pill storage-${esc(storageInfo.status)}">${esc(storageInfo.statusLabel)} · ${esc(storageInfo.pctLabel)}</span><button type="button" data-action="storage">View details →</button></div></div><div class="panelbody">${storageInfo.hasLimit ? `<progress class="storage-progress storage-${esc(storageInfo.status)}" value="${storageInfo.barValue}" max="100" aria-label="Database storage used"></progress>` : ""}<div class="storage-stats-grid"><span><strong>${esc(formatBytes(storageInfo.used))}</strong><br><span class="sub small">Used</span></span>${storageInfo.hasLimit ? `<span><strong>${esc(formatBytes(state.storage.remainingBytes))}</strong><br><span class="sub small">Free remaining</span></span><span><strong>${esc(formatBytes(storageInfo.limit))}</strong><br><span class="sub small">Total limit</span></span>` : ""}<span><strong>${storageInfo.b.leadsCount ?? leads.length}</strong><br><span class="sub small">Leads stored (${esc(formatBytes(storageInfo.b.leadsBytes ?? 0))})</span></span></div></div></section>`
    : "";

  const webLeads = leads
    .filter(isWebsiteLead)
    .sort((a, b) => {
      if (!a.ownerId !== !b.ownerId) return a.ownerId ? 1 : -1;
      return String(b.createdAt || "").localeCompare(a.createdAt || "");
    });
  const unclaimedWebCount = webLeads.filter((l) => !l.ownerId).length;
  const homeWebSection = webLeads.length
    ? `<section class="panel sectiongap home-web-panel"><div class="panelhead"><div><h2>🌐 Website leads ${unclaimedWebCount ? `<span class="pill claim-pill">🔓 ${unclaimedWebCount} unclaimed</span>` : ""}</h2><span class="sub small">New website form leads appear here automatically. ${admin ? "Unclaimed leads are visible to all recruiters until claimed." : "Click View & claim to preview, then Claim lead inside to take ownership."}</span></div><button type="button" data-page="Website Leads" class="text-button small">View all (${webLeads.length}) ↗</button></div><div class="panelbody home-web-list">${webLeads
        .slice(0, 6)
        .map(
          (l) =>
            `<div class="home-web-row"><div class="home-web-main"><div class="home-web-title"><strong>${esc(leadTitle(l))}</strong><span class="pill website-pill">🌐 ${esc(l.websiteName || "Website")}</span>${!l.ownerId ? '<span class="pill claim-pill">🔓 Unclaimed</span>' : `<span class="pill">${esc(owner(l.ownerId))}</span>`}</div><div class="sub small">${esc(l.company || l.phone || l.email || "Website form")}${l.phone && l.company ? " · " + esc(l.phone) : ""} · ${esc(date(l.createdAt))}</div></div><button type="button" class="mini-btn ${!l.ownerId && !admin ? "primary-mini" : ""}" data-lead="${l.id}">${!l.ownerId && !admin ? "View & claim" : "Open lead"}</button></div>`,
        )
        .join("")}</div></section>`
    : "";

  const homeFollowUpLeads = pending()
    .filter((l) => overdue(l) || isDueToday(l))
    .slice(0, 6);
  const homeFollowUpSection = homeFollowUpLeads.length
    ? `<section class="panel sectiongap"><div class="panelhead"><div><h2>⏰ Follow-ups due &amp; today ${due.length ? `<span class="pill overdue">${due.length} overdue</span>` : ""}</h2><span class="sub small">Your scheduled follow-up reminders requiring action today.</span></div><button type="button" data-page="Follow-ups" class="text-button small">All follow-ups ↗</button></div><div class="panelbody home-web-list">${homeFollowUpLeads
        .map(
          (l) =>
            `<div class="home-web-row"><div class="home-web-main"><div class="home-web-title"><button type="button" class="text-button" data-lead="${l.id}"><strong>${esc(leadTitle(l))}</strong></button><span class="pill ${overdue(l) ? "overdue" : "soon"}">${overdue(l) ? "Overdue" : "Due today"}</span>${admin ? `<span class="pill">${esc(owner(l.ownerId))}</span>` : ""}</div><div class="sub small">${esc(l.company || l.service || "Follow-up")} · ${esc(date(l.followUpAt))}</div></div><div class="actions">${can("logActivities") ? `<button type="button" class="mini-btn" data-quick-done="${l.id}">✓ Done</button>` : ""}${can("editLeads") ? `<button type="button" class="mini-btn" data-quick-snooze="${l.id}" data-days="1">+1d</button>` : ""}<button type="button" class="mini-btn" data-lead="${l.id}">Open</button></div></div>`,
        )
        .join("")}</div></section>`
    : "";

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekStart = todayStart - 6 * 86400000;
  const myName = state.user?.name || "";
  let callsToday = 0;
  let followUpsDoneToday = 0;
  let advancedThisWeek = 0;
  for (const l of state.leads) {
    for (const a of l.activities || []) {
      const t = Date.parse(a.time || a.at || "");
      if (!Number.isFinite(t)) continue;
      const byMe = admin || !a.actor || a.actor === myName;
      if (!byMe) continue;
      if (t >= todayStart) {
        if (["call", "note", "email", "meeting"].includes(a.type)) callsToday++;
        if (a.type === "follow-up" && /complete/i.test(a.text || "")) followUpsDoneToday++;
      }
      if (t >= weekStart && a.type === "stage" && /to (Proposal|Won)\b/i.test(a.text || "")) {
        advancedThisWeek++;
      }
    }
  }
  const scoreboardHtml = `<section class="scoreboard"><div class="score-card"><span class="sub small">${admin ? "Team calls &amp; notes today" : "My calls &amp; notes today"}</span><strong>${callsToday}</strong></div><div class="score-card"><span class="sub small">${admin ? "Follow-ups completed today" : "My follow-ups done today"}</span><strong>${followUpsDoneToday}</strong></div><div class="score-card"><span class="sub small">${admin ? "Moved to Proposal / Won (7d)" : "My Proposal / Won (7d)"}</span><strong>${advancedThisWeek}</strong></div></section>`;

  return `<section class="hero"><div class="hero-copy"><div class="eyebrow">YOUR DAILY FOCUS</div><h2>${due.length ? "A little follow-up.<br>A lot of possibility." : "Space to focus.<br>Room to grow."}</h2><div class="sub">${due.length ? `${due.length} overdue follow-up${due.length === 1 ? "" : "s"} waiting for your next move.` : "Your opportunities are ready for their next chapter."}</div></div><div class="orbit-art" aria-hidden="true"><div class="ring"></div><div class="ring"></div><div class="ring"></div><div class="orb"></div><div class="hero-number">${open.length}<small>open opportunities</small></div></div></section>${scoreboardHtml}${homeWebSection}${homeFollowUpSection}<section class="stats">${statCards
    .map(
      ([label, n, foot]) =>
        `<article class="stat"><div class="stat-label">${label}<span>↗</span></div><div class="stat-value">${n}</div><div class="stat-foot">${foot}</div></article>`,
    )
    .join(
      "",
    )}</section><div class="grid"><section class="panel"><div class="panelhead"><h2>Pipeline at a glance</h2><button data-page="Pipeline" class="text-button small">View pipeline ↗</button></div><div class="panelbody">${state.stages
    .map((s) => {
      const stageLeads = leads.filter((l) => l.stage === s);
      const count = stageLeads.length;
      const val = admin
        ? stageLeads.reduce((sum, l) => sum + (l.value || 0), 0)
        : 0;
      return `<div class="pipeline-row"><span>${s}</span><progress max="${Math.max(leads.length, 1)}" value="${count}" aria-label="${s}: ${count} leads"></progress><strong>${count}${admin && val ? ` <span class="sub small">· ${money(val)}</span>` : ""}</strong></div>`;
    })
    .join(
      "",
    )}</div></section><section class="panel"><div class="panelhead"><h2>On your radar</h2><button data-page="Follow-ups" class="text-button small">View all ↗</button></div><div class="panelbody">${pending().slice(0, 4).map(followRow).join("") || empty("A clear runway", "Schedule a follow-up from any lead.")}</div></section></div>${storageSection}${teamPerf}<section class="panel sectiongap"><div class="panelhead"><h2>Recent opportunities</h2><button data-page="Leads" class="text-button small">View all leads ↗</button></div>${table(
    leads
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 5),
    true,
  )}</section>`;
}
function filtered(forced = "", onlyWebsite = false) {
  const q = query.trim().toLowerCase();
  const activeService = forced || serviceFilter;
  const activeWebsite = onlyWebsite ? websiteFilter : "";
  const list = state.leads.filter(
    (l) =>
      Boolean(l.archived) === archived &&
      (!onlyWebsite || isWebsiteLead(l)) &&
      (!activeWebsite ||
        (l.websiteId || l.websiteName || "Website") === activeWebsite ||
        l.websiteName === activeWebsite) &&
      (!stageFilter || l.stage === stageFilter) &&
      (!activeService || l.service === activeService) &&
      (!priorityFilter || l.priority === priorityFilter) &&
      (!ownerFilter || l.ownerId === ownerFilter) &&
      (!hideUnclaimed || Boolean(l.ownerId)) &&
      (!q ||
        `${l.name} ${l.company} ${l.email} ${l.phone} ${l.service || ""} ${l.source || ""} ${l.websiteName || ""} ${l.tags || ""} ${l.notes || ""} ${Object.values(l.customFields || {}).join(" ")}`
          .toLowerCase()
          .includes(q)),
  );
  const effectiveSort = !isAdmin() && sortBy === "value" ? "updated" : sortBy;
  list.sort((a, b) => {
    switch (effectiveSort) {
      case "value":
        return (b.value || 0) - (a.value || 0);
      case "followup":
        if (!a.followUpAt && !b.followUpAt) return 0;
        if (!a.followUpAt) return 1;
        if (!b.followUpAt) return -1;
        return a.followUpAt.localeCompare(b.followUpAt);
      case "name":
        return String(a.name).localeCompare(String(b.name));
      case "created":
        return String(b.createdAt || "").localeCompare(a.createdAt || "");
      case "created-asc":
        return String(a.createdAt || "").localeCompare(b.createdAt || "");
      default:
        return String(b.updatedAt || "").localeCompare(a.updatedAt || "");
    }
  });
  return list;
}
function leadCountHtml(leads, forced = "", onlyWebsite = false) {
  const admin = isAdmin();
  const activeService = forced || serviceFilter;
  const scopeLeads = state.leads.filter(
    (l) =>
      Boolean(l.archived) === archived &&
      (!onlyWebsite || isWebsiteLead(l)) &&
      (!activeService || l.service === activeService),
  );
  const rec = leads.filter((l) => l.service === "Recruitment").length;
  const bgv = leads.filter((l) => l.service === "BGV").length;
  const unclaimedCount = scopeLeads.filter((l) => !l.ownerId).length;
  const selectedOwnerName = ownerFilter ? owner(ownerFilter) : "";
  const heading = selectedOwnerName
    ? `Total leads for ${esc(selectedOwnerName)}: <strong>${leads.length}</strong>`
    : `Total ${onlyWebsite ? "website " : ""}leads: <strong>${leads.length}</strong>`;
  const unclaimedToggle =
    unclaimedCount > 0 || hideUnclaimed
      ? `<button type="button" class="mini-btn owner-chip ${hideUnclaimed ? "active" : ""}" data-action="toggle-hide-unclaimed">${hideUnclaimed ? `✓ Unclaimed hidden (${unclaimedCount})` : `Hide unclaimed (${unclaimedCount})`}</button>`
      : "";
  const ownerChips = admin
    ? `<div class="owner-chips"><button type="button" class="mini-btn owner-chip ${!ownerFilter ? "active" : ""}" data-owner-chip="">All (${scopeLeads.length})</button>${state.users
        .filter((u) => u.active || u.id === ownerFilter || scopeLeads.some((l) => l.ownerId === u.id))
        .map((u) => {
          const cnt = scopeLeads.filter((l) => l.ownerId === u.id).length;
          return `<button type="button" class="mini-btn owner-chip ${ownerFilter === u.id ? "active" : ""}" data-owner-chip="${esc(u.id)}">${esc(u.name)} (${cnt})</button>`;
        })
        .join("")}</div>`
    : "";
  return `<div class="lead-count-top"><span>${heading} <span class="sub small">(${archived ? "Archived" : "Active"} · Recruitment: ${rec} · BGV: ${bgv})</span></span>${unclaimedToggle}</div>${ownerChips}`;
}
function bulkActionBar() {
  const count = selectedLeadIds.size;
  if (!count) return "";
  const admin = isAdmin();
  return `<div class="bulk-bar" id="bulk-action-bar"><strong>${count} lead${count === 1 ? "" : "s"} selected</strong><div class="bulk-controls">${can("editLeads") ? `<select id="bulk-stage-select" aria-label="Bulk stage">${options(state.stages, state.stages[0] || "New")}</select><button type="button" class="mini-btn" data-bulk-action="stage">Apply stage</button><input type="datetime-local" id="bulk-followup-input" aria-label="Bulk follow-up date"><button type="button" class="mini-btn" data-bulk-action="followUp">Set follow-up</button>` : ""}${admin ? `<button type="button" class="mini-btn" data-bulk-action="unclaim">🔓 Unclaim</button>` : ""}${can("archiveLeads") ? `<button type="button" class="mini-btn danger-btn" data-bulk-action="delete" id="bulk-delete-btn">🗑 Delete</button>` : ""}<button type="button" class="mini-btn" id="bulk-clear-btn">Clear</button></div></div>`;
}
function refreshLeadList() {
  const forced = forcedService();
  const onlyWebsite = page === "Website Leads";
  const list = filtered(forced, onlyWebsite);
  if ($("#lead-count-bar"))
    $("#lead-count-bar").innerHTML = leadCountHtml(list, forced, onlyWebsite);
  if ($("#bulk-bar-wrap")) $("#bulk-bar-wrap").innerHTML = bulkActionBar();
  if ($("#lead-table")) $("#lead-table").innerHTML = table(list);
  syncTableScrollbars();
}
function leadsView(forced = "", onlyWebsite = false) {
  const list = filtered(forced, onlyWebsite);
  return `<div class="toolbar"><input class="search" id="search" type="search" placeholder="Search contact person, company, phone, website, service or notes… (press /)" aria-label="Search leads" value="${esc(query)}">${forced ? "" : `<select id="service-filter" aria-label="Filter service"><option value="">All services</option>${options(["Recruitment", "BGV"], serviceFilter)}</select>`}<select id="stage-filter" aria-label="Filter stage"><option value="">All stages</option>${options(state.stages, stageFilter)}</select><select id="priority-filter" aria-label="Filter priority"><option value="">All priorities</option>${options(["High", "Medium", "Low"], priorityFilter)}</select>${isAdmin() ? `<select id="owner-filter" aria-label="Filter owner"><option value="">All owners</option>${state.users.map((u) => `<option value="${u.id}" ${ownerFilter === u.id ? "selected" : ""}>${esc(u.name)}${u.active ? "" : " (inactive)"}</option>`).join("")}</select>` : ""}<select id="archive-filter" aria-label="Show active or archived"><option value="false">Active leads</option><option value="true" ${archived ? "selected" : ""}>Archived leads</option></select><select id="sort-filter" aria-label="Sort leads"><option value="updated" ${sortBy === "updated" ? "selected" : ""}>Recently updated</option>${isAdmin() ? `<option value="value" ${sortBy === "value" ? "selected" : ""}>Highest value</option>` : ""}<option value="followup" ${sortBy === "followup" ? "selected" : ""}>Next follow-up</option><option value="name" ${sortBy === "name" ? "selected" : ""}>Name A–Z</option><option value="created" ${sortBy === "created" ? "selected" : ""}>Newest created</option><option value="created-asc" ${sortBy === "created-asc" ? "selected" : ""}>Oldest created</option></select></div><div class="lead-count-bar" id="lead-count-bar">${leadCountHtml(list, forced, onlyWebsite)}</div><div id="bulk-bar-wrap">${bulkActionBar()}</div><section class="panel" id="lead-table">${table(list)}</section>`;
}
function wixSetupHtml() {
  const cfg = state.websiteConfig || {};
  const sites = Array.isArray(cfg.websites) ? cfg.websites : [];
  const secret = cfg.webhookSecret || "";
  const baseUrl = location.origin + "/api/webhooks/website";
  const activeUsers = state.users.filter((u) => u.active);
  return `<section class="panel wix-setup-panel sectiongap-bottom"><div class="panelhead"><div><h2>Connect your 2 Wix websites</h2><span class="sub small">Each website gets its own Webhook URL so every form submission lands here with the exact website tag &amp; live notification.</span></div>${secret ? `<button type="button" class="mini-btn" data-action="rotate-webhook-secret" title="Generate a new webhook secret">↻ Rotate token</button>` : ""}</div><div class="panelbody"><form id="website-config-form"><div id="wix-sites-list" class="wix-sites-list">${sites
    .map((w, idx) => {
      const hookUrl = `${baseUrl}?site=${encodeURIComponent(w.id)}&token=${encodeURIComponent(secret)}`;
      return `<div class="wix-site-card" data-wix-row="${idx}"><div class="wix-site-fields"><label class="field">Website name *<input name="name_${idx}" required value="${esc(w.name)}" placeholder="e.g. Orbitouch Recruitment"></label><label class="field">Domain (optional)<input name="domain_${idx}" value="${esc(w.domain || "")}" placeholder="e.g. orbitouch.in"></label><label class="field">Default service<select name="service_${idx}"><option value="">Auto / None</option>${options(["Recruitment", "BGV"], w.defaultService || "")}</select></label><label class="field">Assign to<select name="owner_${idx}"><option value="">All team (First-to-claim pool)</option>${activeUsers.map((u) => `<option value="${u.id}" ${w.defaultOwnerId === u.id ? "selected" : ""}>${esc(u.name)}</option>`).join("")}</select></label></div><input type="hidden" name="id_${idx}" value="${esc(w.id)}"><div class="wix-hook-row"><code class="wix-hook-url" title="${esc(hookUrl)}">${esc(hookUrl)}</code><div class="actions"><button type="button" class="mini-btn" data-copy-hook="${esc(hookUrl)}">📋 Copy URL</button><button type="button" class="mini-btn" data-test-website="${esc(w.id)}">⚡ Test lead</button>${sites.length > 1 ? `<button type="button" class="mini-btn danger-btn" data-remove-wix="${idx}">✕</button>` : ""}</div></div></div>`;
    })
    .join("")}</div><label class="permission-row sectiongap"><input type="checkbox" name="businessEmailOnly" ${cfg.businessEmailOnly !== false ? "checked" : ""}> Only accept business-domain emails from websites (auto-reject Gmail / Yahoo / Hotmail / personal emails)</label><div class="wix-setup-actions"><button type="button" class="mini-btn" data-action="add-website-row">＋ Add another website</button><button class="primary">Save website settings</button></div><p class="error" id="wix-config-error" role="alert"></p></form><div class="wix-guide"><strong>Wix par kya karna hai (2 minutes setup):</strong><ol><li>Apne Wix Dashboard mein jaayein → <strong>Automations</strong> → <strong>+ New Automation</strong> → <strong>Start from Scratch</strong>.</li><li><strong>Trigger</strong> select karein: <strong>Wix Forms → A form is submitted</strong> (All forms ya specific contact form).</li><li><strong>Action</strong> select karein: <strong>Send webhook</strong> (ya <em>Send via webhook</em>), aur upar se uss website ka <strong>Webhook URL copy</strong> karke <strong>Target URL</strong> mein paste karein.</li><li><strong>Activate</strong> kar dein — ab jab bhi koi form bharega, lead turant yahan aa jayegi aur bell notification bajegi. Dono Wix websites par apna-apna URL lagayein.</li></ol></div></div></section>`;
}
function websiteLeadsView() {
  const admin = isAdmin();
  const allWeb = state.leads.filter(
    (l) => Boolean(l.archived) === archived && isWebsiteLead(l),
  );
  const configured = Array.isArray(state.websiteConfig?.websites)
    ? state.websiteConfig.websites
    : [];
  const siteMap = new Map();
  for (const w of configured) {
    siteMap.set(w.id, { id: w.id, name: w.name, count: 0 });
  }
  for (const l of allWeb) {
    const key = l.websiteId || l.websiteName || "Website";
    if (!siteMap.has(key)) {
      siteMap.set(key, {
        id: key,
        name: l.websiteName || key,
        count: 0,
      });
    }
    siteMap.get(key).count++;
  }
  const siteChips = `<div class="wix-filter-bar"><button type="button" class="mini-btn owner-chip ${!websiteFilter ? "active" : ""}" data-website-chip="">🌐 All Websites (${allWeb.length})</button>${Array.from(
    siteMap.values(),
  )
    .map(
      (s) =>
        `<button type="button" class="mini-btn owner-chip ${websiteFilter === s.id || websiteFilter === s.name ? "active" : ""}" data-website-chip="${esc(s.id)}">${esc(s.name)} (${s.count})</button>`,
    )
    .join("")}</div>`;
  const showSetup = admin && (websiteSetupOpen || allWeb.length === 0);
  return `${showSetup ? wixSetupHtml() : ""}${siteChips}${leadsView("", true)}`;
}
function table(leads, compact = false) {
  if (!leads.length)
    return empty(
      "No leads here yet",
      "Add a new lead or adjust your filters to get started.",
    );
  const admin = isAdmin();
  const customCols = compact
    ? []
    : (state.customFields || []).filter((cf) => !cf.hidden);
  const totalPages = compact ? 1 : Math.max(1, Math.ceil(leads.length / PAGE_SIZE));
  if (!compact && leadPage > totalPages) leadPage = totalPages;
  const start = compact ? 0 : (leadPage - 1) * PAGE_SIZE;
  const pageLeads = compact ? leads : leads.slice(start, start + PAGE_SIZE);
  let pager = "";
  if (!compact && leads.length > PAGE_SIZE) {
    const pageNums = [];
    const addPage = (n) => {
      if (n >= 1 && n <= totalPages && !pageNums.includes(n)) pageNums.push(n);
    };
    addPage(1);
    for (let n = leadPage - 2; n <= leadPage + 2; n++) addPage(n);
    addPage(totalPages);
    pageNums.sort((a, b) => a - b);
    const pageButtons = pageNums
      .map((n, idx) => {
        const gap = idx > 0 && n - pageNums[idx - 1] > 1 ? '<span class="sub small">…</span>' : "";
        return `${gap}<button type="button" class="mini-btn page-num-btn ${n === leadPage ? "active" : ""}" data-lead-page="${n}">${n}</button>`;
      })
      .join("");
    pager = `<div class="pager"><span class="sub small">Showing ${start + 1}–${Math.min(start + PAGE_SIZE, leads.length)} of ${leads.length} leads (Page ${leadPage} / ${totalPages})</span><div class="actions pager-controls"><button type="button" class="mini-btn" data-lead-page="1" ${leadPage <= 1 ? "disabled" : ""} title="First page">«</button><button type="button" data-lead-page="${leadPage - 1}" ${leadPage <= 1 ? "disabled" : ""}>← Prev</button>${pageButtons}<button type="button" data-lead-page="${leadPage + 1}" ${leadPage >= totalPages ? "disabled" : ""}>Next →</button><button type="button" class="mini-btn" data-lead-page="${totalPages}" ${leadPage >= totalPages ? "disabled" : ""} title="Last page">»</button><span class="pager-jump"><input type="number" id="page-jump-input" class="page-jump-input" min="1" max="${totalPages}" value="${leadPage}" aria-label="Jump to page"><button type="button" class="mini-btn" data-action="jump-page" data-max-page="${totalPages}">Go</button></span></div></div>`;
  }
  const allPageSelected = !compact && pageLeads.length > 0 && pageLeads.every((l) => selectedLeadIds.has(l.id));
  const topScroll = compact ? "" : '<div class="table-scroll-top" id="table-scroll-top" hidden><div class="table-scroll-spacer"></div></div>';
  return `${topScroll}<div class="tablewrap" ${compact ? "" : 'id="tablewrap-main"'}><table><thead><tr>${compact ? "" : `<th class="chk-col"><input type="checkbox" id="select-all-leads" ${allPageSelected ? "checked" : ""} aria-label="Select all on page"></th>`}<th>${esc(fieldLabel("name"))} / ${esc(fieldLabel("company"))}</th><th>${esc(fieldLabel("service"))}</th><th>${esc(fieldLabel("stage"))}</th>${admin ? `<th>${esc(fieldLabel("value"))}</th>` : ""}<th>${esc(fieldLabel("ownerId"))}</th><th>Created</th><th>Next follow-up</th><th>${esc(fieldLabel("priority"))}</th>${customCols.map((cf) => `<th>${esc(cf.label)}</th>`).join("")}<th>Actions</th></tr></thead><tbody>${pageLeads
    .map((l) => {
      const tel = telHref(l.phone);
      const wa = waHref(l.phone);
      const hasEmail = Boolean(l.email);
      const copyVal = l.phone || l.email || "";
      const title = leadTitle(l);
      const lockedPool = !l.ownerId && !admin && isPoolLead(l);
      const contactLinks =
        `<div class="contact-links">${tel ? `<a class="chip-link" href="${esc(tel)}">📞 Call</a>` : ""}${wa && l.service !== "BGV" ? `<button type="button" class="chip-link" data-open-tpl="${l.id}" data-tpl-channel="whatsapp">💬 WhatsApp</button>` : ""}<button type="button" class="chip-link" data-open-tpl="${l.id}" data-tpl-channel="email">✉ Email</button>${copyVal ? `<button type="button" class="chip-link" data-copy-contact="${esc(copyVal)}" title="Copy ${esc(copyVal)}">📋 Copy</button>` : ""}</div>`;
      const webBadge =
        l.websiteName || l.source === "Website"
          ? `<span class="pill website-pill">🌐 ${esc(l.websiteName || "Website")}</span>`
          : "";
      const ownerCell = l.ownerId
        ? esc(owner(l.ownerId))
        : '<span class="pill claim-pill">🔓 Unclaimed</span>';
      const unclaimBtn =
        admin && l.ownerId && (isPoolLead(l) || l.claimedAt)
          ? ` <button type="button" class="mini-btn" data-unclaim="${l.id}" title="Return lead to unclaimed pool">🔓 Unclaim</button>`
          : "";
      const stageCell =
        !compact && can("editLeads") && !lockedPool
          ? `<select class="inline-stage-select pill ${l.stage}" data-stage="${l.id}" aria-label="Stage for ${esc(title)}">${options(state.stages, l.stage)}</select>`
          : `<span class="pill ${l.stage}">${l.stage}</span>`;
      return `<tr>${compact ? "" : `<td class="chk-col"><input type="checkbox" class="lead-select-cb" data-select-lead="${l.id}" ${selectedLeadIds.has(l.id) ? "checked" : ""} aria-label="Select ${esc(title)}"></td>`}<td><div class="person"><div class="avatar">${initials(title)}</div><div><button class="text-button" data-lead="${l.id}"><strong>${esc(title)}</strong></button><div class="sub small">${esc(l.company || l.email || l.phone || "Individual lead")}${l.tags && l.tags !== "Website" ? ` · <span class="tag-inline">${esc(l.tags)}</span>` : ""}</div>${webBadge}${contactLinks}</div></div></td><td>${l.service ? `<span class="pill">${esc(l.service)}</span>` : '<span class="sub small">—</span>'}</td><td>${stageCell}</td>${admin ? `<td>${money(l.value)}</td>` : ""}<td>${ownerCell}</td><td><span class="sub small">${esc(date(l.createdAt))}</span></td><td><span class="${overdue(l) ? "pill overdue" : ""}">${date(l.followUpAt)}</span></td><td><span class="pill ${l.priority}">${l.priority}</span></td>${customCols.map((cf) => `<td>${esc(l.customFields?.[cf.id] || "—")}</td>`).join("")}<td><div class="actions"><button data-lead="${l.id}">${lockedPool ? "View & claim" : can("editLeads") ? "Edit lead" : "View lead"}</button>${unclaimBtn}</div></td></tr>`;
    })
    .join("")}</tbody></table></div>${pager}`;
}
function pipeline() {
  const admin = isAdmin();
  const q = pipelineQuery.trim().toLowerCase();
  const visible = active().filter(
    (l) =>
      (!pipelineOwner || l.ownerId === pipelineOwner) &&
      (!q ||
        `${l.name} ${l.company} ${l.phone} ${l.email} ${l.service || ""} ${l.tags || ""}`
          .toLowerCase()
          .includes(q)),
  );
  return `<div class="toolbar"><input class="search" id="pipeline-search" type="search" placeholder="Filter pipeline by contact person, company, phone or service…" aria-label="Filter pipeline" value="${esc(pipelineQuery)}">${admin ? `<select id="pipeline-owner" aria-label="Filter pipeline owner"><option value="">All owners</option>${state.users.map((u) => `<option value="${u.id}" ${pipelineOwner === u.id ? "selected" : ""}>${esc(u.name)}</option>`).join("")}</select>` : ""}</div><div class="board" id="pipeline-board">${state.stages
    .map((s) => {
      const leads = visible.filter((l) => l.stage === s);
      const total = admin
        ? leads.reduce((sum, l) => sum + (l.value || 0), 0)
        : 0;
      return `<section class="column" data-drop-stage="${esc(s)}"><div class="columnhead"><span>${s}</span><span>${leads.length}${admin && total ? " · " + money(total) : ""}</span></div>${leads.map((l) => {
        const lockedPool = !l.ownerId && !admin && isPoolLead(l);
        return `<article class="card" draggable="${can("editLeads") && !lockedPool ? "true" : "false"}" data-drag-lead="${l.id}"><div class="card-pills"><span class="pill ${l.priority}">${l.priority} priority</span>${l.service ? `<span class="pill">${esc(l.service)}</span>` : ""}${!l.ownerId ? '<span class="pill claim-pill">🔓 Unclaimed</span>' : ""}</div><div class="card-title"><button class="text-button" data-lead="${l.id}">${esc(leadTitle(l))}</button></div><div class="sub small">${esc(l.company || l.phone || "Individual lead")}</div><div class="sub small card-created">Created ${esc(date(l.createdAt))}</div><div class="card-bottom">${admin ? `<strong>${money(l.value)}</strong>` : `<span class="sub small">${esc(owner(l.ownerId))}</span>`}<div class="avatar" title="${esc(owner(l.ownerId))}">${initials(owner(l.ownerId))}</div></div><select data-stage="${l.id}" aria-label="Stage for ${esc(leadTitle(l))}" ${lockedPool ? "disabled" : ""}>${options(state.stages, l.stage)}</select></article>`;
      }).join("") || empty("Open space", "Move a lead here to begin.")}</section>`;
    })
    .join("")}</div>`;
}
function followRow(l) {
  const lockedPool = !l.ownerId && !isAdmin() && isPoolLead(l);
  const quickActions =
    !lockedPool && (can("logActivities") || can("editLeads"))
      ? `<div class="follow-actions">${can("logActivities") ? `<button type="button" class="mini-btn" data-quick-done="${l.id}" title="Mark follow-up complete">✓ Done</button>` : ""}${can("editLeads") ? `<button type="button" class="mini-btn" data-quick-snooze-hours="${l.id}" data-hours="2" title="Reschedule +2 hours">+2h</button><button type="button" class="mini-btn" data-quick-snooze="${l.id}" data-days="1" title="Reschedule +1 day">+1d</button><button type="button" class="mini-btn" data-quick-snooze="${l.id}" data-days="3" title="Reschedule +3 days">+3d</button><button type="button" class="mini-btn" data-quick-snooze="${l.id}" data-days="7" title="Reschedule +1 week">+7d</button>` : ""}</div>`
      : lockedPool
        ? `<div class="follow-actions"><button type="button" class="mini-btn primary-mini" data-lead="${l.id}">View &amp; claim</button></div>`
        : "";
  const title = leadTitle(l);
  const ownerBadge = !l.ownerId
    ? '<span class="pill claim-pill">🔓 Unclaimed</span>'
    : esc(owner(l.ownerId));
  return `<div class="follow-row"><div class="avatar">${initials(title)}</div><div class="info"><button class="text-button" data-lead="${l.id}"><strong>${esc(title)}</strong></button><div class="sub">${esc(l.company || l.service || "Follow-up scheduled")} · ${ownerBadge}</div></div><div class="follow-meta"><span class="pill ${overdue(l) ? "overdue" : ""}">${date(l.followUpAt)}</span>${quickActions}</div></div>`;
}
function followups() {
  const allPending = pending();
  const myCount = allPending.filter((l) => l.ownerId === state.user.id).length;
  const unclaimedCount = allPending.filter((l) => !l.ownerId).length;
  const firstName = esc((state.user?.name || "My").split(" ")[0]);
  const scoped =
    followUpScope === "mine"
      ? allPending.filter((l) => l.ownerId === state.user.id)
      : followUpScope === "unclaimed"
        ? allPending.filter((l) => !l.ownerId)
        : allPending;
  const nowMs = Date.now();
  const twoHoursMs = nowMs + 2 * 3600000;
  const tom = new Date(nowMs + 86400000);
  const isTomorrow = (l) => {
    const t = Date.parse(l.followUpAt || "");
    if (!Number.isFinite(t)) return false;
    const d = new Date(t);
    return (
      d.getFullYear() === tom.getFullYear() &&
      d.getMonth() === tom.getMonth() &&
      d.getDate() === tom.getDate()
    );
  };
  const isNext2h = (l) => {
    const t = Date.parse(l.followUpAt || "");
    return Number.isFinite(t) && t >= nowMs && t <= twoHoursMs;
  };
  const all =
    followUpUrgency === "overdue"
      ? scoped.filter(overdue)
      : followUpUrgency === "2h"
        ? scoped.filter(isNext2h)
        : followUpUrgency === "today"
          ? scoped.filter(isDueToday)
          : followUpUrgency === "tomorrow"
            ? scoped.filter(isTomorrow)
            : scoped;
  const filterBar = `<div class="wix-filter-bar"><button type="button" class="mini-btn owner-chip ${followUpScope === "all" ? "active" : ""}" data-followup-scope="all">All follow-ups (${allPending.length})</button><button type="button" class="mini-btn owner-chip ${followUpScope === "mine" ? "active" : ""}" data-followup-scope="mine">${firstName}'s follow-ups (${myCount})</button><button type="button" class="mini-btn owner-chip ${followUpScope === "unclaimed" ? "active" : ""}" data-followup-scope="unclaimed">🔓 Unclaimed follow-ups (${unclaimedCount})</button></div><div class="wix-filter-bar"><button type="button" class="mini-btn owner-chip ${followUpUrgency === "all" ? "active" : ""}" data-followup-urgency="all">All urgency (${scoped.length})</button><button type="button" class="mini-btn owner-chip ${followUpUrgency === "overdue" ? "active" : ""}" data-followup-urgency="overdue">🔥 Overdue (${scoped.filter(overdue).length})</button><button type="button" class="mini-btn owner-chip ${followUpUrgency === "2h" ? "active" : ""}" data-followup-urgency="2h">⚡ Next 2 hours (${scoped.filter(isNext2h).length})</button><button type="button" class="mini-btn owner-chip ${followUpUrgency === "today" ? "active" : ""}" data-followup-urgency="today">📅 Today (${scoped.filter(isDueToday).length})</button><button type="button" class="mini-btn owner-chip ${followUpUrgency === "tomorrow" ? "active" : ""}" data-followup-urgency="tomorrow">🌅 Tomorrow (${scoped.filter(isTomorrow).length})</button></div>`;
  const overdueList = all.filter(overdue);
  const todayList = all.filter(isDueToday);
  const upcomingList = all.filter((l) => !overdue(l) && !isDueToday(l));
  return `${filterBar}<div class="grid-three">${[
    ["Needs attention", overdueList],
    ["Due today", todayList],
    ["Coming up", upcomingList],
  ]
    .map(
      ([title, list]) =>
        `<section class="panel"><div class="panelhead"><h2>${title}</h2><span class="pill">${list.length}</span></div><div class="panelbody">${list.map(followRow).join("") || empty("You’re all caught up", "Scheduled follow-ups will appear here.")}</div></section>`,
    )
    .join("")}</div>`;
}
const can = (key) =>
  Boolean(
    state.user &&
    (state.user.role === "admin" || state.user.permissions?.[key] !== false),
  );
function team() {
  return `<div class="teamgrid">${state.users
    .map((u) => {
      const leads = active().filter((l) => l.ownerId === u.id);
      return `<article class="panel teamcard"><div class="avatar">${initials(u.name)}</div><h2>${esc(u.name)}</h2><p>${esc(u.email)}</p><div class="team-pills"><span class="pill">${u.role} · ${u.active ? "Active" : "Inactive"}</span><span class="pill ${u.twoFactorEnabled ? "mfa-on" : ""}">2FA: ${u.twoFactorEnabled ? "On" : "Off"}</span></div><div class="stats"><span><strong>${leads.length}</strong><br><span class="sub small">Assigned leads</span></span><span><strong>${money(leads.filter((l) => l.stage === "Won").reduce((s, l) => s + l.value, 0))}</strong><br><span class="sub small">Won revenue</span></span></div><div class="actions"><button data-edit-user="${u.id}">Edit account & access</button>${u.id !== state.user.id ? `<button data-user="${u.id}">${u.active ? "Deactivate" : "Activate"} access</button>` : ""}</div></article>`;
    })
    .join("")}</div>`;
}
function bind() {
  if (!can("createLeads"))
    app.querySelectorAll('[data-action="new"]').forEach((b) => {
      b.disabled = true;
      b.title = "Lead creation disabled by administrator";
    });
  if (!can("editLeads"))
    app.querySelectorAll("[data-stage]").forEach((b) => (b.disabled = true));
  app.onclick = async (e) => {
    const el = e.target.closest("button");
    if (!e.target.closest(".notif-wrap") && notifOpen) {
      notifOpen = false;
      renderNotifPanel();
    }
    if (!el) return;
    try {
      if (el.dataset.page) navigate(el.dataset.page);
      else if (el.dataset.lead) {
        if (notifOpen) {
          notifOpen = false;
          renderNotifPanel();
        }
        const ack = readNotifSet("orbit_notif_ack");
        if (ack && !ack.has("web:" + el.dataset.lead)) {
          ack.add("web:" + el.dataset.lead);
          writeNotifSet("orbit_notif_ack", ack);
          updateNotifUI();
        }
        await claimAndOpenLead(el.dataset.lead);
      } else if (el.dataset.leadPage) {
        leadPage = Math.max(1, Number(el.dataset.leadPage) || 1);
        refreshLeadList();
      } else if (el.dataset.websiteChip !== undefined) {
        websiteFilter = el.dataset.websiteChip;
        leadPage = 1;
        render();
      } else if (el.dataset.copyHook) {
        try {
          await navigator.clipboard.writeText(el.dataset.copyHook);
          toast("Webhook URL copied");
        } catch {
          toast("Copy failed — select and copy the URL manually");
        }
      } else if (el.dataset.testWebsite) {
        el.disabled = true;
        await api("/website-config/test", "POST", {
          siteId: el.dataset.testWebsite,
        });
        await refresh();
        toast("Test website lead added");
      } else if (el.dataset.unclaim) {
        el.disabled = true;
        await api("/leads/" + el.dataset.unclaim + "/unclaim", "POST", {});
        await refresh();
        toast("Lead returned to unclaimed pool");
      } else if (el.dataset.removeWix !== undefined) {
        const row = el.closest("[data-wix-row]");
        if (row) row.remove();
      } else if (el.dataset.followupScope) {
        followUpScope = el.dataset.followupScope;
        render();
      } else if (el.dataset.followupUrgency) {
        followUpUrgency = el.dataset.followupUrgency;
        render();
      } else if (el.dataset.openTpl) {
        openTemplatePicker(el.dataset.openTpl, el.dataset.tplChannel || "whatsapp");
      } else if (el.dataset.copyContact) {
        try {
          await navigator.clipboard.writeText(el.dataset.copyContact);
          toast("Copied: " + el.dataset.copyContact);
        } catch {
          toast("Contact: " + el.dataset.copyContact);
        }
      } else if (el.id === "bulk-clear-btn") {
        selectedLeadIds.clear();
        refreshLeadList();
      } else if (el.dataset.bulkAction) {
        const action = el.dataset.bulkAction;
        const ids = Array.from(selectedLeadIds);
        if (!ids.length) return;
        if (action === "delete" && !el.dataset.confirm) {
          el.dataset.confirm = "1";
          el.textContent = `Confirm delete (${ids.length})`;
          return;
        }
        const body = { ids, action };
        if (action === "stage") body.stage = $("#bulk-stage-select")?.value || "";
        if (action === "followUp") {
          const val = $("#bulk-followup-input")?.value || "";
          body.followUpAt = val ? new Date(val).toISOString() : "";
        }
        el.disabled = true;
        const res = await api("/leads/bulk-action", "POST", body);
        selectedLeadIds.clear();
        await refresh();
        toast(`Updated ${res.count || ids.length} lead(s)`);
      } else if (el.dataset.quickSnoozeHours) {
        const l = state.leads.find((x) => x.id === el.dataset.quickSnoozeHours);
        if (!l) return;
        el.disabled = true;
        const hours = Number(el.dataset.hours || 2);
        const nextFollowUp = new Date(Date.now() + hours * 3600000).toISOString();
        const res = await api("/leads/" + l.id, "PATCH", {
          followUpAt: nextFollowUp,
          updatedAt: l.updatedAt,
        });
        if (res?.lead) { upsertLocalLead(res.lead); render(); } else await refresh();
        toast(`Follow-up rescheduled +${hours}h`);
      } else if (el.dataset.ownerChip !== undefined) {
        ownerFilter = el.dataset.ownerChip;
        leadPage = 1;
        if ($("#owner-filter")) $("#owner-filter").value = ownerFilter;
        refreshLeadList();
      } else if (el.dataset.quickDone) {
        const l = state.leads.find((x) => x.id === el.dataset.quickDone);
        if (!l) return;
        el.disabled = true;
        const res = await api("/leads/" + l.id + "/activities", "POST", {
          type: "follow-up",
          text: "Follow-up completed",
          completeFollowUp: true,
          updatedAt: l.updatedAt,
        });
        if (res?.lead) { upsertLocalLead(res.lead); render(); } else await refresh();
        toast("Follow-up marked complete");
      } else if (el.dataset.quickSnooze) {
        const l = state.leads.find((x) => x.id === el.dataset.quickSnooze);
        if (!l) return;
        el.disabled = true;
        const days = Number(el.dataset.days || 1);
        const baseTime =
          l.followUpAt && Date.parse(l.followUpAt) > Date.now()
            ? Date.parse(l.followUpAt)
            : Date.now();
        const nextFollowUp = new Date(baseTime + days * 86400000).toISOString();
        const res = await api("/leads/" + l.id, "PATCH", {
          followUpAt: nextFollowUp,
          updatedAt: l.updatedAt,
        });
        if (res?.lead) { upsertLocalLead(res.lead); render(); } else await refresh();
        toast(`Follow-up rescheduled +${days}d`);
      } else if (el.dataset.editUser) openUser(el.dataset.editUser);
      else if (el.dataset.user) {
        el.disabled = true;
        const u = state.users.find((u) => u.id === el.dataset.user);
        await api("/users/" + u.id, "PATCH", { active: !u.active });
        await refresh();
        toast("Team access updated");
      } else
        switch (el.dataset.action) {
          case "new":
            openLead();
            break;
          case "import-csv":
            openImportCsv();
            break;
          case "customize-fields":
            openCustomizeFields();
            break;
          case "manage-templates":
            openManageTemplates();
            break;
          case "notifications":
            notifOpen = !notifOpen;
            renderNotifPanel();
            break;
          case "enable-browser-notifs":
            if (typeof Notification !== "undefined") {
              const perm = await Notification.requestPermission();
              if (perm === "granted") {
                await ensureServiceWorkerAndPush();
                await showDesktopAlert(
                  "🔔 Orbit CRM Desktop Alerts Active",
                  "Website leads & follow-ups will now pop up on top of all apps.",
                  "orbit-enabled-" + Date.now(),
                );
                playNotifChime();
                toast("Desktop priority alerts enabled");
              }
              render();
            }
            break;
          case "dismiss-push-banner":
            pushBannerDismissed = true;
            render();
            break;
          case "test-desktop-alert":
            el.disabled = true;
            await ensureServiceWorkerAndPush();
            await api("/push/test", "POST", {});
            await showDesktopAlert(
              "🔔 Orbit CRM Priority Alert Test",
              "This popup appears on top of Gmail, Files & Desktop whenever a website lead arrives.",
              "orbit-test-local-" + Date.now(),
            );
            playNotifChime();
            toast("Test Windows alert sent");
            break;
          case "toggle-notif-sound":
            try {
              localStorage.setItem(
                "orbit_notif_sound",
                notifSoundEnabled() ? "off" : "on",
              );
            } catch {}
            renderNotifPanel();
            break;
          case "toggle-hide-unclaimed":
            hideUnclaimed = !hideUnclaimed;
            leadPage = 1;
            refreshLeadList();
            break;
          case "jump-page": {
            const inp = $("#page-jump-input");
            const maxP = Math.max(1, Number(el.dataset.maxPage) || 1);
            const targetP = Math.min(maxP, Math.max(1, Math.round(Number(inp?.value || 1))));
            leadPage = targetP;
            refreshLeadList();
            break;
          }
          case "toggle-wix-setup":
            websiteSetupOpen = !websiteSetupOpen;
            render();
            break;
          case "add-website-row": {
            const listEl = $("#wix-sites-list");
            if (!listEl) break;
            const idx = listEl.querySelectorAll("[data-wix-row]").length;
            const secret = state.websiteConfig?.webhookSecret || "";
            const newId = "site_" + (idx + 1);
            const hookUrl = `${location.origin}/api/webhooks/website?site=${encodeURIComponent(newId)}&token=${encodeURIComponent(secret)}`;
            const activeUsers = state.users.filter((u) => u.active);
            listEl.insertAdjacentHTML(
              "beforeend",
              `<div class="wix-site-card" data-wix-row="${idx}"><div class="wix-site-fields"><label class="field">Website name *<input name="name_${idx}" required value="Website ${idx + 1}" placeholder="Website name"></label><label class="field">Domain (optional)<input name="domain_${idx}" value="" placeholder="e.g. mysite.com"></label><label class="field">Default service<select name="service_${idx}"><option value="">Auto / None</option>${options(["Recruitment", "BGV"], "")}</select></label><label class="field">Assign to<select name="owner_${idx}"><option value="">Primary Admin</option>${activeUsers.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join("")}</select></label></div><input type="hidden" name="id_${idx}" value="${esc(newId)}"><div class="wix-hook-row"><code class="wix-hook-url">${esc(hookUrl)}</code><div class="actions"><button type="button" class="mini-btn" data-copy-hook="${esc(hookUrl)}">📋 Copy URL</button><button type="button" class="mini-btn danger-btn" data-remove-wix="${idx}">✕</button></div></div></div>`,
            );
            break;
          }
          case "rotate-webhook-secret":
            el.disabled = true;
            await api("/website-config/rotate-secret", "POST", {});
            await refresh();
            toast("Webhook token rotated — update URLs on Wix");
            break;
          case "mark-notifs-read": {
            const ack = readNotifSet("orbit_notif_ack");
            const { urgent, websiteAlerts } = notifItems();
            for (const item of urgent) ack.add(item.key);
            for (const item of websiteAlerts) ack.add(item.key);
            writeNotifSet("orbit_notif_ack", ack);
            hideAlertBanner();
            updateNotifUI();
            toast("Notifications marked read");
            break;
          }
          case "storage":
            openStorageModal();
            break;
          case "my-2fa":
            openMy2FA();
            break;
          case "my-password":
            openMyPassword();
            break;
          case "refresh":
            el.disabled = true;
            await refresh();
            toast("Workspace refreshed");
            break;
          case "logout":
            el.disabled = true;
            await api("/logout", "POST");
            login();
            navigate("Overview", true);
            break;
          case "add-user":
            openUser();
            break;
          case "export":
            exportCsv();
            break;
        }
    } catch (err) {
      toast(err.message);
    } finally {
      if (el.isConnected) el.disabled = false;
    }
  };
  let searchTimer = null;
  $("#search")?.addEventListener("input", (e) => {
    query = e.target.value;
    leadPage = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refreshLeadList, 120);
  });
  syncTableScrollbars();
  $("#service-filter")?.addEventListener("change", (e) => {
    serviceFilter = e.target.value;
    leadPage = 1;
    refreshLeadList();
  });
  $("#stage-filter")?.addEventListener("change", (e) => {
    stageFilter = e.target.value;
    leadPage = 1;
    refreshLeadList();
  });
  $("#priority-filter")?.addEventListener("change", (e) => {
    priorityFilter = e.target.value;
    leadPage = 1;
    refreshLeadList();
  });
  $("#owner-filter")?.addEventListener("change", (e) => {
    ownerFilter = e.target.value;
    leadPage = 1;
    refreshLeadList();
  });
  $("#archive-filter")?.addEventListener("change", (e) => {
    archived = e.target.value === "true";
    leadPage = 1;
    refreshLeadList();
  });
  $("#sort-filter")?.addEventListener("change", (e) => {
    sortBy = e.target.value;
    leadPage = 1;
    refreshLeadList();
  });
  app.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target?.id === "page-jump-input") {
      e.preventDefault();
      app.querySelector('[data-action="jump-page"]')?.click();
    } else if (
      e.key === "/" &&
      !["INPUT", "TEXTAREA", "SELECT"].includes(e.target?.tagName) &&
      !modal.open
    ) {
      const s = $("#search") || $("#pipeline-search");
      if (s) {
        e.preventDefault();
        s.focus();
      }
    }
  });
  app.addEventListener("change", (e) => {
    if (e.target?.id === "select-all-leads") {
      const checked = e.target.checked;
      app.querySelectorAll(".lead-select-cb").forEach((cb) => {
        if (checked) selectedLeadIds.add(cb.dataset.selectLead);
        else selectedLeadIds.delete(cb.dataset.selectLead);
        cb.checked = checked;
      });
      if ($("#bulk-bar-wrap")) $("#bulk-bar-wrap").innerHTML = bulkActionBar();
    } else if (e.target?.classList?.contains("lead-select-cb")) {
      const id = e.target.dataset.selectLead;
      if (e.target.checked) selectedLeadIds.add(id);
      else selectedLeadIds.delete(id);
      if ($("#bulk-bar-wrap")) $("#bulk-bar-wrap").innerHTML = bulkActionBar();
    }
  });
  $("#website-config-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button.primary");
    if ($("#wix-config-error")) $("#wix-config-error").textContent = "";
    const rows = Array.from(e.target.querySelectorAll("[data-wix-row]"));
    const websites = rows.map((row, idx) => {
      const i = row.dataset.wixRow;
      return {
        id: (row.querySelector(`[name="id_${i}"]`)?.value || `site_${idx + 1}`).trim(),
        name: (row.querySelector(`[name="name_${i}"]`)?.value || "").trim(),
        domain: (row.querySelector(`[name="domain_${i}"]`)?.value || "").trim(),
        defaultService: row.querySelector(`[name="service_${i}"]`)?.value || "",
        defaultOwnerId: row.querySelector(`[name="owner_${i}"]`)?.value || "",
        active: true,
      };
    });
    const businessEmailOnly = Boolean(
      e.target.querySelector('[name="businessEmailOnly"]')?.checked,
    );
    btn.disabled = true;
    try {
      await api("/website-config", "PATCH", { websites, businessEmailOnly });
      await refresh();
      toast("Website settings saved");
    } catch (err) {
      if ($("#wix-config-error")) $("#wix-config-error").textContent = err.message;
      else toast(err.message);
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });
  $("#pipeline-search")?.addEventListener("input", (e) => {
    pipelineQuery = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const input = $("#pipeline-search");
    if (input) {
      input.focus();
      input.setSelectionRange(pos, pos);
    }
  });
  $("#pipeline-owner")?.addEventListener("change", (e) => {
    pipelineOwner = e.target.value;
    render();
  });

  const board = $("#pipeline-board");
  if (board && can("editLeads")) {
    let draggedId = "";
    board.addEventListener("dragstart", (e) => {
      const card = e.target.closest("[data-drag-lead]");
      if (!card) return;
      draggedId = card.dataset.dragLead;
      card.classList.add("dragging");
      e.dataTransfer?.setData("text/plain", draggedId);
    });
    board.addEventListener("dragend", (e) => {
      const card = e.target.closest("[data-drag-lead]");
      if (card) card.classList.remove("dragging");
      board
        .querySelectorAll(".column.drag-over")
        .forEach((c) => c.classList.remove("drag-over"));
    });
    board.addEventListener("dragover", (e) => {
      const col = e.target.closest("[data-drop-stage]");
      if (!col || !draggedId) return;
      e.preventDefault();
      col.classList.add("drag-over");
    });
    board.addEventListener("dragleave", (e) => {
      const col = e.target.closest("[data-drop-stage]");
      if (col && !col.contains(e.relatedTarget))
        col.classList.remove("drag-over");
    });
    board.addEventListener("drop", async (e) => {
      const col = e.target.closest("[data-drop-stage]");
      if (!col) return;
      e.preventDefault();
      col.classList.remove("drag-over");
      const id = draggedId || e.dataTransfer?.getData("text/plain");
      draggedId = "";
      const nextStage = col.dataset.dropStage;
      const l = state.leads.find((x) => x.id === id);
      if (!l || !nextStage || l.stage === nextStage) return;
      try {
        const res = await api("/leads/" + l.id, "PATCH", {
          stage: nextStage,
          updatedAt: l.updatedAt,
        });
        if (res?.lead) { upsertLocalLead(res.lead); render(); } else await refresh();
        if (nextStage === "Won") openWonModal(l.id);
        else toast("Pipeline updated");
      } catch (err) {
        toast(err.message);
      }
    });
  }

  app.onchange = async (e) => {
    if (e.target.dataset.stage) {
      const l = state.leads.find((l) => l.id === e.target.dataset.stage);
      const nextStage = e.target.value;
      e.target.disabled = true;
      try {
        const res = await api("/leads/" + l.id, "PATCH", {
          stage: nextStage,
          updatedAt: l.updatedAt,
        });
        if (res?.lead) {
          upsertLocalLead(res.lead);
          if (page === "Pipeline") render();
          else refreshLeadList();
        } else {
          await refresh();
        }
        if (nextStage === "Won") openWonModal(l.id);
        else toast("Pipeline updated");
      } catch (err) {
        e.target.value = l.stage;
        toast(err.message);
      } finally {
        if (e.target.isConnected) e.target.disabled = !can("editLeads");
      }
    }
  };
}
function field(
  label,
  name,
  value = "",
  type = "text",
  wide = false,
  extra = "",
  isRequired = false,
) {
  return `<label class="field ${wide ? "wide" : ""}">${label}<input name="${name}" type="${type}" value="${esc(value)}" ${isRequired ? "required" : ""} ${type === "number" ? 'min="0" max="1000000000000" step="0.01"' : ""} ${extra}></label>`;
}
function localDate(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  const d = new Date(value);
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function localDateOnly(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  const d = new Date(value);
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
function show(html) {
  modal.close();
  modal.innerHTML = html;
  const heading = modal.querySelector("h1, h2");
  heading.id = "dialog-title";
  modal.setAttribute("aria-labelledby", heading.id);
  modal.showModal();
  enhancePasswords(modal);
  modal.querySelector("[data-close]").onclick = () => modal.close();
}
function customFieldHtml(cf, value = "", allowDelete = false) {
  const inputId = "cf_input_" + cf.id;
  const req = Boolean(cf.required);
  const labelText = esc(cf.label) + (req ? " *" : "");
  const input =
    cf.type === "textarea"
      ? `<textarea id="${esc(inputId)}" name="cf_${esc(cf.id)}" ${req ? "required" : ""}>${esc(value)}</textarea>`
      : `<input id="${esc(inputId)}" name="cf_${esc(cf.id)}" type="${cf.type === "number" ? "number" : cf.type === "date" ? "date" : "text"}" value="${esc(value)}" ${req ? "required" : ""}>`;
  return `<div class="field ${cf.type === "textarea" ? "wide" : ""}" data-cf-field="${esc(cf.id)}"><div class="cf-labelrow"><label for="${esc(inputId)}">${labelText}</label>${allowDelete ? `<button type="button" class="cf-remove" data-remove-cf="${esc(cf.id)}" aria-label="Remove ${esc(cf.label)}" title="Remove field from workspace">✕</button>` : ""}</div>${input}</div>`;
}
function openCustomizeFields(reopenLeadId = null, scope = "lead") {
  if (!can("createLeads") && !can("editLeads"))
    return toast("Field customization disabled");
  const admin = isAdmin();
  const isWonScope = scope === "won_recruitment" || scope === "won_bgv";
  const wonSvcKey = scope === "won_bgv" ? "bgv" : "recruitment";
  const stdFields = isWonScope
    ? state.wonConfig?.[wonSvcKey]?.length
      ? state.wonConfig[wonSvcKey]
      : DEFAULT_WON_DEFS[wonSvcKey]
    : (state.fieldConfig && state.fieldConfig.length
        ? state.fieldConfig
        : DEFAULT_FIELDS
      ).filter((f) => admin || !f.adminOnly);
  const customList = isWonScope
    ? state.wonCustomFields?.[wonSvcKey] || []
    : state.customFields || [];
  const cfgEndpoint = isWonScope ? "/won-config/" + wonSvcKey : "/field-config";
  const cfEndpoint = isWonScope
    ? "/won-custom-fields/" + wonSvcKey
    : "/custom-fields";
  const titleText =
    scope === "won_bgv"
      ? "Customize BGV Won fields"
      : scope === "won_recruitment"
        ? "Customize Recruitment Won fields"
        : "Customize lead fields";
  const backLabel = isWonScope ? "← Back to Won form" : "← Back to lead";
  const returnToCaller = () => {
    if (scope === "won_bgv") openWonModal(reopenLeadId, "BGV");
    else if (scope === "won_recruitment")
      openWonModal(reopenLeadId, "Recruitment");
    else openLead(reopenLeadId === "new" ? undefined : reopenLeadId);
  };
  show(
    `<div class="modalhead"><div><div class="eyebrow">FORM BUILDER</div><h2>${esc(titleText)}</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><p class="sub">Rename fields, set which ones are Mandatory or Optional, or remove/restore fields across the workspace.</p><form id="std-fields-form" class="sectiongap"><h2>Standard fields</h2><div class="cf-admin-list">${stdFields
      .map(
        (f) =>
          `<div class="cf-admin-row ${f.hidden ? "is-hidden" : ""}" data-std-row="${esc(f.key)}"><input class="cf-name-input" name="label_${esc(f.key)}" value="${esc(f.label)}" maxlength="80" required aria-label="Field name for ${esc(f.key)}"><label class="cf-chk"><input type="checkbox" name="req_${esc(f.key)}" ${f.required ? "checked" : ""} ${f.hidden ? "disabled" : ""}> Mandatory</label><input type="hidden" name="hid_${esc(f.key)}" value="${f.hidden ? "1" : "0"}"><button type="button" class="mini-btn ${f.hidden ? "" : "danger"}" data-toggle-std="${esc(f.key)}">${f.hidden ? "Restore" : "Delete"}</button></div>`,
      )
      .join(
        "",
      )}</div><p class="error" id="std-fields-error" role="alert"></p><div class="modalfoot">${reopenLeadId !== null ? `<button type="button" id="back-to-lead-btn">${backLabel}</button>` : "<span></span>"}<button class="primary">Save field settings →</button></div></form><div class="sectiongap"><h2>Your custom fields</h2><form id="new-custom-field-form" class="cf-box"><input type="text" id="cf-mgr-label" maxlength="60" required placeholder="Add new field (e.g. Budget, City)" aria-label="New custom field name"><select id="cf-mgr-type" aria-label="New custom field type"><option value="text">Text</option><option value="number">Number</option><option value="date">Date</option><option value="textarea">Long text</option></select><label class="cf-chk"><input type="checkbox" id="cf-mgr-req"> Mandatory</label><button class="primary mini-btn">＋ Add</button></form><div class="cf-admin-list sectiongap" id="cf-mgr-list">${
      customList.length
        ? customList
            .map(
              (cf) =>
                `<div class="cf-admin-row ${cf.hidden ? "is-hidden" : ""}" data-cf-row="${esc(cf.id)}"><input class="cf-name-input" value="${esc(cf.label)}" maxlength="60" aria-label="Rename ${esc(cf.label)}"><span class="pill">${esc(cf.type)}</span><label class="cf-chk"><input type="checkbox" class="cf-req-input" ${cf.required ? "checked" : ""}> Mandatory</label><button type="button" class="mini-btn" data-save-cf="${esc(cf.id)}">Save</button>${admin ? `<button type="button" class="mini-btn danger" data-del-cf="${esc(cf.id)}">Delete</button>` : `<button type="button" class="mini-btn ${cf.hidden ? "" : "danger"}" data-hide-cf="${esc(cf.id)}">${cf.hidden ? "Restore" : "Remove"}</button>`}</div>`,
            )
            .join("")
        : '<p class="sub small">No custom fields added yet.</p>'
    }</div></div></div>`,
  );
  modal.querySelectorAll("[data-toggle-std]").forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.toggleStd;
      const row = modal.querySelector(`[data-std-row="${key}"]`);
      const hid = row?.querySelector(`[name="hid_${key}"]`);
      const reqChk = row?.querySelector(`[name="req_${key}"]`);
      if (!row || !hid) return;
      const willHide = hid.value !== "1";
      hid.value = willHide ? "1" : "0";
      row.classList.toggle("is-hidden", willHide);
      if (reqChk) {
        if (willHide) reqChk.checked = false;
        reqChk.disabled = willHide;
      }
      btn.textContent = willHide ? "Restore" : "Delete";
      btn.classList.toggle("danger", !willHide);
    };
  });
  const applyCfList = (res) => {
    if (isWonScope)
      state.wonCustomFields = res.wonCustomFields || state.wonCustomFields;
    else state.customFields = res.customFields || [];
  };
  $("#back-to-lead-btn")?.addEventListener("click", returnToCaller);
  $("#std-fields-form").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    if ($("#std-fields-error")) $("#std-fields-error").textContent = "";
    try {
      const form = new FormData(e.target);
      const fields = stdFields.map((f) => ({
        key: f.key,
        label: String(form.get("label_" + f.key) || "").trim(),
        required: form.get("req_" + f.key) === "on",
        hidden: form.get("hid_" + f.key) === "1",
      }));
      const res = await api(cfgEndpoint, "PATCH", { fields });
      if (isWonScope) state.wonConfig = res.wonConfig || state.wonConfig;
      else state.fieldConfig = res.fieldConfig || [];
      if (reopenLeadId !== null) {
        render();
        returnToCaller();
      } else {
        await afterSave("Field settings saved");
      }
    } catch (err) {
      if ($("#std-fields-error"))
        $("#std-fields-error").textContent = err.message;
      else toast(err.message);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  };
  $("#new-custom-field-form").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button");
    btn.disabled = true;
    try {
      const label = $("#cf-mgr-label").value.trim();
      const type = $("#cf-mgr-type").value;
      const required = $("#cf-mgr-req").checked;
      const res = await api(cfEndpoint, "POST", { label, type, required });
      applyCfList(res);
      toast(`Added "${res.field.label}"`);
      if (state.user) render();
      openCustomizeFields(reopenLeadId, scope);
    } catch (err) {
      toast(err.message);
      if (btn.isConnected) btn.disabled = false;
    }
  };
  $("#cf-mgr-list").onclick = async (e) => {
    const saveBtn = e.target.closest("[data-save-cf]");
    const delBtn = e.target.closest("[data-del-cf]");
    const hideBtn = e.target.closest("[data-hide-cf]");
    if (saveBtn) {
      const cfId = saveBtn.dataset.saveCf;
      const row = saveBtn.closest("[data-cf-row]");
      const label = row.querySelector(".cf-name-input").value.trim();
      const required = row.querySelector(".cf-req-input").checked;
      saveBtn.disabled = true;
      try {
        const res = await api(`${cfEndpoint}/${cfId}`, "PATCH", {
          label,
          required,
        });
        applyCfList(res);
        toast(`Saved "${label}"`);
        if (state.user) render();
        openCustomizeFields(reopenLeadId, scope);
      } catch (err) {
        toast(err.message);
        if (saveBtn.isConnected) saveBtn.disabled = false;
      }
    } else if (delBtn) {
      const cfId = delBtn.dataset.delCf;
      delBtn.disabled = true;
      try {
        const res = await api(`${cfEndpoint}/${cfId}`, "DELETE");
        applyCfList(res);
        toast("Custom field deleted");
        if (state.user) render();
        openCustomizeFields(reopenLeadId, scope);
      } catch (err) {
        toast(err.message);
        if (delBtn.isConnected) delBtn.disabled = false;
      }
    } else if (hideBtn) {
      const cfId = hideBtn.dataset.hideCf;
      const row = hideBtn.closest("[data-cf-row]");
      const isHidden = row.classList.contains("is-hidden");
      hideBtn.disabled = true;
      try {
        const res = await api(`${cfEndpoint}/${cfId}`, "PATCH", {
          hidden: !isHidden,
        });
        applyCfList(res);
        toast(isHidden ? "Custom field restored" : "Custom field removed");
        if (state.user) render();
        openCustomizeFields(reopenLeadId, scope);
      } catch (err) {
        toast(err.message);
        if (hideBtn.isConnected) hideBtn.disabled = false;
      }
    }
  };
}
function openWonModal(id, forcedSvc = "") {
  const l = state.leads.find((x) => x.id === id);
  if (!l) return toast("Lead not found");
  const svc =
    forcedSvc === "BGV" || forcedSvc === "Recruitment"
      ? forcedSvc
      : l.service === "BGV" || l.wonDetails?.service === "BGV"
        ? "BGV"
        : "Recruitment";
  const svcKey = svc.toLowerCase();
  const prev =
    l.wonDetails && l.wonDetails.service === svc ? l.wonDetails : {};
  const admin = isAdmin();
  const cfList = (state.wonCustomFields?.[svcKey] || []).filter((cf) => !cf.hidden);
  const cfHtml = cfList
    .map((cf) => customFieldHtml(cf, prev.customFields?.[cf.id] || "", admin))
    .join("");
  const wonField = (key, value = "", type = "text", wide = false, extra = "") => {
    const cfg = wonCfg(svc, key);
    if (cfg.hidden) return "";
    return field(
      esc(cfg.label) + (cfg.required ? " *" : ""),
      key,
      value,
      type,
      wide,
      extra,
      cfg.required,
    );
  };

  let pendingResume = undefined;
  let clearResume = false;
  const currentResume = prev.resume || null;

  let bodyHtml = "";
  if (svc === "Recruitment") {
    const resumeCfg = wonCfg("Recruitment", "resume");
    const resumeHtml = resumeCfg.hidden
      ? ""
      : `<div class="field wide"><span class="field-lbl">${esc(resumeCfg.label)}${resumeCfg.required ? " *" : ""}</span><div class="won-resume-box"><input type="file" id="won-resume-input" accept=".pdf,.doc,.docx,.txt,.png,.jpg,.jpeg" aria-label="${esc(resumeCfg.label)}"><div id="won-resume-status" class="won-resume-status sub small">${currentResume ? `Attached: <strong>${esc(currentResume.name)}</strong> (${esc(formatBytes(currentResume.size))}) <button type="button" class="mini-btn" id="won-resume-dl">↓ Download</button> <button type="button" class="mini-btn danger" id="won-resume-clear">Remove</button>` : "Optional PDF, Word doc, text, or image (max 2 MB)"}</div></div></div>`;
    const mgrList = state.users
      .filter((u) => u.active)
      .map((u) => `<option value="${esc(u.name)}">`)
      .join("");
    bodyHtml = `<div class="formgrid">${wonField("dealPercent", prev.dealPercent || "", "text", false, 'placeholder="e.g. 8.33"')}${wonField("replacementPeriod", prev.replacementPeriod || "", "text", false, 'placeholder="e.g. 90 days"')}${wonField("assignedManager", prev.assignedManager || "", "text", false, 'list="won-manager-list" placeholder="Select or type manager name"')}${wonField("workingStartDate", prev.workingStartDate || "", "date")}${resumeHtml}<div id="won-custom-fields-wrap">${cfHtml}</div></div><datalist id="won-manager-list">${mgrList}</datalist>`;
  } else {
    const checksCfg = wonCfg("BGV", "checks");
    const prevByName = new Map(
      (prev.checks || []).map((c) => [c.name, c]),
    );
    const masterNames = state.wonConfig?.bgvChecks || DEFAULT_BGV_CHECKS;
    const checksHtml = checksCfg.hidden
      ? ""
      : `<div class="sectiongap"><div class="won-checks-head"><h2>${esc(checksCfg.label)}${checksCfg.required ? " *" : ""}</h2><span class="sub small">Tick each finalized check and enter its price</span></div><div class="bgv-checks-grid" id="won-checks-list">${masterNames
          .map((name) => {
            const old = prevByName.get(name);
            const checked = Boolean(old?.selected);
            const price = old?.price ? String(old.price) : "";
            return `<div class="bgv-check-row" data-bgv-row><label class="bgv-check-label"><input type="checkbox" class="bgv-check-box" data-check-name="${esc(name)}" ${checked ? "checked" : ""}><span>${esc(name)}</span></label><input type="number" class="bgv-check-price" min="0" step="0.01" placeholder="Price ₹" value="${esc(price)}" aria-label="Price for ${esc(name)}"></div>`;
          })
          .join("")}</div><div class="bgv-total-bar" id="bgv-total-bar"><span>Selected checks: <strong id="bgv-selected-count">0</strong></span><strong>Total Checks Price: <span id="bgv-checks-total">₹0</span></strong></div></div>`;
    bodyHtml = `<div class="formgrid">${wonField("dealPercent", prev.dealPercent || "", "text", false, 'placeholder="e.g. 10"')}<div id="won-custom-fields-wrap">${cfHtml}</div></div>${checksHtml}`;
  }

  const cfBuilder = `<div class="cf-builder"><div class="cf-builder-actions"><button type="button" class="mini-btn" id="won-add-cf-toggle">＋ Add your own field</button><button type="button" class="mini-btn" id="won-customize-btn">⚙ Customize Won fields</button></div><div id="won-add-cf-box" class="cf-box" hidden><input type="text" id="won-new-cf-label" maxlength="60" placeholder="Field name" aria-label="New Won field name"><select id="won-new-cf-type" aria-label="New Won field type"><option value="text">Text</option><option value="number">Number</option><option value="date">Date</option><option value="textarea">Long text</option></select><label class="cf-chk"><input type="checkbox" id="won-new-cf-req"> Mandatory</label><button type="button" class="primary mini-btn" id="won-save-cf-btn">Add field</button><button type="button" class="mini-btn" id="won-cancel-cf-btn">Cancel</button></div></div>`;

  show(
    `<div class="modalhead"><div><div class="eyebrow">DEAL WON HANDOVER · ${esc(svc.toUpperCase())}</div><h1>${esc(leadTitle(l))}</h1></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><form id="won-form"><div class="won-svc-bar"><label class="field">Deal service<select id="won-service-select">${options(["Recruitment", "BGV"], svc)}</select></label><span class="sub small">Lead marked Won — fill closing & handover details below.</span></div>${bodyHtml}${cfBuilder}<p class="error" id="form-error" role="alert"></p><div class="modalfoot"><button type="button" data-close>Skip for now</button><button class="primary">Save Won details →</button></div></form></div>`,
  );

  $("#won-service-select")?.addEventListener("change", (e) => {
    openWonModal(id, e.target.value);
  });
  $("#won-customize-btn")?.addEventListener("click", () => {
    openCustomizeFields(id, svc === "BGV" ? "won_bgv" : "won_recruitment");
  });
  $("#won-add-cf-toggle")?.addEventListener("click", () => {
    const box = $("#won-add-cf-box");
    if (!box) return;
    box.hidden = !box.hidden;
    if (!box.hidden) $("#won-new-cf-label")?.focus();
  });
  $("#won-cancel-cf-btn")?.addEventListener("click", () => {
    if ($("#won-add-cf-box")) $("#won-add-cf-box").hidden = true;
    if ($("#won-new-cf-label")) $("#won-new-cf-label").value = "";
  });
  $("#won-save-cf-btn")?.addEventListener("click", async (e) => {
    const label = ($("#won-new-cf-label")?.value || "").trim();
    if (!label) {
      formError($("#won-form"), "Enter a field name");
      return;
    }
    e.target.disabled = true;
    try {
      const res = await api("/won-custom-fields/" + svcKey, "POST", {
        label,
        type: $("#won-new-cf-type")?.value || "text",
        required: Boolean($("#won-new-cf-req")?.checked),
      });
      state.wonCustomFields = res.wonCustomFields || state.wonCustomFields;
      $("#won-custom-fields-wrap")?.insertAdjacentHTML(
        "beforeend",
        customFieldHtml(res.field, "", admin),
      );
      if ($("#won-new-cf-label")) $("#won-new-cf-label").value = "";
      if ($("#won-new-cf-req")) $("#won-new-cf-req").checked = false;
      if ($("#won-add-cf-box")) $("#won-add-cf-box").hidden = true;
      toast(`Added "${res.field.label}" to ${svc} Won form`);
    } catch (err) {
      formError($("#won-form"), err.message);
    } finally {
      e.target.disabled = false;
    }
  });

  $("#won-resume-dl")?.addEventListener("click", () => {
    downloadResumeFile(currentResume);
  });
  $("#won-resume-clear")?.addEventListener("click", () => {
    clearResume = true;
    pendingResume = null;
    if ($("#won-resume-input")) $("#won-resume-input").value = "";
    if ($("#won-resume-status"))
      $("#won-resume-status").textContent = "Resume will be removed on save.";
  });
  $("#won-resume-input")?.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2097152) {
      formError($("#won-form"), "Resume file must be 2 MB or smaller");
      e.target.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      pendingResume = {
        name: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        dataUrl: String(reader.result || ""),
      };
      clearResume = false;
      if ($("#won-resume-status"))
        $("#won-resume-status").innerHTML =
          `Ready to upload: <strong>${esc(file.name)}</strong> (${esc(formatBytes(file.size))})`;
    };
    reader.readAsDataURL(file);
  });

  const syncBgvTotal = () => {
    const rows = modal.querySelectorAll("[data-bgv-row]");
    let total = 0,
      count = 0;
    rows.forEach((row) => {
      const box = row.querySelector(".bgv-check-box");
      const priceInput = row.querySelector(".bgv-check-price");
      if (!box || !priceInput) return;
      if (box.checked) {
        count++;
        const n = Number(priceInput.value || 0);
        if (Number.isFinite(n) && n > 0) total += n;
      }
    });
    if ($("#bgv-selected-count"))
      $("#bgv-selected-count").textContent = String(count);
    if ($("#bgv-checks-total"))
      $("#bgv-checks-total").textContent = money(total);
  };
  if (svc === "BGV") {
    syncBgvTotal();
    $("#won-checks-list")?.addEventListener("input", (e) => {
      const row = e.target.closest("[data-bgv-row]");
      if (!row) return;
      if (e.target.classList.contains("bgv-check-price")) {
        const val = Number(e.target.value || 0);
        const box = row.querySelector(".bgv-check-box");
        if (box && val > 0) box.checked = true;
      }
      syncBgvTotal();
    });
    $("#won-checks-list")?.addEventListener("change", syncBgvTotal);
  }

  $("#won-form").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    try {
      const form = new FormData(e.target);
      const customFields = {};
      for (const [k, v] of form.entries()) {
        if (k.startsWith("cf_")) customFields[k.slice(3)] = String(v ?? "");
      }
      const payload = {
        service: svc,
        updatedAt: l.updatedAt,
        dealPercent: String(form.get("dealPercent") ?? "").trim(),
        customFields,
      };
      if (svc === "Recruitment") {
        payload.replacementPeriod = String(
          form.get("replacementPeriod") ?? "",
        ).trim();
        payload.assignedManager = String(
          form.get("assignedManager") ?? "",
        ).trim();
        payload.workingStartDate = String(
          form.get("workingStartDate") ?? "",
        ).trim();
        if (pendingResume) payload.resume = pendingResume;
        else if (clearResume) payload.clearResume = true;
        else if (
          wonCfg("Recruitment", "resume").required &&
          !wonCfg("Recruitment", "resume").hidden &&
          !currentResume
        ) {
          throw new Error(`${wonCfg("Recruitment", "resume").label} is required`);
        }
      } else {
        payload.checks = [...modal.querySelectorAll("[data-bgv-row]")].map(
          (row) => {
            const box = row.querySelector(".bgv-check-box");
            const priceInput = row.querySelector(".bgv-check-price");
            return {
              name: box.dataset.checkName,
              selected: box.checked,
              price: Number(priceInput.value || 0),
            };
          },
        );
      }
      await api("/leads/" + id + "/won", "PATCH", payload);
      await afterSave("Won deal details saved");
    } catch (err) {
      formError(e.target, err.message);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  };
}
function openLead(id, prefill = null) {
  if (id && !state.leads.some((lead) => lead.id === id))
    return toast("Lead is no longer available. Refresh the workspace.");
  if (!id && !can("createLeads")) return toast("Lead creation is disabled");
  const admin = isAdmin();
  const canModifyLead = id ? can("editLeads") : can("createLeads");
  const l = state.leads.find((l) => l.id === id) || {
    name: prefill?.name || "",
    company: prefill?.company || "",
    email: prefill?.email || "",
    phone: prefill?.phone || "",
    service: prefill?.service || forcedService(),
    source: prefill?.source || "",
    notes: prefill?.notes || "",
    stage: "New",
    priority: "Medium",
    ownerId: state.user.id,
    value: 0,
    tags: "",
    lostReason: "",
    expectedCloseAt: "",
    createdAt: "",
    customFields: {},
    activities: [],
  };
  const initialCreatedLocal = id ? localDate(l.createdAt) : "";
  const tel = telHref(l.phone);
  const wa = waHref(l.phone);
  const mail = l.email ? "mailto:" + l.email : "";
  const copyVal = l.phone || l.email || "";
  const quickContact = id
    ? `<div class="quick-contact">${tel ? `<a class="chip-link" href="${esc(tel)}">📞 Call ${esc(l.phone)}</a>` : ""}${l.service !== "BGV" ? '<button type="button" class="chip-link" id="open-wa-tpl">💬 WhatsApp</button>' : ""}<button type="button" class="chip-link" id="open-email-tpl">✉ Email</button>${copyVal ? `<button type="button" class="chip-link" id="copy-lead-contact">📋 Copy</button>` : ""}</div>`
    : "";
  const metaStrip = id
    ? `<div class="lead-meta">Created: <strong>${esc(date(l.createdAt))}</strong> · Updated: <strong>${esc(date(l.updatedAt))}</strong>${l.closedAt ? ` · Closed: <strong>${esc(date(l.closedAt))}</strong>` : ""}${l.websiteName || l.source === "Website" ? ` · Website: <strong>🌐 ${esc(l.websiteName || "Website")}</strong>` : ""}</div>`
    : "";
  const wonDetailsSummary =
    id && l.stage === "Won"
      ? (() => {
          const w = l.wonDetails;
          const parts = [];
          if (w?.dealPercent) parts.push(`Deal %: ${w.dealPercent}%`);
          if (w?.service === "BGV" || (!w && l.service === "BGV")) {
            const sel = (w?.checks || []).filter((c) => c.selected);
            if (sel.length || w?.checksTotal)
              parts.push(`${sel.length} checks · ${money(w?.checksTotal || 0)}`);
          } else {
            if (w?.replacementPeriod) parts.push(`Replacement: ${w.replacementPeriod}`);
            if (w?.assignedManager) parts.push(`Manager: ${w.assignedManager}`);
            if (w?.workingStartDate) parts.push(`Start: ${w.workingStartDate}`);
          }
          return `<div class="won-summary-bar"><div><strong>Won Handover Details</strong><div class="sub small">${parts.length ? esc(parts.join(" · ")) : "No closing details added yet."}</div></div><div class="actions">${w?.resume ? `<button type="button" class="mini-btn" id="lead-won-dl">↓ ${esc(w.resume.name)}</button>` : ""}<button type="button" class="mini-btn" id="open-won-btn">${w ? "✎ Edit Won details" : "＋ Fill Won details"}</button></div></div>`;
        })()
      : "";
  const cfHtml = (state.customFields || [])
    .filter((cf) => !cf.hidden)
    .map((cf) => customFieldHtml(cf, l.customFields?.[cf.id] || "", admin))
    .join("");
  const renderInput = (key, value, type = "text", wide = false, extra = "") => {
    const cfg = fieldCfg(key);
    if (cfg.hidden) return "";
    return field(
      esc(cfg.label) + (cfg.required ? " *" : ""),
      key,
      value,
      type,
      wide,
      extra,
      cfg.required,
    );
  };
  const renderSelect = (key, innerHtml) => {
    const cfg = fieldCfg(key);
    if (cfg.hidden) return "";
    return `<label class="field">${esc(cfg.label) + (cfg.required ? " *" : "")}<select name="${esc(key)}" ${cfg.required ? "required" : ""}>${innerHtml}</select></label>`;
  };
  const notesCfg = fieldCfg("notes");
  const notesHtml = notesCfg.hidden
    ? ""
    : `<label class="field wide">${esc(notesCfg.label) + (notesCfg.required ? " *" : "")}<textarea name="notes" ${notesCfg.required ? "required" : ""}>${esc(l.notes)}</textarea></label>`;
  const PRESET_REMINDERS = [
    [5, "5 min"],
    [15, "15 min"],
    [30, "30 min"],
    [60, "1 hr"],
    [120, "2 hr"],
    [1440, "1 day"],
  ];
  const selectedReminders = new Set(
    Array.isArray(l.followUpReminders) && l.followUpReminders.length
      ? l.followUpReminders.map(Number).filter((n) => Number.isInteger(n) && n >= 1)
      : [15],
  );
  const remindersBoxHtml = fieldCfg("followUpAt").hidden
    ? ""
    : `<div class="field wide fu-rem-box" id="fu-rem-box"><span class="fu-rem-label">Follow-up reminders (before time — select multiple)</span><div class="fu-rem-chips" id="fu-rem-chips"></div><div class="fu-rem-custom"><input type="number" id="fu-rem-custom-min" min="1" max="43200" placeholder="Custom minutes (e.g. 45)" aria-label="Custom reminder minutes"><button type="button" class="mini-btn" id="fu-rem-add-btn">＋ Add reminder</button></div><div class="sub small" id="fu-rem-summary"></div></div>`;
  const addFieldBox = canModifyLead
    ? `<div class="cf-builder"><div class="cf-builder-actions"><button type="button" class="mini-btn" id="add-cf-toggle">＋ Add your own field</button><button type="button" class="mini-btn" id="customize-fields-btn">⚙ Customize fields</button></div><div id="add-cf-box" class="cf-box" hidden><input type="text" id="new-cf-label" maxlength="60" placeholder="Field name (e.g. Location, Budget, Role)" aria-label="New field name"><select id="new-cf-type" aria-label="New field type"><option value="text">Text</option><option value="number">Number</option><option value="date">Date</option><option value="textarea">Long text</option></select><label class="cf-chk"><input type="checkbox" id="new-cf-required"> Mandatory</label><button type="button" class="primary mini-btn" id="save-cf-btn">Add field</button><button type="button" class="mini-btn" id="cancel-cf-btn">Cancel</button></div></div>`
    : "";
  const isUnclaimedForRecruiter = Boolean(id && !l.ownerId && isPoolLead(l) && !admin);
  const outcomeBar =
    id && !isUnclaimedForRecruiter && can("logActivities")
      ? `<div class="outcome-bar"><span class="sub small">1-click outcome:</span><button type="button" class="mini-btn outcome-chip" data-outcome="interested">📞 Answered — Interested</button><button type="button" class="mini-btn outcome-chip" data-outcome="no-answer">📵 No Answer (+1d 11 AM)</button><button type="button" class="mini-btn outcome-chip" data-outcome="busy">⏳ Busy / Callback (+2h)</button><button type="button" class="mini-btn outcome-chip" data-outcome="proposal">📤 Info / Proposal Sent (+2d)</button></div>`
      : "";
  const claimBanner = isUnclaimedForRecruiter
    ? `<div class="claim-banner" id="claim-banner"><div><strong>🔓 Unclaimed Lead</strong><div class="sub small">Previewing lead — click <strong>Claim lead</strong> to assign it to yourself. Closing with ✕ leaves it unclaimed.</div></div><button type="button" class="primary" id="claim-lead-btn">🔓 Claim lead</button></div>`
    : "";
  show(
    `<div class="modalhead"><div><div class="eyebrow">${id ? "RELATIONSHIP DETAILS" : "A NEW OPPORTUNITY"}</div><h1>${id ? esc(leadTitle(l)) : "Start a conversation."}</h1></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody">${claimBanner}${metaStrip}${wonDetailsSummary}${quickContact}${outcomeBar}<div id="dup-warning" class="dup-warning" hidden></div><form id="lead-form"><div class="formgrid">${renderInput("name", l.name)}${renderInput("company", l.company)}${renderSelect("service", `<option value="">Select service</option>${options(["Recruitment", "BGV"], l.service || "")}`)}${renderInput("email", l.email, "email")}${renderInput("phone", l.phone, "tel")}${admin ? renderInput("value", l.value, "number") : ""}${renderSelect("source", `<option value="">Select source</option>${options(["Website", "WhatsApp", "LinkedIn", "Cold Call", "Email", "Follow-up"], l.source === "Inbound Email" ? "Email" : l.source || "")}`)}${renderSelect("stage", options(state.stages, l.stage))}${renderSelect("priority", options(["Low", "Medium", "High"], l.priority))}${
      admin
        ? renderSelect(
            "ownerId",
            `<option value="" ${!l.ownerId ? "selected" : ""}>🔓 Unclaimed (First-to-claim pool)</option>` +
              state.users
                .filter((u) => u.active || u.id === l.ownerId)
                .map(
                  (u) =>
                    `<option value="${u.id}" ${u.id === l.ownerId ? "selected" : ""}>${esc(u.name)}</option>`,
                )
                .join(""),
          )
        : ""
    }${renderInput("createdAt", initialCreatedLocal, "datetime-local")}${renderInput("followUpAt", localDate(l.followUpAt), "datetime-local")}${remindersBoxHtml}${renderInput("expectedCloseAt", localDateOnly(l.expectedCloseAt), "date")}${renderInput("tags", l.tags || "")}${renderInput("lostReason", l.lostReason || "", "text", false, 'list="lost-reason-list"')}<div id="custom-fields-wrap">${cfHtml}</div>${notesHtml}</div>${addFieldBox}<datalist id="lost-reason-list"><option value="Price / Budget"><option value="Went with Competitor"><option value="No Response"><option value="Not Qualified"><option value="Timing / Later"><option value="Requirements Mismatch"></datalist><p class="error" id="form-error"></p><div class="modalfoot">${id ? `<div class="modalfoot-left"><button type="button" id="archive" class="danger">${l.archived ? "Restore lead" : "Archive lead"}</button><button type="button" id="delete-lead" class="danger">Delete lead</button>${admin && l.ownerId ? '<button type="button" id="unclaim-lead">🔓 Unclaim</button>' : ""}</div>` : "<span></span>"}<button class="primary">${id ? "Save changes" : "Create lead"} →</button></div></form>${id ? `<div class="sectiongap"><h2>Conversation & activity</h2><form id="activity-form" class="activityform"><select name="type" aria-label="Activity type">${options(["note", "call", "email", "meeting"], "note")}</select><input name="text" required placeholder="What happened? Add an update…" aria-label="Activity details"><button class="primary">Log activity</button><label class="small"><input type="checkbox" name="completeFollowUp"> Mark current follow-up complete</label></form><div>${l.activities.map((a) => `<div class="timeline"><span class="pill">${esc(a.type)}</span> ${esc(a.text)}<small>${esc(a.actor)} · ${date(a.time)}</small></div>`).join("")}</div></div>` : ""}</div>`,
  );
  const renderRemindersUI = () => {
    const chipsEl = $("#fu-rem-chips");
    const sumEl = $("#fu-rem-summary");
    if (!chipsEl || !sumEl) return;
    const presetMins = new Set(PRESET_REMINDERS.map(([m]) => m));
    const customList = Array.from(selectedReminders)
      .filter((m) => !presetMins.has(m))
      .sort((a, b) => b - a);
    chipsEl.innerHTML =
      PRESET_REMINDERS.map(
        ([m, label]) =>
          `<button type="button" class="mini-btn fu-rem-chip ${selectedReminders.has(m) ? "active" : ""}" data-rem-min="${m}">${selectedReminders.has(m) ? "✓ " : ""}${label}</button>`,
      ).join("") +
      customList
        .map(
          (m) =>
            `<button type="button" class="mini-btn fu-rem-chip active" data-rem-min="${m}">✓ ${formatReminderOffset(m)} ✕</button>`,
        )
        .join("");
    const sorted = Array.from(selectedReminders).sort((a, b) => b - a);
    sumEl.textContent = sorted.length
      ? `Alerts: ${sorted.map((m) => formatReminderOffset(m) + " before").join(", ")} + at follow-up time.`
      : "Alert at follow-up time only.";
  };
  renderRemindersUI();
  $("#fu-rem-chips")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-rem-min]");
    if (!btn) return;
    const m = Number(btn.dataset.remMin);
    if (selectedReminders.has(m)) selectedReminders.delete(m);
    else if (selectedReminders.size < 10) selectedReminders.add(m);
    else toast("Maximum 10 reminders allowed");
    renderRemindersUI();
  });
  $("#fu-rem-add-btn")?.addEventListener("click", () => {
    const inp = $("#fu-rem-custom-min");
    const m = Math.round(Number(inp?.value || 0));
    if (!Number.isInteger(m) || m < 1 || m > 43200) {
      toast("Enter minutes between 1 and 43200");
      return;
    }
    if (selectedReminders.size >= 10 && !selectedReminders.has(m)) {
      toast("Maximum 10 reminders allowed");
      return;
    }
    selectedReminders.add(m);
    if (inp) inp.value = "";
    renderRemindersUI();
  });
  let cfDirty = false;
  modal.addEventListener(
    "close",
    () => {
      if (cfDirty && state.user) render();
    },
    { once: true },
  );
  $("#open-won-btn")?.addEventListener("click", () => {
    openWonModal(id, l.wonDetails?.service || l.service || "");
  });
  $("#lead-won-dl")?.addEventListener("click", () => {
    downloadResumeFile(l.wonDetails?.resume);
  });
  $("#customize-fields-btn")?.addEventListener("click", () => {
    openCustomizeFields(id || "new");
  });
  $("#add-cf-toggle")?.addEventListener("click", () => {
    const box = $("#add-cf-box");
    if (!box) return;
    box.hidden = !box.hidden;
    if (!box.hidden) $("#new-cf-label")?.focus();
  });
  $("#cancel-cf-btn")?.addEventListener("click", () => {
    if ($("#add-cf-box")) $("#add-cf-box").hidden = true;
    if ($("#new-cf-label")) $("#new-cf-label").value = "";
    if ($("#new-cf-required")) $("#new-cf-required").checked = false;
  });
  $("#save-cf-btn")?.addEventListener("click", async (e) => {
    const labelInput = $("#new-cf-label");
    const typeSelect = $("#new-cf-type");
    const reqCheck = $("#new-cf-required");
    const label = (labelInput?.value || "").trim();
    if (!label) {
      formError($("#lead-form"), "Enter a name for the new field");
      labelInput?.focus();
      return;
    }
    e.target.disabled = true;
    try {
      const res = await api("/custom-fields", "POST", {
        label,
        type: typeSelect?.value || "text",
        required: Boolean(reqCheck?.checked),
      });
      state.customFields = res.customFields || [];
      cfDirty = true;
      $("#custom-fields-wrap")?.insertAdjacentHTML(
        "beforeend",
        customFieldHtml(res.field, "", admin),
      );
      if (labelInput) labelInput.value = "";
      if (reqCheck) reqCheck.checked = false;
      if ($("#add-cf-box")) $("#add-cf-box").hidden = true;
      if ($("#form-error")) $("#form-error").textContent = "";
      toast(`Added "${res.field.label}" to all leads`);
    } catch (err) {
      formError($("#lead-form"), err.message);
    } finally {
      e.target.disabled = false;
    }
  });
  $("#custom-fields-wrap")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-remove-cf]");
    if (!btn) return;
    const cfId = btn.dataset.removeCf;
    btn.disabled = true;
    try {
      const res = await api("/custom-fields/" + cfId, "DELETE");
      state.customFields = res.customFields || [];
      cfDirty = true;
      btn.closest("[data-cf-field]")?.remove();
      toast("Custom field removed");
    } catch (err) {
      toast(err.message);
      if (btn.isConnected) btn.disabled = false;
    }
  });
  const normDupName = (s) =>
    String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const checkDuplicate = () => {
    const nameVal = normDupName(
      modal.querySelector('#lead-form [name="name"]')?.value ||
        modal.querySelector('#lead-form [name="company"]')?.value ||
        "",
    );
    const emailVal = (
      modal.querySelector('#lead-form [name="email"]')?.value || ""
    )
      .trim()
      .toLowerCase();
    const phoneVal = normPhone(
      modal.querySelector('#lead-form [name="phone"]')?.value || "",
    );
    const matches = state.leads.filter((other) => {
      if (other.id === id) return false;
      if (emailVal && String(other.email || "").trim().toLowerCase() === emailVal)
        return true;
      const otherName = normDupName(other.name || other.company);
      if (nameVal && phoneVal && otherName === nameVal && normPhone(other.phone) === phoneVal)
        return true;
      return false;
    });
    const box = $("#dup-warning");
    if (!box) return;
    if (!matches.length) {
      box.hidden = true;
      box.innerHTML = "";
    } else {
      box.hidden = false;
      box.innerHTML = `<span>Possible duplicate lead: ${matches
        .slice(0, 2)
        .map((m) => `<strong>${esc(leadTitle(m))}</strong> (${esc(m.stage)}${m.archived ? ", archived" : ""})`)
        .join(", ")}</span> <button type="button" class="mini-btn" data-open-dup="${esc(matches[0].id)}">Open Existing Lead →</button>`;
      box.querySelector("[data-open-dup]")?.addEventListener("click", (ev) => {
        openLead(ev.currentTarget.dataset.openDup);
      });
    }
  };
  modal
    .querySelector('#lead-form [name="name"]')
    ?.addEventListener("input", checkDuplicate);
  modal
    .querySelector('#lead-form [name="company"]')
    ?.addEventListener("input", checkDuplicate);
  modal
    .querySelector('#lead-form [name="email"]')
    ?.addEventListener("input", checkDuplicate);
  modal
    .querySelector('#lead-form [name="phone"]')
    ?.addEventListener("input", checkDuplicate);
  checkDuplicate();
  $("#open-wa-tpl")?.addEventListener("click", () =>
    openTemplatePicker(id, "whatsapp"),
  );
  $("#open-email-tpl")?.addEventListener("click", () =>
    openTemplatePicker(id, "email"),
  );
  $("#copy-lead-contact")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(copyVal);
      toast("Copied: " + copyVal);
    } catch {
      toast("Contact: " + copyVal);
    }
  });
  modal.querySelectorAll("[data-outcome]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const kind = btn.dataset.outcome;
      btn.disabled = true;
      try {
        let type = "call";
        let text = "Call logged";
        let nextFollowUp = "";
        const tom11 = () => {
          const d = new Date(Date.now() + 86400000);
          d.setHours(11, 0, 0, 0);
          return d.toISOString();
        };
        if (kind === "interested") {
          text = "Call answered — Interested";
        } else if (kind === "no-answer") {
          text = "Called — No answer (auto follow-up set for tomorrow 11 AM)";
          nextFollowUp = tom11();
        } else if (kind === "busy") {
          text = "Called — Busy / requested callback (+2h)";
          nextFollowUp = new Date(Date.now() + 2 * 3600000).toISOString();
        } else if (kind === "proposal") {
          type = "note";
          text = "Shared proposal / details (+2d follow-up)";
          nextFollowUp = new Date(Date.now() + 2 * 86400000).toISOString();
        }
        const actRes = await api("/leads/" + id + "/activities", "POST", {
          type,
          text,
          updatedAt: l.updatedAt,
        });
        let latestUpdated = actRes?.lead?.updatedAt || l.updatedAt;
        if (nextFollowUp && can("editLeads")) {
          await api("/leads/" + id, "PATCH", {
            followUpAt: nextFollowUp,
            updatedAt: latestUpdated,
          });
        }
        await refresh();
        openLead(id);
        toast(text);
      } catch (err) {
        toast(err.message);
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });

  if (isUnclaimedForRecruiter || (id && !can("editLeads")))
    modal
      .querySelectorAll(
        "#lead-form input, #lead-form select, #lead-form textarea, #lead-form button.primary, #fu-rem-chips button, #fu-rem-add-btn",
      )
      .forEach((el) => (el.disabled = true));
  if (isUnclaimedForRecruiter || !can("archiveLeads")) {
    if ($("#archive")) $("#archive").disabled = true;
    if ($("#delete-lead")) $("#delete-lead").disabled = true;
  }
  if (isUnclaimedForRecruiter || !can("logActivities"))
    modal
      .querySelectorAll(
        "#activity-form input, #activity-form select, #activity-form button",
      )
      .forEach((el) => (el.disabled = true));
  $("#claim-lead-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api("/leads/" + id + "/claim", "POST", {});
      await refresh();
      openLead(id);
      toast("Lead claimed & assigned to you");
    } catch (err) {
      toast(err.message);
      modal.close();
      await refresh();
    }
  });
  $("#lead-form").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    try {
      const b = Object.fromEntries(new FormData(e.target));
      const customFields = {};
      for (const [k, v] of Object.entries(b)) {
        if (k.startsWith("cf_")) {
          customFields[k.slice(3)] = String(v ?? "");
          delete b[k];
        }
      }
      if (Object.keys(customFields).length) b.customFields = customFields;
      if (b.value === "" && !fieldCfg("value").required) b.value = "0";
      if (id && b.createdAt === initialCreatedLocal) {
        delete b.createdAt;
      } else {
        b.createdAt = b.createdAt ? new Date(b.createdAt).toISOString() : "";
      }
      b.followUpAt = b.followUpAt ? new Date(b.followUpAt).toISOString() : "";
      b.followUpReminders = b.followUpAt
        ? Array.from(selectedReminders).sort((a, b2) => b2 - a)
        : [];
      b.expectedCloseAt = b.expectedCloseAt
        ? new Date(b.expectedCloseAt + "T00:00:00").toISOString()
        : "";
      if (id) b.updatedAt = l.updatedAt;
      const saved = await api(
        id ? "/leads/" + id : "/leads",
        id ? "PATCH" : "POST",
        b,
      );
      const becameWon =
        b.stage === "Won" && (!id || l.stage !== "Won" || !l.wonDetails);
      if (becameWon && saved?.lead?.id) {
        modal.close();
        await refresh();
        openWonModal(saved.lead.id, saved.lead.service || "");
        return;
      }
      await afterSave(id ? "Lead updated" : "New lead created");
    } catch (err) {
      formError(e.target, err.message);
    } finally {
      button.disabled = false;
    }
  };
  $("#archive")?.addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      await api("/leads/" + id, "PATCH", {
        archived: !l.archived,
        updatedAt: l.updatedAt,
      });
      await afterSave(l.archived ? "Lead restored" : "Lead archived");
    } catch (err) {
      toast(err.message);
    } finally {
      if (e.target.isConnected) e.target.disabled = !can("archiveLeads");
    }
  });
  $("#delete-lead")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (!btn.dataset.confirm) {
      btn.dataset.confirm = "1";
      btn.textContent = "Confirm delete";
      return;
    }
    btn.disabled = true;
    try {
      await api("/leads/" + id, "DELETE", { updatedAt: l.updatedAt });
      await afterSave("Lead deleted");
    } catch (err) {
      delete btn.dataset.confirm;
      btn.textContent = "Delete lead";
      formError($("#lead-form"), err.message);
    } finally {
      if (btn.isConnected) btn.disabled = !can("archiveLeads");
    }
  });
  $("#unclaim-lead")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api("/leads/" + id + "/unclaim", "POST", {});
      await afterSave("Lead returned to unclaimed pool");
    } catch (err) {
      formError($("#lead-form"), err.message);
      if (btn.isConnected) btn.disabled = false;
    }
  });
  if (id)
    $("#activity-form").onsubmit = async (e) => {
      e.preventDefault();
      const button = e.target.querySelector("button");
      button.disabled = true;
      try {
        const b = Object.fromEntries(new FormData(e.target));
        b.completeFollowUp = b.completeFollowUp === "on";
        b.updatedAt = l.updatedAt;
        await api("/leads/" + id + "/activities", "POST", b);
        await afterSave("Activity saved", id);
      } catch (err) {
        toast(err.message);
      } finally {
        button.disabled = false;
      }
    };
}
function parseCsvText(raw) {
  const rows = [];
  let row = [],
    cell = "",
    inQuotes = false;
  const text = String(raw || "").replace(/^\ufeff/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}
function openImportCsv() {
  if (!can("createLeads")) return toast("Lead creation is disabled");
  const admin = isAdmin();
  const sites = Array.isArray(state.websiteConfig?.websites)
    ? state.websiteConfig.websites
    : [];
  const defaultSiteId =
    page === "Website Leads" ? websiteFilter || sites[0]?.id || "" : "";
  show(
    `<div class="modalhead"><div><div class="eyebrow">BULK IMPORT</div><h2>Import leads from CSV</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><p class="sub">Upload a CSV file (including Wix Form Submissions CSV exports) with columns like <code>Name</code> / <code>First Name</code>, <code>Company</code>, <code>Service</code>, <code>Email</code>, <code>Phone</code>, <code>Submission Time</code> / <code>Created At</code>, <code>Message</code> / <code>Notes</code>.</p><form id="csv-form"><div class="formgrid"><label class="field">Website source (optional)<select id="csv-website" name="websiteId"><option value="">None (standard CSV)</option>${sites.map((s) => `<option value="${esc(s.id)}" ${defaultSiteId === s.id ? "selected" : ""}>🌐 ${esc(s.name)}</option>`).join("")}</select></label><label class="field wide">Choose CSV file<input type="file" id="csv-file" accept=".csv,text/csv"></label><label class="field wide">Or paste CSV data<textarea id="csv-text" name="csv" placeholder="Name,Company,Service,Phone,Email,Submission Time&#10;Aarav Mehta,Acme Pvt Ltd,Recruitment,9876543210,aarav@acme.in,2026-11-20 14:30"></textarea></label></div><label class="permission-row"><input type="checkbox" name="skipDuplicates" checked> Skip rows matching an existing email or phone number</label><label class="permission-row"><input type="checkbox" name="unclaimed" ${page === "Website Leads" ? "checked" : ""}> Put website leads in First-to-claim pool (visible to all recruiters until claimed)</label><div id="csv-preview" class="sub small sectiongap"></div><p class="error" id="form-error" role="alert"></p><div class="modalfoot"><span></span><button class="primary">Import leads →</button></div></form></div>`,
  );
  let parsedLeads = [];
  const updatePreview = () => {
    const raw = $("#csv-text")?.value || "";
    const rows = parseCsvText(raw);
    if (rows.length < 2) {
      parsedLeads = [];
      $("#csv-preview").textContent = raw.trim()
        ? "Need a header row and at least 1 data row."
        : "";
      return;
    }
    const headers = rows[0].map((h) =>
      h.trim().toLowerCase().replace(/[^a-z0-9]/g, ""),
    );
    const mapCol = (keys) => headers.findIndex((h) => keys.includes(h));
    const idx = {
      name: mapCol(["name", "contactperson", "leadname", "candidatename", "clientname", "fullname", "yourname", "contactname"]),
      firstName: mapCol(["firstname", "fname"]),
      lastName: mapCol(["lastname", "lname"]),
      company: mapCol(["company", "companyname", "organization", "org", "business", "businessname"]),
      service: mapCol(["service", "servicetype"]),
      email: mapCol(["email", "email1", "workemail", "emailaddress"]),
      email2: mapCol(["email2", "secondaryemail"]),
      phone: mapCol(["phone", "phone1", "mobile", "phonenumber", "mobilenumber", "contact", "tel", "whatsapp"]),
      phone2: mapCol(["phone2", "secondaryphone"]),
      value: mapCol(["value", "dealvalue", "valueinr", "amount"]),
      stage: mapCol(["stage", "status"]),
      priority: mapCol(["priority"]),
      source: mapCol(["source", "channel", "leadsource"]),
      tags: mapCol(["tags", "tag", "labels", "label"]),
      notes: mapCol(["notes", "note", "remarks", "message", "letusknowmore", "comments", "inquiry", "enquiry", "details"]),
      lastActivity: mapCol(["lastactivity"]),
      createdAt: mapCol(["createdat", "createdatutc0", "createdatutc", "leadcreated", "created", "submissiontime", "submittedat", "createddate", "date", "timestamp"]),
    };
    const isUtcCol = idx.createdAt >= 0 && headers[idx.createdAt].includes("utc");
    const cleanPhone = (v) => String(v || "").replace(/^'+/, "").trim();
    const parseCsvDate = (rawVal) => {
      const s = String(rawVal || "").trim();
      if (!s) return "";
      if (isUtcCol && /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2})?$/.test(s)) {
        const iso = s.replace(/\s+/, "T") + (s.length === 16 ? ":00Z" : "Z");
        if (Number.isFinite(Date.parse(iso))) return new Date(iso).toISOString();
      }
      if (Number.isFinite(Date.parse(s))) return new Date(s).toISOString();
      return "";
    };
    const cfDefs = (state.customFields || []).map((cf) => ({
      cf,
      col: headers.indexOf(
        cf.label
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]/g, ""),
      ),
    }));
    parsedLeads = rows
      .slice(1)
      .map((r) => {
        const get = (i) => (i >= 0 ? String(r[i] ?? "").trim() : "");
        const fullName =
          get(idx.name) ||
          [get(idx.firstName), get(idx.lastName)].filter(Boolean).join(" ").trim() ||
          get(0);
        const notesVal =
          get(idx.notes) ||
          [get(idx.lastActivity), get(idx.source)].filter(Boolean).join(" · ");
        const item = {
          name: fullName,
          company: get(idx.company),
          email: get(idx.email) || get(idx.email2),
          phone: cleanPhone(get(idx.phone) || get(idx.phone2)),
          source: get(idx.source) || "CSV Import",
          tags: get(idx.tags),
          notes: notesVal,
        };
        const isoCreated = parseCsvDate(get(idx.createdAt));
        if (isoCreated) item.createdAt = isoCreated;
        const customFields = {};
        for (const { cf, col } of cfDefs) {
          const val = get(col);
          if (val) customFields[cf.id] = val;
        }
        if (Object.keys(customFields).length) item.customFields = customFields;
        const svc = get(idx.service).toLowerCase();
        if (svc === "recruitment") item.service = "Recruitment";
        else if (svc === "bgv") item.service = "BGV";
        else if (forcedService()) item.service = forcedService();
        if (admin) {
          const val = get(idx.value).replace(/[₹,\s]/g, "");
          if (val && Number.isFinite(Number(val))) item.value = Number(val);
        }
        const stg = get(idx.stage);
        if (state.stages.includes(stg)) item.stage = stg;
        const pri = get(idx.priority);
        if (["Low", "Medium", "High"].includes(pri)) item.priority = pri;
        return item;
      })
      .filter((x) => x.name);
    $("#csv-preview").textContent = parsedLeads.length
      ? `Ready to import ${parsedLeads.length} lead${parsedLeads.length === 1 ? "" : "s"}.`
      : "No valid rows found (Contact person / Name column is required).";
  };
  $("#csv-file")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    $("#csv-text").value = await file.text();
    updatePreview();
  });
  $("#csv-text")?.addEventListener("input", updatePreview);
  $("#csv-form").onsubmit = async (e) => {
    e.preventDefault();
    updatePreview();
    if (!parsedLeads.length)
      return formError(e.target, "Provide a valid CSV with at least one lead.");
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    try {
      const skipDuplicates =
        e.target.querySelector('[name="skipDuplicates"]').checked;
      const websiteId = $("#csv-website")?.value || "";
      const unclaimed = Boolean(
        websiteId && e.target.querySelector('[name="unclaimed"]')?.checked,
      );
      let totalCreated = 0,
        totalSkipped = 0,
        totalSkippedPersonal = 0;
      for (let i = 0; i < parsedLeads.length; i += 200) {
        const res = await api("/leads/bulk", "POST", {
          leads: parsedLeads.slice(i, i + 200),
          skipDuplicates,
          websiteId,
          unclaimed,
        });
        totalCreated += res.created || 0;
        totalSkipped += res.skipped || 0;
        totalSkippedPersonal += res.skippedPersonal || 0;
      }
      const extraNotes = [
        totalSkipped ? `${totalSkipped} duplicates skipped` : "",
        totalSkippedPersonal ? `${totalSkippedPersonal} personal emails rejected` : "",
      ]
        .filter(Boolean)
        .join(", ");
      await afterSave(
        `Imported ${totalCreated} lead${totalCreated === 1 ? "" : "s"}${extraNotes ? ` (${extraNotes})` : ""}`,
      );
    } catch (err) {
      formError(e.target, err.message);
    } finally {
      button.disabled = false;
    }
  };
}
function openMyPassword() {
  show(
    `<div class="modalhead"><div><div class="eyebrow">ACCOUNT SECURITY</div><h2>Change your password</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><form id="my-password-form"><div class="formgrid"><label class="field wide">Current password<input name="currentPassword" type="password" autocomplete="current-password" required></label><label class="field">New password (12–200 chars)<input name="newPassword" type="password" autocomplete="new-password" minlength="12" maxlength="200" required></label><label class="field">Confirm new password<input name="confirmPassword" type="password" autocomplete="new-password" minlength="12" maxlength="200" required></label></div><p class="sub small sectiongap">Updating your password keeps this browser signed in and signs out other devices.</p><p class="error" id="form-error" role="alert"></p><div class="modalfoot"><span></span><button class="primary">Update password →</button></div></form></div>`,
  );
  $("#my-password-form").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    try {
      const form = new FormData(e.target);
      const newPassword = form.get("newPassword");
      if (newPassword !== form.get("confirmPassword"))
        throw new Error("Passwords do not match");
      await api("/account/password", "POST", {
        currentPassword: form.get("currentPassword"),
        newPassword,
      });
      await afterSave("Password updated");
    } catch (err) {
      formError(e.target, err.message);
    } finally {
      button.disabled = false;
    }
  };
}
async function openMy2FA() {
  if (state.user?.twoFactorEnabled) {
    show(
      `<div class="modalhead"><div><div class="eyebrow">ACCOUNT SECURITY</div><h2>Two-factor authentication</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><p class="sub">Two-factor authentication (<span class="pill mfa-on">Active</span>) is enabled on your account. Signing in requires a 6-digit OTP from your phone Authenticator app or a backup code.</p><form id="mfa-disable-form" class="sectiongap"><div class="formgrid"><label class="field">Current password<input name="currentPassword" type="password" autocomplete="current-password" required></label><label class="field">Authenticator OTP or backup code<input name="code" autocomplete="one-time-code" required placeholder="123456"></label></div><p class="error" id="form-error" role="alert"></p><div class="modalfoot"><span></span><button class="danger">Disable 2FA →</button></div></form></div>`,
    );
    $("#mfa-disable-form").onsubmit = async (e) => {
      e.preventDefault();
      const button = e.target.querySelector("button");
      button.disabled = true;
      try {
        const form = new FormData(e.target);
        await api("/account/2fa/disable", "POST", {
          currentPassword: form.get("currentPassword"),
          code: form.get("code"),
        });
        await afterSave("Two-factor authentication disabled");
      } catch (err) {
        formError(e.target, err.message);
      } finally {
        if (button.isConnected) button.disabled = false;
      }
    };
    return;
  }
  show(
    `<div class="modalhead"><div><div class="eyebrow">ACCOUNT SECURITY</div><h2>Enable phone 2FA</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><p class="sub">Generating QR code for your Authenticator app…</p></div>`,
  );
  try {
    const setup = await api("/account/2fa/setup", "POST", {});
    if (!modal.open) return;
    modal.querySelector(".modalbody").innerHTML =
      `<p class="sub">Scan this QR code using <strong>Google Authenticator</strong>, <strong>Microsoft Authenticator</strong>, or <strong>Authy</strong> on your phone. Or enter the setup key manually.</p><div class="qr-box"><img class="qr-img" src="${esc(setup.qrDataUrl)}" alt="2FA QR code"><div><div class="small sub">Manual setup key</div><code class="mono mfa-secret" id="mfa-secret">${esc(setup.secret)}</code></div></div><form id="mfa-enable-form" class="sectiongap"><label class="field">Enter the 6-digit OTP shown on your phone<input name="code" autocomplete="one-time-code" required placeholder="123456"></label><p class="error" id="form-error" role="alert"></p><div class="modalfoot"><span></span><button class="primary">Verify & enable 2FA →</button></div></form>`;
    $("#mfa-enable-form").onsubmit = async (e) => {
      e.preventDefault();
      const button = e.target.querySelector("button.primary");
      button.disabled = true;
      try {
        const res = await api("/account/2fa/enable", "POST", {
          code: new FormData(e.target).get("code"),
        });
        if (res.user) state.user = res.user;
        const codes = res.backupCodes || [];
        modal.querySelector(".modalbody").innerHTML =
          `<p class="sub"><strong>Two-factor authentication is now enabled.</strong> Save these one-time backup codes safely — each works once if you lose access to your phone.</p><div class="backup-codes">${codes.map((c) => `<code>${esc(c)}</code>`).join("")}</div><div class="modalfoot"><button type="button" id="copy-backup-codes">Copy backup codes</button><button type="button" class="primary" id="mfa-enable-done">Done →</button></div>`;
        $("#copy-backup-codes").onclick = async () => {
          try {
            await navigator.clipboard?.writeText(codes.join("\n"));
            toast("Backup codes copied");
          } catch {
            toast("Select and copy the backup codes above");
          }
        };
        $("#mfa-enable-done").onclick = async () => {
          await afterSave("Two-factor authentication enabled");
        };
      } catch (err) {
        formError(e.target, err.message);
      } finally {
        if (button.isConnected) button.disabled = false;
      }
    };
  } catch (err) {
    if (modal.open)
      modal.querySelector(".modalbody").innerHTML =
        `<p class="error" role="alert">${esc(err.message)}</p>`;
  }
}
function openUser(id) {
  if (state.user.role !== "admin") return;
  const u = state.users.find((u) => u.id === id) || {
    name: "",
    email: "",
    role: "sales",
    active: true,
    permissions: {
      createLeads: true,
      editLeads: true,
      archiveLeads: true,
      logActivities: true,
    },
  };
  const labels = {
    createLeads: "Create leads",
    editLeads: "Edit lead details, stages and follow-ups",
    archiveLeads: "Archive and restore leads",
    logActivities: "Log calls, notes and complete follow-ups",
  };
  const canDelete = Boolean(id && u.id !== state.user.id);
  const activeOthers = state.users.filter((x) => x.id !== id && x.active);
  const deleteSection = canDelete
    ? `<div class="danger-box sectiongap"><h2>Delete account</h2><p class="sub">Permanently removes ${esc(u.name)} and prevents future login. Their leads are reassigned so nothing is lost.</p>${activeOthers.length ? `<div class="danger-row"><label class="field">Reassign leads to<select id="delete-reassign">${activeOthers.map((x) => `<option value="${esc(x.id)}" ${x.id === state.user.id ? "selected" : ""}>${esc(x.name)} (${esc(x.role)})</option>`).join("")}</select></label><button type="button" class="danger" id="delete-user-btn">Delete account</button></div>` : `<p class="error" role="alert">Activate another teammate before deleting this account.</p>`}<p class="error" id="delete-error" role="alert"></p></div>`
    : "";
  show(
    `<div class="modalhead"><div><div class="eyebrow">ADMIN CONTROL</div><h2>${id ? "Edit account & access" : "Add teammate"}</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><form id="user-form"><div class="formgrid">${field("Full name", "name", u.name, "text", false, "", true)}${field("Work email", "email", u.email, "email", false, "", true)}<label class="field">Access role<select name="role" ${u.id === state.user.id ? "disabled" : ""}>${options(["sales", "admin"], u.role)}</select></label><label class="field">Account status<select name="active" ${u.id === state.user.id ? "disabled" : ""}><option value="true" ${u.active ? "selected" : ""}>Active</option><option value="false" ${!u.active ? "selected" : ""}>Inactive</option></select></label></div><div class="sectiongap"><h2>Sales account permissions</h2><p class="sub">Sales accounts see their assigned leads. Administrators always have full access across the workspace.</p><div class="permission-list">${Object.entries(
      labels,
    )
      .map(
        ([key, label]) =>
          `<label><input type="checkbox" name="perm_${key}" ${u.permissions?.[key] !== false ? "checked" : ""}> ${label}</label>`,
      )
      .join(
        "",
      )}</div></div><div class="sectiongap"><h2>${id ? "Current password & change password" : "Set password"}</h2><p class="sub">${id ? "Leave new password blank to keep the current password. Changing it signs this user out on every device." : "Use 12–200 characters. Share the password directly with your teammate."}</p><div class="formgrid">${id ? `<label class="field wide">Current password<input name="currentSavedPassword" type="text" readonly class="mono" value="${esc(u.currentPassword || "")}" placeholder="${u.currentPassword ? "" : "Will appear automatically after next sign-in or password change"}"></label>` : ""}<label class="field">New password<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="200" ${id ? "" : "required"}></label><label class="field">Confirm password<input name="confirmPassword" type="password" autocomplete="new-password" ${id ? "" : "required"}></label></div>${id ? '<label class="permission-row"><input type="checkbox" name="revokeSessions"> Sign out all sessions</label>' : ""}${id && u.twoFactorEnabled ? '<label class="permission-row"><input type="checkbox" name="reset2fa"> Reset two-factor authentication (2FA)</label>' : ""}</div><p class="error" id="form-error" role="alert"></p><div class="modalfoot"><span class="sub small">Account changes are recorded in the audit history.</span><button class="primary">${id ? "Save account changes" : "Create account"} →</button></div></form>${deleteSection}</div>`,
  );
  const roleSelect = modal.querySelector('[name="role"]');
  const syncPermissions = () =>
    modal
      .querySelectorAll('[name^="perm_"]')
      .forEach((el) => (el.disabled = roleSelect.value === "admin"));
  roleSelect.onchange = syncPermissions;
  syncPermissions();
  $("#user-form").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    try {
      const form = new FormData(e.target);
      const password = form.get("password");
      if (password !== form.get("confirmPassword"))
        throw new Error("Passwords do not match");
      const data = {
        name: form.get("name"),
        email: form.get("email"),
        role: roleSelect.value,
        active: u.id === state.user.id ? true : form.get("active") === "true",
      };
      if (data.role === "sales")
        data.permissions = Object.fromEntries(
          Object.keys(labels).map((key) => [
            key,
            form.get("perm_" + key) === "on",
          ]),
        );
      if (password) data.password = password;
      if (id) data.revokeSessions = form.get("revokeSessions") === "on";
      if (id && u.twoFactorEnabled)
        data.reset2fa = form.get("reset2fa") === "on";
      const result = await api(
        id ? "/users/" + id : "/users",
        id ? "PATCH" : "POST",
        data,
      );
      modal.close();
      if (result.signInRequired) {
        login("Your account was updated. Please sign in again.");
        return;
      }
      await afterSave(id ? "Account and access updated" : "Teammate added");
    } catch (err) {
      formError(e.target, err.message);
    } finally {
      button.disabled = false;
    }
  };
  const delBtn = $("#delete-user-btn");
  if (delBtn) {
    delBtn.onclick = async () => {
      if (!delBtn.dataset.confirm) {
        delBtn.dataset.confirm = "1";
        delBtn.textContent = "Confirm delete account";
        return;
      }
      delBtn.disabled = true;
      if ($("#delete-error")) $("#delete-error").textContent = "";
      try {
        const res = await api("/users/" + id, "DELETE", {
          reassignTo: $("#delete-reassign")?.value,
        });
        await afterSave(
          `Account deleted${res.reassignedLeads ? ` (${res.reassignedLeads} leads reassigned)` : ""}`,
        );
      } catch (err) {
        delete delBtn.dataset.confirm;
        delBtn.textContent = "Delete account";
        if ($("#delete-error")) $("#delete-error").textContent = err.message;
        else toast(err.message);
      } finally {
        if (delBtn.isConnected) delBtn.disabled = false;
      }
    };
  }
}
function exportCsv() {
  const admin = isAdmin();
  const cfList = (state.customFields || []).filter((cf) => !cf.hidden);
  const rows = ["Leads", "Recruitment", "BGV"].includes(page)
    ? filtered(forcedService())
    : active();
  const quote = (v) =>
    '"' +
    String(/^[=+@\-\t\r]/.test(String(v)) ? "'" + v : (v ?? "")).replace(
      /"/g,
      '""',
    ) +
    '"';
  const csv = [
    [
      "Contact Person",
      "Company",
      "Service",
      "Email",
      "Phone",
      "Stage",
      ...(admin ? ["Value INR"] : []),
      "Priority",
      "Source",
      "Tags",
      "Owner",
      "Follow-up",
      "Lost reason",
      "Notes",
      ...cfList.map((cf) => cf.label),
      "Created At",
      "Updated At",
    ],
    ...rows.map((l) => [
      l.name,
      l.company,
      l.service || "",
      l.email,
      l.phone,
      l.stage,
      ...(admin ? [l.value] : []),
      l.priority,
      l.source,
      l.tags || "",
      owner(l.ownerId),
      l.followUpAt,
      l.lostReason || "",
      l.notes || "",
      ...cfList.map((cf) => l.customFields?.[cf.id] || ""),
      l.createdAt || "",
      l.updatedAt || "",
    ]),
  ]
    .map((r) => r.map(quote).join(","))
    .join("\r\n");
  const url = URL.createObjectURL(
    new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "orbit-leads.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast("Lead export downloaded");
}
function fillTemplateVars(str, l) {
  return String(str || "")
    .replace(/\{name\}/gi, l?.name || l?.company || "there")
    .replace(/\{company\}/gi, l?.company || "your team")
    .replace(/\{service\}/gi, l?.service || "our services")
    .replace(/\{sender\}/gi, state.user?.name || "Orbitouch");
}
function openTemplatePicker(leadId, initialChannel = "whatsapp") {
  const l = state.leads.find((x) => x.id === leadId);
  if (!l) return;
  const isBgvLead = l.service === "BGV";
  let activeChannel = isBgvLead ? "email" : initialChannel === "email" ? "email" : "whatsapp";
  const allTpls = Array.isArray(state.messageTemplates)
    ? state.messageTemplates
    : [];
  const filteredTpls = () => {
    const byChannel = allTpls.filter(
      (t) => t.channel === "both" || t.channel === activeChannel,
    );
    const byService = isBgvLead
      ? byChannel.filter((t) => t.serviceFilter === "BGV")
      : byChannel.filter((t) => t.serviceFilter !== "BGV");
    const list = byService.length ? byService : byChannel;
    return list.sort((a, b) => {
      const aOwn = a.ownerId === state.user?.id ? 0 : 1;
      const bOwn = b.ownerId === state.user?.id ? 0 : 1;
      return aOwn - bOwn;
    });
  };
  const fallbackTpl = {
    id: "",
    title: "Custom Message",
    subject: "Regarding {service} – {company}",
    body: "Hi {name}, reaching out from Orbitouch regarding {service} for {company}.",
    htmlBody: "",
    attachments: [],
  };
  let selectedTpl = filteredTpls()[0] || allTpls[0] || fallbackTpl;
  const renderExtras = () => {
    const htmlWrap = $("#tpl-rich-wrap");
    const attWrap = $("#tpl-attach-wrap");
    if (htmlWrap) {
      if (activeChannel === "email" && selectedTpl?.htmlBody) {
        htmlWrap.hidden = false;
        htmlWrap.innerHTML = `<div class="tpl-rich-head"><span class="sub small">Formatted Email Preview (with Commercials Table):</span><button type="button" class="mini-btn primary-mini" id="tpl-copy-rich">📋 Copy Formatted Email (with Table)</button></div><div class="tpl-rich-preview">${fillTemplateVars(selectedTpl.htmlBody, l)}</div>`;
        $("#tpl-copy-rich").onclick = async () => {
          const html = fillTemplateVars(selectedTpl.htmlBody, l);
          const plain = $("#tpl-message")?.value || fillTemplateVars(selectedTpl.body, l);
          try {
            if (window.ClipboardItem && navigator.clipboard?.write) {
              await navigator.clipboard.write([
                new ClipboardItem({
                  "text/html": new Blob([html], { type: "text/html" }),
                  "text/plain": new Blob([plain], { type: "text/plain" }),
                }),
              ]);
            } else {
              await navigator.clipboard.writeText(plain);
            }
            toast("Formatted email + table copied! Paste in Gmail/Outlook");
          } catch {
            await navigator.clipboard.writeText(plain);
            toast("Email text copied");
          }
        };
      } else {
        htmlWrap.hidden = true;
        htmlWrap.innerHTML = "";
      }
    }
    if (attWrap) {
      const atts = Array.isArray(selectedTpl?.attachments) ? selectedTpl.attachments : [];
      if (activeChannel === "email" && atts.length) {
        attWrap.hidden = false;
        attWrap.innerHTML = `<div class="tpl-attach-head"><strong>📎 Attached Documents (${atts.length} PDFs)</strong><button type="button" class="mini-btn" id="tpl-dl-all">⬇ Download All (${atts.length} PDFs)</button></div><div class="tpl-attach-list">${atts.map((a) => `<a class="chip-link" href="${esc(a.url)}" download="${esc(a.name)}" target="_blank" rel="noopener">📄 ${esc(a.name)}</a>`).join("")}</div>`;
        $("#tpl-dl-all").onclick = () => {
          atts.forEach((a, idx) => {
            setTimeout(() => {
              const link = document.createElement("a");
              link.href = a.url;
              link.download = a.name;
              document.body.appendChild(link);
              link.click();
              link.remove();
            }, idx * 250);
          });
          toast("Downloading both PDFs...");
        };
      } else {
        attWrap.hidden = true;
        attWrap.innerHTML = "";
      }
    }
  };
  const copyRichOrPlain = async (plain) => {
    try {
      if (selectedTpl?.htmlBody && window.ClipboardItem && navigator.clipboard?.write) {
        const html = fillTemplateVars(selectedTpl.htmlBody, l);
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([html], { type: "text/html" }),
            "text/plain": new Blob([plain], { type: "text/plain" }),
          }),
        ]);
        return true;
      }
      await navigator.clipboard.writeText(plain);
      return false;
    } catch {
      return false;
    }
  };
  const renderPicker = () => {
    const tpls = filteredTpls();
    if (!tpls.some((t) => t.id === selectedTpl?.id)) {
      selectedTpl = tpls[0] || fallbackTpl;
    }
    const waDigits = String(l.phone || "").replace(/\D/g, "");
    const canWa = waDigits.length >= 7;
    show(
      `<div class="modalhead"><div><div class="eyebrow">QUICK MESSAGE TEMPLATES</div><h2>${esc(leadTitle(l))}</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><div class="tpl-channel-bar">${isBgvLead ? "" : `<button type="button" class="mini-btn owner-chip ${activeChannel === "whatsapp" ? "active" : ""}" data-switch-ch="whatsapp">💬 WhatsApp ${l.phone ? `(${esc(l.phone)})` : "(No phone)"}</button>`}<button type="button" class="mini-btn owner-chip ${activeChannel === "email" ? "active" : ""}" data-switch-ch="email">✉ Email ${l.email ? `(${esc(l.email)})` : ""}</button><button type="button" class="mini-btn" id="tpl-manage-btn">⚙ Manage Templates</button></div><div class="sub small">Choose a situation / possibility below — message fills automatically, and you can edit it before sending:</div><div class="tpl-grid">${tpls
        .map(
          (t) =>
            `<button type="button" class="mini-btn tpl-chip ${t.id === selectedTpl?.id ? "active" : ""}" data-pick-tpl="${esc(t.id)}">${esc(t.title)}</button>`,
        )
        .join("")}</div><div id="tpl-smtp-bar" class="tpl-smtp-bar" ${activeChannel === "email" ? "" : "hidden"}>${state.user?.smtpConfigured ? `<span class="sub small">✓ Direct Send ready from <strong>${esc(state.user.smtpEmail)}</strong> (PDFs auto-attach)</span><button type="button" class="mini-btn" id="tpl-smtp-btn">⚙ Change SMTP</button>` : `<span class="sub small">Want 1-click send with PDFs auto-attached (no download)?</span><button type="button" class="mini-btn primary-mini" id="tpl-smtp-btn">⚙ Setup Direct Send (SMTP)</button>`}</div><div id="tpl-rich-wrap" class="tpl-rich-wrap" hidden></div><div id="tpl-attach-wrap" class="tpl-attach-box" hidden></div><form id="tpl-send-form"><div id="tpl-subj-wrap" ${activeChannel === "email" ? "" : "hidden"}><div class="formgrid"><label class="field">To (Email address) *<input type="email" id="tpl-to-email" value="${esc(l.email || "")}" placeholder="hr@company.com" ${activeChannel === "email" ? "required" : ""}></label><label class="field">Email subject<input type="text" id="tpl-subject" value="${esc(fillTemplateVars(selectedTpl.subject || "Regarding {service} for {company}", l))}"></label></div></div><label class="field wide">Message (editable)<textarea id="tpl-message" rows="5" required>${esc(fillTemplateVars(selectedTpl.body, l))}</textarea></label><div class="tpl-save-row"><button type="button" class="mini-btn" id="tpl-save-custom">＋ Save this text as my template</button><button type="button" class="mini-btn" id="tpl-copy-plain">📋 Copy Message</button><span class="sub small">Placeholders: {name}, {company}, {service}, {sender}</span></div><p class="error" id="tpl-send-error" role="alert"></p><div class="modalfoot"><button type="button" id="tpl-back-lead">← Back to lead</button><div class="actions">${activeChannel === "whatsapp" ? `<button type="button" id="tpl-open-wa-app">Open App (wa.me)</button><button type="submit" class="primary">🌐 Open WhatsApp Web &amp; Log →</button>` : `<button type="button" id="tpl-draft-btn">📝 Save Gmail Draft (with PDFs)</button><button type="submit" class="primary" id="tpl-direct-send-btn">✉ Send Email Now (with PDFs) →</button>`}</div></div></form></div>`,
    );
    renderExtras();
    if ($("#tpl-smtp-btn"))
      $("#tpl-smtp-btn").onclick = () => openSmtpSetup(leadId, activeChannel);
    modal.querySelectorAll("[data-switch-ch]").forEach((b) => {
      b.onclick = () => {
        activeChannel = b.dataset.switchCh;
        renderPicker();
      };
    });
    modal.querySelectorAll("[data-pick-tpl]").forEach((b) => {
      b.onclick = () => {
        const t = allTpls.find((x) => x.id === b.dataset.pickTpl);
        if (!t) return;
        selectedTpl = t;
        modal.querySelectorAll("[data-pick-tpl]").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        if ($("#tpl-subject"))
          $("#tpl-subject").value = fillTemplateVars(
            t.subject || "Regarding {service} for {company}",
            l,
          );
        if ($("#tpl-message"))
          $("#tpl-message").value = fillTemplateVars(t.body, l);
        renderExtras();
      };
    });
    $("#tpl-manage-btn").onclick = () => openManageTemplates(leadId, activeChannel);
    $("#tpl-back-lead").onclick = () => openLead(leadId);
    $("#tpl-copy-plain").onclick = async () => {
      const msg = ($("#tpl-message")?.value || "").trim();
      if (!msg) return toast("Message is empty");
      try {
        await navigator.clipboard.writeText(msg);
        toast("Message copied!");
      } catch {
        toast("Copy failed");
      }
    };
    if ($("#tpl-open-wa-app")) {
      $("#tpl-open-wa-app").onclick = () => {
        const msg = ($("#tpl-message")?.value || "").trim();
        const d = waDigits.length === 10 ? "91" + waDigits : waDigits;
        window.open(
          canWa
            ? `https://wa.me/${d}?text=${encodeURIComponent(msg)}`
            : "https://wa.me/",
          "_blank",
          "noopener,noreferrer",
        );
      };
    }
    $("#tpl-save-custom").onclick = async () => {
      const msg = ($("#tpl-message")?.value || "").trim();
      if (!msg) return toast("Write a message first");
      const title = prompt("Template button name (e.g. Already Sent Intro):");
      if (!title || !title.trim()) return;
      try {
        const res = await api("/templates", "POST", {
          title: title.trim(),
          channel: activeChannel,
          subject: $("#tpl-subject")?.value || "",
          body: msg,
        });
        state.messageTemplates = res.messageTemplates || state.messageTemplates;
        toast("Template saved to your list");
        openTemplatePicker(leadId, activeChannel);
      } catch (err) {
        toast(err.message);
      }
    };
    const openGmailFlow = async (msg, subj, toEmail) => {
      const copiedRich = await copyRichOrPlain(msg);
      const gmailUrl = copiedRich
        ? `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(toEmail)}&su=${encodeURIComponent(subj)}`
        : `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(toEmail)}&su=${encodeURIComponent(subj)}&body=${encodeURIComponent(msg)}`;
      window.open(gmailUrl, "_blank", "noopener,noreferrer");
      return copiedRich;
    };
    if ($("#tpl-draft-btn")) {
      $("#tpl-draft-btn").onclick = async () => {
        if ($("#tpl-send-error")) $("#tpl-send-error").textContent = "";
        if (!state.user?.smtpConfigured) {
          toast("1-time setup: enter your Email & Google App Password first");
          openSmtpSetup(l.id, "email");
          return;
        }
        const msg = ($("#tpl-message")?.value || "").trim();
        const subj = ($("#tpl-subject")?.value || "").trim();
        const toEmail = ($("#tpl-to-email")?.value || l.email || "").trim();
        if (!toEmail) return toast("Enter recipient email address");
        if (!msg) return toast("Message is empty");
        const btn = $("#tpl-draft-btn");
        btn.disabled = true;
        btn.textContent = "Creating Gmail Draft…";
        try {
          const htmlBody = selectedTpl?.htmlBody
            ? fillTemplateVars(selectedTpl.htmlBody, l)
            : "";
          const attachments = Array.isArray(selectedTpl?.attachments)
            ? selectedTpl.attachments
            : [];
          const res = await api("/leads/" + l.id + "/draft-email", "POST", {
            to: toEmail,
            subject: subj,
            body: msg,
            htmlBody,
            templateTitle: selectedTpl?.title || "Email",
            attachments,
          });
          if (res?.lead) {
            upsertLocalLead(res.lead);
            refreshLeadList();
          }
          modal.close();
          window.open(
            "https://mail.google.com/mail/#drafts",
            "_blank",
            "noopener,noreferrer",
          );
          toast(
            attachments.length
              ? `Saved to Gmail Drafts with ${attachments.length} PDFs!`
              : "Saved to Gmail Drafts!",
          );
        } catch (err) {
          if ($("#tpl-send-error")) $("#tpl-send-error").textContent = err.message;
          else toast(err.message);
          if (btn.isConnected) {
            btn.disabled = false;
            btn.textContent = "📝 Save Gmail Draft (with PDFs)";
          }
        }
      };
    }
    if ($("#tpl-open-gmail-btn")) {
      $("#tpl-open-gmail-btn").onclick = async () => {
        const toEmail = ($("#tpl-to-email")?.value || l.email || "").trim();
        if (!toEmail) return toast("Enter recipient email address");
        const msg = ($("#tpl-message")?.value || "").trim();
        const subj = ($("#tpl-subject")?.value || "").trim();
        const copiedRich = await openGmailFlow(msg, subj, toEmail);
        toast(copiedRich ? "Gmail opened! Press Ctrl+V for formatted table" : "Opened Gmail");
      };
    }
    if ($("#tpl-open-mailto")) {
      $("#tpl-open-mailto").onclick = async () => {
        const toEmail = ($("#tpl-to-email")?.value || l.email || "").trim();
        if (!toEmail) return toast("Enter recipient email first");
        const msg = ($("#tpl-message")?.value || "").trim();
        const subj = ($("#tpl-subject")?.value || "").trim();
        await copyRichOrPlain(msg);
        window.location.href = `mailto:${encodeURIComponent(toEmail)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(msg)}`;
        toast("Opened Mail App (formatted table copied if needed)");
      };
    }
    $("#tpl-send-form").onsubmit = async (ev) => {
      ev.preventDefault();
      if ($("#tpl-send-error")) $("#tpl-send-error").textContent = "";
      const msg = ($("#tpl-message")?.value || "").trim();
      if (!msg) return;
      const subj = ($("#tpl-subject")?.value || "").trim();
      const toEmail = ($("#tpl-to-email")?.value || l.email || "").trim();
      if (activeChannel === "email") {
        if (!state.user?.smtpConfigured) {
          toast("1-time setup: enter your Email & Google App Password first");
          openSmtpSetup(l.id, "email");
          return;
        }
        if (!toEmail) return toast("Enter recipient email address");
        const btn = $("#tpl-direct-send-btn");
        if (btn) {
          btn.disabled = true;
          btn.textContent = "Sending email + PDFs…";
        }
        try {
          const htmlBody = selectedTpl?.htmlBody
            ? fillTemplateVars(selectedTpl.htmlBody, l)
            : "";
          const attachments = Array.isArray(selectedTpl?.attachments)
            ? selectedTpl.attachments
            : [];
          await api("/leads/" + l.id + "/send-email", "POST", {
            to: toEmail,
            subject: subj,
            body: msg,
            htmlBody,
            templateTitle: selectedTpl?.title || "Email",
            attachments,
          });
          await refresh();
          modal.close();
          toast(
            attachments.length
              ? `Email sent to ${toEmail} with ${attachments.length} PDFs attached!`
              : `Email sent to ${toEmail}!`,
          );
        } catch (err) {
          if ($("#tpl-send-error")) $("#tpl-send-error").textContent = err.message;
          else toast(err.message);
          if (btn && btn.isConnected) {
            btn.disabled = false;
            btn.textContent = "✉ Send Email Now (with PDFs) →";
          }
        }
        return;
      }
      let copiedRich = false;
      if (activeChannel === "whatsapp") {
        const d = waDigits.length === 10 ? "91" + waDigits : waDigits;
        window.open(
          canWa
            ? `https://web.whatsapp.com/send?phone=${d}&text=${encodeURIComponent(msg)}`
            : "https://web.whatsapp.com/",
          "_blank",
          "noopener,noreferrer",
        );
      } else {
        if (!toEmail) return toast("Enter recipient email address");
        copiedRich = await openGmailFlow(msg, subj, toEmail);
      }
      if (activeChannel === "email" && toEmail && !l.email && can("editLeads") && (isAdmin() || l.ownerId === state.user.id)) {
        try {
          const upd = await api("/leads/" + l.id, "PATCH", { email: toEmail, updatedAt: l.updatedAt });
          if (upd?.lead?.updatedAt) l.updatedAt = upd.lead.updatedAt;
          l.email = toEmail;
        } catch {}
      }
      if (can("logActivities") && (isAdmin() || l.ownerId === state.user.id)) {
        try {
          await api("/leads/" + l.id + "/activities", "POST", {
            type: activeChannel === "whatsapp" ? "note" : "email",
            text: `Sent ${activeChannel === "whatsapp" ? "WhatsApp" : "Email"} (${selectedTpl?.title || "Custom"}${toEmail && activeChannel === "email" ? " → " + toEmail : ""})`,
            updatedAt: l.updatedAt,
          });
          await refresh();
        } catch {}
      }
      modal.close();
      toast(
        activeChannel === "whatsapp"
          ? "Opened WhatsApp Web & logged"
          : copiedRich
            ? "Gmail opened! Just press Ctrl+V in email body for formatted table"
            : "Opened Gmail & logged",
      );
    };
  };
  renderPicker();
}
function openSmtpSetup(returnLeadId = "", returnChannel = "email") {
  const u = state.user || {};
  show(
    `<div class="modalhead"><div><div class="eyebrow">DIRECT EMAIL (SMTP)</div><h2>Send emails directly with PDFs</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><p class="sub small">Enter your email &amp; 16-char <strong>Google App Password</strong> once (for Google Workspace / Gmail). After saving, clicking <strong>Send Email Now</strong> sends the formatted email + both PDFs directly to any recipient — no downloads needed!</p><div class="wix-guide"><strong>Google App Password kaise banayein (15 seconds):</strong><ol><li><a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener noreferrer"><strong>myaccount.google.com/apppasswords</strong></a> kholein (Google account login karke).</li><li>App name me <code>Orbit CRM</code> likh kar <strong>Create</strong> dabayein.</li><li>Jo 16-character password mile, use niche <strong>App Password</strong> box me paste karke <strong>Save</strong> dabayein.</li></ol></div><div class="tpl-grid"><button type="button" class="mini-btn" data-smtp-preset="smtp.gmail.com|465">Gmail / Google Workspace</button><button type="button" class="mini-btn" data-smtp-preset="smtp.hostinger.com|465">Hostinger Mail</button><button type="button" class="mini-btn" data-smtp-preset="smtp.zoho.in|465">Zoho Mail</button><button type="button" class="mini-btn" data-smtp-preset="smtp.office365.com|587">Outlook / M365</button></div><form id="smtp-setup-form"><div class="formgrid"><label class="field wide">Your Sender Email *<input type="email" name="smtpEmail" required value="${esc(u.smtpEmail || u.email || "")}" placeholder="archana@orbitouch-hr.com"></label><label class="field wide">App Password / Email Password *<input type="password" name="smtpPass" ${u.smtpConfigured ? "" : "required"} placeholder="${u.smtpConfigured ? "Leave blank to keep saved password" : "16-char Gmail App Password or email password"}"></label><label class="field">SMTP Host *<input type="text" name="smtpHost" required value="${esc(u.smtpHost || "smtp.gmail.com")}"></label><label class="field">SMTP Port *<input type="number" name="smtpPort" required value="${esc(String(u.smtpPort || 465))}"></label></div><p class="error" id="smtp-error" role="alert"></p><div class="modalfoot">${returnLeadId ? `<button type="button" id="smtp-back">← Back</button>` : "<span></span>"}<div class="actions">${u.smtpConfigured ? '<button type="button" class="danger" id="smtp-clear">Clear SMTP</button>' : ""}<button type="submit" class="primary">Save SMTP Settings →</button></div></div></form></div>`,
  );
  modal.querySelectorAll("[data-smtp-preset]").forEach((b) => {
    b.onclick = () => {
      const [h, p] = b.dataset.smtpPreset.split("|");
      modal.querySelector('[name="smtpHost"]').value = h;
      modal.querySelector('[name="smtpPort"]').value = p;
    };
  });
  if ($("#smtp-back"))
    $("#smtp-back").onclick = () => openTemplatePicker(returnLeadId, returnChannel);
  if ($("#smtp-clear"))
    $("#smtp-clear").onclick = async () => {
      await api("/account/smtp", "POST", { clear: true });
      await refresh();
      toast("SMTP settings cleared");
      if (returnLeadId) openTemplatePicker(returnLeadId, returnChannel);
      else modal.close();
    };
  $("#smtp-setup-form").onsubmit = async (ev) => {
    ev.preventDefault();
    if ($("#smtp-error")) $("#smtp-error").textContent = "";
    const btn = ev.target.querySelector("button.primary");
    btn.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(ev.target));
      const res = await api("/account/smtp", "POST", data);
      if (res?.user) state.user = res.user;
      await refresh();
      toast("Direct Email (SMTP) saved!");
      if (returnLeadId) openTemplatePicker(returnLeadId, returnChannel);
      else modal.close();
    } catch (err) {
      if ($("#smtp-error")) $("#smtp-error").textContent = err.message;
      else toast(err.message);
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  };
}
function openManageTemplates(returnLeadId = "", returnChannel = "whatsapp") {
  const admin = isAdmin();
  const tpls = Array.isArray(state.messageTemplates) ? state.messageTemplates : [];
  show(
    `<div class="modalhead"><div><div class="eyebrow">WHATSAPP &amp; EMAIL TEMPLATES</div><h2>Manage quick message templates</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><p class="sub small">${admin ? "As Admin, you can edit or delete team defaults and any recruiter's templates." : "Create and manage your own quick message buttons. Placeholders: {name}, {company}, {service}, {sender}."}</p><div class="tpl-manage-list">${tpls
      .map((t) => {
        const canEdit = admin || t.ownerId === state.user.id;
        return `<div class="tpl-manage-card" data-tpl-row="${esc(t.id)}"><div class="tpl-manage-head"><strong>${esc(t.title)}</strong><span class="pill">${esc(t.channel)}</span><span class="sub small">${esc(t.ownerName || (t.ownerId ? "Recruiter" : "Team Default"))}</span></div>${canEdit ? `<div class="tpl-manage-fields"><input type="text" class="tpl-ed-title" value="${esc(t.title)}" placeholder="Button title"><select class="tpl-ed-ch"><option value="both" ${t.channel === "both" ? "selected" : ""}>Both</option><option value="whatsapp" ${t.channel === "whatsapp" ? "selected" : ""}>WhatsApp</option><option value="email" ${t.channel === "email" ? "selected" : ""}>Email</option></select><input type="text" class="tpl-ed-subj" value="${esc(t.subject || "")}" placeholder="Email subject"><textarea class="tpl-ed-body" rows="2">${esc(t.body)}</textarea></div><div class="actions"><button type="button" class="mini-btn" data-save-tpl="${esc(t.id)}">Save</button><button type="button" class="mini-btn danger-btn" data-del-tpl="${esc(t.id)}">Delete</button></div>` : `<div class="sub small">${esc(t.body)}</div>`}</div>`;
      })
      .join("")}</div><form id="new-tpl-form" class="sectiongap"><h3>Add new template</h3><div class="formgrid"><label class="field">Button title *<input name="title" required placeholder="e.g. Sent Proposal Follow-up"></label><label class="field">Channel<select name="channel"><option value="both">WhatsApp &amp; Email</option><option value="whatsapp">WhatsApp only</option><option value="email">Email only</option></select></label>${admin ? `<label class="field">Owner<select name="ownerId"><option value="">Team Default (All)</option>${state.users.filter((u) => u.active).map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join("")}</select></label>` : ""}<label class="field wide">Email subject (optional)<input name="subject" placeholder="Regarding {service} for {company}"></label><label class="field wide">Message *<textarea name="body" rows="3" required placeholder="Hi {name}, ..."></textarea></label></div><div class="modalfoot">${returnLeadId ? `<button type="button" id="tpl-mgr-back">← Back to message picker</button>` : "<span></span>"}<button type="submit" class="primary">Add template →</button></div></form></div>`,
  );
  if ($("#tpl-mgr-back"))
    $("#tpl-mgr-back").onclick = () => openTemplatePicker(returnLeadId, returnChannel);
  modal.querySelectorAll("[data-save-tpl]").forEach((btn) => {
    btn.onclick = async () => {
      const row = btn.closest("[data-tpl-row]");
      btn.disabled = true;
      try {
        const res = await api("/templates/" + btn.dataset.saveTpl, "PATCH", {
          title: row.querySelector(".tpl-ed-title")?.value || "",
          channel: row.querySelector(".tpl-ed-ch")?.value || "both",
          subject: row.querySelector(".tpl-ed-subj")?.value || "",
          body: row.querySelector(".tpl-ed-body")?.value || "",
        });
        state.messageTemplates = res.messageTemplates || state.messageTemplates;
        toast("Template updated");
      } catch (err) {
        toast(err.message);
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    };
  });
  modal.querySelectorAll("[data-del-tpl]").forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const res = await api("/templates/" + btn.dataset.delTpl, "DELETE", {});
        state.messageTemplates = res.messageTemplates || state.messageTemplates;
        toast("Template removed");
        openManageTemplates(returnLeadId, returnChannel);
      } catch (err) {
        toast(err.message);
        if (btn.isConnected) btn.disabled = false;
      }
    };
  });
  $("#new-tpl-form").onsubmit = async (ev) => {
    ev.preventDefault();
    const b = Object.fromEntries(new FormData(ev.target));
    try {
      const res = await api("/templates", "POST", b);
      state.messageTemplates = res.messageTemplates || state.messageTemplates;
      toast("Template added");
      openManageTemplates(returnLeadId, returnChannel);
    } catch (err) {
      toast(err.message);
    }
  };
}
refresh().catch((err) => {
  if (err.status !== 401) login(err.message);
});
