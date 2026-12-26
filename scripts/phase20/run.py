"""Run from any directory using python-services/.venv's Python, with -B."""
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from importlib.metadata import version

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ACTIVE = json.loads((HERE / "acceptance.json").read_text())
DECISIONS = json.loads((HERE / "decisions.json").read_text())
CATALOG = {**ACTIVE, **DECISIONS}
OLD = ["tests/api.test.js", "tests/flow.test.js", "tests/mongo.test.js"]
NEW = ["tests/phase1-local.test.js", "tests/phase1.test.js"]
INPUTS = ["backend/src", "backend/scripts", "backend/package.json", "backend/nodemon.json",
          *["backend/" + name for name in OLD + NEW], "backend/tests/support/auditStack.js",
          "frontend/src", "frontend/tests/phase1.test.cjs", "python-services/app",
          "python-services/tests/test_ecoledger_python.py", "python-services/tests/test_audit_regressions.py",
          "docs/FACTOR_AUDIT.md", "start-dev.ps1", "seed/emission-factors.json",
          "seed/measures.json", "seed/sample_invoices"]


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def inputs():
    for item in INPUTS:
        src = ROOT / item
        for path in sorted(src.rglob("*")) if src.is_dir() else [src]:
            if path.is_file() and "__pycache__" not in path.parts and path.suffix in {
                    ".js", ".cjs", ".jsx", ".json", ".py", ".md", ".pdf", ".ps1", ".css"}:
                yield path


def hashes():
    files = [*inputs(), *(p for p in HERE.iterdir() if p.suffix in {".py", ".json", ".cjs"})]
    return {p.relative_to(ROOT).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(files)}


def replace(source, old, new, count=1):
    check(source.count(old) == count, "Phase 1 harness changed, inspect adapter for " + old)
    return source.replace(old, new)


def prepare(work):
    for path in inputs():
        dest = work / path.relative_to(ROOT)
        dest.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(path, dest)
    support = work / "phase20"
    support.mkdir()
    for src in HERE.iterdir():
        if src.suffix in {".py", ".cjs", ".json"}:
            shutil.copyfile(src, support / src.name)

    # Adapt only the disposable copies. Exact matches fail closed on fixture drift.
    stack = work / "backend/tests/support/auditStack.js"
    code = replace(stack.read_text(), "fs.existsSync(interpreter) ? interpreter : 'python'",
                   "process.env.AUDIT_PYTHON")
    code = replace(code, "if (child && child.exitCode === null) child.kill();", """
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, 'exit', { signal: AbortSignal.timeout(10000) });
        child.kill();
        await stopped;
      }
    } finally {""")
    code = replace(code, "finally { await mongo.stop(); }", "finally { await mongo.stop(); }\n    }")
    stack.write_text(code, encoding="utf8")
    for kind, name, ctx in [
        ("local", "backend/tests/phase1-local.test.js",
         "clearLocalDb: require('../src/config/localModel').clearLocalDb"),
        ("integration", "backend/tests/phase1.test.js",
         "app, api, power, org, seed, period, Activity, Calculation, Document, Recommendation, "
         "EmissionFactor, seedEmissionFactors, duringOutage, preview, generate, confirm, document, add"),
        ("frontend", "frontend/tests/phase1.test.cjs", "page"),
    ]:
        path = work / name
        code = path.read_text(encoding="utf8")
        prefix = "const adapter = require('../../phase20/register.cjs').register('" + kind + "', () => ({" + ctx + "}));\n"
        code = prefix + code.replace("require('node:test')", "adapter", 1)
        if kind == "integration":
            # Reuse the original five model interception points and every assertion.
            for counter, count in [("reads", 1), ("arrived", 2)]:
                gate = ("  let " + counter + " = 0, release;\n"
                        "  const gate = new Promise(resolve => { release = resolve; });\n"
                        "  const timeout = setTimeout(release, 2000);\n"
                        "  t.after(() => clearTimeout(timeout));")
                code = replace(code, gate, "", count)
                code = replace(code, "if (++" + counter + " === 2) release();", "", count)
            code = replace(code, "await gate;", "await t.arrive();", 3)
        if kind == "frontend":
            (work / "frontend/generated").mkdir()
            code = replace(code, "const errors = [];", "const errors = []; adapter.errors.push(errors);")
            code = replace(code, "selectedPeriod: period, organization: api.organization",
                           "selectedPeriod: period, organization: api.organization, refreshSession: async () => {}")
            code = replace(code, "new Function('module', 'require', 'localStorage', 'setTimeout', 'clearTimeout', 'Promise', code)",
                           "adapter.compile(file, code)")
        path.write_text(code, encoding="utf8")


