"""Unit and integration tests for EcoLedger Python calculation, extraction, and optimization engines."""

import asyncio
import json
import random
from unittest.mock import AsyncMock, MagicMock, patch
import pytest

from app.carbon.aggregator import aggregate_emissions
from app.carbon.calculator import (
    ActivityInput,
    EmissionFactorInput,
    calculate_single_activity,
    select_emission_factor,
)
from app.extraction.structurer import (
    _call_gemini,
    deterministic_parse_invoice,
    structure_invoice,
)
from app.recommendations.defaults import ILLUSTRATIVE_DEFAULTS, RecommendationFactors
from app.recommendations.measures import (
    MeasureDefinition,
    load_measure_library,
    validate_measure_entries,
)
from app.recommendations.optimizer import (
    OptimizableAction,
    WhatIfInput,
    build_pareto_frontier,
    optimize_portfolio,
    optimize_within_budget,
    simulate_what_if,
)
from app.recommendations.rules import generate_candidates, generate_candidates_with_meta
from app.recommendations.scoring import score_recommendations
from app.recommendations.uncertainty import (
    RangeTriple,
    UNCERTAINTY_DISCLOSURE,
    simulate_measure_uncertainty,
)


SAMPLE_FACTORS = [
    EmissionFactorInput(
        factorId="f1",
        code="IN_GRID_2026",
        activityType="electricity",
        subType="grid",
        name="Indian National Grid Electricity",
        region="India",
        value=0.716,
        unit="kgCO2e/kWh",
        expectedActivityUnit="kWh",
        scope=2,
        version=1,
    ),
    EmissionFactorInput(
        factorId="f2",
        code="IN_DIESEL_2026",
        activityType="fuel",
        subType="diesel",
        name="Diesel",
        region="India",
        value=2.68,
        unit="kgCO2e/litre",
        expectedActivityUnit="litre",
        scope=1,
        version=1,
    ),
    EmissionFactorInput(
        factorId="f3",
        code="MAT_STEEL_2026",
        activityType="purchased_material",
        subType="steel",
        name="Virgin Steel",
        region="Global",
        value=1.85,
        unit="kgCO2e/kg",
        expectedActivityUnit="kg",
        scope=3,
        dataQuality="estimated",
        version=1,
    ),
]


def test_scope_1_2_3_calculations_and_intensity():
    activities = [
        ActivityInput(activityId="a1", activityType="electricity", subType="grid", quantity=5000, unit="kWh", reportingPeriod="2026-11"),
        ActivityInput(activityId="a2", activityType="fuel", fuelType="diesel", quantity=500, unit="litre", reportingPeriod="2026-11"),
        ActivityInput(activityId="a3", activityType="purchased_material", materialType="steel", quantity=2000, unit="kg", reportingPeriod="2026-11"),
    ]
    results = [calculate_single_activity(a, SAMPLE_FACTORS) for a in activities]
    assert results[0].scope == 2 and results[0].emissionsValue == pytest.approx(3580.0)
    assert results[1].scope == 1 and results[1].emissionsValue == pytest.approx(1340.0)
    assert results[2].scope == 3 and results[2].emissionsValue == pytest.approx(3700.0)
    assert results[2].dataQuality == "estimated"

    summary = aggregate_emissions(activities, results, units_produced=5000)
    assert summary.totalKg == pytest.approx(8620.0)
    assert summary.carbonIntensityKgPerUnit == pytest.approx(1.724)

    # Reconciliation: changing production quantity updates CI without changing total emissions
    summary_reconciled = aggregate_emissions(activities, results, units_produced=10000)
    assert summary_reconciled.totalKg == pytest.approx(8620.0)
    assert summary_reconciled.carbonIntensityKgPerUnit == pytest.approx(0.862)


def test_unit_conversion_tonnes_to_kg():
    act = ActivityInput(
        activityId="a_ton",
        activityType="purchased_material",
        materialType="steel",
        quantity=2,
        unit="tonne",
        reportingPeriod="2026-11",
    )
    res = calculate_single_activity(act, SAMPLE_FACTORS)
    assert res.status == "calculated"
    assert res.normalizedQuantity == 2000.0
    assert res.emissionsValue == pytest.approx(3700.0)


def test_reject_negative_and_incompatible_units():
    neg = ActivityInput(activityId="neg", activityType="electricity", quantity=-100, unit="kWh", reportingPeriod="2026-11")
    res_neg = calculate_single_activity(neg, SAMPLE_FACTORS)
    assert res_neg.status == "rejected_invalid_input"

    bad_unit = ActivityInput(activityId="bad", activityType="electricity", quantity=100, unit="litre", reportingPeriod="2026-11")
    res_bad = calculate_single_activity(bad_unit, SAMPLE_FACTORS)
    assert res_bad.status == "rejected_invalid_input"


def test_missing_factor_marked_incomplete_not_zero():
    act = ActivityInput(
        activityId="unk",
        activityType="purchased_material",
        materialType="titanium",
        quantity=100,
        unit="kg",
        reportingPeriod="2026-11",
    )
    res = calculate_single_activity(act, SAMPLE_FACTORS)
    assert res.status == "incomplete_missing_factor"
    assert res.emissionsValue == 0.0


def test_deterministic_invoice_parser():
    diesel_bill = """
    HPCL Industrial Fuel Depot
    Invoice Number: INV-1024
    Date: 15 November 2026
    Product: Diesel (HSD)
    Quantity: 200 Litres
    Total Amount: Rs. 18,000
    """
    parsed = deterministic_parse_invoice(diesel_bill)
    assert parsed.documentType == "fuel_invoice"
    assert parsed.fuelType == "diesel"
    assert parsed.quantity == 200.0
    assert parsed.unit == "litre"
    assert parsed.amount == 18000.0
    assert parsed.date == "2026-11-15"


def test_recommendation_scoring_and_knapsack_budget():
    cands = generate_candidates(
        monthly_electricity_kwh=5000,
        monthly_electricity_cost_inr=42000,
        monthly_diesel_litres=500,
        monthly_diesel_cost_inr=45000,
        monthly_steel_kg=2000,
        monthly_plastic_kg=500,
        total_monthly_emissions_kg=10170,
        units_produced_monthly=5000,
    )
    scored = score_recommendations(cands)
    assert len(scored) >= 5
    assert scored[0].priorityScore >= scored[-1].priorityScore

    actions = [
        OptimizableAction(id="1", title="LED", estimatedInvestment=40000, annualEmissionReduction=2800, annualCostSavings=32000),
        OptimizableAction(id="2", title="Machine Opt", estimatedInvestment=25000, annualEmissionReduction=2000, annualCostSavings=28000),
        OptimizableAction(id="3", title="Solar", estimatedInvestment=500000, annualEmissionReduction=7000, annualCostSavings=110000),
    ]
    opt = optimize_within_budget(actions, budget=100000)
    assert opt.totalInvestment == 65000.0
    assert opt.totalAnnualEmissionReductionKg == pytest.approx(4800.0)
    assert len(opt.selectedActions) == 2


