"""Monte Carlo uncertainty modeling for decarbonization measures and portfolios."""

import random
from typing import Dict, List, Literal, Optional, Sequence, Tuple, Union
from pydantic import BaseModel, Field


MONTE_CARLO_DRAWS: int = 2000
MONTE_CARLO_SEED: int = 202612
DEFAULT_PAYBACK_CAP_MONTHS: float = 48.0
UNCERTAINTY_DISCLOSURE: str = "ranges reflect assumption uncertainty, not measured outcomes"


class RangeTriple(BaseModel):
    low: float
    likely: float
    high: float


class MetricPercentiles(BaseModel):
    p10: float
    p50: float
    p90: float


class PaybackPercentiles(BaseModel):
    p10: Union[float, Literal["never"]]
    p50: Union[float, Literal["never"]]
    p90: Union[float, Literal["never"]]


class UncertaintyRanges(BaseModel):
    capex: MetricPercentiles
    annualSaving: MetricPercentiles
    annualCo2: MetricPercentiles
    paybackMonths: PaybackPercentiles


class MeasureUncertaintyResult(BaseModel):
    ranges: UncertaintyRanges
    probabilityPaybackUnderCap: float
    paybackCapMonths: Optional[float]
    draws: int
    disclosure: str = UNCERTAINTY_DISCLOSURE


class PortfolioUncertaintyInput(BaseModel):
    id: str
    capex: RangeTriple
    annualSaving: RangeTriple
    annualCo2: RangeTriple
    group: Optional[str] = None
    reductionFraction: Optional[float] = None


def _sample_triangular(rng: random.Random, triple: RangeTriple) -> float:
    low = float(triple.low)
    high = float(triple.high)
    mode = float(triple.likely)
    if high <= low:
        return low
    mode = max(low, min(high, mode))
    return rng.triangular(low, high, mode)


def _numeric_percentiles(values: Sequence[float], decimals: int = 2) -> MetricPercentiles:
    ordered = sorted(values)
    n = len(ordered)
    if n == 0:
        return MetricPercentiles(p10=0.0, p50=0.0, p90=0.0)

    def at_q(q: float) -> float:
        pos = q * (n - 1)
        lo = int(pos)
        hi = min(n - 1, lo + 1)
        frac = pos - lo
        val = ordered[lo] * (1.0 - frac) + ordered[hi] * frac
        return round(val, decimals)

    return MetricPercentiles(p10=at_q(0.10), p50=at_q(0.50), p90=at_q(0.90))


def _payback_percentiles(
    paybacks: Sequence[Union[float, Literal["never"]]],
    decimals: int = 1,
) -> PaybackPercentiles:
    finite = sorted(v for v in paybacks if v != "never")
    never_count = len(paybacks) - len(finite)
    ordered: List[Union[float, Literal["never"]]] = [*finite, *(["never"] * never_count)]
    n = len(ordered)
    if n == 0:
        return PaybackPercentiles(p10=0.0, p50=0.0, p90=0.0)

    def at_q(q: float) -> Union[float, Literal["never"]]:
        idx = int(round(q * (n - 1)))
        val = ordered[idx]
        if val == "never":
            return "never"
        return round(float(val), decimals)

    return PaybackPercentiles(p10=at_q(0.10), p50=at_q(0.50), p90=at_q(0.90))


def _compute_payback_draw(capex: float, saving: float) -> Union[float, Literal["never"]]:
    if capex <= 0 and saving >= 0:
        return 0.0
    if saving <= 0:
        return "never"
    return (capex / saving) * 12.0


def _combine_group_co2(
    ungrouped_co2: float,
    grouped: Dict[str, List[Tuple[float, Optional[float]]]],
) -> float:
    total = ungrouped_co2
    for items in grouped.values():
        if len(items) == 1:
            total += items[0][0]
        else:
            sum_f = sum(f or 0.0 for _, f in items)
            sum_e = sum(e for e, _ in items)
            rem = 1.0
            for _, f in items:
                rem *= 1.0 - (f or 0.0)
            combined_f = 1.0 - rem
            total += (sum_e * (combined_f / sum_f)) if sum_f > 0 else sum_e
    return total


