#!/usr/bin/env python3
"""Deliver one notification per new bounced merge-queue ticket.

Notification is off unless ``MQ_NOTIFY_CMD`` or ``MQ_NOTIFY_WEBHOOK_URL`` is
set. Ticket fields are passed on stdin and in the environment. They are never
interpolated into a shell command. A failed send is recorded and the dedup
cursor for that channel stays put, so the other channel is not sent again.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import shlex
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path


class NotifyError(Exception):
    pass


@dataclass(frozen=True)
class Ticket:
    ticket_id: str
    branch: str
    reason: str
    summary: str
    updated_at: str
    status: str = "bounced"

    def payload(self) -> dict[str, str]:
        return {
            "branch": self.branch,
            "reason": self.reason,
            "status": self.status,
            "summary": self.summary,
            "ticket_id": self.ticket_id,
            "updated_at": self.updated_at,
        }

    def _digest(self) -> str:
        return hashlib.sha256(
            f"{self.reason}\n{self.summary}\n{self.updated_at}".encode()
        ).hexdigest()

    def key(self) -> str:
        return f"{self.ticket_id}:{self._digest()}"

    def channel_key(self, channel: str) -> str:
        return f"{self.ticket_id}:{channel}:{self._digest()}"


def _text(obj: dict[str, object], names: tuple[str, ...]) -> str:
    for name in names:
        value = obj.get(name)
        if isinstance(value, str):
            return value
    return ""


def _as_dict(value: object) -> dict[str, object] | None:
    if not isinstance(value, dict):
        return None
    return {str(key): item for key, item in value.items()}


def _ticket_from_object(obj: dict[str, object], *, require_bounced: bool) -> Ticket | None:
    status = obj.get("status")
    flagged = obj.get("bounced") is True
    status_text = status if isinstance(status, str) else ""
    is_bounced = flagged or status_text.lower() == "bounced"
    if require_bounced and not is_bounced:
        return None
    if status_text and status_text.lower() != "bounced" and not flagged:
        return None
    ticket_id = _text(obj, ("ticket_id", "id", "ticketId")).strip()
    if not ticket_id:
        return None
    return Ticket(
        ticket_id=ticket_id,
        branch=_text(obj, ("branch", "head_branch", "headRefName", "head")),
        reason=_text(obj, ("reason", "bounce_reason", "message")),
        summary=_text(obj, ("summary", "title", "subject")),
        updated_at=_text(obj, ("updated_at", "updatedAt", "timestamp")),
    )


def _tickets_from_payload(payload: object, *, require_bounced: bool) -> list[Ticket]:
    if isinstance(payload, list):
        found: list[Ticket] = []
        for item in payload:
            found.extend(_tickets_from_payload(item, require_bounced=require_bounced))
        return found
    obj = _as_dict(payload)
    if obj is None:
        return []
    wrapped: list[Ticket] = []
    saw_wrapper = False
    for key in ("bounced", "tickets"):
        inner = obj.get(key)
        if not isinstance(inner, list):
            continue
        saw_wrapper = True
        child_requires = require_bounced and key != "bounced"
        for item in inner:
            wrapped.extend(_tickets_from_payload(item, require_bounced=child_requires))
    if saw_wrapper:
        return wrapped
    ticket = _ticket_from_object(obj, require_bounced=require_bounced)
    return [ticket] if ticket is not None else []


def _tickets_from_text(text: str, *, require_bounced: bool) -> list[Ticket]:
    stripped = text.strip()
    if not stripped:
        return []
    try:
        return _tickets_from_payload(json.loads(stripped), require_bounced=require_bounced)
    except json.JSONDecodeError:
        found: list[Ticket] = []
        for line in text.splitlines():
            piece = line.strip()
            if not piece:
                continue
            try:
                payload = json.loads(piece)
            except json.JSONDecodeError:
                continue
            found.extend(_tickets_from_payload(payload, require_bounced=require_bounced))
        return found


def _load_files(directory: Path | None, *, require_bounced: bool) -> list[Ticket]:
    if directory is None or not directory.is_dir():
        return []
    found: list[Ticket] = []
    for path in sorted(directory.glob("*.json")):
        try:
            text = path.read_text(encoding="utf-8")
        except OSError as exc:
            print(f"mq-notify: skip {path}: {exc}", file=sys.stderr)
            continue
        try:
            found.extend(_tickets_from_text(text, require_bounced=require_bounced))
        except NotifyError as exc:
            print(f"mq-notify: skip {path}: {exc}", file=sys.stderr)
    return found


def _dedupe(tickets: list[Ticket]) -> list[Ticket]:
    unique: list[Ticket] = []
    seen: set[str] = set()
    for ticket in tickets:
        key = ticket.key()
        if key in seen:
            continue
        seen.add(key)
        unique.append(ticket)
    return unique


def _load_cursor(path: Path) -> set[str]:
    if not path.exists():
        return set()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise NotifyError(f"cannot read notify cursor {path}: {exc}") from exc
    obj = _as_dict(raw)
    if obj is None:
        raise NotifyError(f"notify cursor {path} is not an object")
    keys = obj.get("notified_keys")
    if not isinstance(keys, list):
        raise NotifyError(f"notify cursor {path} is missing notified_keys")
    return {item for item in keys if isinstance(item, str) and item}


def _write_cursor(path: Path, keys: set[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({"notified_keys": sorted(keys)}, indent=2) + "\n"
    descriptor, temporary = tempfile.mkstemp(prefix=".notify-cursor-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except OSError:
        if os.path.exists(temporary):
            os.unlink(temporary)
        raise


def _append_receipt(path: Path, row: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(row, sort_keys=True) + "\n"
    with path.open("a", encoding="utf-8") as handle:
        handle.write(line)
        handle.flush()
        os.fsync(handle.fileno())


def _receipt(ticket: Ticket, channel: str, ok: bool, detail: str) -> dict[str, object]:
    return {
        "channel": channel,
        "detail": detail,
        "ok": ok,
        "ticket_id": ticket.ticket_id,
        "timestamp": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def _run_command(command: str, ticket: Ticket, payload: bytes) -> tuple[bool, str]:
    try:
        argv = shlex.split(command)
    except ValueError as exc:
        return False, f"invalid MQ_NOTIFY_CMD: {exc}"
    if not argv:
        return False, "empty MQ_NOTIFY_CMD"
    env = os.environ.copy()
    env["MQ_TICKET_ID"] = ticket.ticket_id
    env["MQ_TICKET_BRANCH"] = ticket.branch
    env["MQ_TICKET_REASON"] = ticket.reason
    env["MQ_TICKET_SUMMARY"] = ticket.summary
    try:
        completed = subprocess.run(
            argv,
            input=payload,
            env=env,
            capture_output=True,
            check=False,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        return False, str(exc)
    if completed.returncode != 0:
        detail = completed.stderr.decode("utf-8", errors="replace").strip()
        return False, detail or f"exit {completed.returncode}"
    return True, "sent"


def _post_webhook(url: str, payload: bytes) -> tuple[bool, str]:
    try:
        parsed = urllib.parse.urlparse(url)
        # Non-numeric ports raise ValueError here, before a socket is opened.
        port = parsed.port
    except ValueError as exc:
        return False, f"invalid webhook URL: {exc}"
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return False, "webhook URL must use http or https"
    if port is not None and not 1 <= port <= 65535:
        return False, f"invalid webhook URL: port {port}"
    try:
        request = urllib.request.Request(
            url,
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            status = int(getattr(response, "status", 0))
    except urllib.error.HTTPError as exc:
        return False, f"webhook status {exc.code}"
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as exc:
        return False, f"webhook failed: {exc}"
    if status >= 400:
        return False, f"webhook status {status}"
    return True, f"webhook status {status}"


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Notify on bounced merge-queue tickets.")
    parser.add_argument("--stdout-file")
    parser.add_argument("--state-dir")
    parser.add_argument("--bounced-dir")
    parser.add_argument("--cursor")
    parser.add_argument("--receipt")
    return parser


def run(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    state_value = args.state_dir or os.environ.get("MQ_STATE_DIR", "")
    state = Path(state_value) if state_value else None
    bounced_value = args.bounced_dir or os.environ.get("MQ_BOUNCED_DIR", "")
    cursor_value = args.cursor or os.environ.get("MQ_NOTIFY_CURSOR", "")
    receipt_value = args.receipt or os.environ.get("MQ_NOTIFY_RECEIPT", "")
    if state is None and not cursor_value:
        raise NotifyError("MQ_STATE_DIR or --state-dir is required")
    cursor_path = Path(cursor_value) if cursor_value else Path(state or ".") / "notify-cursor.json"
    receipt_path = (
        Path(receipt_value) if receipt_value else Path(state or ".") / "notify-receipts.jsonl"
    )
    tickets: list[Ticket] = []
    if bounced_value:
        tickets.extend(_load_files(Path(bounced_value), require_bounced=False))
    if state is not None:
        tickets.extend(_load_files(state / "bounced", require_bounced=False))
        tickets.extend(_load_files(state / "tickets", require_bounced=True))
    if args.stdout_file:
        try:
            stdout_text = Path(args.stdout_file).read_text(encoding="utf-8")
        except OSError as exc:
            raise NotifyError(f"cannot read stdout file: {exc}") from exc
        tickets.extend(_tickets_from_text(stdout_text, require_bounced=True))
    command = os.environ.get("MQ_NOTIFY_CMD", "").strip()
    webhook = os.environ.get("MQ_NOTIFY_WEBHOOK_URL", "").strip()
    if not command and not webhook:
        return 0
    channels: list[tuple[str, str]] = []
    if command:
        channels.append(("cmd", command))
    if webhook:
        channels.append(("webhook", webhook))
    sent = _load_cursor(cursor_path)
    for ticket in _dedupe(tickets):
        # Older cursors stored one key per ticket. Treat that as already sent
        # on every channel so an upgrade does not repeat a delivery.
        legacy_key = ticket.key()
        body = json.dumps(ticket.payload(), sort_keys=True).encode("utf-8")
        for channel, target in channels:
            channel_key = ticket.channel_key(channel)
            if channel_key in sent or legacy_key in sent:
                continue
            if channel == "cmd":
                ok, detail = _run_command(target, ticket, body)
            else:
                ok, detail = _post_webhook(target, body)
            _append_receipt(receipt_path, _receipt(ticket, channel, ok, detail))
            if ok:
                sent.add(channel_key)
                _write_cursor(cursor_path, sent)
    return 0


def main(argv: list[str] | None = None) -> int:
    try:
        return run(argv)
    except NotifyError as exc:
        print(f"mq-notify: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
