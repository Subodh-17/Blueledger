# Android CP-02 Memory Protection & Release Server Configuration Report (`F-11`, `F-13`, `F-20`)

**Date:** 2026-12-04  
**Scope:** Task CP-02 (`android/`) — Findings F-11 (`P1` — Large Image Memory Protection), F-13 (`P1` — Release Server Configuration & R8), and F-20 (`P3` — Device-to-Device Backup Exclusion)  
**Workspace:** `E:\Projects\blue-carbon-registry-mrv-v3-wip`  

---

## 1. Large Image Memory Protection (`F-11`, `F-16`)

> **CP-02.2 correction (2026-12-05):** the API 28+ `ImageDecoder` path below passed the *unrotated* size to `setTargetSize`, which works in displayed (rotated) coordinates, so every EXIF 90°/270° capture was saved stretched (e.g. 3000×4000 portrait → 1920×1440). Truncated JPEGs were also accepted. Both are fixed and covered by `ImageOrientationInstrumentedTest` (14 tests); see [`ANDROID_CP02_2_REMEDIATION_REPORT.md`](ANDROID_CP02_2_REMEDIATION_REPORT.md).

Inspecting `ImageEvidenceHelper.kt`, `EvidenceCaptureScreen.kt`, and `SyncWorker.kt` revealed that `calculateSampleSize(4000, 3000, 1920)` previously returned `inSampleSize = 1` (~48 MB `ARGB_8888` decode buffer plus second rotation copy), UI preview decoded full `1920px` bitmaps into memory, and `OutOfMemoryError` was uncaught because capture handlers caught only `Exception`.

Implemented fixes:
1. **Bounded Subsampling & Pixel Budget (`ImageEvidenceHelper.calculateSampleSize`):**
   - Enforces both a longest-edge cap (`MAX_DIMENSION_PX = 1920`) and a hard pixel ceiling (`MAX_DECODE_PIXELS = 4_500_000L`, bounding native/Dalvik decode heap):
     - `12 MP (4000x3000)` -> `inSampleSize = 2` (down from 1; ~4x memory reduction)
     - `48 MP (8000x6000)` -> `inSampleSize = 4` (~16x memory reduction)
     - `108 MP (12000x9000)` -> `inSampleSize = 8` (~64x memory reduction)
2. **Direct Target-Size Native Decoding on API 28+ (`ImageDecoder`):**
   - Uses `ImageDecoder.createSource(sourceFile)` with `decoder.setTargetSize(targetW, targetH)` and `ALLOCATOR_SOFTWARE`, decoding directly at `<= 1920px` with automatic EXIF orientation handling and zero full-resolution intermediate bitmap allocation.
   - Retains bounded `BitmapFactory` path for API 26–27 with automatic `RGB_565` + `2x` sample fallback on `OutOfMemoryError` and immediate `.recycle()` on intermediates.
3. **Streamed Compression & Upload + UI Preview Bounding:**
   - Compresses directly to `FileOutputStream` (`85 -> 70 -> 55`, hard cap `5 MB = 5 * 1024 * 1024` bytes) with zero in-memory JPEG byte arrays.
   - Uploads stream from disk via OkHttp `file.asRequestBody(mediaType)`.
   - `EvidenceCaptureScreen` renders preview thumbnails via `ImageEvidenceHelper.decodePreviewBitmap(file, maxPreviewPx = 1024)` using `RGB_565` (`~1.5M` pixels cap).
4. **OOM Resilience & Error/Cancel Cleanup:**
   - `ImageEvidenceHelper` converts `OutOfMemoryError` to `ImageMemoryException` and deletes incomplete `targetFile` on failure/throw (`try/catch/finally`).
   - `EvidenceCaptureScreen` catches `Throwable` cleanly (rethrowing `CancellationException`), shows user-safe error feedback, cleans `rawTemp` and unattached `finalFile` in `withContext(NonCancellable)`, sweeps orphaned `raw_capture_*.jpg` files on launch, and preserves already-confirmed evidence rows & files.

---

## 2. Release Server Configuration, Cleartext Isolation & R8 (`F-13`, `F-20`)

Confirmed intended production backend URL from repository deployment artifacts (`vercel.json:29`, `docs/RENDER_DEPLOYMENT_DIAGNOSTIC_REPORT.md:6`, `docs/BLUELEDGER_RELEASE_REPORT.md:24`):
- **Documented Release Endpoint:** `https://blueledger-backend-k4rg.onrender.com/`

Implemented fixes:
1. **Per-Build-Type Explicit URL & Build-Time Validation (`android/app/build.gradle`):**
   - `debug` builds default to `http://10.0.2.2:4000/` (overridable via `BLUELEDGER_DEBUG_BASE_URL`).
   - `release` builds default to `https://blueledger-backend-k4rg.onrender.com/` (overridable via `BLUELEDGER_RELEASE_BASE_URL`).
   - Gradle validates endpoints inside `android.buildTypes` and fails clearly with `GradleException` when a release URL is blank/missing, malformed, non-HTTPS (`http://...`), or points to `localhost`, `127.0.0.1`, `::1`, `10.0.2.2`, `10.0.3.2`, `.local`, or RFC1918 private IPs — never falling back to a dev URL.
   - Tested failure cases directly against Gradle (`-PBLUELEDGER_RELEASE_BASE_URL="http://10.0.2.2:4000/"`, `""`, `"https://localhost:4000/"` — all exited `1` with explicit error diagnostics).
2. **Runtime Defense-in-Depth (`ServerConfig.kt` & `BlueCarbonApp.kt`):**
   - `BlueCarbonApp.onCreate()` calls `ServerConfig.validateBaseUrl(BuildConfig.BASE_URL, BuildConfig.DEBUG)` before initializing Retrofit; covered by `ServerConfigUnitTest` (`5/5` passing in both debug and release variants, plus failing `PreCp02RegressionUnitTest` on pre-fix code).
3. **Debug-Only Network Security Config (`src/main/res/xml/network_security_config.xml` & `src/debug/res/xml/network_security_config.xml`):**
   - Base/release `network_security_config.xml` enforces `<base-config cleartextTrafficPermitted="false" />` across all domains (zero localhost/emulator exceptions in release).
   - `src/debug/res/xml/network_security_config.xml` permits cleartext HTTP solely in debug APKs for `10.0.2.2`, `127.0.0.1`, and `localhost`.
4. **R8 Minification, Resource Shrinking & Backup Rules (`proguard-rules.pro`, `AndroidManifest.xml`, `data_extraction_rules.xml`):**
   - Enabled `minifyEnabled true` and `shrinkResources true` in `release` with explicit keep rules for `org.bluecarbon.mrv.data.api.*` DTOs, `@SerializedName`, `MrvApiService`, and Room entities/DAOs (`app-release-unsigned.apk` reduced from `14,522,844` bytes to `2,753,067` bytes cleanly; `lintVitalRelease` clean).
   - Added `android:dataExtractionRules="@xml/data_extraction_rules"` to exclude files, Room DB, and SharedPreferences from Android 12+ cloud backups and device-to-device transfers (`F-20`).
   - **Signing Status:** No production release keystore was fabricated or committed; `assembleRelease` intentionally emits `app-release-unsigned.apk`, requiring an external release signing keystore for Play/distribution.
