"""Isolated pytest process. Measure only the Python app, including worker threads."""
import dis
import json
import os
from pathlib import Path
import sys
import threading
from types import CodeType

import dotenv
import pytest

dotenv.load_dotenv = lambda *args, **kwargs: False
root = Path.cwd()
sys.path.insert(0, str(root))
here = Path(__file__).parent
active = json.loads((here / "acceptance.json").read_text())
decisions = json.loads((here / "decisions.json").read_text())
by_name = {row["name"]: key for key, row in {**active, **decisions}.items()}
selected = {}
results = []
replaced = set()


def pytest_collection_modifyitems(config, items):
    removed = []
    for item in items[:]:
        if item.path.name == "test_ecoledger_python.py":
            continue
        if item.path.name == "criteria.py":
            key = item.name.split("_")[1]
            assert key in ("P8", "P21")
        else:
            key = by_name[item.name]
            if key in decisions:
                item.add_marker(pytest.mark.skip(reason="Pending explicit approval"))
            elif active[key]["group"] == "B":
                removed.append(item)
                replaced.add(key)
                items.remove(item)
                continue
        assert key not in selected.values()
        selected[item.nodeid] = key
    if removed:
        config.hook.pytest_deselected(items=removed)
    assert replaced == {"P8", "P21"}


@pytest.fixture(autouse=True)
def guard(request, monkeypatch):
    """Check alternate-success paths without replacing confirmed test bodies."""
    key = selected.get(request.node.nodeid)
    module = request.module
    if key in ("P9", "P10"):
        validate = module._validate_llm_output

        def validated(data, method):
            result = validate(data, method)
            field = "billingMonth" if key == "P9" else "date"
            if result and result.warnings and getattr(result, field) == data[field]:
                label = "month" if key == "P9" else "date"
                assert any(label in str(w).lower() for w in result.warnings), "Unrelated warning"
            return result

        monkeypatch.setattr(module, "_validate_llm_output", validated)
    if key in ("P11", "P12"):
        build = module.electricity

        def checked(period):
            try:
                return build(period)
            except module.ValidationError as error:
                assert all("reportingPeriod" in e["loc"] for e in error.errors()), "Unrelated error"
                raise

        monkeypatch.setattr(module, "electricity", checked)
    if key == "P20":
        generate = module.generate_candidates_with_meta

        def checked_candidates(*args, **kwargs):
            response = generate(*args, **kwargs)
            assert [c.code for c in response[0]] == ["ROOFTOP_SOLAR"]
            return response

        monkeypatch.setattr(module, "generate_candidates_with_meta", checked_candidates)


def pytest_runtest_logreport(report):
    if report.when != "call" and not (report.failed or report.skipped):
        return
    name = report.nodeid.split("::")[-1]
    key = selected.get(report.nodeid)
    row = {"name": (key + " " if key else "") + name, "status": report.outcome}
    if report.failed:
        row["error"] = report.longrepr.reprcrash.message.splitlines()[0][:140]
        row["phase"] = report.when
    results.append(row)


def line_numbers(code):
    lines = {n for _, n in dis.findlinestarts(code) if n and n > 0}
    for const in code.co_consts:
        if isinstance(const, CodeType):
            lines.update(line_numbers(const))
    return lines


# Use the same interpreter for compilation and tracing. Unimported files count as zero.
files = sorted((root / "app").rglob("*.py"))
targets = {str(p): set() for p in files}


def trace_call(frame, event, arg):
    hits = targets.get(frame.f_code.co_filename)
    if hits is not None:
        def record(frame, event, arg):
            if event == "line":
                hits.add(frame.f_lineno)
            return record
        return record


def coverage():
    rows = {}
    for path in files:
        possible = line_numbers(compile(path.read_bytes(), str(path), "exec"))
        hits = targets[str(path)] & possible
        rows[path.relative_to(root).as_posix()] = dict(hit=len(hits), lines=len(possible),
                                                        missing=sorted(possible - hits))
    total = sum(v["lines"] for v in rows.values())
    hit = sum(v["hit"] for v in rows.values())
    return dict(files=rows, total=dict(hit=hit, lines=total, percent=round(100 * hit / total, 2)))


if __name__ == "__main__":
    threading.settrace(trace_call)
    sys.settrace(trace_call)
    try:
        code = pytest.main(["-q", "--tb=line", "--capture=sys", "-p", "no:cacheprovider",
                            "-W", "error::pytest.PytestUnhandledThreadExceptionWarning",
                            "-W", "error::pytest.PytestUnraisableExceptionWarning",
                            "tests/test_ecoledger_python.py", "tests/test_audit_regressions.py",
                            str(here / "criteria.py")], plugins=[sys.modules[__name__]])
    finally:
        sys.settrace(None)
        threading.settrace(None)
    Path(os.environ["AUDIT_RESULT"]).write_text(json.dumps(
        dict(results=results, coverage=coverage(), replaced=sorted(replaced))), encoding="utf8")
    sys.exit(code)