def test_what_if_simulator():
    out = simulate_what_if(
        WhatIfInput(
            baselineScope1Kg=1340,
            baselineScope2Kg=3580,
            baselineScope3Kg=5250,
            monthlyElectricityKwh=5000,
            monthlyElectricityCostInr=42000,
            monthlyDieselLitres=500,
            monthlyDieselCostInr=45000,
            monthlyMaterialCostInr=180000,
            unitsProducedMonthly=5000,
            electricityReductionPct=10,
            dieselReductionPct=20,
            materialSubstitutionPct=30,
            solarGenerationKwh=1000,
        )
    )
    assert out.projectedTotalKg < out.baselineTotalKg
    assert out.monthlyCostSavingsInr > 0
    assert out.usedDefaults is True
    assert "gridKgPerKwh" in out.defaultsUsed


def test_changing_factors_changes_recommendations_and_what_if():
    base_factors = RecommendationFactors(
        gridKgPerKwh=0.675,
        dieselKgPerLitre=2.66155,
        steelVirginKgPerKg=1.85,
        steelRecycledKgPerKg=0.65,
        plasticKgPerKg=3.10,
    )
    high_factors = RecommendationFactors(
        gridKgPerKwh=0.95,
        dieselKgPerLitre=3.0,
        steelVirginKgPerKg=2.20,
        steelRecycledKgPerKg=0.65,
        plasticKgPerKg=3.50,
    )

    cands_base, used_def_base, defs_base = generate_candidates_with_meta(
        monthly_electricity_kwh=5000,
        monthly_electricity_cost_inr=42000,
        monthly_diesel_litres=500,
        monthly_diesel_cost_inr=45000,
        monthly_steel_kg=2000,
        monthly_plastic_kg=500,
        total_monthly_emissions_kg=10000,
        units_produced_monthly=5000,
        factors=base_factors,
    )
    assert used_def_base is False
    assert defs_base == []

    cands_high, used_def_high, _ = generate_candidates_with_meta(
        monthly_electricity_kwh=5000,
        monthly_electricity_cost_inr=42000,
        monthly_diesel_litres=500,
        monthly_diesel_cost_inr=45000,
        monthly_steel_kg=2000,
        monthly_plastic_kg=500,
        total_monthly_emissions_kg=10000,
        units_produced_monthly=5000,
        factors=high_factors,
    )
    assert used_def_high is False

    base_by_code = {c.code: c for c in cands_base}
    high_by_code = {c.code: c for c in cands_high}
    assert high_by_code["LED_RETROFIT"].annualEmissionReduction > base_by_code["LED_RETROFIT"].annualEmissionReduction
    assert high_by_code["DIESEL_GEN_REDUCTION"].annualEmissionReduction > base_by_code["DIESEL_GEN_REDUCTION"].annualEmissionReduction
    assert high_by_code["RECYCLED_STEEL_SOURCING"].annualEmissionReduction > base_by_code["RECYCLED_STEEL_SOURCING"].annualEmissionReduction
    assert "1.85 - 0.65 = 1.20" in base_by_code["RECYCLED_STEEL_SOURCING"].description
    assert "2.20 - 0.65 = 1.55" in high_by_code["RECYCLED_STEEL_SOURCING"].description

    # Omitting factors falls back to ILLUSTRATIVE_DEFAULTS and flags usedDefaults
    cands_default, used_def_default, defs_default = generate_candidates_with_meta(
        monthly_electricity_kwh=5000,
        monthly_electricity_cost_inr=42000,
        monthly_diesel_litres=500,
        monthly_diesel_cost_inr=45000,
        monthly_steel_kg=2000,
        monthly_plastic_kg=500,
        total_monthly_emissions_kg=10000,
        units_produced_monthly=5000,
    )
    assert len(score_recommendations(cands_default)) >= 5
    assert used_def_default is True
    assert set(defs_default) == set(ILLUSTRATIVE_DEFAULTS.keys())

    # Simulate what-if responds to factor changes and clears usedDefaults when provided
    sim_low = simulate_what_if(
        WhatIfInput(
            baselineScope1Kg=1340,
            baselineScope2Kg=3580,
            baselineScope3Kg=5250,
            solarGenerationKwh=1000,
            materialSubstitutionPct=30,
            factors=base_factors,
        )
    )
    sim_high = simulate_what_if(
        WhatIfInput(
            baselineScope1Kg=1340,
            baselineScope2Kg=3580,
            baselineScope3Kg=5250,
            solarGenerationKwh=1000,
            materialSubstitutionPct=30,
            factors=high_factors,
        )
    )
    assert sim_low.usedDefaults is False
    assert sim_low.defaultsUsed == []
    assert sim_high.projectedTotalKg < sim_low.projectedTotalKg


def test_period_validity_selection_and_fallback():
    factors = [
        EmissionFactorInput(
            factorId="f2025",
            code="IN_GRID",
            activityType="electricity",
            subType="grid",
            name="Indian Grid 2025",
            region="India",
            value=0.710,
            unit="kgCO2e/kWh",
            expectedActivityUnit="kWh",
            scope=2,
            dataQuality="activity_based",
            validFrom="2025-01-01T00:00:00Z",
            validTo="2025-12-31T23:59:59Z",
            reportingYear=2025,
            version=1,
        ),
        EmissionFactorInput(
            factorId="f2026",
            code="IN_GRID",
            activityType="electricity",
            subType="grid",
            name="Indian Grid 2026",
            region="India",
            value=0.675,
            unit="kgCO2e/kWh",
            expectedActivityUnit="kWh",
            scope=2,
            dataQuality="activity_based",
            validFrom="2026-01-01T00:00:00Z",
            validTo="2026-12-31T23:59:59Z",
            reportingYear=2026,
            version=2,
        ),
    ]

    act_2025 = ActivityInput(activityId="a25", activityType="electricity", subType="grid", quantity=1000, unit="kWh", reportingPeriod="2025-06")
    res_2025 = calculate_single_activity(act_2025, factors)
    assert res_2025.emissionFactor["version"] == 1
    assert res_2025.emissionsValue == pytest.approx(710.0)
    assert res_2025.dataQuality == "activity_based"
    assert res_2025.warning is None

    act_2026 = ActivityInput(activityId="a26", activityType="electricity", subType="grid", quantity=1000, unit="kWh", reportingPeriod="2026-11")
    res_2026 = calculate_single_activity(act_2026, factors)
    assert res_2026.emissionFactor["version"] == 2
    assert res_2026.emissionsValue == pytest.approx(675.0)
    assert res_2026.dataQuality == "activity_based"
    assert res_2026.warning is None

    # 2027-02 is not covered by either -> uses nearest earlier (2026 v2), marks estimated + warning
    act_2027 = ActivityInput(activityId="a27", activityType="electricity", subType="grid", quantity=1000, unit="kWh", reportingPeriod="2027-02")
    res_2027 = calculate_single_activity(act_2027, factors)
    assert res_2027.emissionFactor["version"] == 2
    assert res_2027.emissionsValue == pytest.approx(675.0)
    assert res_2027.dataQuality == "estimated"
    assert res_2027.warning == "factor year mismatch"


