// Public verification: compares a record's stored hash with the content recomputed from the registry and the hash anchored on-chain.
import { MEASURES, RANGE_NOTE, html, badge, name, prov, num, fmtDate, fmtTime, table, empty, notice, hash } from "../util.js";
import { hashJSON } from "../keccak.js";

export async function page(ctx, seg) {
  const code = seg[0] ? decodeURIComponent(seg[0]) : "";
  let result = null,
    error = null;
  if (code) {
    try {
      result = await ctx.api.get(`/public/verify/${encodeURIComponent(code)}`);
    } catch (e) {
      error = e;
    }
  }
  ctx.form("verify", (f) => {
    const c = f.elements.code.value.trim();
    if (c) location.hash = `#/verify/${encodeURIComponent(c)}`;
  });
  ctx.on("save-record", () => save(result));
  const reg = !code ? await ctx.api.get("/public/registry") : null;
  return {
    title: "Public verification",
    lede: "Check a record or credit batch against the hash anchored on the blockchain network.",
    body: html`<form class="card" data-form="verify" role="search"><label for="code">Record code or credit batch</label><div class="verify-row"><input id="code" name="code" value="${code}" placeholder="For example MR-00001 or CB-00001" required><button type="submit" class="primary">Verify</button></div></form>
      ${
        error
          ? notice(
              error.status === 404 ? "warn" : "bad",
              error.status === 404
                ? html`No record or credit batch was found for <strong>${code}</strong>. Check the identifier and try again.`
                : error.message
            )
          : ""
      }
      ${result ? view(result) : ""}
      ${
        reg
          ? html`<h2>Registry summary</h2>${notice("info", reg.disclaimer)}<div class="grid g4"><div class="kpi"><div class="v">${
              reg.projects.length
            }</div><div class="l">Projects</div></div><div class="kpi"><div class="v">${num(
              reg.totals.issued,
              0
            )}</div><div class="l">Credits issued</div></div><div class="kpi"><div class="v">${num(
              reg.totals.retired,
              0
            )}</div><div class="l">Credits retired</div></div><div class="kpi"><div class="v">${num(
              reg.totals.outstanding,
              0
            )}</div><div class="l">Credits outstanding</div></div></div>
        <h2>Credit batches</h2><p class="small muted">${RANGE_NOTE}</p>${table({
              caption: "Credit batches",
              heads: ["Batch", "Project", "Record", "Quantity", "Retired", "Cancelled", "Status", "Issued", "Transaction"],
              rows: reg.credits.map((c) => [
                html`<a href="#/verify/${c.batch_code}">${c.batch_code}</a>${
                  c.is_frozen ? html`<br><span class="badge warn">Frozen on-chain</span>` : ""
                }`,
                html`${c.project_code} ${prov(c.data_origin)}`,
                c.record_code,
                num(c.quantity, 0),
                num(c.retired, 0),
                num(c.cancelled || 0, 0),
                badge("credit", c.status),
                fmtTime(c.issued_at),
                hash(c.tx_hash, 6),
              ]),
              empty: empty("No credit batches", ""),
            })}`
          : ""
      }`,
    after: (root) =>
      root.querySelector("#record-file")?.addEventListener("change", async (e) => {
        const f = e.target.files[0];
        if (f) root.querySelector("#file-result").innerHTML = checkFile(await readText(f), result).s;
      }),
  };
}
const readText = (f) =>
  new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(r.result);
    r.onerror = () => no(r.error);
    r.readAsText(f);
  });

