"""EcoLedger Python FastAPI Microservice (OCR, AI Extraction, Carbon Engine, Recommendations)."""

from dotenv import load_dotenv
from fastapi import FastAPI

from app.api.internal import router as internal_router

load_dotenv()

app = FastAPI(
    title="EcoLedger Python Calculation & AI Service",
    version="1.0.0",
    description="Internal service for OCR, invoice structuring, GHG Scope 1-3 calculations, and optimization.",
)

app.include_router(internal_router)


@app.get("/health")
def health():
    return {"status": "ok", "service": "ecoledger-python-services"}
