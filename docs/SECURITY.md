# Security notes

No external security audit has been performed. This document lists what is implemented and what remains.

## Implemented
* **Authentication:** bcrypt (cost 12), 12-character password policy (common passwords, repetition, name/email fragments), constant-time-style login path for unknown accounts, per-account login throttle, per-route rate limits, 8 h JWTs (`JWT_EXPIRES_IN`) re-validated against the user row on every request; role claims in tokens are not trusted.
* **Authorization:** role guards on every sensitive route; organization scoping in queries for records, evidence, projects, credits, search and overview; ownership checks for edits; separation of duties (verifier ≠ submitter, approver ≠ verifier, contract-level issuer ≠ verifier).
* **Uploads and evidence downloads:** extension allow-list **and** file-signature check, size limit, content-addressed storage (client file names never reach the filesystem path), authenticated downloads only, `Content-Security-Policy: sandbox`, `nosniff`, sanitized `Content-Disposition`, `Cache-Control: private, no-store`.
* **Injection / XSS:** parameterized SQL, escaped `LIKE` input, whitelisted sort keys, strict CSP (`script-src 'self'`, `style-src 'self'`), automatic output escaping in the frontend, no inline handlers.
* **CSRF:** the API uses bearer tokens in the `Authorization` header (no ambient cookies), so classic CSRF does not apply. Tokens live in `sessionStorage`, which scripts on the same origin can read; the CSP is the mitigation.
* **CORS:** disabled unless `CORS_ORIGINS` is set; wildcards rejected in production.
* **Errors and logging:** request ids; no stack traces to clients; bodies, headers and tokens are not logged; database outages return a generic 503.
* **Secrets:** environment only; production start-up fails without a strong `JWT_SECRET`; signing keys never leave the server; reference accounts and their password endpoint are disabled when `NODE_ENV=production`.
* **Password reset:** single-use emailed link, the same answer whether or not the account exists, all sessions revoked afterwards.
* **Audit log:** append-only (trigger) and hash-chained; verification endpoint detects alteration.
* **Dependencies:** `npm audit --omit=dev` reported 0 vulnerabilities for backend and blockchain at the time of packaging.

## Known gaps
* Rate limiting and login throttling are in memory and per process.
* Virus scanning needs a ClamAV service (`MALWARE_SCAN`), and encryption at rest needs `EVIDENCE_ENCRYPTION=required` and `EVIDENCE_KEK_CURRENT`. In production, encryption is off only when `EVIDENCE_ENCRYPTION=off` is written out; unset or damaged settings refuse uploads (HTTP 503) and show under Administration → System health. With scanning or encryption off, files are stored unscanned or unencrypted. Automated tests use a ClamAV emulator when ClamAV is not installed.
* The API signs for the registry, the verifiers and, on a local node, the holders whose keys that node has. Other holders sign transfers and retirements in their own wallet; the API checks sender, contract and call data against the request before it records them (for a movement that no browser reported, the reconciler checks batch, amount, parties and reason of the ledger event), and stores each request before the holder signs it, so that a retry cannot move the credits twice; the audit hash chain is not anchored on-chain.
* No multi-factor authentication. A password reset or deactivation revokes all of a user's sessions; there is no per-session revocation. Reset links need an SMTP server.
* Only automated tests and static review were performed; no penetration test.
