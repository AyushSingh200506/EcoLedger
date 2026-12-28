"""Manufacturing recommendation rules driven by the validated measure library."""

from typing import Dict, List, Optional, Tuple, Union
from pydantic import BaseModel, Field

from app.recommendations.defaults import RecommendationFactors, resolve_factors
from app.recommendations.measures import (
    MeasureDefinition,
    SourceReference,
    TripleValue,
    format_source_display,
    get_measure_assumptions_status,
    load_measure_library,
)
from app.recommendations.uncertainty import (
    DEFAULT_PAYBACK_CAP_MONTHS,
    RangeTriple,
    UncertaintyRanges,
    simulate_measure_uncertainty,
)


DEFAULT_STEEL_SAVINGS_PER_KG_INR: float = 2.5  # ASSUMPTION: illustrative net procurement saving per kg switched
DEFAULT_ELEC_TARIFF_INR: float = 8.4  # ASSUMPTION: fallback grid tariff when bill cost is omitted
DEFAULT_DIESEL_TARIFF_INR: float = 90.0  # ASSUMPTION: fallback diesel price when invoice cost is omitted


class AssumptionDetail(BaseModel):
    parameter: str
    low: float
    likely: float
    high: float
    unit: str
    source: Union[SourceReference, str]
    sourceDisplay: str


class RecommendationCandidate(BaseModel):
    code: str
    title: str
    category: str
    problemIdentified: str
    description: str
    estimatedInvestment: float
    annualCostSavings: float
    annualEmissionReduction: float  # kgCO2e/year
    paybackMonths: Optional[float] = None
    roiPct: float
    feasibilityScore: float  # 0-100
    priorityScore: float = 0.0
    financialScore: float = 0.0
    carbonScore: float = 0.0
    group: Optional[str] = None
    reductionFraction: Optional[float] = None
    excludes: List[str] = Field(default_factory=list)
    ranges: Optional[UncertaintyRanges] = None
    probabilityPaybackUnderCap: Optional[float] = None
    assumptionsStatus: str = "unverified"
    assumptionDetails: List[AssumptionDetail] = Field(default_factory=list)
    triples: Dict[str, RangeTriple] = Field(default_factory=dict)


def _round_capex(val: float, round_to: Optional[int]) -> float:
    if not round_to or round_to <= 0:
        return round(val, 2)
    if round_to == 100:
        return round(val, -2)
    if round_to == 1000:
        return round(val, -3)
    return round(val / round_to) * round_to


def _compute_capex_triple(
    triple: TripleValue,
    monthly_elec_kwh: float,
    monthly_diesel_l: float,
    kwh_saved_likely: float,
) -> RangeTriple:
    basis = triple.basis or "fixed_inr"
    round_to = triple.roundTo
    if basis == "inr_per_monthly_kwh":
        min_likely = triple.minInr or 0.0
        scale_low = (triple.low / triple.likely) if triple.likely > 0 else 1.0
        scale_high = (triple.high / triple.likely) if triple.likely > 0 else 1.0
        low = _round_capex(max(min_likely * scale_low, monthly_elec_kwh * triple.low), round_to)
        likely = _round_capex(max(min_likely, monthly_elec_kwh * triple.likely), round_to)
        high = _round_capex(max(min_likely * scale_high, monthly_elec_kwh * triple.high), round_to)
        return RangeTriple(low=low, likely=likely, high=max(likely, high))

    if basis == "inr_per_monthly_litre":
        min_likely = triple.minInr or 0.0
        scale_low = (triple.low / triple.likely) if triple.likely > 0 else 1.0
        scale_high = (triple.high / triple.likely) if triple.likely > 0 else 1.0
        low = _round_capex(max(min_likely * scale_low, monthly_diesel_l * triple.low), round_to)
        likely = _round_capex(max(min_likely, monthly_diesel_l * triple.likely), round_to)
        high = _round_capex(max(min_likely * scale_high, monthly_diesel_l * triple.high), round_to)
        return RangeTriple(low=low, likely=likely, high=max(likely, high))

    if basis == "inr_per_kwp":
        kwh_per_kwp = triple.kwhPerKwpYear or 1400.0
        min_kwp = triple.minKwp or 1.0
        kw_size = max(min_kwp, round(kwh_saved_likely / kwh_per_kwp, 1))
        low = _round_capex(kw_size * triple.low, round_to)
        likely = _round_capex(kw_size * triple.likely, round_to)
        high = _round_capex(kw_size * triple.high, round_to)
        return RangeTriple(low=low, likely=likely, high=max(likely, high))

    return RangeTriple(low=round(triple.low, 2), likely=round(triple.likely, 2), high=round(triple.high, 2))


