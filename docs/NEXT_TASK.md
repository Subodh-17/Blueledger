# Next Task: Recommended Priority After the CP-02.2 Re-review

**Current state:**
- **Android Task 1 is accepted: `PASS WITH LIMITATIONS`** (CP-02.2 re-review, 2026-12-05, `E:\Projects\logistics_reviews\BLUELEDGER_CP02_2_INDEPENDENT_REVIEW\`).
  - No P0, P1 or P2 defect was found in the CP-02.2 code.
  - The re-review reproduced 58/58 instrumented and 35/35 debug and release unit tests in an isolated copy.
  - It also re-executed the missing fail-before checks (3/3 targeted failures against reverted code).
- **Independence caveat:** the re-review ran in the implementing session. A reviewer who didn't write the fix should repeat the C-01 (orientation) and C-08 (sync wiring) checks before release.
- **The app is not release-ready.** The gates in §2 are still open.

---

## 1. Next backlog feature: `Task 2`

- Batch Freeze Endpoint (`POST /api/credits/:id/freeze`) and dispute integration tests (`docs/CLAUDE_BLUECARBON_NEXT_BACKLOG.md`).

## 2. Release gates (separate from Task 1, all open)

1. **Signing (C-09):** a release signing config kept outside the repo, then a signed build.
2. **Minified APK smoke test (C-09):** the R8 `assembleRelease` output has been built, never run.
3. **Live endpoint (C-09 / `Task 6`):** confirm `blueledger-backend-k4rg` serves the current API, then run a live sync against staging.
4. **Physical devices and other API levels (R-02, R-03):**
   - Run `ImageOrientationInstrumentedTest` on API 26-27 and 28-35 (only API 36 has been verified).
   - Real-sensor portrait and landscape captures.
   - GNSS under canopy.
   - Real camera JPEGs through the structure validator.
5. **Repeat C-01 and C-08 checks** by a reviewer who didn't write the fix.
6. **Backend proposal (C-02 / F-12 server side), separate approval:**
   - Require coordinates for field photos.
   - Add `location_accuracy_m` (migration `012`) and enforce it, plus a capture-age limit.
   - Compare the client `sha256` with the server hash before storing (also closes C-15).
7. **C-03 administrator procedure (R-08):** how to extract and attribute quarantined pre-v3 data from a device. Needed before rollout to any device that holds pre-v3 data.

## 3. Android follow-ups (P3, non-blocking)

| ID | Item |
|---|---|
| R-01 | Replace the post-decode size check (`ImageEvidenceHelper.kt:276`) with an `info.size` check in `setOnHeaderDecodedListener`, or route all non-NORMAL orientations through the explicit rotate-then-scale path. |
| R-04 | Add EXIF FLIP_HORIZONTAL and FLIP_VERTICAL cases to `ImageOrientationInstrumentedTest`. |
| R-05 | Test the `doWork` adapter, `acquireVerifiedGps` (fake location client) and the MainActivity logout path. |
| R-07 | Add "Remove photo and recapture" for integrity-rejected evidence, so its record can sync again. |
| R-09 | Run `EvidenceRepository.attachEvidence` on `Dispatchers.IO`. |
| CP-02.1 | C-06 orphaned files, C-11 unscoped DAO methods, C-12 lost-submit review states, C-13 first-page-only conflict search, C-14 private-range hosts, C-15 server stores before the echo check. |

## 4. Git and release gate

- The working tree stays uncommitted until the user explicitly approves staging, commit, push or deploy. Task 1 acceptance doesn't authorise any of these.
