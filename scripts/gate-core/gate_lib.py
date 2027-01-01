#!/usr/bin/env python3
"""Compare pytest junit results with a known-red list.

``future`` shifts the fast pytest layer 30 days and reads
``quality/known-red-future.txt``.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime
import fcntl
import json
import os
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path


def _local(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _read_nodes(path: Path) -> list[str]:
    nodes: list[str] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        text = line.split("#", 1)[0].strip()
        if text:
            nodes.append(text)
    return nodes


FLAKE_LEDGER_DAYS = 14


def read_flake_ledger(path: Path) -> dict[str, tuple[str, int]]:
    """Read ``node -> (last seen date, count)`` from ``node\tyyyy-mm-dd\tcount`` rows."""
    rows: dict[str, tuple[str, int]] = {}
    if not path.is_file():
        return rows
    for line in path.read_text(encoding="utf-8").splitlines():
        text = line.strip()
        if not text or text.startswith("#"):
            continue
        parts = text.split("\t")
        if len(parts) < 2 or not parts[0]:
            continue
        try:
            count = int(parts[2]) if len(parts) > 2 else 1
        except ValueError:
            count = 1
        rows[parts[0]] = (parts[1], count)
    return rows


def write_flake_ledger(path: Path, rows: dict[str, tuple[str, int]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [
        "# Flakes that failed in a full run and passed when rerun alone.",
        "# A node that flakes again fails the gate; an entry older than",
        f"# {FLAKE_LEDGER_DAYS} days fails the guard test.",
    ]
    for node in sorted(rows):
        seen, count = rows[node]
        lines.append(f"{node}\t{seen}\t{count}")
    text = "\n".join(lines) + "\n"
    handle, temp = tempfile.mkstemp(dir=str(path.parent), prefix=".flakes.", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(temp)
        raise


def record_flakes(nodes: list[str], ledger: Path | None, today: str | None = None) -> list[str]:
    """Append this run's flakes and return the nodes that were already on the ledger.

    Concurrent callers share one ledger file. The read-modify-write holds an
    exclusive lock so one update cannot drop another.
    """
    if ledger is None or not nodes:
        return []
    stamp = today or datetime.date.today().isoformat()
    ledger.parent.mkdir(parents=True, exist_ok=True)
    lock_path = ledger.parent / f".{ledger.name}.lock"
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        rows = read_flake_ledger(ledger)
        repeated = [node for node in sorted(nodes) if node in rows]
        for node in sorted(nodes):
            _seen, count = rows.get(node, ("", 0))
            rows[node] = (stamp, count + 1)
        write_flake_ledger(ledger, rows)
        return repeated
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


def _repo_root() -> Path:
    """Nearest ancestor with a git dir, a worktree ``.git`` file, or ``pyproject.toml``."""
    here = Path(__file__).resolve()
    for candidate in here.parents:
        git_path = candidate / ".git"
        if git_path.is_dir() or git_path.is_file() or (candidate / "pyproject.toml").is_file():
            return candidate
    raise RuntimeError("repo root not found")


def nodeid_from_testcase(case: ET.Element, root: Path) -> str:
    """Rebuild a pytest node id from one junit testcase."""
    name = case.get("name") or ""
    classname = case.get("classname") or ""
    file_attr = case.get("file")
    if file_attr:
        file_path = Path(file_attr)
        if file_path.is_absolute():
            try:
                rel = file_path.resolve().relative_to(root.resolve()).as_posix()
            except ValueError:
                rel = file_path.as_posix()
        else:
            rel = file_attr.replace("\\", "/")
        module = rel[:-3].replace("/", ".") if rel.endswith(".py") else rel.replace("/", ".")
        if classname == module:
            classes: list[str] = []
        elif classname.startswith(module + "."):
            classes = classname[len(module) + 1 :].split(".")
        else:
            classes = []
        parts = [rel, *classes]
        if name:
            parts.append(name)
        return "::".join(parts)

    class_parts = classname.split(".") if classname else []
    for length in range(len(class_parts), 0, -1):
        candidate = root.joinpath(*class_parts[:length]).with_suffix(".py")
        if candidate.is_file():
            rel = candidate.relative_to(root).as_posix()
            classes = class_parts[length:]
            parts = [rel, *classes]
            if name:
                parts.append(name)
            return "::".join(parts)
    if classname and name:
        return f"{classname}::{name}"
    return name or classname


def _status(case: ET.Element) -> str:
    kinds = {_local(child.tag) for child in list(case)}
    if "failure" in kinds or "error" in kinds:
        return "failed"
    if "skipped" in kinds:
        return "skipped"
    return "passed"


def _iter_testcases(junit_path: Path) -> list[ET.Element]:
    root = ET.parse(junit_path).getroot()
    return [elem for elem in root.iter() if _local(elem.tag) == "testcase"]


FAST_COLLECTED_FLOOR = 4000


def accept_pytest(exit_code: int, collected: int, floor: int | None = None) -> int:
    """Fail a crash, a short collection, or any pytest exit other than 0 or 1."""
    if exit_code not in (0, 1) or collected < 1 or (floor is not None and collected < floor):
        print(f"PYTEST FAIL exit={exit_code} collected={collected}")
        return 1
    return 0


def collected_tests(junit_path: Path) -> int:
    """Tests that actually ran. A skipped case is not evidence the suite is intact."""
    if not junit_path.is_file():
        return 0
    return sum(1 for case in _iter_testcases(junit_path) if _status(case) != "skipped")


def skipped_tests(junit_path: Path) -> int:
    """Skipped junit cases. The ceiling fails only when this count rises."""
    if not junit_path.is_file():
        return 0
    return sum(1 for case in _iter_testcases(junit_path) if _status(case) == "skipped")


def _as_int(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return 0
    return value


def vitest_skipped_count(path: Path) -> int:
    """Skipped, pending, and todo cases in a Vitest JSON report.

    Assertion statuses win when the report lists them. Otherwise the count is
    ``numPendingTests`` plus ``numTodoTests`` plus ``numSkippedTests``.
    """
    if not path.is_file():
        return 0
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        return 0
    if not isinstance(payload, dict):
        return 0
    results = payload.get("testResults")
    saw = False
    count = 0
    if isinstance(results, list):
        for result in results:
            if not isinstance(result, dict):
                continue
            assertions = result.get("assertionResults")
            if not isinstance(assertions, list):
                continue
            saw = True
            for assertion in assertions:
                if not isinstance(assertion, dict):
                    continue
                if assertion.get("status") in {"pending", "skipped", "todo"}:
                    count += 1
    if saw:
        return count
    return (
        _as_int(payload.get("numPendingTests"))
        + _as_int(payload.get("numTodoTests"))
        + _as_int(payload.get("numSkippedTests"))
    )


def require_nonzero_targets(name: str, targets: int) -> int:
    """Fail closed when a static check scanned nothing."""
    if targets <= 0:
        print(f"ZERO TARGETS {name}")
        return 1
    print(f"targets: PASS {name} {targets}")
    return 0


def compare_junit(
    junit_path: Path,
    known_red_path: Path,
    *,
    skip_path: Path | None = None,
    extra_junit: tuple[Path, ...] = (),
) -> int:
    """Fail on a new red node or a listed node that passed.

    The last line is ``known-red: PASS failed=<n> new=0 now_green=0`` or
    ``known-red: FAIL failed=<n> new=<k>``.
    """
    reports = (junit_path, *extra_junit)
    for path in reports:
        if not path.is_file():
            print(f"junit missing: {path}")
            return 1
    if not known_red_path.is_file():
        print(f"known-red missing: {known_red_path}")
        return 1

    known = set(_read_nodes(known_red_path))
    skip = set(_read_nodes(skip_path)) if skip_path is not None and skip_path.is_file() else set()
    for node in sorted(skip):
        print(f"SKIP machine-coupled frontend-owned pending-update {node}")

    repo = _repo_root()
    failed: set[str] = set()
    passed: set[str] = set()
    for path in reports:
        for case in _iter_testcases(path):
            node = nodeid_from_testcase(case, repo)
            if node in skip:
                continue
            status = _status(case)
            if status == "failed":
                failed.add(node)
                passed.discard(node)
            elif status == "passed" and node not in failed:
                passed.add(node)

    new_red = sorted(failed - known)
    now_green = sorted(known & passed)
    for node in new_red:
        print(f"NEW RED {node}")
    for node in now_green:
        print(f"NOW GREEN {node}")
    if new_red or now_green:
        print(f"known-red: FAIL failed={len(failed)} new={len(new_red)}")
        return 1
    print(f"known-red: PASS failed={len(failed)} new=0 now_green=0")
    return 0


def read_limit(limit_path: Path) -> int:
    for line in limit_path.read_text(encoding="utf-8").splitlines():
        text = line.strip()
        if not text or text.startswith("#"):
            continue
        return int(text.split()[-1])
    raise ValueError(f"limit missing: {limit_path}")


def check_limit(name: str, count: int, limit_path: Path, *, ceiling: bool = False) -> int:
    """Fail when ``count`` leaves the recorded baseline.

    ``ceiling`` is the ruff and pyright rule: a count at or below the baseline
    passes, and only an increase fails. Banner counts still fail in both
    directions.
    """
    limit = read_limit(limit_path)
    if count > limit:
        print(f"LIMIT EXCEEDED {name} {limit} {count}")
        return 1
    if count < limit and not ceiling:
        print(f"LIMIT STALE {name} {limit} {count}")
        return 1
    print(f"limit: PASS {name}")
    return 0


def web_test_count(path: Path) -> int:
    if not path.is_file():
        return 0
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        return 0
    if not isinstance(payload, dict):
        return 0
    counts = []
    for key in ("numPassedTests", "numFailedTests"):
        value = payload.get(key)
        if not isinstance(value, bool) and isinstance(value, int):
            counts.append(value)
    return sum(counts)


def check_web_floor(path: Path, limit_path: Path) -> int:
    """Fail when the browser suite runs fewer tests than the recorded floor."""
    count = web_test_count(path)
    floor = read_limit(limit_path)
    if count < floor:
        print(f"WEB FLOOR {floor} {count}")
        return 1
    print(f"limit: PASS web_tests {count}")
    return 0


def _tsv_cell(value: object) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    if any(char in value for char in "\t\n\r"):
        return None
    return value


def _web_full_name(assertion: object) -> str | None:
    """Vitest ``fullName``, or ``ancestorTitles`` plus ``title`` when it is absent."""
    if not isinstance(assertion, dict):
        return None
    raw_name = assertion.get("fullName")
    if isinstance(raw_name, str) and raw_name.strip():
        return _tsv_cell(raw_name)
    ancestors = assertion.get("ancestorTitles")
    title = assertion.get("title")
    parts: list[str] = []
    if isinstance(ancestors, list):
        for item in ancestors:
            if not isinstance(item, str):
                return None
            parts.append(item)
    elif ancestors is not None:
        return None
    if isinstance(title, str):
        parts.append(title)
    elif title is not None:
        return None
    if not parts or not "".join(parts).strip():
        return None
    return _tsv_cell(" ".join(parts))


def _relative_web_file(raw: object, web_root: Path) -> str | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    root = web_root.resolve()
    candidate = Path(raw)
    if not candidate.is_absolute():
        candidate = root / candidate
    try:
        relative = candidate.resolve().relative_to(root)
    except ValueError:
        return None
    text = relative.as_posix()
    if text in {"", "."} or text.startswith("../"):
        return None
    return _tsv_cell(text)


def failed_web_tests(report: Path, web_root: Path) -> list[tuple[str, str, str]] | None:
    """Failed vitest cases as ``(node, relative file, full name)``.

    ``node`` is ``web:<file>::<fullName>``. ``None`` means a failure has no
    file the gate can rerun, so the run must fail instead of passing.
    """
    if not report.is_file():
        return None
    try:
        payload = json.loads(report.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    results = payload.get("testResults")
    if not isinstance(results, list):
        return None
    found: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    for result in results:
        if not isinstance(result, dict):
            return None
        relative = _relative_web_file(result.get("name"), web_root)
        assertions = result.get("assertionResults")
        if not isinstance(assertions, list):
            return None
        failed_rows = 0
        for assertion in assertions:
            if not isinstance(assertion, dict):
                return None
            if assertion.get("status") != "failed":
                continue
            failed_rows += 1
            full_name = _web_full_name(assertion)
            if relative is None or full_name is None:
                return None
            node = f"web:{relative}::{full_name}"
            if node in seen:
                continue
            seen.add(node)
            found.append((node, relative, full_name))
        if result.get("status") == "failed" and failed_rows == 0:
            return None
    return found


def emit_failed_web_tests(report: Path, web_root: Path) -> int:
    found = failed_web_tests(report, web_root)
    if not found:
        print("WEB FAIL unisolated")
        return 1
    for node, relative, full_name in found:
        print(f"{node}\t{relative}\t{full_name}")
    return 0


def settle(expected: str, reruns: list[str]) -> str:
    """Agree two reruns. A failure the other rerun did not report is not a flake."""
    if len(reruns) == 2 and all(item == expected for item in reruns):
        if expected == "failed":
            return "new-red"
        if expected == "passed":
            return "now-green"
    reported = "failed" in reruns and "missing" in reruns
    if len(reruns) == 2 and expected == "failed" and reported:
        return "missing"
    return "flake"


def confirm_file(path: Path, failed_count: int, *, ledger: Path | None = None) -> int:
    """Rerun agreement for NEW RED and NOW GREEN suspects.

    Each line is ``kind \\t node \\t first \\t second``. A disagreement prints
    ``FLAKE`` and is not a verdict.
    """
    flakes: list[str] = []
    confirmed_new: list[str] = []
    confirmed_green: list[str] = []
    confirmed_missing: list[str] = []
    flake_failures = 0
    flake_kinds: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        parts = line.split("\t")
        if len(parts) != 4 or not parts[1]:
            continue
        kind, node, first, second = parts
        verdict = settle(kind, [first, second])
        if verdict == "flake":
            flakes.append(node)
            flake_kinds[node] = kind
            if kind == "failed":
                flake_failures += 1
        elif verdict == "new-red":
            confirmed_new.append(node)
        elif verdict == "now-green":
            confirmed_green.append(node)
        elif verdict == "missing":
            confirmed_missing.append(node)
    for node in sorted(flakes):
        print(f"FLAKE {node}")
    repeated = record_flakes(flakes, ledger)
    for node in repeated:
        print(f"REPEATED FLAKE {node}")
    for node in sorted(confirmed_new):
        print(f"NEW RED {node}")
    for node in sorted(confirmed_missing):
        print(f"MISSING {node}")
    for node in sorted(confirmed_green):
        print(f"NOW GREEN {node}")
    repeated_failures = sum(1 for node in repeated if flake_kinds.get(node) == "failed")
    stable_failed = max(0, failed_count - flake_failures + repeated_failures)
    new_count = len(confirmed_new) + len(confirmed_missing) + len(repeated)
    if confirmed_new or confirmed_green or confirmed_missing or repeated:
        print(f"known-red: FAIL failed={stable_failed} new={new_count}")
        return 1
    print(f"known-red: PASS failed={stable_failed} new=0 now_green=0")
    return 0


def _junit_statuses(path: Path) -> dict[str, str] | None:
    if not path.is_file():
        return None
    repo = _repo_root()
    return {nodeid_from_testcase(case, repo): _status(case) for case in _iter_testcases(path)}


def confirm_web_retries(
    first: Path,
    second: Path,
    known_red_path: Path,
    *,
    suite_node: str | None = None,
) -> int:
    """Apply ``settle`` to two browser reruns after the first run wrote no junit."""
    label = suite_node or "web"
    known = set(_read_nodes(known_red_path)) if known_red_path.is_file() else set()
    left = _junit_statuses(first)
    right = _junit_statuses(second)
    flakes: list[str] = []
    confirmed_new: list[str] = []
    confirmed_green: list[str] = []
    confirmed_missing: list[str] = []
    failed_count = 0

    def record(node: str, pair: list[str]) -> None:
        nonlocal failed_count
        if pair[0] == "skipped" or pair[1] == "skipped":
            if "failed" in pair:
                flakes.append(node)
            return
        verdict = settle("failed", pair)
        if verdict == "new-red":
            failed_count += 1
            if node not in known:
                confirmed_new.append(node)
        elif verdict == "missing":
            failed_count += 1
            confirmed_missing.append(node)
        elif pair == ["passed", "passed"] and node in known:
            confirmed_green.append(node)
        elif pair[0] != pair[1] and ("failed" in pair or node in known):
            flakes.append(node)

    if left is not None and right is not None:
        for node in sorted(set(left) | set(right)):
            record(node, [left.get(node, "missing"), right.get(node, "missing")])
    else:
        present = left if left is not None else right
        if present is not None:
            for node, status in sorted(present.items()):
                record(node, [status, "missing"])
    suite = ["failed" if left is None else "passed", "failed" if right is None else "passed"]
    if settle("failed", suite) == "new-red":
        confirmed_new.append(label)
        failed_count += 1
    elif "failed" in suite and not confirmed_missing:
        flakes.append(label)
    for node in sorted(set(flakes)):
        print(f"FLAKE {node}")
    for node in sorted(confirmed_new):
        print(f"NEW RED {node}")
    for node in sorted(confirmed_missing):
        print(f"MISSING {node}")
    for node in sorted(confirmed_green):
        print(f"NOW GREEN {node}")
    new_count = len(confirmed_new) + len(confirmed_missing)
    if confirmed_new or confirmed_green or confirmed_missing:
        print(f"known-red: FAIL failed={failed_count} new={new_count}")
        return 1
    print(f"known-red: PASS failed={failed_count} new=0 now_green=0")
    return 0


FUTURE_CLOCK_SHIFT_DAYS = 30


def future_clock_args() -> list[str]:
    """Pytest args that shift the clock for one future run."""
    return [
        "-p",
        "tests.clock_shift",
        "--clock-shift-days",
        str(FUTURE_CLOCK_SHIFT_DAYS),
    ]


def known_red_path(mode: str) -> Path:
    """Known-red list for one gate layer. ``future`` matches ``fast`` at R02."""
    if mode == "future":
        name = "known-red-future.txt"
    elif mode == "full":
        name = "known-red-full.txt"
    elif mode == "fast":
        name = "known-red-fast.txt"
    else:
        raise ValueError(mode)
    return _repo_root() / "quality" / name


RECEIPT_SCHEMA_VERSION = 1


def _parse_notes(
    path: Path | None,
) -> tuple[dict[str, dict[str, int]], dict[str, dict[str, object]]]:
    suites: dict[str, dict[str, int]] = {}
    checks: dict[str, dict[str, object]] = {}
    if path is None or not path.is_file():
        return suites, checks
    for line in path.read_text(encoding="utf-8").splitlines():
        parts = line.split("\t")
        if len(parts) != 4 or not parts[1]:
            continue
        kind, name, key, raw = parts
        if kind == "suite":
            row = suites.setdefault(
                name,
                {"ran": 0, "floor": 0, "skipped": 0, "skip_ceiling": 0, "duration_ms": 0},
            )
            if key in row:
                row[key] = int(raw)
        elif kind == "check":
            check_row = checks.setdefault(name, {"exit": 0, "duration_ms": 0, "targets": None})
            if key == "targets":
                check_row[key] = None if raw == "null" else int(raw)
            elif key in {"exit", "duration_ms"}:
                check_row[key] = int(raw)
    return suites, checks


def write_receipt(
    path: Path,
    *,
    mode: str,
    head_sha: str,
    tree_sha: str,
    dirty: bool,
    started_at: str,
    duration_ms: int,
    status: str,
    suites: dict[str, dict[str, int]],
    checks: dict[str, dict[str, object]],
) -> None:
    """Atomically write the gate receipt. ``status`` is ``pass`` or ``fail``."""
    if status not in {"pass", "fail"}:
        raise ValueError(status)
    document = {
        "schema_version": RECEIPT_SCHEMA_VERSION,
        "mode": mode,
        "head_sha": head_sha,
        "tree_sha": tree_sha,
        "dirty": dirty,
        "started_at": started_at,
        "duration_ms": duration_ms,
        "status": status,
        "suites": suites,
        "checks": checks,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(document, indent=2) + "\n"
    handle, temp = tempfile.mkstemp(dir=str(path.parent), prefix=".receipt.", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(temp)
        raise


def node_status(junit_path: Path, node: str) -> str:
    if not junit_path.is_file():
        return "missing"
    for case in _iter_testcases(junit_path):
        if nodeid_from_testcase(case, _repo_root()) == node:
            return _status(case)
    return "missing"


def main(argv: list[str] | None = None, *, suite_node: str | None = None) -> int:
    parser = argparse.ArgumentParser(prog="agent_gate")
    sub = parser.add_subparsers(dest="cmd", required=True)

    compare = sub.add_parser("compare")
    compare.add_argument("junit")
    compare.add_argument("known")
    compare.add_argument("--skip")
    compare.add_argument("--also", action="append", default=[])

    limit = sub.add_parser("limit")
    limit.add_argument("name")
    limit.add_argument("count", type=int)
    limit.add_argument("limit_path")
    limit.add_argument("--ceiling", action="store_true")

    pytest_ok = sub.add_parser("pytest-ok")
    pytest_ok.add_argument("exit_code", type=int)
    pytest_ok.add_argument("collected", type=int)
    pytest_ok.add_argument("--floor", type=int)

    collected = sub.add_parser("collected")
    collected.add_argument("junit")
    skipped = sub.add_parser("skipped")
    skipped.add_argument("junit")
    read_limit_cmd = sub.add_parser("read-limit")
    read_limit_cmd.add_argument("path")

    web_floor = sub.add_parser("web-floor")
    web_floor.add_argument("json")
    web_floor.add_argument("limit_path")
    web_count = sub.add_parser("web-count")
    web_count.add_argument("json")
    web_skipped = sub.add_parser("web-skipped")
    web_skipped.add_argument("json")
    targets_ok = sub.add_parser("targets-ok")
    targets_ok.add_argument("name")
    targets_ok.add_argument("targets", type=int)
    receipt = sub.add_parser("write-receipt")
    receipt.add_argument("--out", required=True)
    receipt.add_argument("--mode", required=True)
    receipt.add_argument("--head", required=True)
    receipt.add_argument("--tree", required=True)
    receipt.add_argument("--dirty", required=True, choices=("true", "false"))
    receipt.add_argument("--started-at", required=True)
    receipt.add_argument("--duration-ms", required=True, type=int)
    receipt.add_argument("--status", required=True, choices=("pass", "fail"))
    receipt.add_argument("--notes", default=None)

    web_failed = sub.add_parser("web-failed")
    web_failed.add_argument("json")
    web_failed.add_argument("--root", required=True)
    status = sub.add_parser("node-status")
    status.add_argument("junit")
    status.add_argument("node")

    confirm = sub.add_parser("confirm")
    confirm.add_argument("manifest")
    confirm.add_argument("failed_count", type=int)
    confirm.add_argument("--ledger", default=None)

    web_retry = sub.add_parser("web-retry")
    web_retry.add_argument("first")
    web_retry.add_argument("second")
    web_retry.add_argument("known")

    sub.add_parser("future-clock-args")

    known_red = sub.add_parser("known-red-path")
    known_red.add_argument("mode")

    args = parser.parse_args(argv)
    if args.cmd == "future-clock-args":
        for arg in future_clock_args():
            print(arg)
        return 0
    if args.cmd == "known-red-path":
        print(known_red_path(args.mode))
        return 0
    if args.cmd == "limit":
        return check_limit(args.name, args.count, Path(args.limit_path), ceiling=args.ceiling)
    if args.cmd == "pytest-ok":
        return accept_pytest(args.exit_code, args.collected, floor=args.floor)
    if args.cmd == "collected":
        print(collected_tests(Path(args.junit)))
        return 0
    if args.cmd == "skipped":
        print(skipped_tests(Path(args.junit)))
        return 0
    if args.cmd == "read-limit":
        print(read_limit(Path(args.path)))
        return 0
    if args.cmd == "web-floor":
        return check_web_floor(Path(args.json), Path(args.limit_path))
    if args.cmd == "web-count":
        print(web_test_count(Path(args.json)))
        return 0
    if args.cmd == "web-skipped":
        print(vitest_skipped_count(Path(args.json)))
        return 0
    if args.cmd == "targets-ok":
        return require_nonzero_targets(args.name, args.targets)
    if args.cmd == "write-receipt":
        notes = Path(args.notes) if args.notes else None
        suites, checks = _parse_notes(notes)
        write_receipt(
            Path(args.out),
            mode=args.mode,
            head_sha=args.head,
            tree_sha=args.tree,
            dirty=args.dirty == "true",
            started_at=args.started_at,
            duration_ms=args.duration_ms,
            status=args.status,
            suites=suites,
            checks=checks,
        )
        return 0
    if args.cmd == "web-failed":
        return emit_failed_web_tests(Path(args.json), Path(args.root))
    if args.cmd == "node-status":
        print(node_status(Path(args.junit), args.node))
        return 0
    if args.cmd == "confirm":
        ledger = Path(args.ledger) if args.ledger else None
        return confirm_file(Path(args.manifest), args.failed_count, ledger=ledger)
    if args.cmd == "web-retry":
        return confirm_web_retries(
            Path(args.first),
            Path(args.second),
            Path(args.known),
            suite_node=suite_node,
        )
    skip = Path(args.skip) if args.skip else None
    extras = tuple(Path(path) for path in args.also)
    return compare_junit(Path(args.junit), Path(args.known), skip_path=skip, extra_junit=extras)


if __name__ == "__main__":
    raise SystemExit(main())
