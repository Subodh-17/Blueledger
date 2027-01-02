// Disputes on a credit batch. Active disputes pause transfers and retirements in the registry AND freeze the batch on-chain
// via setBatchFrozen until dismissed/withdrawn. Upheld disputes keep the freeze until credits are cancelled via cancelCredits and the dispute is resolved.
import { postIdempotent } from "../api.js";
import { html, plural, badge, name, num, table, empty, notice, opts, field, fmtTime } from "../util.js";

const CATEGORIES = ["EVIDENCE", "DOUBLE_COUNTING", "OWNERSHIP", "CALCULATION", "OTHER"];
const EVENT = {
  RAISED: "Raised",
  REVIEW_STARTED: "Review started",
  UPHELD: "Upheld",
  DISMISSED: "Dismissed",
  WITHDRAWN: "Withdrawn",
  RESOLVED: "Resolved",
};

export async function panel(ctx, creditId, { balances = [] } = {}) {
  let log;
  try {
    log = await ctx.api.get(`/credits/${creditId}/disputes`);
  } catch (e) {
    if (e.status === 401) throw e;
    if (e.status === 403) return "";
    return html`<h2>Disputes</h2>${notice("bad", html`Disputes could not be loaded: ${e.message}`)}`;
  }

  const me = ctx.user.id,
    isAdmin = ctx.can("NCCR_ADMIN");
  ctx.form("dispute", async (f) => {
    const msg = document.getElementById("dsp-error"),
      reason = f.elements.reason.value.trim();
    msg.textContent =
      reason.length < 10
        ? "Describe the concern in at least 10 characters."
        : reason.length > 2000
        ? "The description is too long (2,000 characters at most)."
        : "";
    if (msg.textContent) {
      f.elements.reason.focus();
      return;
    }
    const ok = await ctx.confirm({
      title: "Raise a dispute on this credit batch?",
      body: html`<p>Transfers and retirements of this batch will be paused in the registry and the batch will be frozen on-chain until the dispute is resolved by an NCCR administrator.</p><p class="small muted">Your name, the reason and the time are recorded.</p>`,
      confirmLabel: "Raise dispute",
    });
    if (!ok.ok) return;
    await ctx.run(
      f.querySelector("button[type=submit]"),
      () => ctx.api.post(`/credits/${creditId}/disputes`, { category: f.elements.category.value, reason }),
      "Dispute raised"
    );
    ctx.refresh();
  });
  ctx.on("dsp-review", async (b) => {
    await ctx.run(b, () => ctx.api.post(`/disputes/${b.dataset.id}/start-review`), "Review started");
    ctx.refresh();
  });
  ctx.on("dsp-decide", async (b) => {
    const upheld = b.dataset.d === "UPHELD";
    const r = await ctx.confirm({
      title: `${upheld ? "Uphold" : "Dismiss"} ${b.dataset.code}?`,
      danger: upheld,
      confirmLabel: upheld ? "Uphold dispute" : "Dismiss dispute",
      reasonLabel: "Reason for the decision",
      reasonRequired: true,
      reasonMin: 10,
      body: upheld
        ? html`<p>Upholding records a confirmed problem. The registry hold and on-chain freeze stay in place: transfers and retirements remain blocked.</p><p class="small muted">Once upheld, an NCCR administrator can cancel affected outstanding credits on-chain from this batch page.</p>`
        : html`<p>Dismissing releases the registry hold and unfreezes the batch on-chain, if no other dispute on this batch is still unresolved.</p>`,
    });
    if (!r.ok) return;
    await ctx.run(
      b,
      () => ctx.api.post(`/disputes/${b.dataset.id}/decision`, { decision: b.dataset.d, reason: r.reason }),
      upheld ? "Dispute upheld" : "Dispute dismissed"
    );
    ctx.refresh();
  });
  ctx.on("dsp-withdraw", async (b) => {
    const r = await ctx.confirm({
      title: `Withdraw ${b.dataset.code}?`,
      body: "Withdrawing releases the registry hold and unfreezes the batch on-chain if no other dispute on this batch is unresolved.",
      confirmLabel: "Withdraw dispute",
      reasonLabel: "Reason",
      reasonRequired: false,
    });
    if (!r.ok) return;
    await ctx.run(b, () => ctx.api.post(`/disputes/${b.dataset.id}/withdraw`, { reason: r.reason || undefined }), "Dispute withdrawn");
    ctx.refresh();
  });

  ctx.on("dsp-resolve", async (b) => {
    const r = await ctx.confirm({
      title: `Resolve ${b.dataset.code}?`,
      body: "Use this after the affected credits have been cancelled. The remaining credits can be transferred and retired again, if no other dispute on this batch is unresolved.",
      confirmLabel: "Resolve dispute",
      reasonLabel: "What was corrected",
      reasonRequired: true,
      reasonMin: 10,
    });
    if (!r.ok) return;
    await ctx.run(b, () => ctx.api.post(`/disputes/${b.dataset.id}/resolve`, { reason: r.reason }), "Dispute resolved");
    ctx.refresh();
  });

  const upheld = log.disputes.filter((d) => d.status === "UPHELD");
  const holdableBalances = balances.filter((b) => b.balance > 0);
  if (isAdmin && upheld.length && holdableBalances.length) {
    ctx.form("cancel-credits", async (f) => {
      const err = document.getElementById("cnc-error");
      err.textContent = "";
      const holderOrgId = Number(f.elements.holderOrgId.value);
      const disputeId = Number(f.elements.disputeId.value);
      const amount = Number(f.elements.amount.value);
      const reason = f.elements.reason.value.trim();
      const bal = holdableBalances.find((b) => b.org_id === holderOrgId)?.balance || 0;
      if (!Number.isInteger(amount) || amount < 1) {
        err.textContent = "Enter a whole number of at least 1.";
        f.elements.amount.focus();
        return;
      }
      if (amount > bal) {
        err.textContent = `Selected holder has only ${plural(bal, "credit")} remaining.`;
        f.elements.amount.focus();
        return;
      }
      if (reason.length < 5) {
        err.textContent = "Enter a cancellation reason (at least 5 characters).";
        f.elements.reason.focus();
        return;
      }
      const holder = holdableBalances.find((b) => b.org_id === holderOrgId);
      const ok = await ctx.confirm({
        title: `Cancel ${plural(amount, "credit")} on-chain?`,
        danger: true,
        confirmLabel: "Cancel credits permanently",
        body: html`<p>${plural(amount, "outstanding credit")} held by ${
          holder?.name || "this organization"
        } will be permanently cancelled on-chain and removed from circulating supply.</p>`,
      });
      if (!ok.ok) return;
      const out = await postIdempotent(
        ctx,
        `${creditId}:cancel`,
        `/credits/${creditId}/cancel`,
        { holderOrgId, amount, disputeId, reason },
        f.querySelector("button[type=submit]")
      );
      if (!out) return;
      ctx.toast(`Cancelled ${plural(out.cancelledAmount, "credit")} on-chain`);
      ctx.refresh();
    });
  }

  const actions = (d) => {
    const own = d.raised_by === me,
      out = [];
    if (isAdmin && !own && d.status === "OPEN")
      out.push(html`<button type="button" class="secondary sm" data-action="dsp-review" data-id="${d.id}">Start review</button>`);
    if (isAdmin && !own && d.status === "UNDER_REVIEW")
      out.push(
        html`<button type="button" class="primary sm" data-action="dsp-decide" data-d="UPHELD" data-id="${d.id}" data-code="${d.code}">Uphold</button> <button type="button" class="secondary sm" data-action="dsp-decide" data-d="DISMISSED" data-id="${d.id}" data-code="${d.code}">Dismiss</button>`
      );
    if (isAdmin && !own && d.status === "UPHELD")
      out.push(
        html`<button type="button" class="secondary sm" data-action="dsp-resolve" data-id="${d.id}" data-code="${d.code}">Resolve</button>`
      );
    if (own && ["OPEN", "UNDER_REVIEW"].includes(d.status))
      out.push(
        html`<button type="button" class="secondary sm" data-action="dsp-withdraw" data-id="${d.id}" data-code="${d.code}">Withdraw</button>`
      );
    if (isAdmin && own && ["OPEN", "UNDER_REVIEW"].includes(d.status))
      out.push(html`<span class="small muted">Another administrator must review this.</span>`);
    return html`${out}`;
  };
  const held = log.disputes.filter((d) => ["OPEN", "UNDER_REVIEW", "UPHELD"].includes(d.status)).map((d) => d.code);
  return html`<h2>Disputes</h2>
    ${
      held.length
        ? notice(
            "warn",
            html`<strong>Transfers and retirements of this batch are paused</strong> while ${held.join(", ")} ${
              held.length === 1 ? "stands" : "stand"
            }. ${log.note}`
          )
        : notice("info", log.note)
    }
    ${
      log.disputes.length
        ? table({
            caption: "Disputes on this credit batch",
            heads: ["Dispute", "Concern", "Raised", "Status", "Decision", "Actions"],
            rows: log.disputes.map((d) => [
              d.code,
              html`<strong>${name("dcat", d.category)}</strong><br>${d.reason}`,
              html`${fmtTime(d.created_at)}<br><span class="small muted">${d.raised_by_name}</span>`,
              badge("dispute", d.status),
              d.resolution_note
                ? html`${d.resolution_note}<br><span class="small muted">${d.reviewer_name || ""}${
                    d.resolved_at ? ` · ${fmtTime(d.resolved_at)}` : ""
                  }</span>`
                : html`<span class="muted">${d.reviewer_name ? `Reviewer: ${d.reviewer_name}` : "No decision yet"}</span>`,
              actions(d),
            ]),
          })
        : empty("No disputes", "No concern has been raised about this credit batch.")
    }
    ${log.disputes.map(
      (d) =>
        html`<details class="card"><summary>History of ${d.code}</summary>${table({
          caption: `History of ${d.code}`,
          heads: ["When", "Event", "By", "Note"],
          rows: d.events.map((e) => [fmtTime(e.created_at), EVENT[e.event_type] || e.event_type, e.actor_name, e.note || "—"]),
        })}</details>`
    )}
    ${
      isAdmin && upheld.length && holdableBalances.length
        ? html`<form class="card" data-form="cancel-credits" novalidate aria-label="Cancel credits on-chain"><h3>Cancel credits for upheld dispute</h3>
      <div class="row">${field({
        id: "cnc-dispute",
        label: "Upheld dispute",
        required: true,
        children: html`<select id="cnc-dispute" name="disputeId">${upheld.map(
          (d) => html`<option value="${d.id}">${d.code} — ${name("dcat", d.category)}</option>`
        )}</select>`,
      })}
      ${field({
        id: "cnc-holder",
        label: "Holder organization",
        required: true,
        children: html`<select id="cnc-holder" name="holderOrgId">${holdableBalances.map(
          (b) => html`<option value="${b.org_id}">${b.name} (${num(b.balance, 0)})</option>`
        )}</select>`,
      })}
      ${field({
        id: "cnc-amount",
        label: "Quantity to cancel",
        required: true,
        unit: "credits",
        help: "Whole number",
        children: html`<input id="cnc-amount" name="amount" type="number" min="1" step="1" value="1">`,
      })}</div>
      ${field({
        id: "cnc-reason",
        label: "Cancellation reason",
        required: true,
        help: "At least 5 characters; recorded on-chain via case hash and in the audit log.",
        children: html`<textarea id="cnc-reason" name="reason" rows="2" maxlength="2000"></textarea>`,
      })}
      <p class="error small" id="cnc-error" role="alert"></p><button type="submit" class="danger">Cancel credits on-chain</button></form>`
        : ""
    }
    <form class="card" data-form="dispute" novalidate aria-label="Raise a dispute"><h3>Raise a dispute</h3>
      <div class="row">${field({
        id: "dsp-category",
        label: "Kind of concern",
        required: true,
        children: html`<select id="dsp-category" name="category">${opts(
          CATEGORIES.map((k) => [k, name("dcat", k)]),
          "EVIDENCE"
        )}</select>`,
      })}
      ${field({
        id: "dsp-reason",
        label: "What is the concern?",
        required: true,
        help: "10 to 2,000 characters. Do not include personal contact details.",
        children: html`<textarea id="dsp-reason" name="reason" rows="3" maxlength="2000"></textarea>`,
      })}</div>
      <p class="error small" id="dsp-error" role="alert"></p><button type="submit" class="secondary">Raise dispute</button></form>`;
}
