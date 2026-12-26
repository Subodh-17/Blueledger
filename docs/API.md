# REST API

Base path `/api`. JSON in/out. Authenticated routes need `Authorization: Bearer <token>` from `POST /api/auth/login`.
List endpoints accept `page`, `pageSize` (≤ 100), `sort`, `dir`, `q` and endpoint-specific filters and return `pagination: {page, pageSize, total, totalPages, sort, dir}`.
Every response has `X-Request-Id` (also in error bodies); `RateLimit-*` headers are returned, `Retry-After` on 429. Transfers, retirements and cancellations require an `Idempotency-Key` header (8–100 characters of `A-Z a-z 0-9 _ -`; `400` without it). Repeating the same request with the same key returns the original result; reusing a key for a different request returns `409` across in-progress, completed and failed operations. See *Transfer, retirement and cancellation outcomes* below before retrying anything.
Errors: `{ "error": string, "details"?: object, "requestId": string }` with 400 (validation), 401, 403, 404, 409 (state, duplicate or blockchain rejection), 413, 422 (business rule), 429, 502/503 (blockchain or database unavailable).

| Method | Path | Roles | Purpose |
|---|---|---|---|
| POST | `/auth/login`, `/auth/register`, `/auth/change-password` | public / public / any | Sign in; create an organization-less field user; change password |
| GET | `/auth/me` | any | Current user |
| GET | `/config` | public | Basemap settings; reference sign-in shortcuts (non-production only) |
| GET | `/public/registry`, `/public/verify/:code`, `/public/transactions` | public | Registry summary; verify a record code or credit batch against the chain; recent transactions |
| GET | `/chain/status`, `/carbon/methodology` | public | Network connection; methodology, parameters, sources, review items |
| GET | `/overview`, `/tasks`, `/search?q=` | any (scoped) | Role-aware figures and series, pending actions, global search |
| GET | `/reports/registry?groupBy=&project=&ecosystem=&region=&status=&origin=&from=&to=&format=` | any (field users scoped to their organization) | Registry report grouped by `project`, `ecosystem`, `region`, `period` (activity month) or `status`; `format=csv` downloads (spreadsheet formulas neutralised, `no-store`). Columns: reported and verified records and area; estimated central and conservative tCO₂e; approved-eligible, issued, **transferred** (cumulative movement), retired and outstanding tonnes. Rows split by `data_origin`; `totals` (one per origin) are computed by the database over the same filters; drafts excluded; at most 500 groups (`truncated`). Invalid parameters return 400. |
| POST | `/geospatial/validate` | field user of the owning organization | Multipart dry run of a `.geojson` file (`projectId`, `source`, optional `tool`, `toolVersion`, `recordId`, `file`). Returns the validator's result, SHA-256 and whether it duplicates a registered file. Stores nothing. |
| POST | `/geospatial/import` | field user of the owning organization | Same input (plus optional `replacesEvidenceId`). Stores only a valid file, as evidence of kind `GEOSPATIAL`, with a frozen validation record and audit entry in one transaction. 422 with the validator report if invalid, 409 duplicate, 413 too large. |
| GET | `/geospatial/imports`, `/geospatial/imports/:evidenceId` | any (scoped) | List (current versions; `current=0` for history) and detail with the declared-versus-imported species comparison |
| GET/PUT | `/records/:id/species` | any (scoped) / the submitting collector | Read, or replace, the planting-by-species list while the record is a draft or awaiting revision |
| POST/GET | `/credits/:id/disputes` | any with access / any with access | Raise a dispute (`category`, `reason` 10–2000 characters); list a batch's disputes with history and whether it is on hold |
| GET | `/disputes?status=&category=&creditId=` | any (scoped) | Dispute queue |
| POST | `/disputes/:id/start-review`, `/disputes/:id/decision` | NCCR administrator who did not raise it | Start review; decide `UPHELD` or `DISMISSED` with a reason of at least 10 characters |
| POST | `/disputes/:id/resolve` | NCCR administrator who did not raise it | Close an `UPHELD` dispute after credits were cancelled for it (`reason`, at least 10 characters); releases the hold if no other dispute stands |
| POST | `/disputes/:id/withdraw` | the person who raised it | Withdraw while open or under review |
| GET/POST | `/organizations` | any / admin | List / create |
| GET/POST/PATCH | `/users`, `/users/:id` | admin | Manage users |
| POST | `/users/:id/chain-role` | admin | Grant/revoke on-chain verifier or registrar role (`{role, granted}`) |
| GET/POST | `/projects`, `/projects/:id`, PATCH `/projects/:id/status` | any (scoped) / admin | Directory (filters `q, ecosystem, status, verification, creditStatus`), detail, create, status |
| GET/POST/PUT | `/records`, `/records/:id` | any (scoped) / field user | Monitoring records |
| POST | `/records/:id/submit` | field user | Build report, hash, anchor on-chain |
| POST | `/records/:id/anchor` | verifier, admin | Retry anchoring |
| POST | `/records/:id/start-review`, `/records/:id/decision` | verifier | Start review; `{decision: VERIFIED\|REJECTED\|NEEDS_REVISION, comments}` |
| POST | `/records/:id/carbon-estimate` | verifier, admin | Versioned carbon assessment for a verified record |
| GET/POST | `/evidence` | any (scoped) / field user | List; upload (multipart `file` or `externalRef`) |
| GET | `/evidence/:id`, `/evidence/:id/file[?download=1]` | any (scoped) | Metadata; authenticated file |
| POST | `/evidence/:id/review`, `/evidence/:id/extract-metadata` | verifier / verifier, admin | Accept, reject, request revision; re-read file metadata |
| GET | `/carbon/calculations` | verifier, admin | Current assessments |
| POST | `/carbon/calculations/:id/approve`, `/issue` | admin | Approve or decline; issue credits on-chain |
| GET | `/credits`, `/credits/:id` | any (scoped) | Batches; detail with events and registry-vs-chain balances |
| POST | `/credits/:id/transfer`, `/credits/:id/retire`, `/credits/:id/cancel` | field user (holder), admin / admin (cancel) | Move, retire or cancel credits. When the holder signs with their own wallet, add the signed `txHash` |
| POST | `/credits/:id/transfer/prepare`, `/credits/:id/retire/prepare` | field user (holder), admin | The transaction the holder must sign, or `{ "wallet": null }` when the registry signs. Same body and `Idempotency-Key` as the request that follows. The request is stored, so a signed transaction is recorded even if the second call never comes. An identical open request returns the same reference |
| GET | `/chain/transactions` | any | Transaction register (`q`, `type`, `projectId`, `recordId`) |
| GET | `/chain/operations` | admin | Durable blockchain operations |
| GET | `/admin/stats` | admin, verifier | Registry statistics |
| GET | `/system/status` | admin | Database, network, storage, IPFS, configuration |
| POST | `/system/reconcile` | admin | Resume interrupted blockchain operations |
| GET | `/audit`, `/audit/verify` | admin, verifier / admin | Audit entries; hash-chain integrity |


