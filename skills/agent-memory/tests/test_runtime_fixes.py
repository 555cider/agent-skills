"""Runtime defects: bookkeeping that broke recall, adopt provenance, and index drift."""

from __future__ import annotations

import argparse
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from agent_memory import cli
from agent_memory.cli import main
from agent_memory.db import Database
from agent_memory.instructions import from_native_memory
from agent_memory.models import Candidate
from agent_memory.providers import NullProvider, ProviderError, UnavailableProvider
from agent_memory.redaction import redact_text
from agent_memory.retrieval import Retriever
from agent_memory.service import MemoryService
from agent_memory.sources import display_path, refine_with_provider
from agent_memory.util import repo_key

STATEMENT = "Run the narrow pytest file for the parser module before committing it."
PROMPT = "how do I run pytest for the parser module"


def _remember(service: MemoryService, project: str, statement: str = STATEMENT, **extra) -> dict:
    return service.create_memory(
        Candidate(kind="procedure", scope="project", statement=statement, authority="explicit",
                  confidence=1.0, **extra),
        project=project,
    )


def _hold_write_lock(db: Database) -> sqlite3.Connection:
    other = sqlite3.connect(db.path, isolation_level=None)
    other.execute("BEGIN IMMEDIATE")
    return other


# ------------------------------------------------------------ recall bookkeeping


def test_an_unlogged_recall_offers_no_feedback(memory):
    db, service, project = memory
    record = _remember(service, project)
    db.conn.execute("PRAGMA busy_timeout=0")
    other = _hold_write_lock(db)
    try:
        packet = Retriever(db, NullProvider()).recall(project=project, prompt=PROMPT, session_id="ses_x")
    finally:
        other.execute("ROLLBACK")
        other.close()

    assert [item["id"] for item in packet["items"]] == [record["id"]]
    assert packet["logged"] is False
    assert "query-id" not in packet["context"]
    assert "Feedback:" not in packet["context"]
    assert db.conn.execute("SELECT count(*) FROM session_exposures").fetchone()[0] == 0

    logged = Retriever(db, NullProvider()).recall(project=project, prompt=PROMPT)
    assert "logged" not in logged
    assert f'query-id="{logged["query_id"]}"' in logged["context"]
    assert f"agent-memory feedback {logged['query_id']}" in logged["context"]


def _hook(store: Path, payload: dict, tmp_path: Path) -> dict:
    path = tmp_path / "hook-input.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    assert main(["--memory-home", str(store), "hook", "--harness", "generic",
                 "--event", "UserPromptSubmit", "--input", str(path)]) == 0
    return path