def _independent_bruteforce(actions, budget, mode, max_payback_months, discount_rate=0.10, horizon_years=7):
    annuity = (1.0 - (1.0 + discount_rate) ** (-horizon_years)) / discount_rate
    best_obj = None
    best_subset = []
    n = len(actions)
    for mask in range(1 << n):
        subset = [actions[i] for i in range(n) if mask & (1 << i)]
        ids = {a.id for a in subset}
        if any(ex in ids for a in subset for ex in a.excludes):
            continue
        capex = sum(a.estimatedInvestment for a in subset)
        if capex > budget + 1e-9:
            continue
        savings = sum(a.annualCostSavings for a in subset)
        if max_payback_months is not None and capex > 0:
            if savings <= 0 or (capex / savings) * 12.0 > max_payback_months + 1e-9:
                continue
        co2 = sum(a.annualEmissionReduction for a in subset)
        npv = savings * annuity - capex
        key = (round(npv, 7), round(co2, 7), -capex) if mode == "max_npv" else (round(co2, 7), round(npv, 7), -capex)
        if best_obj is None or key > best_obj:
            best_obj = key
            best_subset = subset
    return best_subset


def test_portfolio_a_vs_bc_payback_and_assumptions():
    actions = [
        OptimizableAction(id="A", title="Action A", estimatedInvestment=90000, annualEmissionReduction=2000, annualCostSavings=500),
        OptimizableAction(id="B", title="Action B", estimatedInvestment=45000, annualEmissionReduction=900, annualCostSavings=60000),
        OptimizableAction(id="C", title="Action C", estimatedInvestment=45000, annualEmissionReduction=900, annualCostSavings=60000),
    ]

    res_co2_uncapped = optimize_portfolio(actions, budget=90000, mode="max_co2", max_payback_months=None)
    assert res_co2_uncapped.exact is True
    assert res_co2_uncapped.selectedIds == ["A"]
    assert res_co2_uncapped.totalAnnualEmissionReductionKg == pytest.approx(2000.0)

    res_npv = optimize_portfolio(actions, budget=90000, mode="max_npv", max_payback_months=None)
    assert res_npv.exact is True
    assert set(res_npv.selectedIds) == {"B", "C"}
    assert res_npv.totalAnnualCostSavingsInr == pytest.approx(120000.0)
    assert res_npv.npv > 0

    # Default max_payback_months=48 rejects A (2,160 months payback) and returns assumptions
    res_co2_capped = optimize_portfolio(actions, budget=90000)
    assert set(res_co2_capped.selectedIds) == {"B", "C"}
    assert res_co2_capped.portfolioPaybackMonths == pytest.approx(9.0)
    assert res_co2_capped.assumptions.maxPaybackMonths == 48.0
    assert res_co2_capped.assumptions.discountRate == 0.10
    assert res_co2_capped.assumptions.horizonYears == 7
    assert res_co2_capped.assumptions.isDefaultAssumptions is True
    assert res_co2_capped.costPerTonneCo2 == pytest.approx(90000.0 / (1800.0 * 7 / 1000.0), rel=1e-3)


def test_portfolio_parity_with_bruteforce_300_random_cases():
    rng = random.Random(42)
    for _ in range(300):
        n = rng.randint(2, 8)
        actions = []
        for i in range(n):
            actions.append(
                OptimizableAction(
                    id=f"act_{i}",
                    title=f"Action {i}",
                    estimatedInvestment=float(rng.randint(5123, 85432)),
                    annualEmissionReduction=float(rng.randint(100, 5000)),
                    annualCostSavings=float(rng.randint(500, 45000)),
                )
            )
        budget = float(rng.randint(20000, 220000))
        pb_cap = rng.choice([None, 24.0, 48.0, 72.0])

        for mode in ("max_co2", "max_npv"):
            res = optimize_portfolio(actions, budget=budget, mode=mode, max_payback_months=pb_cap)
            bf = _independent_bruteforce(actions, budget=budget, mode=mode, max_payback_months=pb_cap)

            assert res.exact is True
            assert res.totalInvestment <= budget + 1e-6
            if pb_cap is not None and res.totalInvestment > 0:
                assert res.portfolioPaybackMonths is not None
                assert res.portfolioPaybackMonths <= pb_cap + 1e-6

            bf_co2 = sum(a.annualEmissionReduction for a in bf)
            bf_sav = sum(a.annualCostSavings for a in bf)
            bf_cap = sum(a.estimatedInvestment for a in bf)
            annuity = (1.0 - (1.0 + 0.10) ** (-7)) / 0.10
            bf_npv = bf_sav * annuity - bf_cap

            if mode == "max_co2":
                assert res.totalAnnualEmissionReductionKg == pytest.approx(bf_co2, abs=1e-2)
            else:
                assert res.npv == pytest.approx(bf_npv, abs=1.0)


