"""Scope-wise aggregation, hotspot ranking, and carbon intensity calculations."""

from typing import Dict, List, Optional
from pydantic import BaseModel

from app.carbon.calculator import ActivityInput, CalculationResultItem


class HotspotItem(BaseModel):
    label: str
    activityType: str
    scope: int
    emissionsKg: float
    sharePct: float


class AggregationSummary(BaseModel):
    scope1Kg: float
    scope2Kg: float
    scope3Kg: float
    totalKg: float
    scope1SharePct: float
    scope2SharePct: float
    scope3SharePct: float
    unitsProduced: float
    carbonIntensityKgPerUnit: Optional[float] = None
    incompleteCount: int
    rejectedCount: int
    hotspots: List[HotspotItem]


def aggregate_emissions(
    activities: List[ActivityInput],
    results: List[CalculationResultItem],
    units_produced: float = 0.0,
) -> AggregationSummary:
    """Aggregate calculated emissions by Scope 1/2/3, compute shares, hotspots, and CI."""
    activity_map: Dict[str, ActivityInput] = {a.activityId: a for a in activities}
    s1 = s2 = s3 = 0.0
    incomplete = 0
    rejected = 0
    bucket: Dict[str, HotspotItem] = {}

    for res in results:
        if res.status == "incomplete_missing_factor":
            incomplete += 1
            continue
        if res.status == "rejected_invalid_input":
            rejected += 1
            continue

        val = res.emissionsValue
        if res.scope == 1:
            s1 += val
        elif res.scope == 2:
            s2 += val
        elif res.scope == 3:
            s3 += val

        act = activity_map.get(res.activityId)
        sub = ""
        act_type = "unknown"
        if act:
            act_type = act.activityType
            sub = act.subType or act.fuelType or act.materialType or act.category or act_type
        label = sub.replace("_", " ").title() if sub else act_type.title()
        key = f"{res.scope}:{act_type}:{sub}"
        if key not in bucket:
            bucket[key] = HotspotItem(
                label=label,
                activityType=act_type,
                scope=res.scope or 3,
                emissionsKg=0.0,
                sharePct=0.0,
            )
        bucket[key].emissionsKg += val

    raw_total = s1 + s2 + s3
    total = round(raw_total, 2)

    def pct(part: float) -> float:
        return round((part / raw_total) * 100.0, 2) if raw_total > 0 else 0.0

    hotspots = sorted(bucket.values(), key=lambda x: x.emissionsKg, reverse=True)
    for h in hotspots:
        h.sharePct = pct(h.emissionsKg)
        h.emissionsKg = round(h.emissionsKg, 2)

    ci: Optional[float] = None
    if units_produced and units_produced > 0:
        ci = round(raw_total / units_produced, 4)

    return AggregationSummary(
        scope1Kg=round(s1, 2),
        scope2Kg=round(s2, 2),
        scope3Kg=round(s3, 2),
        totalKg=total,
        scope1SharePct=pct(s1),
        scope2SharePct=pct(s2),
        scope3SharePct=pct(s3),
        unitsProduced=units_produced,
        carbonIntensityKgPerUnit=ci,
        incompleteCount=incomplete,
        rejectedCount=rejected,
        hotspots=hotspots,
    )
