# EcoLedger Phase 2.0 acceptance suite

Run from the repository root in PowerShell using the installed dependencies, Python virtual environment, and cached MongoDB binary.

~~~powershell
.\python-services\.venv\Scripts\python.exe -B -X utf8 scripts/phase20/run.py
~~~

The runner writes [the execution and coverage summary](reports/summary.md) and [machine-readable evidence](reports/results.json). A completed run with failed active tests returns exit code 1. A successful run returns 0. A validation error returns 2. Check that the JSON contains a validated summary before relying on a report.

## Scope

- The unchanged original suites contribute 27 backend and 27 Python baseline tests. Their failures or skips invalidate the run.
- [acceptance.json](acceptance.json) maps exact Phase 1 names to 75 confirmed findings, 12 corrected criteria, H58 and seven controls. The original names identify the audited tests even where the previous wording is inaccurate. Use the criterion field for the new expectation.
- [decisions.json](decisions.json) holds 24 unapproved policy questions. Each name describes a proposal. The runner accounts for these IDs as pending skips without calling their test bodies. Do not interpret their names as agreed requirements.
- The original test files remain available for historical comparison. Use this runner for Phase 2.0. Invoking the old test commands directly still runs the original expectations, including the unapproved decision cases.

## How it runs

The runner copies a specific allowlist of test and source inputs to a temporary workspace, with a restricted environment. It excludes production databases, local JSON state, uploaded documents, reports and environment files. It uses installed Node dependencies through NODE_PATH. The MongoDB binary must already be available. Runtime download is disabled.

In the disposable copies only, run.py binds the Node registration adapter, redirects three synchronization helpers to a strict two-request gate, awaits FastAPI shutdown, and enables frontend coverage and rejection checks. The original Class A assertions run under their original names and audit IDs. Node registration dispatches corrected B cases and H58 to separate implementations. The pytest adapter deselects the two superseded Python B bodies and runs the explicit P8 and P21 replacements once each. No production module is patched.

- **Backend** uses disposable MongoDB and loopback FastAPI. Each integration case starts with cleared private collections and a restored factor snapshot. The runner verifies the local database identity and empty collections before restoring factors. Local model cases have independent in-process collection resets. H58 uses the bundled electricity PDF in temporary upload storage.
- **Concurrency** uses real paired requests. AsyncLocalStorage associates each intercepted database operation with its Express request. Both distinct requests must reach the gate before timeout. The report records arrivals, timeout state and response codes. These tests exercise controlled interleavings and do not estimate race frequency.
- **Frontend** uses the Phase 1 shallow React harness. Unhandled effect rejections fail the case. The harness compiles each page into a named temporary JavaScript file for V8. The results describe those generated modules only. No browser or full frontend source coverage is implied.
- **Python** uses pytest and standard-library tracing with thread support. The report includes missed line starts. Python branch and function coverage are unavailable with this method.
- **Integrity** is checked using SHA-256 before and after execution. The results include input hashes, per-test outcomes, selected assertion details, race observations and per-file coverage. Node and Python coverage are separate measurements. Failed tests contribute coverage up to their failure points.

The adapter checks for missing or duplicate audit IDs, unexpected skips, changed harness anchors, non-assertion errors, missing concurrency evidence and absent coverage. Review runtime observations alongside failure messages when evaluating a later run.
