# EcoLedger — AI Carbon Accounting & Reduction Platform for Manufacturing MSMEs

EcoLedger helps small and medium manufacturing enterprises measure Scope 1, 2, and 3 greenhouse gas emissions from electricity bills, fuel receipts, and raw material purchase invoices, identify hotspots, simulate reductions, optimize decarbonization investments within a budget, and export buyer-ready PDF carbon footprint reports.

## Architecture
- **`frontend/`**: React + Vite + Tailwind CSS + Recharts
- **`backend/`**: Node.js + Express + custom local JSON store (`backend/src/config/localModel.js`, persisted to `backend/data/ecoledger-db.json`) by default; Mongoose connects to MongoDB / Atlas only when `MONGODB_URI` is set + PDFKit (`Supplier Carbon Passport`)
- **`python-services/`**: FastAPI + Pydantic + `pdfplumber` / `pypdf` + Carbon Engine + Balanced Scoring, Monte Carlo Uncertainty (`uncertainty.py`), & Exact Subset / DP Portfolio Optimizer
- **`seed/`**: Reference emission factors (`emission-factors.json`), decarbonization measure library (`measures.json`), + sample PDF invoice generator (`sample_invoices/`)

## Quick Start (Windows)

### 1. Start all services
Run `.\start-dev.ps1` from the project root. It loads or generates shared development secrets in `backend/.dev-secrets.json` (gitignored), passes the same `INTERNAL_SERVICE_SECRET` to both Python FastAPI and Express, sets `DEMO_MODE=true`, and starts all three services on the ports below.

Or start each terminal manually (ensure `INTERNAL_SERVICE_SECRET` matches across Python and Express, or let `backend` reuse `backend/.dev-secrets.json`):

- **Python FastAPI (`http://127.0.0.1:8000`)**:
  ```powershell
  cd python-services
  $env:APP_ENV='development'
  $env:INTERNAL_SERVICE_SECRET='replace-with-shared-dev-secret-min-32-chars'
  python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
  ```
- **Express Backend (`http://localhost:5000`)** (loads `backend/.env`; demo mode is ON by default in non-production unless `DEMO_MODE=false`, and OFF in production unless `DEMO_MODE=true`):
  ```powershell
  cd backend
  $env:NODE_ENV='development'
  $env:INTERNAL_SERVICE_SECRET='replace-with-shared-dev-secret-min-32-chars'
  npm run dev
  ```
- **React Frontend (`http://localhost:5173`, proxies `/api` to `:5000`)**:
  ```powershell
  cd frontend
  npm run dev
  ```

### 2. Live Hackathon Demo
1. Open `http://localhost:5173` (demo mode is on by default in development) and click **Try Demo Company** — or sign in directly with `owner@abcmanufacturing.com` / `Demo@1234`. In production (`NODE_ENV=production`), demo mode is off by default (`POST /api/v1/auth/demo` returns `404` unless `DEMO_MODE=true`, which logs a warning).
2. Explore the **Dashboard** (Scope 1/2/3 breakdown, monthly trends, carbon intensity, top hotspots). September and October 2026 are complete; **November 2026** starts with plastic (500 kg → 1,550 kg CO₂e) and packaging (250 kg → 235 kg CO₂e) for a baseline total of **1,785 kg CO₂e**.
3. Go to **Activity Records → Upload Bill / Invoice** and upload and confirm all three PDFs from `seed/sample_invoices/` (`electricity_bill_nov2026.pdf`: 5,200 kWh → 3,510 kg CO₂e at CEA v22.0 `0.675`; `diesel_invoice_nov2026.pdf`: 200 L → 532.31 kg CO₂e at UK DESNZ/DEFRA 2026 `2.66155`; `steel_invoice_nov2026.pdf`: 1,500 kg → 2,775 kg CO₂e) — together adding **6,817.31 kg CO₂e** to the 1,785 kg baseline for a completed November 2026 total of **8,602.31 kg CO₂e**.
4. Open **Recommendations**, click **Re-evaluate for 2026-11** to score actions against the completed November inventory, and test the **Capital Budget Optimizer (0/1 Knapsack)** (e.g., enter `₹100,000`).
5. Adjust sliders in the **What-if Simulator** to show projected CO₂e and INR cost savings.
6. Go to **Reports** and click **Generate Report** → **Download PDF** (or create a revocable 30-day `/passport/:token` buyer share link).

## Known Limitations
- **Single-node JSON store is for demo only**: Without `MONGODB_URI`, data is stored in a single-node JSON file via `backend/src/config/localModel.js` (`backend/data/ecoledger-db.json`), which does not provide concurrent multi-process locking or distributed durability. Configure `MONGODB_URI` for production MongoDB deployments.
- **OCR for scanned files requires optional libraries**: Digital PDFs are parsed directly via `pdfplumber`/`pypdf`, whereas scanned images or rasterized PDFs require optional native OCR dependencies (`pytesseract` + Tesseract binary, `pdf2image`/`pypdfium2`) or an optional external LLM key (`GEMINI_API_KEY`).
- **Illustrative / unverified factors and roadmap assumptions**: Several Scope 3 material factors (`TODO_VERIFY`) and decarbonization measure triples (`seed/measures.json`) remain illustrative or secondary estimates until replaced with verified primary supplier data and vendor quotes.
- **No third-party verification**: Generated **Supplier Carbon Passport** PDFs and `/passport/:token` buyer views are self-reported estimates and are not audited, assured, or third-party verified.
