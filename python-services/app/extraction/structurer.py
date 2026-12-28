"""Structured invoice extraction via LLM (Gemini/OpenAI) with deterministic fallback."""

import base64
import json
import math
import os
import re
from datetime import datetime
from typing import Any, Dict, List, Optional

import httpx
from pydantic import BaseModel, Field, field_validator

from app.carbon.factors import is_unit_compatible_with_activity, normalize_unit


ALLOWED_EXTRACTED_UNITS = {"kWh", "MWh", "litre", "kL", "kg", "g", "tonne", "m3"}
CANONICAL_PERIOD_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])\Z")
# Match complete units so that e.g. "grams" is never parsed as an unlabelled
# quantity and "tonnes" is never truncated to a different unit.
_MASS_UNIT = r"(?:kilograms?|kg|grams?|g|tonnes?|tons?|mt)"
_FUEL_UNIT = rf"(?:{_MASS_UNIT}|litres?|liters?|kl|l|m3|scm)"


class ExtractedInvoiceData(BaseModel):
    documentType: str = "other"  # electricity_bill | fuel_invoice | material_invoice | other
    activityType: str = "electricity"  # electricity | fuel | purchased_material
    category: str = "purchased_electricity"
    subType: Optional[str] = None
    fuelType: Optional[str] = None
    materialType: Optional[str] = None
    quantity: Optional[float] = Field(default=None, ge=0)
    unit: str = "kWh"
    amount: Optional[float] = Field(default=None, ge=0)
    currency: str = "INR"
    date: Optional[str] = None
    billingMonth: Optional[str] = None
    supplierName: Optional[str] = None
    invoiceNumber: Optional[str] = None
    confidence: float = Field(default=0.75, ge=0.0, le=1.0)
    extractionMethod: str = "deterministic_parser"
    warnings: List[str] = Field(default_factory=list)

    @field_validator("billingMonth")
    @classmethod
    def validate_billing_month(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip() if isinstance(value, str) else ""
        if not CANONICAL_PERIOD_RE.match(cleaned):
            raise ValueError("billingMonth must be in YYYY-MM format with calendar month 01-12")
        return cleaned

    @field_validator("date")
    @classmethod
    def validate_invoice_date(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            raise ValueError("date must be in YYYY-MM-DD format")
        datetime.strptime(value, "%Y-%m-%d")
        return value


EXTRACTION_PROMPT = """You are an AI data extraction service for EcoLedger (an MSME carbon accounting app).
Extract structured manufacturing activity data from the invoice/bill below and return ONLY valid JSON matching this schema:
{
  "documentType": "electricity_bill | fuel_invoice | material_invoice | other",
  "activityType": "electricity | fuel | purchased_material",
  "category": "purchased_electricity | stationary_combustion | mobile_combustion | purchased_goods",
  "subType": "grid | diesel | petrol | lpg | natural_gas | steel | recycled_steel | plastic | aluminum | copper | packaging",
  "fuelType": "diesel | petrol | lpg | natural_gas | null",
  "materialType": "steel | recycled_steel | plastic | aluminum | copper | packaging | null",
  "quantity": number or null,
  "unit": "kWh | MWh | litre | kg | tonne | m3",
  "amount": number or null,
  "currency": "INR",
  "date": "YYYY-MM-DD or null",
  "billingMonth": "YYYY-MM or null",
  "supplierName": "string or null",
  "invoiceNumber": "string or null",
  "confidence": number between 0 and 1
}
Never calculate carbon emissions. Extract only observed fields.
"""


def _parse_number(raw: str) -> Optional[float]:
    try:
        return float(raw.replace(",", "").strip())
    except ValueError:
        return None


def _reject_unrecognized_unit(match, warnings: List[str]) -> bool:
    """Avoid silently treating an explicit unsupported unit as the default."""
    if not match or match.group(2):
        return False
    trailing = match.string[match.end(1):]
    if re.match(r"[ \t]*[A-Za-z][A-Za-z0-9]*\b", trailing):
        warnings.append("Unrecognized quantity unit; enter the quantity and unit manually.")
        return True
    return False


def _normalize_date(raw_date: str) -> Optional[str]:
    cleaned = re.sub(r"\s*,\s*", ", ", re.sub(r"\s+", " ", raw_date.strip()))
    formats = [
        "%Y-%m-%d",
        "%d-%m-%Y",
        "%d/%m/%Y",
        "%d-%b-%Y",
        "%d-%B-%Y",
        "%d %B %Y",
        "%d %b %Y",
        "%B %d, %Y",
        "%b %d, %Y",
        "%B %d %Y",
        "%b %d %Y",
    ]
    for fmt in formats:
        try:
            return datetime.strptime(cleaned, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


_DATE_VALUE_RE = (
    r"("
    r"\d{4}-\d{2}-\d{2}"
    r"|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}"
    r"|\d{1,2}[\s\-]+[A-Za-z]{3,9}[\s\-]+\d{4}"
    r"|(?:January|February|March|April|May|June|July|August|September|October|November|December|"
    r"Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},?\s+\d{4}"
    r")"
)


def _extract_invoice_date(text: str) -> Optional[str]:
    # Strip Due Date and Billing Period segments so they are never mistaken for the invoice date.
    sanitized_lines = []
    for raw_line in text.splitlines():
        line = re.sub(r"[ \t]+", " ", raw_line).strip()
        line = re.sub(
            r"\b(?:(?:payment\s+)?due\s*date|billing\s*period)\b[^\n\r]*?(?=\b(?:invoice\s*date|bill\s*date|date\s*of\s*issue|billing\s*date)\b|$)",
            " ",
            line,
            flags=re.IGNORECASE,
        )
        sanitized_lines.append(line)
    sanitized = "\n".join(sanitized_lines)

    labelled_patterns = [
        r"\b(?:invoice\s*date|bill\s*date|date\s*of\s*issue|billing\s*date)\b\s*[:\-]?\s*" + _DATE_VALUE_RE,
        r"(?<!due\s)\bdate\b\s*[:\-]?\s*" + _DATE_VALUE_RE,
    ]
    for pat in labelled_patterns:
        for m in re.finditer(pat, sanitized, re.IGNORECASE):
            normalized = _normalize_date(m.group(1))
            if normalized:
                return normalized

    fallback_patterns = [
        r"\b(\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4})\b",
    ]
    for pat in fallback_patterns:
        m = re.search(pat, sanitized, re.IGNORECASE)
        if m:
            normalized = _normalize_date(m.group(1))
            if normalized:
                return normalized

    return None


def deterministic_parse_invoice(raw_text: str) -> ExtractedInvoiceData:
    """Rule-based Indian MSME invoice parser used as a zero-key reliable fallback."""
    text = raw_text or ""
    lower = text.lower()
    warnings: List[str] = []

    # Detect invoice number
    inv_match = re.search(
        r"(?:invoice\s*(?:no|number|#)|bill\s*(?:no|number|#))\s*[:\-]?\s*([A-Z0-9\-\/]+)",
        text,
        re.IGNORECASE,
    )
    invoice_number = inv_match.group(1).strip() if inv_match else None

    # Detect date
    date_iso: Optional[str] = _extract_invoice_date(text)
    if not date_iso:
        warnings.append("Invoice date not found; please verify date or billing month manually.")

    billing_month = None
    if billing_month is None:
        month_match = re.search(
            r"(?:billing\s*(?:month|period)|period)\s*[:\-]?\s*([A-Za-z]+\s+\d{4}|\d{4}-\d{2})",
            text,
            re.IGNORECASE,
        )
        if month_match:
            val = month_match.group(1).strip()
            if re.match(r"^\d{4}-\d{2}$", val):
                if CANONICAL_PERIOD_RE.match(val):
                    billing_month = val
                else:
                    warnings.append(f"Ignored invalid billing month '{val}'; expected YYYY-MM (01-12).")
            else:
                for fmt in ("%B %Y", "%b %Y"):
                    try:
                        billing_month = datetime.strptime(val, fmt).strftime("%Y-%m")
                        break
                    except ValueError:
                        pass
    if billing_month is None and date_iso:
        billing_month = date_iso[:7]

    # Detect supplier / utility name
    supplier_match = re.search(
        r"(?:supplier|vendor|from|utility|board|company)\s*[:\-]\s*([^\n\r]+)",
        text,
        re.IGNORECASE,
    )
    supplier_name = supplier_match.group(1).strip()[:80] if supplier_match else None

    # Detect total amount (Rs., INR, ₹) including Indian digit grouping and trailing /-
    amount: Optional[float] = None
    amt_match = re.search(
        r"(?:total\s*amount\s*payable|total\s*(?:amount|payable|bill)|amount\s*payable|net\s*(?:amount|payable)|bill\s*amount|grand\s*total|amount)\s*[:\-]?\s*(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d{1,2})?)(?:\s*/\-)?",
        text,
        re.IGNORECASE,
    )
    if amt_match:
        amount = _parse_number(amt_match.group(1))

    # Classify document & extract quantity + unit
    # Priority: electricity -> fuel -> purchased_material
    fallback_used = False
    unknown_document = False

    if any(k in lower for k in ["kwh", "mwh", "electricity", "units consumed", "power supply", "discom", "hpseb"]):
        doc_type = "electricity_bill"
        act_type = "electricity"
        category = "purchased_electricity"
        sub_type = "grid"
        fuel_type = None
        mat_type = None
        qty_match = re.search(
            r"(?:consumption|units\s*consumed|energy\s*consumed|billed\s*units|quantity)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)\s*(kwh|mwh|units)?",
            text,
            re.IGNORECASE,
        )
        if qty_match:
            quantity = _parse_number(qty_match.group(1))
            raw_unit = (qty_match.group(2) or "kWh").lower()
            unit = "MWh" if raw_unit == "mwh" else "kWh"
        else:
            fallback_used = True
            quantity = None
            unit = "kWh"
            meter_skip = ("meter", "reading", "previous", "current")
            non_meter_lines = "\n".join(
                ln for ln in text.splitlines() if not any(tok in ln.lower() for tok in meter_skip)
            )
            line_match = re.search(r"([\d,]+(?:\.\d+)?)\s*(kwh|mwh)\b", non_meter_lines, re.IGNORECASE)
            if line_match:
                quantity = _parse_number(line_match.group(1))
                unit = "MWh" if line_match.group(2).lower() == "mwh" else "kWh"
            else:
                prev_m = re.search(
                    r"(?:previous[^\n\r\d]*|meter\s*reading\s*previous[^\n\r\d]*)([\d,]+(?:\.\d+)?)\s*(kwh|mwh)?",
                    text,
                    re.IGNORECASE,
                )
                curr_m = re.search(
                    r"(?:current[^\n\r\d]*|meter\s*reading\s*current[^\n\r\d]*)([\d,]+(?:\.\d+)?)\s*(kwh|mwh)?",
                    text,
                    re.IGNORECASE,
                )
                if prev_m and curr_m:
                    prev_val = _parse_number(prev_m.group(1))
                    curr_val = _parse_number(curr_m.group(1))
                    prev_u = (prev_m.group(2) or "kWh").lower()
                    curr_u = (curr_m.group(2) or "kWh").lower()
                    if prev_val is not None and curr_val is not None:
                        if prev_u == "mwh" and curr_u == "mwh":
                            if curr_val >= prev_val:
                                quantity = round(curr_val - prev_val, 4)
                                unit = "MWh"
                        else:
                            p_kwh = prev_val * 1000.0 if prev_u == "mwh" else prev_val
                            c_kwh = curr_val * 1000.0 if curr_u == "mwh" else curr_val
                            if c_kwh >= p_kwh:
                                quantity = round(c_kwh - p_kwh, 4)
                                unit = "kWh"
                        if quantity is not None:
                            warnings.append(
                                "Computed electricity consumption from Current minus Previous meter reading; please verify."
                            )

    elif any(k in lower for k in ["diesel", "petrol", "hsd", "lpg", "natural gas", "fuel"]):
        doc_type = "fuel_invoice"
        act_type = "fuel"
        mat_type = None
        if "petrol" in lower or "gasoline" in lower:
            fuel_type = "petrol"
            category = "mobile_combustion"
        elif "lpg" in lower:
            fuel_type = "lpg"
            category = "stationary_combustion"
        elif "natural gas" in lower or "png" in lower or "cng" in lower:
            fuel_type = "natural_gas"
            category = "stationary_combustion"
        else:
            fuel_type = "diesel"
            category = "stationary_combustion"
        sub_type = fuel_type

        qty_match = re.search(
            rf"(?:quantity|qty|volume|fuel\s*supplied)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)\s*({_FUEL_UNIT}\b)?",
            text,
            re.IGNORECASE,
        )
        if not qty_match:
            qty_match = re.search(
                rf"([\d,]+(?:\.\d+)?)\s*({_FUEL_UNIT})\b",
                text,
                re.IGNORECASE,
            )
            if qty_match:
                fallback_used = True
        quantity = _parse_number(qty_match.group(1)) if qty_match else None
        if _reject_unrecognized_unit(qty_match, warnings):
            quantity = None
        default_fuel_unit = "kg" if fuel_type == "lpg" else ("m3" if fuel_type == "natural_gas" else "litre")
        raw_u = (qty_match.group(2) or default_fuel_unit) if qty_match else default_fuel_unit
        unit = normalize_unit(raw_u)

    else:
        fuel_type = None
        if "recycled steel" in lower:
            mat_type = "recycled_steel"
        elif "plastic" in lower or "polypropylene" in lower or "hdpe" in lower or "pvc" in lower or "polymer" in lower:
            mat_type = "plastic"
        elif "aluminum" in lower or "aluminium" in lower:
            mat_type = "aluminum"
        elif "copper" in lower:
            mat_type = "copper"
        elif "steel" in lower or "iron" in lower or "ms rod" in lower:
            mat_type = "steel"
        elif "packaging" in lower or "carton" in lower or "corrugated" in lower or "box" in lower:
            mat_type = "packaging"
        else:
            mat_type = None

        if mat_type is None:
            unknown_document = True
            doc_type = "other"
            act_type = "purchased_material"
            category = "purchased_goods"
            sub_type = None
            quantity = None
            unit = "kg"
            warnings.append("Could not identify the document type; choose it manually")
        else:
            doc_type = "material_invoice"
            act_type = "purchased_material"
            category = "purchased_goods"
            sub_type = mat_type

            qty_match = re.search(
                rf"(?:quantity|qty|net\s*weight|weight)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)\s*({_MASS_UNIT}\b)?",
                text,
                re.IGNORECASE,
            )
            if not qty_match:
                qty_match = re.search(rf"([\d,]+(?:\.\d+)?)\s*({_MASS_UNIT})\b", text, re.IGNORECASE)
                if qty_match:
                    fallback_used = True
            quantity = _parse_number(qty_match.group(1)) if qty_match else None
            if _reject_unrecognized_unit(qty_match, warnings):
                quantity = None
            raw_u = (qty_match.group(2) or "kg") if qty_match else "kg"
            unit = normalize_unit(raw_u)

    # Compute heuristic confidence
    score = 0.55
    if unknown_document:
        score = 0.30
    else:
        if quantity is not None:
            score += 0.22
        else:
            warnings.append("Could not confidently detect quantity; please enter manually.")
        if fallback_used:
            score -= 0.15
        if amount is not None:
            score += 0.10
        if date_iso or billing_month:
            score += 0.08
        if invoice_number:
            score += 0.03
        if fallback_used:
            score = min(score, 0.68)

    return ExtractedInvoiceData(
        documentType=doc_type,
        activityType=act_type,
        category=category,
        subType=sub_type,
        fuelType=fuel_type,
        materialType=mat_type,
        quantity=quantity,
        unit=unit,
        amount=amount,
        currency="INR",
        date=date_iso,
        billingMonth=billing_month,
        supplierName=supplier_name,
        invoiceNumber=invoice_number,
        confidence=round(max(0.0, min(score, 0.30 if unknown_document else 0.98)), 2),
        extractionMethod="deterministic_parser",
        warnings=warnings,
    )


def _validate_llm_output(parsed: Any, extraction_method: str) -> Optional[ExtractedInvoiceData]:
    """Validate LLM-returned invoice dict before accepting it; return None on any invalid field."""
    if not isinstance(parsed, dict):
        return None
    raw_unit = parsed.get("unit")
    if not isinstance(raw_unit, str) or not raw_unit.strip():
        return None
    norm_unit = normalize_unit(raw_unit)
    if norm_unit not in ALLOWED_EXTRACTED_UNITS:
        return None

    act_type = parsed.get("activityType")
    if act_type not in ("electricity", "fuel", "purchased_material"):
        return None
    if not is_unit_compatible_with_activity(act_type, norm_unit):
        return None
    # Mass and volume cannot be interconverted without a documented density.
    fuel = parsed.get("fuelType") or parsed.get("subType")
    fuel_units = {"diesel": {"litre", "kL"}, "petrol": {"litre", "kL"},
                  "lpg": {"kg", "g", "tonne"}, "natural_gas": {"m3"}}
    if act_type == "fuel" and isinstance(fuel, str) and fuel in fuel_units and norm_unit not in fuel_units[fuel]:
        return None

    qty = parsed.get("quantity")
    if qty is not None:
        if isinstance(qty, bool) or not isinstance(qty, (int, float)) or not math.isfinite(qty) or qty < 0:
            return None

    clean: Dict[str, Any] = dict(parsed)
    billing_month = clean.get("billingMonth")
    if billing_month is not None:
        if not isinstance(billing_month, str) or not CANONICAL_PERIOD_RE.match(billing_month.strip()):
            return None
        clean["billingMonth"] = billing_month.strip()
    clean["unit"] = norm_unit
    clean["extractionMethod"] = extraction_method
    try:
        return ExtractedInvoiceData(**clean)
    except Exception:
        return None


async def _call_gemini(
    raw_text: str, image_bytes: Optional[bytes], mime_type: Optional[str], api_key: str
) -> Optional[ExtractedInvoiceData]:
    parts = [{"text": EXTRACTION_PROMPT + "\n\nDocument text:\n" + (raw_text or "[See attached image]")}]
    if image_bytes and mime_type and mime_type.startswith("image/"):
        parts.append(
            {
                "inline_data": {
                    "mime_type": mime_type,
                    "data": base64.b64encode(image_bytes).decode("utf-8"),
                }
            }
        )

    url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent"
    headers = {"x-goog-api-key": api_key, "Content-Type": "application/json"}
    payload = {
        "contents": [{"parts": parts}],
        "generationConfig": {"responseMimeType": "application/json", "temperature": 0.1},
    }
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(url, headers=headers, json=payload)
            if resp.status_code != 200:
                return None
            data = resp.json()
            text_out = data["candidates"][0]["content"]["parts"][0]["text"]
            parsed = json.loads(text_out)
            return _validate_llm_output(parsed, "gemini_llm")
    except Exception:
        return None


async def _call_openai(raw_text: str, api_key: str) -> Optional[ExtractedInvoiceData]:
    if not raw_text.strip():
        return None
    url = "https://api.openai.com/v1/chat/completions"
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    payload = {
        "model": "gpt-4o-mini",
        "temperature": 0.1,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": EXTRACTION_PROMPT},
            {"role": "user", "content": raw_text},
        ],
    }
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(url, headers=headers, json=payload)
            if resp.status_code != 200:
                return None
            data = resp.json()
            text_out = data["choices"][0]["message"]["content"]
            parsed = json.loads(text_out)
            return _validate_llm_output(parsed, "openai_llm")
    except Exception:
        return None


async def structure_invoice(
    raw_text: str,
    image_bytes: Optional[bytes] = None,
    mime_type: Optional[str] = None,
) -> ExtractedInvoiceData:
    """Structure extracted text (or image) using configured LLM, falling back to deterministic parser."""
    gemini_key = os.getenv("GEMINI_API_KEY") or os.getenv("LLM_API_KEY")
    openai_key = os.getenv("OPENAI_API_KEY")

    if gemini_key:
        res = await _call_gemini(raw_text, image_bytes, mime_type, gemini_key)
        if res is not None:
            return res

    if openai_key:
        res = await _call_openai(raw_text, openai_key)
        if res is not None:
            return res

    return deterministic_parse_invoice(raw_text)
