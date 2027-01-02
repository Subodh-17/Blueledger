# Operations

## Start-up checklist
1. PostgreSQL reachable; `npm run db:migrate` applied.
2. Blockchain network reachable at `ETH_RPC_URL`; contract deployed; `blockchain/deployments/<network>.json` (or `DEPLOYMENT_FILE`) present and matching the chain ID.
3. `JWT_SECRET`, signing keys (`CHAIN_MODE=keys`) and `CORS_ORIGINS` set from the environment.
4. `ADMIN_NAME="…" ADMIN_EMAIL=… ADMIN_PASSWORD=… npm run admin:create`, once, for the first administrator (12-character password; refuses if an administrator exists).
5. `npm start`. The log reports network connection state and any reconciled operations.

## Health
* `GET /health` – process and database (503 when the database is unreachable).
* `GET /api/chain/status` (public) – connection, chain ID, contract, block, supply.
* `GET /api/system/status` (administrator) – database latency, network, evidence storage, IPFS, operation counts, non-secret configuration.

## Operations and reconciliation
* List: `GET /api/chain/operations?status=FAILED|PENDING|SUBMITTED|CONFIRMED`.
* Resume: `POST /api/system/reconcile` or the **Run reconciliation** action on the Blockchain network page.
* A `FAILED` operation with an "Indeterminate" message means no transaction hash was stored; inspect the contract event log for the record, then retry the action in the interface (use an `Idempotency-Key` header from API clients).
* A `CONFIRMED` operation that does not complete usually means a data-consistency problem in the registry: the `last_error` column states the reason.

## Backups
Back up PostgreSQL and `UPLOAD_DIR` together (evidence hashes in the database must match files). The blockchain network is the second record of anchored hashes and credit balances.

The live database is on a free plan that keeps six hours of history and no saved backup (checked 2026-12-30). Take a copy before every release that adds a migration and once a week otherwise:
`PGSSLMODE=require DB_HOST=<direct address, without "-pooler"> DB_NAME=… DB_USER=… DB_PASSWORD=… scripts/backup.sh <folder outside the repository>`
`scripts/restore.sh` puts it into a new database; `scripts/backup-restore-drill.js` proves the round trip. The copy holds accounts and password hashes, so keep it private. Evidence files on the free server are erased at every restart, so they are not in it.

## Monitoring and going back
* `.github/workflows/uptime.yml` checks the website and the API four times a day; the second job's name is the verdict. `API ASLEEP` means not confirmed: the host does not start a sleeping server for GitHub. It fails when nothing healthy was seen for seven days, so open the website and run the check again.
* API: Render dashboard → the service → *Deploys* → the last good one → *Rollback*. Website: Vercel dashboard → *Deployments* → the last good one → *Promote to Production*. A rollback does not undo a migration, so read the release's migrations first. Check `GET /health` and `GET /api/chain/status` afterwards.

## Rotating secrets
Change `JWT_SECRET` to sign everyone out. Rotate signing keys by granting the new account its role (`ROLE_CHANGE` through Administration or the contract owner), updating the environment and restarting.

## Evidence encryption
Only the operator turns this on; the application never makes or stores a key. **Whoever loses the key loses the evidence files encrypted with it.**
1. `npm run evidence:keys -- new-key 2027-01` prints a key. Store it in a password manager first, separately from the database backup.
2. Set `EVIDENCE_ENCRYPTION=required` and `EVIDENCE_KEK_CURRENT=<that value>` on the server and restart. If either is missing or damaged, uploads are refused (503) and nothing is stored.
3. Check Administration → System health, or `npm run evidence:keys -- status`. Files uploaded earlier stay unencrypted and readable; there is no command that encrypts them afterwards.
4. To change the key: put the old value in `EVIDENCE_KEK_PREVIOUS`, the new one in `EVIDENCE_KEK_CURRENT`, restart, and run `npm run evidence:keys -- rotate`. Remove the old key only after it reports `failed 0`.

Setting `EVIDENCE_ENCRYPTION=off` later stores new files unencrypted; encrypted ones stay readable as long as their key is set.

## Blockchain settings
`GET /api/chain/status` says whether the chain can be read (`canRead`) and written (`canWrite`), and which check failed: `SETTINGS`, `DEPLOYMENT_FILE`, `ABI`, `RPC`, `CHAIN_ID`, `CONTRACT_CODE` or `SIGNING_KEYS`. A number that cannot be read (for example `CHAIN_CONFIRMATIONS=six`) keeps the chain switched off.
The contract's events are read from its deployment block in pieces of 9,000 blocks, so the provider behind `ETH_RPC_URL` must answer `eth_getLogs` for that many blocks. Some free addresses allow fewer. What was read is kept in memory and read again after a restart: about 300 requests for one year of Sepolia. On a host without a persistent disk, load the deployment file as a secret file and give `DEPLOYMENT_FILE` its full path. Credits on a test network such as Sepolia have no value.
When the outcome of a transaction is unknown, the account sends nothing new until that transaction is found or `TX_DROP_GRACE_MS` has passed. Changing on-chain roles or proposing an administrator needs an `Idempotency-Key` header, like credit movements.

## Upgrading
Apply new migrations with `npm run db:migrate`; with `AUTO_MIGRATE=1` the server applies them itself and stops if one fails; migrations are tracked by file name in `schema_migrations` and run once.

## Increment 2 additions
- **Migrations 009 and 010** are additive; apply with `npm run db:migrate`. Backups from before them restore into the new schema after migrating.
- **Restores and the species lock.** `record_species` has a trigger that blocks edits once a record leaves draft. `pg_restore` creates triggers after loading data, so a backup containing locked lists restores normally (proved by the drill); no superuser option is needed.
- **GeoJSON imports** are limited by `GEO_MAX_BYTES`, `GEO_MAX_FEATURES` and `GEO_MAX_VERTICES`; files are stored like other evidence (hashed, scanned if a scanner is configured, optionally encrypted and pinned).
- **Disputes** pause transfers and retirements in the API and freeze the batch in the contract. After an upheld dispute, cancel the affected credits and then **Resolve** the dispute to release the rest of the batch.
- **Browser end-to-end run** (`npm run test:e2e`) resets the database named by `E2E_DB_NAME` (default `blue_carbon_mrv_e2e`); it refuses a name without "test" or "e2e". Never point it at real data.
