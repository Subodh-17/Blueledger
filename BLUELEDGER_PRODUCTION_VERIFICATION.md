# BlueLedger Production Verification & Deployment Plan

**Status Timestamp (UTC):** `2026-12-26T07:49Z`  
**Overall Verdict:** **`PARTIAL`** — Preview connection, live Render `/health`, database `SELECT 1`, CORS allowlist, CSP, bad-credentials login, unauthenticated `401` enforcement, and local DB-free checks all **PASS**. Production domain (`https://blueledger-nine.vercel.app`) has **NOT** been promoted yet, `sw.js` `v5` / `render.yaml` / `frontend/vercel.json` / `api.js` fixes are uncommitted and undeployed, authenticated live workflows have not been tested (no test account), and 23 local DB-backed test suites are blocked because Docker Desktop is stopped.

---

## 1. Current State (Pre-Approval — Nothing Mutated in Production)

| Component | Target | Current State |
|---|---|---|
| Vercel Production | `https://blueledger-nine.vercel.app` | **Untouched** (`dpl_5TaeS5Q7y8euGrWG2Jb4smy7XMWW`, old CSP `connect-src 'self'`, `window.__API_BASE__: null`, same-origin `/health` → `503`) |
| Vercel Preview | `https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app` | **Live preview** (`dpl_33RPM5kBBtcYUidN4CfGKHuXe3hf`, built from `e0cc2cf`; does **not** yet include the new `sw.js` `v5` and `api.js` fixes) |
| Render Backend | `https://blueledger-backend-ihtb.onrender.com` (`srv-dcnld8uc6qcc73dp4kn0`, Free, Singapore, auto-deploy Off) | **Live** (`GET /health` → `200 ok`, DB `connected`, `0` public projects/credits/txs, blockchain `NOT_CONNECTED`) |
| Integration Branch | `feat/connect-render-backend` @ `e0cc2cf` + local minimal fixes | **Unpushed, unmerged** (`main` and `integration/final-release` untouched) |

---

## 2. Files Changed in `E:\Projects\blueledger-render-connect`

### Committed in `e0cc2cf`
- `frontend/js/config.js`
- `frontend/index.html`
- `frontend/sw.js` (`v4`)
- `vercel.json`
- `scripts/check-frontend.js`
- `docs/VERCEL_RENDER_INTEGRATION_REPORT.md`

### Minimal Fixes Applied in This Pass (Uncommitted — Ready for Review)
- `frontend/sw.js` — `bcmrv-shell-v5`, skip `/api/`, `/health`, `/metrics`, cache only `r.ok && r.type === "basic"`.
- `render.yaml` — `region: singapore`, `CORS_ORIGINS: https://blueledger-nine.vercel.app`.
- `frontend/vercel.json` — replaced dead `k4rg` rewrite and updated CSP `connect-src` to `https://blueledger-backend-ihtb.onrender.com`.
- `frontend/js/api.js` — `blobUrl()` skips `Bearer null` when logged out, handles network errors cleanly, preserves `requestId`.
- Pre-existing uncommitted update in `docs/VERCEL_RENDER_INTEGRATION_REPORT.md`.

### Required Report Files Added (Uncommitted)
- `BLUELEDGER_CONNECTION_AUDIT.md`
- `BLUELEDGER_BACKEND_DATABASE_VERIFICATION.md`
- `BLUELEDGER_INTEGRATION_TEST_REPORT.md`
- `BLUELEDGER_SECURITY_VERIFICATION.md`
- `BLUELEDGER_PRODUCTION_VERIFICATION.md`

---

## 3. Exact Deployment Plan (Requires Explicit User Approval)

**Cost:** ₹0 (Vercel Hobby + Render Free + existing free-tier PostgreSQL; no upgrades, no persistent disks, no add-ons).

### Step A — Approve & Commit on `feat/connect-render-backend`
1. Review `git diff` in `E:\Projects\blueledger-render-connect`.
2. Commit the minimal fixes and reports on `feat/connect-render-backend` (do **not** merge to `main` without separate approval).
3. Push `feat/connect-render-backend` if desired for backup/CI (note: Render auto-deploy is **Off**, so pushing will **not** redeploy Render).

