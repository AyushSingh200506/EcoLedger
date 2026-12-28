"""EcoLedger Python FastAPI Microservice (OCR, AI Extraction, Carbon Engine, Recommendations)."""

from contextlib import asynccontextmanager
import logging
import os
from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from app.api.internal import router as internal_router
from app.recommendations.measures import MeasureLibraryUnavailableError, load_measure_library

load_dotenv()

logger = logging.getLogger("ecoledger")


class _SuppressAccessLog(logging.Filter):
    def filter(self, record):
        # Uvicorn includes the raw request target, including its query string.
        return False


# Also protect direct `uvicorn app.main:app` launches without --no-access-log.
logging.getLogger("uvicorn.access").addFilter(_SuppressAccessLog())

_PLACEHOLDER_PREFIXES = ("replace-with-", "changeme", "your-secret", "example-")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    app_env = os.getenv("APP_ENV", "").strip().lower()
    secret = os.getenv("INTERNAL_SERVICE_SECRET", "").strip()
    if app_env == "production" and (
        len(secret) < 32 or any(secret.lower().startswith(p) for p in _PLACEHOLDER_PREFIXES)
    ):
        warn_msg = (
            "[Startup Warning] APP_ENV=production without a valid >=32-char INTERNAL_SERVICE_SECRET; "
            "internal endpoints will reject requests with 503."
        )
        logger.warning(warn_msg)
        print(warn_msg)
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


@app.get("/ready")
def ready():
    try:
        load_measure_library()
        return {"status": "ok", "service": "ecoledger-python-services", "measures": "ok"}
    except MeasureLibraryUnavailableError:
        return JSONResponse(
            status_code=503,
            content={"status": "degraded", "service": "ecoledger-python-services", "measures": "unavailable"},
        )
