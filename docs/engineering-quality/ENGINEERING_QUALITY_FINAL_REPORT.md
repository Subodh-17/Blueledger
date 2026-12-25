# Blueledger: final quality report

**Quality 69 → 77.5 of 100. AI slop 32 → 26.5** (lower is better). 10 findings fixed, 5 left. Critical left: 0. High left: 2.

| Dimension | Points | Before | After | Reason |
|---|---|---|---|---|
| Functional correctness | 20 | 12.5 | 15 | The record-to-credit flow works from browser and phone to the contract on a local chain. Transfer and retirement cannot work on a public server, because users have no wallet signing. |
| Security and privacy | 15 | 11.5 | 12.5 | Strong role separation and token revocation. No published default secret, and the secret scan in CI can now fail. |
| Reliability and fault tolerance | 15 | 10 | 12 | Crash recovery for chain transactions is good. A failed migration now stops the server, and updated phones keep unsent surveys. |
| Architecture and maintainability | 15 | 12 | 12 | Clear services and an outbox for chain work. Some lines are very dense. |
| Test quality and verification | 15 | 11 | 13 | 241 backend, 50 contract, 59 browser and 59 device tests, all passing. |
| Performance and resources | 10 | 6.5 | 6.5 | Nothing slow was seen. No load test was made. |
| Simplicity (little AI slop) | 5 | 3.5 | 3.5 | No unused code found by the checks. Dense lines remain. |
| Documentation and operation | 5 | 2 | 3 | Documents corrected and history separated. No licence, and the hosted copy has no database. |
| **Total** | **100** | **69** | **77.5** | |

Both scores use the same scale. Allow about 5 points either way. The same reviewer fixed the code and scored it, so an outside check would add confidence.

## Hosting

**Degraded.** The hosted copy (blueledger-nine.vercel.app) shows its pages, but its health check answers 503 because no database is connected. The older Render address answers 404. The whole flow works locally.

## Fixed

### B1. Updating the phone app would have locked users out of unsent surveys (High, fixed)

- **Files:** android/app/src/main/java/org/bluecarbon/mrv/data/db/AppDatabase.kt
- **Cause:** Two different versions of the phone database both carried number 2.
- **Fix:** The upgrade handles the published version.
- **Check:** RoomMigrationTest.kt on an emulator

### B2. Credits could be inflated by typing a larger area (Medium, fixed)

- **Files:** backend/src/services/projects.js, geo.js
- **Cause:** The declared area was never compared with the mapped boundary.
- **Fix:** The declared area may exceed the map by at most 10%. Boundaries that cross themselves are refused.
- **Check:** backend/tests/validation.test.js

### B3. A dispute that was upheld locked the remaining credits for good (Medium, fixed)

- **Files:** backend/src/services/disputes.js, database/migrations/013_dispute_resolution.sql
- **Cause:** There was no state after "upheld".
- **Fix:** The dispute can be resolved after the correction, which frees the rest.
- **Check:** backend/tests/disputes.test.js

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

### B6. The server kept running after a failed migration (Low, fixed)

- **Files:** backend/src/index.js
- **Cause:** The error was only logged.
- **Fix:** The server stops.
- **Check:** backend suite

### B7. Pages scrolled sideways on phones, and the test could not notice (Medium, fixed)

- **Files:** frontend/css/app.css, e2e/browser.spec.js
- **Cause:** The layout could grow with its content; the test compared the page with itself.
- **Fix:** Layout and test corrected.
- **Check:** e2e/browser.spec.js

### B8. No way to create the first administrator (Medium, fixed)

- **Files:** database/create-admin.js
- **Cause:** Only a seed that refuses production created one.
- **Fix:** New command: npm run admin:create.
- **Check:** backend/tests/first-admin.test.js

### B9. A check banned the words "demo" and "prototype" from the pages (Medium, fixed)

- **Files:** scripts/check-frontend.js
- **Cause:** It policed appearance, not quality.
- **Fix:** Check removed. The sign-in page now says this is a student prototype.
- **Check:** browser suite

### B10. The documents gave a dead address for the hosted copy (Low, fixed)

- **Files:** README.md, docs/ZERO_DOLLAR_HOSTING_ARCHITECTURE.md
- **Cause:** The project was recreated under another name.
- **Fix:** Real address and its limits stated.
- **Check:** address opened

## Not fixed

### B11. The hosted copy has no database or chain (High, blocked)

- **Files:** vercel.json, hosting account
- **Cause:** No free database is connected.
- **Status:** Needs the owner to connect one. The pages load, but sign-in and registry data do not work.
- **Check:** /health answers 503

### B12. Transfer and retirement cannot work on a public server (High, open)

- **Files:** backend/src/services/chain.js
- **Cause:** The server signs for users only in local mode, and there is no wallet connection.
- **Status:** Stated in the interface and the README. Needs wallet signing, which is a new feature.

### B13. The same site or photo can be registered in two projects (Medium, open)

- **Files:** backend/src/services/evidence.js, projects.js
- **Cause:** Duplicates are checked inside one project only.
- **Status:** Needs a rule from the owner: refuse or only warn.

### B14. Developer tools with known advisories, and one in the server (Medium, open)

- **Files:** backend/package-lock.json, blockchain/package-lock.json
- **Cause:** Older indirect packages.
- **Status:** The running server has 1 moderate advisory (semver). Tools used only while building and testing have more: 2 high (jsdom, parse5) in the backend tests and 1 critical (cross-spawn on Windows) in the contract tools. The fix downloads new package versions, so it waits for approval.
- **Check:** npm audit

### B15. No licence (Medium, open)

- **Files:** repository root
- **Cause:** The owner has not chosen one.
- **Status:** Owner's decision.

## Remaining risks

The two open High findings (B11, B12) mean the core flow can be shown only locally.

## Tests

| Suite | Result |
|---|---|
| Backend, real PostgreSQL and local chain | 241 of 241 |
| Contracts | 50 of 50 |
| Browser, including accessibility checks | 59 of 59 |
| Android unit tests and build | pass |
| Android tests on an emulator | 59 of 59 |

Not tested: a real phone, a public blockchain network, a hosted database.

## Commits

- `894c9e3` fix(android,registry): survive the update from the published app, tie credits to mapped area, close upheld disputes
- `9a7e213` docs: give the hosted copy's real address and say that it has no database

51 files changed, 313 insertions(+), 57 deletions(-). The list of files: `git diff --stat bd4bd79..9a7e213`.

See also: [before](ENGINEERING_QUALITY_BASELINE.md), [AI slop](AI_SLOP_AUDIT.md), [security](SECURITY_REVIEW.md), [architecture](ARCHITECTURE_REVIEW.md), [performance](PERFORMANCE_REVIEW.md), [tests](TEST_QUALITY_REPORT.md).

## Evidence and limits

Work of 26 December 2026, on the branch `fix/engineering-excellence`, starting from commit `bd4bd79` and checked at `9a7e213`. Nothing was deployed.
