# Phase 2.0 execution and coverage

Node v24.10.0, Python 3.14.3, pytest 9.2.0.
Counts combine the unchanged baseline and the active audit cases. Only pending decisions may be skipped.

Two final executions were reported as completed. The retained [results.json](results.json) allows independent reconciliation of the latest execution. The first execution's complete machine-readable results are unavailable, so the retained artifacts cannot independently establish identical outcomes across both runs.

| Suite | Executed | Passed | Failed | Pending |
|---|---:|---:|---:|---:|
| backend | 90 | 31 | 59 | 17 |
| frontend | 12 | 3 | 9 | 3 |
| python | 47 | 32 | 15 | 4 |

## Audit outcomes

**H58** retains its original classification of **E — Inconclusive** in the table and in the `group` field of `acceptance.json` and `results.json`. Its current assessment is **A — Confirmed application defect**. The repaired fixture demonstrates that reprocessing overwrites human-confirmed evidence. The table counts each audit ID once by its original classification.

| Original class | Result | IDs |
|---|---|---|
| A | failed (75) | H1, H2, H3, H4, H5, H6, H7, H8, H9, H10, H11, H13, H14, H17, H18, H19, H20, H21, H22, H23, H26, H27, H29, H33, H34, H36, H37, H38, H40, H41, H42, H44, H47, H50, H51, H52, H53, H55, H56, H57, H59, H60, H61, H62, H63, H64, H65, H70, H72, H76, H77, F1, F4, F6, F7, F8, F9, F11, F12, F13, P1, P2, P3, P4, P5, P6, P7, P9, P10, P11, P12, P14, P15, P16, P20 |
| B | failed (7) | H12, H39, H43, H45, H46, H74, H75 |
| B | passed (5) | H30, H35, F5, P8, P21 |
| E | failed (1) | H58 |
| control | passed (7) | control1, control2, control3, control4, control5, control6, control7 |
| D | skipped (24) | H15, H16, H24, H25, H28, H31, H32, H48, H49, H54, H66, H67, H68, H69, H71, H73, H78, F2, F3, F10, P13, P17, P18, P19 |

## Revised criteria and evidence fixture

| ID | Criterion | Result |
|---|---|---|
| H12 | Reject incompatible diesel mass or exclude it from both inventory and litre-based recommendations | failed |
| H30 | Reconcile pending count, excluded activity ID and zero contribution in the passport preview | passed |
| H35 | Reproduce the passport total from 3 MWh and the displayed per-kWh factor at ledger precision | passed |
| H39 | Version a coherent verification change and prevent contradictory active source aliases | failed |
| H43 | Report an invalid electricity Scope 1 revision and preserve the Scope 2 registry entry | failed |
| H45 | Version the changed reporting year together with its matching validity interval | failed |
| H46 | Reject a zero factor at registry validation or calculate it consistently through the actual Python service | failed |
| H58 | Preserve a verified quantity during real PDF reprocessing and check unavailable evidence separately | failed |
| H74 | Trace the scoring service's declared grid fallback into persisted recommendation metadata | failed |
| H75 | Check the rate and source for omitted and zero prices with an explicit invoice price control | failed |
| F5 | Label assumed capacity, perform no implicit write and submit the user's explicit production edit | passed |
| P8 | Reject or preserve diesel mass through extraction and prohibit a mass-to-litre conversion without a conversion factor | passed |
| P21 | Enforce exclusions by action ID in both directions and preserve the unconstrained optimum | passed |

## Runtime observations

- `{"id": "H46", "failures": [["body", "emissionFactors", 1, "value"]]}`
- `{"id": "H51", "arrivals": 2, "expired": false, "responses": [200, 200]}`
- `{"id": "H52", "arrivals": 2, "expired": false, "responses": [201, 201]}`
- `{"id": "H53", "arrivals": 2, "expired": false, "responses": [200, 200]}`
- `{"id": "H55", "arrivals": 2, "expired": false, "responses": [201, 201]}`
- `{"id": "H58", "original": 5200, "corrected": 5207, "status": 200, "after": 5200, "ledger": 5207}`
- `{"id": "H58", "missingFileStatus": 404, "missingFileState": "failed"}`
- `{"id": "H75", "observations": [["omitted", 8.4, false], ["zero", 8.4, false]]}`
- `{"id": "H76", "arrivals": 2, "expired": false, "responses": [200, 200]}`
- `{"id": "F9", "rejectedEffects": ["Scoring offline"]}`

## Node V8 coverage for backend source

