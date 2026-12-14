# BlueLedger: Implementation Progress (2026-12-14)

Branch `upgrade/blueledger-hardening` (local only; nothing committed, pushed or deployed). Evidence: `docs/evidence/upgrade_baseline/` (before) and `docs/evidence/upgrade_fixes/` (red, green and the full re-run).

| Item | Status | Change | Test (red before → green after) |
|---|---|---|---|
| A1 / D-01 (P1): browser transfer and retire send no Idempotency-Key | Implemented, tested, verified locally | `frontend/js/api.js`: `post(path, body, headers)`. `frontend/js/pages/credits.js`: one key per distinct request, kept in `sessionStorage` until success. | `ui.test.js` "credit batch: a holder transfers through the form…". Red: `actual: ''` (no key sent). Green: key sent, the retry after a `503` reuses it, one transfer recorded. |
| A2 / D-02 (P2): a reused key with a different request reported as success | Implemented, tested, verified locally | `backend/src/services/chainOps.js` `run()`: a COMPLETED replay requires an identical payload, otherwise `409`. | `recovery.test.js` "a completed Idempotency-Key reused for a different request is refused…". Red: `201`, with a body claiming `amount: 2` retired when only 1 was. Green: `409`, balance moved once. |
| B1 / S-01 (P1): `trust proxy` either off or trusting every hop | Code implemented, tested, verified locally. **Production value: Blocked on owner** | `backend/src/middleware/security.js` `trustProxy()` (hop count 0-9, else none); `app.js` uses it. `.env.example` and README guidance corrected. | `proxy.test.js` (2 tests). Red: `trustProxy` didn't exist. Green: a forged leftmost `X-Forwarded-For` is ignored at 1 and 2 hops; `"true"` is refused. |
| B2 / S-02 (P3): `/ready` returns raw DB error text | Implemented; covered by the full suite | `app.js`: the error is logged, not returned. | No dedicated test: forcing a DB outage in-suite would affect the shared pool. |
| Docs | Done | `docs/API.md` stated that the Idempotency-Key was optional ("accept"); it is required. It now also states the `409` behaviour. | n/a |
| Phase D: concurrency measurement | Measured locally | `backend/tests/bench/concurrency.bench.js` (outside `npm test`) | See `BLUELEDGER_TEST_EVIDENCE.md` §3 |
| C1 / D-03, C2 / D-04 | Proposed | Needs owner decision / a migration | n/a |

## Behaviour change to note

- A client that reuses an Idempotency-Key for a *different* transfer after the first completed now gets `409` instead of a false `201`.
- Server-derived keys:
  - Register and anchor keys have constant payloads per key, so they are unaffected.
  - Issue and verify payloads include the acting user, and their callers reject a repeat before `ops.run`.
  - The one difference is a race: two administrators (or verifiers) acting on the same record at the same moment. The loser now gets `409` instead of the winner's result presented as its own.
  - The full suite confirms there is no other change.
