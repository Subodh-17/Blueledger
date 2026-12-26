# Blueledger: tests

| Suite | Result |
|---|---|
| Backend, real PostgreSQL and local chain | 241 of 241 |
| Contracts | 50 of 50 |
| Browser, including accessibility checks | 59 of 59 |
| Android unit tests and build | pass |
| Android tests on an emulator | 59 of 59 |

Not tested: a real phone, a public blockchain network, a hosted database.

## Tests added or changed for each fix

| No. | Fault | Check |
|---|---|---|
| B1 | Updating the phone app would have locked users out of unsent surveys | RoomMigrationTest.kt on an emulator |
| B2 | Credits could be inflated by typing a larger area | backend/tests/validation.test.js |
| B3 | A dispute that was upheld locked the remaining credits for good | backend/tests/disputes.test.js |
| B4 | Published default signing secret | read in the file; no automatic test |
| B5 | The secret scan could never fail | step run with a fake key (stops) and without (passes) |
| B6 | The server kept running after a failed migration | backend suite |
| B7 | Pages scrolled sideways on phones, and the test could not notice | e2e/browser.spec.js |
| B8 | No way to create the first administrator | backend/tests/first-admin.test.js |
| B9 | A check banned the words "demo" and "prototype" from the pages | browser suite |
| B10 | The documents gave a dead address for the hosted copy | address opened |

## Evidence and limits

Work of 26 December 2026, on the branch `fix/engineering-excellence`, starting from commit `bd4bd79` and checked at `9a7e213`. Nothing was deployed.
