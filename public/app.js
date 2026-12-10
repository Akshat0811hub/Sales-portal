const $ = (s) => document.querySelector(s),
  app = $("#app"),
  modal = $("#modal");
let state = { leads: [], users: [], stages: [], audit: [] },
  page = "Overview",
  query = "",
  stageFilter = "",
  ownerFilter = "",
  archived = false;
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
  v
    ? new Intl.DateTimeFormat("en-IN", {
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(v))
    : "Not scheduled";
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
  state.users.find((u) => u.id === id)?.name || "Unassigned";
const active = () => state.leads.filter((l) => !l.archived);
const overdue = (l) => l.followUpAt && new Date(l.followUpAt) < new Date();
const pending = () =>
  active()
    .filter((l) => l.followUpAt && !["Won", "Lost"].includes(l.stage))
    .sort((a, b) => a.followUpAt.localeCompare(b.followUpAt));
function toast(message) {
  $("#toast").textContent = message;
  $("#toast").classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $("#toast").classList.remove("show"), 4000);
}
async function api(url, method = "GET", data) {
  const r = await fetch("/api" + url, {
    method,
    headers: method === "GET" ? {} : { "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const raw = await r.text();
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    result = {
      error: r.ok
        ? "Invalid server response"
        : "Server error (" + r.status + "). Please try again.",
    };
  }
  if (!r.ok) {
    if (r.status === 401 && url != "/login") login();
    throw new Error(result.error || "Request failed");
  }
  return result;
}
async function refresh() {
  const ws = await api("/workspace");
  if (!ws || !ws.user) throw new Error("Could not load workspace");
  let history = { calls: [], messages: [] };
  try {
    history = await api("/history");
  } catch {}
  state = { ...ws, history };
  render();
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
function login(message = "") {
  page = "Overview";
  app.innerHTML = `<div class="login"><section class="login-art"><div class="brand"><i></i>orbit<span class="small"> / SALES</span></div><div><div class="eyebrow">Less friction. More connection.</div><h1>Good relationships.<br>Great outcomes.</h1><p>A calmer place to move conversations forward. Your leads, next steps and team, in one thoughtful workspace.</p></div><div class="small">SALES WORKSPACE · BUILT FOR MOMENTUM</div></section><section class="login-form"><form id="login"><div class="eyebrow">ORBIT / SALES WORKSPACE</div><h1>Welcome back.</h1><p class="sub">Your next opportunity starts here.</p><label for="email">Work email</label><input id="email" type="email" name="email" autocomplete="username" required placeholder="you@company.com"><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required placeholder="Enter your password"><button class="primary">Sign in to workspace →</button><p class="error" id="login-error">${esc(message)}</p><p class="sub small">An invitation-only workspace. Contact your administrator for access.</p></form></section></div>`;
  $("#login").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button");
    button.disabled = true;
    try {
      await api("/login", "POST", Object.fromEntries(new FormData(e.target)));
      await refresh();
    } catch (err) {
      $("#login-error").textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
}
function render() {
  const admin = state.user.role === "admin",
    nav = [
      ["Overview", "◫"],
      ["Leads", "◎"],
      ["Pipeline", "▥"],
      ["Follow-ups", "◷"],
      ["History", "↗"],
      ...(admin
        ? [
          ["Team", "♧"],
          ["Activity", "≋"],
        ]
        : []),
    ];
  app.innerHTML = `<div class="layout"><aside class="sidebar"><div class="brand"><i></i>orbit<span class="small">sales</span></div><div class="workspace"><strong>Sales workspace ↗</strong><span class="sub small">${admin ? "Administrator" : "Sales representative"}</span></div><div class="eyebrow">WORKSPACE</div><nav class="nav">${nav.map(([n, i]) => `<button data-page="${n}" class="${page === n ? "active" : ""}"><span>${i}</span>${n}</button>`).join("")}</nav><div class="side-note"><strong>Make the next move.</strong>A timely follow-up can turn a conversation into an opportunity.<br><br><button data-page="Follow-ups">Your next steps ↗</button></div><div class="profile"><div class="avatar">${initials(state.user.name)}</div><div>${esc(state.user.name)}<div class="sub small">${admin ? "Admin" : "Sales"}</div></div><button data-action="logout" aria-label="Sign out">↪</button></div></aside><main class="main"><header class="topbar"><span>Workspace <span class="small"> / </span> <strong>${page}</strong></span><div class="actions"><span class="live">${admin ? "Team workspace" : "My workspace"}</span><button data-action="refresh" aria-label="Refresh workspace">↻</button><button data-action="logout" aria-label="Sign out">↪</button></div></header><div class="content"><div class="pagehead"><div><div class="eyebrow">${new Intl.DateTimeFormat("en-IN", { weekday: "long", day: "numeric", month: "long" }).format(new Date())}</div><h1>${page === "Overview" ? `Let’s move things forward, ${esc(state.user.name.split(" ")[0])}.` : page === "Follow-ups" ? "Every conversation deserves a next step." : page === "Team" ? "Better, together." : page === "Activity" ? "The full picture." : page === "Pipeline" ? "From hello to handshake." : "Your next opportunities."}</h1><div class="sub">${{ Overview: "A clear view of your relationships and what comes next.", Leads: "Every lead, every detail. Always within reach.", Pipeline: "A little progress, at every stage.", "Follow-ups": "Keep your promises. Build stronger relationships.", Team: "People, ownership and performance in one place.", History: "Your imported call and message records, together.", Activity: "A shared record of changes across your workspace." }[page]}</div></div><div class="actions">${page === "Team" ? '<button class="primary" data-action="add-user">＋ Add teammate</button>' : '<button data-action="export">↓ Export CSV</button><button class="primary" data-action="new">＋ New lead</button>'}</div></div><div id="view">${view()}</div></div></main></div>`;
  bind();
}
function view() {
  switch (page) {
    case "History":
      return historyView();
    case "Overview":
      return overview();
    case "Leads":
      return leadsView();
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
  const leads = active(),
    open = leads.filter((l) => !["Won", "Lost"].includes(l.stage)),
    won = leads.filter((l) => l.stage === "Won"),
    due = pending().filter(overdue);
  return `<section class="hero"><div class="hero-copy"><div class="eyebrow">YOUR DAILY FOCUS</div><h2>${due.length ? "A little follow-up.<br>A lot of possibility." : "Space to focus.<br>Room to grow."}</h2><div class="sub">${due.length ? `${due.length} overdue follow-up${due.length === 1 ? "" : "s"} waiting for your next move.` : "Your opportunities are ready for their next chapter."}</div></div><div class="orbit-art" aria-hidden="true"><div class="ring"></div><div class="ring"></div><div class="ring"></div><div class="orb"></div><div class="hero-number">${open.length}<small>open opportunities</small></div></div></section><section class="stats">${[
    ["Total leads", leads.length, "All active relationships"],
    [
      "Open pipeline",
      money(open.reduce((s, l) => s + l.value, 0)),
      "Potential deal value",
    ],
    [
      "Won revenue",
      money(won.reduce((s, l) => s + l.value, 0)),
      won.length + " successful deals",
    ],
    ["Follow-ups overdue", due.length, "Time for a fresh conversation"],
  ]
    .map(
      ([label, n, foot]) =>
        `<article class="stat"><div class="stat-label">${label}<span>↗</span></div><div class="stat-value">${n}</div><div class="stat-foot">${foot}</div></article>`,
    )
    .join(
      "",
    )}</section><div class="grid"><section class="panel"><div class="panelhead"><h2>Pipeline at a glance</h2><button data-page="Pipeline" class="text-button small">View pipeline ↗</button></div><div class="panelbody">${state.stages
      .map((s) => {
        const count = leads.filter((l) => l.stage === s).length;
        return `<div class="pipeline-row"><span>${s}</span><progress max="${Math.max(leads.length, 1)}" value="${count}" aria-label="${s}: ${count} leads"></progress><strong>${count}</strong></div>`;
      })
      .join(
        "",
      )}</div></section><section class="panel"><div class="panelhead"><h2>On your radar</h2><button data-page="Follow-ups" class="text-button small">View all ↗</button></div><div class="panelbody">${pending().slice(0, 4).map(followRow).join("") || empty("A clear runway", "Schedule a follow-up from any lead.")}</div></section></div><section class="panel sectiongap"><div class="panelhead"><h2>Recent opportunities</h2><button data-page="Leads" class="text-button small">View all leads ↗</button></div>${table(
        leads
          .slice()
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 5),
      )}</section>`;
}
function filtered() {
  return state.leads.filter(
    (l) =>
      Boolean(l.archived) === archived &&
      (!stageFilter || l.stage === stageFilter) &&
      (!ownerFilter || l.ownerId === ownerFilter) &&
      `${l.name} ${l.company} ${l.email} ${l.phone}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
}
function leadsView() {
  return `<div class="toolbar"><input class="search" id="search" type="search" placeholder="Search name, company, email or phone…" aria-label="Search leads" value="${esc(query)}"><select id="stage-filter" aria-label="Filter stage"><option value="">All stages</option>${options(state.stages, stageFilter)}</select>${state.user.role === "admin" ? `<select id="owner-filter" aria-label="Filter owner"><option value="">All owners</option>${state.users.map((u) => `<option value="${u.id}" ${ownerFilter === u.id ? "selected" : ""}>${esc(u.name)}${u.active ? "" : " (inactive)"}</option>`).join("")}</select>` : ""}<select id="archive-filter" aria-label="Show active or archived"><option value="false">Active leads</option><option value="true" ${archived ? "selected" : ""}>Archived leads</option></select></div><section class="panel" id="lead-table">${table(filtered())}</section>`;
}
function table(leads) {
  if (!leads.length)
    return empty(
      "No leads here yet",
      "Add a new lead or adjust your filters to get started.",
    );
  return `<div class="tablewrap"><table><thead><tr><th>Lead / company</th><th>Stage</th><th>Value</th><th>Owner</th><th>Next follow-up</th><th>Priority</th><th>Actions</th></tr></thead><tbody>${leads.map((l) => `<tr><td><div class="person"><div class="avatar">${initials(l.name)}</div><div><button class="text-button" data-lead="${l.id}"><strong>${esc(l.name)}</strong></button><div class="sub small">${esc(l.company || l.email || "Individual lead")}</div></div></div></td><td><span class="pill ${l.stage}">${l.stage}</span></td><td>${money(l.value)}</td><td>${esc(owner(l.ownerId))}</td><td><span class="${overdue(l) ? "pill overdue" : ""}">${date(l.followUpAt)}</span></td><td><span class="pill ${l.priority}">${l.priority}</span></td><td><button data-lead="${l.id}">${can("editLeads") ? "Edit candidate" : "View candidate"}</button></td></tr>`).join("")}</tbody></table></div>`;
}
function pipeline() {
  return `<div class="board">${state.stages
    .map((s) => {
      const leads = active().filter((l) => l.stage === s);
      return `<section class="column"><div class="columnhead"><span>${s}</span><span>${leads.length}</span></div>${leads.map((l) => `<article class="card"><span class="pill ${l.priority}">${l.priority} priority</span><div class="card-title"><button class="text-button" data-lead="${l.id}">${esc(l.name)}</button></div><div class="sub small">${esc(l.company || "Individual lead")}</div><div class="card-bottom"><strong>${money(l.value)}</strong><div class="avatar" title="${esc(owner(l.ownerId))}">${initials(owner(l.ownerId))}</div></div><select data-stage="${l.id}" aria-label="Stage for ${esc(l.name)}">${options(state.stages, l.stage)}</select></article>`).join("") || empty("Open space", "Move a lead here to begin.")}</section>`;
    })
    .join("")}</div>`;
}
function followRow(l) {
  return `<div class="follow-row"><div class="avatar">${initials(l.name)}</div><div class="info"><button class="text-button" data-lead="${l.id}"><strong>${esc(l.name)}</strong></button><div class="sub">${esc(l.nextAction || "Follow up with this lead")} · ${esc(owner(l.ownerId))}</div></div><span class="pill ${overdue(l) ? "overdue" : ""}">${date(l.followUpAt)}</span></div>`;
}
function followups() {
  const all = pending();
  return `<div class="grid">${[
    ["Needs attention", all.filter(overdue)],
    ["Coming up", all.filter((l) => !overdue(l))],
  ]
    .map(
      ([title, list]) =>
        `<section class="panel"><div class="panelhead"><h2>${title}</h2><span class="pill">${list.length}</span></div><div class="panelbody">${list.map(followRow).join("") || empty("You’re all caught up", "Scheduled follow-ups will appear here.")}</div></section>`,
    )
    .join("")}</div>`;
}
const can = (key) =>
  state.user.role === "admin" || state.user.permissions?.[key] !== false;
function team() {
  return `<div class="teamgrid">${state.users
    .map((u) => {
      const leads = active().filter((l) => l.ownerId === u.id);
      return `<article class="panel teamcard"><div class="avatar">${initials(u.name)}</div><h2>${esc(u.name)}</h2><p>${esc(u.email)}</p><span class="pill">${u.role} · ${u.active ? "Active" : "Inactive"}</span><div class="stats"><span><strong>${leads.length}</strong><br><span class="sub small">Assigned leads</span></span><span><strong>${money(leads.filter((l) => l.stage === "Won").reduce((s, l) => s + l.value, 0))}</strong><br><span class="sub small">Won revenue</span></span></div><div class="actions"><button data-edit-user="${u.id}">Edit account & access</button>${u.id !== state.user.id ? `<button data-user="${u.id}">${u.active ? "Deactivate" : "Activate"} access</button>` : ""}</div></article>`;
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
    if (!el) return;
    try {
      if (el.dataset.page) {
        page = el.dataset.page;
        render();
      } else if (el.dataset.lead) openLead(el.dataset.lead);
      else if (el.dataset.editUser) openUser(el.dataset.editUser);
      else if (el.dataset.user) {
        const u = state.users.find((u) => u.id === el.dataset.user);
        await api("/users/" + u.id, "PATCH", { active: !u.active });
        await refresh();
        toast("Team access updated");
      } else
        switch (el.dataset.action) {
          case "new":
            openLead();
            break;
          case "refresh":
            await refresh();
            toast("Workspace refreshed");
            break;
          case "logout":
            await api("/logout", "POST");
            login();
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
    }
  };
  $("#search")?.addEventListener("input", (e) => {
    query = e.target.value;
    $("#lead-table").innerHTML = table(filtered());
  });
  $("#stage-filter")?.addEventListener("change", (e) => {
    stageFilter = e.target.value;
    $("#lead-table").innerHTML = table(filtered());
  });
  $("#owner-filter")?.addEventListener("change", (e) => {
    ownerFilter = e.target.value;
    $("#lead-table").innerHTML = table(filtered());
  });
  $("#archive-filter")?.addEventListener("change", (e) => {
    archived = e.target.value === "true";
    $("#lead-table").innerHTML = table(filtered());
  });
  app.onchange = async (e) => {
    if (e.target.dataset.stage) {
      const l = state.leads.find((l) => l.id === e.target.dataset.stage);
      try {
        await api("/leads/" + l.id, "PATCH", {
          stage: e.target.value,
          updatedAt: l.updatedAt,
        });
        await refresh();
        toast("Pipeline updated");
      } catch (err) {
        e.target.value = l.stage;
        toast(err.message);
      }
    }
  };
}
function field(label, name, value = "", type = "text", wide = false) {
  return `<label class="field ${wide ? "wide" : ""}">${label}<input name="${name}" type="${type}" value="${esc(value)}" ${name === "name" ? "required" : ""} ${type === "number" ? 'min="0" max="1000000000000" step="0.01"' : ""}></label>`;
}
function localDate(value) {
  if (!value) return "";
  const d = new Date(value);
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function show(html) {
  modal.innerHTML = html;
  modal.showModal();
  modal.querySelector("[data-close]").onclick = () => modal.close();
}
function openLead(id) {
  const l = state.leads.find((l) => l.id === id) || {
    name: "",
    stage: "New",
    priority: "Medium",
    ownerId: state.user.id,
    value: 0,
    activities: [],
  };
  show(
    `<div class="modalhead"><div><div class="eyebrow">${id ? "RELATIONSHIP DETAILS" : "A NEW OPPORTUNITY"}</div><h1>${id ? esc(l.name) : "Start a conversation."}</h1></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><form id="lead-form"><div class="formgrid">${field("Candidate / lead name *", "name", l.name)}${field("Company", "company", l.company)}${field("Email", "email", l.email, "email")}${field("Phone", "phone", l.phone, "tel")}${field("Deal value (INR)", "value", l.value, "number")}${field("Source", "source", l.source)}<label class="field">Stage<select name="stage">${options(state.stages, l.stage)}</select></label><label class="field">Priority<select name="priority">${options(["Low", "Medium", "High"], l.priority)}</select></label>${state.user.role === "admin"
      ? `<label class="field">Owner<select name="ownerId">${state.users
        .filter((u) => u.active || u.id === l.ownerId)
        .map(
          (u) =>
            `<option value="${u.id}" ${u.id === l.ownerId ? "selected" : ""}>${esc(u.name)}</option>`,
        )
        .join("")}</select></label>`
      : ""
    }${field("Next follow-up (your local time)", "followUpAt", localDate(l.followUpAt), "datetime-local")}${field("Next action", "nextAction", l.nextAction, "text", true)}<label class="field wide">Notes<textarea name="notes">${esc(l.notes)}</textarea></label></div><p class="error" id="form-error"></p><div class="modalfoot">${id ? `<button type="button" id="archive" class="danger">${l.archived ? "Restore lead" : "Archive lead"}</button>` : "<span></span>"}<button class="primary">${id ? "Save changes" : "Create lead"} →</button></div></form>${id ? `<div class="sectiongap"><h2>Conversation & activity</h2><form id="activity-form" class="activityform"><select name="type" aria-label="Activity type">${options(["note", "call", "email", "meeting", "follow-up"], "note")}</select><input name="text" required placeholder="What happened? Add an update…" aria-label="Activity details"><button class="primary">Log activity</button><label class="small"><input type="checkbox" name="completeFollowUp"> Mark current follow-up complete</label></form><div>${l.activities.map((a) => `<div class="timeline"><span class="pill">${esc(a.type)}</span> ${esc(a.text)}<small>${esc(a.actor)} · ${date(a.time)}</small></div>`).join("")}</div></div>` : ""}</div>`,
  );
  if (id && !can("editLeads"))
    modal
      .querySelectorAll(
        "#lead-form input, #lead-form select, #lead-form textarea, #lead-form button.primary",
      )
      .forEach((el) => (el.disabled = true));
  if (!can("archiveLeads") && $("#archive")) $("#archive").disabled = true;
  if (!can("logActivities"))
    modal
      .querySelectorAll(
        "#activity-form input, #activity-form select, #activity-form button",
      )
      .forEach((el) => (el.disabled = true));
  $("#lead-form").onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    try {
      const b = Object.fromEntries(new FormData(e.target));
      b.followUpAt = b.followUpAt ? new Date(b.followUpAt).toISOString() : "";
      if (id) b.updatedAt = l.updatedAt;
      await api(id ? "/leads/" + id : "/leads", id ? "PATCH" : "POST", b);
      modal.close();
      await refresh();
      toast(id ? "Lead updated" : "New lead created");
    } catch (err) {
      $("#form-error").textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
  $("#archive")?.addEventListener("click", async () => {
    try {
      await api("/leads/" + id, "PATCH", {
        archived: !l.archived,
        updatedAt: l.updatedAt,
      });
      modal.close();
      await refresh();
      toast(l.archived ? "Lead restored" : "Lead archived");
    } catch (err) {
      toast(err.message);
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
        await api("/leads/" + id + "/activities", "POST", b);
        modal.close();
        await refresh();
        openLead(id);
        toast("Activity saved");
      } catch (err) {
        toast(err.message);
      } finally {
        button.disabled = false;
      }
    };
}
function openUser(id) {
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
    createLeads: "Create candidates / leads",
    editLeads: "Edit candidate details, stages and follow-ups",
    archiveLeads: "Archive and restore candidates",
    logActivities: "Log calls, notes and complete follow-ups",
  };
  show(
    `<div class="modalhead"><div><div class="eyebrow">ADMIN CONTROL</div><h2>${id ? "Edit account & access" : "Add teammate"}</h2></div><button data-close aria-label="Close dialog">✕</button></div><div class="modalbody"><form id="user-form"><div class="formgrid">${field("Full name", "name", u.name)}${field("Work email", "email", u.email, "email")}<label class="field">Access role<select name="role" ${u.id === state.user.id ? "disabled" : ""}>${options(["sales", "admin"], u.role)}</select></label><label class="field">Account status<select name="active" ${u.id === state.user.id ? "disabled" : ""}><option value="true" ${u.active ? "selected" : ""}>Active</option><option value="false" ${!u.active ? "selected" : ""}>Inactive</option></select></label></div><div class="sectiongap"><h2>Sales account permissions</h2><p class="sub">Sales accounts see their assigned candidates. Administrators always have full access across the workspace.</p><div class="permission-list">${Object.entries(
      labels,
    )
      .map(
        ([key, label]) =>
          `<label><input type="checkbox" name="perm_${key}" ${u.permissions?.[key] !== false ? "checked" : ""}> ${label}</label>`,
      )
      .join(
        "",
      )}</div></div><div class="sectiongap"><h2>${id ? "Reset password" : "Set password"}</h2><p class="sub">${id ? "Leave blank to keep the current password. A reset signs this user out on every device." : "Use 12–200 characters. Share the password directly with your teammate."}</p><div class="formgrid"><label class="field">New password<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="200" ${id ? "" : "required"}></label><label class="field">Confirm password<input name="confirmPassword" type="password" autocomplete="new-password" ${id ? "" : "required"}></label></div>${id ? '<label class="permission-row"><input type="checkbox" name="revokeSessions"> Sign out all sessions</label>' : ""}</div><p class="error" id="form-error" role="alert"></p><div class="modalfoot"><span class="sub small">Account changes are recorded in the audit history.</span><button class="primary">${id ? "Save account changes" : "Create account"} →</button></div></form></div>`,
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
      await refresh();
      toast(id ? "Account and access updated" : "Teammate added");
    } catch (err) {
      $("#form-error").textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
}
function exportCsv() {
  const rows = page === "Leads" ? filtered() : active();
  const quote = (v) =>
    '"' +
    String(/^[=+@\-\t\r]/.test(String(v)) ? "'" + v : (v ?? "")).replace(
      /"/g,
      '""',
    ) +
    '"';
  const csv = [
    [
      "Name",
      "Company",
      "Email",
      "Phone",
      "Stage",
      "Value INR",
      "Owner",
      "Follow-up",
      "Next action",
    ],
    ...rows.map((l) => [
      l.name,
      l.company,
      l.email,
      l.phone,
      l.stage,
      l.value,
      owner(l.ownerId),
      l.followUpAt,
      l.nextAction,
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
refresh().catch(() => login());

function historyView() {
  const h = state.history || { calls: [], messages: [] };
  return (
    '<div class="grid"><section class="panel"><div class="panelhead"><h2>Call history</h2><span class="pill">' +
    h.calls.length +
    ' records</span></div><div class="panelbody">' +
    (h.calls
      .map(
        (c) =>
          '<div class="timeline"><strong>' +
          esc(c.name || c.phone) +
          '</strong> <span class="pill">' +
          esc(c.status) +
          "</span><div>" +
          esc(c.direction) +
          " · " +
          esc(c.duration) +
          " · " +
          esc(c.owner) +
          "</div><small>" +
          esc(c.time) +
          "</small><div>" +
          esc(c.notes || c.transcript || "") +
          "</div></div>",
      )
      .join("") ||
      empty(
        "No call records",
        "Logged calls from your previous workspace appear here.",
      )) +
    '</div></section><section class="panel"><div class="panelhead"><h2>Message history</h2><span class="pill">' +
    h.messages.length +
    ' records</span></div><div class="panelbody">' +
    (h.messages
      .map(
        (m) =>
          '<div class="timeline"><strong>' +
          esc(m.name) +
          '</strong> <span class="pill">' +
          esc(m.channel) +
          "</span><div>" +
          esc(m.subject || "") +
          "</div><div>" +
          esc(m.text) +
          "</div><small>" +
          esc(m.sender || m.owner) +
          " · " +
          esc(m.time) +
          "</small></div>",
      )
      .join("") || empty("No messages", "Imported messages appear here.")) +
    "</div></section></div>"
  );
}
