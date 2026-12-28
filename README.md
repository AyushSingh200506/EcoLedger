# EcoLedger

Carbon accounting, hotspot analysis, and decarbonization planning for manufacturing MSMEs.

![Node.js](https://img.shields.io/badge/Backend-Node.js%20%2B%20Express-339933)
![Python](https://img.shields.io/badge/Calculation%20Engine-FastAPI%20%2B%20Python-009688)
![React](https://img.shields.io/badge/Frontend-React%2018%20%2B%20Vite-61DAFB)

> **Self-reported estimate. Not third-party verified.** EcoLedger produces internal carbon estimates and buyer disclosures from user-confirmed records and published reference factors; it is not a certified carbon audit.

## Why EcoLedger

Indian manufacturing MSMEs face growing buyer requests for product and facility emissions data across Scope 1 (fuel), Scope 2 (grid electricity), and Scope 3 (purchased materials), yet lack affordable tools to turn monthly utility bills and purchase invoices into transparent disclosures. EcoLedger combines invoice extraction, factor-versioned GHG calculations, budget-constrained abatement optimization, and buyer-ready PDF exports in one local-first stack.

## Features

| Capability | What It Does |
| --- | --- |
| Invoice upload & review | Extracts supplier, date, quantity, unit, and INR amount from PDF/PNG/JPG/CSV bills (`pdfplumber`/`pypdf`, optional Gemini/OpenAI) with duplicate file-hash checks and mandatory user confirmation. |
| Scope 1, 2 & 3 calculation | Computes `E = AD x EF` against versioned, period-valid emission factors while preserving factor snapshots per calculation. |
| Strict unit rejection | Incompatible units (e.g. diesel in `kWh`) are rejected at entry (`400`) or flagged in `excludedRecords`—never silently zeroed out. |
| Reduction optimizer | Evaluates candidate measures (`seed/measures.json`), ranks ROI/carbon/feasibility, solves `max_co2` or `max_npv` budgets (exact enumeration up to 16 actions, DP above), plots Pareto frontiers, and runs 2,000-draw Monte Carlo `P10`–`P90` uncertainty ranges. |
| What-if simulator | Models electricity efficiency, rooftop solar (`kWh`), diesel reduction, and steel substitution against real period baselines. |
| Supplier Carbon Passport | Exports a **Supplier Carbon Passport** PDF (PDFKit) and optional revocable 30-day `/passport/:token` read-only buyer link. |
| Security hardening | Enforces `>=32`-char secrets in production, HMAC-verified internal Python auth, SHA-256 refresh-token rotation, `express-rate-limit` on auth endpoints, query-parameter validation, and 10 MB MIME/extension-checked uploads. |

## Architecture

```text
+-----------------------+       /api proxy        +------------------------+     X-Internal-Secret      +---------------------------+
|  React 18 + Vite UI   | ----------------------> |  Node / Express API    | -------------------------> |  Python FastAPI Service   |
| http://localhost:5173 |                         | http://localhost:5000  |                            | http://127.0.0.1:8000     |
+-----------------------+                         +-----------+------------+                            +---------------------------+
                                                              |
                                         +--------------------+--------------------+
                                         | Default: backend/src/config/localModel.js
                                         | Optional: Mongoose when MONGODB_URI is set
```

- **Storage**: Local development defaults to a persisted JSON store (`backend/data/ecoledger-db.json` via `backend/src/config/localModel.js`). Production requires MongoDB via `MONGODB_URI` and refuses local fallback.

```text
EcoLedger/
├── backend/          # Express REST API, auth/JWT, local JSON/Mongoose models, PDFKit generator, node:test suite
├── docs/             # Methodology, factor audit table (FACTOR_AUDIT.md), demo checklist, passport design reference
├── frontend/         # React 18 + Vite + Tailwind + Recharts single-page application
├── python-services/  # FastAPI OCR/invoice parser, GHG calculator, measure rules, Monte Carlo & portfolio optimizer
├── scripts/          # Root verification runner (verify.js)
└── seed/             # Emission factors (emission-factors.json), measure library (measures.json), sample PDFs
```

## Prerequisites

- **Node.js & npm** (no `engines` pin in `package.json`; verified with Node `v24.10.0`).
- **Python 3 + `pip`** (verified with Python `3.14.3`; dependencies pinned in `python-services/requirements.txt`).
- **MongoDB / Atlas** (optional for local development, required for production).

## How to Run

### Option A: One Command (Windows PowerShell)

From the repository root:

```powershell
.\start-dev.ps1
```

`start-dev.ps1` verifies that ports `5000`, `8000`, and `5173` are free (exiting with instructions if any port is already in use), creates/reuses `python-services\.venv` with `py -3`, loads or generates matching random secrets in `backend/.dev-secrets.json` (UTF-8 without BOM), sets `DEMO_MODE=true` and `APP_ENV=development`, and launches three terminals:
- **Python FastAPI**: `http://127.0.0.1:8000`
- **Express Backend**: `http://localhost:5000`
- **React Frontend**: `http://localhost:5173`

> Note: Creating the Python virtual environment and installing `requirements.txt` on the first run can take a few minutes. If any port is already in use, stop the old services first (`Get-NetTCPConnection -LocalPort 5000,8000,5173 -State Listen | Select-Object LocalPort, OwningProcess` followed by `Stop-Process -Id <PID>`).

### Option B: Manual (Three Terminals)

`INTERNAL_SERVICE_SECRET` **must be identical** in Terminal 1 (`python-services`) and Terminal 2 (`backend`). Placeholder values or mismatched secrets cause `403 Forbidden: invalid internal service secret` on internal calls. Generate a random 32+ character hex secret first (for example `openssl rand -hex 32` on macOS/Linux or `-join ((1..32 | % { "{0:x2}" -f (Get-Random -Max 256) }))` in PowerShell).

#### Terminal 1 — Python FastAPI Service (`127.0.0.1:8000`)

Windows PowerShell:

```powershell
cd python-services
py -3 -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
$env:APP_ENV="development"
$env:INTERNAL_SERVICE_SECRET="<your-generated-32+-char-secret>"
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

macOS / Linux:

```bash
cd python-services
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
export APP_ENV=development
export INTERNAL_SERVICE_SECRET="<your-generated-32+-char-secret>"
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

#### Terminal 2 — Express Backend (`localhost:5000`)

Windows PowerShell:

```powershell
cd backend
npm install
$env:NODE_ENV="development"
$env:INTERNAL_SERVICE_SECRET="<same-32+-char-secret>"
npm run dev
```

macOS / Linux (`npm start` runs without nodemon):

```bash
cd backend
npm install
export NODE_ENV=development
export INTERNAL_SERVICE_SECRET="<same-32+-char-secret>"
npm run dev
```

#### Terminal 3 — React Frontend (`localhost:5173`, proxies `/api` to `http://127.0.0.1:5000`)

```bash
cd frontend
npm install
npm run dev
```

### Check It Works

1. Python health: open `http://127.0.0.1:8000/health` → `{"status":"ok","service":"ecoledger-python-services"}`.
2. Backend + bridge health: open `http://localhost:5000/api/v1/health` → `{"backend":"ok","python":"ok"}`.
3. Open `http://localhost:5173` and click **Try Demo Company**.

## Shared database (MongoDB Atlas)

Local development can use the JSON store in `backend/data/ecoledger-db.json` via `backend/src/config/localModel.js`. Production requires MongoDB and refuses local fallback. To share a database, configure `MONGODB_URI` in the backend environment.

1. Create a free **M0** cluster in MongoDB Atlas and create a database user under **Database Access**.
2. In **Network Access**, add the IP addresses of every teammate (or your local testing IP).
3. Copy the driver connection string:
   ```text
   mongodb+srv://<username>:<url-encoded-password>@<cluster-host>/ecoledger?retryWrites=true&w=majority
   ```
   If the password contains special characters (`@`, `:`, `/`, `?`, `#`, `%`, `&`, `+`), URL-encode them first (for example via `encodeURIComponent(password)` in Node.js).
4. Add `MONGODB_URI=...` **only** to `backend/.env` (`.gitignore` already excludes `.env`; never commit `MONGODB_URI` or passwords).
5. Verify the connection without printing the URI. `dbCheck.js` connects through the normal database initialization path, which can initialize indexes and modify database state. Use an authorized database and review the target before running it:
   ```bash
   npm run db:check --prefix backend
   ```

## Configuration

Every environment variable read via `process.env` (`backend`) or `os.getenv` (`python-services`):

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | Optional | `5000` | Express server port (`backend`). |
| `NODE_ENV` | Optional | `development` | Enables strict secret checks and disables default demo mode when `production`. |
| `APP_ENV` | Optional | `""` | In Python, `development` permits empty `INTERNAL_SERVICE_SECRET`; otherwise missing secret returns `503`. |
| `DEMO_MODE` | Optional | `true` (development only) | Demo login requires explicit opt-in and a matching demo journal. Disabled in staging and production. |
| `INTERNAL_SERVICE_SECRET` | Prod required | Shared dev secret | `>=32`-char secret shared between Express (`X-Internal-Secret`) and FastAPI. |
| `JWT_ACCESS_SECRET` | Prod required | Saved in `.dev-secrets.json` | `>=32`-char HMAC secret for access JWTs (`backend`). |
| `JWT_REFRESH_SECRET` | Prod required | Saved in `.dev-secrets.json` | `>=32`-char HMAC secret for refresh JWTs (`backend`). |
| `JWT_EXPIRES_IN` | Optional | `1d` | Access JWT lifetime. |
| `JWT_REFRESH_EXPIRES_IN` | Optional | `7d` | Refresh JWT lifetime. |
| `DEV_SECRETS_FILE` | Optional | `backend/.dev-secrets.json` | Path where non-production secrets are cached across restarts. |
| `MONGODB_URI` | Required in production | `""` | Enables Mongoose and MongoDB/Atlas. Local development can omit it to use the persisted JSON store. |
| `USE_IN_MEMORY_DB` | Tests only | `false` | Forces the local model in tests. Production and normal development reject this setting. |
| `LOCAL_DB_FILE` | Optional | `backend/data/ecoledger-db.json` | Custom JSON database path for the local store. |
| `DISABLE_DB_PERSIST` | Optional | `false` (`true` in tests) | Keeps local store strictly in memory without disk writes. |
| `PYTHON_SERVICE_URL` | Optional | `http://127.0.0.1:8000` | Base URL for backend-to-Python calls. |
| `PYTHON_SERVICE_TIMEOUT_MS` | Optional | `30000` | Axios timeout (ms) for calls to FastAPI. |
| `CLIENT_URL` | Prod required | `http://localhost:5173`, `127.0.0.1:5173` (dev) | Comma-separated allowed CORS origins for Express (`*` rejected; production rejects unconfigured cross-origin requests). |
| `TRUST_PROXY` | Optional | `1` (prod) / `false` (dev) | Reverse-proxy hop count (`true`/`1`/`0`/`false`) for accurate `req.ip` rate limiting and TLS proxy detection. |
| `UPLOAD_DIR` | Optional | `backend/uploads` | Persistent directory for uploaded invoices/documents. |
| `REPORT_DIR` | Optional | `backend/generated_reports` | Persistent directory for generated Supplier Carbon Passport PDFs. |
| `MONGODB_CONNECT_TIMEOUT_MS` | Optional | `5000` | MongoDB connection and server-selection timeout in ms. |
| `DISABLE_RATE_LIMIT` | Optional | `false` | Set `true` to bypass auth rate limiting in non-production tests (always ignored when `NODE_ENV=production`). |
| `GEMINI_API_KEY` / `LLM_API_KEY` | Optional | `""` | Enables Gemini invoice structuring (`structurer.py`); falls back to deterministic parser. |
| `OPENAI_API_KEY` | Optional | `""` | Enables OpenAI invoice structuring (`structurer.py`); falls back to deterministic parser. |

## Demo Company & Sample Data

- **Demo access** requires explicit development initialization. Follow [business-data initialization](docs/business-data-initialization.md) before using **Try Demo Company**. When disabled, `POST /api/v1/auth/demo` returns `404`.
- **Sample invoices**: `seed/sample_invoices/` (`electricity_bill_nov2026.pdf`, `diesel_invoice_nov2026.pdf`, `steel_invoice_nov2026.pdf`).
- **Verified baseline & upload progression (`2026-11`)**:
  - Baseline after demo seed (plastic `500 kg` = `1,550 kg`, packaging `250 kg` = `235 kg`): **1,785 kg CO₂e**.
  - Confirming the three November sample PDFs adds **6,817.31 kg CO₂e** (`3,510` electricity + `532.31` diesel + `2,775` steel) → **8,602.31 kg CO₂e**.

## Using the App (6-Step Walkthrough)

1. **Pick period**: Use the **Reporting Period** selector in the top bar (defaults to the latest period with calculated activity, e.g. `2026-11`).
2. **Upload invoice**: Open **Activity Records → Upload Bill / Invoice**, choose a PDF from `seed/sample_invoices/`, and click **Extract Invoice Data**.
3. **Review and confirm**: Check extracted quantity, unit, month, and warnings, then click **Confirm & Save**.
4. **Dashboard**: Inspect Scope 1/2/3 totals, carbon intensity basis (`actual production` vs `based on rated capacity (assumed)`), and estimate/unverified banners.
5. **Recommendations & Optimizer**: Open **Recommendations**, click **Re-evaluate**, adjust the capital budget slider, and compare **Maximize CO₂** vs **Maximize NPV** and `P10`–`P90` payback ranges.
6. **Passport & share link**: Open **Reports**, click **Generate Passport**, download the **Supplier Carbon Passport** PDF, or create/revoke a 30-day `/passport/:token` buyer link.

## Testing

Run the full verification suite from the repository root:

```bash
npm run verify
```

`scripts/verify.js` executes:
1. `backend`: `npm test` (`node --test tests/*.test.js`)
2. `python-services`: `pytest` (using `.venv` or system Python)
3. `frontend`: `npm run build` (`vite build`)

Expected final output: `[OK] All verification checks passed.`

## API Overview

| Route Group | Base Path | Responsibility |
| --- | --- | --- |
| Auth | `/api/v1/auth` | Register, login, demo login (`DEMO_MODE`), refresh token rotation, logout, `/me` |
| Organizations | `/api/v1/organizations` | Company profile and monthly production figures |
| Documents | `/api/v1/documents` | File upload (`<=10 MB`), OCR extraction via Python, human confirm/reject |
| Activities | `/api/v1/activities` | Manual Scope 1/2/3 CRUD with unit validation and factor enrichment |
| Calculations | `/api/v1/calculations` | Period calculation runner, summary, breakdown, and monthly trends |
| Recommendations | `/api/v1/recommendations` | Candidate generation, status lifecycle, portfolio optimizer, frontier, simulator |
| Reports | `/api/v1/reports` | Passport preview, idempotent PDF generation/download, 30-day share link CRUD |
| Public Passport | `/api/v1/passport` | Token-protected read-only single-period buyer passport (`/:token`) |
| Health & Readiness | `/health`, `/ready`, `/api/v1/health` | Express liveness, backend/database readiness, and Python connectivity status |

## Production Deployment

1. **Required secrets & config**: Generate three distinct `>= 32`-character random secrets for `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and `INTERNAL_SERVICE_SECRET` (placeholder values and duplicate secrets are rejected on startup when `NODE_ENV=production`), set `CLIENT_URL` to the exact HTTPS origin(s), and keep `DEMO_MODE=false`.
2. **HTTPS / TLS termination**: Refresh cookies use `HttpOnly; SameSite=Lax; Secure` whenever `NODE_ENV=production`, so serve behind HTTPS TLS termination (reverse proxy forwarding `X-Forwarded-For` and `X-Forwarded-Proto` with `TRUST_PROXY=1`).
3. **Persistent storage**: Use durable persistent storage for MongoDB (`MONGODB_URI`), `UPLOAD_DIR` (`backend/uploads`), and `REPORT_DIR` (`backend/generated_reports`) so invoice evidence and generated Passport PDFs survive service restarts.
   Database initialization can normalize existing activity identity fields and create indexes. Before production startup, take a restorable backup, review legacy invoice duplicates and the target database, and plan index creation with the database operator. Resolve conflicts before starting the service. Monitor startup and verify the resulting indexes and records.
4. **Bare-metal build & start**:
   ```bash
   # 1. Build frontend static bundle
   npm run build --prefix frontend

   # 2. Start Python FastAPI calculation service (from python-services/)
   APP_ENV=production uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log

   # 3. Start Node/Express backend API
   NODE_ENV=production node backend/src/server.js
   ```
  Serve `frontend/dist` behind your HTTPS reverse proxy (forwarding `/api/`, `/health` and `/ready` to Express). `GET /ready` returns HTTP `503` during shutdown or when the database is unavailable. With the backend and database ready it returns HTTP `200` and `ready: true`. Its `status` is `degraded` when Python is down and `ready` when Python is healthy. Monitor `python` or `status` separately when Python-dependent features are required.

## Methodology & Limitations

- **Formula**: `Emissions (kg CO₂e) = Activity Data (normalized) × Emission Factor`, linked to versioned factors with explicit validity windows (`validFrom`/`validTo`).
- **Factor status (`docs/FACTOR_AUDIT.md`)**: 3 of 11 seed factors are `VERIFIED` (`IN_GRID_ELECTRICITY_2026` at `0.675 kgCO2e/kWh` from CEA v22.0 FY 2025–26 weighted average; `IN_DIESEL_COMBUSTION_2026` `2.66155` and `IN_PETROL_COMBUSTION_2026` `2.35372` from UK DESNZ/DEFRA 2026 as UK secondary factors). The other 8 factors (`LPG`, `Natural gas`, `Virgin steel`, `Recycled steel`, `Plastic`, `Packaging`, `Aluminium`, `Copper`) remain `TODO_VERIFY` (**Unverified - source pending**), referring to unverified factor sources—not user activity entries.
- **Monthly reporting only**: Periods use `YYYY-MM`; intensity divides by reported monthly production or falls back to rated monthly capacity (explicitly labelled `assumed`).
- **Optimizer assumptions**: Defaults to `max_co2`, `48`-month payback cap, `10%` discount rate, `7`-year horizon, and illustrative defaults in `seed/measures.json` (most measure triples carry `TODO_VERIFY`). All figures are estimates, not financial or audit commitments.

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| Windows `python` opens Microsoft Store | Windows App Execution Alias intercepts `python`. Use `py -3` or `.venv\Scripts\python.exe`. |
| `403 invalid internal service secret` | `INTERNAL_SERVICE_SECRET` differs between `backend` and `python-services` or uses a mismatched placeholder. Set the exact same secret in both terminals (or run `.\start-dev.ps1`). |
| `EADDRINUSE` / port already in use | Another process is listening on `5000`, `8000`, or `5173`. Stop the old services first: run `Get-NetTCPConnection -LocalPort 5000,8000,5173 -State Listen | Select-Object LocalPort, OwningProcess` in PowerShell, then `Stop-Process -Id <PID>`. |
| `"Calculating projection..."` / `503` | Python FastAPI service on `:8000` is unreachable. Start Terminal 1 (`uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log`) and check `/api/v1/health`, then click **Retry**. |
| App opens on an empty month | Selected month has no calculated activity. Pick a populated period (such as `2026-11`, `2026-10`, or `2026-09`) from the top-bar selector. |

## Roadmap (Planned)

- Replace the 8 `TODO_VERIFY` material/fuel factors and `seed/measures.json` `TODO_VERIFY` triples with verified India-specific primary sources.
- Optional native OCR pipeline (`pytesseract` + `pdf2image`) packaging for scanned/rasterized invoices without an LLM key.
- Multi-plant role management and external accounting/ERP connectors.

## Contributing

1. Create a feature branch from `main`.
2. Make focused changes and add tests for any modified behaviour.
3. Run `npm run verify` from the repository root and confirm it exits `0` before opening a pull request.

## Team

`<team name and members>`
