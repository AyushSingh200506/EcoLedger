"""Unit and integration tests for EcoLedger Python calculation, extraction, and optimization engines."""

import pytest

from app.carbon.aggregator import aggregate_emissions
from app.carbon.calculator import ActivityInput, EmissionFactorInput, calculate_single_activity
from app.extraction.structurer import deterministic_parse_invoice
from app.recommendations.optimizer import (
    OptimizableAction,
    WhatIfInput,
    optimize_within_budget,
    simulate_what_if,
)
from app.recommendations.rules import generate_candidates
from app.recommendations.scoring import score_recommendations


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
