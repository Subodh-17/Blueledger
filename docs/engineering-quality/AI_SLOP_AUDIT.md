# Blueledger: AI slop

**Before 32, after 26.5** (0 is clean, 100 is worst). AI slop means code, text or claims that add volume but no value.

| Part | Most possible | Before | After |
|---|---|---|---|
| Look and wording | 15 | 4 | 3.5 |
| Substance behind the claims | 25 | 7 | 6 |
| Code | 20 | 5 | 5 |
| Documents | 15 | 8.5 | 5 |
| Usefulness | 15 | 5 | 5 |
| Engineering habits | 10 | 2.5 | 2 |

## Findings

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

### B15. No licence (Medium, open)

- **Files:** repository root
- **Cause:** The owner has not chosen one.
- **Status:** Owner's decision.

Safety checks, validation, tests and useful documents were not removed to lower the score.

## Evidence and limits

Work of 26 December 2026, on the branch `fix/engineering-excellence`, starting from commit `bd4bd79` and checked at `9a7e213`. Nothing was deployed. The score is a judgement; allow about 7 points either way.
