"""Budget-constrained portfolio optimizer, Pareto frontier, and What-if Simulator."""

import math
from typing import Any, Dict, List, Literal, Optional, Tuple
from pydantic import BaseModel, Field

from app.recommendations.defaults import RecommendationFactors, resolve_factors
from app.recommendations.uncertainty import (
    MeasureUncertaintyResult,
    PortfolioUncertaintyInput,
    RangeTriple,
    UNCERTAINTY_DISCLOSURE,
    simulate_portfolio_uncertainty,
)


DEFAULT_MODE: Literal["max_co2", "max_npv"] = "max_co2"
DEFAULT_MAX_PAYBACK_MONTHS: float = 48.0
DEFAULT_DISCOUNT_RATE: float = 0.10
DEFAULT_HORIZON_YEARS: int = 7
DEFAULT_MATERIAL_COST_SAVING_FRACTION: float = 0.04  # ASSUMPTION: illustrative default
EXACT_ENUMERATION_LIMIT: int = 16


class OptimizableAction(BaseModel):
    id: str
    title: str
    estimatedInvestment: float = Field(ge=0)
    annualEmissionReduction: float = Field(ge=0)
    annualCostSavings: float = Field(ge=0)
    priorityScore: float = 0.0
    group: Optional[str] = None
    reductionFraction: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    excludes: List[str] = Field(default_factory=list)
    capexTriple: Optional[RangeTriple] = None
    savingTriple: Optional[RangeTriple] = None
    co2Triple: Optional[RangeTriple] = None


class BudgetOptimizationResult(BaseModel):
    budget: float
    totalInvestment: float
    remainingBudget: float
    totalAnnualEmissionReductionKg: float
    totalAnnualCostSavingsInr: float
    selectedActions: List[OptimizableAction]


class SelectedActionContribution(BaseModel):
    id: str
    title: str
    estimatedInvestment: float
    annualEmissionReduction: float
    annualCostSavings: float
    marginalCo2Kg: float
    marginalSavingsInr: float
    marginalNpvInr: float
    group: Optional[str] = None


class PortfolioAssumptions(BaseModel):
    mode: str
    maxPaybackMonths: Optional[float]
    discountRate: float
    horizonYears: int
    annuityFactor: float
    isDefaultAssumptions: bool


class PortfolioOptimizationResult(BaseModel):
    budget: float
    mode: str
    totalInvestment: float
    remainingBudget: float
    totalAnnualEmissionReductionKg: float
    totalAnnualCostSavingsInr: float
    portfolioPaybackMonths: Optional[float] = None
    npv: float
    costPerTonneCo2: Optional[float] = None
    selectedIds: List[str]
    selectedActions: List[SelectedActionContribution]
    exact: bool
    assumptions: PortfolioAssumptions
    uncertainty: MeasureUncertaintyResult
    uncertaintyNote: str = UNCERTAINTY_DISCLOSURE


class ParetoPoint(BaseModel):
    capex: float
    co2Kg: float
    annualSavings: float
    paybackMonths: Optional[float] = None
    selectedIds: List[str]


class ParetoFrontierResult(BaseModel):
    points: List[ParetoPoint]
    maxCapex: float
    exact: bool
    assumptions: PortfolioAssumptions


def _annuity_factor(discount_rate: float, horizon_years: int) -> float:
    if horizon_years <= 0:
        return 0.0
    if discount_rate <= 0:
        return float(horizon_years)
    return (1.0 - (1.0 + discount_rate) ** (-horizon_years)) / discount_rate


def _build_exclusion_masks(actions: List[OptimizableAction]) -> List[int]:
    id_to_idx = {a.id: i for i, a in enumerate(actions)}
    masks = [0] * len(actions)
    for i, a in enumerate(actions):
        for ex_id in a.excludes:
            j = id_to_idx.get(ex_id)
            if j is not None and j != i:
                masks[i] |= (1 << j)
                masks[j] |= (1 << i)
    return masks


