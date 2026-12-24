from __future__ import annotations

import io
import json
import time
from datetime import UTC, datetime, timedelta

from agent_memory.cli import main
from agent_memory.constants import HANDOFF_TTL_DAYS
from agent_memory.db import Database
from agent_memory.models import Candidate
from agent_memory.retrieval import Retriever


def _remember(store, capsys, *args):
    code = main(["--memory-home", str(store), "remember", *args, "--format", "json"])
    out, err = capsys.readouterr()
    return code, (json.loads(out) if code == 0 else None), err


def _days_left(stamp: str) -> float:
    moment = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    return (moment - datetime.now(UTC)) / timedelta(days=1)


def test_remembered_handoff_expires_by_default_and_valid_until_is_kept(tmp_path, capsys):
    store = tmp_path / "memory"
    code, handoff, _ = _remember(store, capsys, "Next session: finish the parser rewrite", "--kind", "handoff")
    assert code == 0
    assert HANDOFF_TTL_DAYS - 0.01 < _days_left(handoff["valid_until"]) <= HANDOFF_TTL_DAYS

    code, dated, _ = _remember(store, capsys, "Release freeze holds for the 3.x branch", "--valid-until", "2099-01-02")
    assert code == 0
    assert dated["valid_until"] == "2099-01-02T00:00:00.000Z"

    code, plain, _ = _remember(store, capsys, "Prefer targeted tests over the full suite")
    assert code == 0 and plain["valid_until"] is None

    code, _, err = _remember(store, capsys, "Already gone", "--valid-until", "2000-01-01")
    assert code == 1 and "already past" in err
    code, _, err = _remember(store, capsys, "Not a date", "--valid-until", "next friday")
    assert code == 1 and "YYYY-MM-DD" in err


def test_gc_expires_lapsed_handoffs_including_ones_stored_without_expiry(memory):
    db, service, project = memory
    lapsed = service.create_memory(
        Candidate(kind="handoff", scope="project", statement="Pick up the flaky login test", authority="explicit"),
        project=project,
    )
    db.conn.execute("UPDATE memories SET valid_until='2000-01-01T00:00:00.000Z' WHERE id=?", (lapsed["id"],))
    legacy_old = service.create_memory(
        Candidate(kind="handoff", scope="project", statement="Resume the schema migration notes", authority="explicit"),
        project=project,
    )
    legacy_new = service.create_memory(
        Candidate(kind="handoff", scope="project", statement="Continue the benchmark write-up draft", authority="explicit"),
        project=project,
    )
    db.conn.execute(
        "UPDATE memories SET valid_until=NULL,created_at='2000-01-01T00:00:00.000Z',"
        "last_verified_at='2000-01-01T00:00:00.000Z' WHERE id=?",
        (legacy_old["id"],),
    )
    db.conn.execute("UPDATE memories SET valid_until=NULL WHERE id=?", (legacy_new["id"],))
    reverified = service.create_memory(
        Candidate(kind="handoff", scope="project", statement="Finish the release notes review", authority="explicit"),
        project=project,
    )
    db.conn.execute(
        "UPDATE memories SET valid_until=NULL,created_at='2000-01-01T00:00:00.000Z',"
        "last_verified_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",
        (reverified["id"],),
    )

    assert service.gc()["expired"] == 2
    reverified_row = db.conn.execute("SELECT state FROM memories WHERE id=?", (reverified["id"],)).fetchone()
    assert reverified_row["state"] == "active"
    states = {row["id"]: row for row in db.conn.execute("SELECT id,state,valid_until FROM memories")}
    assert states[lapsed["id"]]["state"] == "expired"
    assert states[legacy_old["id"]]["state"] == "expired"
    assert states[legacy_new["id"]]["state"] == "active"
    assert _days_left(states[legacy_new["id"]]["valid_until"]) > HANDOFF_TTL_DAYS - 1
    packet = Retriever(db, service.provider).recall(project=project, prompt="login test schema migration")
    assert not {item["id"] for item in packet["items"]} & {lapsed["id"], legacy_old["id"]}


