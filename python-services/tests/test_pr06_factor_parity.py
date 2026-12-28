"""PR06.1 regression tests for unit aliases, region scoring, ambiguity, fuel warnings, and tariff disclosure."""

import pytest

from app.carbon.calculator import ActivityInput, EmissionFactorInput, calculate_single_activity
from app.carbon.factors import convert_quantity, normalize_unit
from app.recommendations.optimizer import WhatIfInput, simulate_what_if


def test_unit_aliases_normalize_and_convert():
    assert normalize_unit("litres") == "litre"
    assert normalize_unit("L") == "litre"
    assert normalize_unit("tonnes") == "tonne"
    assert normalize_unit("mt") == "tonne"
    assert normalize_unit("scm") == "m3"

    assert convert_quantity(10.0, "litres", "litre") == pytest.approx(10.0)
    assert convert_quantity(2.5, "tonnes", "kg") == pytest.approx(2500.0)
    assert convert_quantity(1.2, "mt", "kg") == pytest.approx(1200.0)
    assert convert_quantity(50.0, "scm", "m3") == pytest.approx(50.0)
    assert convert_quantity(5.0, "litres", "kg") is None


def test_region_scoring_case_insensitive_exact_gt_global_gt_other():
    factors = [
        EmissionFactorInput(
            factorId="f_in",
            code="IN_GRID",
            activityType="electricity",
            subType="grid",
            name="India Grid",
            region="India",
            value=0.675,
            unit="kgCO2e/kWh",
            expectedActivityUnit="kWh",
            scope=2,
            reportingYear=2026,
            version=1,
            verificationStatus="verified",
        ),
        EmissionFactorInput(
            factorId="f_gl",
            code="GL_GRID",
            activityType="electricity",
            subType="grid",
            name="Global Grid",
            region="Global",
            value=0.50,
            unit="kgCO2e/kWh",
            expectedActivityUnit="kWh",
            scope=2,
            reportingYear=2026,
            version=1,
            verificationStatus="verified",
        ),
    ]
    act = ActivityInput(
        activityId="a1",
        activityType="electricity",
        subType="grid",
        quantity=100,
        unit="kWh",
        reportingPeriod="2026-11",
    )

    res_uk = calculate_single_activity(act, factors, region="UK")
    assert res_uk.emissionFactor["code"] == "GL_GRID"
    assert res_uk.emissionsValue == pytest.approx(50.0)

    res_in_low = calculate_single_activity(act, factors, region="india")
    assert res_in_low.emissionFactor["code"] == "IN_GRID"
    assert res_in_low.emissionsValue == pytest.approx(67.5)
    assert res_in_low.warning is None


def test_ambiguous_active_factors_select_deterministically_and_report():
    factors = [
        EmissionFactorInput(
            factorId="f_a",
            code="GRID_ALPHA",
            activityType="electricity",
            subType="grid",
            name="Grid Alpha",
            region="India",
            value=0.70,
            unit="kgCO2e/kWh",
            expectedActivityUnit="kWh",
            scope=2,
            reportingYear=2026,
            version=1,
            verificationStatus="verified",
        ),
        EmissionFactorInput(
            factorId="f_b",
            code="GRID_BETA",
            activityType="electricity",
            subType="grid",
            name="Grid Beta",
            region="India",
            value=0.675,
            unit="kgCO2e/kWh",
            expectedActivityUnit="kWh",
            scope=2,
            reportingYear=2026,
            version=1,
            verificationStatus="verified",
        ),
    ]
    act = ActivityInput(
        activityId="a_amb",
        activityType="electricity",
        subType="grid",
        quantity=100,
        unit="kWh",
        reportingPeriod="2026-11",
    )

    res1 = calculate_single_activity(act, factors, region="India")
    res2 = calculate_single_activity(act, list(reversed(factors)), region="India")
    assert res1.emissionFactor["code"] == res2.emissionFactor["code"] == "GRID_BETA"
    assert res1.emissionFactor["ambiguousSelection"] is True
    assert res1.emissionFactor["ambiguousCodes"] == ["GRID_ALPHA", "GRID_BETA"]
    assert res1.warning and "ambiguous multiple active factors matched" in res1.warning


def test_fuel_foreign_region_warning_depends_on_org_country():
    uk_diesel = EmissionFactorInput(
        factorId="f_uk",
        code="IN_DIESEL_COMBUSTION_2026",
        activityType="fuel",
        subType="diesel",
        name="Diesel (UK Secondary)",
        region="UK",
        value=2.66155,
        unit="kgCO2e/litre",
        expectedActivityUnit="litre",
        scope=1,
        reportingYear=2026,
        version=1,
        verificationStatus="verified",
    )
    act = ActivityInput(
        activityId="d1",
        activityType="fuel",
        fuelType="diesel",
        quantity=200,
        unit="litres",
        reportingPeriod="2026-11",
    )

    res_in = calculate_single_activity(act, [uk_diesel], region="India")
    assert res_in.status == "calculated"
    assert res_in.activityUnit == "litre"
    assert res_in.emissionFactor["geographicProxy"] is True
    assert res_in.warning and "factor geography differs from reporting region" in res_in.warning

    res_uk = calculate_single_activity(act, [uk_diesel], region="UK")
    assert res_uk.emissionFactor["geographicProxy"] is False
    assert res_uk.warning is None


def test_simulator_discloses_fallback_and_actual_tariffs():
    fallback_res = simulate_what_if(
        WhatIfInput(
            baselineScope1Kg=500,
            baselineScope2Kg=1000,
            baselineScope3Kg=0,
            monthlyElectricityKwh=1000,
            monthlyDieselLitres=200,
            electricityReductionPct=10,
            dieselReductionPct=10,
        )
    )
    assert fallback_res.assumptions["electricityTariffInrPerKwh"] == pytest.approx(8.4)
    assert fallback_res.assumptions["electricityTariffLabel"] == "ASSUMPTION"
    assert fallback_res.assumptions["dieselPriceInrPerLitre"] == pytest.approx(90.0)
    assert fallback_res.assumptions["dieselPriceLabel"] == "ASSUMPTION"
    assert fallback_res.assumptions["tariffFallbackUsed"] is True

    actual_res = simulate_what_if(
        WhatIfInput(
            baselineScope1Kg=500,
            baselineScope2Kg=1000,
            baselineScope3Kg=0,
            monthlyElectricityKwh=1000,
            monthlyElectricityCostInr=9500,
            monthlyDieselLitres=200,
            monthlyDieselCostInr=19000,
            electricityReductionPct=10,
            dieselReductionPct=10,
        )
    )
    assert actual_res.assumptions["electricityTariffInrPerKwh"] == pytest.approx(9.5)
    assert actual_res.assumptions["electricityTariffLabel"] == "ACTUAL"
    assert actual_res.assumptions["dieselPriceInrPerLitre"] == pytest.approx(95.0)
    assert actual_res.assumptions["dieselPriceLabel"] == "ACTUAL"
    assert actual_res.assumptions["tariffFallbackUsed"] is False
