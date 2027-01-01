# Changelog

## Unreleased — quality pass
- Fixed: the contract's whole history was read in one request, which free network providers refuse. It is now read in pieces and remembered until the server restarts.
- Fixed: when a network provider refused a request, the public chain status could show the provider's full address, including its access key. Only the host name is shown now.
- Added: a sign-up page for the existing `POST /auth/register`. New accounts see no project until an administrator adds them to an organization, and the overview says so.
- Fixed: a transaction with an unknown outcome could lose its number to the next one, also after a restart. The same signed bytes are now sent again, and nothing new is sent until it is found or the waiting time has passed.
- Changed: changing on-chain roles and proposing an administrator need an `Idempotency-Key`, so a repeated request is not a second transaction.
- Fixed: a mistyped chain setting (`CHAIN_CONFIRMATIONS=six`) switched its check off. It now keeps the chain off, and the status names the check that failed. Without signing keys the chain can still be read.
- Added `npm run evidence:keys` to make, check and change the evidence encryption key (`docs/OPERATIONS.md`).
- Fixed: the live website gave up at once while its server was starting, because the browser hides the host's 502 page from another address. Reading and sign-in now wait for it.
- Fixed: after an unclear error while sending a blockchain transaction, the server forgot its transaction number and could send a second transaction. It now looks the transaction up by its hash and repeats the same signed bytes (`docs/ARCHITECTURE.md`). Proposing an administrator is stored and recovered like the other operations.
- Changed: in production, evidence encryption is off only when `EVIDENCE_ENCRYPTION=off` is written out. Unset or damaged settings refuse uploads.
- Fixed: a request that is never answered ends after two minutes, and the message says that a change may have been saved.
- Fixed (Android): updating from the published version 2 of the app stopped it from opening, with unsent surveys still in its database. The upgrade now handles both layouts of version 2.
- Fixed: a project's declared area may no longer exceed its mapped boundary (10% tolerance). Tonnage is proportional to this area. Boundaries that cross themselves are refused.
- Fixed: after a partial cancellation for an upheld dispute, the remaining credits stayed frozen for ever. An administrator can now resolve the dispute (migration 013).
- Fixed: the server kept running after a failed start-up migration; it now stops.
- Fixed: the CI secret scan could never fail. Docker Compose no longer has a published default `JWT_SECRET`.
- Fixed: pages scrolled sideways on phones.
- Added `npm run admin:create` for the first administrator of a new installation.
- The frontend check no longer forbids the words "demo" and "prototype" in the interface.
- Earlier progress and release reports moved to `docs/history/`.

## Unreleased — honest evidence and uncertainty
- Fixed: the Android app wrote a placeholder image as a "geotagged photo", with fixed coordinates when no location was available. It no longer creates evidence. (Photo capture was added afterwards.) The survey form no longer starts with invented numbers.
- Every page that shows a tonnage says it uses general average rates and is not carbon measured at the site. Parameter tables show the published site range beside the confidence interval.
- Fixed: the officer's approval and issuance tasks open the page that has those buttons.
- Kubo and ClamAV tests name the engine they really used (installed service or emulator). Methodology, security and hosting documents corrected.

## Unreleased — increment 2
- Added the registry reporting page (`#/reports`) and extended `GET /api/reports/registry` (transferred quantity, project filter, database-computed totals, 500-group cap).
- Added GeoJSON ingestion (validator, dry run, import as `GEOSPATIAL` evidence with a frozen validation record and same-transaction supersede) and structured planting by species (snapshot in the content hash only when present). Migration 009.
- Added disputes on credit batches with a registry hold on transfer and retirement and an append-only history (does not change the on-chain token). Migration 010.
- Proposed (not adopted, not wired in) a cancellation contract with tests: `docs/CREDIT_CANCELLATION_PROPOSAL.md`. `BlueCarbonRegistry.sol` is unchanged.
- Fixed: recovered chain operations (anchoring, verification, issuance, project registration) completed without a transaction hash; the router let a slower page overwrite the current one; two accessibility defects (bell label, map role); the reports page retry.
- Tests: backend 194 (188 pass, 6 skipped for missing Kubo and ClamAV), contracts 37, real-browser run 58 of 58 (`npm run test:e2e`). See `docs/history/INCREMENT_2_TEST_REPORT.md`.

## Unreleased — verification and first fixes after the frontend pass
- Ran the previously unrun suites on disposable services: baseline 129 tests, 119 pass, 4 fail, 6 skipped; now 137 tests, 131 pass, 0 fail, 6 skipped (Kubo and ClamAV tests need those services). Contract suite: 26 passing.
- Fixed: `#/assessments` crashed for every role (page rendered the V2 methodology shape). Rewritten to show central and conservative quantities, issuance blockers, parameters with sources, methodology review state and required determinations.
- Added `GET /api/reports/registry` (group by project, ecosystem, region, month or record status; JSON or CSV) with `reports.test.js`. Estimated, approved-eligible and issued quantities are separate; illustrative data is never summed with user-entered data.
- Fixed `scripts/backup-restore-drill.js` (audit-chain check could not load its modules) and made missing evidence files distinct from hash mismatches.
- Dependencies: `nodemailer` ^6.10.1 → ^10.2.1 and `body-parser` updated; backend production audit now reports 0 vulnerabilities.
- Documentation: `docs/REQUIREMENTS_TRACEABILITY.md`, `IMPLEMENTATION_REPORT.md`, `TEST_REPORT.md`.

## Unreleased — frontend pass on the V3 snapshot
- Added screens for existing V3 endpoints: methodology review, project determinations, runtime settings, on-chain roles, notifications, password recovery.
- Bell badge now includes unread notifications; account menu links to Notifications.
- API client gained `delete`.
- Backup-restore drill verifies the live audit chain first and reports the real error of the chain check.
- `ui.test.js` page lists extended for the new screens.
- Documentation: README migration list corrected (001–008) and a section describing the new screens; `V3-PROGRESS.md` updated with what was and was not run.

Verification status of this entry: when written, only the frontend check had been run; the suites were run afterwards (see the entry above).