def _trigger_matches(
    measure: MeasureDefinition,
    monthly_elec_kwh: float,
    monthly_diesel_l: float,
    monthly_steel_kg: float,
    monthly_plastic_kg: float,
) -> bool:
    metric = measure.trigger.metric
    thresh = measure.trigger.minThreshold
    if metric == "monthly_electricity_kwh":
        return monthly_elec_kwh >= thresh
    if metric == "monthly_diesel_litres":
        return monthly_diesel_l >= thresh
    if metric == "monthly_steel_kg":
        return monthly_steel_kg >= thresh
    if metric == "monthly_steel_plus_plastic_kg":
        return (monthly_steel_kg + monthly_plastic_kg) >= thresh
    if metric == "monthly_energy_active":
        return monthly_elec_kwh > thresh or monthly_diesel_l > thresh
    return False


def _evaluate_measure(
    measure: MeasureDefinition,
    monthly_elec_kwh: float,
    elec_rate: float,
    monthly_diesel_l: float,
    diesel_rate: float,
    monthly_steel_kg: float,
    monthly_plastic_kg: float,
    grid_ef: float,
    diesel_ef: float,
    steel_virgin_ef: float,
    steel_recycled_ef: float,
    plastic_ef: float,
    steel_savings_per_kg_inr: float,
    payback_cap_months: Optional[float],
    using_fallback_elec_rate: bool = False,
    using_fallback_diesel_rate: bool = False,
) -> RecommendationCandidate:
    annual_elec_kwh = monthly_elec_kwh * 12.0
    annual_diesel_l = monthly_diesel_l * 12.0
    annual_steel_kg = monthly_steel_kg * 12.0
    annual_plastic_kg = monthly_plastic_kg * 12.0

    ef_triple = measure.emissionReductionFraction
    sav_triple = measure.annualSavingFraction

    if measure.id in ("LED_RETROFIT", "MACHINE_VFD_OPT", "ROOFTOP_SOLAR"):
        kwh_low = round(annual_elec_kwh * ef_triple.low, 1)
        kwh_likely = round(annual_elec_kwh * ef_triple.likely, 1)
        kwh_high = round(annual_elec_kwh * ef_triple.high, 1)

        co2_triple = RangeTriple(
            low=round(kwh_low * grid_ef, 1),
            likely=round(kwh_likely * grid_ef, 1),
            high=round(kwh_high * grid_ef, 1),
        )
        saving_triple = RangeTriple(
            low=round(annual_elec_kwh * sav_triple.low * elec_rate, 0),
            likely=round(annual_elec_kwh * sav_triple.likely * elec_rate, 0),
            high=round(annual_elec_kwh * sav_triple.high * elec_rate, 0),
        )
        capex_triple = _compute_capex_triple(measure.capex, monthly_elec_kwh, monthly_diesel_l, kwh_likely)
        kwh_per_kwp = measure.capex.kwhPerKwpYear or 1400.0
        min_kwp = measure.capex.minKwp or 5.0
        kw_size = max(min_kwp, round(kwh_likely / kwh_per_kwp, 1))
        reduction_fraction = ef_triple.likely

    elif measure.id == "DIESEL_GEN_REDUCTION":
        l_low = round(annual_diesel_l * ef_triple.low, 1)
        l_likely = round(annual_diesel_l * ef_triple.likely, 1)
        l_high = round(annual_diesel_l * ef_triple.high, 1)

        co2_triple = RangeTriple(
            low=round(l_low * diesel_ef, 1),
            likely=round(l_likely * diesel_ef, 1),
            high=round(l_high * diesel_ef, 1),
        )
        saving_triple = RangeTriple(
            low=round(annual_diesel_l * sav_triple.low * diesel_rate, 0),
            likely=round(annual_diesel_l * sav_triple.likely * diesel_rate, 0),
            high=round(annual_diesel_l * sav_triple.high * diesel_rate, 0),
        )
        capex_triple = _compute_capex_triple(measure.capex, monthly_elec_kwh, monthly_diesel_l, 0.0)
        kw_size = 0.0
        reduction_fraction = ef_triple.likely

    elif measure.id == "RECYCLED_STEEL_SOURCING":
        delta_ef = max(0.0, steel_virgin_ef - steel_recycled_ef)
        co2_triple = RangeTriple(
            low=round(annual_steel_kg * ef_triple.low * delta_ef, 1),
            likely=round(annual_steel_kg * ef_triple.likely * delta_ef, 1),
            high=round(annual_steel_kg * ef_triple.high * delta_ef, 1),
        )
        saving_triple = RangeTriple(
            low=round(annual_steel_kg * sav_triple.low * steel_savings_per_kg_inr, 0),
            likely=round(annual_steel_kg * sav_triple.likely * steel_savings_per_kg_inr, 0),
            high=round(annual_steel_kg * sav_triple.high * steel_savings_per_kg_inr, 0),
        )
        capex_triple = _compute_capex_triple(measure.capex, monthly_elec_kwh, monthly_diesel_l, 0.0)
        kw_size = 0.0
        reduction_fraction = ef_triple.likely

    elif measure.id == "MATERIAL_WASTE_REDUCTION":
        pmult = ef_triple.plasticMultiplier or 1.0
        s_price = sav_triple.steelPricePerKgInr or 0.0
        p_price = sav_triple.plasticPricePerKgInr or 0.0
        smult = sav_triple.plasticMultiplier or pmult

        def _mat_co2(frac: float) -> float:
            steel_s = round(annual_steel_kg * frac, 1)
            plastic_s = round(annual_plastic_kg * frac * pmult, 1)
            return round(steel_s * steel_virgin_ef + plastic_s * plastic_ef, 1)

        def _mat_sav(frac: float) -> float:
            steel_s = round(annual_steel_kg * frac, 1)
            plastic_s = round(annual_plastic_kg * frac * smult, 1)
            return round(steel_s * s_price + plastic_s * p_price, 0)

        co2_triple = RangeTriple(
            low=_mat_co2(ef_triple.low),
            likely=_mat_co2(ef_triple.likely),
            high=_mat_co2(ef_triple.high),
        )
        saving_triple = RangeTriple(
            low=_mat_sav(sav_triple.low),
            likely=_mat_sav(sav_triple.likely),
            high=_mat_sav(sav_triple.high),
        )
        capex_triple = _compute_capex_triple(measure.capex, monthly_elec_kwh, monthly_diesel_l, 0.0)
        kw_size = 0.0
        reduction_fraction = None

    else:  # PREVENTIVE_MAINTENANCE and general energy measures
        def _energy_co2(frac: float) -> float:
            kwh_s = round(annual_elec_kwh * frac, 1)
            l_s = round(annual_diesel_l * frac, 1)
            return round(kwh_s * grid_ef + l_s * diesel_ef, 1)

        def _energy_sav(frac: float) -> float:
            kwh_s = round(annual_elec_kwh * frac, 1)
            l_s = round(annual_diesel_l * frac, 1)
            return round(kwh_s * elec_rate + l_s * diesel_rate, 0)

        co2_triple = RangeTriple(
            low=_energy_co2(ef_triple.low),
            likely=_energy_co2(ef_triple.likely),
            high=_energy_co2(ef_triple.high),
        )
        saving_triple = RangeTriple(
            low=_energy_sav(sav_triple.low),
            likely=_energy_sav(sav_triple.likely),
            high=_energy_sav(sav_triple.high),
        )
        capex_triple = _compute_capex_triple(measure.capex, monthly_elec_kwh, monthly_diesel_l, 0.0)
        kw_size = 0.0
        reduction_fraction = None

    capex = capex_triple.likely
    cost_saved = saving_triple.likely
    co2_saved = co2_triple.likely
    payback = round((capex / cost_saved) * 12.0, 1) if cost_saved > 0 else (0.0 if capex == 0 else None)
    roi = round((cost_saved / capex) * 100.0, 1) if capex > 0 else 0.0

    uncertainty = simulate_measure_uncertainty(
        capex=capex_triple,
        annual_saving=saving_triple,
        annual_co2=co2_triple,
        payback_cap_months=payback_cap_months,
    )

    delta_steel_ef = max(0.0, steel_virgin_ef - steel_recycled_ef)
    fmt_ctx = {
        "monthlyElectricityKwh": monthly_elec_kwh,
        "monthlyDieselLitres": monthly_diesel_l,
        "monthlySteelKg": monthly_steel_kg,
        "monthlyPlasticKg": monthly_plastic_kg,
        "monthlyScope2Kg": round(monthly_elec_kwh * grid_ef, 0),
        "monthlyScope1Kg": round(monthly_diesel_l * diesel_ef, 0),
        "kwSize": kw_size,
        "steelVirginEf": steel_virgin_ef,
        "steelRecycledEf": steel_recycled_ef,
        "deltaSteelEf": delta_steel_ef,
    }

    title = measure.name.format(**fmt_ctx)
    problem = measure.problemTemplate.format(**fmt_ctx) if measure.problemTemplate else ""
    description = measure.descriptionTemplate.format(**fmt_ctx) if measure.descriptionTemplate else ""

    assumption_details = [
        AssumptionDetail(
            parameter="CAPEX",
            low=capex_triple.low,
            likely=capex_triple.likely,
            high=capex_triple.high,
            unit="INR",
            source=measure.capex.source,
            sourceDisplay=format_source_display(measure.capex.source),
        ),
        AssumptionDetail(
            parameter="Annual Saving Fraction",
            low=sav_triple.low,
            likely=sav_triple.likely,
            high=sav_triple.high,
            unit="fraction",
            source=sav_triple.source,
            sourceDisplay=format_source_display(sav_triple.source),
        ),
        AssumptionDetail(
            parameter="Emission Reduction Fraction",
            low=ef_triple.low,
            likely=ef_triple.likely,
            high=ef_triple.high,
            unit="fraction",
            source=ef_triple.source,
            sourceDisplay=format_source_display(ef_triple.source),
        ),
    ]
    if using_fallback_elec_rate and measure.id in ("LED_RETROFIT", "MACHINE_VFD_OPT", "ROOFTOP_SOLAR", "PREVENTIVE_MAINTENANCE"):
        assumption_details.append(
            AssumptionDetail(
                parameter="Electricity Tariff (Fallback)",
                low=elec_rate,
                likely=elec_rate,
                high=elec_rate,
                unit="INR/kWh",
                source="TODO_VERIFY",
                sourceDisplay=f"ASSUMPTION: illustrative electricity price per kWh fallback ({elec_rate} INR/kWh) when invoice cost is omitted",
            )
        )
    if using_fallback_diesel_rate and measure.id in ("DIESEL_GEN_REDUCTION", "PREVENTIVE_MAINTENANCE"):
        assumption_details.append(
            AssumptionDetail(
                parameter="Diesel Price (Fallback)",
                low=diesel_rate,
                likely=diesel_rate,
                high=diesel_rate,
                unit="INR per litre",
                source="TODO_VERIFY",
                sourceDisplay=f"ASSUMPTION: illustrative diesel price per litre fallback ({diesel_rate} INR/litre) when invoice cost is omitted",
            )
        )

    return RecommendationCandidate(
        code=measure.id,
        title=title,
        category=measure.category,
        problemIdentified=problem,
        description=description,
        estimatedInvestment=capex,
        annualCostSavings=cost_saved,
        annualEmissionReduction=co2_saved,
        paybackMonths=payback,
        roiPct=roi,
        feasibilityScore=measure.feasibilityScore,
        group=measure.group,
        excludes=measure.excludes,
        reductionFraction=reduction_fraction,
        ranges=uncertainty.ranges,
        probabilityPaybackUnderCap=uncertainty.probabilityPaybackUnderCap,
        assumptionsStatus=get_measure_assumptions_status(measure),
        assumptionDetails=assumption_details,
        triples={
            "capex": capex_triple,
            "annualSaving": saving_triple,
            "annualCo2": co2_triple,
        },
    )


