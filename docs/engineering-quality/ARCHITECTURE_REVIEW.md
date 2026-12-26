# Blueledger: architecture review

Express API with PostgreSQL, Solidity contracts, plain JavaScript pages, Kotlin Android app.

**Good:** a chain action is first stored, then sent, then reconciled, with tests that crash it at each step. Important rules exist in both the database and the contract.

**Weak:** the server holds the signing keys, many lines are hard to read, and the free hosting plan runs the API without the database it needs.

## Findings

### B1. Updating the phone app would have locked users out of unsent surveys (High, fixed)

- **Files:** android/app/src/main/java/org/bluecarbon/mrv/data/db/AppDatabase.kt
- **Cause:** Two different versions of the phone database both carried number 2.
- **Fix:** The upgrade handles the published version.
- **Check:** RoomMigrationTest.kt on an emulator

### B6. The server kept running after a failed migration (Low, fixed)

- **Files:** backend/src/index.js
- **Cause:** The error was only logged.
- **Fix:** The server stops.
- **Check:** backend suite

## Evidence and limits

Work of 26 December 2026, on the branch `fix/engineering-excellence`, starting from commit `bd4bd79` and checked at `9a7e213`. Nothing was deployed.
