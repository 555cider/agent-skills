from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Sequence

from . import __version__
from .constants import (
    ADOPT_SOURCES,
    BUSY_TIMEOUT_MS,
    DEFAULT_LIMIT,
    DEFAULT_TOKEN_BUDGET,
    HANDOFF_TTL_DAYS,
    HARNESSES,
    HOOK_BUSY_TIMEOUT_MS,
    HOOK_PROMPT_BUDGET_SECONDS,
    SESSION_END_BUSY_TIMEOUT_MS,
    MEMORY_KINDS,
    MEMORY_STATES,
    SCOPES,
    TOMBSTONE_TTL_DAYS,
)
from .db import Database
from .instructions import loaded_rules, native_memory_dirs

# Commands the hook never runs import their modules lazily: every prompt and
# shell command pays this module's import time.
from .models import Candidate
from .providers import NullProvider, ProviderError, UnavailableProvider, provider_from_env
from .retrieval import Retriever, record_session_exposures
from .service import MemoryService
from .util import (
    MemoryError,
    expand_user_path,
    git_root,
    key_for,
    memory_home,
    parse_valid_until,
    repo_identity,
    repo_key,
    resolve_cwd,
)


def _emit(value: Any, output_format: str = "text") -> None:
    if output_format == "json":
        print(json.dumps(value, indent=2, ensure_ascii=False))
        return
    if isinstance(value, str):
        print(value)
    elif isinstance(value, list):
        for item in value:
            print(json.dumps(item, ensure_ascii=False) if isinstance(item, (dict, list)) else item)
    elif isinstance(value, dict):
        for key, item in value.items():
            rendered = json.dumps(item, ensure_ascii=False) if isinstance(item, (dict, list)) else item
            print(f"{key}={rendered}")
    else:
        print(value)