def run(work, suite, args=None):
    folder = "python-services" if suite == "python" else suite.split("-")[0]
    result = work / (suite + ".json")
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "SYSTEMROOT", "TEMP", "TMP", "PATH", "COMSPEC", "PATHEXT", "WINDIR", "USERPROFILE",
        "LOCALAPPDATA", "APPDATA", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "HOME"}}
    env.update(AUDIT_RESULT=str(result), AUDIT_PYTHON=sys.executable, PYTHON_DOTENV_DISABLED="1",
               PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", MONGOMS_RUNTIME_DOWNLOAD="false", PYTHONHASHSEED="0",
               MONGOMS_DOWNLOAD_DIR=str(ROOT / "backend/node_modules/.cache/mongodb-memory-server"),
               NODE_PATH=str(ROOT / folder / "node_modules"))
    if args:
        include = "generated/**/*.js" if suite == "frontend" else "src/**/*.js"
        cmd = ["node", "--test", "--test-concurrency=1", "--test-reporter=../phase20/reporter.cjs",
               "--experimental-test-coverage", "--test-coverage-include=" + include, *args]
    else:
        cmd = [sys.executable, "-B", "-X", "utf8", "../phase20/python_run.py"]
    print("Running", suite, flush=True)
    proc = subprocess.run(cmd, cwd=work / folder, env=env, capture_output=True)
    check(result.exists(), suite + " reporter failed, exit " + str(proc.returncode))
    data = json.loads(result.read_text(encoding="utf8"))
    rows = data["results"]
    print(suite, Counter(r["status"] for r in rows), data.get("coverage", {}).get("total"), flush=True)
    data["exit"] = proc.returncode
    return data


def validate(suites):
    check(Counter(row["group"] for row in CATALOG.values()) ==
          Counter(A=75, B=12, D=24, E=1, control=7), "Invalid audit counts")
    check(len(set(row["name"] for row in CATALOG.values())) == 119, "Duplicate case name")
    check(not ACTIVE.keys() & DECISIONS.keys(), "Decision in acceptance set")
    found = {}
    for suite, data in suites.items():
        rows = data["results"]
        if suite != "python":
            counts = data["counts"]
            check(counts["tests"] == len(rows) and not counts["todo"] and not counts["cancelled"],
                  suite + " incomplete test execution")
            for outcome in ("passed", "failed", "skipped"):
                check(counts[outcome] == sum(row["status"] == outcome for row in rows),
                      suite + " inconsistent reporter totals")
        else:
            check(data["replaced"] == ["P21", "P8"], "Python replacements missing")
        baseline = []
        for row in rows:
            parts = row["name"].removeprefix("DECISION ").split(" ", 1)
            key = parts[0]
            if key not in CATALOG:
                baseline.append(row)
                continue
            check(key not in found, "Repeated " + key)
            check((row["status"] == "skipped") == (key in DECISIONS), "Unexpected skip " + key)
            check(row["status"] in {"passed", "failed", "skipped"}, "Unexpected outcome " + key)
            row["id"] = key
            row["group"] = CATALOG[key]["group"]
            if "criterion" in CATALOG[key]:
                row["criterion"] = CATALOG[key]["criterion"]
            if row["status"] == "failed":
                if suite == "python":
                    check(row["phase"] == "call" and row["error"].startswith(("assert ", "AssertionError")),
                          key + " unexpected pytest error")
                else:
                    check(row["error"] == "ERR_ASSERTION" or
                          (key in ("H7", "H8") and row.get("message", "").startswith("expected 400 ")),
                          key + " unexpected test or fixture error")
            found[key] = row["status"]
        check(len(baseline) == (0 if suite == "frontend" else 27), suite + " baseline count mismatch")
        check(all(r["status"] == "passed" for r in baseline), suite + " baseline failed or skipped")
        check(data["exit"] == int(any(r["status"] == "failed" for r in rows)), suite + " exit mismatch")
        check(data["coverage"]["files"], suite + " coverage missing")
    check(found.keys() == CATALOG.keys(), "Missing IDs " + str(CATALOG.keys() - found.keys()))
    barriers = {d["id"]: d for d in suites["backend"]["diagnostics"] if "arrivals" in d}
    check(set(barriers) == {"H51", "H52", "H53", "H55", "H76"}, "Missing barrier evidence")
    check(all(d["arrivals"] == 2 and not d["expired"] and len(d["responses"]) == 2
              for d in barriers.values()), "Concurrency gate failed")
    check(any(d["id"] == "H58" and "after" in d for d in suites["backend"]["diagnostics"]),
          "H58 did not reach verified evidence comparison")
    for event in suites["frontend"]["diagnostics"]:
        if "rejectedEffects" in event:
            check(found[event["id"]] == "failed", "Unhandled frontend rejection passed")
    return {label: dict(Counter(found[k] for k, v in CATALOG.items() if v["group"] == label))
            for label in ("A", "B", "E", "control", "D")}


