# Carbon assessment methodology

Two methods exist. Real projects use `IPCC-WS2013-T1-v1`. The reference dataset uses `ILLUSTRATIVE-BC-v1`.

## `IPCC-WS2013-T1-v1` (default)
Tier 1 of the IPCC 2013 Wetlands Supplement, chapter 4. Each parameter records its table, page, sample size and published 95% confidence interval in `backend/src/methodology/definitions.js`. Status: **pending independent review**. No credits can be issued until a review and the required determinations are recorded.

- **The range is not the accuracy of a site.** The low and high values come from the confidence interval of published regional or world averages. Real sites vary far more.
- **Field readings barely change the result.** Habitat, climate region, area and dates drive it. Canopy cover only has to reach 10%. Survival rate is recorded but does not change the tonnage.
- The first assessment covers the surveyed area from the project's start date. Land planted later is therefore credited for time before it was planted, unless each planting is registered as its own project.
- Additionality is a judgement: accepted or not. Baseline and leakage are amounts, taken from the accepted determinations and never defaulted. Methane and nitrous oxide are not included. Below 18 ppt salinity the IPCC gives mangroves and tidal marshes a methane emission (Table 4.14), so credits need a measured salinity above 18 ppt.

```
additional       = lower_bound − baseline[tCO2e/ha/yr] × area_ha × years − baseline still owed from earlier periods
                   (never below zero; what is left over is owed by the next period)
net              = additional × (1 − leakage%)
eligible_credits = floor(net × (1 − buffer%))                                  (whole tonnes)
```
Without an accepted amount for baseline, leakage and buffer, nothing is eligible. If an accepted amount changes later, earlier assessments can no longer be issued and must be recalculated. What earlier periods still owe is worked out with the amount accepted now. A period whose canopy was below 10% stays closed when its assessment is rejected: the next assessment starts after it and owes its baseline. A wrong low reading must therefore be corrected before its record is verified. Verified records are assessed in the order of their survey dates. The administrator reads each amount from a reviewed project document; the software does not check that it is right for the site.

## `ILLUSTRATIVE-BC-v1` (reference dataset only)

**Status: illustrative.** The software provides a transparent, reproducible calculation structure. The coefficients are placeholders carried over from earlier project code; no published source is attached to them. They must be replaced by a reviewed methodology before any claim is made outside this system.

## Formula
```
gross_total      = area_ha × rate[tCO2e/ha/yr] × crediting_years × survival_rate/100
net_total        = gross_total × (1 − 20% uncertainty) × (1 − 10% buffer)
new_estimate     = max(0, net_total − credits already issued for the project)
eligible_credits = floor(new_estimate)            (whole tonnes, never rounded up)
```
`crediting_years` = years from the project start date to the monitoring date, capped at 10. The range shown beside an estimate is a flat ±35% display band, not a statistical interval.

## Parameters
| Parameter | Value | Status |
|---|---|---|
| Mangrove / seagrass / salt-marsh rate | 6.0 / 1.38 / 2.18 tCO2e/ha/yr | Unvalidated placeholder |
| Uncertainty discount | 20% | Unvalidated placeholder |
| Buffer pool | 10% | Unvalidated placeholder |
| Maximum crediting years | 10 | Unvalidated placeholder |

## Quantities (kept distinct in the interface)
*Calculated* (net total for the monitoring date) → *Estimated* (incremental after prior issuance) → *Approved* (eligible whole tonnes after administrator approval) → *Issued* (on-chain batch).

## Data rules
A survival-rate measurement is required. **Missing data is never treated as zero**; a measured value of 0 is valid and yields 0 eligible credits. Calculations store inputs, parameters, results, an input hash, the methodology version, the assessment number and who/when; recalculation with identical inputs is reproducible (tested). Image or remote-sensing content is not an input.
The earlier calculator added a biomass stock to accumulated sequestration (double counting); that term was removed.

## Requires scientific or independent review
1. Applicable published methodology per habitat (mangrove, seagrass, salt marsh).
2. Source, range and uncertainty of sequestration coefficients, including soil carbon pools and emissions.
3. Baseline scenario, additionality and leakage.
4. Permanence, buffer size and governance.
5. Monitoring design: plots, sampling intensity, minimum frequency, measurement protocols, survival definitions.
6. Independent validation/verification procedures and verifier competence requirements.
7. Legal and regulatory treatment of any credit.