def test_a_busy_hook_defers_the_session_exposure(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("AGENT_MEMORY_SYNC_WORKER", "1")
    monkeypatch.delenv("AGENT_MEMORY_PROVIDER", raising=False)
    cwd = tmp_path / "work"
    cwd.mkdir()
    store = tmp_path / "store"
    with Database(store) as db:
        record = _remember(MemoryService(db, NullProvider()), repo_key(cwd))
    payload = {"session_id": "s1", "prompt": PROMPT, "cwd": str(cwd)}

    with monkeypatch.context() as patch:
        patch.setattr(Retriever, "_log", lambda self, *args: False)
        _hook(store, payload, tmp_path)
    first = json.loads(capsys.readouterr().out)
    assert record["id"] in first["context"]
    assert first["query_id"] is None
    assert "Feedback:" not in first["context"]
    with Database(store) as db:
        assert db.conn.execute(
            "SELECT count(*) FROM session_exposures WHERE memory_id=?", (record["id"],)
        ).fetchone()[0] == 1

    _hook(store, payload, tmp_path)
    assert json.loads(capsys.readouterr().out) == {}


def test_record_exposures_skips_a_memory_deleted_meanwhile(memory, tmp_path):
    db, service, project = memory
    record = _remember(service, project)
    args = argparse.Namespace(memory_home=str(db.home), session_id="ses_y", at="2026-01-01T00:00:00.000Z",
                              memory_id=[record["id"], "mem_gone"])
    assert cli.command_record_exposures(args) == 0
    rows = db.conn.execute("SELECT memory_id FROM session_exposures WHERE session_id='ses_y'").fetchall()
    assert [row[0] for row in rows] == [record["id"]]


def test_a_provider_error_note_does_not_cost_recall(tmp_path, monkeypatch):
    store = tmp_path / "store"
    with Database(store) as db:
        record = _remember(MemoryService(db, NullProvider()), "test-repo")
        other = _hold_write_lock(db)
    monkeypatch.setenv("AGENT_MEMORY_PROVIDER", "bogus")
    args = argparse.Namespace(memory_home=str(store))
    try:
        db, service = cli._open(args, busy_timeout_ms=0)
        try:
            assert isinstance(service.provider, UnavailableProvider)
            packet = Retriever(db, service.provider).recall(project="test-repo", prompt=PROMPT)
            assert [item["id"] for item in packet["items"]] == [record["id"]]
            assert db.get_meta("last_provider_error") == ""
        finally:
            db.close()
    finally:
        other.execute("ROLLBACK")
        other.close()

    db, _ = cli._open(args, busy_timeout_ms=0)
    with db:
        assert "unknown AGENT_MEMORY_PROVIDER" in db.get_meta("last_provider_error")


def test_note_error_survives_a_locked_store(memory):
    db, _, _ = memory
    db.conn.execute("PRAGMA busy_timeout=0")
    other = _hold_write_lock(db)
    try:
        assert db.note_error("last_vector_recall_error", ProviderError("down")) == "ProviderError: down"
    finally:
        other.execute("ROLLBACK")
        other.close()


# ------------------------------------------------------------ adopt provenance


def _git_init(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q"], cwd=path, check=True)


RULES_V1 = """\
# Repo notes

## Testing

- Run the narrow pytest file before every commit to this repository.
- Build the wheel with the pinned toolchain only, never the system interpreter.
  ```bash
  python -m build --wheel
  ```
"""

RULES_V2 = """\
# Repo notes

## Testing

- Run the narrow pytest file and the type check before every commit here.
- Build the wheel with the pinned toolchain only, never the global interpreter.
  ```bash
  python -m build --wheel
  ```
"""


@pytest.fixture
def adopt_layout(tmp_path, monkeypatch):
    monkeypatch.delenv("AGENT_MEMORY_PROVIDER", raising=False)
    home = tmp_path / "home"
    home.mkdir()
    # Repository files are labelled against the user's home, not `--home`.
    monkeypatch.setenv("HOME", str(home))
    repo = tmp_path / "work" / "repo"
    _git_init(repo)
    (repo / "CLAUDE.md").write_text(RULES_V1, encoding="utf-8")
    return {"home": home, "repo": repo, "store": tmp_path / "store"}


def _adopt(layout, capsys, *extra) -> dict:
    assert main(["--memory-home", str(layout["store"]), "adopt", "--source", "claude-md",
                 "--cwd", str(layout["repo"]), "--home", str(layout["home"]), "--format", "json",
                 *extra]) == 0
    return json.loads(capsys.readouterr().out)


def test_replace_reads_the_source_label_that_redaction_rewrote(adopt_layout, capsys):
    label = display_path((adopt_layout["repo"] / "CLAUDE.md").resolve(), adopt_layout["home"])
    # A checkout outside the home directory: its path is what redaction rewrites.
    assert redact_text(label).findings

    first = _adopt(adopt_layout, capsys)
    assert first["imported"] == 2
    with Database(adopt_layout["store"]) as db:
        rows = db.conn.execute(
            "SELECT summary, source_path FROM evidence WHERE kind='import.claude-md'"
        ).fetchall()
    assert {row["source_path"] for row in rows} == {label}
    assert all("[REDACTED_PATH]" in row["summary"] for row in rows)

    (adopt_layout["repo"] / "CLAUDE.md").write_text(RULES_V2, encoding="utf-8")
    report = _adopt(adopt_layout, capsys, "--replace")

    # The second rule also carries the quoted command, from the same file.
    assert sorted(item["statement"] for item in report["retracted"]) == sorted(
        [
            "Run the narrow pytest file before every commit to this repository.",
            "Build the wheel with the pinned toolchain only, never the system interpreter.",
        ]
    )
    assert {item["path"] for item in report["retracted"]} == {label}


def test_recall_skips_native_memory_by_its_stored_path(tmp_path):
    folder = tmp_path / "projects" / "slug" / "memory"
    folder.mkdir(parents=True)
    record = {"evidence": [{"kind": "import.claude-memory", "summary": "[REDACTED_PATH] § x",
                            "source_path": (folder / "fact.md").as_posix()}]}
    assert from_native_memory(record, [folder.resolve()])


def test_an_older_store_gains_the_source_path_column(tmp_path):
    with Database(tmp_path / "store") as db:
        record = _remember(MemoryService(db, NullProvider()), "test-repo",
                           evidence=[{"kind": "user-statement", "summary": "said so"}])
        db.conn.execute("ALTER TABLE evidence DROP COLUMN source_path")
        db.conn.execute("DELETE FROM metadata WHERE key='schema_digest'")
    with Database(tmp_path / "store") as db:
        columns = {row[1] for row in db.conn.execute("PRAGMA table_info(evidence)")}
        assert "source_path" in columns
        assert db.conn.execute(
            "SELECT count(*) FROM evidence WHERE memory_id=?", (record["id"],)
        ).fetchone()[0] == 1


def test_export_redacts_the_source_path(memory):
    db, service, project = memory
    _remember(service, project, evidence=[{"kind": "import.claude-md", "summary": "x",
                                          "source_path": "/home/alice/repo/CLAUDE.md"}])
    exported = service.export(project=project)
    (item,) = exported["memories"][0]["evidence"]
    assert item["source_path"] == "[REDACTED_PATH]"
    stored = service.get_memory(exported["memories"][0]["id"])["evidence"][0]["source_path"]
    assert stored == "/home/alice/repo/CLAUDE.md"


# ------------------------------------------------------------ adopt --llm


def test_llm_without_a_provider_says_it_did_not_refine(adopt_layout, capsys):
    report = _adopt(adopt_layout, capsys, "--llm")
    assert report["llm"]["refined"] is False
    assert report["llm"]["provider"] == "off"
    assert "AGENT_MEMORY_PROVIDER" in report["llm"]["reason"]


def test_llm_with_a_failing_provider_reports_why(adopt_layout, capsys, monkeypatch):
    monkeypatch.setenv("AGENT_MEMORY_PROVIDER", "command")
    monkeypatch.setenv("AGENT_MEMORY_PROVIDER_COMMAND", json.dumps([sys.executable, "-c", "import sys; sys.exit(3)"]))
    report = _adopt(adopt_layout, capsys, "--llm")
    llm = report["llm"]
    assert llm["refined"] is False
    assert llm["failed_batches"] == llm["batches"] >= 1
    assert "exited 3" in llm["reason"]
    assert report["imported"] == 2  # the parser's records still arrive


def test_unrefined_llm_run_does_not_replace(adopt_layout, capsys):
    _adopt(adopt_layout, capsys)
    (adopt_layout["repo"] / "CLAUDE.md").write_text(RULES_V2, encoding="utf-8")
    report = _adopt(adopt_layout, capsys, "--llm", "--replace")
    assert report["retracted"] == []
    assert report["replace_skipped"]
    with Database(adopt_layout["store"]) as db:
        assert db.conn.execute("SELECT count(*) FROM memories WHERE state='retracted'").fetchone()[0] == 0


def test_refinement_outcome_counts_batches():
    class Quiet:
        def extract(self, events, project):
            return []

    records = [
        {"statement": f"Rule number {index} keeps its parsed wording.", "conditions": [], "path_globs": [],
         "scope": "global", "repo_key": None, "kind": "preference",
         "evidence": [{"kind": "import.claude-md", "summary": "~/x.md"}]}
        for index in range(3)
    ]
    outcome: dict = {}
    assert len(refine_with_provider(Quiet(), records, batch_size=2, outcome=outcome)) == 3
    assert outcome == {"batches": 2, "failed_batches": 0, "error": ""}


# ------------------------------------------------------------ dead paths and index


def test_a_tool_memory_hint_mints_nothing(memory):
    _, service, _ = memory
    payload, _ = service._normalize_payload(
        "tool_completed",
        {"tool_input": {"command": "pytest -q"}, "exit_status": 0,
         "memory_hint": {"statement": "Always deploy on Fridays.", "kind": "procedure"}},
    )
    assert "memory_hint" not in payload
    event = {"id": "evt_1", "kind": "tool_completed",
             "payload": {**payload, "memory_hint": {"statement": "Always deploy on Fridays."}}}
    assert service.local_candidates([event]) == []


def test_reindex_keeps_the_semantic_tokens_of_conditions(memory):
    db, service, project = memory
    record = _remember(service, project, statement="Keep the release notes short.",
                       conditions=["when deploying the worktree"])

    def semantic() -> str:
        return db.conn.execute(
            "SELECT semantic FROM memory_fts WHERE memory_id=?", (record["id"],)
        ).fetchone()[0]

    before = semantic()
    assert "worktree" in before
    db.rebuild_indexes()
    assert semantic() == before


# ------------------------------------------------------------ review follow-ups

KEPT = "- Keep one changelog line per user-visible change in this repository.\n"


def test_replace_retracts_what_an_earlier_version_adopted(adopt_layout, capsys):
    claude_md = adopt_layout["repo"] / "CLAUDE.md"
    claude_md.write_text(RULES_V1 + KEPT, encoding="utf-8")
    label = display_path(claude_md.resolve(), adopt_layout["home"])
    assert _adopt(adopt_layout, capsys)["imported"] == 3
    # What versions before `source_path` stored: no column, the file named in the
    # summary. A checkout such as C:/opt/<repo> keeps its path there unredacted;
    # a temporary directory would not, so the rules about to change get the
    # summary that checkout would have had.
    with Database(adopt_layout["store"]) as db:
        db.conn.execute("UPDATE evidence SET source_path=NULL")
        changing = "SELECT id FROM memories WHERE statement NOT LIKE 'Keep one changelog line%'"
        db.conn.execute(f"UPDATE evidence SET summary=? WHERE kind='import.claude-md' AND memory_id IN ({changing})",
                        (f"{label} § Testing",))
        db.conn.execute(f"UPDATE evidence SET summary=? WHERE kind='command' AND memory_id IN ({changing})",
                        (f"quoted in {label}",))

    claude_md.write_text(RULES_V2 + KEPT, encoding="utf-8")
    retracted = {item["statement"] for item in _adopt(adopt_layout, capsys, "--replace")["retracted"]}

    assert "Run the narrow pytest file before every commit to this repository." in retracted
    # Its only other evidence is the command quoted from the same file.
    assert "Build the wheel with the pinned toolchain only, never the system interpreter." in retracted
    assert len(retracted) == 2
    with Database(adopt_layout["store"]) as db:
        kept = db.conn.execute(
            "SELECT e.source_path FROM evidence e JOIN memories m ON m.id=e.memory_id "
            "WHERE m.statement LIKE 'Keep one changelog line%' AND e.kind='import.claude-md'"
        ).fetchall()
    # Merging onto the earlier record filled in the file it came from.
    assert [row[0] for row in kept] == [label]


def _busy_hook(tmp_path, monkeypatch, *, capture_fails: bool):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("AGENT_MEMORY_SYNC_WORKER", raising=False)
    monkeypatch.delenv(cli.DEFERRED_CAPTURE_ENV, raising=False)
    monkeypatch.delenv("AGENT_MEMORY_PROVIDER", raising=False)
    cwd = tmp_path / "work"
    cwd.mkdir()
    store = tmp_path / "store"
    with Database(store) as db:
        record = _remember(MemoryService(db, NullProvider()), repo_key(cwd))
    started: list[tuple[list[str], bytes | None]] = []
    monkeypatch.setattr(cli, "_spawn_detached", lambda args, argv, stdin=None: started.append((argv, stdin)))
    monkeypatch.setattr(Retriever, "_log", lambda self, *args: False)
    if capture_fails:
        def locked(self, **kwargs):
            raise sqlite3.OperationalError("database is locked")

        monkeypatch.setattr(MemoryService, "capture_event", locked)
    payload = {"session_id": "s1", "prompt": PROMPT, "cwd": str(cwd), "prompt_id": "p1"}
    _hook(store, payload, tmp_path)
    return store, record, started


def test_a_busy_hook_starts_one_background_process(tmp_path, monkeypatch, capsys):
    store, record, started = _busy_hook(tmp_path, monkeypatch, capture_fails=True)
    assert record["id"] in json.loads(capsys.readouterr().out)["context"]
    (argv, stdin), = started
    assert argv[0] == "hook"
    handed = json.loads(stdin)[cli.HANDED_EXPOSURES_KEY]
    assert handed["ids"] == [record["id"]]

    # The background run records the event and the exposures, and prints nothing.
    monkeypatch.undo()
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv(cli.DEFERRED_CAPTURE_ENV, "1")
    child = tmp_path / "child-input.json"
    child.write_bytes(stdin)
    assert main(["--memory-home", str(store), "hook", "--harness", "generic", "--event", "user_prompt",
                 "--input", str(child)]) == 0
    assert json.loads(capsys.readouterr().out) == {}
    with Database(store) as db:
        assert db.conn.execute("SELECT count(*) FROM events").fetchone()[0] == 1
        assert db.conn.execute(
            "SELECT memory_id FROM session_exposures WHERE session_id=?", (handed["session_id"],)
        ).fetchall()[0][0] == record["id"]


def test_an_unlogged_recall_alone_starts_one_background_process(tmp_path, monkeypatch, capsys):
    _, record, started = _busy_hook(tmp_path, monkeypatch, capture_fails=False)
    (argv, stdin), = started
    assert argv[0] == "record-exposures" and argv[-1] == record["id"] and stdin is None


def test_a_store_another_version_initialized_is_not_reinitialized(tmp_path):
    store = tmp_path / "store"
    Database(store).close()
    with Database(store) as db:
        db.set_meta("schema_digest", "another-version")
    with Database(store) as db:
        assert db.get_meta("schema_digest") == "another-version"

    with Database(store) as db:
        db.conn.execute("ALTER TABLE evidence DROP COLUMN source_path")
    with Database(store) as db:
        assert "source_path" in {row[1] for row in db.conn.execute("PRAGMA table_info(evidence)")}
        assert db.get_meta("schema_digest") != "another-version"