def _format(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--format", choices=("text", "json"), default="text")


def _cwd(args: argparse.Namespace) -> Path:
    return resolve_cwd(getattr(args, "cwd", None))


def _project(args: argparse.Namespace) -> str:
    return repo_key(_cwd(args))


def _statement(args: argparse.Namespace) -> str:
    value = getattr(args, "statement_option", None) or getattr(args, "statement", None) or ""
    if not value and not sys.stdin.isatty():
        value = sys.stdin.read()
    value = value.strip()
    if not value:
        raise MemoryError("memory statement is required")
    return value


def _evidence(values: Sequence[str] | None) -> list[dict[str, Any]]:
    output: list[dict[str, Any]] = []
    for value in values or []:
        try:
            parsed = json.loads(value)
            if isinstance(parsed, dict):
                output.append(parsed)
                continue
        except json.JSONDecodeError:
            pass
        kind, separator, summary = value.partition(":")
        output.append({"kind": kind if separator else "user-statement", "summary": summary if separator else value})
    return output


def _repo_global_ceiling(cwd: Path) -> set[str] | None:
    # The checkout's own toplevel, not the main tree: a worktree on another
    # commit may carry a different policy file.
    path = (git_root(cwd) or cwd) / ".agent-memory.json"
    if not path.exists():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return set()
    policy = value.get("global_memory") if isinstance(value, dict) else None
    if policy is False:
        return set()
    if not isinstance(policy, dict):
        return None
    allowed = set(MEMORY_KINDS)
    deny = policy.get("deny", [])
    if isinstance(deny, list):
        allowed -= {str(item) for item in deny}
    ceiling = policy.get("allow")
    if isinstance(ceiling, list):
        allowed &= {str(item) for item in ceiling}
    return allowed


def _open(
    args: argparse.Namespace, *, provider: bool = True, busy_timeout_ms: int = BUSY_TIMEOUT_MS
) -> tuple[Database, MemoryService]:
    db = Database(memory_home(getattr(args, "memory_home", None)), busy_timeout_ms=busy_timeout_ms)
    if not provider:
        selected = NullProvider()
    else:
        try:
            selected = provider_from_env()
        except ProviderError as exc:
            safe_error = db.note_error("last_provider_error", exc)
            selected = UnavailableProvider(
                os.environ.get("AGENT_MEMORY_PROVIDER", "unavailable"), safe_error
            )
    return db, MemoryService(db, selected)


LONG_STATEMENT_CHARS = 500


def command_remember(args: argparse.Namespace) -> int:
    db, service = _open(args)
    try:
        candidate = Candidate(
            kind=args.kind,
            scope=args.scope,
            statement=_statement(args),
            conditions=args.condition or [],
            path_globs=args.path_glob or [],
            authority="explicit",
            confidence=1.0,
            evidence=_evidence(args.evidence)
            or [{"kind": "user-statement", "summary": "Explicit CLI remember request"}],
            valid_until=parse_valid_until(args.valid_until) if args.valid_until else None,
            user_approved=True,
        )
        record = service.create_memory(
            candidate,
            project=_project(args),
            explicit_override=True,
            replaces_id=args.replaces,
        )
        if record is None:
            raise MemoryError("memory was blocked by a recent forget tombstone")
        if len(candidate.statement) > LONG_STATEMENT_CHARS:
            # Stored anyway -- the user asked -- but a long record matches many
            # prompts and spends the recall budget on every one of them.
            print(
                f"WARN=statement is {len(candidate.statement)} chars; split it into focused facts "
                "or keep the document in the repository and remember a pointer",
                file=sys.stderr,
            )
        _emit(record, args.format)
        return 0
    finally:
        db.close()


def command_forget(args: argparse.Namespace) -> int:
    db, service = _open(args, provider=False)
    try:
        removed = service.forget(
            project=_project(args),
            memory_id=args.id,
            query=args.query,
            all_projects=args.all_projects,
            allow_bulk=args.all_matches,
        )
        output = {
            "removed": removed, "total": len(removed), "tombstone_days": TOMBSTONE_TTL_DAYS,
            "deletion_scope": {
                "structured_memory": "deleted" if removed else "no_matches",
                "events": "retained_until_ttl",
                "managed_backups": "not_modified",
                "external_exports": "not_modified",
                "rehydration_block_days": TOMBSTONE_TTL_DAYS,
            },
        }
        _emit(output, args.format)
        return 0
    finally:
        db.close()


def command_recall(args: argparse.Namespace) -> int:
    db, service = _open(args)
    try:
        prompt = (args.prompt_option or args.prompt or "").strip()
        if not prompt and not sys.stdin.isatty():
            prompt = sys.stdin.read().strip()
        if not prompt:
            raise MemoryError("recall prompt is required")
        cwd = _cwd(args)
        packet = Retriever(db, service.provider).recall(
            project=repo_key(cwd),
            prompt=prompt,
            harness=args.harness,
            limit=args.limit,
            token_budget=args.token_budget,
            paths=args.path or [],
            global_kind_ceiling=_repo_global_ceiling(cwd),
        )
        if args.format == "json":
            _emit(packet, "json")
        elif packet["context"]:
            print(packet["context"])
        return 0
    finally:
        db.close()


def command_review(args: argparse.Namespace) -> int:
    db, service = _open(args, provider=False)
    try:
        if args.review_action == "list":
            result: Any = service.review_list(
                _project(args),
                state=args.state,
                batch=args.batch,
                source=args.source,
                scope=args.scope,
                kind=args.kind,
                repo=args.repo_key,
                all_projects=args.all_projects,
            )
        elif args.review_action == "show":
            result = service.get_memory(args.id)
        elif args.review_action == "approve":
            result = (
                service.resolve_batch(batch=args.batch, decision="approve", **_batch_filters(args))
                if args.batch
                else service.approve(_one_id(args), force=args.force)
            )
        else:
            result = (
                service.resolve_batch(batch=args.batch, decision="reject", **_batch_filters(args))
                if args.batch
                else {"removed": service.reject(_one_id(args), force=args.force)}
            )
        _emit(result, args.format)
        return 0
    finally:
        db.close()


def _batch_filters(args: argparse.Namespace) -> dict[str, Any]:
    return {
        "source": args.source,
        "scope": args.scope,
        "kind": args.kind,
        "repo": args.repo_key,
    }


def _one_id(args: argparse.Namespace) -> str:
    """Require an explicit target when no batch narrows the decision.

    Bulk resolution is reachable only through `--batch`; there is deliberately no
    bare `--all`, because rejecting is a delete and the queue is the only thing
    standing between an imported file and this store.
    """
    value = getattr(args, "id", None)
    if not value:
        raise MemoryError("a memory id is required, or --batch to resolve an import at once")
    return str(value)


def command_adopt(args: argparse.Namespace) -> int:
    from .sources import build_payload, discover, group_counts, refine_with_provider, select

    home = expand_user_path(args.home).resolve() if args.home else None
    sources = discover(
        home=home,
        cwd=_cwd(args),
        scan_roots=[Path(item) for item in args.scan or []],
        claude_configs=[Path(item) for item in args.claude_config_dir or []],
        # Auto-memory spans every project on the machine, so a plain
        # `adopt --cwd .` keeps reading only what it always read.
        claude_memory=bool({"claude-memory", "all"} & set(args.source or []))
        or bool(args.claude_config_dir),
    )
    selected = select(sources, args.source or [])

    if args.action == "list":
        _emit(
            [
                {
                    "source": item.source,
                    "path": item.label,
                    "scope": item.scope,
                    "episodic": item.episodic,
                    "repo_key": item.project,
                }
                for item in selected
            ],
            args.format,
        )
        return 0

    built = build_payload(selected, include_episodic=args.include_episodic)
    db, service = _open(args, provider=args.llm)
    try:
        refinement: dict[str, Any] | None = None
        if args.llm:
            refinement = {"provider": service.provider.name, "refined": False}
            if isinstance(service.provider, NullProvider):
                refinement["reason"] = "no provider configured (AGENT_MEMORY_PROVIDER is off)"
            else:
                outcome: dict[str, Any] = {}
                built["payload"]["memories"] = refine_with_provider(
                    service.provider, built["payload"]["memories"], outcome=outcome
                )
                built["groups"] = group_counts(built["payload"]["memories"])
                refinement.update(
                    refined=not outcome["failed_batches"],
                    batches=outcome["batches"],
                    failed_batches=outcome["failed_batches"],
                )
                if outcome["error"]:
                    refinement["reason"] = outcome["error"]
            if not refinement["refined"]:
                print(f"WARN=--llm did not refine: {refinement['reason']}", file=sys.stderr)
        report = service.import_records(
            built["payload"], project=None, trust=False, scope="all", dry_run=args.dry_run
        )
        # Records the converter refused never reached the store, but they are the
        # same kind of outcome as the ones it refused, and a reviewer comparing a
        # dry run against a real run should see one list, not two.
        report["skipped"] = built["skipped"] + report["skipped"]
        report["read"] = built["read"]
        report["groups"] = built["groups"]
        if refinement is not None:
            report["llm"] = refinement
        produced = set(report.pop("memory_ids", []))
        if args.replace and refinement is not None and not refinement["refined"]:
            # Parser wording differs from the model's, so every record an earlier
            # refined run stored would look unproduced and be retracted.
            report["retracted"] = []
            report["replace_skipped"] = "--llm did not refine every record"
        elif args.replace:
            # A file whose checkout could not be resolved produced nothing this
            # time, which says nothing about the records it gave earlier.
            unresolved = {
                item.get("path") for item in built["skipped"] if item.get("reason") == "unknown-project"
            }
            files: dict[str, set[str]] = {}
            for item in built["read"]:
                if item["path"] not in unresolved:
                    files.setdefault(item["source"], set()).add(item["path"])
            report["retracted"] = service.retract_unproduced_imports(
                files, produced, dry_run=args.dry_run
            )
        _emit(report, args.format)
        return 0
    finally:
        db.close()


def command_policy(args: argparse.Namespace) -> int:
    db, service = _open(args, provider=False)
    try:
        project = _project(args)
        if args.trust_action == "list":
            result: Any = service.trust_list(None if args.all_projects else project)
        elif args.trust_action == "grant":
            kinds = list(MEMORY_KINDS) if args.all_kinds else args.kind
            if not kinds:
                raise MemoryError("trust grant requires --kind or --all-kinds")
            service.trust_grant(project, kinds)
            result = {"repo_key": project, "granted": sorted(kinds)}
        else:
            kinds = None if args.all_kinds or not args.kind else args.kind
            result = {"repo_key": project, "revoked": service.trust_revoke(project, kinds)}
        _emit(result, args.format)
        return 0
    finally:
        db.close()


def command_session(args: argparse.Namespace) -> int:
    db, service = _open(args, provider=False)
    try:
        result = service.session_control(
            args.session_action,
            harness=args.harness,
            project=_project(args),
            session_id=args.id,
        )
        _emit(result, args.format)
        return 0
    finally:
        db.close()


def command_feedback(args: argparse.Namespace) -> int:
    db, service = _open(args, provider=False)
    try:
        result = service.feedback(
            args.query_id, args.memory_id, used=args.used, outcome=args.outcome
        )
        _emit(result, args.format)
        return 0
    finally:
        db.close()


def command_export(args: argparse.Namespace) -> int:
    db, service = _open(args, provider=False)
    try:
        # A global-only export must not need a repository to stand in.
        project = None if args.scope in {"global", "all"} else _project(args)
        _emit(
            service.export(
                project=project, include_global=args.include_global, scope=args.scope
            ),
            args.format,
        )
        return 0
    finally:
        db.close()


def command_import(args: argparse.Namespace) -> int:
    if args.file:
        data = Path(args.file).read_bytes()
        # Windows PowerShell's `>` writes a BOM (UTF-8, or UTF-16 in 5.1 by
        # default), so an export redirected there must still import.
        if data.startswith((b"\xff\xfe", b"\xfe\xff")):
            raw = data.decode("utf-16")
        else:
            raw = data.decode("utf-8-sig")
    else:
        raw = sys.stdin.read()
    raw = raw.lstrip("﻿")
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise MemoryError(f"export payload is not valid JSON: {exc}") from exc
    db, service = _open(args, provider=False)
    try:
        report = service.import_records(
            payload,
            project=_project(args) if args.cwd else None,
            trust=args.trust,
            scope=args.scope,
            dry_run=args.dry_run,
        )
        report.pop("memory_ids", None)
        _emit(report, args.format)
        return 0
    finally:
        db.close()


def command_gc(args: argparse.Namespace) -> int:
    db, service = _open(args, provider=False)
    try:
        _emit(service.gc(), args.format)
        return 0
    finally:
        db.close()


def _provider_status() -> dict[str, Any]:
    try:
        return provider_from_env().status()
    except ProviderError as exc:
        return {"name": os.environ.get("AGENT_MEMORY_PROVIDER", "off"), "configured": False, "error": str(exc)}


def _rekey_pending(db: Database, cwd: Path) -> list[dict[str, Any]] | str:
    """Keys this checkout used to compute that still hold memory recall cannot reach."""

    from .rekey import plan_mappings

    try:
        mappings, _ = plan_mappings(db, [cwd], {})
    except MemoryError as exc:
        return str(exc)
    pending = []
    for item in mappings:
        count = db.conn.execute(
            "SELECT count(*) FROM memories WHERE repo_key=? AND state!='retracted'", (item["from"],)
        ).fetchone()[0]
        if count:
            pending.append({**item, "memories": count})
    return pending


def command_doctor(args: argparse.Namespace) -> int:
    from .integration import integration_status

    db, service = _open(args, provider=False)
    try:
        counts = {
            row["state"]: row["count"]
            for row in db.conn.execute("SELECT state,count(*) AS count FROM jobs GROUP BY state")
        }
        memories = {
            row["state"]: row["count"]
            for row in db.conn.execute("SELECT state,count(*) AS count FROM memories GROUP BY state")
        }
        v1_paths = [
            db.home / ".index" / "memory.sqlite3",
            db.home / "global" / "MEMORY.md",
            db.home / "projects",
        ]
        integrity = db.integrity()
        output = {
            "healthy": integrity == "ok",
            "version": __version__,
            "database": {
                "path": str(db.path),
                "integrity": integrity,
                "schema_version": db.get_meta("schema_version"),
                "wal": db.conn.execute("PRAGMA journal_mode").fetchone()[0],
            },
            "retrieval": {
                "fts5": db.fts5,
                "trigram": db.trigram,
                "sqlite_vec": db.vector,
                "last_embedding_error": db.get_meta("last_embedding_error"),
                "embeddings": {
                    "stored": db.conn.execute(
                        "SELECT count(*) FROM memory_embeddings"
                    ).fetchone()[0],
                    "active_missing": db.conn.execute(
                        "SELECT count(*) FROM memories AS m "
                        "LEFT JOIN memory_embeddings AS e ON e.memory_id=m.id "
                        "WHERE m.state IN ('active','provisional') AND e.memory_id IS NULL"
                    ).fetchone()[0],
                    "models": [
                        row[0]
                        for row in db.conn.execute(
                            "SELECT DISTINCT model FROM memory_embeddings ORDER BY model"
                        )
                    ],
                },
            },
            "provider": _provider_status(),
            "last_provider_error": db.get_meta("last_provider_error"),
            "queue": counts,
            "memories": memories,
            "trust": service.trust_list(),
            "integrations": integration_status(),
            "v1_artifacts": [str(path) for path in v1_paths if path.exists()],
            "rekey_pending": _rekey_pending(db, _cwd(args)),
        }
        _emit(output, args.format)
        return 0 if output["healthy"] else 1
    finally:
        db.close()


def _read_hook_input(args: argparse.Namespace) -> dict[str, Any]:
    raw = Path(args.input).read_text(encoding="utf-8") if args.input else sys.stdin.read()
    if not raw.strip():
        return {}
    value = json.loads(raw)
    return value if isinstance(value, dict) else {}


def _launch_worker(args: argparse.Namespace) -> None:
    if os.environ.get("AGENT_MEMORY_SYNC_WORKER") in {"1", "true", "yes"}:
        db, service = _open(args)
        try:
            service.worker_once()
        finally:
            db.close()
        return
    _spawn_detached(args, ["worker", "--once"])


def _spawn_detached(args: argparse.Namespace, argv: list[str], stdin: bytes | None = None) -> None:
    """Start `memory.py <argv>` in the background, outliving this process.

    `stdin`, when given, is written to the child and closed; nothing of this
    process's own stdio is inherited, so the host that ran the hook is not kept
    waiting on the child.
    """
    command = [sys.executable, str(Path(__file__).resolve().parents[1] / "memory.py")]
    if args.memory_home:
        command.extend(["--memory-home", args.memory_home])
    command.extend(argv)
    kwargs: dict[str, Any] = {
        "stdin": subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    else:
        kwargs["start_new_session"] = True
    child = subprocess.Popen(command, **kwargs)
    if stdin is not None and child.stdin is not None:
        try:
            child.stdin.write(stdin)
        finally:
            child.stdin.close()


DEFERRED_CAPTURE_ENV = "AGENT_MEMORY_DEFERRED_CAPTURE"
# What recall showed but a busy store kept it from logging, carried in the
# deferred capture's payload so one background process records both.
HANDED_EXPOSURES_KEY = "_agent_memory_unrecorded_exposures"


def _record_handed_exposures(db: Database, handed: Any) -> None:
    if not isinstance(handed, dict) or not handed.get("ids"):
        return
    try:
        with db.transaction(immediate=True):
            record_session_exposures(
                db, str(handed["session_id"]), [str(item) for item in handed["ids"]], str(handed["at"])
            )
    except (sqlite3.Error, KeyError):
        pass


def _defer_capture(args: argparse.Namespace, data: dict[str, Any], kind: str) -> None:
    """Record a hook event the shared store was too busy to take in time.

    The hook itself gives up on the write lock after HOOK_BUSY_TIMEOUT_MS so the
    host's prompt is never held; the event (and any "remember …" in the prompt)
    is handed to a background run of the same hook that waits as long as an
    ordinary command does. That run only captures: it prints nothing and does
    not defer again.
    """
    argv = ["hook", "--harness", args.harness, "--event", kind]
    if args.cwd:
        argv.extend(["--cwd", args.cwd])
    payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
    if os.environ.get("AGENT_MEMORY_SYNC_WORKER") in {"1", "true", "yes"}:
        deferred = argparse.Namespace(**{**vars(args), "event": kind})
        db, service = _open(deferred)
        try:
            data = dict(data)
            _record_handed_exposures(db, data.pop(HANDED_EXPOSURES_KEY, None))
            cwd = resolve_cwd(str(data.get("cwd") or args.cwd or os.getcwd()))
            service.capture_event(harness=args.harness, kind=kind, data=data, cwd=cwd)
        finally:
            db.close()
        return
    previous = os.environ.get(DEFERRED_CAPTURE_ENV)
    os.environ[DEFERRED_CAPTURE_ENV] = "1"
    try:
        _spawn_detached(args, argv, stdin=payload)
    finally:
        if previous is None:
            os.environ.pop(DEFERRED_CAPTURE_ENV, None)
        else:
            os.environ[DEFERRED_CAPTURE_ENV] = previous


CLAUDE_TRANSCRIPT_RE = re.compile(
    r"/projects/[^/]+/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.jsonl$|/)", re.I
)
CODEX_TRANSCRIPT_RE = re.compile(r"/sessions/\d{4}/\d{2}/\d{2}/rollout-[^/]+\.jsonl$")


def detect_hook_harness(data: dict[str, Any]) -> str:
    """Name the host that fired a plugin hook, from its payload first.

    The environment alone is not enough: a Codex started from a Claude Code shell
    inherits CLAUDECODE. The shipped hook files name their host; this guess is
    for hand-written hooks and older plugin copies that still pass `auto`.

    The transcript's own layout comes first because one folder can be both
    CLAUDE_CONFIG_DIR and CODEX_HOME: Claude Code writes
    `projects/<slug>/<session uuid>.jsonl`, Codex `sessions/YYYY/MM/DD/rollout-*.jsonl`.
    """

    transcript = str(data.get("transcript_path") or "").replace("\\", "/")
    codex_home = os.environ.get("CODEX_HOME", "").replace("\\", "/").rstrip("/")
    if CLAUDE_TRANSCRIPT_RE.search(transcript):
        return "claude"
    if CODEX_TRANSCRIPT_RE.search(transcript):
        return "codex"
    if "turn_id" in data:
        return "codex"
    if "toolu_" in str(data.get("prompt") or ""):
        # Claude Code's tool-use ids, carried by its task notifications.
        return "claude"
    if transcript:
        if (codex_home and transcript.startswith(codex_home + "/")) or "/.codex/" in transcript:
            return "codex"
        if "/.claude/" in transcript or "/.config/claude/" in transcript:
            return "claude"
    return "claude"


def hook_change_lines(capture: dict[str, Any]) -> list[str]:
    """What the prompt hook itself already did, so the agent does not redo it."""

    lines = [
        f"{'Already stored, confirmed by this prompt' if item.get('existing') else 'Stored from this prompt'}: "
        f"[{item['id']} | {item['kind']}] {item['statement']}"
        for item in capture.get("stored") or []
    ]
    lines.extend(
        f"Superseded by this prompt (retracted): [{item['id']}] {item['statement']}"
        for item in capture.get("superseded") or []
    )
    forgotten = capture.get("forgotten") or []
    if forgotten:
        lines.append(f"Forgotten by this prompt: {len(forgotten)} record(s) hard-deleted")
    elif capture.get("forget_skipped"):
        lines.append(
            f"Forget not applied: {capture['forget_skipped']} records matched; "
            "confirm with the user, then agent-memory forget --id <memory-id>"
        )
    return lines


HOOK_STARTED_ENV = "AGENT_MEMORY_HOOK_STARTED"
HOOK_BUDGET_ENV = "AGENT_MEMORY_HOOK_BUDGET"


class _HookAnswer:
    """The prompt hook's one line of stdout, written once: the answer or `{}`.

    A timer gives up at the budget: it prints `{}` and ends the process, so the
    host gets an empty answer in time instead of killing the hook and logging a
    timeout. SQLite's journal keeps a write cut short this way consistent.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._done = False
        self._timer: threading.Timer | None = None
        self._fallback: Any = None

    def on_give_up(self, fallback: Any) -> None:
        """Run `fallback` before exiting at the budget, unless taken back first."""
        with self._lock:
            self._fallback = fallback

    def take_fallback(self) -> Any:
        with self._lock:
            fallback, self._fallback = self._fallback, None
            return fallback

    def arm(self, started: float, budget: float) -> None:
        remaining = started + budget - time.time()
        self._timer = threading.Timer(max(remaining, 0.0), self._give_up)
        self._timer.daemon = True
        self._timer.start()

    def write(self, text: str) -> None:
        with self._lock:
            if self._done:
                return
            self._done = True
            if self._timer is not None:
                self._timer.cancel()
            sys.stdout.write(text + "\n")
            sys.stdout.flush()

    def _give_up(self) -> None:
        with self._lock:
            if self._done:
                return
            self._done = True
            try:
                sys.stdout.write("{}\n")
                sys.stdout.flush()
                if self._fallback is not None:
                    self._fallback()
            finally:
                os._exit(0)


def _hook_clock() -> tuple[float, float]:
    """When the launcher started and how long the prompt hook may take.

    The start is taken from the environment once and removed, so the worker
    and deferred capture this hook spawns do not inherit an old clock.
    """

    started = time.time()
    raw = os.environ.pop(HOOK_STARTED_ENV, "").replace(",", ".")
    try:
        value = float(raw)
        # A clock from another moment (a stale export) is ignored.
        if started - 60 < value <= started:
            started = value
    except ValueError:
        pass
    budget = HOOK_PROMPT_BUDGET_SECONDS
    try:
        budget = float(os.environ.get(HOOK_BUDGET_ENV) or budget)
    except ValueError:
        pass
    return started, budget


def command_hook(args: argparse.Namespace) -> int:
    # Hooks are a fail-open isolation boundary. Never block a host prompt.
    started, budget = _hook_clock()
    answer = _HookAnswer()
    unrecorded: dict[str, Any] | None = None
    try:
        data = _read_hook_input(args)
        handed = data.pop(HANDED_EXPOSURES_KEY, None)
        if args.harness == "auto":
            args.harness = detect_hook_harness(data)
        event_name = args.event or str(data.get("hook_event_name") or data.get("event") or "")
        kind = MemoryService.normalize_hook_kind(event_name)
        # The background run `_defer_capture` starts: capture only, waiting on
        # the lock as long as any command does, and never deferring again.
        deferred = os.environ.get(DEFERRED_CAPTURE_ENV) == "1"
        if kind == "user_prompt" and not deferred and budget > 0:
            answer.arm(started, budget)
        cwd = resolve_cwd(str(data.get("cwd") or args.cwd or os.getcwd()))
        # A hook blocks the host's prompt loop, so it waits on the shared store's
        # write lock for a bounded moment and then gives up — see
        # HOOK_BUSY_TIMEOUT_MS.
        if deferred:
            db, service = _open(args)
        else:
            db, service = _open(
                args,
                busy_timeout_ms=SESSION_END_BUSY_TIMEOUT_MS if kind == "session_end" else HOOK_BUSY_TIMEOUT_MS,
            )
        identity, root = repo_identity(cwd)
        project = key_for(root, identity)
        try:
            if deferred:
                _record_handed_exposures(db, handed)
            try:
                capture = service.capture_event(
                    harness=args.harness, kind=kind, data=data, cwd=cwd, project=project
                )
            except sqlite3.OperationalError:
                # Another session, Codex or the worker holds the write lock. Losing
                # the write must not cost the prompt its recall too: reading works
                # under WAL while someone else writes, so recall goes ahead on what
                # can be read, and the event is recorded in the background.
                if deferred:
                    raise
                # The store is known to be busy: recall's own bookkeeping write
                # (it fails open) should not wait out the same lock a second time.
                db.conn.execute("PRAGMA busy_timeout=0")
                # Handed over after recall, with what recall could not log; at the
                # budget the event alone is handed over before the process exits.
                answer.on_give_up(lambda: _defer_capture(args, data, kind))
                session_id = service._session_id(data, args.harness, project)
                capture = {
                    "captured": False,
                    "deferred": True,
                    "paused": service._session_paused(session_id, args.harness, project),
                    "session_id": session_id,
                    "repo_key": project,
                }
            if deferred:
                answer.write("{}")
            elif kind == "user_prompt" and not capture.get("paused"):
                prompt = str(data.get("prompt") or data.get("user_prompt") or data.get("message") or "")
                if isinstance(data.get("message"), dict):
                    prompt = str(data["message"].get("content") or data["message"].get("text") or prompt)
                packet = Retriever(db, service.provider).recall(
                    project=capture["repo_key"],
                    prompt=prompt,
                    harness=args.harness,
                    global_kind_ceiling=_repo_global_ceiling(cwd),
                    exclude_ids=set(capture.get("immediate_memories") or []),
                    session_id=capture.get("session_id"),
                    loaded_rules=loaded_rules(args.harness, cwd, project_root=root),
                    native_memory_dirs=native_memory_dirs(args.harness, cwd, project_root=root),
                    changes=hook_change_lines(capture),
                    suppress_maintenance=bool(capture.get("forgotten")),
                )
                context = packet["context"]
                logged = packet.get("logged", True)
                if not logged and capture.get("session_id"):
                    unrecorded = {
                        "session_id": capture["session_id"],
                        "at": packet["freshness"]["generated_at"],
                        "ids": [item["id"] for item in [*packet["items"], *packet["conflicts"]]],
                    }
                if context:
                    answer.write(
                        json.dumps(
                            {
                                "hookSpecificOutput": {
                                    "hookEventName": "UserPromptSubmit",
                                    "additionalContext": context,
                                },
                                "context": context,
                                "query_id": packet["query_id"] if logged else None,
                                "visibility": packet["visibility"],
                            },
                            ensure_ascii=False,
                        )
                    )
                else:
                    answer.write("{}")
            else:
                answer.write("{}")
        finally:
            db.close()
            if answer.take_fallback() is not None:
                _defer_capture(args, {**data, HANDED_EXPOSURES_KEY: unrecorded} if unrecorded else data, kind)
                unrecorded = None
        if unrecorded:
            _defer_exposures(args, unrecorded)
        if capture.get("launch_worker"):
            _launch_worker(args)
    except Exception:
        answer.write("{}")
    return 0


def _defer_exposures(args: argparse.Namespace, unrecorded: dict[str, Any]) -> None:
    """Record in the background what recall showed but could not log.

    Without it the next prompts of the session are handed the same records again.
    """
    if os.environ.get("AGENT_MEMORY_SYNC_WORKER") in {"1", "true", "yes"}:
        command_record_exposures(
            argparse.Namespace(
                memory_home=args.memory_home,
                session_id=unrecorded["session_id"],
                at=unrecorded["at"],
                memory_id=unrecorded["ids"],
            )
        )
        return
    _spawn_detached(
        args,
        ["record-exposures", "--session-id", unrecorded["session_id"], "--at", unrecorded["at"],
         *unrecorded["ids"]],
    )


def command_record_exposures(args: argparse.Namespace) -> int:
    db = Database(memory_home(getattr(args, "memory_home", None)))
    try:
        with db.transaction(immediate=True):
            record_session_exposures(db, args.session_id, args.memory_id, args.at)
        return 0
    finally:
        db.close()


def command_worker(args: argparse.Namespace) -> int:
    db, service = _open(args)
    try:
        result = service.worker_once(max_jobs=args.max_jobs)
        _emit(result, args.format)
        return 0
    finally:
        db.close()


def command_integrate(args: argparse.Namespace) -> int:
    from .integration import integrate

    result = integrate(
        memory_home=memory_home(args.memory_home),
        mode=args.mode,
        harness=args.harness,
        apply=args.apply,
        disable_known_conflicts=args.disable_known_conflicts,
        capture_tools=args.capture_tools,
    )
    _emit(result, args.format)
    return 0


def command_repo_key(args: argparse.Namespace) -> int:
    _emit({"repo_key": _project(args)}, args.format)
    return 0


def command_rekey(args: argparse.Namespace) -> int:
    from .rekey import rekey

    explicit: dict[str, str] = {}
    for item in args.map or []:
        old, separator, new = item.partition("=")
        if not separator or not old.strip() or not new.strip():
            raise MemoryError(f"--map expects OLD=NEW: {item}")
        explicit[old.strip()] = new.strip()
    roots = [resolve_cwd(item) for item in (args.cwd or [None])]
    db, service = _open(args, provider=False)
    try:
        _emit(rekey(service, roots=roots, explicit=explicit, apply=args.apply), args.format)
        return 0
    finally:
        db.close()


def command_reindex(args: argparse.Namespace) -> int:
    db, _ = _open(args, provider=False)
    try:
        result = {"records": db.rebuild_indexes(), "fts5": db.fts5, "trigram": db.trigram}
        _emit(result, args.format)
        return 0
    finally:
        db.close()


def _add_hook_parser(sub: Any) -> None:
    hook = sub.add_parser("hook", help="Process a fail-open host hook event")
    # Plugin hooks name their host: Claude Code loads hooks/hooks.json, Codex the
    # hooks/hooks.codex.json its .codex-plugin/plugin.json names. `auto` reads the
    # payload, for hand-written hooks and plugin copies from before that split.
    hook.add_argument("--harness", choices=sorted(HARNESSES | {"auto"}), required=True)
    hook.add_argument("--event")
    hook.add_argument("--cwd")
    hook.add_argument("--input")
    hook.set_defaults(func=command_hook)


def _root_parser() -> tuple[argparse.ArgumentParser, Any]:
    parser = argparse.ArgumentParser(
        description="Evidence-aware local memory shared by coding agents"
    )
    parser.add_argument("--memory-home", help="Override AGENT_MEMORY_HOME")
    parser.add_argument("--version", action="version", version=__version__)
    return parser, parser.add_subparsers(dest="command", required=True)


def _is_hook(argv: Sequence[str]) -> bool:
    items = list(argv)
    if items[:1] == ["--memory-home"]:
        items = items[2:]
    elif items[:1] and items[0].startswith("--memory-home="):
        items = items[1:]
    return items[:1] == ["hook"]


def build_parser(*, hook_only: bool = False) -> argparse.ArgumentParser:
    parser, sub = _root_parser()
    if hook_only:
        # Hooks run on every prompt and tool call; building the ~30 other
        # subcommands costs more than the hook's own database work.
        _add_hook_parser(sub)
        return parser

    remember = sub.add_parser("remember", help="Store an explicit durable memory immediately")
    remember.add_argument("statement", nargs="?")
    remember.add_argument("--statement", dest="statement_option")
    remember.add_argument("--cwd")
    remember.add_argument("--kind", choices=sorted(MEMORY_KINDS), default="preference")
    remember.add_argument("--scope", choices=sorted(SCOPES), default="project")
    remember.add_argument("--condition", action="append")
    remember.add_argument("--path-glob", action="append")
    remember.add_argument("--evidence", action="append", help="JSON object or kind:summary")
    remember.add_argument("--replaces", help="Explicitly supersede this memory id")
    remember.add_argument(
        "--valid-until",
        help=f"Stop recalling it from this YYYY-MM-DD (UTC) or ISO time; a handoff defaults to {HANDOFF_TTL_DAYS} days",
    )
    _format(remember)
    remember.set_defaults(func=command_remember)

    forget = sub.add_parser("forget", help="Hard-delete memory and add a contentless 7-day tombstone")
    forget.add_argument("query", nargs="?")
    forget.add_argument("--id")
    forget.add_argument("--cwd")
    forget.add_argument("--all-projects", action="store_true")
    forget.add_argument(
        "--all-matches",
        action="store_true",
        help="Confirm deleting more than five query matches at once",
    )
    _format(forget)
    forget.set_defaults(func=command_forget)

    recall = sub.add_parser("recall", help="Build a bounded prompt-relevant memory packet")
    recall.add_argument("prompt", nargs="?")
    recall.add_argument("--prompt", dest="prompt_option")
    recall.add_argument("--cwd")
    recall.add_argument("--harness", choices=sorted(HARNESSES), default="generic")
    recall.add_argument("--limit", type=int, default=DEFAULT_LIMIT)
    recall.add_argument("--token-budget", type=int, default=DEFAULT_TOKEN_BUDGET)
    recall.add_argument("--path", action="append")
    _format(recall)
    recall.set_defaults(func=command_recall)

    review = sub.add_parser("review", help="Inspect and resolve provisional or disputed memory")
    review_sub = review.add_subparsers(dest="review_action", required=True)

    def _review_filters(target: argparse.ArgumentParser) -> None:
        target.add_argument("--batch", help="Import batch token from an adopt/import report")
        target.add_argument("--source", choices=sorted(ADOPT_SOURCES))
        target.add_argument("--scope", choices=sorted(SCOPES))
        target.add_argument("--kind", choices=sorted(MEMORY_KINDS))
        target.add_argument("--repo-key", help="Narrow to one repository, as the report names it")

    review_list = review_sub.add_parser("list")
    review_list.add_argument("--cwd")
    review_list.add_argument("--state", choices=sorted(MEMORY_STATES))
    review_list.add_argument("--all-projects", action="store_true")
    _review_filters(review_list)
    _format(review_list)
    review_list.set_defaults(func=command_review)

    show = review_sub.add_parser("show")
    show.add_argument("id")
    show.add_argument("--cwd")
    _format(show)
    show.set_defaults(
        func=command_review, batch=None, source=None, scope=None, kind=None, repo_key=None
    )

    for action in ("approve", "reject"):
        target = review_sub.add_parser(action)
        # Optional so `--batch` can stand in for it; `_one_id` refuses the case
        # where neither is given rather than letting a bare command act on
        # everything in the queue.
        target.add_argument("id", nargs="?")
        target.add_argument("--cwd")
        target.add_argument(
            "--force",
            action="store_true",
            help="Resolve one id even when it is not provisional or disputed",
        )
        _review_filters(target)
        _format(target)
        target.set_defaults(func=command_review)

    adopt = sub.add_parser(
        "adopt", help="Read another agent's memory files into this store for review"
    )
    adopt.add_argument("action", nargs="?", choices=("run", "list"), default="run")
    adopt.add_argument(
        "--source", action="append", choices=[*sorted(ADOPT_SOURCES), "all"],
        help="Repeatable; default all",
    )
    adopt.add_argument("--cwd", help="Repository whose project-scoped files are read")
    adopt.add_argument("--scan", action="append", help="Additional repository root, repeatable")
    adopt.add_argument("--home", help="Override the home directory the global files are read from")
    adopt.add_argument(
        "--claude-config-dir",
        action="append",
        help="Extra Claude Code config dir (a CLAUDE_CONFIG_DIR profile) whose "
        "projects/*/memory is read; repeatable",
    )
    adopt.add_argument("--llm", action="store_true", help="Let the provider classify and restate")
    adopt.add_argument(
        "--include-episodic",
        action="store_true",
        help="Also read session narrative that records what happened, not what to do",
    )
    adopt.add_argument(
        "--replace",
        action="store_true",
        help="Retract records an earlier adopt took from the files read now that this run "
        "no longer produces (fragments, edited rules); keeps explicit records and ones another source also produced",
    )
    adopt.add_argument("--dry-run", action="store_true")
    _format(adopt)
    adopt.set_defaults(func=command_adopt)

    policy = sub.add_parser("policy", help="Manage cross-scope policy")
    policy_sub = policy.add_subparsers(dest="policy_area", required=True)
    trust = policy_sub.add_parser("trust", help="Grant global memory by repo and kind")
    trust_sub = trust.add_subparsers(dest="trust_action", required=True)
    for action in ("grant", "revoke", "list"):
        target = trust_sub.add_parser(action)
        target.add_argument("--cwd")
        target.add_argument("--kind", action="append", choices=sorted(MEMORY_KINDS))
        target.add_argument("--all-kinds", action="store_true")
        target.add_argument("--all-projects", action="store_true")
        _format(target)
        target.set_defaults(func=command_policy)

    session = sub.add_parser("session", help="Pause or resume automatic observation")
    session_sub = session.add_subparsers(dest="session_action", required=True)
    for action in ("pause", "resume", "status"):
        target = session_sub.add_parser(action)
        target.add_argument("--id", help="Harness session id; default applies to this repo/harness")
        target.add_argument("--harness", choices=sorted(HARNESSES), default="generic")
        target.add_argument("--cwd")
        _format(target)
        target.set_defaults(func=command_session)

    feedback = sub.add_parser("feedback", help="Record whether exposed memory actually influenced work")
    feedback.add_argument("query_id")
    feedback.add_argument("memory_id", nargs="+", help="One or more ids from that packet")
    used = feedback.add_mutually_exclusive_group(required=True)
    used.add_argument("--used", action="store_true", dest="used")
    used.add_argument("--unused", action="store_false", dest="used")
    feedback.add_argument("--outcome")
    _format(feedback)
    feedback.set_defaults(func=command_feedback)

    export = sub.add_parser("export", help="Export structured memory without raw events")
    export.add_argument("--cwd")
    export.add_argument("--include-global", action="store_true")
    export.add_argument("--scope", choices=("global", "project", "all"))
    _format(export)
    export.set_defaults(func=command_export)

    importer = sub.add_parser("import", help="Replay an export into this store, adding and merging only")
    importer.add_argument("file", nargs="?", help="Export file; stdin when omitted")
    importer.add_argument("--cwd", help="Adopt project-scoped records into this repository")
    importer.add_argument("--scope", choices=("global", "project", "all"), default="all")
    importer.add_argument(
        "--trust",
        action="store_true",
        help="Restore the exported state instead of queueing everything for review",
    )
    importer.add_argument("--dry-run", action="store_true")
    _format(importer)
    importer.set_defaults(func=command_import)

    gc = sub.add_parser("gc", help="Apply TTLs and compact lifecycle metadata")
    _format(gc)
    gc.set_defaults(func=command_gc)

    doctor = sub.add_parser("doctor", help="Check DB, provider, retrieval, queue, hooks, and trust")
    doctor.add_argument("--cwd")
    _format(doctor)
    doctor.set_defaults(func=command_doctor)

    _add_hook_parser(sub)

    # Internal: the prompt hook hands it what a busy store kept recall from logging.
    exposures = sub.add_parser("record-exposures")
    exposures.add_argument("--session-id", required=True)
    exposures.add_argument("--at", required=True)
    exposures.add_argument("memory_id", nargs="+")
    exposures.set_defaults(func=command_record_exposures)

    worker = sub.add_parser("worker", help="Process queued extraction and reconciliation jobs")
    worker.add_argument("--once", action="store_true", required=True)
    worker.add_argument("--max-jobs", type=int, default=8)
    _format(worker)
    worker.set_defaults(func=command_worker)

    integration = sub.add_parser("integrate", help="Install, inspect, or remove harness adapters")
    integration.add_argument("--mode", choices=("shadow", "primary", "off"), required=True)
    integration.add_argument("--harness", choices=("all", "claude", "codex", "opencode"), default="all")
    integration.add_argument("--disable-known-conflicts", action="store_true")
    integration.add_argument(
        "--capture-tools",
        action="store_true",
        help="Also hook shell commands (off by default: a process per command, little to learn without a provider)",
    )
    integration.add_argument("--apply", action="store_true")
    _format(integration)
    integration.set_defaults(func=command_integrate)

    key = sub.add_parser("repo-key", help="Print the privacy-preserving repository key")
    key.add_argument("--cwd")
    _format(key)
    key.set_defaults(func=command_repo_key)

    rekey_parser = sub.add_parser(
        "rekey", help="Fold keys minted per linked worktree onto the repository's key"
    )
    rekey_parser.add_argument(
        "--cwd", action="append", help="Repository whose worktree keys are folded; repeatable"
    )
    rekey_parser.add_argument(
        "--map", action="append", help="OLD=NEW for a key no candidate directory reproduces"
    )
    rekey_parser.add_argument(
        "--apply", action="store_true", help="Back up the store and write; dry-run otherwise"
    )
    _format(rekey_parser)
    rekey_parser.set_defaults(func=command_rekey)

    reindex = sub.add_parser("reindex", help="Rebuild local retrieval indexes")
    _format(reindex)
    reindex.set_defaults(func=command_reindex)
    return parser


def _force_utf8_streams() -> None:
    """Emit UTF-8 regardless of the console codepage.

    Python picks the *locale* encoding for a redirected stdout on Windows — cp949, cp1252
    — while everything written here is `ensure_ascii=False`. A memory recalled in Korean
    then reaches the caller as mojibake, and a caller reading it with
    `subprocess.run(..., encoding="utf-8")` gets `stdout=None`: the decode error dies in
    a reader thread and is reported as no output at all.

    A redirected stdin is decoded with the same locale codec, so a Korean prompt handed
    over by a hook was stored as mojibake and never matched recall, capture or forget.
    """
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8")
        except (ValueError, OSError):
            # A stream we did not open and cannot reconfigure; leave it alone.
            pass


def main(argv: list[str] | None = None) -> int:
    _force_utf8_streams()
    argv = sys.argv[1:] if argv is None else argv
    parser = build_parser(hook_only=_is_hook(argv))
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except (MemoryError, ProviderError, OSError, sqlite3.Error, ValueError) as exc:
        print(f"ERROR={exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("ERROR=interrupted", file=sys.stderr)
        return 130