| File | Lines | Branches | Functions |
|---|---:|---:|---:|
| **Measured total** | 92.58% | 74.63% | 94.34% |
| src/app.js | 91.55% | 54.55% | 50.00% |
| src/config/createModel.js | 100.00% | 100.00% | 100.00% |
| src/config/db.js | 100.00% | 83.33% | 100.00% |
| src/config/localModel.js | 96.88% | 87.50% | 96.15% |
| src/config/secrets.js | 97.37% | 88.46% | 100.00% |
| src/middleware/auth.js | 88.89% | 85.00% | 100.00% |
| src/models/Activity.js | 94.16% | 75.00% | 100.00% |
| src/models/AuditLog.js | 100.00% | 100.00% | 100.00% |
| src/models/Calculation.js | 100.00% | 100.00% | 100.00% |
| src/models/Document.js | 100.00% | 100.00% | 100.00% |
| src/models/EmissionFactor.js | 100.00% | 60.00% | 100.00% |
| src/models/Investment.js | 100.00% | 100.00% | 100.00% |
| src/models/Organization.js | 100.00% | 62.50% | 100.00% |
| src/models/PassportLink.js | 100.00% | 100.00% | 100.00% |
| src/models/Recommendation.js | 100.00% | 100.00% | 100.00% |
| src/models/Report.js | 100.00% | 50.00% | 100.00% |
| src/models/User.js | 100.00% | 100.00% | 100.00% |
| src/routes/activities.js | 93.97% | 76.92% | 91.67% |
| src/routes/auth.js | 81.63% | 68.09% | 91.67% |
| src/routes/calculations.js | 91.16% | 60.61% | 87.50% |
| src/routes/documents.js | 85.71% | 62.03% | 80.00% |
| src/routes/organizations.js | 73.77% | 22.22% | 60.00% |
| src/routes/passport.js | 90.24% | 77.78% | 100.00% |
| src/routes/recommendations.js | 90.97% | 70.48% | 90.91% |
| src/routes/reports.js | 84.19% | 54.29% | 90.00% |
| src/server.js | 69.70% | 50.00% | 66.67% |
| src/services/auditService.js | 88.89% | 66.67% | 100.00% |
| src/services/calculationService.js | 91.07% | 75.09% | 96.15% |
| src/services/pythonClient.js | 98.65% | 78.26% | 100.00% |
| src/services/reportService.js | 96.92% | 77.90% | 98.67% |
| src/services/seedService.js | 97.88% | 75.00% | 100.00% |
| src/utils/validation.js | 86.41% | 76.47% | 100.00% |

## Node V8 coverage for executed frontend modules, esbuild output

| File | Lines | Branches | Functions |
|---|---:|---:|---:|
| **Measured total** | 74.85% | 54.55% | 51.37% |
| generated/Activities.jsx.js | 78.65% | 53.95% | 51.06% |
| generated/Analytics.jsx.js | 83.21% | 75.00% | 78.57% |
| generated/AuthContext.jsx.js | 61.07% | 70.59% | 45.00% |
| generated/CompanyProfile.jsx.js | 82.93% | 61.11% | 50.00% |
| generated/Dashboard.jsx.js | 69.62% | 48.39% | 38.46% |
| generated/Recommendations.jsx.js | 92.03% | 45.83% | 52.78% |
| generated/Reports.jsx.js | 50.00% | 63.64% | 54.55% |

## Python app line coverage

The pytest process traces Python line events. The denominator includes positive bytecode line starts in every app module and nested code object. The separate FastAPI subprocess is outside this measurement.

| File | Lines hit | Line starts | Percentage |
|---|---:|---:|---:|
| **Measured total** | 1903 | 2295 | 82.92% |
| app/__init__.py | 0 | 0 | — |
| app/api/__init__.py | 0 | 0 | — |
| app/api/internal.py | 121 | 177 | 68.36% |
| app/carbon/__init__.py | 0 | 0 | — |
| app/carbon/aggregator.py | 82 | 88 | 93.18% |
| app/carbon/calculator.py | 221 | 251 | 88.05% |
| app/carbon/factors.py | 59 | 60 | 98.33% |
| app/extraction/__init__.py | 0 | 0 | — |
| app/extraction/structurer.py | 289 | 367 | 78.75% |
| app/main.py | 26 | 27 | 96.30% |
| app/ocr/__init__.py | 0 | 0 | — |
| app/ocr/extractor.py | 32 | 69 | 46.38% |
| app/recommendations/__init__.py | 0 | 0 | — |
| app/recommendations/defaults.py | 46 | 51 | 90.20% |
| app/recommendations/measures.py | 72 | 75 | 96.00% |
| app/recommendations/optimizer.py | 461 | 568 | 81.16% |
| app/recommendations/rules.py | 319 | 366 | 87.16% |
| app/recommendations/scoring.py | 18 | 24 | 75.00% |
| app/recommendations/uncertainty.py | 157 | 172 | 91.28% |
