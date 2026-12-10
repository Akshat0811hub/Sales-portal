const { load, persist, DIR } = require("../lib/storage");
const { legacyDir } = require("../lib/config");
const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
(async () => {
  const db = await load(),
    admin = db.users.find((u) => u.role === "admin");
  if (!admin) throw new Error("Run npm run setup first");
  const source = path.join(legacyDir, "leads.json");
  const old = fs.existsSync(source)
    ? JSON.parse(fs.readFileSync(source, "utf8"))
    : [];
  if (!Array.isArray(old)) throw new Error("Legacy leads must be an array");
  let count = 0;
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(DIR, "before-import-" + Date.now() + ".json"),
    JSON.stringify(db, null, 2),
    { flag: "wx", mode: 0o600 },
  );
  db.legacyHistory ||= {};
  for (const name of ["call_logs", "messages"]) {
    const file = path.join(legacyDir, name + ".json");
    if (!fs.existsSync(file)) continue;
    const records = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(records))
      throw new Error("Invalid legacy history: " + name);
    const existing = db.legacyHistory[name] || [];
    const identity = (record) =>
      record.id == null ? JSON.stringify(record) : String(record.id);
    const known = new Set(existing.map(identity));
    for (const record of records) {
      if (known.has(identity(record))) continue;
      known.add(identity(record));
      existing.push(record);
    }
    db.legacyHistory[name] = existing;
  }
  for (const row of old) {
    const legacyId =
      row.id ??
      crypto.createHash("sha256").update(JSON.stringify(row)).digest("hex");
    if (db.leads.some((l) => String(l.legacyId) === String(legacyId))) continue;
    const now = new Date().toISOString();
    db.leads.push({
      id: crypto.randomUUID(),
      legacyId,
      name: row.candidateName || row.clientName || "Imported lead",
      company: row.company || "",
      email: row.email || "",
      phone: row.phone || "",
      source: row.channel || "Legacy import",
      priority: "Medium",
      stage: "New",
      value: 0,
      ownerId: (
        db.users.find(
          (u) =>
            u.name.toLowerCase() === String(row.recruiter || "").toLowerCase(),
        ) || admin
      ).id,
      notes: row.recruiterNotes || "",
      nextAction: "Review imported lead and assign owner",
      followUpAt:
        row.followUpDate && Number.isFinite(Date.parse(row.followUpDate))
          ? new Date(row.followUpDate).toISOString()
          : "",
      createdAt: now,
      updatedAt: now,
      archived: false,
      activities: [
        {
          id: crypto.randomUUID(),
          type: "import",
          text:
            "Imported legacy lead. Previous owner: " +
            (row.recruiter || "Unknown") +
            ". Previous status: " +
            (row.status || "Unknown"),
          actor: admin.name,
          time: now,
        },
      ],
    });
    count++;
  }
  await persist(db);
  console.log(
    "Imported " +
      count +
      " leads and merged call/message history. Original legacy files retained.",
  );
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