def test_group_overlap_exclusions_frontier_and_dp_fallback():
    # Multiplicative overlap: 0.20 + 0.30 on 10,000 baseline -> 1 - (0.8 * 0.7) = 0.44 -> 4,400 kg
    grouped_actions = [
        OptimizableAction(
            id="g1",
            title="Load measure 1",
            estimatedInvestment=20000,
            annualEmissionReduction=2000,
            annualCostSavings=15000,
            group="electricity_load",
            reductionFraction=0.20,
        ),
        OptimizableAction(
            id="g2",
            title="Load measure 2",
            estimatedInvestment=25000,
            annualEmissionReduction=3000,
            annualCostSavings=20000,
            group="electricity_load",
            reductionFraction=0.30,
        ),
        OptimizableAction(
            id="g3",
            title="Exclusive alt",
            estimatedInvestment=15000,
            annualEmissionReduction=900,
            annualCostSavings=12000,
            excludes=["g1"],
        ),
    ]

    res = optimize_portfolio(grouped_actions, budget=45000, mode="max_co2", max_payback_months=48)
    assert set(res.selectedIds) == {"g1", "g2"}
    assert res.totalAnnualEmissionReductionKg == pytest.approx(4400.0)
    contrib_by_id = {c.id: c for c in res.selectedActions}
    # Removing g1 leaves g2 (3000), so marginal of g1 = 4400 - 3000 = 1400
    assert contrib_by_id["g1"].marginalCo2Kg == pytest.approx(1400.0)
    assert contrib_by_id["g2"].marginalCo2Kg == pytest.approx(2400.0)

    # Mutual exclusion prevents g1 and g3 from being selected together even with ample budget
    excl_res = optimize_portfolio([grouped_actions[0], grouped_actions[2]], budget=100000, mode="max_co2", max_payback_months=48)
    assert excl_res.selectedIds == ["g1"]

    # Frontier is non-decreasing in CO2 and <= 30 points
    frontier = build_pareto_frontier(grouped_actions, max_payback_months=48)
    assert frontier.exact is True
    assert 1 <= len(frontier.points) <= 30
    for idx in range(1, len(frontier.points)):
        assert frontier.points[idx].capex >= frontier.points[idx - 1].capex
        assert frontier.points[idx].co2Kg >= frontier.points[idx - 1].co2Kg

    # Above 16 actions triggers approximate DP with exact=False
    many = [
        OptimizableAction(
            id=f"m_{i}",
            title=f"Measure {i}",
            estimatedInvestment=10000 + i * 500,
            annualEmissionReduction=500 + i * 40,
            annualCostSavings=6000 + i * 300,
        )
        for i in range(18)
    ]
    dp_res = optimize_portfolio(many, budget=75000, mode="max_co2", max_payback_months=48)
    assert dp_res.exact is False
    assert dp_res.totalInvestment <= 75000.0


def test_what_if_scope3_steel_only_solar_kwh_and_assumptions():
    # 1. With no steel, Scope 3 substitution produces 0 cut and emits warning
    no_steel = simulate_what_if(
        WhatIfInput(
            baselineScope1Kg=0,
            baselineScope2Kg=0,
            baselineScope3Kg=10000,
            monthlySteelKg=0,
            monthlyMaterialCostInr=100000,
            materialSubstitutionPct=100,
        )
    )
    assert no_steel.projectedScope3Kg == pytest.approx(10000.0)
    assert "no steel purchases in this period" in no_steel.warnings
    assert no_steel.assumptions["materialCostSavingsFraction"] == pytest.approx(0.04)
    assert no_steel.assumptions["materialCostSavingsLabel"] == "ASSUMPTION"

    # 2. With 1,000 kg steel and 50% substitution -> 1000 * 0.5 * (1.85 - 0.65) = 600 kg reduction
    with_steel = simulate_what_if(
        WhatIfInput(
            baselineScope1Kg=0,
            baselineScope2Kg=3375,
            baselineScope3Kg=10000,
            monthlyElectricityKwh=5000,
            monthlySteelKg=1000,
            monthlyMaterialCostInr=100000,
            electricityReductionPct=20,
            solarGenerationKwh=2000,
            materialSubstitutionPct=50,
            materialCostSavingsFraction=0.10,
            factors=RecommendationFactors(
                gridKgPerKwh=0.675,
                steelVirginKgPerKg=1.85,
                steelRecycledKgPerKg=0.65,
            ),
        )
    )
    assert with_steel.projectedScope3Kg == pytest.approx(9400.0)
    assert with_steel.warnings == []
    # Scope 2: (1000 efficiency + 2000 solar) * 0.675 = 2025 saved -> 3375 - 2025 = 1350
    assert with_steel.projectedScope2Kg == pytest.approx(1350.0)
    assert with_steel.assumptions["materialCostSavingsFraction"] == pytest.approx(0.10)
    assert with_steel.assumptions["materialCostSavingsLabel"] == "CUSTOM"

    # 3. Solar exceeding remaining load is capped at remaining load
    capped_solar = simulate_what_if(
        WhatIfInput(
            baselineScope1Kg=0,
            baselineScope2Kg=3375,
            baselineScope3Kg=0,
            monthlyElectricityKwh=5000,
            electricityReductionPct=20,
            solarGenerationKwh=6000,
            factors=RecommendationFactors(gridKgPerKwh=0.675),
        )
    )
    assert capped_solar.projectedScope2Kg == pytest.approx(0.0)


def test_preventive_maintenance_no_floor_and_steel_savings_param():
    # Zero electricity & diesel -> preventive maintenance does NOT trigger
    zero_cands = generate_candidates(
        monthly_electricity_kwh=0,
        monthly_electricity_cost_inr=0,
        monthly_diesel_litres=0,
        monthly_diesel_cost_inr=0,
        monthly_steel_kg=1000,
        monthly_plastic_kg=0,
        total_monthly_emissions_kg=1850,
        units_produced_monthly=1000,
    )
    assert not any(c.code == "PREVENTIVE_MAINTENANCE" for c in zero_cands)

    # 200 kWh/mo (2,400 kWh/yr) -> 5% = 120 kWh/yr (no 1,800 kWh floor!)
    small_cands = generate_candidates(
        monthly_electricity_kwh=200,
        monthly_electricity_cost_inr=1680,
        monthly_diesel_litres=0,
        monthly_diesel_cost_inr=0,
        monthly_steel_kg=1000,
        monthly_plastic_kg=0,
        total_monthly_emissions_kg=1985,
        units_produced_monthly=1000,
        factors=RecommendationFactors(gridKgPerKwh=0.675, steelVirginKgPerKg=1.85, steelRecycledKgPerKg=0.65),
        steel_savings_per_kg_inr=5.0,
    )
    pm = next(c for c in small_cands if c.code == "PREVENTIVE_MAINTENANCE")
    assert pm.annualEmissionReduction == pytest.approx(120.0 * 0.675)

    steel_rec = next(c for c in small_cands if c.code == "RECYCLED_STEEL_SOURCING")
    # 1000*12*0.40 = 4800 kg switched * Rs 5.0/kg = 24,000
    assert steel_rec.annualCostSavings == pytest.approx(24000.0)


def test_strict_factor_matching_requires_subtype_for_fuel_and_material():
    fuel_no_sub = ActivityInput(
        activityId="f_nosub",
        activityType="fuel",
        quantity=100,
        unit="litre",
        reportingPeriod="2026-11",
    )
    assert select_emission_factor(fuel_no_sub, SAMPLE_FACTORS) is None
    res_fuel = calculate_single_activity(fuel_no_sub, SAMPLE_FACTORS)
    assert res_fuel.status == "incomplete_missing_factor"
    assert res_fuel.errorMessage == "sub-type required"

    mat_no_sub = ActivityInput(
        activityId="m_nosub",
        activityType="purchased_material",
        quantity=100,
        unit="kg",
        reportingPeriod="2026-11",
    )
    assert select_emission_factor(mat_no_sub, SAMPLE_FACTORS) is None
    res_mat = calculate_single_activity(mat_no_sub, SAMPLE_FACTORS)
    assert res_mat.status == "incomplete_missing_factor"
    assert res_mat.errorMessage == "sub-type required"

    # Electricity still defaults to 'grid'
    elec_no_sub = ActivityInput(
        activityId="e_nosub",
        activityType="electricity",
        quantity=100,
        unit="kWh",
        reportingPeriod="2026-11",
    )
    assert calculate_single_activity(elec_no_sub, SAMPLE_FACTORS).status == "calculated"


