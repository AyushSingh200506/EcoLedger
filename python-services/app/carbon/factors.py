"""Unit normalization and emission factor matching utilities."""

from typing import Dict, Optional, Tuple


UNIT_ALIASES: Dict[str, str] = {
    "kwh": "kWh",
    "mwh": "MWh",
    "l": "litre",
    "litre": "litre",
    "litres": "litre",
    "liter": "litre",
    "liters": "litre",
    "kl": "kL",
    "kg": "kg",
    "kilogram": "kg",
    "kilograms": "kg",
    "g": "g",
    "gram": "g",
    "grams": "g",
    "tonne": "tonne",
    "tonnes": "tonne",
    "mt": "tonne",
    "ton": "tonne",
    "tons": "tonne",
    "m3": "m3",
    "cubic_meter": "m3",
    "scm": "m3",
}

# Conversion factors: (from_unit, to_unit) -> multiplier
CONVERSION_TABLE: Dict[Tuple[str, str], float] = {
    ("kWh", "kWh"): 1.0,
    ("MWh", "kWh"): 1000.0,
    ("kWh", "MWh"): 0.001,
    ("litre", "litre"): 1.0,
    ("kL", "litre"): 1000.0,
    ("litre", "kL"): 0.001,
    ("kg", "kg"): 1.0,
    ("g", "kg"): 0.001,
    ("kg", "g"): 1000.0,
    ("tonne", "kg"): 1000.0,
    ("kg", "tonne"): 0.001,
    ("m3", "m3"): 1.0,
}

# Allowed units per activity type to catch incompatible inputs early
COMPATIBLE_UNITS: Dict[str, set] = {
    "electricity": {"kWh", "MWh"},
    "fuel": {"litre", "kL", "kg", "g", "tonne", "m3"},
    "purchased_material": {"kg", "g", "tonne"},
}


def normalize_unit(raw_unit: str) -> str:
    """Normalize unit strings into canonical unit names."""
    cleaned = raw_unit.strip().lower().replace(" ", "_")
    return UNIT_ALIASES.get(cleaned, raw_unit.strip())


def convert_quantity(quantity: float, from_unit: str, to_unit: str) -> Optional[float]:
    """Convert activity quantity from `from_unit` to `to_unit`, or None if incompatible."""
    norm_from = normalize_unit(from_unit)
    norm_to = normalize_unit(to_unit)
    if norm_from == norm_to:
        return quantity
    factor = CONVERSION_TABLE.get((norm_from, norm_to))
    if factor is None:
        return None
    return quantity * factor


def is_unit_compatible_with_activity(activity_type: str, unit: str) -> bool:
    """Check whether the given unit makes physical sense for the activity type."""
    norm = normalize_unit(unit)
    allowed = COMPATIBLE_UNITS.get(activity_type)
    if not allowed:
        return True
    return norm in allowed
