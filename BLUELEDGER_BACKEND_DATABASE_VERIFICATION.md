# BlueLedger Backend & Database Verification

**Verification Timestamp (UTC):** `2026-12-26T07:49:41Z` (plus earlier sweep at `2026-12-26T07:47:08Z`)  
**Target Backend:** `https://blueledger-backend-ihtb.onrender.com`  
**Service Metadata (user-reported, not directly queryable via CLI/API here):** `blueledger-backend`, ID `srv-dcnld8uc6qcc73dp4kn0`, deploy `dep-dcnm4mm8bjmc73ftk6r0` @ `05fdf6b`, Free plan, Singapore, auto-deploy Off.

---

## 1. Live Public & Diagnostic Endpoints

| Method | Path | HTTP | Latency | Verified Response Summary |
|---|---|---:|---:|---|
| `GET` | `/health` | `200` | `640 ms` (`249 ms` earlier) | `{"status":"ok","database":"connected","ts":"2026-12-26T07:49:39.907Z"}` |
| `GET` | `/api/config` | `200` | `117 ms` | `referenceAccounts: null`, `methodologyVersion: "IPCC-WS2013-T1-v1"`, OSM tile config |
| `GET` | `/api/public/registry` | `200` | `370 ms` | Valid JSON schema with disclaimer; `projects: []`, `credits: []`, all totals `0` |
| `GET` | `/api/public/transactions` | `200` | `194 ms` | Empty paginated list (`total: 0`) |
| `GET` | `/api/public/verify/NONEXISTENT-CHECK` | `404` | `206 ms` | `{"error":"No record or credit batch found with that identifier","requestId":"..."}` |
| `GET` | `/api/chain/status` | `200` | `113 ms` | `{"ready":false,"connection":"NOT_CONNECTED","error":"Deployment file not found (/app/blockchain/deployments/localhost.json). Deploy the contract first.","mode":"keys","rpcEndpoint":"http://127.0.0.1:8545"}` |
| `GET` | `/api/methodologies` | `200` | — | `IPCC-WS2013-T1-v1` + `ILLUSTRATIVE-BC-v1` (`PENDING_REVIEW`) |
| `GET` | `/api/carbon/methodology` | `200` | — | `IPCC-WS2013-T1-v1`, `certified: false` |
| `GET` | `/api/does-not-exist` | `404` | — | `{"error":"Route not found"}` |
| `POST` | `/api/auth/login` (malformed JSON) | `400` | — | `{"error":"Malformed JSON body","requestId":"..."}` (no stack trace) |
| `POST` | `/api/auth/login` (bad credentials) | `401` | — | `{"error":"Invalid email or password","requestId":"cf7a29de-b034-4603-bc13-dca04fa05ee5"}` + exact `access-control-allow-origin: https://blueledger-nine.vercel.app` |

Note: `/health` ran `SELECT 1` on PostgreSQL (`backend/src/app.js:29-32`) and confirmed live DB connectivity. Cold start previously observed at `15.844s` (`2026-12-26T06:40:41Z`), consistent with Render Free spin-down.

---

## 2. Protected Endpoint Enforcement Sweep (`20/20` → `401`)

All 20 probed protected endpoints rejected unauthenticated requests with HTTP `401`:
`/metrics`, `/api/auth/me`, `/api/overview`, `/api/tasks`, `/api/search?q=test`, `/api/projects`, `/api/records`, `/api/evidence`, `/api/carbon/calculations`, `/api/credits`, `/api/disputes`, `/api/organizations`, `/api/users`, `/api/chain/operations`, `/api/admin/stats`, `/api/system/status`, `/api/system/consistency`, `/api/audit`, `/api/audit/verify`, `/api/settings`.

---

## 3. CORS Preflight Matrix (`OPTIONS /api/config`, `2026-12-26T07:49:41Z`)

Request headers: `access-control-request-method: POST`, `access-control-request-headers: authorization,content-type,idempotency-key`.

| Origin | Status | `access-control-allow-origin` | `access-control-allow-credentials` | Result |
|---|---:|---|---|---|
| `https://blueledger-nine.vercel.app` | `204` | `https://blueledger-nine.vercel.app` | omitted (`null`) | **PASS** |
| `https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app` | `204` | `https://blueledger-qivsfjbsp-subodhs-projects-c39a0359.vercel.app` | omitted (`null`) | **PASS** |
| `https://example.com` | `204` | omitted (`null`) | omitted (`null`) | **PASS (denied)** |

Allowed methods: `GET,HEAD,PUT,PATCH,POST,DELETE`. Allowed headers: `authorization,content-type,idempotency-key`. `vary: Origin, Access-Control-Request-Headers`.

*Note:* Express `cors` middleware still emits `access-control-allow-methods` and `access-control-allow-headers` on `OPTIONS` for rejected origins, omitting `access-control-allow-origin`. Browsers block the request strictly because `ACAO` is absent.

---

## 4. Database State, Schema & Migrations

- **Connectivity:** Confirmed live via `/health` (`SELECT 1` → `"database":"connected"`).
- **Schema / migrations (`database/migrations/`):** 13 sequential SQL migrations (`001_initial_schema.sql` through `013_dispute_resolution.sql`). `backend/src/index.js` executes `database/migrate.js` on startup and exits non-zero on failure so partially migrated schemas cannot serve traffic.
- **Current row state (publicly visible):** `0` projects, `0` credits, `0` public transactions (`GET /api/public/registry`, `GET /api/public/transactions`).
- **Write/read persistence test on live DB:** **NOT PERFORMED** — no authorized test account or disposable test scope exists on production yet, and no unapproved writes were executed.
- **Database permissions & direct SQL inspection:** **BLOCKED** — no direct database credentials or Render/Supabase CLI access exist in this workspace (and secrets must never be exposed).
- **SSL config (`backend/src/config.js:28`, `database/migrate.js:23`):** Uses `ssl: { rejectUnauthorized: false }` for non-localhost `DATABASE_URL` strings (flagged in security report).

---

## 5. Free-Tier Limitations & Operational Gaps

1. **Blockchain (`NOT_CONNECTED`):** `ETH_RPC_URL` defaults to `http://127.0.0.1:8545` and `/app/blockchain/deployments/localhost.json` is absent. On-chain anchoring/minting/transfer/retirement remain unavailable until a real testnet/mainnet contract and RPC configuration are deployed.
2. **Ephemeral filesystem:** Render Free has no persistent disk. `UPLOAD_DIR` evidence uploads are lost on restart/spin-down unless `IPFS_PROVIDER=pinata` or `kubo` is configured.
3. **Cold starts:** Render Free spins down after inactivity; first request after idle takes ~15s+ (observed `15.844s`).
4. **Database quota / pause:** Free-tier hosted PostgreSQL imposes storage limits and inactivity pause/expiration policies depending on provider tier.
5. **Render dashboard verification:** Exact deployed commit SHA, env var names, and runtime logs on `srv-dcnld8uc6qcc73dp4kn0` cannot be read directly without Render CLI/API access; owner must verify in dashboard.