def _evaluate_subset(
    subset: List[OptimizableAction],
    annuity: float,
    horizon_years: int,
) -> Tuple[float, float, float, Optional[float], float, Optional[float]]:
    """
    Evaluate portfolio totals for `subset` accounting for multiplicative group overlap.
    Returns: (capex, co2_kg, annual_savings, payback_months, npv, cost_per_tonne_co2)
    """
    if not subset:
        return 0.0, 0.0, 0.0, 0.0, 0.0, None

    capex = sum(a.estimatedInvestment for a in subset)
    savings = 0.0
    grouped_savings: Dict[str, List[OptimizableAction]] = {}
    for action in subset:
        if action.group and action.reductionFraction:
            grouped_savings.setdefault(action.group, []).append(action)
        else:
            savings += action.annualCostSavings
    for actions in grouped_savings.values():
        sum_f = sum(a.reductionFraction or 0 for a in actions)
        remaining = math.prod(1 - (a.reductionFraction or 0) for a in actions)
        savings += sum(a.annualCostSavings for a in actions) * (1 - remaining) / sum_f

    ungrouped_co2 = 0.0
    grouped: Dict[str, List[OptimizableAction]] = {}
    for a in subset:
        if a.group and a.reductionFraction is not None and a.reductionFraction > 0:
            grouped.setdefault(a.group, []).append(a)
        else:
            ungrouped_co2 += a.annualEmissionReduction

    grouped_co2 = 0.0
    for grp_actions in grouped.values():
        if len(grp_actions) == 1:
            grouped_co2 += grp_actions[0].annualEmissionReduction
        else:
            sum_f = sum(a.reductionFraction or 0.0 for a in grp_actions)
            sum_e = sum(a.annualEmissionReduction for a in grp_actions)
            remaining_frac = 1.0
            for a in grp_actions:
                remaining_frac *= (1.0 - (a.reductionFraction or 0.0))
            combined_f = 1.0 - remaining_frac
            grouped_co2 += (sum_e * (combined_f / sum_f)) if sum_f > 0 else sum_e

    co2_kg = ungrouped_co2 + grouped_co2
    if capex == 0:
        payback: Optional[float] = 0.0
    elif savings > 0:
        payback = (capex / savings) * 12.0
    else:
        payback = None

    npv = savings * annuity - capex
    lifetime_tonnes = (co2_kg * horizon_years) / 1000.0
    cost_per_tonne = (capex / lifetime_tonnes) if lifetime_tonnes > 0 else None
    return capex, co2_kg, savings, payback, npv, cost_per_tonne


def _passes_payback(capex: float, payback: Optional[float], max_payback_months: Optional[float]) -> bool:
    if max_payback_months is None:
        return True
    if capex == 0:
        return True
    if payback is None:
        return False
    return payback <= max_payback_months + 1e-9


def _enumerate_valid_subsets(
    actions: List[OptimizableAction],
    max_budget: Optional[float],
    max_payback_months: Optional[float],
    annuity: float,
    horizon_years: int,
) -> List[Tuple[int, float, float, float, Optional[float], float, Optional[float]]]:
    """Enumerate all 2^n subsets once, filtering exclusions, optional budget, and payback cap."""
    n = len(actions)
    excl_masks = _build_exclusion_masks(actions)
    valid_excl = [False] * (1 << n)
    subset_cost = [0.0] * (1 << n)
    valid_excl[0] = True

    results: List[Tuple[int, float, float, float, Optional[float], float, Optional[float]]] = []
    results.append((0, 0.0, 0.0, 0.0, 0.0, 0.0, None))

    for mask in range(1, 1 << n):
        lsb = mask & -mask
        idx = lsb.bit_length() - 1
        prev = mask ^ lsb
        if not valid_excl[prev]:
            continue
        if prev & excl_masks[idx]:
            continue
        cost = subset_cost[prev] + actions[idx].estimatedInvestment
        if max_budget is not None and cost > max_budget + 1e-9:
            continue
        valid_excl[mask] = True
        subset_cost[mask] = cost

        subset = [actions[i] for i in range(n) if (mask & (1 << i))]
        capex, co2_kg, savings, payback, npv, cpt = _evaluate_subset(subset, annuity, horizon_years)
        if _passes_payback(capex, payback, max_payback_months):
            results.append((mask, capex, co2_kg, savings, payback, npv, cpt))

    return results


def _is_better_candidate(
    cand: Tuple[float, float, float],
    best: Tuple[float, float, float],
    mode: str,
) -> bool:
    """Compare (co2_kg, npv, capex) tuples under the active objective mode."""
    c_co2, c_npv, c_cap = cand
    b_co2, b_npv, b_cap = best
    if mode == "max_npv":
        if abs(c_npv - b_npv) > 1e-7:
            return c_npv > b_npv
        if abs(c_co2 - b_co2) > 1e-7:
            return c_co2 > b_co2
        return c_cap < b_cap
    # max_co2
    if abs(c_co2 - b_co2) > 1e-7:
        return c_co2 > b_co2
    if abs(c_npv - b_npv) > 1e-7:
        return c_npv > b_npv
    return c_cap < b_cap


