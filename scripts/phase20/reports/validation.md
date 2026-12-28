# Phase 2.0 completion review

Two final validation runs were reported as completed against repository baseline `d57dd03`. The [execution details](results.json) and [coverage tables](summary.md) cover the latest run. [Runner instructions](../README.md) explain how to repeat it.

## Integrity and reproducibility

The retained `results.json` allows independent reconciliation of the latest run. All 99 recorded input hashes matched the files inspected. The first run's complete machine-readable results are unavailable, so the retained artifacts cannot independently establish that both runs used identical inputs or produced identical outcomes.

The four original test files have no tracked changes. All five untracked Phase 1 inputs retained their pre-review SHA-256 values. Only the new Phase 2.0 directory was added. No production fixes or dependency installations were made.

| Population | Registered | Executed | Passed | Failed | Pending |
|---|---:|---:|---:|---:|---:|
| Original backend | 27 | 27 | 27 | 0 | 0 |
| Original Python | 27 | 27 | 27 | 0 | 0 |
| Phase 1 backend IDs | 80 | 63 | 4 | 59 | 17 |
| Phase 1 frontend IDs | 15 | 12 | 3 | 9 | 3 |
| Phase 1 Python IDs | 24 | 20 | 5 | 15 | 4 |
| Total | 173 | 149 | 66 | 83 | 24 |

In the latest run, all three suites returned exit code 1 because active assertions failed. The 24 decisions are explicit pending skips. No other test was skipped. The two Python replacements ran in place of their superseded bodies. Each original audit ID contributed exactly one result.

## Interpretation

In the latest run, all 75 original Class A cases failed under their original IDs. All seven positive controls passed. Seven revised Class B cases and H58 also failed. Several failures share underlying causes, so the failure count exceeds the number of independent defects.

### H58 classification history

- **Original audit ID** — H58
- **Original classification** — E — Inconclusive
- **Current assessment** — A — Confirmed application defect

The original classification records the limits of the initial fixture. The current assessment reflects the repaired fixture, which demonstrates that reprocessing overwrites human-confirmed evidence. The `group` field in `acceptance.json` and `results.json` remains `E` for historical traceability. The original class totals count H58 once, under E.

| Case | Result and evidence |
|---|---|
| H12 | The ledger rejected the diesel mass conversion and counted zero emissions, but recommended a litre-based measure. This also exercises H14. |
| H30 | Pending count, zero contribution and the excluded activity ID reconcile. |
| H35 | The preview reproduced 2,025 kg from 3 MWh and the per-kWh factor using four-decimal ledger precision. |
| H39 | Changing both verification aliases left just the original verified factor. |
| H43 | The Scope 2 record was preserved, but the invalid Scope 1 change went unreported. The test checks explicit validation. |
| H45 | Moving reporting year and validity together left the original 2026 record active with no successor. This does not isolate the year independently of the dates. |
| H46 | The registry accepted zero and the real calculation request returned HTTP 422 at the emission factor value. |
| H58 | OCR extracted 5,200 kWh. A human correction set 5,207. Reprocessing returned 200 and restored 5,200 on the verified document while the ledger kept 5,207. The separate missing-file case returned 404 and changed processing status to failed. |
| H74 | The Python response explicitly reported the grid fallback. The persisted recommendation lacked the corresponding structured provenance. The test makes no claim that the emergency constant was used. |
| H75 | Both zero and omitted expenditure implied ₹8.40/kWh without matching sourced rate metadata. The explicit ₹10/kWh control reconciled. |
| F5 | The assumption label was present, initial render made no write and an explicit edit submitted 826 units. |
| P8 | The extraction and calculation checks prevented unsupported direct conversion from kg to litres. |
| P21 | The unconstrained optimizer selected both actions. Either direction of the action-ID exclusion selected only the higher-reduction action. |

## Safety checks

All five request barriers observed two distinct Express requests and two responses without a timeout. H51 and H52 each created two activities. H53 returned two HTTP 200 responses for one refresh credential. H55 left two active reports. H76 stored eight rows for four recommendation codes. These observations apply to the controlled interleavings.

The frontend guard recorded the unhandled scoring rejection in F9. No unexpected rejection was recorded for a passing case. Python alternate validation paths include checks for the relevant field, unrelated warnings and missing candidates. The private MongoDB fixture resets collections between cases and restores the original registry snapshot. The runner awaits child exit and database shutdown before temporary workspace disposal.

## Coverage comparison

| Instrumentation | Final run 1 (reported only) | Final run 2 (retained results) |
|---|---:|---:|
| Backend V8 lines | 92.58% | 92.58% |
| Backend V8 branches | 74.89% | 74.63% |
| Backend V8 functions | 94.34% | 94.34% |
| Frontend V8 lines, seven compiled modules | 74.85% | 74.85% |
| Frontend V8 branches | 54.55% | 54.55% |
| Frontend V8 functions | 51.37% | 51.37% |
| Python traced line starts | 1,903 / 2,295 (82.92%) | 1,903 / 2,295 (82.92%) |

The original comparison reported a branch coverage change from 78.99% to 77.90% in backend `src/services/reportService.js` and no other per-file differences. Only the latest figure can be checked against the retained results. The cause was not established. Frontend coverage describes transpiled code exercised by shallow component tests. Python tracing covers the pytest process and its threads. No project-wide coverage percentage is inferred.

Phase 2.1 remains unstarted.
