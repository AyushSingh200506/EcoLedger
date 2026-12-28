"""Replacements for the two B cases only. Collected explicitly by the Phase 2.0 runner."""
from app.carbon.calculator import ActivityInput, EmissionFactorInput, calculate_single_activity
from app.extraction.structurer import _validate_llm_output
from app.recommendations.optimizer import OptimizableAction, optimize_portfolio


def test_P8_diesel_mass_cannot_be_counted_as_litres():
    invoice = dict(documentType="fuel_invoice", activityType="fuel", subType="diesel",
                   fuelType="diesel", quantity=20, unit="kg", billingMonth="2026-11")
    parsed = _validate_llm_output(invoice, "synthetic")
    control = _validate_llm_output({**invoice, "unit": "litre"}, "synthetic")
    assert control is not None and control.quantity == 20 and control.unit == "litre"
    if parsed is None:
        return  # Early rejection is safe. A valid control must still work.
    assert (parsed.unit, parsed.quantity) == ("kg", 20)
    activity = ActivityInput(activityId="diesel", activityType=parsed.activityType,
                             fuelType=parsed.fuelType, unit=parsed.unit, quantity=parsed.quantity,
                             reportingPeriod=parsed.billingMonth)
    factor = EmissionFactorInput(name="Diesel", activityType="fuel", subType="diesel",
                                 unit="kgCO2e/litre", expectedActivityUnit="litre",
                                 value=2.66155, scope=1)
    result = calculate_single_activity(activity, [factor])
    assert result.status == "rejected_invalid_input"
    assert result.emissionsValue == 0
    assert "kg" in result.errorMessage and "litre" in result.errorMessage


def test_P21_optimizer_enforces_action_id_exclusions():
    actions = [
        OptimizableAction(id=key, title=title, estimatedInvestment=100,
                          annualCostSavings=200, annualEmissionReduction=kg)
        for key, title, kg in [("action1", "LED_RETROFIT", 150), ("action2", "MACHINE_VFD_OPT", 200)]
    ]
    assert set(optimize_portfolio(actions, budget=200).selectedIds) == {"action1", "action2"}
    for source, target in [(0, 1), (1, 0)]:
        constrained = [a.model_copy(deep=True) for a in actions]
        constrained[source].excludes = [constrained[target].id]
        result = optimize_portfolio(constrained, budget=200)
        assert result.selectedIds == ["action2"]
        assert result.totalInvestment == 100
        assert result.totalAnnualEmissionReductionKg == 200
