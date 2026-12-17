"""Budget-constrained 0/1 Knapsack optimizer and What-if Simulator."""

from typing import List, Optional
from pydantic import BaseModel, Field


class OptimizableAction(BaseModel):
    id: str
    title: str
    estimatedInvestment: float = Field(ge=0)
    annualEmissionReduction: float = Field(ge=0)
    annualCostSavings: float = Field(ge=0)
    priorityScore: float = 0.0


class BudgetOptimizationResult(BaseModel):
    budget: float
    totalInvestment: float
    remainingBudget: float
    totalAnnualEmissionReductionKg: float
    totalAnnualCostSavingsInr: float
    selectedActions: List[OptimizableAction]


def optimize_within_budget(
    actions: List[OptimizableAction], budget: float
) -> BudgetOptimizationResult:
    """
    Select a combination of actions within `budget` maximizing annual CO2e reduction.
    Uses 0/1 Knapsack DP quantized to 1,000 INR units so large budgets run instantaneously.
    """
    if budget <= 0 or not actions:
        return BudgetOptimizationResult(
            budget=budget,
            totalInvestment=0.0,
            remainingBudget=max(0.0, budget),
            totalAnnualEmissionReductionKg=0.0,
            totalAnnualCostSavingsInr=0.0,
            selectedActions=[],
        )

    unit = 1000.0
    cap = int(budget // unit)
    n = len(actions)

    # Fallback if budget is smaller than 1000 INR unit
    if cap <= 0:
        affordable = [a for a in actions if a.estimatedInvestment <= budget]
        affordable.sort(key=lambda x: x.annualEmissionReduction, reverse=True)
        chosen = affordable[:1] if affordable else []
        inv = sum(c.estimatedInvestment for c in chosen)
        return BudgetOptimizationResult(
            budget=budget,
            totalInvestment=inv,
            remainingBudget=round(budget - inv, 2),
            totalAnnualEmissionReductionKg=round(sum(c.annualEmissionReduction for c in chosen), 2),
            totalAnnualCostSavingsInr=round(sum(c.annualCostSavings for c in chosen), 2),
            selectedActions=chosen,
        )

    weights = [max(1, int((a.estimatedInvestment + unit - 1) // unit)) for a in actions]
    # Primary objective: CO2 reduction; tiny tie-breaker on cost savings
    values = [a.annualEmissionReduction + (a.annualCostSavings * 1e-6) for a in actions]

    dp = [0.0] * (cap + 1)
    keep = [[False] * (cap + 1) for _ in range(n)]

    for i in range(n):
        w = weights[i]
        v = values[i]
        if w > cap:
            continue
        for c in range(cap, w - 1, -1):
            if dp[c - w] + v > dp[c]:
                dp[c] = dp[c - w] + v
                keep[i][c] = True

    # Reconstruct selected items while enforcing exact budget constraint
    chosen: List[OptimizableAction] = []
    c = cap
    for i in range(n - 1, -1, -1):
        if keep[i][c]:
            chosen.append(actions[i])
            c -= weights[i]
    chosen.reverse()

    total_inv = sum(a.estimatedInvestment for a in chosen)
    # Guard against rounding edge case exceeding raw budget
    while total_inv > budget and chosen:
        removed = min(chosen, key=lambda x: x.annualEmissionReduction)
        chosen.remove(removed)
        total_inv = sum(a.estimatedInvestment for a in chosen)

    return BudgetOptimizationResult(
        budget=budget,
        totalInvestment=round(total_inv, 2),
        remainingBudget=round(budget - total_inv, 2),
        totalAnnualEmissionReductionKg=round(sum(a.annualEmissionReduction for a in chosen), 2),
        totalAnnualCostSavingsInr=round(sum(a.annualCostSavings for a in chosen), 2),
        selectedActions=chosen,
    )


class WhatIfInput(BaseModel):
    baselineScope1Kg: float = Field(ge=0)
    baselineScope2Kg: float = Field(ge=0)
    baselineScope3Kg: float = Field(ge=0)
    monthlyElectricityKwh: float = Field(ge=0, default=0)
    monthlyElectricityCostInr: float = Field(ge=0, default=0)
    monthlyDieselLitres: float = Field(ge=0, default=0)
    monthlyDieselCostInr: float = Field(ge=0, default=0)
    monthlyMaterialCostInr: float = Field(ge=0, default=0)
    unitsProducedMonthly: float = Field(ge=0, default=0)
    electricityReductionPct: float = Field(ge=0, le=100, default=0)
    dieselReductionPct: float = Field(ge=0, le=100, default=0)
    materialSubstitutionPct: float = Field(ge=0, le=100, default=0)
    solarGenerationKwh: float = Field(ge=0, default=0)
    gridFactor: float = Field(gt=0, default=0.716)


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


def simulate_what_if(inp: WhatIfInput) -> WhatIfOutput:
    """Compute projected Scope 1/2/3 emissions and INR cost savings from user levers."""
    baseline_total = inp.baselineScope1Kg + inp.baselineScope2Kg + inp.baselineScope3Kg

    # Scope 1 reduction driven by diesel reduction %
    proj_s1 = inp.baselineScope1Kg * (1.0 - inp.dieselReductionPct / 100.0)

    # Scope 2 reduction: efficiency % + rooftop solar generation offset (floored at 0)
    s2_after_efficiency = inp.baselineScope2Kg * (1.0 - inp.electricityReductionPct / 100.0)
    solar_offset_kg = inp.solarGenerationKwh * inp.gridFactor
    proj_s2 = max(0.0, s2_after_efficiency - solar_offset_kg)

    # Scope 3 reduction: recycled material substitution cuts ~65% of substituted material EF
    proj_s3 = inp.baselineScope3Kg * (1.0 - 0.65 * (inp.materialSubstitutionPct / 100.0))

    proj_total = proj_s1 + proj_s2 + proj_s3
    monthly_co2_saved = max(0.0, baseline_total - proj_total)

    elec_rate = (
        (inp.monthlyElectricityCostInr / inp.monthlyElectricityKwh)
        if inp.monthlyElectricityKwh > 0 and inp.monthlyElectricityCostInr > 0
        else 8.4
    )
    diesel_rate = (
        (inp.monthlyDieselCostInr / inp.monthlyDieselLitres)
        if inp.monthlyDieselLitres > 0 and inp.monthlyDieselCostInr > 0
        else 90.0
    )

    saved_kwh_efficiency = inp.monthlyElectricityKwh * (inp.electricityReductionPct / 100.0)
    effective_solar_kwh = min(
        inp.solarGenerationKwh,
        max(0.0, inp.monthlyElectricityKwh - saved_kwh_efficiency),
    )
    elec_savings = (saved_kwh_efficiency + effective_solar_kwh) * elec_rate
    diesel_savings = inp.monthlyDieselLitres * (inp.dieselReductionPct / 100.0) * diesel_rate
    material_savings = inp.monthlyMaterialCostInr * (inp.materialSubstitutionPct / 100.0) * 0.04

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
    )
