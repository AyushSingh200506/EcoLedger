"""Core carbon footprint calculation engine (Scope 1, 2, and 3)."""

import calendar
import re
from datetime import datetime, timezone
from typing import List, Optional, Tuple
from pydantic import BaseModel, Field, field_validator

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
    sourceName: Optional[str] = None
    sourceUrl: Optional[str] = None
    sourceReference: Optional[str] = None
    sourceStatus: Optional[str] = None
    verificationStatus: Optional[str] = None
    validFrom: Optional[str] = None
    validTo: Optional[str] = None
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

    @field_validator("reportingPeriod")
    @classmethod
    def validate_reporting_period(cls, value: str) -> str:
        cleaned = value.strip() if isinstance(value, str) else ""
        if not _is_valid_calendar_period(cleaned):
            raise ValueError("reportingPeriod must be in YYYY-MM format with calendar month 01-12")
        return cleaned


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
    warning: Optional[str] = None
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


CANONICAL_PERIOD_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])\Z")


def _is_valid_calendar_period(value: Optional[str]) -> bool:
    return isinstance(value, str) and bool(CANONICAL_PERIOD_RE.match(value.strip()))


def _parse_iso_dt(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        cleaned = value.strip()
        if cleaned.endswith("Z"):
            cleaned = cleaned[:-1] + "+00:00"
        dt = datetime.fromisoformat(cleaned)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _parse_period_bounds(reporting_period: str) -> Tuple[Optional[datetime], Optional[datetime], Optional[int]]:
    if not _is_valid_calendar_period(reporting_period):
        return None, None, None
    parts = reporting_period.strip().split("-")
    try:
        year = int(parts[0])
        month = int(parts[1])
        last_day = calendar.monthrange(year, month)[1]
        start = datetime(year, month, 1, 0, 0, 0, tzinfo=timezone.utc)
        end = datetime(year, month, last_day, 23, 59, 59, tzinfo=timezone.utc)
        return start, end, year
    except (ValueError, IndexError):
        return None, None, None


def _is_factor_valid_for_period(
    factor: EmissionFactorInput,
    period_start: Optional[datetime],
    period_end: Optional[datetime],
    activity_year: Optional[int],
) -> bool:
    vf = _parse_iso_dt(factor.validFrom)
    vt = _parse_iso_dt(factor.validTo)
    if vf is not None or vt is not None:
        if period_start is None or period_end is None:
            return True
        if vf is not None and vf > period_end:
            return False
        if vt is not None and vt < period_start:
            return False
        return True
    if activity_year is not None:
        return factor.reportingYear == activity_year
    return True


def _is_factor_earlier(
    factor: EmissionFactorInput,
    period_start: Optional[datetime],
    activity_year: Optional[int],
) -> bool:
    vt = _parse_iso_dt(factor.validTo)
    vf = _parse_iso_dt(factor.validFrom)
    if period_start is not None:
        if vt is not None:
            return vt < period_start
        if vf is not None:
            return vf < period_start
    if activity_year is not None:
        return factor.reportingYear < activity_year
    return False


def select_emission_factor_with_validity(
    activity: ActivityInput, factors: List[EmissionFactorInput], region: str = "India"
) -> Tuple[Optional[EmissionFactorInput], bool]:
    """Select the best matching emission factor respecting validFrom/validTo validity."""
    target_sub = _resolve_subtype(activity)
    if activity.activityType in ("fuel", "purchased_material") and not target_sub:
        return None, False

    candidates = [
        f
        for f in factors
        if f.activityType == activity.activityType
        and (not target_sub or (f.subType or "").strip().lower() == target_sub)
    ]
    if not candidates:
        return None, False

    p_start, p_end, act_year = _parse_period_bounds(activity.reportingPeriod)

    def region_score(f: EmissionFactorInput) -> int:
        if f.region.lower() == region.lower():
            return 2
        if f.region.lower() == "global":
            return 1
        return 0

    covering = [f for f in candidates if _is_factor_valid_for_period(f, p_start, p_end, act_year)]
    if covering:
        covering.sort(key=lambda f: (region_score(f), f.reportingYear, f.version), reverse=True)
        return covering[0], False

    earlier = [f for f in candidates if _is_factor_earlier(f, p_start, act_year)]
    if earlier:
        def earlier_key(f: EmissionFactorInput):
            vt = _parse_iso_dt(f.validTo)
            vf = _parse_iso_dt(f.validFrom)
            ts = (vt or vf).timestamp() if (vt or vf) else 0.0
            return (region_score(f), ts, f.reportingYear, f.version)

        earlier.sort(key=earlier_key, reverse=True)
        return earlier[0], True

    # Only future factors exist
    def future_key(f: EmissionFactorInput):
        vf = _parse_iso_dt(f.validFrom)
        ts = vf.timestamp() if vf else float("inf")
        return (region_score(f), -ts, -f.reportingYear, f.version)

    candidates.sort(key=future_key, reverse=True)
    return candidates[0], True


def select_emission_factor(
    activity: ActivityInput, factors: List[EmissionFactorInput], region: str = "India"
) -> Optional[EmissionFactorInput]:
    """Select the best matching emission factor by activityType, subType, region, and validity."""
    factor, _ = select_emission_factor_with_validity(activity, factors, region=region)
    return factor


def calculate_single_activity(
    activity: ActivityInput, factors: List[EmissionFactorInput], region: str = "India"
) -> CalculationResultItem:
    """Calculate emissions E = AD * EF for one activity with strict validation."""
    if not _is_valid_calendar_period(activity.reportingPeriod):
        return CalculationResultItem(
            activityId=activity.activityId,
            status="rejected_invalid_input",
            errorMessage=f"Invalid reportingPeriod '{activity.reportingPeriod}'. Expected YYYY-MM with month 01-12.",
            activityQuantity=activity.quantity,
            activityUnit=activity.unit,
            reportingPeriod=activity.reportingPeriod,
        )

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

    if activity.activityType in ("fuel", "purchased_material") and not _resolve_subtype(activity):
        return CalculationResultItem(
            activityId=activity.activityId,
            status="incomplete_missing_factor",
            errorMessage="sub-type required",
            activityQuantity=activity.quantity,
            activityUnit=activity.unit,
            reportingPeriod=activity.reportingPeriod,
        )

    factor, year_mismatch = select_emission_factor_with_validity(activity, factors, region=region)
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
    ef_status = factor.verificationStatus or factor.sourceStatus or "verified"
    is_unverified = ef_status == "TODO_VERIFY"
    if year_mismatch or factor.scope == 3 or factor.dataQuality == "estimated" or is_unverified:
        data_quality = "estimated"
    else:
        data_quality = factor.dataQuality
    warning_msg = "factor year mismatch" if year_mismatch else None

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
            "region": factor.region,
            "value": factor.value,
            "unit": factor.unit,
            "version": factor.version,
            "reportingYear": factor.reportingYear,
            "sourceName": factor.sourceName,
            "sourceUrl": factor.sourceUrl,
            "sourceReference": factor.sourceReference,
            "sourceStatus": ef_status,
            "verificationStatus": ef_status,
            "unverified": is_unverified,
            "dataQuality": factor.dataQuality,
        },
        emissionsValue=emissions_kg,
        emissionsUnit="kgCO2e",
        calculationMethod="activity_based" if factor.scope in (1, 2) else "quantity_based_estimate",
        dataQuality=data_quality,
        warning=warning_msg,
        reportingPeriod=activity.reportingPeriod,
    )
