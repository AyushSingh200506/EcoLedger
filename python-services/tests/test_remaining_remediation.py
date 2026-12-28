"""Acceptance boundaries supplementary to the immutable Phase 2.0 fixtures."""

from pathlib import Path
import pytest

from app.carbon.aggregator import aggregate_emissions
from app.carbon.calculator import ActivityInput, CalculationResultItem, EmissionFactorInput, calculate_single_activity
from app.extraction.structurer import deterministic_parse_invoice, _validate_llm_output
from app.ocr import extractor
from app.recommendations.defaults import RecommendationFactors
from app.recommendations.measures import load_measure_library
from app.recommendations.optimizer import WhatIfInput, simulate_what_if
from app.recommendations.rules import generate_candidates_with_meta


def activity(identity="a", **values):
    return ActivityInput(**dict(activityId=identity, activityType="electricity", quantity=1,
                                unit="kWh", reportingPeriod="2026-11", **values))


@pytest.mark.parametrize("values", [[0.0068], [0.0001], [0], [0.0068, 0.0136], [1.2345, 9.8765]])
def test_r34_percentages_use_unrounded_consistent_denominator(values):
    acts = [activity(str(i)) for i in range(len(values))]
    results = [CalculationResultItem(activityId=str(i), status="calculated", scope=i+1,
                 activityQuantity=1, activityUnit="kWh", emissionsValue=value,
                 reportingPeriod="2026-11") for i, value in enumerate(values)]
    summary = aggregate_emissions(acts, results, units_produced=1)
    total = sum(values)
    assert summary.totalKg == round(total, 2)
    assert summary.carbonIntensityKgPerUnit == round(total, 4)
    for hotspot in summary.hotspots:
        value = values[hotspot.scope-1]
        assert hotspot.sharePct == (round(value / total * 100, 2) if total else 0)
    assert summary.scope1SharePct == (round(values[0] / total * 100, 2) if total else 0)
    if total:
        assert sum(h.sharePct for h in summary.hotspots) == pytest.approx(100, abs=.01)


@pytest.mark.parametrize("diesel,scope1,pct,expected", [
    (0,298,25,298), (100,564.155,25,497.62), (100,266.155,25,199.62),
    (100,100,25,75), (100,100,0,100), (100,100,100,0),
])
def test_r28_reduction_is_fraction_of_eligible_diesel(diesel, scope1, pct, expected):
    result = simulate_what_if(WhatIfInput(baselineScope1Kg=scope1, baselineScope2Kg=0,
        baselineScope3Kg=0, monthlyDieselLitres=diesel, dieselReductionPct=pct,
        factors={"dieselKgPerLitre": 2.66155}))
    assert result.projectedScope1Kg == pytest.approx(expected, abs=.005)


@pytest.mark.parametrize("cost,rate,fallback", [(0,8.4,True), (30000,10,False)])
def test_r29_tariff_has_machine_readable_value_units_and_source(cost, rate, fallback):
    measure = next(m for m in load_measure_library() if m.id == "LED_RETROFIT")
    items, used, defaults = generate_candidates_with_meta(3000,cost,0,0,0,0,2025,100,
                                                           measures=[measure])
    assert used and "gridKgPerKwh" in defaults
    item = items[0]
    assert item.annualCostSavings == pytest.approx(3000 * 12 * measure.annualSavingFraction.likely * rate)
    tariff = [d for d in item.assumptionDetails if d.unit == "INR/kWh"]
    assert bool(tariff) == fallback
    if fallback:
        assert tariff[0].likely == rate
        assert tariff[0].source and "ASSUMPTION" in tariff[0].sourceDisplay


def test_r21_diesel_precision_and_historical_factor_preference():
    act = ActivityInput(activityId="diesel", activityType="fuel", fuelType="diesel",
                        quantity=1, unit="litre", reportingPeriod="2024-11")
    factors = [EmissionFactorInput(name=str(year), activityType="fuel", subType="diesel",
               scope=1, value=2.66155, unit="kgCO2e/litre", expectedActivityUnit="litre",
               reportingYear=year, validFrom=f"{year}-01-01", validTo=f"{year}-12-31",
               verificationStatus="verified") for year in [2025,2022]]
    result = calculate_single_activity(act,factors)
    assert result.emissionsValue == 2.6616
    assert result.emissionFactor["reportingYear"] == 2022
    assert result.dataQuality == "estimated"


@pytest.mark.parametrize("material,expected", [("Aluminium sheet","aluminum"),
    ("Copper sheet","copper"), ("Steel sheet","steel"), ("Recycled steel sheet","recycled_steel")])
def test_r36_material_identity_survives_shape_keywords(material,expected):
    assert deterministic_parse_invoice(f"{material} Quantity: 20 kg").materialType == expected


@pytest.mark.parametrize("month", ["2026-13","2026-00"])
def test_r37_invalid_explicit_period_is_disclosed_even_with_valid_issue_date(month):
    parsed = deterministic_parse_invoice(f"Electricity bill\nInvoice Date: 05/12/2026\nBilling Month: {month}\nConsumption: 250 kWh")
    assert parsed.billingMonth == "2026-12"
    assert any("invalid billing month" in w.lower() for w in parsed.warnings)


@pytest.mark.parametrize("date", ["2026-02-30","2026-13-01"])
def test_r37_invalid_ai_dates_cannot_survive_unwarned(date):
    parsed = _validate_llm_output(dict(documentType="electricity_bill", activityType="electricity",
        quantity=20,unit="kWh",billingMonth="2026-11",date=date), "synthetic")
    assert parsed is None or parsed.date != date or parsed.warnings


@pytest.mark.parametrize("fallback", [False,True])
def test_r38_real_pdf_reports_actual_extraction_engine(monkeypatch,fallback):
    if fallback:
        monkeypatch.setattr(extractor,"pdfplumber",None)
    path = Path(__file__).resolve().parents[2] / "seed/sample_invoices/steel_invoice_nov2026.pdf"
    text,engine,warning = extractor.extract_text_from_bytes(path.read_bytes(),path.name,"application/pdf")
    assert text and warning is None
    assert engine == ("pypdf" if fallback else "pdfplumber")


def test_r38_failed_extraction_does_not_claim_successful_engine(monkeypatch):
    monkeypatch.setattr(extractor,"pdfplumber",None)
    text,engine,warning = extractor.extract_text_from_bytes(b"invalid PDF","broken.pdf","application/pdf")
    assert text == "" and engine == "pdf_error" and warning
