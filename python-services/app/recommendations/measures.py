"""Measure library loader and schema validation for EcoLedger recommendations."""

import json
from pathlib import Path
from typing import Any, List, Literal, Optional, Union
from pydantic import BaseModel, Field, model_validator


DEFAULT_MEASURES_PATH = Path(__file__).resolve().parents[3] / "seed" / "measures.json"


class MeasureLibraryUnavailableError(RuntimeError):
    """Raised when seed/measures.json cannot be found or read."""


class SourceReference(BaseModel):
    name: str = Field(min_length=1)
    url: str = Field(min_length=1)
    year: int = Field(ge=1990, le=2100)

    @model_validator(mode="after")
    def _non_blank(self):
        if not self.name.strip() or not self.url.strip():
            raise ValueError("Source name and url must be non-blank")
        return self


class TripleValue(BaseModel):
    low: float = Field(ge=0)
    likely: float = Field(ge=0)
    high: float = Field(ge=0)
    source: Union[SourceReference, Literal["TODO_VERIFY"]]

    # Optional calculation metadata stored on the measure triple
    basis: Optional[str] = None
    minInr: Optional[float] = None
    roundTo: Optional[int] = None
    kwhPerKwpYear: Optional[float] = None
    minKwp: Optional[float] = None
    defaultSavingsPerKgInr: Optional[float] = None
    plasticMultiplier: Optional[float] = None
    steelPricePerKgInr: Optional[float] = None
    plasticPricePerKgInr: Optional[float] = None

    @model_validator(mode="after")
    def _check_ordering_and_source(self):
        if not (self.low <= self.likely <= self.high):
            raise ValueError(f"Triple must satisfy low <= likely <= high (got {self.low}, {self.likely}, {self.high})")
        return self


class TriggerRule(BaseModel):
    metric: str = Field(min_length=1)
    minThreshold: float = Field(ge=0)


class MeasureDefinition(BaseModel):
    id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    category: str = Field(min_length=1)
    scope: int = Field(ge=1, le=3)
    group: Optional[str] = None
    excludes: List[str] = Field(default_factory=list)
    feasibilityScore: float = Field(ge=0, le=100)
    problemTemplate: str = ""
    descriptionTemplate: str = ""
    trigger: TriggerRule
    capex: TripleValue
    annualSavingFraction: TripleValue
    emissionReductionFraction: TripleValue


def get_measure_assumptions_status(measure: MeasureDefinition) -> str:
    """Return 'sourced', 'partly_unverified', or 'unverified' based on triple sources."""
    triples = [measure.capex, measure.annualSavingFraction, measure.emissionReductionFraction]
    sourced_count = sum(1 for t in triples if isinstance(t.source, SourceReference))
    if sourced_count == len(triples):
        return "sourced"
    if sourced_count == 0:
        return "unverified"
    return "partly_unverified"


def format_source_display(source: Union[SourceReference, str]) -> str:
    if isinstance(source, SourceReference):
        return f"{source.name} ({source.year}) — {source.url}"
    return str(source)


def validate_measure_entries(raw_entries: List[Any]) -> List[MeasureDefinition]:
    """Validate raw measure dicts, rejecting any entry missing source or TODO_VERIFY."""
    if not isinstance(raw_entries, list):
        raise ValueError("Measure library must be a JSON list")
    return [MeasureDefinition.model_validate(entry) for entry in raw_entries]


def load_measure_library(path: Optional[Union[str, Path]] = None) -> List[MeasureDefinition]:
    """Load and strictly validate seed/measures.json."""
    target = Path(path) if path is not None else DEFAULT_MEASURES_PATH
    if not target.exists():
        raise MeasureLibraryUnavailableError(
            f"Measure library file not found: {target}"
        )
    raw = json.loads(target.read_text(encoding="utf-8"))
    return validate_measure_entries(raw)