def test_invoice_parser_amounts_meter_readings_and_unknown_docs():
    # Total Amount Payable + Indian digit grouping + /-
    bill = """
    HPSEB INDUSTRIAL ELECTRICITY BILL
    Bill Date: 2026-11-30
    Units Consumed: 5200 kWh
    Total Amount Payable: Rs. 43,680
    """
    parsed = deterministic_parse_invoice(bill)
    assert parsed.amount == pytest.approx(43680.0)
    assert parsed.quantity == pytest.approx(5200.0)

    bill_lakh = "Net Amount: Rs. 1,23,456/-\nSteel Sheets\nQuantity: 100 kg"
    assert deterministic_parse_invoice(bill_lakh).amount == pytest.approx(123456.0)

    bill_amt = "Bill Amount: INR 98,765.50/-\nDiesel\nQuantity: 100 Litres"
    assert deterministic_parse_invoice(bill_amt).amount == pytest.approx(98765.5)

    # Meter reading mix-up fix: no "Units Consumed", only Previous & Current readings
    meter_only = """
    HPSEB Electricity Bill
    Meter Reading Previous: 142,100 kWh
    Meter Reading Current: 147,300 kWh
    Total Amount Payable: Rs. 43,680
    """
    parsed_meter = deterministic_parse_invoice(meter_only)
    assert parsed_meter.quantity == pytest.approx(5200.0)
    assert parsed_meter.unit == "kWh"
    assert parsed_meter.confidence < parsed.confidence
    assert any("Current minus Previous" in w for w in parsed_meter.warnings)

    # Unknown document does NOT default to steel
    unknown = deterministic_parse_invoice("Office stationery receipt for pens and folders\nAmount: Rs. 500")
    assert unknown.documentType == "other"
    assert unknown.materialType is None
    assert unknown.subType is None
    assert unknown.quantity is None
    assert unknown.confidence <= 0.3
    assert "Could not identify the document type; choose it manually" in unknown.warnings


def test_gemini_uses_header_and_validates_llm_output(monkeypatch):
    captured = {}

    async def fake_post_invalid(self, url, headers=None, json=None):
        captured["url"] = url
        captured["headers"] = headers
        resp = MagicMock()
        resp.status_code = 200
        resp.json.return_value = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {
                                "text": '{"documentType":"fuel_invoice","activityType":"fuel","category":"stationary_combustion","subType":"diesel","quantity":100,"unit":"gallons","confidence":0.95}'
                            }
                        ]
                    }
                }
            ]
        }
        return resp

    monkeypatch.setenv("GEMINI_API_KEY", "test_secret_key")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    with patch("httpx.AsyncClient.post", new=fake_post_invalid):
        res = asyncio.run(
            structure_invoice("HPCL Diesel Invoice\nQuantity: 200 Litres\nTotal Amount: Rs. 18,000")
        )

    assert "?key=" not in captured["url"]
    assert captured["headers"]["x-goog-api-key"] == "test_secret_key"
    # Invalid unit 'gallons' from LLM triggered fallback to deterministic parser
    assert res.extractionMethod == "deterministic_parser"
    assert res.unit == "litre"
    assert res.quantity == pytest.approx(200.0)


def test_measure_library_validation_and_assumptions_status():
    lib = load_measure_library()
    assert len(lib) == 7

    # Rejects entry with neither source nor TODO_VERIFY
    bad_empty = {
        "id": "BAD_1",
        "name": "Bad measure",
        "category": "energy_efficiency",
        "scope": 2,
        "feasibilityScore": 80,
        "trigger": {"metric": "monthly_electricity_kwh", "minThreshold": 100},
        "capex": {"low": 1000, "likely": 2000, "high": 3000, "source": ""},
        "annualSavingFraction": {"low": 0.05, "likely": 0.1, "high": 0.15, "source": "TODO_VERIFY"},
        "emissionReductionFraction": {"low": 0.05, "likely": 0.1, "high": 0.15, "source": "TODO_VERIFY"},
    }
    with pytest.raises(Exception):
        validate_measure_entries([bad_empty])

    bad_missing_key = {**bad_empty, "capex": {"low": 1000, "likely": 2000, "high": 3000}}
    with pytest.raises(Exception):
        validate_measure_entries([bad_missing_key])

    # Partly unverified vs all-sourced assumptionsStatus
    sourced_entry = {
        "id": "LED_RETROFIT",
        "name": "LED Test",
        "category": "energy_efficiency",
        "scope": 2,
        "group": "electricity_load",
        "feasibilityScore": 95,
        "trigger": {"metric": "monthly_electricity_kwh", "minThreshold": 100},
        "capex": {
            "low": 6,
            "likely": 8,
            "high": 11,
            "basis": "inr_per_monthly_kwh",
            "minInr": 35000,
            "roundTo": 100,
            "source": {"name": "BEE Case Study", "url": "https://beeindia.gov.in", "year": 2025},
        },
        "annualSavingFraction": {"low": 0.05, "likely": 0.075, "high": 0.11, "source": "TODO_VERIFY"},
        "emissionReductionFraction": {
            "low": 0.05,
            "likely": 0.075,
            "high": 0.11,
            "source": {"name": "BEE Case Study", "url": "https://beeindia.gov.in", "year": 2025},
        },
    }
    partly = validate_measure_entries([sourced_entry])
    cands_partly = generate_candidates(
        monthly_electricity_kwh=2000,
        monthly_electricity_cost_inr=16000,
        monthly_diesel_litres=0,
        monthly_diesel_cost_inr=0,
        monthly_steel_kg=0,
        monthly_plastic_kg=0,
        total_monthly_emissions_kg=1350,
        units_produced_monthly=2000,
        measures=partly,
    )
    assert cands_partly[0].assumptionsStatus == "partly_unverified"
    assert all(d.sourceDisplay.strip() != "" for d in cands_partly[0].assumptionDetails)

    all_sourced_entry = {
        **sourced_entry,
        "annualSavingFraction": {
            "low": 0.05,
            "likely": 0.075,
            "high": 0.11,
            "source": {"name": "BEE Case Study", "url": "https://beeindia.gov.in", "year": 2025},
        },
    }
    cands_sourced = generate_candidates(
        monthly_electricity_kwh=2000,
        monthly_electricity_cost_inr=16000,
        monthly_diesel_litres=0,
        monthly_diesel_cost_inr=0,
        monthly_steel_kg=0,
        monthly_plastic_kg=0,
        total_monthly_emissions_kg=1350,
        units_produced_monthly=2000,
        measures=validate_measure_entries([all_sourced_entry]),
    )
    assert cands_sourced[0].assumptionsStatus == "sourced"


