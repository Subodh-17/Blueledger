// Registry overview: every figure is a query over registry records; charts show the period and unit they were computed over.
import { RANGE_NOTE, html, raw, plural, label, name, num, fmtTime, notice, table, empty, actionLabel, hash } from "../util.js";
import { mapView, barChart } from "../ui.js";

export async function page(ctx) {
  const [o, pr] = await Promise.all([ctx.api.get("/overview"), ctx.api.get("/projects", { pageSize: 100, sort: "code" })]);
  const c = o.counts,
    rs = c.recordsByStatus,
    n = (k) => rs[k] || 0,
    scopeOrg = o.scope === "ORGANIZATION";
  const totalRecords = Object.values(rs).reduce((a, b) => a + b, 0);
  const months = o.series.months,
    sum = (a) => a.reduce((x, y) => x + y, 0);
  const points = pr.projects
    .filter((p) => p.latitude != null)
    .map((p) => ({ lat: Number(p.latitude), lon: Number(p.longitude), label: `${p.code} ${p.name}`, id: p.id }));
  const kpi = (v, l) => html`<div class="kpi"><div class="v">${v}</div><div class="l">${l}</div></div>`;
  const cr = c.credits,
    issued = Number(cr.issued),
    parts = [
      ["out", "Outstanding", Number(cr.outstanding)],
      ["ret", "Retired", Number(cr.retired)],
      ["can", "Cancelled", issued - Number(cr.outstanding) - Number(cr.retired)],
    ].filter((p) => p[2] > 0);
  let at = 0;
  const bar = parts
    .map(([k, , v]) => {
      const w = Math.max(4, (v / issued) * 1000),
        r = `<rect class="${k}" x="${at}" width="${w}" height="28"/>`;
      at += w + 3;
      return r;
    })
    .join("");
  const seesQueue = ctx.can("VERIFIER", "NCCR_ADMIN");
  const body = html`
    ${
      ctx.can("FIELD_USER") && !ctx.user.organization
        ? notice(
            "info",
            html`<strong>Your account is ready.</strong> A registry administrator still has to add you to an organization. Until then no projects are shown here. You can already <a href="#/verify">check a record or credit batch</a>.`
          )
        : ""
    }
    ${
      o.provenance.illustrativeProjects > 0
        ? notice(
            "prov",
            html`<strong>Illustrative records.</strong> ${o.provenance.illustrativeProjects} of ${plural(
              o.provenance.totalProjects,
              "project"
            )} here ${
              o.provenance.illustrativeProjects === 1 ? "is" : "are"
            } sample data: not collected in the field, and with no verification standing outside this system.`
          )
        : ""
    }
    ${
      o.chain.ready
        ? ""
        : notice(
            "bad",
            html`<strong>Blockchain network not connected.</strong> ${(o.chain.error || "").replace(
              /\.$/,
              ""
            )}. Submissions are saved; anchoring, verification and issuance are stored and completed automatically once the connection returns.`
          )
    }
    <div class="grid g4">${kpi(c.projects, scopeOrg ? "Organization projects" : "Registered projects")}${kpi(
    n("SUBMITTED") + n("UNDER_REVIEW"),
    "Records awaiting review"
  )}${scopeOrg ? "" : kpi(c.assessmentsAwaitingApproval ?? 0, "Assessments awaiting approval")}</div>
    <div class="grid g2 spaced"><div><section class="card" aria-labelledby="b-h"><h2 id="b-h">Credit balance</h2>${
      issued > 0
        ? html`<p class="figure-lg">${num(
            issued,
            0
          )}</p><p class="muted">credits issued, one per tCO₂e of approved assessment</p><svg class="balance" viewBox="0 0 ${at} 28" preserveAspectRatio="none" aria-hidden="true">${raw(
            bar
          )}</svg><div class="legend split">${parts.map(
            ([k, l, v]) => html`<span><i class="${k}"></i>${l} <b>${num(v, 0)}</b></span>`
          )}</div>`
        : html`<p class="muted">No credits have been issued yet.</p>`
    }<p class="small muted">${RANGE_NOTE}</p></section>
      <section class="card" aria-labelledby="t-h"><h2 id="t-h">Your pending actions</h2>${
        o.tasks.length
          ? html`<ul class="stack">${o.tasks.map(
              (t) => html`<li class="section-head"><a href="${t.href}">${t.label}</a><span class="count">${t.count}</span></li>`
            )}</ul>`
          : html`<p class="muted">Nothing needs your attention right now.</p>`
      }</section></div>
      <section class="card" aria-labelledby="w-h"><h2 id="w-h">Monitoring records</h2>${
        totalRecords
          ? html`<ul class="status-list">${["DRAFT", "SUBMITTED", "UNDER_REVIEW", "NEEDS_REVISION", "VERIFIED", "REJECTED"]
              .filter(n)
              .map(
                (s) =>
                  html`<li>${seesQueue ? html`<a href="#/review?status=${s}">${label("record", s)}</a>` : label("record", s)}<span>${n(
                    s
                  )}</span></li>`
              )}</ul>`
          : html`<p class="muted">No monitoring records have been created yet.</p>`
      }</section></div>
    <div class="grid g2"><section class="card" aria-labelledby="c1"><h2 id="c1">Monitoring records submitted per month</h2>${
      sum(o.series.recordsSubmitted)
        ? barChart({
            labels: months,
            series: [{ name: "Records submitted", values: o.series.recordsSubmitted }],
            unit: "records",
            title: "Monitoring records submitted per month",
            desc: `${sum(o.series.recordsSubmitted)} records between ${months[0]} and ${months.at(-1)}.`,
          })
        : html`<p class="muted">No records were submitted in the last 12 months (${months[0]} to ${months.at(-1)}).</p>`
    }</section>
      <section class="card" aria-labelledby="c2"><h2 id="c2">Credit activity per month</h2>${
        sum(o.series.creditsIssued) + sum(o.series.creditsRetired) + sum(o.series.creditsTransferred)
          ? barChart({
              labels: months,
              series: [
                { name: "Issued", values: o.series.creditsIssued },
                { name: "Transferred", values: o.series.creditsTransferred },
                { name: "Retired", values: o.series.creditsRetired },
              ],
              unit: "credits (tCO₂e)",
              title: "Credit issuance, transfer and retirement per month",
              desc: "Quantities from registry credit events.",
            })
          : html`<p class="muted">No credit events in the last 12 months.</p>`
      }</section></div>
    <section class="card" aria-labelledby="m-h"><div class="section-head"><h2 id="m-h">Project locations</h2><a href="#/projects">Open project registry</a></div>
      ${
        points.length
          ? mapView({
              points,
              tileUrl: ctx.config.map.tileUrl,
              attribution: ctx.config.map.attribution,
              label: `Map of ${points.length} project locations`,
              markerHref: (p) => `#/projects/${p.id}`,
            })
          : html`<p class="muted">No projects have recorded coordinates.</p>`
      }</section>
    <h2>Recent registry activity</h2>${table({
      caption: "Recent registry activity",
      heads: ["Action", "When", "Project", "Record", "By", "Transaction"],
      rows: o.activity.map((a) => [
        actionLabel(a.action),
        fmtTime(a.created_at),
        a.project_code || "—",
        a.record_code || "—",
        `${a.actor_name} (${name("role", a.actor_role)})`,
        hash(a.tx_hash, 6),
      ]),
      empty: empty("No activity yet", "Actions taken in the registry appear here."),
    })}`;
  return {
    title: scopeOrg ? "Organization overview" : "Registry overview",
    lede: scopeOrg ? "Projects, records and credits of your organization." : "Open work, credits and recent activity.",
    body,
  };
}
