# EcoLedger Carbon Calculation Methodology

## 1. Formula
All activity-based emissions follow the GHG Protocol Corporate Standard:

```
E = AD × EF
```

Where:
- `E` = Emissions in `kg CO₂e`
- `AD` = Activity Data normalized to the emission factor's expected unit
- `EF` = Versioned Emission Factor (`kg CO₂e / unit`)

## 2. Scope Classification (Manufacturing MSMEs)
- **Scope 1 (Direct Combustion)**: Stationary diesel generators, industrial LPG/natural gas, and company-owned petrol vehicles.
- **Scope 2 (Purchased Electricity)**: Grid electricity consumption using location-based national grid factors (`0.675 kgCO₂e/kWh` weighted average from CEA CO2 Baseline Database v22.0, FY 2025-26).
- **Scope 3 (Purchased Goods — Category 1)**: Virgin steel, recycled steel, plastics, aluminum, copper, and packaging materials. Marked explicitly as `estimated` / `TODO_VERIFY` when secondary or unverified factors are used.

## 3. Carbon Intensity
```
Carbon Intensity = Total Emissions (kg CO₂e) / Units Produced
```
Updating monthly production units recalculates carbon intensity immediately without modifying underlying emission calculations.

## 4. Data Integrity Rules
1. Negative quantities and incompatible units (e.g., `litre` for `electricity`) are rejected.
2. Activities without a matching emission factor are flagged `incomplete_missing_factor` rather than silently treated as `0`.
3. Historical calculations store an immutable snapshot of the emission factor version used (`emissionFactor.version`).
4. AI-extracted invoice data always requires explicit human verification (`PATCH /api/v1/documents/:id/confirm`) before entering the ledger.