def _solve_dp_approximate(
    actions: List[OptimizableAction],
    budget: float,
    mode: str,
    max_payback_months: Optional[float],
    annuity: float,
    horizon_years: int,
) -> List[OptimizableAction]:
    """Approximate 0/1 Knapsack DP quantized to Rs 100 units for >16 actions."""
    unit = 100.0
    cap = int(max(0.0, budget) // unit)
    n = len(actions)
    if cap <= 0:
        # Handle zero-capex actions when budget < 100
        chosen = [a for a in actions if a.estimatedInvestment <= budget + 1e-9]
    else:
        weights = [0 if a.estimatedInvestment <= 0 else max(1, int(math.ceil(a.estimatedInvestment / unit))) for a in actions]
        if mode == "max_npv":
            values = [a.annualCostSavings * annuity - a.estimatedInvestment for a in actions]
        else:
            values = [a.annualEmissionReduction + a.annualCostSavings * 1e-6 for a in actions]

        dp = [0.0] * (cap + 1)
        keep = [[False] * (cap + 1) for _ in range(n)]

        for i in range(n):
            w = weights[i]
            v = values[i]
            if w > cap or v <= 0:
                continue
            for c in range(cap, w - 1, -1):
                if dp[c - w] + v > dp[c]:
                    dp[c] = dp[c - w] + v
                    keep[i][c] = True

        chosen = []
        c = cap
        for i in range(n - 1, -1, -1):
            if keep[i][c]:
                chosen.append(actions[i])
                c -= weights[i]
        chosen.reverse()

    # Enforce mutual exclusions greedily by keeping higher value items
    excl_sets = {a.id: set(a.excludes) for a in actions}
    kept: List[OptimizableAction] = []
    # Sort descending by objective contribution so stronger items win conflicts
    score_fn = (
        (lambda x: x.annualCostSavings * annuity - x.estimatedInvestment)
        if mode == "max_npv"
        else (lambda x: x.annualEmissionReduction)
    )
    for a in sorted(chosen, key=score_fn, reverse=True):
        if any((a.id in excl_sets.get(k.id, set())) or (k.id in excl_sets.get(a.id, set())) for k in kept):
            continue
        kept.append(a)
    chosen = kept

    # Guard against rounding exceeding raw budget
    while sum(a.estimatedInvestment for a in chosen) > budget + 1e-9 and chosen:
        worst = min(chosen, key=score_fn)
        chosen.remove(worst)

    # Enforce payback cap if needed by removing worst payback item
    if max_payback_months is not None:
        while chosen:
            capex, _, savings, payback, _, _ = _evaluate_subset(chosen, annuity, horizon_years)
            if _passes_payback(capex, payback, max_payback_months):
                break
            worst_pb = max(
                chosen,
                key=lambda a: (a.estimatedInvestment / a.annualCostSavings) if a.annualCostSavings > 0 else float("inf"),
            )
            chosen.remove(worst_pb)

    return chosen


def optimize_portfolio(
    actions: List[OptimizableAction],
    budget: float,
    mode: str = DEFAULT_MODE,
    max_payback_months: Optional[float] = DEFAULT_MAX_PAYBACK_MONTHS,
    discount_rate: float = DEFAULT_DISCOUNT_RATE,
    horizon_years: int = DEFAULT_HORIZON_YEARS,
) -> PortfolioOptimizationResult:
    """
    Optimize action portfolio under budget, payback cap, exclusions, and group overlap.
    Uses exact enumeration for <= 16 actions and Rs 100 DP fallback above 16.
    """
    if mode not in ("max_co2", "max_npv"):
        raise ValueError("mode must be 'max_co2' or 'max_npv'")

    annuity = _annuity_factor(discount_rate, horizon_years)
    is_default = (
        mode == DEFAULT_MODE
        and max_payback_months == DEFAULT_MAX_PAYBACK_MONTHS
        and abs(discount_rate - DEFAULT_DISCOUNT_RATE) < 1e-9
        and horizon_years == DEFAULT_HORIZON_YEARS
    )
    assumptions = PortfolioAssumptions(
        mode=mode,
        maxPaybackMonths=max_payback_months,
        discountRate=discount_rate,
        horizonYears=horizon_years,
        annuityFactor=round(annuity, 4),
        isDefaultAssumptions=is_default,
    )

    if budget < 0 or not actions:
        empty_uncertainty = simulate_portfolio_uncertainty([], payback_cap_months=max_payback_months)
        return PortfolioOptimizationResult(
            budget=max(0.0, budget),
            mode=mode,
            totalInvestment=0.0,
            remainingBudget=max(0.0, budget),
            totalAnnualEmissionReductionKg=0.0,
            totalAnnualCostSavingsInr=0.0,
            portfolioPaybackMonths=0.0,
            npv=0.0,
            costPerTonneCo2=None,
            selectedIds=[],
            selectedActions=[],
            exact=len(actions) <= EXACT_ENUMERATION_LIMIT,
            assumptions=assumptions,
            uncertainty=empty_uncertainty,
            uncertaintyNote=UNCERTAINTY_DISCLOSURE,
        )

    n = len(actions)
    if n <= EXACT_ENUMERATION_LIMIT:
        exact = True
        candidates = _enumerate_valid_subsets(actions, budget, max_payback_months, annuity, horizon_years)
        best_row = candidates[0]
        for row in candidates[1:]:
            if _is_better_candidate((row[2], row[5], row[1]), (best_row[2], best_row[5], best_row[1]), mode):
                best_row = row
        best_mask = best_row[0]
        chosen = [actions[i] for i in range(n) if (best_mask & (1 << i))]
    else:
        exact = False
        chosen = _solve_dp_approximate(actions, budget, mode, max_payback_months, annuity, horizon_years)

    capex, co2_kg, savings, payback, npv, cost_per_tonne = _evaluate_subset(chosen, annuity, horizon_years)

    selected_contributions: List[SelectedActionContribution] = []
    for item in chosen:
        without = [a for a in chosen if a.id != item.id]
        _, w_co2, w_sav, _, w_npv, _ = _evaluate_subset(without, annuity, horizon_years)
        selected_contributions.append(
            SelectedActionContribution(
                id=item.id,
                title=item.title,
                estimatedInvestment=round(item.estimatedInvestment, 2),
                annualEmissionReduction=round(item.annualEmissionReduction, 2),
                annualCostSavings=round(item.annualCostSavings, 2),
                marginalCo2Kg=round(co2_kg - w_co2, 2),
                marginalSavingsInr=round(savings - w_sav, 2),
                marginalNpvInr=round(npv - w_npv, 2),
                group=item.group,
            )
        )

    mc_inputs = [
        PortfolioUncertaintyInput(
            id=item.id,
            capex=item.capexTriple
            or RangeTriple(low=item.estimatedInvestment, likely=item.estimatedInvestment, high=item.estimatedInvestment),
            annualSaving=item.savingTriple
            or RangeTriple(low=item.annualCostSavings, likely=item.annualCostSavings, high=item.annualCostSavings),
            annualCo2=item.co2Triple
            or RangeTriple(low=item.annualEmissionReduction, likely=item.annualEmissionReduction, high=item.annualEmissionReduction),
            group=item.group,
            reductionFraction=item.reductionFraction,
        )
        for item in chosen
    ]
    portfolio_uncertainty = simulate_portfolio_uncertainty(
        items=mc_inputs,
        payback_cap_months=max_payback_months,
    )

    return PortfolioOptimizationResult(
        budget=round(budget, 2),
        mode=mode,
        totalInvestment=round(capex, 2),
        remainingBudget=round(max(0.0, budget - capex), 2),
        totalAnnualEmissionReductionKg=round(co2_kg, 2),
        totalAnnualCostSavingsInr=round(savings, 2),
        portfolioPaybackMonths=round(payback, 2) if payback is not None else None,
        npv=round(npv, 2),
        costPerTonneCo2=round(cost_per_tonne, 2) if cost_per_tonne is not None else None,
        selectedIds=[a.id for a in chosen],
        selectedActions=selected_contributions,
        exact=exact,
        assumptions=assumptions,
        uncertainty=portfolio_uncertainty,
        uncertaintyNote=UNCERTAINTY_DISCLOSURE,
    )


def build_pareto_frontier(
    actions: List[OptimizableAction],
    max_payback_months: Optional[float] = DEFAULT_MAX_PAYBACK_MONTHS,
    discount_rate: float = DEFAULT_DISCOUNT_RATE,
    horizon_years: int = DEFAULT_HORIZON_YEARS,
    max_points: int = 30,
) -> ParetoFrontierResult:
    """Compute up to 30 Pareto-optimal (capex, co2Kg) portfolio points from one enumeration."""
    annuity = _annuity_factor(discount_rate, horizon_years)
    is_default = (
        max_payback_months == DEFAULT_MAX_PAYBACK_MONTHS
        and abs(discount_rate - DEFAULT_DISCOUNT_RATE) < 1e-9
        and horizon_years == DEFAULT_HORIZON_YEARS
    )
    assumptions = PortfolioAssumptions(
        mode="max_co2",
        maxPaybackMonths=max_payback_months,
        discountRate=discount_rate,
        horizonYears=horizon_years,
        annuityFactor=round(annuity, 4),
        isDefaultAssumptions=is_default,
    )

    total_capex = sum(a.estimatedInvestment for a in actions)
    n = len(actions)
    if n == 0:
        return ParetoFrontierResult(
            points=[ParetoPoint(capex=0.0, co2Kg=0.0, annualSavings=0.0, paybackMonths=0.0, selectedIds=[])],
            maxCapex=0.0,
            exact=True,
            assumptions=assumptions,
        )

    if n <= EXACT_ENUMERATION_LIMIT:
        exact = True
        candidates = _enumerate_valid_subsets(actions, None, max_payback_months, annuity, horizon_years)
        best_by_capex: Dict[float, Tuple[int, float, float, float, Optional[float]]] = {}
        for mask, capex, co2_kg, savings, payback, _, _ in candidates:
            key = round(capex, 2)
            prev = best_by_capex.get(key)
            if prev is None or co2_kg > prev[2] + 1e-7 or (abs(co2_kg - prev[2]) <= 1e-7 and savings > prev[3]):
                best_by_capex[key] = (mask, key, co2_kg, savings, payback)

        sorted_rows = sorted(best_by_capex.values(), key=lambda x: x[1])
        pareto_rows = []
        best_co2 = -1.0
        for row in sorted_rows:
            if row[2] > best_co2 + 1e-7 or row[1] == 0.0:
                best_co2 = max(best_co2, row[2])
                pareto_rows.append(row)

        points = [
            ParetoPoint(
                capex=round(row[1], 2),
                co2Kg=round(row[2], 2),
                annualSavings=round(row[3], 2),
                paybackMonths=round(row[4], 2) if row[4] is not None else None,
                selectedIds=[actions[i].id for i in range(n) if (row[0] & (1 << i))],
            )
            for row in pareto_rows
        ]
    else:
        exact = False
        steps = max(2, min(max_points, 30))
        points = []
        seen_capex = set()
        best_co2 = -1.0
        for s in range(steps):
            b = (total_capex * s) / (steps - 1) if steps > 1 else total_capex
            res = optimize_portfolio(
                actions,
                budget=b,
                mode="max_co2",
                max_payback_months=max_payback_months,
                discount_rate=discount_rate,
                horizon_years=horizon_years,
            )
            if res.totalInvestment in seen_capex:
                continue
            if res.totalAnnualEmissionReductionKg > best_co2 + 1e-7 or res.totalInvestment == 0.0:
                seen_capex.add(res.totalInvestment)
                best_co2 = max(best_co2, res.totalAnnualEmissionReductionKg)
                points.append(
                    ParetoPoint(
                        capex=res.totalInvestment,
                        co2Kg=res.totalAnnualEmissionReductionKg,
                        annualSavings=res.totalAnnualCostSavingsInr,
                        paybackMonths=res.portfolioPaybackMonths,
                        selectedIds=res.selectedIds,
                    )
                )

    if len(points) > max_points:
        sampled = [points[0]]
        inner_slots = max_points - 2
        for k in range(1, inner_slots + 1):
            idx = round(k * (len(points) - 1) / (inner_slots + 1))
            if points[idx] not in sampled:
                sampled.append(points[idx])
        if points[-1] not in sampled:
            sampled.append(points[-1])
        points = sampled[:max_points]

    return ParetoFrontierResult(
        points=points,
        maxCapex=round(total_capex, 2),
        exact=exact,
        assumptions=assumptions,
    )


def optimize_within_budget(
    actions: List[OptimizableAction], budget: float
) -> BudgetOptimizationResult:
    """Backward-compatible thin wrapper over optimize_portfolio."""
    portfolio = optimize_portfolio(
        actions=actions,
        budget=budget,
        mode="max_co2",
        max_payback_months=None,
    )
    action_by_id = {a.id: a for a in actions}
    return BudgetOptimizationResult(
        budget=portfolio.budget,
        totalInvestment=portfolio.totalInvestment,
        remainingBudget=portfolio.remainingBudget,
        totalAnnualEmissionReductionKg=portfolio.totalAnnualEmissionReductionKg,
        totalAnnualCostSavingsInr=portfolio.totalAnnualCostSavingsInr,
        selectedActions=[action_by_id[aid] for aid in portfolio.selectedIds if aid in action_by_id],
    )


class WhatIfInput(BaseModel):
    baselineScope1Kg: float = Field(ge=0)
    baselineScope2Kg: float = Field(ge=0)
    baselineScope3Kg: float = Field(ge=0)
    monthlyElectricityKwh: float = Field(ge=0, default=0)
    monthlyElectricityCostInr: float = Field(ge=0, default=0)
    monthlyDieselLitres: float = Field(ge=0, default=0)
    monthlyDieselCostInr: float = Field(ge=0, default=0)
    monthlySteelKg: float = Field(ge=0, default=0)
    monthlyMaterialCostInr: float = Field(ge=0, default=0)
    unitsProducedMonthly: float = Field(ge=0, default=0)
    electricityReductionPct: float = Field(ge=0, le=100, default=0)
    dieselReductionPct: float = Field(ge=0, le=100, default=0)
    materialSubstitutionPct: float = Field(ge=0, le=100, default=0)
    materialCostSavingsFraction: float = Field(ge=0, le=1, default=DEFAULT_MATERIAL_COST_SAVING_FRACTION)
    solarGenerationKwh: float = Field(ge=0, default=0)
    gridFactor: Optional[float] = Field(gt=0, default=None)
    factors: Optional[RecommendationFactors] = None


class WhatIfOutput(BaseModel):
    baselineTotalKg: float
    projectedScope1Kg: float
    projectedScope2Kg: float
    projectedScope3Kg: float
    projectedTotalKg: float
    monthlyEmissionReductionKg: float
    annualEmissionReductionKg: float
    reductionPct: float
    monthlyCostSavingsInr: float
    annualCostSavingsInr: float
    baselineIntensity: Optional[float] = None
    projectedIntensity: Optional[float] = None
    usedDefaults: bool = False
    defaultsUsed: List[str] = Field(default_factory=list)
    warnings: List[str] = Field(default_factory=list)
    assumptions: Dict[str, Any] = Field(default_factory=dict)


def simulate_what_if(inp: WhatIfInput) -> WhatIfOutput:
    """Compute projected Scope 1/2/3 emissions and INR cost savings from user levers."""
    factors_for_sim = inp.factors.model_copy() if inp.factors is not None else RecommendationFactors()
    if factors_for_sim.gridKgPerKwh is None and inp.gridFactor is not None:
        factors_for_sim.gridKgPerKwh = inp.gridFactor

    resolved, used_defaults, defaults_used = resolve_factors(
        factors_for_sim,
        keys=["gridKgPerKwh", "dieselKgPerLitre", "steelVirginKgPerKg", "steelRecycledKgPerKg"],
    )
    grid_ef = resolved["gridKgPerKwh"]
    steel_virgin_ef = resolved["steelVirginKgPerKg"]
    steel_recycled_ef = resolved["steelRecycledKgPerKg"]

    warnings: List[str] = []
    baseline_total = inp.baselineScope1Kg + inp.baselineScope2Kg + inp.baselineScope3Kg

    diesel_baseline_kg = min(inp.baselineScope1Kg,
                             inp.monthlyDieselLitres * resolved["dieselKgPerLitre"])
    diesel_saved_kg = diesel_baseline_kg * inp.dieselReductionPct / 100.0
    proj_s1 = inp.baselineScope1Kg - diesel_saved_kg

    # Scope 2 reduction: consistent kWh calculation for efficiency % + rooftop solar
    effective_elec_kwh = (
        inp.monthlyElectricityKwh
        if inp.monthlyElectricityKwh > 0
        else (inp.baselineScope2Kg / grid_ef if inp.baselineScope2Kg > 0 and grid_ef > 0 else 0.0)
    )
    saved_kwh_efficiency = effective_elec_kwh * (inp.electricityReductionPct / 100.0)
    remaining_load_kwh = max(0.0, effective_elec_kwh - saved_kwh_efficiency)
    effective_solar_kwh = min(inp.solarGenerationKwh, remaining_load_kwh)
    scope2_saved_kg = (saved_kwh_efficiency + effective_solar_kwh) * grid_ef
    proj_s2 = max(0.0, inp.baselineScope2Kg - scope2_saved_kg)

    # Scope 3 reduction: steel substitution applies only to actual monthlySteelKg
    if inp.monthlySteelKg <= 0:
        steel_saved_kg = 0.0
        warnings.append("no steel purchases in this period")
    else:
        steel_scope3_share = min(inp.baselineScope3Kg, inp.monthlySteelKg * steel_virgin_ef)
        delta_steel_ef = max(0.0, steel_virgin_ef - steel_recycled_ef)
        steel_saved_kg = min(
            steel_scope3_share,
            inp.monthlySteelKg * (inp.materialSubstitutionPct / 100.0) * delta_steel_ef,
        )
    proj_s3 = max(0.0, inp.baselineScope3Kg - steel_saved_kg)

    proj_total = proj_s1 + proj_s2 + proj_s3
    monthly_co2_saved = max(0.0, baseline_total - proj_total)

    using_fallback_elec_rate = not (inp.monthlyElectricityKwh > 0 and inp.monthlyElectricityCostInr > 0)
    using_fallback_diesel_rate = not (inp.monthlyDieselLitres > 0 and inp.monthlyDieselCostInr > 0)
    elec_rate = (
        (inp.monthlyElectricityCostInr / inp.monthlyElectricityKwh)
        if not using_fallback_elec_rate
        else 8.4
    )
    diesel_rate = (
        (inp.monthlyDieselCostInr / inp.monthlyDieselLitres)
        if not using_fallback_diesel_rate
        else 90.0
    )

    elec_savings = (saved_kwh_efficiency + effective_solar_kwh) * elec_rate
    diesel_savings = inp.monthlyDieselLitres * (inp.dieselReductionPct / 100.0) * diesel_rate
    material_savings = (
        inp.monthlyMaterialCostInr
        * (inp.materialSubstitutionPct / 100.0)
        * inp.materialCostSavingsFraction
        if inp.monthlySteelKg > 0
        else 0.0
    )

    monthly_cost_saved = elec_savings + diesel_savings + material_savings

    base_ci = (
        round(baseline_total / inp.unitsProducedMonthly, 4)
        if inp.unitsProducedMonthly > 0
        else None
    )
    proj_ci = (
        round(proj_total / inp.unitsProducedMonthly, 4)
        if inp.unitsProducedMonthly > 0
        else None
    )

    assumptions = {
        "materialCostSavingsFraction": inp.materialCostSavingsFraction,
        "materialCostSavingsLabel": "ASSUMPTION" if inp.materialCostSavingsFraction == DEFAULT_MATERIAL_COST_SAVING_FRACTION else "CUSTOM",
        "electricityTariffInrPerKwh": round(elec_rate, 4),
        "electricityTariffLabel": "ASSUMPTION" if using_fallback_elec_rate else "ACTUAL",
        "dieselPriceInrPerLitre": round(diesel_rate, 4),
        "dieselPriceLabel": "ASSUMPTION" if using_fallback_diesel_rate else "ACTUAL",
        "tariffFallbackUsed": using_fallback_elec_rate or using_fallback_diesel_rate,
    }

    return WhatIfOutput(
        baselineTotalKg=round(baseline_total, 2),
        projectedScope1Kg=round(proj_s1, 2),
        projectedScope2Kg=round(proj_s2, 2),
        projectedScope3Kg=round(proj_s3, 2),
        projectedTotalKg=round(proj_total, 2),
        monthlyEmissionReductionKg=round(monthly_co2_saved, 2),
        annualEmissionReductionKg=round(monthly_co2_saved * 12.0, 2),
        reductionPct=round((monthly_co2_saved / baseline_total) * 100.0, 2)
        if baseline_total > 0
        else 0.0,
        monthlyCostSavingsInr=round(monthly_cost_saved, 0),
        annualCostSavingsInr=round(monthly_cost_saved * 12.0, 0),
        baselineIntensity=base_ci,
        projectedIntensity=proj_ci,
        usedDefaults=used_defaults,
        defaultsUsed=defaults_used,
        warnings=warnings,
        assumptions=assumptions,
    )
