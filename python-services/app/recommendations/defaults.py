"""Shared fallback emission factor constants for recommendation & simulation engines."""

from typing import Dict, List, Optional, Tuple
from pydantic import BaseModel, Field

# Used only when the caller omits active EmissionFactor overrides.
ILLUSTRATIVE_DEFAULTS: Dict[str, float] = {
    "gridKgPerKwh": 0.675,
    "dieselKgPerLitre": 2.66155,
    "steelVirginKgPerKg": 1.85,
    "steelRecycledKgPerKg": 0.65,
    "plasticKgPerKg": 3.10,
}


class RecommendationFactors(BaseModel):
    gridKgPerKwh: Optional[float] = Field(default=None, gt=0)
    dieselKgPerLitre: Optional[float] = Field(default=None, gt=0)
    steelVirginKgPerKg: Optional[float] = Field(default=None, gt=0)
    steelRecycledKgPerKg: Optional[float] = Field(default=None, ge=0)
    plasticKgPerKg: Optional[float] = Field(default=None, gt=0)


def resolve_factors(
    factors: Optional[RecommendationFactors] = None,
    keys: Optional[List[str]] = None,
) -> Tuple[Dict[str, float], bool, List[str]]:
    """Resolve emission factors from caller overrides or ILLUSTRATIVE_DEFAULTS."""
    target_keys = keys if keys is not None else list(ILLUSTRATIVE_DEFAULTS.keys())
    resolved: Dict[str, float] = {}
    defaults_used: List[str] = []
    for key in target_keys:
        val = getattr(factors, key, None) if factors is not None else None
        if val is None:
            resolved[key] = ILLUSTRATIVE_DEFAULTS[key]
            defaults_used.append(key)
        else:
            resolved[key] = float(val)
    return resolved, len(defaults_used) > 0, defaults_used
