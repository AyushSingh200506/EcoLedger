# EcoLedger — AI Carbon Accounting & Reduction Platform for Manufacturing MSMEs

EcoLedger helps small and medium manufacturing enterprises measure Scope 1, 2, and 3 greenhouse gas emissions from electricity bills, fuel receipts, and raw material purchase invoices, identify hotspots, simulate reductions, optimize decarbonization investments within a budget, and export buyer-ready PDF carbon footprint reports.

## Architecture
- **`frontend/`**: React + Vite + Tailwind CSS + Recharts
- **`backend/`**: Node.js + Express + Mongoose (MongoDB Atlas or automatic local `mongodb-memory-server`) + PDFKit
- **`python-services/`**: FastAPI + Pydantic + `pdfplumber` / `pypdf` + Carbon Engine + Balanced Scoring & 0/1 Knapsack Optimizer
- **`seed/`**: Reference emission factors (`emission-factors.json`) + sample PDF invoice generator (`sample_invoices/`)

## Quick Start (Windows)

### 1. Start all services
Run `.\start-dev.ps1` from the project root, or start each terminal manually:

- **Python FastAPI (`:8000`)**:
  ```powershell
  cd python-services
  .\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
  ```
- **Express Backend (`:5000`)**:
  ```powershell
  cd backend
  npm run dev
  ```
- **React Frontend (`:5173`)**:
  ```powershell
  cd frontend
  npm run dev
  ```

### 2. Live Hackathon Demo
1. Open `http://localhost:5173` and click **Try Demo Company** (`ABC Manufacturing Pvt. Ltd.` / `owner@abcmanufacturing.com`).
2. Explore the **Dashboard** (Scope 1/2/3 breakdown, monthly trends, carbon intensity, top hotspots).
3. Go to **Activity Records → Upload Bill / Invoice** and upload any PDF from `seed/sample_invoices/` to demonstrate OCR extraction + human verification + automatic carbon recalculation.
4. Open **Recommendations** and test the **Capital Budget Optimizer (0/1 Knapsack)** (e.g., enter `₹100,000`).
5. Adjust sliders in the **What-if Simulator** to show projected CO₂e and INR cost savings.
6. Go to **Reports** and click **Generate Report** → **Download PDF**.