def test_monte_carlo_determinism_percentiles_never_payback_and_portfolio_uncertainty():
    c = RangeTriple(low=40000, likely=50000, high=70000)
    s = RangeTriple(low=15000, likely=25000, high=35000)
    e = RangeTriple(low=1200, likely=2000, high=2800)

    mc1 = simulate_measure_uncertainty(c, s, e, payback_cap_months=48.0)
    mc2 = simulate_measure_uncertainty(c, s, e, payback_cap_months=48.0)
    assert mc1.draws == 2000
    assert mc1.model_dump() == mc2.model_dump()

    for metric in (mc1.ranges.capex, mc1.ranges.annualSaving, mc1.ranges.annualCo2):
        assert metric.p10 <= metric.p50 <= metric.p90

    pb = mc1.ranges.paybackMonths
    assert isinstance(pb.p10, float) and isinstance(pb.p50, float) and isinstance(pb.p90, float)
    assert pb.p10 <= pb.p50 <= pb.p90
    assert 0.0 <= mc1.probabilityPaybackUnderCap <= 1.0

    # Zero/negative savings draws yield 'never' payback and reduce probabilityPaybackUnderCap
    neg_saving = RangeTriple(low=-5000, likely=0, high=10000)
    mc_never = simulate_measure_uncertainty(c, neg_saving, e, payback_cap_months=48.0)
    assert mc_never.ranges.paybackMonths.p90 == "never"
    assert mc_never.probabilityPaybackUnderCap < 0.5

    # Portfolio optimizer keeps point estimates and attaches portfolio Monte Carlo + disclosure
    cands = generate_candidates(
        monthly_electricity_kwh=5000,
        monthly_electricity_cost_inr=42000,
        monthly_diesel_litres=500,
        monthly_diesel_cost_inr=45000,
        monthly_steel_kg=2000,
        monthly_plastic_kg=500,
        total_monthly_emissions_kg=10000,
        units_produced_monthly=5000,
    )
    actions = [
        OptimizableAction(
            id=cand.code,
            title=cand.title,
            estimatedInvestment=cand.estimatedInvestment,
            annualEmissionReduction=cand.annualEmissionReduction,
            annualCostSavings=cand.annualCostSavings,
            group=cand.group,
            reductionFraction=cand.reductionFraction,
            capexTriple=cand.triples["capex"],
            savingTriple=cand.triples["annualSaving"],
            co2Triple=cand.triples["annualCo2"],
        )
        for cand in cands
    ]
    port = optimize_portfolio(actions, budget=150000, mode="max_co2", max_payback_months=48)
    assert port.uncertaintyNote == UNCERTAINTY_DISCLOSURE
    assert port.uncertainty.disclosure == UNCERTAINTY_DISCLOSURE
    assert port.uncertainty.ranges.annualCo2.p10 <= port.uncertainty.ranges.annualCo2.p50 <= port.uncertainty.ranges.annualCo2.p90
    assert port.uncertainty.ranges.capex.p10 <= port.uncertainty.ranges.capex.p90


def test_internal_secret_fail_closed_and_hmac(monkeypatch):
    import httpx
    from app.main import app

    payload = {"activities": [], "emissionFactors": [], "region": "India", "unitsProduced": 0}

    async def _post(headers=None):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.post("/internal/carbon/calculate", json=payload, headers=headers)

    # Unset secret outside explicit APP_ENV=development fails closed with 503
    monkeypatch.delenv("INTERNAL_SERVICE_SECRET", raising=False)
    monkeypatch.delenv("APP_ENV", raising=False)
    assert asyncio.run(_post()).status_code == 503

    monkeypatch.setenv("APP_ENV", "production")
    assert asyncio.run(_post()).status_code == 503

    # Explicit APP_ENV=development allows local calls when secret is unset
    monkeypatch.setenv("APP_ENV", "development")
    assert asyncio.run(_post()).status_code == 200

    # Configured secret requires matching X-Internal-Secret header
    secret = "a" * 32
    monkeypatch.setenv("INTERNAL_SERVICE_SECRET", secret)
    assert asyncio.run(_post()).status_code == 403
    assert asyncio.run(_post(headers={"X-Internal-Secret": "wrong-secret"})).status_code == 403
    assert asyncio.run(_post(headers={"X-Internal-Secret": secret})).status_code == 200


