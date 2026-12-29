"""Internal FastAPI endpoints called exclusively by the Express backend."""

import hmac
import os
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, File, Form, Header, HTTPException, UploadFile
from pydantic import BaseModel

from app.carbon.aggregator import AggregationSummary, aggregate_emissions
from app.carbon.calculator import (
    ActivityInput,
    CalculationResultItem,
    EmissionFactorInput,
    calculate_single_activity,
)
from app.extraction.structurer import ExtractedInvoiceData, structure_invoice
from app.ocr.extractor import extract_text_from_bytes
from app.recommendations.optimizer import (
    DEFAULT_DISCOUNT_RATE,
    DEFAULT_HORIZON_YEARS,
    DEFAULT_MAX_PAYBACK_MONTHS,
    DEFAULT_MODE,
    OptimizableAction,
    ParetoFrontierResult,
    PortfolioOptimizationResult,
    WhatIfInput,
    WhatIfOutput,
    build_pareto_frontier,
    optimize_portfolio,
    simulate_what_if,
)
from app.recommendations.defaults import RecommendationFactors
from app.recommendations.measures import MeasureLibraryUnavailableError
from app.recommendations.rules import (
    DEFAULT_STEEL_SAVINGS_PER_KG_INR,
    RecommendationCandidate,
    generate_candidates_with_meta,
)
from app.recommendations.scoring import score_recommendations

router = APIRouter(prefix="/internal", tags=["internal"])


MAX_UPLOAD_BYTES = 10 * 1024 * 1024
_PLACEHOLDER_PREFIXES = ("replace-with-", "changeme", "your-secret", "example-")


def _verify_internal_secret(x_internal_secret: Optional[str]) -> None:
    expected = os.getenv("INTERNAL_SERVICE_SECRET", "").strip()
    app_env = os.getenv("APP_ENV", "").strip().lower()
    if not expected:
        if app_env == "development":
            return
        raise HTTPException(
            status_code=503,
            detail="Service unavailable: INTERNAL_SERVICE_SECRET is not configured",
        )
    if app_env == "production" and (
        len(expected) < 32 or any(expected.lower().startswith(p) for p in _PLACEHOLDER_PREFIXES)
    ):
        raise HTTPException(
            status_code=503,
            detail="Service unavailable: INTERNAL_SERVICE_SECRET is too weak or uses a placeholder",
        )
    provided = (x_internal_secret or "").strip()
    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(
            status_code=403, detail="Forbidden: invalid internal service secret"
        )


async def _read_bounded_upload(file: UploadFile) -> bytes:
    content = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(content) == 0:
        raise HTTPException(status_code=400, detail="Uploaded file is empty")
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Uploaded file exceeds 10 MB limit")
    return content


class StructureRequest(BaseModel):
    rawText: str


class CarbonCalculateRequest(BaseModel):
    activities: List[ActivityInput]
    emissionFactors: List[EmissionFactorInput]
    region: str = "India"
    unitsProduced: float = 0.0


class CarbonCalculateResponse(BaseModel):
    results: List[CalculationResultItem]
    summary: AggregationSummary


class RecommendationGenerateRequest(BaseModel):
    monthlyElectricityKwh: float = 0.0
    monthlyElectricityCostInr: float = 0.0
    monthlyDieselLitres: float = 0.0
    monthlyDieselCostInr: float = 0.0
    monthlySteelKg: float = 0.0
    monthlyPlasticKg: float = 0.0
    totalMonthlyEmissionsKg: float = 0.0
    unitsProducedMonthly: float = 0.0
    steelSavingsPerKgInr: float = DEFAULT_STEEL_SAVINGS_PER_KG_INR
    factors: Optional[RecommendationFactors] = None


class RecommendationScoreResponse(BaseModel):
    recommendations: List[RecommendationCandidate]
    usedDefaults: bool = False
    defaultsUsed: List[str] = []
    assumptions: Dict[str, Any] = {}


class OptimizeBudgetRequest(BaseModel):
    budget: float
    actions: List[OptimizableAction]
    mode: str = DEFAULT_MODE
    maxPaybackMonths: Optional[float] = DEFAULT_MAX_PAYBACK_MONTHS
    discountRate: float = DEFAULT_DISCOUNT_RATE
    horizonYears: int = DEFAULT_HORIZON_YEARS