def simulate_measure_uncertainty(
    capex: RangeTriple,
    annual_saving: RangeTriple,
    annual_co2: RangeTriple,
    payback_cap_months: Optional[float] = DEFAULT_PAYBACK_CAP_MONTHS,
    draws: int = MONTE_CARLO_DRAWS,
    seed: int = MONTE_CARLO_SEED,
) -> MeasureUncertaintyResult:
    """Run triangular Monte Carlo simulation for a single measure."""
    return simulate_portfolio_uncertainty(
        items=[
            PortfolioUncertaintyInput(
                id="measure",
                capex=capex,
                annualSaving=annual_saving,
                annualCo2=annual_co2,
            )
        ],
        payback_cap_months=payback_cap_months,
        draws=draws,
        seed=seed,
    )


def simulate_portfolio_uncertainty(
    items: Sequence[PortfolioUncertaintyInput],
    payback_cap_months: Optional[float] = DEFAULT_PAYBACK_CAP_MONTHS,
    draws: int = MONTE_CARLO_DRAWS,
    seed: int = MONTE_CARLO_SEED,
) -> MeasureUncertaintyResult:
    """Run triangular Monte Carlo simulation across a portfolio of selected measures."""
    if not items:
        return MeasureUncertaintyResult(
            ranges=UncertaintyRanges(
                capex=MetricPercentiles(p10=0.0, p50=0.0, p90=0.0),
                annualSaving=MetricPercentiles(p10=0.0, p50=0.0, p90=0.0),
                annualCo2=MetricPercentiles(p10=0.0, p50=0.0, p90=0.0),
                paybackMonths=PaybackPercentiles(p10=0.0, p50=0.0, p90=0.0),
            ),
            probabilityPaybackUnderCap=1.0,
            paybackCapMonths=payback_cap_months,
            draws=draws,
            disclosure=UNCERTAINTY_DISCLOSURE,
        )

    rng = random.Random(seed)
    capex_draws: List[float] = []
    saving_draws: List[float] = []
    co2_draws: List[float] = []
    payback_draws: List[Union[float, Literal["never"]]] = []

    for _ in range(draws):
        c_sum = 0.0
        s_sum = 0.0
        ungrouped_co2 = 0.0
        ungrouped_saving = 0.0
        grouped: Dict[str, List[Tuple[float, Optional[float]]]] = {}
        grouped_saving: Dict[str, List[Tuple[float, Optional[float]]]] = {}

        for item in items:
            c_val = max(0.0, _sample_triangular(rng, item.capex))
            s_val = _sample_triangular(rng, item.annualSaving)
            e_val = max(0.0, _sample_triangular(rng, item.annualCo2))

            c_sum += c_val
            if item.group and item.reductionFraction is not None and item.reductionFraction > 0:
                grouped.setdefault(item.group, []).append((e_val, item.reductionFraction))
                grouped_saving.setdefault(item.group, []).append((s_val, item.reductionFraction))
            else:
                ungrouped_co2 += e_val
                ungrouped_saving += s_val

        total_co2 = _combine_group_co2(ungrouped_co2, grouped)
        s_sum = _combine_group_co2(ungrouped_saving, grouped_saving)
        pb = _compute_payback_draw(c_sum, s_sum)

        capex_draws.append(c_sum)
        saving_draws.append(s_sum)
        co2_draws.append(total_co2)
        payback_draws.append(pb)

    if payback_cap_months is not None:
        under_cap = sum(1 for d in payback_draws if d != "never" and d <= payback_cap_months)
    else:
        under_cap = sum(1 for d in payback_draws if d != "never")

    prob_under_cap = round(under_cap / len(payback_draws), 4) if payback_draws else 0.0

    return MeasureUncertaintyResult(
        ranges=UncertaintyRanges(
            capex=_numeric_percentiles(capex_draws, decimals=2),
            annualSaving=_numeric_percentiles(saving_draws, decimals=2),
            annualCo2=_numeric_percentiles(co2_draws, decimals=2),
            paybackMonths=_payback_percentiles(payback_draws, decimals=1),
        ),
        probabilityPaybackUnderCap=prob_under_cap,
        paybackCapMonths=payback_cap_months,
        draws=draws,
        disclosure=UNCERTAINTY_DISCLOSURE,
    )
