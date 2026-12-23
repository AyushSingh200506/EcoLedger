# EcoLedger Manual Demo & UI Verification Checklist

Run the full stack locally with `.\start-dev.ps1` (sets `DEMO_MODE=true` and `APP_ENV=development`), then open `http://localhost:5173`.

## 1. Demo Login & Baseline Inventory
- [ ] Click **Try Demo Company** on `/login` (`owner@abcmanufacturing.com` / `ABC Manufacturing Pvt. Ltd.`).
- [ ] Confirm `/dashboard` loads without console errors and displays **November 2026** baseline emissions of **1,785 kg CO₂e** (plastic `1,550 kg` + packaging `235 kg`).
- [ ] Switch period to **2026-10** and verify complete historical totals and carbon intensity basis label (`actual production` vs `based on rated capacity (assumed)`).

## 2. Invoice Upload, Extraction & Verification
- [ ] Navigate to **Activity Records → Upload Bill / Invoice** and upload, process, and confirm the three PDFs from `seed/sample_invoices/`:
  - `electricity_bill_nov2026.pdf` (5,200 kWh → `3,510 kg CO₂e` at CEA v22.0 `0.675`)
  - `diesel_invoice_nov2026.pdf` (200 L → `532.31 kg CO₂e` at UK DESNZ/DEFRA 2026 `2.66155`)
  - `steel_invoice_nov2026.pdf` (1,500 kg → `2,775 kg CO₂e` at `1.85`)
- [ ] Confirm **November 2026** baseline starts at **1,785 kg CO₂e**, the three sample invoices add **6,817.31 kg CO₂e** (`3,510` electricity + `532.31` diesel + `2,775` steel), and the November 2026 total becomes **8,602.31 kg CO₂e**.
- [ ] Re-upload `diesel_invoice_nov2026.pdf` and verify duplicate detection warns `isDuplicate` and blocks accidental confirmation (`409`).

## 3. Data Quality & Rejected-Record Banners
- [ ] Attempt to add a fuel (`diesel`) entry with unit `kWh` → verify API returns `400` with incompatible-unit message.
- [ ] When any rejected or missing-factor calculation exists for a period, verify the amber excluded-records banner renders on both **Dashboard** and **Activities**.

## 4. Portfolio Optimizer, Frontier & Uncertainty
- [ ] Open **Recommendations**, inspect likely values with `(P10 to P90)` ranges, amber **Assumptions not yet verified** chips, and **Show assumptions** expanders.
- [ ] Move the **Capital Budget** slider and switch between **Maximize CO₂** and **Maximize NPV**; verify the selected portfolio table, summary metrics, and Recharts Pareto frontier marker update live without errors.

## 5. Supplier Carbon Passport PDF & Share Link
- [ ] Open **Reports**, select `2026-11`, verify live **Passport Preview** matches summary figures, click **Generate Report**, and click **Download PDF**.
- [ ] Open the downloaded `Supplier-Carbon-Passport-2026-11.pdf` and confirm:
  - `'Self-reported estimate. Not third-party verified.'` notice in header and footer (`Page n of m`).
  - Factor source names and versions in the activity ledger (`*` marks `TODO_VERIFY` / estimated factors).
  - Roadmap P10–P90 ranges and `'Roadmap figures are estimates with ranges; they are not commitments.'`.
- [ ] Click **Create 30-day Buyer Share Link**, open `/passport/:token` in a clean/incognito tab, verify read-only single-period summary renders, then click **Revoke** and verify reopening `/passport/:token` shows revoked/unavailable.
