import pytest

from app.carbon.factors import convert_quantity, is_unit_compatible_with_activity
from app.carbon.calculator import ActivityInput, EmissionFactorInput, calculate_single_activity
from app.extraction.structurer import deterministic_parse_invoice


@pytest.mark.parametrize("description,activity,quantity,unit,kg", [
    ("Steel quantity: 500 g", "purchased_material", 500, "g", 0.5),
    ("Steel 500 grams", "purchased_material", 500, "g", 0.5),
    ("LPG quantity: 2 tonnes", "fuel", 2, "tonne", 2000),
    ("LPG 2 tonne", "fuel", 2, "tonne", 2000),
    ("Steel weight: 1 ton", "purchased_material", 1, "tonne", 1000),
    ("Steel 2 tons", "purchased_material", 2, "tonne", 2000),
    ("Steel quantity: 2,500 kilograms", "purchased_material", 2500, "kg", 2500),
    ("LPG quantity: 500 grams", "fuel", 500, "g", 0.5),
])
def test_explicit_mass_preserved_and_convertible(description, activity, quantity, unit, kg):
    parsed = deterministic_parse_invoice(description)
    assert (parsed.activityType, parsed.quantity, parsed.unit) == (activity, quantity, unit)
    assert is_unit_compatible_with_activity(activity, parsed.unit)
    assert convert_quantity(parsed.quantity, parsed.unit, "kg") == pytest.approx(kg)
    assert 0 < parsed.confidence <= 1
    assert isinstance(parsed.warnings, list)


def test_mass_is_not_converted_to_volume():
    parsed = deterministic_parse_invoice("LPG quantity: 2 tonnes")
    assert convert_quantity(parsed.quantity, parsed.unit, "litre") is None


@pytest.mark.parametrize("description", ["Steel quantity: 500 lbs", "LPG quantity: 500 gX"])
def test_unknown_mass_units_require_review(description):
    parsed = deterministic_parse_invoice(description)
    assert parsed.quantity is None
    assert any("Unrecognized quantity unit" in warning for warning in parsed.warnings)


@pytest.mark.parametrize("description,expected", [
    ("Steel quantity: 500 g", 0.5),
    ("LPG quantity: 2 tonnes", 2000),
    ("Steel quantity: 1 ton", 1000),
])
def test_extracted_mass_reaches_calculation(description, expected):
    parsed = deterministic_parse_invoice(description)
    activity = ActivityInput(activityId="fixture", activityType=parsed.activityType,
                             subType=parsed.subType, quantity=parsed.quantity, unit=parsed.unit,
                             reportingPeriod="2026-11")
    factor = EmissionFactorInput(name="Synthetic test factor", activityType=parsed.activityType,
                                 subType=parsed.subType, region="India", value=1,
                                 unit="kgCO2e/kg", expectedActivityUnit="kg", scope=1,
                                 reportingYear=2026, verificationStatus="TODO_VERIFY")
    result = calculate_single_activity(activity, [factor])
    assert result.status == "calculated"
    assert result.normalizedQuantity == pytest.approx(expected)
    assert result.emissionsValue == pytest.approx(expected)
