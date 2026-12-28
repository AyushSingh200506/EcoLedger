"""Expected accounting behavior. Failures here are intentional until the corresponding fixes land."""

from pathlib import Path

import pytest
from pydantic import ValidationError

from app.carbon.aggregator import aggregate_emissions
from app.carbon.calculator import ActivityInput, EmissionFactorInput, calculate_single_activity
from app.carbon.factors import convert_quantity
from app.extraction.structurer import _validate_llm_output, deterministic_parse_invoice
from app.ocr import extractor
from app.recommendations.measures import load_measure_library
from app.recommendations.optimizer import (
    OptimizableAction, WhatIfInput, optimize_portfolio, simulate_what_if,
)
from app.recommendations.rules import generate_candidates_with_meta


@pytest.mark.parametrize("description,kg", [
    ("Steel invoice Quantity: 500 g", 0.5),
    ("LPG invoice Quantity: 2 tonne", 2000),
    ("Steel invoice Quantity: 1 ton", 1000),  # matches the project's ton alias
    ("Steel invoice Quantity: 2 tonnes", 2000),
])
def test_invoice_mass_survives_extraction(description, kg):
    parsed = deterministic_parse_invoice(description)
    assert parsed.quantity is not None
    assert convert_quantity(parsed.quantity, parsed.unit, "kg") == pytest.approx(kg)


@pytest.mark.parametrize("material,expected", [
    ("Aluminium sheet", "aluminum"), ("Copper sheet", "copper"), ("Steel sheet", "steel"),
])
def test_material_takes_precedence_over_product_shape(material, expected):
    parsed = deterministic_parse_invoice(f"{material} Quantity: 200 kg")
    assert parsed.materialType == expected


def test_billing_period_is_independent_of_issue_date():
    parsed = deterministic_parse_invoice(
        "Electricity bill\nInvoice Date: 05/12/2026\nBilling Month: November 2026\nConsumption: 250 kWh"
    )
    assert (parsed.date, parsed.billingMonth) == ("2026-12-05", "2026-11")


def test_pdf_fallback_records_the_engine_that_read_the_evidence(monkeypatch):
    monkeypatch.setattr(extractor, "pdfplumber", None)
    pdf = Path(__file__).resolve().parents[2] / "seed/sample_invoices/steel_invoice_nov2026.pdf"
    text, engine, warning = extractor.extract_text_from_bytes(pdf.read_bytes(), pdf.name, "application/pdf")
    assert text and warning is None
    assert engine == "pypdf"


@pytest.mark.parametrize("overrides", [
    {"unit": "kg"}, {"billingMonth": "2026-13"}, {"date": "2026-02-30"},
])
def test_invalid_ai_fields_require_correction_or_fallback(overrides):
    invoice = dict(documentType="fuel_invoice", activityType="fuel", subType="diesel",
                   fuelType="diesel", quantity=20, unit="litre", billingMonth="2026-11")
    result = _validate_llm_output({**invoice, **overrides}, "synthetic")
    assert result is None or result.warnings or any(
        getattr(result, field) != value for field, value in overrides.items()
    )


def grid(region="India"):
    return EmissionFactorInput(
        name="Synthetic grid", activityType="electricity", subType="grid", region=region,
        scope=2, unit="kgCO2e/kWh", expectedActivityUnit="kWh", value=0.675, reportingYear=2026,
        validFrom="2026-01-01", validTo="2026-12-31",
    )


def electricity(period="2026-11", quantity=100, activity_id="a"):
    return ActivityInput(activityId=activity_id, activityType="electricity", quantity=quantity,
                         unit="kWh", reportingPeriod=period)


@pytest.mark.parametrize("period", ["2026-00", "2026-13"])
def test_invalid_month_cannot_produce_calculated_emissions(period):
    try:
        activity = electricity(period)
    except ValidationError:
        return
    result = calculate_single_activity(activity, [grid()])
    assert result.status == "rejected_invalid_input"


def test_foreign_grid_cannot_silently_become_verified_local_grid():
    result = calculate_single_activity(electricity(), [grid("Canada")], region="India")
    assert result.status != "calculated" or (result.warning and result.dataQuality == "estimated")


def test_hotspot_rounds_after_summing_small_entries():
    items = [electricity(quantity=0.01, activity_id=str(i)) for i in range(100)]
    results = [calculate_single_activity(a, [grid()]) for a in items]
    summary = aggregate_emissions(items, results)
    assert summary.totalKg > 0
    assert summary.hotspots[0].emissionsKg == summary.totalKg
    assert summary.hotspots[0].sharePct == 100


@pytest.mark.parametrize("other_fuel,diesel_litres", [(298, 0), (298, 100), (0, 100)])
def test_diesel_lever_only_reduces_diesel(other_fuel, diesel_litres):
    diesel_kg = diesel_litres * 2.66155
    result = simulate_what_if(WhatIfInput(
        baselineScope1Kg=other_fuel + diesel_kg, baselineScope2Kg=0, baselineScope3Kg=0,
        monthlyDieselLitres=diesel_litres, dieselReductionPct=25,
        factors={"dieselKgPerLitre": 2.66155},
    ))
    assert result.projectedScope1Kg == pytest.approx(other_fuel + 0.75 * diesel_kg, abs=0.005)


def portfolio(cap=None):
    # Both measures target the same electricity load at a constant tariff.
    actions = [OptimizableAction(
        id=name, title=name, group="electricity_load", reductionFraction=fraction,
        estimatedInvestment=950, annualEmissionReduction=1000 * fraction,
        annualCostSavings=10000 * fraction,
    ) for name, fraction in [("lighting", 0.075), ("motors", 0.12)]]
    return optimize_portfolio(actions, budget=1900, max_payback_months=cap,
                              horizon_years=1, discount_rate=0)


def test_shared_load_savings_reconcile_with_carbon():
    result = portfolio()
    assert result.totalAnnualEmissionReductionKg == 186
    assert result.totalAnnualCostSavingsInr == 1860


def test_overlap_changes_financial_feasibility():
    # With overlap the pair costs 1900 and saves 1860/yr. Only motors pay back within a year.
    assert portfolio(12).selectedIds == ["motors"]


def test_overlap_applies_to_uncertainty_draws():
    # Degenerate input ranges should recover the deterministic portfolio exactly.
    assert portfolio().uncertainty.ranges.annualSaving.p50 == 1860


def test_no_savings_has_no_finite_payback():
    solar = next(m for m in load_measure_library() if m.id == "ROOFTOP_SOLAR")
    solar.annualSavingFraction.low = solar.annualSavingFraction.likely = solar.annualSavingFraction.high = 0
    candidates, _, _ = generate_candidates_with_meta(3000, 24000, 0, 0, 0, 0, 2025, 100,
                                                     measures=[solar])
    assert not candidates or candidates[0].paybackMonths in (None, "never")


def test_measure_exclusions_reach_generated_actions():
    measures = [m for m in load_measure_library() if m.id in ("LED_RETROFIT", "MACHINE_VFD_OPT")]
    led = next(m for m in measures if m.id == "LED_RETROFIT")
    configured = led.model_dump()
    configured["excludes"] = ["MACHINE_VFD_OPT"]
    measures[measures.index(led)] = type(led).model_validate(configured)
    items, _, _ = generate_candidates_with_meta(3000, 24000, 0, 0, 0, 0, 2025, 100,
                                               measures=measures)
    assert next(m for m in items if m.code == "LED_RETROFIT").excludes == ["MACHINE_VFD_OPT"]
