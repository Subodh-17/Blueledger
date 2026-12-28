# Blueledger: security review

Threats considered: a field user approving their own record, a forged token, a changed evidence file, and a caller faking its address.

- The issuer of a credit must differ from its verifier, both in the API and in the contract.
- Evidence is hashed (SHA-256) on upload; at-rest envelope encryption (`EVIDENCE_ENCRYPTION`) is off in development by default. In production it is off only when `EVIDENCE_ENCRYPTION=off` is written out (logged as a warning, and the case on the live server on 28 December 2026); an unset or damaged setting refuses uploads (`problem()` in `backend/src/services/crypto.js`). Malware scanning (`MALWARE_SCAN`) defaults to `required` in production.
- No secret was found in tracked files; the one match is a placeholder in a guide.
- npm audit, packages the server runs: 1 moderate (semver). Contract package: 0 at run time.
- npm audit, developer tools only: 2 high in the backend tests, 1 critical and several high in the contract toolchain (Hardhat and its helpers). They do not reach a user, but they matter on the computer and CI that build the project.
- Not an audit of the contracts by a specialist firm. The credits are not accredited and the carbon figures use published default values, not field measurements.

## Findings

### B4. Published default signing secret (Medium, fixed)

- **Files:** docker-compose.yml
- **Cause:** A convenience default long enough to pass the length check.
- **Fix:** The variable is now required.
- **Check:** read in the file; no automatic test

### B5. The secret scan could never fail (Medium, fixed)

- **Files:** .github/workflows/ci.yml
- **Cause:** A negated command does not stop a shell step.
- **Fix:** The step now fails on a match.
- **Check:** step run with a fake key (stops) and without (passes)

### B14. Developer tools with known advisories, and one in the server (Medium, open)

- **Files:** backend/package-lock.json, blockchain/package-lock.json
- **Cause:** Older indirect packages.
- **Status:** The running server has 1 moderate advisory (semver). Tools used only while building and testing have more: 2 high (jsdom, parse5) in the backend tests and 1 critical (cross-spawn on Windows) in the contract tools. The fix downloads new package versions, so it waits for approval.
- **Check:** npm audit

## Evidence and limits

Work of 26 December 2026, on the branch `fix/engineering-excellence`, starting from commit `bd4bd79` and checked at `9a7e213`. Nothing was deployed. This was a code review with tests, not a penetration test. Nothing was attacked in production.