def generate_candidates_with_meta(
    monthly_electricity_kwh: float,
    monthly_electricity_cost_inr: float,
    monthly_diesel_litres: float,
    monthly_diesel_cost_inr: float,
    monthly_steel_kg: float,
    monthly_plastic_kg: float,
    total_monthly_emissions_kg: float,
    units_produced_monthly: float,
    factors: Optional[RecommendationFactors] = None,
    steel_savings_per_kg_inr: float = DEFAULT_STEEL_SAVINGS_PER_KG_INR,
    measures: Optional[List[MeasureDefinition]] = None,
    payback_cap_months: Optional[float] = DEFAULT_PAYBACK_CAP_MONTHS,
) -> Tuple[List[RecommendationCandidate], bool, List[str]]:
    """Evaluate manufacturing data against the measure library and compute Monte Carlo ranges."""
    resolved, used_defaults, defaults_used = resolve_factors(factors)
    grid_ef = resolved["gridKgPerKwh"]
    diesel_ef = resolved["dieselKgPerLitre"]
    steel_virgin_ef = resolved["steelVirginKgPerKg"]
    steel_recycled_ef = resolved["steelRecycledKgPerKg"]
    plastic_ef = resolved["plasticKgPerKg"]

    using_fallback_elec_rate = not (monthly_electricity_kwh > 0 and monthly_electricity_cost_inr > 0)
    using_fallback_diesel_rate = not (monthly_diesel_litres > 0 and monthly_diesel_cost_inr > 0)
    elec_rate = (
        (monthly_electricity_cost_inr / monthly_electricity_kwh)
        if not using_fallback_elec_rate
        else DEFAULT_ELEC_TARIFF_INR
    )
    diesel_rate = (
        (monthly_diesel_cost_inr / monthly_diesel_litres)
        if not using_fallback_diesel_rate
        else DEFAULT_DIESEL_TARIFF_INR
    )

    library = measures if measures is not None else load_measure_library()
    candidates: List[RecommendationCandidate] = []

    for measure in library:
        if not _trigger_matches(
            measure,
            monthly_elec_kwh=monthly_electricity_kwh,
            monthly_diesel_l=monthly_diesel_litres,
            monthly_steel_kg=monthly_steel_kg,
            monthly_plastic_kg=monthly_plastic_kg,
        ):
            continue
        candidates.append(
            _evaluate_measure(
                measure=measure,
                monthly_elec_kwh=monthly_electricity_kwh,
                elec_rate=elec_rate,
                monthly_diesel_l=monthly_diesel_litres,
                diesel_rate=diesel_rate,
                monthly_steel_kg=monthly_steel_kg,
                monthly_plastic_kg=monthly_plastic_kg,
                grid_ef=grid_ef,
                diesel_ef=diesel_ef,
                steel_virgin_ef=steel_virgin_ef,
                steel_recycled_ef=steel_recycled_ef,
                plastic_ef=plastic_ef,
                steel_savings_per_kg_inr=steel_savings_per_kg_inr,
                payback_cap_months=payback_cap_months,
                using_fallback_elec_rate=using_fallback_elec_rate,
                using_fallback_diesel_rate=using_fallback_diesel_rate,
            )
        )

    return candidates, used_defaults, defaults_used


