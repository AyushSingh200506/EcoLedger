"""Shared fallback emission factor constants loaded from seed/emission-factors.json."""

import json
from pathlib import Path
from typing import Dict, List, Optional, Tuple
from pydantic import BaseModel, Field

_SEED_FACTORS_PATH = Path(__file__).resolve().parents[3] / "seed" / "emission-factors.json"
_SEED_KEY_BY_CODE = {
    "IN_GRID_ELECTRICITY_2026": "gridKgPerKwh",
    "IN_DIESEL_COMBUSTION_2026": "dieselKgPerLitre",
    "MAT_STEEL_VIRGIN_2026": "steelVirginKgPerKg",
    "MAT_STEEL_RECYCLED_2026": "steelRecycledKgPerKg",
    "MAT_PLASTIC_AVG_2026": "plasticKgPerKg",
}
_EMERGENCY_FALLBACKS: Dict[str, float] = {
    "gridKgPerKwh": 0.675,
    "dieselKgPerLitre": 2.66155,
    "steelVirginKgPerKg": 1.85,
    "steelRecycledKgPerKg": 0.65,
    "plasticKgPerKg": 3.10,
}


def _load_central_defaults() -> Dict[str, float]:
    defaults = dict(_EMERGENCY_FALLBACKS)
    if _SEED_FACTORS_PATH.exists():
        try:
            raw = json.loads(_SEED_FACTORS_PATH.read_text(encoding="utf-8"))
            for item in raw:
                key = _SEED_KEY_BY_CODE.get(item.get("code"))
                if key and item.get("value") is not None:
                    defaults[key] = float(item["value"])
        except Exception:
            pass
    return defaults


# Used only when the caller omits active EmissionFactor overrides.
ILLUSTRATIVE_DEFAULTS: Dict[str, float] = _load_central_defaults()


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
