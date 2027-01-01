#!/usr/bin/env python3
"""Delete remote branches left behind by squash merges.

``git branch --merged`` only sees tips that are ancestors of the default
branch. A squash merge keeps the branch tip off that history. This tool
matches merged pull requests to remote tips and deletes a branch only when
the tip is still exactly the merged commit, the merge is old enough, and
nothing local is using the branch.

Deletion is off unless both ``--execute`` and ``--confirm-delete`` are set.
Each delete is a compare-and-swap push of the tip observed for that branch.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

COUNT_KEYS = (
    "protected",
    "active_worktree",
    "no_merged_pr",
    "reused_after_merge",
    "too_recent",
    "eligible",
    "deleted",
    "delete_failed",
    "delete_failed_drift",
)
_HEX = set("0123456789abcdef")
_REF_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._/-")


class ToolError(Exception):
    def __init__(self, message: str, code: int = 2) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class PullRequest:
    number: int
    head_ref_name: str
    head_ref_oid: str
    merged_at: datetime
    merged_at_raw: str


@dataclass
class BranchRow:
    name: str
    sha: str
    category: str
    detail: str
    pr_number: int | None = None
    merged_at: str | None = None
    head_ref_oid: str | None = None
    delete_result: str | None = None

    def as_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "sha": self.sha,
            "category": self.category,
            "pr_number": self.pr_number,
            "merged_at": self.merged_at,
            "head_ref_oid": self.head_ref_oid,
            "detail": self.detail,
            "delete_result": self.delete_result,
        }


def _git_env() -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def _run(
    argv: list[str],
    *,
    cwd: Path | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    completed = subprocess.run(
        argv,
        cwd=cwd,
        env=_git_env(),
        capture_output=True,
        text=True,
        check=False,
    )
    if check and completed.returncode != 0:
        detail = completed.stderr.strip() or completed.stdout.strip() or "command failed"
        raise ToolError(detail)
    return completed


def _git(repo: Path, args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return _run(["git", "-C", str(repo), *args], check=check)


def _parse_time(value: str) -> datetime:
    text = value.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as exc:
        raise ToolError(f"unparseable mergedAt {value!r}") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def _require_sha(value: object, label: str) -> str:
    if not isinstance(value, str) or not value:
        raise ToolError(f"{label} must be a non-empty string")
    if len(value) not in {40, 64} or any(char.lower() not in _HEX for char in value):
        raise ToolError(f"{label} is not a commit sha")
    return value


def _parse_pr(item: object, index: int) -> PullRequest:
    if not isinstance(item, dict):
        raise ToolError(f"PR record {index} is not an object")
    number = item.get("number")
    if isinstance(number, bool) or not isinstance(number, int):
        raise ToolError(f"PR record {index} is missing integer number")
    name = item.get("headRefName")
    if not isinstance(name, str) or not name or name.strip() != name:
        raise ToolError(f"PR record {index} is missing headRefName")
    merged_raw = item.get("mergedAt")
    if not isinstance(merged_raw, str) or not merged_raw.strip():
        raise ToolError(f"PR record {index} is missing mergedAt")
    return PullRequest(
        number=number,
        head_ref_name=name,
        head_ref_oid=_require_sha(item.get("headRefOid"), f"PR record {index} headRefOid"),
        merged_at=_parse_time(merged_raw),
        merged_at_raw=merged_raw,
    )


def _load_pr_payload(args: argparse.Namespace, repo: Path) -> list[object]:
    if args.pr_json_file:
        path = Path(args.pr_json_file)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ToolError(f"invalid --pr-json-file: {exc}") from exc
    else:
        completed = _run(
            [
                "gh",
                "pr",
                "list",
                "--state",
                "merged",
                "--limit",
                str(args.limit),
                "--json",
                "number,headRefName,headRefOid,mergedAt",
            ],
            cwd=repo,
            check=False,
        )
        if completed.returncode != 0:
            detail = completed.stderr.strip() or "gh pr list failed"
            raise ToolError(detail)
        try:
            raw = json.loads(completed.stdout)
        except json.JSONDecodeError as exc:
            raise ToolError(f"gh returned invalid JSON: {exc}") from exc
    if not isinstance(raw, list):
        raise ToolError("PR JSON must be an array")
    return raw


def _index_prs(payload: list[object]) -> dict[str, PullRequest]:
    chosen: dict[str, PullRequest] = {}
    for index, item in enumerate(payload):
        record = _parse_pr(item, index)
        current = chosen.get(record.head_ref_name)
        if current is None:
            chosen[record.head_ref_name] = record
            continue
        if (
            record.merged_at == current.merged_at
            and record.number == current.number
            and record.head_ref_oid.lower() != current.head_ref_oid.lower()
        ):
            raise ToolError(f"merged PRs for {record.head_ref_name} disagree on headRefOid")
        if (record.merged_at, record.number) > (current.merged_at, current.number):
            chosen[record.head_ref_name] = record
    return chosen


def _remote_branches(repo: Path, remote: str) -> dict[str, str]:
    completed = _git(
        repo,
        [
            "for-each-ref",
            "--format=%(refname)%09%(objectname)",
            f"refs/remotes/{remote}/",
        ],
    )
    prefix = f"refs/remotes/{remote}/"
    found: dict[str, str] = {}
    for line in completed.stdout.splitlines():
        if not line.strip():
            continue
        ref, separator, sha = line.partition("\t")
        if not separator:
            raise ToolError(f"unexpected for-each-ref output: {line}")
        if not ref.startswith(prefix):
            continue
        name = ref[len(prefix) :]
        if name == "HEAD":
            continue
        found[name] = _require_sha(sha, f"remote tip of {name}")
    return found


def _worktree_branches(repo: Path) -> set[str]:
    completed = _git(repo, ["worktree", "list", "--porcelain"])
    found: set[str] = set()
    marker = "branch refs/heads/"
    for line in completed.stdout.splitlines():
        if line.startswith(marker):
            name = line[len(marker) :]
            if name:
                found.add(name)
    return found


def _local_default_branch(repo: Path, remote: str) -> str | None:
    completed = _git(repo, ["symbolic-ref", "--quiet", f"refs/remotes/{remote}/HEAD"], check=False)
    if completed.returncode != 0:
        return None
    prefix = f"refs/remotes/{remote}/"
    ref = completed.stdout.strip()
    if not ref.startswith(prefix):
        return None
    name = ref[len(prefix) :]
    if not name or name == "HEAD":
        return None
    return name


def _remote_default_branches(repo: Path, remote: str, *, check: bool) -> set[str]:
    completed = _git(repo, ["ls-remote", "--symref", remote, "HEAD"], check=check)
    if completed.returncode != 0:
        return set()
    found: set[str] = set()
    prefix = "ref: refs/heads/"
    suffix = "\tHEAD"
    for line in completed.stdout.splitlines():
        if not line.startswith(prefix) or not line.endswith(suffix):
            continue
        name = line[len(prefix) : -len(suffix)]
        if name and name != "HEAD":
            found.add(name)
    return found


def _default_branches(repo: Path, remote: str, *, remote_required: bool) -> set[str]:
    found: set[str] = set()
    local = _local_default_branch(repo, remote)
    if local:
        found.add(local)
    found.update(_remote_default_branches(repo, remote, check=remote_required))
    return found


def _ref_is_safe(name: str) -> bool:
    if not name or name.startswith(("/", "-", ".")) or name.endswith(("/", ".", ".lock")):
        return False
    if "//" in name or ".." in name or "@{" in name:
        return False
    return all(char in _REF_CHARS for char in name)


def _remote_tip(repo: Path, remote: str, branch: str) -> str | None:
    completed = _git(repo, ["ls-remote", remote, f"refs/heads/{branch}"], check=False)
    if completed.returncode != 0:
        detail = completed.stderr.strip() or "ls-remote failed"
        raise ToolError(detail)
    # ls-remote treats a pattern without globs as a suffix match and sorts
    # lexicographically, so refs/heads/a/refs/heads/<branch> can precede the
    # exact ref. Only the exact refname is this branch's tip.
    expected = f"refs/heads/{branch}"
    for line in completed.stdout.splitlines():
        if not line.strip():
            continue
        sha, sep, ref = line.partition("\t")
        if sep and ref == expected:
            return _require_sha(sha, f"ls-remote tip of {branch}")
    return None


def _delete_branch(repo: Path, remote: str, branch: str, expected: str) -> tuple[str, str]:
    if not _ref_is_safe(branch):
        return "delete_failed", "ref name is not safe to pass to git"
    try:
        current = _remote_tip(repo, remote, branch)
    except ToolError as exc:
        return "delete_failed", str(exc)
    if current is None or current.lower() != expected.lower():
        shown = current or "missing"
        return "delete_failed_drift", f"remote tip is {shown}, expected {expected}"
    completed = _git(
        repo,
        [
            "push",
            remote,
            f"--force-with-lease=refs/heads/{branch}:{expected}",
            f":refs/heads/{branch}",
        ],
        check=False,
    )
    if completed.returncode != 0:
        try:
            after = _remote_tip(repo, remote, branch)
        except ToolError as exc:
            return "delete_failed", str(exc)
        if after is None or after.lower() != expected.lower():
            return "delete_failed_drift", completed.stderr.strip() or "remote tip changed"
        return "delete_failed", completed.stderr.strip() or "delete failed"
    try:
        after = _remote_tip(repo, remote, branch)
    except ToolError as exc:
        return "delete_failed", str(exc)
    if after is None:
        return "deleted", "deleted"
    if after.lower() != expected.lower():
        return "delete_failed_drift", "remote tip changed during delete"
    return "delete_failed", "remote branch is still present"


def _classify(
    name: str,
    sha: str,
    *,
    protected: set[str],
    prefixes: list[str],
    worktrees: set[str],
    pulls: dict[str, PullRequest],
    now: datetime,
    days: int,
) -> BranchRow:
    if name in protected or any(name.startswith(prefix) for prefix in prefixes):
        why = "name is protected" if name in protected else "name matches a protected prefix"
        return BranchRow(name, sha, "protected", why)
    if name in worktrees:
        return BranchRow(name, sha, "active_worktree", "checked out in a local worktree")
    pull = pulls.get(name)
    if pull is None:
        return BranchRow(name, sha, "no_merged_pr", "no merged pull request")
    row = BranchRow(
        name,
        sha,
        "eligible",
        "squash-merged tip is unchanged and older than the window",
        pr_number=pull.number,
        merged_at=pull.merged_at_raw,
        head_ref_oid=pull.head_ref_oid,
    )
    if sha.lower() != pull.head_ref_oid.lower():
        row.category = "reused_after_merge"
        row.detail = "remote tip does not match the merged headRefOid"
        return row
    if (now - pull.merged_at) < timedelta(days=days):
        row.category = "too_recent"
        row.detail = "merged inside the age window"
    return row


def _report(
    mode: str, repo: Path, remote: str, days: int, rows: list[BranchRow]
) -> dict[str, object]:
    counts: dict[str, int] = {key: 0 for key in COUNT_KEYS}
    for row in rows:
        counts[row.category] += 1
        if row.delete_result:
            counts[row.delete_result] += 1
    return {
        "mode": mode,
        "repo": str(repo),
        "remote": remote,
        "days": days,
        "counts": counts,
        "branches": [row.as_dict() for row in rows],
    }


def _emit(report: dict[str, object], *, as_json: bool, json_out: str | None) -> None:
    payload = json.dumps(report, indent=2) + "\n"
    if json_out:
        Path(json_out).write_text(payload, encoding="utf-8")
    if as_json:
        sys.stdout.write(payload)
        return
    counts = report["counts"]
    print(f"mode: {report['mode']}")
    print(f"repo: {report['repo']}")
    print(f"remote: {report['remote']}")
    print(f"days: {report['days']}")
    if isinstance(counts, dict):
        for key in COUNT_KEYS:
            print(f"{key}: {counts.get(key, 0)}")
    sys.stdout.write(payload)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Prune remote branches left by squash merges.")
    parser.add_argument("--repo", default=".")
    parser.add_argument("--remote", default="origin")
    parser.add_argument("--days", type=int, default=7)
    parser.add_argument("--limit", type=int, default=1000)
    parser.add_argument("--protect", action="append", default=[])
    parser.add_argument("--protect-prefix", action="append", default=[])
    parser.add_argument("--pr-json-file")
    parser.add_argument("--no-fetch", action="store_true")
    parser.add_argument("--now")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--confirm-delete", action="store_true")
    parser.add_argument("--json", dest="as_json", action="store_true")
    parser.add_argument("--json-out")
    return parser


def _validate(args: argparse.Namespace) -> None:
    if args.days < 0:
        raise ToolError("--days must be >= 0")
    if args.limit < 1:
        raise ToolError("--limit must be >= 1")
    if args.dry_run and args.execute:
        raise ToolError("pass only one of --dry-run and --execute")
    if args.execute and not args.confirm_delete:
        raise ToolError("--execute requires --confirm-delete")
    for name in args.protect:
        if not isinstance(name, str) or not name.strip():
            raise ToolError("--protect needs a branch name")
    for prefix in args.protect_prefix:
        if not isinstance(prefix, str) or not prefix:
            raise ToolError("--protect-prefix needs a non-empty prefix")


def _now(value: str | None) -> datetime:
    if value is None:
        return datetime.now(UTC)
    return _parse_time(value)


def run(args: argparse.Namespace) -> int:
    _validate(args)
    repo = Path(args.repo).resolve()
    probe = _git(repo, ["rev-parse", "--git-dir"], check=False)
    if probe.returncode != 0:
        raise ToolError(f"not a git repository: {repo}")
    mode = "execute" if args.execute else "dry-run"
    now = _now(args.now)
    pulls = _index_prs(_load_pr_payload(args, repo))
    if not args.no_fetch:
        _git(repo, ["fetch", "--prune", args.remote])
    protected = {"main", "master", "HEAD", *args.protect}
    protected.update(
        _default_branches(
            repo,
            args.remote,
            remote_required=not args.no_fetch or args.execute,
        )
    )
    worktrees = _worktree_branches(repo)
    rows = [
        _classify(
            name,
            sha,
            protected=protected,
            prefixes=list(args.protect_prefix),
            worktrees=worktrees,
            pulls=pulls,
            now=now,
            days=args.days,
        )
        for name, sha in sorted(_remote_branches(repo, args.remote).items())
    ]
    failures = 0
    if args.execute:
        for row in rows:
            if row.category != "eligible":
                continue
            result, detail = _delete_branch(repo, args.remote, row.name, row.sha)
            row.delete_result = result
            row.detail = detail
            if result != "deleted":
                failures += 1
                print(f"{result}: {row.name}: {detail}", file=sys.stderr)
    report = _report(mode, repo, args.remote, args.days, rows)
    _emit(report, as_json=args.as_json, json_out=args.json_out)
    return 1 if failures else 0


def main(argv: list[str] | None = None) -> int:
    try:
        return run(_parser().parse_args(argv))
    except ToolError as exc:
        print(str(exc), file=sys.stderr)
        return exc.code


if __name__ == "__main__":
    raise SystemExit(main())
