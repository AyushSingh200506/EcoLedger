# EcoLedger System Architecture

```
React (Vite + Tailwind + Recharts)  [:5173]
          │  /api/v1/* (JWT + RBAC)
          ▼
Node.js + Express REST API          [:5000]
   ├── MongoDB (Atlas or In-Memory fallback)
   ├── Local / S3-compatible file storage (uploads/, generated_reports/)
   └── Internal HTTP bridge (X-Internal-Secret)
          │  /internal/*
          ▼
Python FastAPI Services             [:8000]
   ├── OCR & PDF Text Extraction (pdfplumber, pypdf, optional image OCR)
   ├── AI Structuring (Gemini / OpenAI + deterministic MSME invoice parser)
   ├── Carbon Calculation Engine (unit normalization, Scope 1/2/3, intensity)
   └── Recommendation Scoring (0.40F + 0.40C + 0.20I) & 0/1 Knapsack Optimizer
```
