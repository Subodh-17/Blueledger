// database/evidence-keys.js — evidence encryption keys, run by the operator (settings from backend/.env; see docs/OPERATIONS.md).
//   node database/evidence-keys.js new-key <id>   prints a new EVIDENCE_KEK_CURRENT value; changes nothing
//   node database/evidence-keys.js status         how many files are stored under which key; changes nothing
//   node database/evidence-keys.js rotate         moves every file's data key to EVIDENCE_KEK_CURRENT; files are not rewritten
const path = require("path");
const from = (m) => require(path.join(__dirname, "..", "backend", "src", m));

async function main([command, id]) {
  const evidence = from("services/crypto");
  if (command === "new-key") {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id || "")) throw new Error("Give the key a name, for example: new-key 2027-01");
    return console.log(evidence.generateKey(id));
  }
  if (!["status", "rotate"].includes(command)) throw new Error("Use new-key <id>, status or rotate");
  const db = from("db");
  if (command === "rotate") {
    const out = await evidence.rewrapAll(db);
    console.log(`Moved ${out.rewrapped}, already current ${out.skipped}, failed ${out.failed.length}`);
    if (out.failed.length)
      throw new Error(`Keep EVIDENCE_KEK_PREVIOUS: these files still need it: ${out.failed.map((f) => f.id).join(", ")}`);
  }
  console.log(`New files: ${evidence.problem() || (evidence.enabled() ? "encrypted" : "stored unencrypted")}`);
  for (const r of (
    await db.query(
      "SELECT COALESCE(enc_key_id, 'not encrypted') AS key, COUNT(*)::int AS files FROM evidence WHERE storage_uri IS NOT NULL GROUP BY 1 ORDER BY 1"
    )
  ).rows)
    console.log(`${r.key}: ${r.files}`);
}
main(process.argv.slice(2)).then(
  () => process.exit(0),
  (e) => {
    console.error("Not done:", e.message);
    process.exit(1);
  }
);