### Transfer, retirement and cancellation outcomes
The on-chain reference of a transfer or retirement is derived from its `Idempotency-Key`, so a key names one logical operation. Treat the outcomes differently:
- **`201`**: the operation completed. Repeating the identical request with the same key returns this same result; it does not move credits again.
- **Idempotency conflict (`409`, "already used for a different completed operation", "a different operation … is already in progress" or "already being processed")**: nothing new was done for this request. Do not change the body under that key.
- **Blockchain rejection (`409`, "The blockchain network rejected the transaction")**: the operation is recorded as `FAILED`. `FAILED` is **not** proof that the reference was never executed: a transaction reported as dropped can still be mined later, after its resubmission was rejected.
- **Ambiguous outcome (`503`, "submitted but is not confirmed yet", "network unavailable" or "registry update did not complete")**: the operation is stored and will be completed automatically. Retry only with the same key and the identical body, or wait.
- **Unverified on-chain effect (`503`, `details.code` `OPERATION_UNVERIFIED`)**: the blockchain shows the operation's reference as used, but its transaction cannot be matched yet. The operation is held, never submitted again, and its credits stay reserved until reconciliation matches the transaction or an administrator resolves it. Do not start a replacement.

After a `FAILED` or ambiguous outcome:
1. Do not retry under the same key with a corrected body. The server refuses modified bodies for existing keys (`409` `IDEMPOTENCY_CONFLICT`) across all states, probes on-chain state before marking operations `FAILED`, and reconciles late-mined transactions.
2. Do not reuse a key, or its on-chain reference, for a different logical operation.
3. Reconcile first. An administrator checks the operation and its events (`GET /chain/operations`, `GET /chain/operations/:id/events`), the batch's registry-versus-on-chain balances (`GET /credits/:id`) and `GET /system/consistency`.
4. Start a replacement, with a new key, only after the original is shown to have had no on-chain effect.

The server rejects changed payloads on existing financial `op_ref` keys (`IDEMPOTENCY_CONFLICT`), enforces `CHAIN_CONFIRMATIONS`, and reconciles late-mined `FAILED` operations automatically.

### Checking a published record yourself
`GET /public/verify/:code` returns `content: { recordId, record }` for a submitted record, or `content: null` with `contentWithheld` (`BEING_EDITED` or `OLDER_FORMAT`). To check it without trusting this site:
1. Write `record` as JSON with the keys of every object sorted and no spaces, encode it as UTF-8 and take its keccak-256 hash.
2. Read `getRecord(recordId)` from the smart contract through a node you trust. Its `contentHash` must equal your hash. `recordId` is `keccak256("record:" + record.recordUuid)`.
3. Compare the SHA-256 of any evidence file you hold with the list in `record.evidence`.

`privateHash` and `externalRefHash` are salted hashes of the values that are not published. They show that those values are covered by the anchor, not what they are.

### Notes on the new endpoints
- **GeoJSON contract:** WGS 84 longitude, latitude; Point, MultiPoint, LineString, MultiLineString, Polygon, MultiPolygon; optional feature properties `observedAt`, `capturedAt`, `species`, `count`, `unit`, `collector`, `sensor`. Limits (environment): `GEO_MAX_BYTES` (5 MB), `GEO_MAX_FEATURES` (5000), `GEO_MAX_VERTICES` (250000). See the header of `backend/src/services/geo.js`.
- **Disputes are a registry control.** While a dispute is open, under review or upheld, transfers and retirements through this API return 409 and start no blockchain operation, and the batch is frozen in the contract.