def test_missing_measures_file_returns_503_and_warns_at_startup(monkeypatch, tmp_path, capsys):
    import httpx
    import app.recommendations.measures as measures_mod
    from app.main import app, lifespan

    missing_path = tmp_path / "does-not-exist" / "measures.json"
    monkeypatch.setattr(measures_mod, "DEFAULT_MEASURES_PATH", missing_path)
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.delenv("INTERNAL_SERVICE_SECRET", raising=False)

    async def _run():
        async with lifespan(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return await client.post(
                    "/internal/recommendations/score",
                    json={"monthlyElectricityKwh": 3000, "monthlyElectricityCostInr": 24000},
                )

    res = asyncio.run(_run())
    captured = capsys.readouterr()
    assert "[Startup Warning]" in captured.out
    assert "measures.json" in captured.out
    assert res.status_code == 503
    assert "measures.json" in res.json()["detail"]


def test_seed_factors_units_verified_flags_and_missing_not_zero():
    """Verify real seed factors: MWh/kL/tonne conversions, VERIFIED vs TODO_VERIFY flags, Scopes 1/2/3, and missing factors."""
    from pathlib import Path

    seed_path = Path(__file__).resolve().parents[2] / "seed" / "emission-factors.json"
    raw_factors = json.loads(seed_path.read_text(encoding="utf-8"))
    factors = [
        EmissionFactorInput(
            factorId=f["code"],
            code=f["code"],
            activityType=f["activityType"],
            subType=f["subType"],
            name=f["name"],
            region=f["region"],
            value=f["value"],
            unit=f["unit"],
            expectedActivityUnit=f["expectedActivityUnit"],
            scope=f["scope"],
            version=f.get("version", 1),
            sourceName=f["source"]["name"],
            sourceStatus=f.get("sourceStatus"),
            verificationStatus=f.get("sourceStatus"),
            reportingYear=f.get("reportingYear"),
            validFrom=f.get("validFrom"),
            validTo=f.get("validTo"),
        )
        for f in raw_factors
    ]

    activities = [
        ActivityInput(
            activityId="a-elec",
            activityType="electricity",
            subType="grid",
            quantity=2,
            unit="MWh",
            reportingPeriod="2026-10",
            region="India",
        ),
        ActivityInput(
            activityId="a-diesel",
            activityType="fuel",
            subType="diesel",
            quantity=0.5,
            unit="kL",
            reportingPeriod="2026-10",
            region="India",
        ),
        ActivityInput(
            activityId="a-plastic",
            activityType="purchased_material",
            subType="plastic",
            quantity=0.5,
            unit="tonne",
            reportingPeriod="2026-10",
            region="India",
        ),
        ActivityInput(
            activityId="a-missing",
            activityType="purchased_material",
            subType="titanium",
            quantity=100,
            unit="kg",
            reportingPeriod="2026-10",
            region="India",
        ),
    ]

    results = [calculate_single_activity(act, factors) for act in activities]
    by_id = {r.activityId: r for r in results}

    # 2 MWh = 2000 kWh * 0.675 = 1350.0 kgCO2e (verified)
    assert by_id["a-elec"].status == "calculated"
    assert by_id["a-elec"].scope == 2
    assert by_id["a-elec"].emissionsValue == 1350.0
    assert by_id["a-elec"].emissionFactor["verificationStatus"] == "verified"

    # 0.5 kL = 500 L * 2.66155 = 1330.775 (4 dp per activity; 1330.78 in aggregated summary)
    assert by_id["a-diesel"].status == "calculated"
    assert by_id["a-diesel"].scope == 1
    assert by_id["a-diesel"].emissionsValue == round(500 * 2.66155, 4)
    assert by_id["a-diesel"].emissionFactor["verificationStatus"] == "verified"

    # 0.5 tonne = 500 kg * 3.10 = 1550.0 kgCO2e (TODO_VERIFY)
    assert by_id["a-plastic"].status == "calculated"
    assert by_id["a-plastic"].scope == 3
    assert by_id["a-plastic"].emissionsValue == 1550.0
    assert by_id["a-plastic"].emissionFactor["verificationStatus"] == "TODO_VERIFY"

    # Missing factor must NOT silently resolve or return a calculated zero
    assert by_id["a-missing"].status == "incomplete_missing_factor"
    assert by_id["a-missing"].emissionsValue == 0.0

    summary = aggregate_emissions(activities, results)
    assert summary.scope1Kg == round(500 * 2.66155, 2)
    assert summary.scope2Kg == 1350.0
    assert summary.scope3Kg == 1550.0
    assert summary.incompleteCount == 1


def test_consistency_central_defaults_and_uk_secondary_selection():
    """Ensure Python fallback defaults match central seed and UK secondary fuel labels do not pose as India-specific."""
    from pathlib import Path

    seed_path = Path(__file__).resolve().parents[2] / "seed" / "emission-factors.json"
    raw_factors = json.loads(seed_path.read_text(encoding="utf-8"))
    by_code = {f["code"]: f for f in raw_factors}

    assert ILLUSTRATIVE_DEFAULTS["gridKgPerKwh"] == by_code["IN_GRID_ELECTRICITY_2026"]["value"]
    assert ILLUSTRATIVE_DEFAULTS["dieselKgPerLitre"] == by_code["IN_DIESEL_COMBUSTION_2026"]["value"]
    assert ILLUSTRATIVE_DEFAULTS["steelVirginKgPerKg"] == by_code["MAT_STEEL_VIRGIN_2026"]["value"]
    assert ILLUSTRATIVE_DEFAULTS["steelRecycledKgPerKg"] == by_code["MAT_STEEL_RECYCLED_2026"]["value"]
    assert ILLUSTRATIVE_DEFAULTS["plasticKgPerKg"] == by_code["MAT_PLASTIC_AVG_2026"]["value"]

    for uk_code in ("IN_DIESEL_COMBUSTION_2026", "IN_PETROL_COMBUSTION_2026"):
        assert by_code[uk_code]["region"] == "UK"
        assert "UK secondary factor" in by_code[uk_code]["source"]["name"]

    uk_diesel = EmissionFactorInput(
        factorId=by_code["IN_DIESEL_COMBUSTION_2026"]["code"],
        code=by_code["IN_DIESEL_COMBUSTION_2026"]["code"],
        activityType="fuel",
        subType="diesel",
        name=by_code["IN_DIESEL_COMBUSTION_2026"]["name"],
        region=by_code["IN_DIESEL_COMBUSTION_2026"]["region"],
        value=by_code["IN_DIESEL_COMBUSTION_2026"]["value"],
        unit=by_code["IN_DIESEL_COMBUSTION_2026"]["unit"],
        expectedActivityUnit="litre",
        scope=1,
        sourceName=by_code["IN_DIESEL_COMBUSTION_2026"]["source"]["name"],
        sourceStatus="verified",
        verificationStatus="verified",
        reportingYear=2026,
    )
    act = ActivityInput(
        activityId="diesel-1",
        activityType="fuel",
        subType="diesel",
        quantity=100,
        unit="litre",
        reportingPeriod="2026-10",
    )

    # Falls back cleanly to UK secondary factor when no India factor exists, preserving region='UK'
    res_uk = calculate_single_activity(act, [uk_diesel], region="India")
    assert res_uk.status == "calculated"
    assert res_uk.emissionFactor["region"] == "UK"

    # An explicit India-specific factor outranks UK secondary when both are present
    in_diesel = uk_diesel.model_copy(
        update={
            "factorId": "CUSTOM_IN_DIESEL",
            "code": "CUSTOM_IN_DIESEL",
            "region": "India",
            "value": 2.70,
        }
    )
    res_in = calculate_single_activity(act, [uk_diesel, in_diesel], region="India")
    assert res_in.emissionFactor["code"] == "CUSTOM_IN_DIESEL"
    assert res_in.emissionFactor["region"] == "India"


def test_todo_verify_factor_never_treated_as_verified():
    """Calculation engine must mark TODO_VERIFY factors as estimated/unverified even for Scope 1/2."""
    todo_scope1 = EmissionFactorInput(
        factorId="IN_LPG_COMBUSTION_2026",
        code="IN_LPG_COMBUSTION_2026",
        activityType="fuel",
        subType="lpg",
        name="LPG",
        region="India",
        value=2.98,
        unit="kgCO2e/kg",
        expectedActivityUnit="kg",
        scope=1,
        dataQuality="activity_based",  # default value if caller forgets to pass estimated
        sourceStatus="TODO_VERIFY",
        verificationStatus="TODO_VERIFY",
        reportingYear=2026,
    )
    act = ActivityInput(
        activityId="lpg-1",
        activityType="fuel",
        subType="lpg",
        quantity=50,
        unit="kg",
        reportingPeriod="2026-10",
    )
    res = calculate_single_activity(act, [todo_scope1], region="India")
    assert res.status == "calculated"
    assert res.dataQuality == "estimated"
    assert res.emissionFactor["verificationStatus"] == "TODO_VERIFY"
    assert res.emissionFactor["unverified"] is True


def test_lpg_and_natural_gas_extraction_units():
    """LPG and natural gas invoices extract kg and m3 cleanly even with shorthand quantity lines."""
    lpg_raw = """
    BharatGas Commercial LPG Invoice
    Invoice No: LPG-2026-091
    Date: 2026-10-14
    Supplied 190 kg LPG cylinders for industrial furnace
    Total Amount Payable: Rs. 17,100/-
    """
    lpg_parsed = deterministic_parse_invoice(lpg_raw)
    assert lpg_parsed.documentType == "fuel_invoice"
    assert lpg_parsed.activityType == "fuel"
    assert lpg_parsed.fuelType == "lpg"
    assert lpg_parsed.quantity == 190.0
    assert lpg_parsed.unit == "kg"
    assert lpg_parsed.amount == 17100.0
    assert lpg_parsed.invoiceNumber == "LPG-2026-091"

    ng_raw = """
    GAIL PNG Industrial Fuel Invoice
    Invoice No: PNG-2026-12
    Date: 2026-10-20
    Consumption: 350 Natural Gas
    Total Amount: Rs. 14,000
    """
    ng_parsed = deterministic_parse_invoice(ng_raw)
    assert ng_parsed.fuelType == "natural_gas"
    assert ng_parsed.unit == "m3"


def test_real_sample_pdfs_end_to_end_extraction_and_calculation():
    """Extract and calculate the three real sample PDFs using pdfplumber/pypdf and real seed factors."""
    from pathlib import Path
    from app.ocr.extractor import extract_text_from_bytes

    root = Path(__file__).resolve().parents[2]
    raw_factors = json.loads((root / "seed" / "emission-factors.json").read_text(encoding="utf-8"))
    factors = [
        EmissionFactorInput(
            factorId=f["code"],
            code=f["code"],
            activityType=f["activityType"],
            subType=f["subType"],
            name=f["name"],
            region=f["region"],
            value=f["value"],
            unit=f["unit"],
            expectedActivityUnit=f["expectedActivityUnit"],
            scope=f["scope"],
            version=f.get("version", 1),
            sourceName=f["source"]["name"],
            sourceStatus=f.get("sourceStatus"),
            verificationStatus=f.get("sourceStatus"),
            reportingYear=f.get("reportingYear"),
            validFrom=f.get("validFrom"),
            validTo=f.get("validTo"),
        )
        for f in raw_factors
    ]

    expected = {
        "electricity_bill_nov2026.pdf": ("electricity", "grid", 5200.0, "kWh", 3510.0),
        "diesel_invoice_nov2026.pdf": ("fuel", "diesel", 200.0, "litre", 532.31),
        "steel_invoice_nov2026.pdf": ("purchased_material", "steel", 1500.0, "kg", 2775.0),
    }

    total_added = 0.0
    for fname, (act_type, sub_type, exp_qty, exp_unit, exp_co2) in expected.items():
        pdf_bytes = (root / "seed" / "sample_invoices" / fname).read_bytes()
        text, engine, warn = extract_text_from_bytes(pdf_bytes, fname, "application/pdf")
        assert warn is None
        assert engine in {"pdfplumber", "pypdf"}
        parsed = deterministic_parse_invoice(text)
        assert parsed.activityType == act_type
        assert parsed.subType == sub_type
        assert parsed.quantity == exp_qty
        assert parsed.unit == exp_unit
        assert parsed.billingMonth == "2026-11"
        assert parsed.amount is not None and parsed.amount > 0

        calc = calculate_single_activity(
            ActivityInput(
                activityId=fname,
                activityType=parsed.activityType,
                subType=parsed.subType,
                fuelType=parsed.fuelType,
                materialType=parsed.materialType,
                quantity=parsed.quantity,
                unit=parsed.unit,
                reportingPeriod=parsed.billingMonth,
            ),
            factors,
            region="India",
        )
        assert calc.status == "calculated"
        assert calc.emissionsValue == exp_co2
        total_added += calc.emissionsValue

    assert round(total_added, 2) == 6817.31


def test_invoice_date_labels_formats_exclusions_and_missing_warning():
    """Verify Bill Date dd-Mon-yyyy, all supported formats/labels, Due Date/Billing Period exclusion, and missing-date warning."""
    # Exact bug case: Bill Date: 05-Apr-2026
    bill_text = """
    Maharashtra State Electricity Distribution Co.
    Bill Date: 05-Apr-2026
    Due Date: 20-Apr-2026
    Units Consumed: 1200 kWh
    Total Amount Payable: Rs. 10,800
    """
    parsed_bill = deterministic_parse_invoice(bill_text)
    assert parsed_bill.date == "2026-04-05"
    assert parsed_bill.billingMonth == "2026-04"

    # All required date formats and labels
    cases = [
        ("Invoice Date: 05-Apr-2026", "2026-04-05"),
        ("Bill Date: 5-Apr-2026", "2026-04-05"),
        ("Date of Issue: 05 Apr 2026", "2026-04-05"),
        ("Billing Date: 5 Apr 2026", "2026-04-05"),
        ("Date: April 5, 2026", "2026-04-05"),
        ("Invoice Date: 08 April 2026", "2026-04-08"),
        ("Date: 2026-04-05", "2026-04-05"),
        ("Bill Date: 05/04/2026", "2026-04-05"),
        ("Date of Issue: 05-04-2026", "2026-04-05"),
    ]
    for date_line, expected_iso in cases:
        sample = f"Electricity Utility\n{date_line}\nUnits Consumed: 500 kWh\nTotal Amount Payable: Rs. 4,000"
        parsed = deterministic_parse_invoice(sample)
        assert parsed.date == expected_iso, f"Failed for {date_line}"

    # Due Date and Billing Period must NOT be used as the invoice date
    due_only = """
    Electricity Utility
    Due Date: 20-Apr-2026
    Billing Period: 01-Apr-2026 to 30-Apr-2026
    Units Consumed: 500 kWh
    Total Amount Payable: Rs. 4,000
    """
    parsed_due_only = deterministic_parse_invoice(due_only)
    assert parsed_due_only.date is None
    assert any("date" in w.lower() for w in parsed_due_only.warnings)

    # No date at all gives a warning
    no_date = """
    Electricity Utility
    Units Consumed: 500 kWh
    Total Amount Payable: Rs. 4,000
    """
    parsed_no_date = deterministic_parse_invoice(no_date)
    assert parsed_no_date.date is None
    assert any("date" in w.lower() for w in parsed_no_date.warnings)





