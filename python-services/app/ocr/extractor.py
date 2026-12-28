"""Document text extraction (PDF, text/CSV, and optional image OCR)."""

import io
import os
import shutil
from typing import Optional, Tuple

try:
    import pdfplumber
except ImportError:
    pdfplumber = None

try:
    from pypdf import PdfReader
except ImportError:
    PdfReader = None


def extract_text_from_bytes(
    file_bytes: bytes, filename: str, mime_type: Optional[str] = None
) -> Tuple[str, str, Optional[str]]:
    """
    Extract raw text from uploaded PDF, text, or image bytes.

    Returns:
        (extracted_text, extraction_engine, warning_or_none)
    """
    ext = os.path.splitext(filename.lower())[1]
    mime = (mime_type or "").lower()

    # 1. Plain text / CSV
    if ext in {".txt", ".csv"} or mime.startswith("text/"):
        text = file_bytes.decode("utf-8", errors="replace").strip()
        return text, "text_decoder", None

    # 2. PDF documents
    if ext == ".pdf" or "pdf" in mime:
        text_chunks = []
        engine = "pdfplumber"
        if pdfplumber is not None:
            try:
                with pdfplumber.open(io.BytesIO(file_bytes)) as pdf:
                    for page in pdf.pages:
                        page_text = page.extract_text() or ""
                        if page_text.strip():
                            text_chunks.append(page_text)
            except Exception:
                pass

        if not text_chunks and PdfReader is not None:
            engine = "pypdf"
            try:
                reader = PdfReader(io.BytesIO(file_bytes))
                for page in reader.pages:
                    page_text = page.extract_text() or ""
                    if page_text.strip():
                        text_chunks.append(page_text)
            except Exception as exc:
                return "", "pdf_error", f"Failed to parse PDF: {exc}"

        combined = "\n".join(text_chunks).strip()
        if combined:
            return combined, engine, None
        return (
            "",
            "pdf_scanned",
            "PDF appears to contain scanned images with no embedded text. Configure GEMINI_API_KEY or install OCR to extract scanned PDFs.",
        )

    # 3. Images (PNG/JPG/WEBP)
    if ext in {".png", ".jpg", ".jpeg", ".webp", ".bmp"} or mime.startswith("image/"):
        # Try RapidOCR if installed
        try:
            from rapidocr_onnxruntime import RapidOCR  # type: ignore

            ocr = RapidOCR()
            result, _ = ocr(file_bytes)
            if result:
                lines = [item[1] for item in result if len(item) >= 2]
                return "\n".join(lines), "rapidocr", None
        except ImportError:
            pass
        except Exception as exc:
            return "", "rapidocr_error", f"RapidOCR failed: {exc}"

        # Try pytesseract only if binary is available
        if shutil.which("tesseract"):
            try:
                import pytesseract  # type: ignore
                from PIL import Image

                img = Image.open(io.BytesIO(file_bytes))
                text = pytesseract.image_to_string(img).strip()
                if text:
                    return text, "tesseract", None
            except Exception as exc:
                return "", "tesseract_error", f"Tesseract failed: {exc}"

        return (
            "",
            "image_no_local_ocr",
            "No local image OCR engine found. Provide GEMINI_API_KEY/OPENAI_API_KEY for Vision extraction or upload a digital PDF/text invoice.",
        )

    return "", "unsupported", f"Unsupported file format: {ext or mime}"
