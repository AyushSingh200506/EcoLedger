"""Focused R08 (P11, P12) regression tests for canonical calendar month validation."""

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.carbon.calculator import (
    ActivityInput,
    EmissionFactorInput,
    _parse_period_bounds,
    calculate_single_activity,
)
from app.extraction.structurer import (
    ExtractedInvoiceData,
    _validate_llm_output,
    deterministic_parse_invoice,
)
from app.main import app


def _grid_factor() -> EmissionFactorInput:
    return EmissionFactorInput(
        name="Grid Electricity",
        activityType="electricity",
        subType="grid",
        region="India",
        scope=2,
        unit="kgCO2e/kWh",
        expectedActivityUnit="kWh",
        value=0.675,
        reportingYear=2026,
        validFrom="2026-01-01",
        validTo="2026-12-31",
    )


@pytest.mark.parametrize("raw,expected", [("2026-01", "2026-01"), ("2026-12", "2026-12"), (" 2026-12 ", "2026-12")])
def test_canonical_boundary_months_accepted(raw: str, expected: str):
    activity = ActivityInput(
        activityId="a-valid",
        activityType="electricity",
        quantity=100,
        unit="kWh",
        reportingPeriod=raw,
    )
    assert activity.reportingPeriod == expected
    res = calculate_single_activity(activity, [_grid_factor()])
    assert res.status == "calculated"
    assert res.emissionsValue == pytest.approx(67.5)


@pytest.mark.parametrize("period", ["2026-00", "2026-13", "2026-99", "   ", "2026- 11", "2026-12\n2026-12"])
def test_impossible_months_rejected_in_calculator(period: str):
    with pytest.raises(ValidationError):
        ActivityInput(
            activityId="a-bad",
            activityType="electricity",
            quantity=100,
            unit="kWh",
            reportingPeriod=period,
        )

    assert _parse_period_bounds(period) == (None, None, None)

    unvalidated = ActivityInput.model_construct(
        activityId="a-bypass",
        activityType="electricity",
        subType="grid",
        fuelType=None,
        materialType=None,
        quantity=100.0,
        unit="kWh",
        reportingPeriod=period,
        costAmount=0.0,
    )
    res = calculate_single_activity(unvalidated, [_grid_factor()])
    assert res.status == "rejected_invalid_input"
    assert res.emissionsValue == 0.0


def test_internal_carbon_calculate_http_enforces_canonical_months(monkeypatch):
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.delenv("INTERNAL_SERVICE_SECRET", raising=False)
    client = TestClient(app)

    factor_payload = {
        "activityType": "electricity",
        "subType": "grid",
        "name": "Grid Electricity",
        "region": "India",
        "value": 0.675,
        "unit": "kgCO2e/kWh",
        "expectedActivityUnit": "kWh",
        "scope": 2,
        "reportingYear": 2026,
    }

    ok_resp = client.post(
        "/internal/carbon/calculate",
        json={
            "activities": [
                {"activityId": "a1", "activityType": "electricity", "quantity": 100, "unit": "kWh", "reportingPeriod": "2026-01"},
                {"activityId": "a2", "activityType": "electricity", "quantity": 100, "unit": "kWh", "reportingPeriod": " 2026-12 "},
            ],
            "emissionFactors": [factor_payload],
            "region": "India",
            "unitsProduced": 100,
        },
    )
    assert ok_resp.status_code == 200
    assert ok_resp.json()["results"][1]["reportingPeriod"] == "2026-12"

    for bad_period in ["2026-00", "2026-13", "   "]:
        bad_resp = client.post(
            "/internal/carbon/calculate",
            json={
                "activities": [
                    {"activityId": "bad", "activityType": "electricity", "quantity": 100, "unit": "kWh", "reportingPeriod": bad_period},
                ],
                "emissionFactors": [factor_payload],
                "region": "India",
                "unitsProduced": 100,
            },
        )
        assert bad_resp.status_code == 422


@pytest.mark.parametrize("month", ["2026-00", "2026-13", "   ", "2026- 11"])
def test_extraction_rejects_impossible_billing_month(month: str):
    with pytest.raises(ValidationError):
        ExtractedInvoiceData(
            documentType="electricity_bill",
            activityType="electricity",
            quantity=100,
            unit="kWh",
            billingMonth=month,
        )

    llm_out = _validate_llm_output(
        {
            "documentType": "electricity_bill",
            "activityType": "electricity",
            "category": "purchased_electricity",
            "subType": "grid",
            "quantity": 100,
            "unit": "kWh",
            "billingMonth": month,
        },
        "gemini",
    )
    assert llm_out is None


def test_deterministic_parser_ignores_invalid_billing_month():
    parsed = deterministic_parse_invoice(
        "Utility: State Grid\nBilling Period: 2026-13\nUnits Consumed: 250 kWh\nTotal Amount Payable: Rs. 2000"
    )
    assert parsed.billingMonth is None
    assert any("billing month" in w.lower() for w in parsed.warnings)


@pytest.mark.parametrize("raw,expected", [("2026-01", "2026-01"), ("2026-12", "2026-12"), (" 2026-12 ", "2026-12")])
def test_extraction_accepts_canonical_boundary_billing_month(raw: str, expected: str):
    llm_out = _validate_llm_output(
        {
            "documentType": "electricity_bill",
            "activityType": "electricity",
            "category": "purchased_electricity",
            "subType": "grid",
            "quantity": 100,
            "unit": "kWh",
            "billingMonth": raw,
        },
        "gemini",
    )
    assert llm_out is not None
    assert llm_out.billingMonth == expected

    optional_null = ExtractedInvoiceData(
        documentType="electricity_bill",
        activityType="electricity",
        quantity=100,
        unit="kWh",
        billingMonth=None,
    )
    assert optional_null.billingMonth is None