def markdown(report):
    lines = ["# Phase 2.0 execution and coverage", "",
             f"Node {report['node']}, Python {report['python']}, pytest {report['pytest']}.",
             "Counts combine the unchanged baseline and the active audit cases. "
             "Only pending decisions may be skipped.", "",
             "| Suite | Executed | Passed | Failed | Pending |",
             "|---|---:|---:|---:|---:|"]
    for suite, data in report["suites"].items():
        counts = Counter(row["status"] for row in data["results"])
        lines.append(f"| {suite} | {counts['passed'] + counts['failed']} | {counts['passed']} "
                     f"| {counts['failed']} | {counts['skipped']} |")
    lines += ["", "## Audit outcomes", "",
              "| Original class | Result | IDs |", "|---|---|---|"]
    for label, counts in report["summary"].items():
        for status in counts:
            keys = [r["id"] for data in report["suites"].values() for r in data["results"]
                    if r.get("group") == label and r["status"] == status]
            lines.append(f"| {label} | {status} ({len(keys)}) | {', '.join(keys)} |")
    lines += ["", "## Revised criteria and evidence fixture", "",
              "| ID | Criterion | Result |", "|---|---|---|"]
    for data in report["suites"].values():
        for row in data["results"]:
            if "criterion" in row:
                lines.append(f"| {row['id']} | {row['criterion']} | {row['status']} |")
    lines += ["", "## Runtime observations", ""]
    for data in report["suites"].values():
        for diagnostic in data.get("diagnostics", []):
            lines.append("- `" + json.dumps(diagnostic) + "`")
    for suite in ("backend", "frontend"):
        label = "backend source" if suite == "backend" else "executed frontend modules, esbuild output"
        lines += ["", "## Node V8 coverage for " + label, "",
                  "| File | Lines | Branches | Functions |", "|---|---:|---:|---:|"]
        cov = report["suites"][suite]["coverage"]
        for file, stats in [("**Measured total**", cov["total"]), *cov["files"].items()]:
            lines.append(f"| {file} | {stats['lines']:.2f}% | {stats['branches']:.2f}% "
                         f"| {stats['functions']:.2f}% |")
    lines += ["", "## Python app line coverage", "",
              "The pytest process traces Python line events. The denominator includes positive "
              "bytecode line starts in every app module and nested code object. "
              "The separate FastAPI subprocess is outside this measurement.", "",
              "| File | Lines hit | Line starts | Percentage |", "|---|---:|---:|---:|"]
    cov = report["suites"]["python"]["coverage"]
    for file, stats in [("**Measured total**", cov["total"]), *cov["files"].items()]:
        ratio = f"{100 * stats['hit'] / stats['lines']:.2f}%" if stats["lines"] else "—"
        lines.append(f"| {file} | {stats['hit']} | {stats['lines']} | {ratio} |")
    return "\n".join(lines) + "\n"


def main():
    check(__debug__, "Python assertions must be enabled")
    before = hashes()
    with tempfile.TemporaryDirectory(prefix="ecoledger-phase20-") as temp:
        work = Path(temp)
        prepare(work)
        suites = {
            "backend": run(work, "backend", OLD + NEW),
            "frontend": run(work, "frontend", ["tests/phase1.test.cjs"]),
            "python": run(work, "python"),
        }
    check(hashes() == before, "Inputs changed during run")
    report = {"node": subprocess.check_output(["node", "--version"], text=True).strip(),
              "python": sys.version.split()[0], "pytest": version("pytest"), "sha256": before,
              "suites": suites}
    try:
        report["summary"] = validate(suites)
    finally:
        output = HERE / "reports"
        output.mkdir(exist_ok=True)
        (output / "results.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
    (output / "summary.md").write_text(markdown(report), encoding="utf8")
    print(report["summary"])
    print("Reports:", output)
    return int(any(s["exit"] for s in suites.values()))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except RuntimeError as error:
        print("Test infrastructure or validation error:", error, file=sys.stderr)
        sys.exit(2)
