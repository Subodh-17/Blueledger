# Hosting on free plans

Checked on 2026-12-26 with read-only requests. No part has a paid plan.

| Part | Where | State on 2026-12-26 |
|---|---|---|
| Website | Vercel (Hobby), https://blueledger-nine.vercel.app | Loads. Its own copy of the API (`api/index.js`, same address) has no working database: `/health` answers 503, so nobody can sign in there. |
| API | Render (Free), https://blueledger-backend-ihtb.onrender.com | `/health` answers 200 with `"database":"connected"`. |
| Database | Neon (Free), PostgreSQL | Used by the Render API. |
| Blockchain | none | `/api/chain/status` answers `NOT_CONNECTED`. Anchoring, verification and credits need it, so they work only on a local installation. |
| Evidence files | the Render instance's own disk | Lost at every restart or deploy. IPFS is off (`IPFS_PROVIDER=none`). |

The website does not call the Render API yet. That change is prepared on the branch `feat/connect-render-backend`.

## What the free plans mean in use
- Render stops the API after about 15 minutes without requests. The next request waits up to a minute.
- Do not accept real evidence uploads there: the files do not survive a restart. Use a persistent disk (paid) or IPFS first.
- `render.yaml` sets `MALWARE_SCAN=required`. Without a ClamAV server, uploads are refused; that is intended.

## Setting it up
1. Create the PostgreSQL database. Use its connection string with TLS as `DATABASE_URL`, set in the Render dashboard, never in Git.
2. Create the Render service from `render.yaml`. Values marked `sync: false` are asked for in the dashboard. Auto-deploy is off.
3. Apply the migrations with `npm run db:migrate`, or let the server do it with `AUTO_MIGRATE=1`.
4. For anchoring and credits: deploy the contract to a test network, then set `CHAIN_MODE=keys`, `DEPLOYMENT_FILE`, `ETH_RPC_URL`, `EXPECTED_CHAIN_ID`, `CONTRACT_ADDRESS` and the three signing keys. Production refuses the built-in local chain.
5. Set `CORS_ORIGINS` to the exact address of the website.
6. Check `/health` and `/api/chain/status`, then create the first administrator (see [OPERATIONS.md](OPERATIONS.md)).
