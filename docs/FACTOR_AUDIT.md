# Emission Factor Source Audit

This table lists every emission factor in [`seed/emission-factors.json`](../seed/emission-factors.json). Only values matched directly to a primary source document read during implementation are marked `verified`; all other factors carry `verificationStatus: "TODO_VERIFY"` (`sourceStatus: "TODO_VERIFY"`, `dataQuality: "estimated"`) and are flagged as unverified across the dashboard API, Supplier Carbon Passport responses, and PDF rows.

| Code | Value | Unit | Source | URL | Edition / Reference | Verification Status |
| --- | ---: | --- | --- | --- | --- | --- |
| `IN_GRID_ELECTRICITY_2026` | `0.675` | `kgCO2e/kWh` | CEA CO2 Baseline Database v22.0, FY 2025-26, weighted average | https://cea.nic.in/api/cdm-report-version/view-pdf/en/82 | Version 22.0 (Aug 2026, FY 2025-26), Table S (p. 1) & Appendix C Table B (p. 28) | `verified` |
| `IN_DIESEL_COMBUSTION_2026` | `2.66155` | `kgCO2e/litre` | UK Government GHG Conversion Factors 2026 (DESNZ/DEFRA) — Diesel (100% mineral diesel) | https://www.gov.uk/government/publications/greenhouse-gas-reporting-conversion-factors-2026 | v1.2 (2026), ID `1_101_1012_8_1` | `verified` |
| `IN_PETROL_COMBUSTION_2026` | `2.35372` | `kgCO2e/litre` | UK Government GHG Conversion Factors 2026 (DESNZ/DEFRA) — Petrol (100% mineral petrol) | https://www.gov.uk/government/publications/greenhouse-gas-reporting-conversion-factors-2026 | v1.2 (2026), ID `1_101_1018_8_1` | `verified` |
| `IN_LPG_COMBUSTION_2026` | `2.98` | `kgCO2e/kg` | IPCC Guidelines for National GHG Inventories (Reference) | https://www.ipcc-nggip.iges.or.jp/ | Unverified reference (2026 placeholder) | `TODO_VERIFY` |
| `IN_NATURAL_GAS_2026` | `2.02` | `kgCO2e/m3` | IPCC / DEFRA Reference | https://www.ipcc-nggip.iges.or.jp/ | Unverified reference (2026 placeholder) | `TODO_VERIFY` |
| `MAT_STEEL_VIRGIN_2026` | `1.85` | `kgCO2e/kg` | World Steel Association / GHG Protocol Cat 1 (Reference) | https://worldsteel.org | Unverified reference (2026 placeholder) | `TODO_VERIFY` |
| `MAT_STEEL_RECYCLED_2026` | `0.65` | `kgCO2e/kg` | World Steel Association / GHG Protocol Cat 1 (Reference) | https://worldsteel.org | Unverified reference (2026 placeholder) | `TODO_VERIFY` |
| `MAT_PLASTIC_AVG_2026` | `3.1` | `kgCO2e/kg` | DEFRA / EcoInvent Industry Average (Reference) | https://ghgprotocol.org | Unverified reference (2026 placeholder) | `TODO_VERIFY` |
| `MAT_PACKAGING_2026` | `0.94` | `kgCO2e/kg` | UK DEFRA Material Use Factors (Reference) | https://ghgprotocol.org | Unverified reference (2026 placeholder) | `TODO_VERIFY` |
| `MAT_ALUMINUM_2026` | `8.24` | `kgCO2e/kg` | International Aluminium Institute (Reference) | https://international-aluminium.org | Unverified reference (2026 placeholder) | `TODO_VERIFY` |
| `MAT_COPPER_2026` | `3.81` | `kgCO2e/kg` | International Copper Association (Reference) | https://copperalliance.org | Unverified reference (2026 placeholder) | `TODO_VERIFY` |

## Factors Marked `TODO_VERIFY` (8 of 11)
- `IN_LPG_COMBUSTION_2026` (`2.98 kgCO2e/kg`)
- `IN_NATURAL_GAS_2026` (`2.02 kgCO2e/m3`)
- `MAT_STEEL_VIRGIN_2026` (`1.85 kgCO2e/kg`)
- `MAT_STEEL_RECYCLED_2026` (`0.65 kgCO2e/kg`)
- `MAT_PLASTIC_AVG_2026` (`3.10 kgCO2e/kg`)
- `MAT_PACKAGING_2026` (`0.94 kgCO2e/kg`)
- `MAT_ALUMINUM_2026` (`8.24 kgCO2e/kg`)
- `MAT_COPPER_2026` (`3.81 kgCO2e/kg`)
