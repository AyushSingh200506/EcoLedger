"""Core carbon footprint calculation engine (Scope 1, 2, and 3)."""

from typing import List, Optional
from pydantic import BaseModel, Field

from app.carbon.factors import (
    convert_quantity,
    is_unit_compatible_with_activity,
    normalize_unit,
)


class EmissionFactorInput(BaseModel):
    factorId: Optional[str] = None
    code: Optional[str] = None
    activityType: str
    category: Optional[str] = None
    subType: Optional[str] = None
    name: str
    region: str = "India"
    value: float = Field(gt=0)
    unit: str
    expectedActivityUnit: str
    scope: int = Field(ge=1, le=3)
    dataQuality: str = "activity_based"
    reportingYear: int = 2026
    version: int = 1


class ActivityInput(BaseModel):
    activityId: str
    activityType: str
    category: Optional[str] = None
    subType: Optional[str] = None  # e.g. diesel, steel, plastic, grid
    fuelType: Optional[str] = None
    materialType: Optional[str] = None
    quantity: float
    unit: str
    reportingPeriod: str
    costAmount: float = 0.0


class CalculationResultItem(BaseModel):
    activityId: str
    status: str  # "calculated" | "incomplete_missing_factor" | "rejected_invalid_input"
    errorMessage: Optional[str] = None
    scope: Optional[int] = None
    activityQuantity: float
    activityUnit: str
    normalizedQuantity: Optional[float] = None
    normalizedUnit: Optional[str] = None
    emissionFactor: Optional[dict] = None
    emissionsValue: float = 0.0
    emissionsUnit: str = "kgCO2e"
    calculationMethod: str = "activity_based"
    dataQuality: str = "activity_based"
    reportingPeriod: str


def _resolve_subtype(activity: ActivityInput) -> str:
    if activity.subType:
        return activity.subType.strip().lower()
    if activity.fuelType:
        return activity.fuelType.strip().lower()
    if activity.materialType:
        return activity.materialType.strip().lower()
    if activity.activityType == "electricity":
        return "grid"
    return ""


def select_emission_factor(
    activity: ActivityInput, factors: List[EmissionFactorInput], region: str = "India"
) -> Optional[EmissionFactorInput]:
    """Select the best matching emission factor by activityType, subType, and region."""
    target_sub = _resolve_subtype(activity)
    candidates = [
        f
        for f in factors
        if f.activityType == activity.activityType
        and (not target_sub or (f.subType or "").strip().lower() == target_sub)
    ]
    if not candidates:
        return None

    # Prefer exact region match, then Global, sorted by highest version & reportingYear
    def sort_key(f: EmissionFactorInput):
        region_score = 2 if f.region.lower() == region.lower() else (1 if f.region.lower() == "global" else 0)
        return (region_score, f.reportingYear, f.version)

    candidates.sort(key=sort_key, reverse=True)
    return candidates[0]


def calculate_single_activity(
    activity: ActivityInput, factors: List[EmissionFactorInput], region: str = "India"
) -> CalculationResultItem:
    """Calculate emissions E = AD * EF for one activity with strict validation."""
    if activity.quantity < 0:
        return CalculationResultItem(
            activityId=activity.activityId,
            status="rejected_invalid_input",
            errorMessage="Activity quantity cannot be negative.",
            activityQuantity=activity.quantity,
            activityUnit=activity.unit,
            reportingPeriod=activity.reportingPeriod,
        )

    if not is_unit_compatible_with_activity(activity.activityType, activity.unit):
        return CalculationResultItem(
            activityId=activity.activityId,
            status="rejected_invalid_input",
            errorMessage=f"Incompatible unit '{activity.unit}' for activity type '{activity.activityType}'.",
            activityQuantity=activity.quantity,
            activityUnit=activity.unit,
            reportingPeriod=activity.reportingPeriod,
        )

    factor = select_emission_factor(activity, factors, region=region)
    if factor is None:
        return CalculationResultItem(
            activityId=activity.activityId,
            status="incomplete_missing_factor",
            errorMessage=f"No matching emission factor found for {activity.activityType} ({_resolve_subtype(activity) or 'default'}). Marked incomplete rather than zero.",
            activityQuantity=activity.quantity,
            activityUnit=activity.unit,
            reportingPeriod=activity.reportingPeriod,
        )

    converted = convert_quantity(activity.quantity, activity.unit, factor.expectedActivityUnit)
    if converted is None:
        return CalculationResultItem(
            activityId=activity.activityId,
            status="rejected_invalid_input",
            errorMessage=f"Cannot convert '{activity.unit}' to factor unit '{factor.expectedActivityUnit}'.",
            activityQuantity=activity.quantity,
            activityUnit=activity.unit,
            reportingPeriod=activity.reportingPeriod,
        )

    emissions_kg = round(converted * factor.value, 4)
    data_quality = "estimated" if factor.scope == 3 else factor.dataQuality

    return CalculationResultItem(
        activityId=activity.activityId,
        status="calculated",
        scope=factor.scope,
        activityQuantity=activity.quantity,
        activityUnit=normalize_unit(activity.unit),
        normalizedQuantity=round(converted, 4),
        normalizedUnit=factor.expectedActivityUnit,
        emissionFactor={
            "factorId": factor.factorId,
            "code": factor.code,
            "name": factor.name,
            "value": factor.value,
            "unit": factor.unit,
            "version": factor.version,
            "reportingYear": factor.reportingYear,
        },
        emissionsValue=emissions_kg,
        emissionsUnit="kgCO2e",
        calculationMethod="activity_based" if factor.scope in (1, 2) else "quantity_based_estimate",
        dataQuality=data_quality,
        reportingPeriod=activity.reportingPeriod,
    )
