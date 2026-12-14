# BlueLedger: Architecture Decisions (upgrade pass, 2026-12-14)

## ADR-1: Keep the existing chain/registry consistency model

**Context.** PostgreSQL and the contract can't commit atomically. `chainOps.js` already provides:
- a durable intent stored before any side effect;
- state probes;
- unique on-chain references;
- fund reservations taken in the storing transaction;
- a reconciler.

`recovery.test.js` exercises invariants I1-I5.

**Decision.** No event sourcing, outbox service, distributed lock or queue. Fix defects inside the existing model (D-02).

**Why.** There is no evidence of a failure the model can't handle, and a rewrite would put the proven invariants at risk.

## ADR-2: The client owns the idempotency key; the server checks it

**Context.** Transfers and retirements need a client key, so that a retry after a timeout can't move credits twice (D-01).

**Decision.**
- The browser makes one key per distinct request (credit + action + body). It keeps the key in `sessionStorage` until the request succeeds.
- The server replays a COMPLETED operation only when the payload matches. A mismatch gives `409` (D-02).

**Rejected alternatives:**
- A server-generated key: a lost response would leave the client unable to retry safely.
- A key per click: a retry after `503` would start a second transfer.

## ADR-3: Trust an explicit number of proxy hops, never "all"

**Context.** Rate limits and the login throttle key on `req.ip` (S-01).

**Decision.** `TRUST_PROXY` is a hop count, and the default is none. Operators set the measured hop count per deployment: Render only, or Vercel → Render.

**Why.** `trust proxy = true` lets a client choose its own IP through `X-Forwarded-For`. `false` behind a proxy makes all clients share one IP.

## ADR-4: No schema change in this pass

Migrations need owner approval (brief §6, §15). D-04 (a quantity CHECK) is proposed as migration `012`, not applied.
