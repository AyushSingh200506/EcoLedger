"""EcoLedger Python FastAPI Microservice (OCR, AI Extraction, Carbon Engine, Recommendations)."""

from contextlib import asynccontextmanager
import logging
from dotenv import load_dotenv
from fastapi import FastAPI

from app.api.internal import router as internal_router
from app.recommendations.measures import MeasureLibraryUnavailableError, load_measure_library

load_dotenv()

logger = logging.getLogger("ecoledger")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        load_measure_library()
    except MeasureLibraryUnavailableError as exc:
        msg = f"[Startup Warning] {exc}. Recommendation scoring will return 503 until the file is restored."
        logger.warning(msg)
        print(msg)
    yield


app = FastAPI(
    title="EcoLedger Python Calculation & AI Service",
    version="1.0.0",
    description="Internal service for OCR, invoice structuring, GHG Scope 1-3 calculations, and optimization.",
    lifespan=lifespan,
)

app.include_router(internal_router)


@app.get("/health")
def health():
    return {"status": "ok", "service": "ecoledger-python-services"}
