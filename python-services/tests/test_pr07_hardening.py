"""PR07 regression tests for FastAPI production secret validation, readiness, and upload bounds."""

import asyncio
import httpx
import pytest


def test_production_rejects_weak_or_placeholder_internal_secret(monkeypatch):
    from app.main import app

    async def _post(headers=None):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.post(
                "/internal/carbon/calculate",
                json={"activities": [], "emissionFactors": [], "region": "India", "unitsProduced": 0},
                headers=headers,
            )

    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("INTERNAL_SERVICE_SECRET", "short-secret")
    assert asyncio.run(_post(headers={"X-Internal-Secret": "short-secret"})).status_code == 503

    placeholder = "replace-with-random-internal-secret-at-least-32-chars"
    monkeypatch.setenv("INTERNAL_SERVICE_SECRET", placeholder)
    assert asyncio.run(_post(headers={"X-Internal-Secret": placeholder})).status_code == 503


def test_ready_endpoint_and_production_startup_warning(monkeypatch, tmp_path, capsys):
    import app.recommendations.measures as measures_mod
    from app.main import app, lifespan

    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("INTERNAL_SERVICE_SECRET", "replace-with-placeholder-over-32-characters")

    async def _check():
        async with lifespan(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                r_ok = await client.get("/ready")
                monkeypatch.setattr(measures_mod, "DEFAULT_MEASURES_PATH", tmp_path / "missing.json")
                r_deg = await client.get("/ready")
                return r_ok, r_deg

    r_ok, r_deg = asyncio.run(_check())
    captured = capsys.readouterr()
    assert "[Startup Warning]" in captured.out
    assert r_ok.status_code == 200
    assert r_ok.json()["measures"] == "ok"
    assert r_deg.status_code == 503
    assert r_deg.json()["measures"] == "unavailable"


def test_ocr_endpoints_reject_empty_and_oversized_uploads(monkeypatch):
    from app.main import app
    from app.api.internal import MAX_UPLOAD_BYTES

    secret = "p" * 32
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("INTERNAL_SERVICE_SECRET", secret)

    async def _upload(content: bytes, filename: str = "test.pdf"):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.post(
                "/internal/ocr/extract",
                headers={"X-Internal-Secret": secret},
                files={"file": (filename, content, "application/pdf")},
            )

    res_empty = asyncio.run(_upload(b""))
    assert res_empty.status_code == 400

    res_large = asyncio.run(_upload(b"%PDF-" + (b"0" * MAX_UPLOAD_BYTES)))
    assert res_large.status_code == 413
