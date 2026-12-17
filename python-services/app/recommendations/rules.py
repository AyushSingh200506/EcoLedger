"""Manufacturing recommendation rules triggered by actual company footprint & spend."""

from typing import Dict, List
from pydantic import BaseModel


class RecommendationCandidate(BaseModel):
    code: str
    title: str
    category: str
    problemIdentified: str
    description: str
    estimatedInvestment: float
    annualCostSavings: float
    annualEmissionReduction: float  # kgCO2e/year
    paybackMonths: float
    roiPct: float
    feasibilityScore: float  # 0-100
    priorityScore: float = 0.0
    financialScore: float = 0.0
    carbonScore: float = 0.0


def generate_candidates(
    monthly_electricity_kwh: float,
    monthly_electricity_cost_inr: float,
    monthly_diesel_litres: float,
    monthly_diesel_cost_inr: float,
    monthly_steel_kg: float,
    monthly_plastic_kg: float,
    total_monthly_emissions_kg: float,
    units_produced_monthly: float,
) -> List[RecommendationCandidate]:
    """Evaluate manufacturing data against improvement triggers and compute ROI/CO2 benefits."""
    candidates: List[RecommendationCandidate] = []

    # Derive effective unit tariffs if cost wasn't explicitly supplied
    elec_rate = (
        (monthly_electricity_cost_inr / monthly_electricity_kwh)
        if monthly_electricity_kwh > 0 and monthly_electricity_cost_inr > 0
        else 8.4
    )
    diesel_rate = (
        (monthly_diesel_cost_inr / monthly_diesel_litres)
        if monthly_diesel_litres > 0 and monthly_diesel_cost_inr > 0
        else 90.0
    )

    annual_elec_kwh = monthly_electricity_kwh * 12.0
    annual_diesel_l = monthly_diesel_litres * 12.0
    annual_steel_kg = monthly_steel_kg * 12.0
    annual_plastic_kg = monthly_plastic_kg * 12.0

    # 1. LED lighting upgrade (triggered when electricity > 1,000 kWh/mo)
    if monthly_electricity_kwh >= 1000:
        kwh_saved = round(annual_elec_kwh * 0.075, 1)  # ~7.5% plant load via LED retrofit
        co2_saved = round(kwh_saved * 0.716, 1)
        cost_saved = round(kwh_saved * elec_rate, 0)
        capex = round(max(35000.0, monthly_electricity_kwh * 8.0), -2)
        payback = round((capex / cost_saved) * 12.0, 1) if cost_saved > 0 else 99.0
        roi = round((cost_saved / capex) * 100.0, 1) if capex > 0 else 0.0
        candidates.append(
            RecommendationCandidate(
                code="LED_RETROFIT",
                title="Replace conventional factory lighting with industrial LEDs",
                category="energy_efficiency",
                problemIdentified=f"Grid electricity is {monthly_electricity_kwh:,.0f} kWh/month with conventional lighting baseload.",
                description="Upgrade shop-floor high-bay and assembly fluorescent/metal-halide fixtures to motion-controlled industrial LEDs.",
                estimatedInvestment=capex,
                annualCostSavings=cost_saved,
                annualEmissionReduction=co2_saved,
                paybackMonths=payback,
                roiPct=roi,
                feasibilityScore=95.0,
            )
        )

    # 2. Machine & VFD optimization
    if monthly_electricity_kwh >= 2000:
        kwh_saved = round(annual_elec_kwh * 0.12, 1)
        co2_saved = round(kwh_saved * 0.716, 1)
        cost_saved = round(kwh_saved * elec_rate, 0)
        capex = round(max(65000.0, monthly_electricity_kwh * 18.0), -2)
        payback = round((capex / cost_saved) * 12.0, 1) if cost_saved > 0 else 99.0
        roi = round((cost_saved / capex) * 100.0, 1) if capex > 0 else 0.0
        candidates.append(
            RecommendationCandidate(
                code="MACHINE_VFD_OPT",
                title="Install Variable Frequency Drives (VFDs) & optimize machine idle time",
                category="process_optimization",
                problemIdentified=f"High Scope 2 electricity demand ({monthly_electricity_kwh:,.0f} kWh/mo) driven by motor/compressor loads.",
                description="Retrofit VFDs on main air compressors and CNC/lathe motors, and enforce automatic idle shutdown policies.",
                estimatedInvestment=capex,
                annualCostSavings=cost_saved,
                annualEmissionReduction=co2_saved,
                paybackMonths=payback,
                roiPct=roi,
                feasibilityScore=84.0,
            )
        )

    # 3. Rooftop Solar PV
    if monthly_electricity_kwh >= 2500:
        kwh_saved = round(annual_elec_kwh * 0.35, 1)
        co2_saved = round(kwh_saved * 0.716, 1)
        cost_saved = round(kwh_saved * elec_rate, 0)
        # Approx 1 kW produces ~1,400 kWh/yr at ~Rs 48,000/kW
        kw_size = max(5.0, round(kwh_saved / 1400.0, 1))
        capex = round(kw_size * 48000.0, -3)
        payback = round((capex / cost_saved) * 12.0, 1) if cost_saved > 0 else 99.0
        roi = round((cost_saved / capex) * 100.0, 1) if capex > 0 else 0.0
        candidates.append(
            RecommendationCandidate(
                code="ROOFTOP_SOLAR",
                title=f"Install {kw_size:.0f} kWp captive rooftop solar PV system",
                category="renewable_energy",
                problemIdentified=f"Grid dependency accounts for {round(monthly_electricity_kwh * 0.716, 0):,.0f} kg CO2e/month in Scope 2.",
                description=f"Deploy a {kw_size:.0f} kWp net-metered rooftop solar array to offset daytime manufacturing electricity consumption.",
                estimatedInvestment=capex,
                annualCostSavings=cost_saved,
                annualEmissionReduction=co2_saved,
                paybackMonths=payback,
                roiPct=roi,
                feasibilityScore=62.0,
            )
        )

    # 4. Diesel generator optimization
    if monthly_diesel_litres >= 100:
        l_saved = round(annual_diesel_l * 0.30, 1)
        co2_saved = round(l_saved * 2.68, 1)
        cost_saved = round(l_saved * diesel_rate, 0)
        capex = round(max(45000.0, monthly_diesel_litres * 160.0), -2)
        payback = round((capex / cost_saved) * 12.0, 1) if cost_saved > 0 else 99.0
        roi = round((cost_saved / capex) * 100.0, 1) if capex > 0 else 0.0
        candidates.append(
            RecommendationCandidate(
                code="DIESEL_GEN_REDUCTION",
                title="Reduce diesel generator usage via inverter battery & load scheduling",
                category="fuel_switching",
                problemIdentified=f"Stationary diesel combustion consumes {monthly_diesel_litres:,.0f} L/month ({round(monthly_diesel_litres * 2.68, 0):,.0f} kg CO2e/mo).",
                description="Shift critical outage loads to lithium-iron-phosphate backup and tune DG sets to avoid part-load fuel waste.",
                estimatedInvestment=capex,
                annualCostSavings=cost_saved,
                annualEmissionReduction=co2_saved,
                paybackMonths=payback,
                roiPct=roi,
                feasibilityScore=78.0,
            )
        )

    # 5. Recycled Steel Substitution (Scope 3 hotspot)
    if monthly_steel_kg >= 500:
        steel_switched = round(annual_steel_kg * 0.40, 1)
        # Delta EF: 1.85 (virgin) - 0.65 (recycled) = 1.20 kgCO2e/kg
        co2_saved = round(steel_switched * 1.20, 1)
        # Supplier renegotiation & scrap buyback net savings ~Rs 2/kg on switched volume
        cost_saved = round(steel_switched * 2.5, 0)
        capex = 30000.0  # Vendor qualification & metallurgy testing
        payback = round((capex / cost_saved) * 12.0, 1) if cost_saved > 0 else 99.0
        roi = round((cost_saved / capex) * 100.0, 1) if capex > 0 else 0.0
        candidates.append(
            RecommendationCandidate(
                code="RECYCLED_STEEL_SOURCING",
                title="Source 40% EAF recycled steel from certified regional suppliers",
                category="sustainable_procurement",
                problemIdentified=f"Purchased virgin steel ({monthly_steel_kg:,.0f} kg/mo) is a major Scope 3 upstream emission driver.",
                description="Qualify Electric Arc Furnace (EAF) recycled steel vendors with verified EPD certificates to cut embedded material carbon.",
                estimatedInvestment=capex,
                annualCostSavings=cost_saved,
                annualEmissionReduction=co2_saved,
                paybackMonths=payback,
                roiPct=roi,
                feasibilityScore=74.0,
            )
        )

    # 6. Material Wastage & Scrap Reduction
    if (monthly_steel_kg + monthly_plastic_kg) >= 500:
        steel_saved = round(annual_steel_kg * 0.06, 1)
        plastic_saved = round(annual_plastic_kg * 0.08, 1)
        co2_saved = round(steel_saved * 1.85 + plastic_saved * 3.10, 1)
        cost_saved = round(steel_saved * 65.0 + plastic_saved * 110.0, 0)
        capex = 55000.0  # CAD nesting software & operator training
        payback = round((capex / cost_saved) * 12.0, 1) if cost_saved > 0 else 99.0
        roi = round((cost_saved / capex) * 100.0, 1) if capex > 0 else 0.0
        candidates.append(
            RecommendationCandidate(
                code="MATERIAL_WASTE_REDUCTION",
                title="Reduce raw material scrap via sheet nesting & reject-rate control",
                category="material_efficiency",
                problemIdentified="Raw material scrap increases both Scope 3 embodied emissions and direct procurement spend.",
                description="Deploy automated cutting/nesting templates and inline defect checks to cut steel & polymer scrap by 6–8%.",
                estimatedInvestment=capex,
                annualCostSavings=cost_saved,
                annualEmissionReduction=co2_saved,
                paybackMonths=payback,
                roiPct=roi,
                feasibilityScore=86.0,
            )
        )

    # 7. Preventive Maintenance & Compressed Air Leak Repair
    if total_monthly_emissions_kg >= 500 or units_produced_monthly > 0:
        kwh_saved = round(max(annual_elec_kwh * 0.05, 1800.0), 1)
        l_saved = round(annual_diesel_l * 0.05, 1)
        co2_saved = round(kwh_saved * 0.716 + l_saved * 2.68, 1)
        cost_saved = round(kwh_saved * elec_rate + l_saved * diesel_rate, 0)
        capex = 20000.0
        payback = round((capex / cost_saved) * 12.0, 1) if cost_saved > 0 else 99.0
        roi = round((cost_saved / capex) * 100.0, 1) if capex > 0 else 0.0
        candidates.append(
            RecommendationCandidate(
                code="PREVENTIVE_MAINTENANCE",
                title="Compressed air leak audit & preventive motor maintenance program",
                category="energy_efficiency",
                problemIdentified="Unscheduled equipment wear and pneumatic leaks typically waste 5–10% of factory power.",
                description="Conduct ultrasonic compressed air leak sealing, belt tensioning, and quarterly motor lubrication audits.",
                estimatedInvestment=capex,
                annualCostSavings=cost_saved,
                annualEmissionReduction=co2_saved,
                paybackMonths=payback,
                roiPct=roi,
                feasibilityScore=92.0,
            )
        )

    return candidates
