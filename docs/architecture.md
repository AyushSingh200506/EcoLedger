# EcoLedger System Architecture

```
React (Vite + Tailwind + Recharts)  [:5173]
          │  /api/v1/* (JWT + RBAC + Rate Limit)
          ▼
Node.js + Express REST API          [:5000]
   ├── Local JSON Store (`backend/src/config/localModel.js`) by default;
   │   Mongoose connects to MongoDB / Atlas only when `MONGODB_URI` is set
   ├── Local file storage (uploads/ with random names, generated_reports/)
   └── Internal HTTP bridge (X-Internal-Secret)
          │  /internal/*
          ▼
Python FastAPI Services             [:8000]
   ├── OCR & PDF Text Extraction (pdfplumber, pypdf, optional image OCR)
   ├── AI Structuring (Gemini with header auth + deterministic MSME invoice parser)
   ├── Carbon Calculation Engine (unit normalization, factor validity, Scope 1/2/3, intensity)
   └── Recommendation Scoring, Monte Carlo Uncertainty, Portfolio Optimizer & Pareto Frontier
```

## Known Limitations
- **Single-node JSON store is for demo only**: `localModel.js` is intended for local development and single-user demos; configure `MONGODB_URI` for production MongoDB deployments.
- **OCR for scanned files needs optional libraries**: Raster/scanned documents require optional OCR libraries or `GEMINI_API_KEY`.
- **Illustrative data**: Factors or measure parameters marked `TODO_VERIFY` are illustrative placeholders until verified.
- **No third-party verification**: Outputs are self-reported estimates, not certified or third-party audited inventories.
