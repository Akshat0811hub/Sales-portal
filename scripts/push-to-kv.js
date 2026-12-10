// Copies local records only into an EMPTY Redis key. Never overwrites live data.
const fs = require("node:fs");
const { FILE, kv, parse } = require("../lib/storage");
const config = require("../lib/config");

(async () => {
  if (!config.useKV)
    throw new Error("Configure the Redis REST URL and token first");
  if (!fs.existsSync(FILE))
    throw new Error(
      "Local database not found. Set CRM_DATA_DIR to the source directory.",
    );
  const raw = fs.readFileSync(FILE, "utf8");
  parse(raw);
  if ((await kv(["SET", config.kvKey, raw, "NX"])) !== "OK")
    throw new Error(
      "Destination already contains data. Nothing was overwritten. Back up and reconcile it before migrating.",
    );
  console.log("Local database copied to the empty Redis store.");
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
