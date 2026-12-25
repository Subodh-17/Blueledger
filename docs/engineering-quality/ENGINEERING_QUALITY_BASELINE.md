# Blueledger: quality before the work

**69 of 100.** This is the newest code at the start (`bd4bd79`), including open pull requests. The public main branch is older and has more faults.

| Dimension | Points | Score |
|---|---|---|
| Functional correctness | 20 | 12.5 |
| Security and privacy | 15 | 11.5 |
| Reliability and fault tolerance | 15 | 10 |
| Architecture and maintainability | 15 | 12 |
| Test quality and verification | 15 | 11 |
| Performance and resources | 10 | 6.5 |
| Simplicity (little AI slop) | 5 | 3.5 |
| Documentation and operation | 5 | 2 |

Points are given for behaviour that was seen to work, not because a test, document or library exists. Allow about 5 points either way.

## What was wrong

| No. | Severity | Finding | Files |
|---|---|---|---|
| B1 | High | Updating the phone app would have locked users out of unsent surveys | android/app/src/main/java/org/bluecarbon/mrv/data/db/AppDatabase.kt |
| B2 | Medium | Credits could be inflated by typing a larger area | backend/src/services/projects.js, geo.js |
| B3 | Medium | A dispute that was upheld locked the remaining credits for good | backend/src/services/disputes.js, database/migrations/013_dispute_resolution.sql |
| B4 | Medium | Published default signing secret | docker-compose.yml |
| B5 | Medium | The secret scan could never fail | .github/workflows/ci.yml |
| B6 | Low | The server kept running after a failed migration | backend/src/index.js |
| B7 | Medium | Pages scrolled sideways on phones, and the test could not notice | frontend/css/app.css, e2e/browser.spec.js |
| B8 | Medium | No way to create the first administrator | database/create-admin.js |
| B9 | Medium | A check banned the words "demo" and "prototype" from the pages | scripts/check-frontend.js |
| B10 | Low | The documents gave a dead address for the hosted copy | README.md, docs/ZERO_DOLLAR_HOSTING_ARCHITECTURE.md |
| B11 | High | The hosted copy has no database or chain | vercel.json, hosting account |
| B12 | High | Transfer and retirement cannot work on a public server | backend/src/services/chain.js |
| B13 | Medium | The same site or photo can be registered in two projects | backend/src/services/evidence.js, projects.js |
| B14 | Medium | Developer tools with known advisories, and one in the server | backend/package-lock.json, blockchain/package-lock.json |
| B15 | Medium | No licence | repository root |

Causes and results are in the [final report](ENGINEERING_QUALITY_FINAL_REPORT.md).

## Evidence and limits

Work of 26 December 2026, on the branch `fix/engineering-excellence`, starting from commit `bd4bd79` and checked at `9a7e213`. Nothing was deployed.
