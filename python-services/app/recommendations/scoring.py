"""Balanced financial + carbon + feasibility scoring (0.40F + 0.40C + 0.20I)."""

from typing import List
from app.recommendations.rules import RecommendationCandidate


def score_recommendations(
    candidates: List[RecommendationCandidate],
    weight_financial: float = 0.40,
    weight_carbon: float = 0.40,
    weight_feasibility: float = 0.20,
) -> List[RecommendationCandidate]:
    """Normalize Financial (ROI) and Carbon scores to 0-100 and compute weighted priorityScore."""
    if not candidates:
        return []

    max_roi = max((c.roiPct for c in candidates), default=1.0) or 1.0
    max_co2 = max((c.annualEmissionReduction for c in candidates), default=1.0) or 1.0

    for item in candidates:
        # Scale financial score smoothly using ROI relative to best candidate (capped 0-100)
        f_score = min(100.0, max(10.0, (item.roiPct / max_roi) * 100.0))
        c_score = min(100.0, max(10.0, (item.annualEmissionReduction / max_co2) * 100.0))
        i_score = min(100.0, max(0.0, item.feasibilityScore))

        item.financialScore = round(f_score, 1)
        item.carbonScore = round(c_score, 1)
        item.priorityScore = round(
            weight_financial * f_score + weight_carbon * c_score + weight_feasibility * i_score,
            1,
        )

    candidates.sort(key=lambda x: x.priorityScore, reverse=True)
    return candidates