function save(v) {
  const file = {
    about:
      "Published content of one monitoring record. The keccak-256 hash of `record`, written as JSON with sorted keys and no spaces, equals `contentHash` on the network. The exact position, the note and external references are present only as salted hashes.",
    code: v.code,
    dataOrigin: v.provenance,
    network: { ...v.network, recordId: v.content.recordId },
    contentHash: v.onChain?.contentHash ?? v.hashes.stored,
    evidenceRoot: v.onChain?.evidenceRoot ?? v.hashes.evidenceRootStored,
    record: v.content.record,
  };
  const a = document.createElement("a"),
    url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
  a.href = url;
  a.download = `${v.code}-revision-${v.revision}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Recomputes the hash of the file's record here and compares it with the network, never with a hash written in the file. */
function checkFile(text, v) {
  const notRecord = notice("warn", "This is not a record file downloaded from this page.");
  let rec;
  try {
    rec = JSON.parse(text).record;
  } catch {
    return notRecord;
  }
  if (!rec?.recordUuid) return notRecord;
  if (rec.recordUuid !== v.content.record.recordUuid) return notice("warn", html`This file belongs to a different record, not ${v.code}.`);
  const got = hashJSON(rec),
    want = v.onChain?.contentHash ?? v.hashes.stored,
    where = v.onChain ? "anchored on the network" : "held by the registry (the network could not be reached)";
  const both = html`<dl class="kv"><dt>Recomputed from the file</dt><dd>${hash(got, 14)}</dd><dt>${
    v.onChain ? "On the network" : "In the registry"
  }</dt><dd>${hash(want, 14)}</dd></dl>`;
  return got === want
    ? notice("ok", html`<strong>The file matches the hash ${where}.</strong>${both}`)
    : notice(
        "bad",
        html`<strong>The file does not match the hash ${where}.</strong> At least one value differs from what was anchored.${both}`
      );
}

const WITHHELD = {
  BEING_EDITED: "This record is being prepared or revised. Its content is published once it is submitted and anchored.",
  OLDER_FORMAT:
    "This record was submitted before published records were introduced. Its hash covers the exact position and the note, which are not public, so its content cannot be offered for checking.",
};
function published(v) {
  if (!v.content) return html`<section class="card"><h2>Published record</h2><p>${WITHHELD[v.contentWithheld]}</p></section>`;
  const r = v.content.record;
  return html`<section class="card"><h2>Published record</h2><p class="muted">This is the content behind the hash. Download it, change any value, and check the file below: the hash no longer matches.</p>
    <dl class="kv"><dt>Activity</dt><dd>${name("act", r.activityType)}</dd><dt>Activity date</dt><dd>${fmtDate(
    r.activityDate
  )}</dd><dt>Area</dt><dd>${num(r.areaHa)} ha</dd>${Object.entries(r.measurements).map(
    ([k, x]) => html`<dt>${MEASURES[k]?.[0] || k}</dt><dd>${num(x)} ${MEASURES[k]?.[1] || ""}</dd>`
  )}${(r.species || []).map((s) => html`<dt>${s.name}</dt><dd>${num(s.count, 0)} ${s.unit || ""}</dd>`)}</dl>
    <h3>Evidence list</h3>${table({
      caption: "Evidence list",
      heads: ["Type", "Captured", "SHA-256 of the file"],
      rows: r.evidence.map((e) => [
        name("kind", e.kind),
        fmtDate(e.captureDate),
        e.sha256 ? hash(e.sha256, 14) : "Reference only, no file held",
      ]),
    })}
    <p class="small muted">Not published: the exact position, the collector's note, external references, file names and personal names. The first three are sealed inside the hash, so changing them would still be detected.</p>
    <p><button type="button" class="primary" data-action="save-record">Download record</button></p>
    <h3>Check a downloaded file</h3><label for="record-file">Record file (JSON). It is read in your browser and not uploaded.</label><input id="record-file" type="file" accept=".json,application/json"><div id="file-result" role="status"></div></section>`;
}

function view(v) {
  const c = v.checks;
  const explain = html`<section class="card"><h2>What this verification does and does not show</h2><div class="grid g2"><div><h3>Verified here</h3><ul><li>The stored record content produces the same hash as the one recorded when it was submitted.</li><li>That hash matches the hash anchored on the blockchain network for this record.</li><li>The status held in the registry agrees with the status recorded on the network.</li></ul></div>
    <div><h3>Not verified here</h3><ul><li>That the measurements, locations or images are true.</li><li>That restoration took place or carbon was removed.</li><li>Accreditation under an external carbon standard or legal recognition of any credit.</li></ul></div></div></section>`;
  return html`<h2>${v.code} · ${v.project} ${prov(v.provenance)}</h2><p class="muted">${v.projectName} · revision ${
    v.revision
  } · registry status ${badge("record", v.status)}</p>
    ${
      v.consistent === true
        ? notice(
            "ok",
            html`<strong>Record integrity confirmed.</strong> The stored record, its recomputed hash and the anchored hash agree.`
          )
        : v.contentWithheld === "BEING_EDITED" && c?.onChainMatchesStored
        ? notice(
            "warn",
            "This record is being revised. Edits are not anchored until it is submitted again, so the recomputed hash may differ from the anchored one."
          )
        : v.consistent === false
        ? notice(
            "bad",
            html`<strong>Mismatch detected.</strong> The registry and the blockchain network disagree for this record. Review the checks below.`
          )
        : notice(
            "warn",
            html`<strong>Blockchain comparison unavailable.</strong> ${
              v.onChainError || "The network could not be reached."
            } Integrity could not be checked against the network.`
          )
    }
    <div class="grid g2"><section class="card"><h3>Integrity checks</h3>${
      c
        ? html`<dl class="kv"><dt>Stored hash equals recomputed hash</dt><dd>${badge(
            "tx",
            c.storedMatchesRecomputed ? "CONFIRMED" : "FAILED"
          )}</dd><dt>Anchored hash equals stored hash</dt><dd>${badge(
            "tx",
            c.onChainMatchesStored ? "CONFIRMED" : "FAILED"
          )}</dd><dt>Status consistent with the network</dt><dd>${badge("tx", c.statusConsistent ? "CONFIRMED" : "FAILED")}</dd></dl>`
        : html`<p class="muted">Not available.</p>`
    }
        <h3>Content hash</h3><dl class="kv"><dt>Stored</dt><dd>${hash(v.hashes.stored, 14)}</dd><dt>Recomputed</dt><dd>${hash(
    v.hashes.recomputed,
    14
  )}</dd><dt>On the network</dt><dd>${hash(
    v.onChain?.contentHash,
    14
  )}</dd></dl><p class="small muted">A matching hash proves consistency with the hashed content only.</p></section>
      <section class="card"><h3>Blockchain network</h3><dl class="kv"><dt>Chain ID</dt><dd>${
        v.network?.chainId ?? "—"
      }</dd><dt>Smart contract</dt><dd>${hash(v.network?.contractAddress, 38)}</dd><dt>Latest block</dt><dd>${
    v.network?.blockNumber ?? "—"
  }</dd><dt>Network record status</dt><dd>${
    v.onChain ? v.onChain.status.replaceAll("_", " ").toLowerCase() : "—"
  }</dd><dt>Anchoring transaction</dt><dd>${hash(v.anchorTx, 12)}</dd>
        ${
          v.onChain?.verifier && v.onChain.verifier !== "0x0000000000000000000000000000000000000000"
            ? html`<dt>Verification recorded by</dt><dd>${hash(v.onChain.verifier, 38)}</dd>`
            : ""
        }</dl></section></div>
    ${published(v)}
    ${
      v.credit
        ? html`<h3>Credit batch ${v.credit.batch}</h3><p>${num(v.credit.quantity, 0)} issued · ${num(v.credit.retired, 0)} retired${
            Number(v.credit.cancelled || 0) > 0 ? ` · ${num(v.credit.cancelled, 0)} cancelled` : ""
          }${v.credit.isFrozen ? " · frozen on-chain" : ""} · ${badge("credit", v.credit.status)} · ${
            v.credit.label
          } · issuance transaction ${hash(v.credit.txHash, 8)}</p><p class="small muted">${RANGE_NOTE}</p>
      ${table({
        caption: "Credit events",
        heads: ["When", "Event", "From", "To", "Quantity", "Transaction"],
        rows: v.events.map((e) => [
          fmtTime(e.created_at),
          { ISSUED: "Issued", TRANSFERRED: "Transferred", RETIRED: "Retired", CANCELLED: "Cancelled" }[e.event_type] || e.event_type,
          e.from_org || "—",
          e.to_org || "—",
          num(e.amount, 0),
          hash(e.tx_hash, 8),
        ]),
      })}`
        : html`<p class="muted">No credits have been issued for this record.</p>`
    }
    <p class="small muted">${v.disclaimer}</p>${explain}`;
}
