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
- **Scope 3 (Purchased Goods — Category 1)**: Steel, plastics, aluminum, copper, and packaging materials. Marked explicitly as `estimated` / `TODO_VERIFY` when secondary or unverified factors are used.

## 3. CO₂ vs. CO₂e Basis & Geographic Applicability
1. **CEA Grid Electricity (`CO₂` vs `CO₂e`)**: CEA CO2 Baseline Database v22.0 publishes $\text{CO}_2$-only grid intensities (`0.675 tCO₂/MWh` = `0.675 kgCO₂/kWh`) for FY 2025–26 (April 2025 – March 2026). EcoLedger stores this factor under `kgCO2e/kWh` across reporting year `2026` without inventing unverified thermal $\text{CH}_4/\text{N}_2\text{O}$ adders.
2. **Geographic Proxy Selection & Warnings**: Both the Python and Node engines rank candidate active factors case-insensitively as `exact organization country (2) > Global (1) > other (0)`, breaking exact ties deterministically by `reportingYear`, `version`, and `code` (emitting an ambiguity warning when multiple active factors tie). When an `electricity` or `fuel` factor's region differs from the organization's country and is not `Global`, a geographic proxy warning (`factor geography differs from reporting region`) is attached and surfaced across the Dashboard, Passport UI, and Passport PDF.
3. **Liquid Fuels & Indian E20 Petrol**: `IN_DIESEL_COMBUSTION_2026` (`2.66155 kgCO₂e/litre`) and `IN_PETROL_COMBUSTION_2026` (`2.35372 kgCO₂e/litre`) are UK DESNZ 2026 factors for **100% mineral** fuel (`region: "UK"`). Applied to Indian MSMEs, petrol (`2.35372`) represents a conservative upper bound relative to India's E20 (20% biogenic ethanol) blend; no unsupported E20 factor is invented until an authoritative India-specific dataset is verified.
4. **Placeholder Scope 3 Benchmarks (`TODO_VERIFY`)**: `MAT_STEEL_VIRGIN_2026` (`1.85 kgCO₂e/kg`, global all-route crude steel placeholder vs higher BF-BOF `~2.32–2.34`) and `MAT_ALUMINUM_2026` (`8.24 kgCO₂e/kg`, ICE v2.0 general blended mix $\text{CO}_2$-only placeholder vs higher IAI primary aluminium `~14.3–14.8 kgCO₂e/kg`) remain `TODO_VERIFY` and visibly flagged.

## 4. Carbon Intensity
```
Carbon Intensity = Total Emissions (kg CO₂e) / Units Produced
```
Updating monthly production units recalculates carbon intensity immediately without modifying underlying emission calculations.

## 5. Data Integrity Rules
1. Negative quantities and incompatible units (e.g., `litre` for `electricity`) are rejected; unit aliases (`litres`, `L`, `tonnes`, `mt`, `scm`) are normalized identically across Node and Python.
2. Activities without a matching emission factor are flagged `incomplete_missing_factor` rather than silently treated as `0`.
3. Historical calculations store an immutable snapshot of the emission factor version used (`emissionFactor.version`); editing a single activity recalculates only that activity without overwriting unrelated historical records' factor snapshots.
4. AI-extracted invoice data always requires explicit human verification (`PATCH /api/v1/documents/:id/confirm`) before entering the ledger.
