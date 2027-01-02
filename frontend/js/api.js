// REST client. The signed-in token lives in sessionStorage (cleared when the tab closes).
const KEY = "bcr_token";
export const getToken = () => sessionStorage.getItem(KEY);
export const setToken = (t) => (t ? sessionStorage.setItem(KEY, t) : sessionStorage.removeItem(KEY));

// Base API origin: defaults to relative /api, or uses window.__API_BASE__ / localStorage("API_BASE") if deployed cross-origin.
function sanitizeApiBase(rawBase) {
  if (!rawBase || typeof rawBase !== "string") return "";
  const val = rawBase.trim();
  if (!val) return "";
  if (val.startsWith("/") && !val.startsWith("//")) return val.replace(/\/+$/, "");
  try {
    const loc = typeof window !== "undefined" ? window.location : null;
    const u = new URL(val, loc?.origin || "http://localhost");
    const isLocal = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1";
    if (u.protocol === "https:" || (u.protocol === "http:" && isLocal) || (loc?.origin && u.origin === loc.origin)) {
      return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
    }
  } catch (e) {
    console.warn(`The server address ${JSON.stringify(val)} is not valid and is ignored: ${e.message}`);
  }
  return "";
}
export const getApiBase = () =>
  (typeof window !== "undefined" && sanitizeApiBase(window.__API_BASE__ || window.localStorage?.getItem("API_BASE") || "")) || "";
const apiUrl = (path) => `${getApiBase()}/api${path}`;

function fail(res, data) {
  const d = data?.details;
  const shown = d && !d.operationId && !d.txHash ? Object.entries(d).filter(([k]) => k !== "code") : [];
  const detail =
    d && !d.operationId && !d.txHash && shown.length
      ? " — " +
        (d.failed
          ? d.failed.map((f) => f.detail).join("; ")
          : shown.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("; "))
      : "";
  return Object.assign(new Error((data?.error || `Request failed (${res.status})`) + detail), {
    status: res.status,
    details: d,
    requestId: data?.requestId,
  });
}
const ANSWER_LIMIT = 120000; // ms; longer than a sleeping server's start and a blockchain confirmation
const WAKE_WAITS = [2000, 4000, 8000, 12000, 15000, 20000, 25000]; // ms, 86 s in all: a start took 47 s on 2026-12-29
/** The host answers 502-504 itself while the server starts. The server's own errors are JSON. */
const isWaking = (res) => [502, 503, 504].includes(res.status) && !(res.headers.get("content-type") || "").includes("json");
async function request(method, path, body, extra) {
  const headers = { ...extra };
  const t = getToken();
  if (t) headers.authorization = `Bearer ${t}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res;
  const slow = setTimeout(() => window.dispatchEvent(new Event("api-slow")), 4000); // free hosting stops the API when idle
  // Only reads and sign-in are sent again: any other request may already have been carried out.
  const waits = method === "GET" || path === "/auth/login" ? WAKE_WAITS : [];
  try {
    for (let i = 0; ; i++) {
      res = await fetch(apiUrl(path), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(ANSWER_LIMIT),
      })
        // From another address the browser hides the host's 502 and fetch rejects, which looks the same as a lost connection.
        .catch((e) => {
          if (e.name !== "TypeError" || i >= waits.length || navigator.onLine === false) throw e;
        });
      if (res && (!isWaking(res) || i >= waits.length)) break;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  } catch (e) {
    const late = e.name === "TimeoutError";
    throw Object.assign(
      new Error(
        !late
          ? "The server cannot be reached. Check your connection and try again."
          : method === "GET"
          ? "The server did not answer in time. Try again."
          : "The server did not answer in time. Your change may still have been saved: reload the page and check before you repeat it."
      ),
      { network: true }
    );
  } finally {
    clearTimeout(slow);
  }
  if (isWaking(res)) throw Object.assign(new Error("The server is not ready yet. Try again in a minute."), { status: res.status });
  const data = (res.headers.get("content-type") || "").includes("json") ? await res.json().catch(() => null) : null;
  if (!res.ok) throw fail(res, data);
  return data;
}
const qs = (o) => {
  const p = new URLSearchParams(Object.entries(o || {}).filter(([, v]) => v !== "" && v != null));
  return p.toString() ? `?${p}` : "";
};

export const api = {
  get: (p, query) => request("GET", p + qs(query)),
  post: (p, b, headers) => request("POST", p, b || {}, headers),
  put: (p, b) => request("PUT", p, b),
  patch: (p, b) => request("PATCH", p, b),
  delete: (p, b) => request("DELETE", p, b || {}),
  /** Multipart upload with progress callback (0-100). */
  upload(path, form, onProgress) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open("POST", apiUrl(path));
      if (getToken()) x.setRequestHeader("authorization", `Bearer ${getToken()}`);
      x.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      x.onerror = () =>
        reject(Object.assign(new Error("The upload could not be completed. Check your connection and try again."), { network: true }));
      x.onload = () => {
        const ok = x.status >= 200 && x.status < 300;
        try {
          const data = JSON.parse(x.responseText);
          ok ? resolve(data) : reject(fail({ status: x.status }, data));
        } catch {
          reject(
            ok
              ? new Error("The server's answer to the upload could not be read. Check the evidence list before trying again.")
              : fail({ status: x.status }, null)
          );
        }
      };
      x.send(form);
    });
  },
  async blobUrl(path) {
    const t = getToken();
    let res;
    try {
      res = await fetch(apiUrl(path), { headers: t ? { authorization: `Bearer ${t}` } : {} });
    } catch {
      throw Object.assign(new Error("The server cannot be reached. Check your connection and try again."), { network: true });
    }
    if (!res.ok) {
      const d = await res.json().catch(() => null);
      throw Object.assign(new Error(d?.error || "File unavailable"), { status: res.status, requestId: d?.requestId });
    }
    return URL.createObjectURL(await res.blob());
  },
};

/** Send a mutating ledger request with a user-scoped pending idempotency key; preserve it across ambiguous retries and retire it once confirmed or rejected. */
export async function postIdempotent(ctx, scope, path, body, btn, sign = null) {
  const uid = ctx.user?.id;
  if (!uid) {
    ctx.toast("Your session has ended. Sign in again to continue.", "error");
    return null;
  }
  const slot = `bcr_idem:${uid}:${scope}:${JSON.stringify(body)}`;
  const key =
    sessionStorage.getItem(slot) || [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  sessionStorage.setItem(slot, key);
  const headers = { "idempotency-key": key };
  try {
    const out = await ctx.run(btn, async () => {
      if (!sign) return api.post(path, body, headers);
      // The server stored the request before the wallet is asked, so a signed transaction is recorded even if this page closes here.
      const { wallet } = await api.post(`${path}/prepare`, body, headers);
      if (!wallet) return api.post(path, body, headers);
      const txHash = wallet.txHash || (await sign(wallet));
      for (let left = 5; ; left--) {
        try {
          return await api.post(path, { ...body, txHash }, headers);
        } catch (e) {
          if (e.details?.code !== "TX_NOT_VISIBLE" || !left) throw e;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    });
    sessionStorage.removeItem(slot);
    return out;
  } catch (e) {
    const keep =
      e.network ||
      !e.status ||
      e.status >= 500 ||
      e.status === 401 ||
      e.status === 429 ||
      (e.status === 409 && e.details?.code === "OPERATION_IN_PROGRESS");
    if (!keep) sessionStorage.removeItem(slot);
    throw e;
  }
}