### Step B — Redeploy Vercel Preview & Promote Production
Because `sw.js` (`v5`) and `api.js` changed after `dpl_33RPM5kBBtcYUidN4CfGKHuXe3hf`:
1. Deploy updated preview from `E:\Projects\blueledger-render-connect` with:
   `vercel --project blueledger --scope subodhs-projects-c39a0359`
2. Verify preview in headless Chrome (`sw.js` `v5`, `window.__API_BASE__`, `#/verify`, `0` CORS/CSP errors).
3. Promote the verified preview deployment to production (`https://blueledger-nine.vercel.app`):
   `vercel promote <new-preview-url> --scope subodhs-projects-c39a0359`
   *(Alternatively, merge `feat/connect-render-backend` → `integration/final-release`/`main` only if you want Git-triggered production builds.)*

### Step C — Render Dashboard Confirmation (Manual — No CLI/API Access Here)
Since Render auto-deploy is **Off**, confirm manually in Render Dashboard (`srv-dcnld8uc6qcc73dp4kn0`):
1. `Plan`: **Free**, `Region`: **Singapore**, `Auto-Deploy`: **Off**.
2. `CORS_ORIGINS`: set to `https://blueledger-nine.vercel.app` (remove the preview URL once production verification passes, if you want a single-origin production allowlist).
3. **No Render redeploy is strictly required** for the frontend fixes above (backend runtime code did not change in this pass). Verify `dep-dcnm4mm8bjmc73ftk6r0` remains `LIVE` and check runtime logs show no errors.
4. Keep `DATABASE_URL` and `JWT_SECRET` strictly in Render Environment Variables (never in Git).

### Step D — Post-Deploy Production Verification Checklist (Phase 8)
Run immediately after Step B:
1. `GET https://blueledger-nine.vercel.app/` → `200`, CSP header includes `connect-src 'self' https://blueledger-backend-ihtb.onrender.com`.
2. Headless Chrome on `https://blueledger-nine.vercel.app/#/verify`:
   - `window.__API_BASE__ === "https://blueledger-backend-ihtb.onrender.com"`
   - Service worker active cache is `bcmrv-shell-v5` (old `v4` purged)
   - Live requests hit Render (`200` on `/api/config`, `/api/public/registry`, `/health`)
   - `0` redirect loops, `0` CORS errors, `0` unintended CSP violations, `0` broken assets, `0` JS exceptions
   - Desktop and mobile viewport check
3. Authenticated workflow check (requires authorized test account from owner):
   - Login, protected navigation, refresh persistence, dashboard read, safe test write + cleanup, logout, expired/invalid token `401`.
4. Check Vercel logs and Render logs for errors/5xx.

### Step E — Rollback Plan
- **Vercel:** Instant rollback to `dpl_5TaeS5Q7y8euGrWG2Jb4smy7XMWW` via Vercel dashboard or `vercel rollback --scope subodhs-projects-c39a0359`.
- **Render:** No backend code change in this pass; if `CORS_ORIGINS` is modified and causes issues, restore previous value in Render Dashboard (zero DB impact).

---

## 4. Outstanding Issues / Blockers

1. **Production not yet promoted** — awaiting user review and explicit approval.
2. **Authenticated end-to-end & DB write/read test blocked** — no authorized test account exists on live Render (`0` projects/credits/txs publicly visible).
3. **23 local DB/Hardhat backend test suites skipped** — Docker Desktop daemon is not running locally.
4. **Blockchain `NOT_CONNECTED` on Render** — no testnet/mainnet RPC or contract deployment configured.
5. **Render Free ephemeral disk** — evidence uploads lost on restart unless `IPFS_PROVIDER=pinata` or `kubo` is configured.
6. **PostgreSQL TLS `rejectUnauthorized: false`** — documented in `BLUELEDGER_SECURITY_VERIFICATION.md`.
7. **No direct Render CLI/API access** — owner must inspect Render dashboard logs, deployed SHA, and env vars manually.