def test_restating_a_lapsed_handoff_revives_it_with_a_fresh_expiry(memory):
    db, service, project = memory
    statement = "Pick up the flaky login test"
    first = service.create_memory(
        Candidate(kind="handoff", scope="project", statement=statement, authority="explicit"), project=project
    )
    db.conn.execute("UPDATE memories SET valid_until='2000-01-01T00:00:00.000Z' WHERE id=?", (first["id"],))
    service.gc()
    again = service.create_memory(
        Candidate(kind="handoff", scope="project", statement=statement, authority="explicit"),
        project=project,
        explicit_override=True,
    )
    assert again["id"] == first["id"] and again["state"] == "active"
    assert _days_left(again["valid_until"]) > HANDOFF_TTL_DAYS - 1
    assert service.gc()["expired"] == 0


def test_inferred_restatement_never_shortens_a_set_expiry(memory):
    db, service, project = memory
    statement = "Ship the docs after the API freeze"
    explicit = service.create_memory(
        Candidate(
            kind="handoff", scope="project", statement=statement, authority="explicit",
            valid_until="2099-01-01T00:00:00.000Z",
        ),
        project=project,
    )
    service.create_memory(
        Candidate(kind="handoff", scope="project", statement=statement, authority="inferred", confidence=0.6),
        project=project,
    )
    row = db.conn.execute("SELECT valid_until FROM memories WHERE id=?", (explicit["id"],)).fetchone()
    assert row["valid_until"] == "2099-01-01T00:00:00.000Z"



def _hook_event(store, cwd, monkeypatch, capsys, event: str, payload: dict) -> None:
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps({"cwd": str(cwd), **payload})))
    assert main(["--memory-home", str(store), "hook", "--harness", "claude", "--event", event]) == 0
    capsys.readouterr()


def test_session_end_queues_its_job_for_the_next_stop_instead_of_starting_a_worker(
    tmp_path, monkeypatch, capsys
):
    import agent_memory.cli as cli

    monkeypatch.delenv("AGENT_MEMORY_SYNC_WORKER", raising=False)
    monkeypatch.delenv("AGENT_MEMORY_PROVIDER", raising=False)
    started: list[list[str]] = []
    monkeypatch.setattr(cli, "_spawn_detached", lambda args, argv, stdin=None: started.append(argv))
    store, cwd = tmp_path / "store", tmp_path / "work"
    cwd.mkdir()
    stated = {"session_id": "s1", "prompt": "I prefer pnpm over npm in this repository"}
    _hook_event(store, cwd, monkeypatch, capsys, "user_prompt", stated)
    _hook_event(store, cwd, monkeypatch, capsys, "session_end", {"session_id": "s1", "reason": "other"})
    assert started == []
    with Database(store) as db:
        assert db.conn.execute("SELECT count(*) FROM jobs WHERE state='pending'").fetchone()[0] == 1

    _hook_event(store, cwd, monkeypatch, capsys, "assistant_stop", {"session_id": "s2", "last_assistant_message": "ok"})
    assert started == [["worker", "--once"]]


def test_session_end_waits_briefly_for_a_busy_store(tmp_path, monkeypatch, capsys):
    import agent_memory.cli as cli

    deferred: list[str] = []
    monkeypatch.setattr(cli, "_defer_capture", lambda args, data, kind: deferred.append(kind))
    monkeypatch.setattr(cli, "HOOK_BUSY_TIMEOUT_MS", 10_000)
    store, cwd = tmp_path / "store", tmp_path / "work"
    cwd.mkdir()
    Database(store).close()
    holder = Database(store)
    holder.conn.execute("BEGIN IMMEDIATE")
    try:
        started = time.monotonic()
        _hook_event(store, cwd, monkeypatch, capsys, "session_end", {"session_id": "s1", "reason": "other"})
        waited = time.monotonic() - started
    finally:
        holder.conn.execute("ROLLBACK")
        holder.close()
    assert deferred == ["session_end"]
    assert waited < cli.HOOK_BUSY_TIMEOUT_MS / 1000
