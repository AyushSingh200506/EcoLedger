"""Internal FastAPI endpoints called exclusively by the Express backend."""

import os
from typing import List, Optional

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
    BudgetOptimizationResult,
    OptimizableAction,
    WhatIfInput,
    WhatIfOutput,
    optimize_within_budget,
    simulate_what_if,
)
from app.recommendations.rules import RecommendationCandidate, generate_candidates
from app.recommendations.scoring import score_recommendations

router = APIRouter(prefix="/internal", tags=["internal"])


def _verify_internal_secret(x_internal_secret: Optional[str]) -> None:
    expected = os.getenv("INTERNAL_SERVICE_SECRET")
    if expected and x_internal_secret != expected:
        raise HTTPException(status_code=403, detail="Forbidden: invalid internal service secret")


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


class OptimizeBudgetRequest(BaseModel):
    budget: float
    actions: List[OptimizableAction]


@router.post("/ocr/extract")
async def ocr_extract(
    file: UploadFile = File(...),
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    content = await file.read()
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
    content = await file.read()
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


@router.post("/recommendations/score", response_model=List[RecommendationCandidate])
async def recommendations_score(
    payload: RecommendationGenerateRequest,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    candidates = generate_candidates(
        monthly_electricity_kwh=payload.monthlyElectricityKwh,
        monthly_electricity_cost_inr=payload.monthlyElectricityCostInr,
        monthly_diesel_litres=payload.monthlyDieselLitres,
        monthly_diesel_cost_inr=payload.monthlyDieselCostInr,
        monthly_steel_kg=payload.monthlySteelKg,
        monthly_plastic_kg=payload.monthlyPlasticKg,
        total_monthly_emissions_kg=payload.totalMonthlyEmissionsKg,
        units_produced_monthly=payload.unitsProducedMonthly,
    )
    return score_recommendations(candidates)


@router.post("/recommendations/optimize", response_model=BudgetOptimizationResult)
async def recommendations_optimize(
    payload: OptimizeBudgetRequest,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    return optimize_within_budget(payload.actions, payload.budget)


@router.post("/recommendations/simulate", response_model=WhatIfOutput)
async def recommendations_simulate(
    payload: WhatIfInput,
    x_internal_secret: Optional[str] = Header(default=None),
):
    _verify_internal_secret(x_internal_secret)
    return simulate_what_if(payload)
