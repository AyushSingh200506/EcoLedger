"""Regression tests for 40/40/20 recommendation scoring and portfolio optimizer constraints."""

import pytest

from fastapi.testclient import TestClient

from app.main import app
from app.recommendations.optimizer import (
    OptimizableAction,
    build_pareto_frontier,
    optimize_portfolio,
)
from app.recommendations.rules import RecommendationCandidate
from app.recommendations.scoring import score_recommendations


def test_scoring_enforces_40_40_20_weights():
    candidates = [
        RecommendationCandidate(
            code="A_HIGH_ROI",
            title="High ROI Measure",
            category="energy_efficiency",
            problemIdentified="",
            description="High ROI",
            estimatedInvestment=10000,
            annualCostSavings=20000,
            annualEmissionReduction=1000,
            paybackMonths=6.0,
            roiPct=200.0,
            feasibilityScore=50.0,
        ),
        RecommendationCandidate(
            code="B_HIGH_CO2",
            title="High CO2 Measure",
            category="renewable_energy",
            problemIdentified="",
            description="High CO2",
            estimatedInvestment=100000,
            annualCostSavings=50000,
            annualEmissionReduction=10000,
            paybackMonths=24.0,
            roiPct=50.0,
            feasibilityScore=80.0,
        ),
    ]

    scored = score_recommendations(candidates)
    by_code = {c.code: c for c in scored}

    # Candidate A: F=100, C=max(10, 1000/10000*100)=10, I=50 -> 0.4*100 + 0.4*10 + 0.2*50 = 54.0
    assert by_code["A_HIGH_ROI"].financialScore == 100.0
    assert by_code["A_HIGH_ROI"].carbonScore == 10.0
    assert by_code["A_HIGH_ROI"].priorityScore == 54.0

    # Candidate B: F=max(10, 50/200*100)=25, C=100, I=80 -> 0.4*25 + 0.4*100 + 0.2*80 = 66.0
    assert by_code["B_HIGH_CO2"].financialScore == 25.0
    assert by_code["B_HIGH_CO2"].carbonScore == 100.0
    assert by_code["B_HIGH_CO2"].priorityScore == 66.0
    assert scored[0].code == "B_HIGH_CO2"


def test_optimizer_enforces_budget_payback_and_group_constraints():
    actions = [
        OptimizableAction(
            id="act-1",
            title="Preventive Maintenance",
            estimatedInvestment=20000,
            annualEmissionReduction=2800,
            annualCostSavings=55000,
            priorityScore=66.4,
        ),
        OptimizableAction(
            id="act-2",
            title="Recycled Steel",
            estimatedInvestment=30000,
            annualEmissionReduction=11500,
            annualCostSavings=24000,
            priorityScore=58.8,
            reductionFraction=0.4,
        ),
        OptimizableAction(
            id="act-3",
            title="Slow Payback Solar",
            estimatedInvestment=700000,
            annualEmissionReduction=14000,
            annualCostSavings=60000,  # 140 months payback (> 48 cap)
            priorityScore=50.0,
            group="electricity_load",
            reductionFraction=0.35,
        ),
    ]

    res = optimize_portfolio(actions, budget=100000, mode="max_co2", max_payback_months=48)
    assert res.exact is True
    assert set(res.selectedIds) == {"act-1", "act-2"}
    assert res.totalInvestment == 50000
    assert res.remainingBudget == 50000

    neg = optimize_portfolio(actions, budget=-1, mode="max_co2", max_payback_months=48)
    assert neg.selectedIds == []
    assert neg.totalInvestment == 0.0

    with pytest.raises(ValueError):
        optimize_portfolio(actions, budget=50000, mode="invalid_mode")

    frontier = build_pareto_frontier(actions, max_payback_months=48)
    assert len(frontier.points) >= 2
    assert all(p.paybackMonths is None or p.paybackMonths <= 48.0 + 1e-6 for p in frontier.points)


def test_internal_recommendations_secret_enforcement(monkeypatch):
    secret = "a-shared-internal-secret-with-32-chars-ok"
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("INTERNAL_SERVICE_SECRET", secret)
    client = TestClient(app)

    sim_payload = {
        "baselineScope1Kg": 1000,
        "baselineScope2Kg": 3000,
        "baselineScope3Kg": 2000,
        "electricityReductionPct": 20,
    }
    opt_payload = {
        "budget": 50000,
        "actions": [
            {
                "id": "a1",
                "title": "LED",
                "estimatedInvestment": 20000,
                "annualEmissionReduction": 2500,
                "annualCostSavings": 40000,
                "priorityScore": 80,
            }
        ],
    }
    fr_payload = {"actions": opt_payload["actions"]}

    assert client.get("/health").status_code == 200
    assert client.get("/ready").status_code == 200

    for path, body in [
        ("/internal/recommendations/simulate", sim_payload),
        ("/internal/recommendations/optimize", opt_payload),
        ("/internal/recommendations/frontier", fr_payload),
    ]:
        # Missing or mismatched internal secret rejects with 403
        assert client.post(path, json=body).status_code == 403
        assert client.post(path, json=body, headers={"X-Internal-Secret": "wrong-secret"}).status_code == 403
        # Exact secret (and whitespace-trimmed header) succeeds cleanly
        assert client.post(path, json=body, headers={"X-Internal-Secret": secret}).status_code == 200
        assert client.post(path, json=body, headers={"X-Internal-Secret": f" {secret} "}).status_code == 200