class FrontierRequest(BaseModel):
    actions: List[OptimizableAction]
    maxPaybackMonths: Optional[float] = DEFAULT_MAX_PAYBACK_MONTHS
    discountRate: float = DEFAULT_DISCOUNT_RATE
    horizonYears: int = DEFAULT_HORIZON_YEARS
    maxPoints: int = 30


@router.post("/ocr/extract")
async def ocr_extract(
    file: UploadFile = File(...),
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    content = await _read_bounded_upload(file)
    text, engine, warning = extract_text_from_bytes(
        content, file.filename or "document.pdf", file.content_type
    )
    return {
        "filename": file.filename,
        "engine": engine,
        "rawText": text,
        "warning": warning,
    }


@router.post("/ai/structure", response_model=ExtractedInvoiceData)
async def ai_structure(
    payload: StructureRequest,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    return await structure_invoice(payload.rawText)


@router.post("/ocr/process")
async def ocr_and_structure(
    file: UploadFile = File(...),
    rawTextOverride: Optional[str] = Form(default=None),
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    content = await _read_bounded_upload(file)
    text, engine, warning = extract_text_from_bytes(
        content, file.filename or "document.pdf", file.content_type
    )
    if rawTextOverride and not text:
        text = rawTextOverride

    structured = await structure_invoice(
        text,
        image_bytes=content if (file.content_type or "").startswith("image/") else None,
        mime_type=file.content_type,
    )
    if warning and warning not in structured.warnings:
        structured.warnings.append(warning)

    return {
        "engine": engine,
        "rawText": text,
        "extractedData": structured.model_dump(),
    }


@router.post("/carbon/calculate", response_model=CarbonCalculateResponse)
async def carbon_calculate(
    payload: CarbonCalculateRequest,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    results = [
        calculate_single_activity(act, payload.emissionFactors, region=payload.region)
        for act in payload.activities
    ]
    summary = aggregate_emissions(
        payload.activities, results, units_produced=payload.unitsProduced
    )
    return CarbonCalculateResponse(results=results, summary=summary)


@router.post("/recommendations/score", response_model=RecommendationScoreResponse)
async def recommendations_score(
    payload: RecommendationGenerateRequest,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    try:
        candidates, used_defaults, defaults_used = generate_candidates_with_meta(
            monthly_electricity_kwh=payload.monthlyElectricityKwh,
            monthly_electricity_cost_inr=payload.monthlyElectricityCostInr,
            monthly_diesel_litres=payload.monthlyDieselLitres,
            monthly_diesel_cost_inr=payload.monthlyDieselCostInr,
            monthly_steel_kg=payload.monthlySteelKg,
            monthly_plastic_kg=payload.monthlyPlasticKg,
            total_monthly_emissions_kg=payload.totalMonthlyEmissionsKg,
            units_produced_monthly=payload.unitsProducedMonthly,
            factors=payload.factors,
            steel_savings_per_kg_inr=payload.steelSavingsPerKgInr,
        )
    except MeasureLibraryUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    scored = score_recommendations(candidates)
    return RecommendationScoreResponse(
        recommendations=scored,
        usedDefaults=used_defaults,
        defaultsUsed=defaults_used,
        assumptions={
            "steelSavingsPerKgInr": payload.steelSavingsPerKgInr,
            "steelSavingsLabel": "ASSUMPTION" if payload.steelSavingsPerKgInr == DEFAULT_STEEL_SAVINGS_PER_KG_INR else "CUSTOM",
        },
    )


@router.post("/recommendations/optimize", response_model=PortfolioOptimizationResult)
async def recommendations_optimize(
    payload: OptimizeBudgetRequest,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    try:
        return optimize_portfolio(
            actions=payload.actions,
            budget=payload.budget,
            mode=payload.mode,
            max_payback_months=payload.maxPaybackMonths,
            discount_rate=payload.discountRate,
            horizon_years=payload.horizonYears,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/recommendations/frontier", response_model=ParetoFrontierResult)
async def recommendations_frontier(
    payload: FrontierRequest,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    return build_pareto_frontier(
        actions=payload.actions,
        max_payback_months=payload.maxPaybackMonths,
        discount_rate=payload.discountRate,
        horizon_years=payload.horizonYears,
        max_points=payload.maxPoints,
    )


@router.post("/recommendations/simulate", response_model=WhatIfOutput)
async def recommendations_simulate(
    payload: WhatIfInput,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    return simulate_what_if(payload)