def generate_candidates(
    monthly_electricity_kwh: float,
    monthly_electricity_cost_inr: float,
    monthly_diesel_litres: float,
    monthly_diesel_cost_inr: float,
    monthly_steel_kg: float,
    monthly_plastic_kg: float,
    total_monthly_emissions_kg: float,
    units_produced_monthly: float,
    factors: Optional[RecommendationFactors] = None,
    steel_savings_per_kg_inr: float = DEFAULT_STEEL_SAVINGS_PER_KG_INR,
    measures: Optional[List[MeasureDefinition]] = None,
    payback_cap_months: Optional[float] = DEFAULT_PAYBACK_CAP_MONTHS,
) -> List[RecommendationCandidate]:
    """Evaluate manufacturing data against improvement triggers and compute ROI/CO2 benefits."""
    candidates, _, _ = generate_candidates_with_meta(
        monthly_electricity_kwh=monthly_electricity_kwh,
        monthly_electricity_cost_inr=monthly_electricity_cost_inr,
        monthly_diesel_litres=monthly_diesel_litres,
        monthly_diesel_cost_inr=monthly_diesel_cost_inr,
        monthly_steel_kg=monthly_steel_kg,
        monthly_plastic_kg=monthly_plastic_kg,
        total_monthly_emissions_kg=total_monthly_emissions_kg,
        units_produced_monthly=units_produced_monthly,
        factors=factors,
        steel_savings_per_kg_inr=steel_savings_per_kg_inr,
        measures=measures,
        payback_cap_months=payback_cap_months,
    )
    return candidates
