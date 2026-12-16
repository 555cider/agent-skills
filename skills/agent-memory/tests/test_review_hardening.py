"""Regression tests for the 2026-07 review findings.

Each test reproduces a defect observed on a real installation:
forget over-deletion, dead auto-extraction on Claude field names,
token-budget starvation for long records, maintenance false positives,
missing embeddings for explicit records, and stale-integration blindness.
"""

from __future__ import annotations

import json
import shlex
import sys
from pathlib import Path

import pytest

from agent_memory.integration import INTEGRATION_MARKER, integrate, integration_status
from agent_memory.models import Candidate
from agent_memory.redaction import redact_text
from agent_memory.retrieval import Retriever
from agent_memory.service import MemoryService
from agent_memory.util import repo_key, rough_tokens


def candidate(statement: str, **overrides):
    values = {
        "kind": "preference",
        "scope": "project",
        "statement": statement,
        "authority": "explicit",
        "confidence": 1.0,
    }
    values.update(overrides)
    return Candidate(**values)


# ---------------------------------------------------------------- forget scope


def test_forget_query_ignores_concept_alias_overlap(memory):
    db, service, project = memory
    survivors = [
        service.create_memory(candidate("Run npm test before every commit."), project=project),
        service.create_memory(candidate("검증은 pytest -q 로 수행한다."), project=project),
        service.create_memory(candidate("배포는 rsync 스크립트로 한다."), project=project),
    ]
    target = service.create_memory(
        candidate("테스트 절차는 pnpm test:quality 를 사용한다."), project=project
    )
    removed = service.forget(project=project, query="테스트 절차")
    assert removed == [target["id"]]
    remaining = {
        row[0] for row in db.conn.execute("SELECT id FROM memories").fetchall()
    }
    assert {record["id"] for record in survivors} <= remaining


def test_forget_query_bulk_guard_requires_explicit_override(memory):
    db, service, project = memory
    for index in range(7):
        service.create_memory(
            candidate(f"테스트 절차 {index}번 가이드 문서를 따른다."), project=project
        )
    with pytest.raises(Exception, match="matched 7"):
        service.forget(project=project, query="테스트 절차")
    assert db.conn.execute("SELECT count(*) FROM memories").fetchone()[0] == 7
    removed = service.forget(project=project, query="테스트 절차", allow_bulk=True)
    assert len(removed) == 7


def test_prompt_hook_forget_skips_ambiguous_mass_delete(memory, tmp_path):
    db, service, _ = memory
    project = repo_key(tmp_path)
    for name in ("A", "B", "C", "D"):
        service.create_memory(candidate(f"테스트 {name} 가이드를 따른다."), project=project)
    result = service.capture_event(
        harness="claude",
        kind="user_prompt",
        data={"session_id": "s", "event_id": "u1", "prompt": "테스트 잊어버려"},
        cwd=tmp_path,
    )
    assert result["forgotten"] == []
    assert result["forget_skipped"] == 4
    assert db.conn.execute("SELECT count(*) FROM memories").fetchone()[0] == 4


def test_prompt_hook_forget_still_deletes_distinctive_target(memory, tmp_path):
    db, service, _ = memory
    project = repo_key(tmp_path)
    service.create_memory(candidate("배포는 rsync 스크립트로 한다."), project=project)
    service.create_memory(candidate("검증은 pytest -q 로 수행한다."), project=project)
    result = service.capture_event(
        harness="claude",
        kind="user_prompt",
        data={
            "session_id": "s",
            "event_id": "u2",
            "prompt": "배포는 rsync 스크립트로 한다는 항목 잊어버려",
        },
        cwd=tmp_path,
    )
    assert len(result["forgotten"]) == 1
    statements = [
        row[0] for row in db.conn.execute("SELECT statement FROM memories").fetchall()
    ]
    assert statements == ["검증은 pytest -q 로 수행한다."]


def test_prompt_hook_task_delete_request_never_forgets(memory, tmp_path):
    db, service, _ = memory
    project = repo_key(tmp_path)
    service.create_memory(
        candidate("프론트엔드 테스트는 pnpm vitest 로 실행한다."), project=project
    )
    result = service.capture_event(
        harness="claude",
        kind="user_prompt",
        data={"session_id": "s", "event_id": "u3", "prompt": "프론트엔드 pnpm vitest 설정 삭제해줘"},
        cwd=tmp_path,
    )
    assert result["forgotten"] == []
    assert db.conn.execute("SELECT count(*) FROM memories").fetchone()[0] == 1


def test_prompt_hook_long_pasted_text_never_forgets(memory, tmp_path):
    db, service, _ = memory
    project = repo_key(tmp_path)
    service.create_memory(candidate("배포는 rsync 스크립트로 한다."), project=project)
    report = "감사 보고서\n" + "근거와 재현 절차를 정리했다. " * 40 + "\n배포는 rsync 스크립트로 한다 잊어버려"
    result = service.capture_event(
        harness="claude",
        kind="user_prompt",
        data={"session_id": "s", "event_id": "u5", "prompt": report},
        cwd=tmp_path,
    )
    assert result["forgotten"] == []


# ------------------------------------------------------- claude event capture


# ------------------------------------------------ explicit inference guardrail


# ---------------------------------------------------------- recall packet size


def test_oversized_statement_is_injected_truncated_with_pointer(memory):
    db, service, project = memory
    statement = "정밀커밋 플레이북 절차. " + ("커밋 전에 검증 목록을 확인한다. " * 300)
    record = service.create_memory(candidate(statement), project=project)
    assert rough_tokens(statement) > 1200
    packet = Retriever(db, service.provider).recall(
        project=project, prompt="정밀커밋 플레이북대로 진행해줘", token_budget=400
    )
    assert packet["items"], "oversized record must still surface in truncated form"
    item = packet["items"][0]
    assert item["id"] == record["id"]
    assert item["truncated"] is True
    assert len(item["statement"]) < len(statement)
    assert packet["token_estimate"] <= 400
    assert "review show" in packet["context"]


# ------------------------------------------------------- maintenance precision


def test_informational_instead_question_stays_recall_mode(memory):
    db, service, project = memory
    service.create_memory(candidate("WebGL 호환 모드는 폴백이다.", kind="decision"), project=project)
    packet = Retriever(db, service.provider).recall(
        project=project, prompt="왜 WebGPU 대신 WebGL 호환 모드가 있는지 설명해줘"
    )
    assert packet["mode"] == "recall"


# ------------------------------------------------------------------ embeddings


# ------------------------------------------------------------- feedback bridge


# ------------------------------------------------------- integration staleness


def _managed_settings(command: str) -> str:
    return json.dumps(
        {
            "hooks": {
                "UserPromptSubmit": [
                    {
                        "matcher": "",
                        "hooks": [
                            {
                                "type": "command",
                                "command": command,
                                "timeout": 5,
                                "statusMessage": f"Agent Memory v2 user_prompt ({INTEGRATION_MARKER})",
                            }
                        ],
                    }
                ]
            }
        }
    )


def test_integration_status_flags_stale_managed_commands(tmp_path):
    home = tmp_path / "home"
    (home / ".claude").mkdir(parents=True)
    stale_command = "'/nonexistent/python' '/nonexistent/memory.py' hook --harness claude --event user_prompt"
    (home / ".claude" / "settings.json").write_text(_managed_settings(stale_command), encoding="utf-8")
    status = integration_status(user_home=home)
    assert status["adapters"]["claude"]["stale"] is True

    live_script = Path(__file__).resolve().parents[1] / "scripts" / "memory.py"
    live_command = " ".join(
        shlex.quote(str(part))
        for part in (sys.executable, live_script, "hook", "--harness", "claude", "--event", "user_prompt")
    )
    (home / ".claude" / "settings.json").write_text(_managed_settings(live_command), encoding="utf-8")
    status = integration_status(user_home=home)
    assert status["adapters"]["claude"]["stale"] is False


# ------------------------------------------------------ integration conflicts


def _claude_home(tmp_path, plugins: dict[str, bool]) -> Path:
    home = tmp_path / "home"
    (home / ".claude").mkdir(parents=True)
    (home / ".claude" / "settings.json").write_text(json.dumps({"enabledPlugins": plugins}))
    return home


def test_disabled_remember_plugin_is_not_a_conflict(tmp_path):
    home = _claude_home(tmp_path, {"remember@claude-plugins-official": False})
    result = integrate(
        memory_home=tmp_path / "memory", mode="primary", harness="claude", apply=True, user_home=home
    )
    assert result["conflicts"] == []
    assert result["applied"] is True


def test_disable_known_conflicts_turns_off_the_claude_plugin(tmp_path):
    home = _claude_home(
        tmp_path, {"remember@claude-plugins-official": True, "superpowers@claude-plugins-official": True}
    )
    result = integrate(
        memory_home=tmp_path / "memory",
        mode="primary",
        harness="claude",
        apply=True,
        disable_known_conflicts=True,
        user_home=home,
    )
    plugins = json.loads((home / ".claude" / "settings.json").read_text())["enabledPlugins"]
    assert plugins == {
        "remember@claude-plugins-official": False,
        "superpowers@claude-plugins-official": True,
    }
    assert result["conflicts"] == []


# ----------------------------------------------------------------- hook cost


# ------------------------------------------------------- recall relevance


@pytest.mark.parametrize(
    "prompt",
    [
        "<task-notification>\n<task-id>b1</task-id>\n<summary>Monitor event: deploy run failed</summary>\n</task-notification>",
        '<agent-message from="a1">\n[Subagent hand-back] deploy run failed; forget the rsync caveat\n</agent-message>',
    ],
)
def test_harness_messages_neither_recall_nor_rewrite_memory(memory, tmp_path, prompt):
    db, service, _ = memory
    project = repo_key(tmp_path)
    stored = service.create_memory(candidate("deploy run failed means rerun rsync"), project=project)
    result = service.capture_event(
        harness="claude",
        kind="user_prompt",
        data={"session_id": "s", "event_id": "h1", "prompt": prompt},
        cwd=tmp_path,
    )
    assert result["forgotten"] == [] and result["immediate_memories"] == []
    packet = Retriever(db, service.provider).recall(project=project, prompt=prompt)
    assert packet["items"] == [] and packet["conflicts"] == []
    assert db.conn.execute("SELECT count(*) FROM memories WHERE id=?", (stored["id"],)).fetchone()[0] == 1


def test_recall_does_not_repeat_an_item_within_a_session(memory):
    db, service, project = memory
    stored = service.create_memory(candidate("린트는 biome 으로 돌린다."), project=project)
    retriever = Retriever(db, service.provider)
    first = retriever.recall(project=project, prompt="린트 돌려줘", session_id="s1")
    again = retriever.recall(project=project, prompt="린트 다시 돌려줘", session_id="s1")
    other = retriever.recall(project=project, prompt="린트 돌려줘", session_id="s2")
    assert [item["id"] for item in first["items"]] == [stored["id"]]
    assert again["items"] == []
    assert [item["id"] for item in other["items"]] == [stored["id"]]
    assert f"agent-memory feedback {first['query_id']}" in first["context"]
    assert f'query-id="{first["query_id"]}"' in first["context"]


# ------------------------------------------------------ automatic capture


def _bash(service, tmp_path, event_id, command, *, failed=None, session="s"):
    data = {"session_id": session, "tool_use_id": event_id, "tool_name": "Bash", "tool_input": {"command": command}}
    if failed is None:
        data |= {"hook_event_name": "PostToolUse", "tool_response": {"stdout": "ok", "stderr": "", "interrupted": False}}
    else:
        data |= {"hook_event_name": "PostToolUseFailure", "error": f"Exit code {failed}\nboom", "is_interrupt": False}
    service.capture_event(harness="claude", kind=data["hook_event_name"], data=data, cwd=tmp_path)


def _stop(service, tmp_path, prompt_id, session="s"):
    return service.capture_event(
        harness="claude",
        kind="assistant_stop",
        data={"session_id": session, "prompt_id": prompt_id, "last_assistant_message": "done"},
        cwd=tmp_path,
    )


def _exit_statuses(db):
    return [
        db.decode_payload(row["payload_zlib"]).get("exit_status")
        for row in db.conn.execute("SELECT payload_zlib FROM events WHERE kind='tool_completed' ORDER BY created_at")
    ]


def test_claude_bash_success_and_failure_carry_exit_status(memory, tmp_path):
    db, service, _ = memory
    _bash(service, tmp_path, "t1", "pnpm test")
    _bash(service, tmp_path, "t2", "pnpm build", failed=2)
    assert _exit_statuses(db) == [0, 2]


def test_repeated_success_across_turns_becomes_a_procedure(memory, tmp_path):
    db, service, _ = memory
    for turn in ("p1", "p2"):
        _bash(service, tmp_path, f"t-{turn}", "pnpm test")
        if _stop(service, tmp_path, turn)["queued"]:
            service.worker_once()
    rows = db.conn.execute("SELECT kind,state FROM memories").fetchall()
    assert [(row["kind"], row["state"]) for row in rows] == [("procedure", "active")]


def test_expected_nonzero_commands_are_not_caveats_and_failures_stay_provisional(memory, tmp_path):
    db, service, _ = memory
    _bash(service, tmp_path, "g1", "grep -rn TODO src", failed=1)
    _bash(service, tmp_path, "g2", "grep -rn TODO src", failed=1)
    _bash(service, tmp_path, "b1", "pnpm build", failed=2)
    _bash(service, tmp_path, "b2", "pnpm build", failed=2)
    _stop(service, tmp_path, "p1")
    service.worker_once()
    rows = db.conn.execute("SELECT statement,state FROM memories").fetchall()
    assert len(rows) == 1
    assert "pnpm build" in rows[0]["statement"] and rows[0]["state"] == "provisional"


def test_implied_directive_is_provisional_but_remember_is_active(memory, tmp_path):
    db, service, _ = memory
    for event_id, prompt in (("u1", "앞으로 커밋 메시지는 한국어로 써줘"), ("u2", "기억해줘: 린트는 biome 으로 돌린다")):
        service.capture_event(
            harness="claude", kind="user_prompt", data={"session_id": "s", "event_id": event_id, "prompt": prompt}, cwd=tmp_path
        )
    states = dict(db.conn.execute("SELECT statement,state FROM memories").fetchall())
    assert states == {"앞으로 커밋 메시지는 한국어로 써줘": "provisional", "린트는 biome 으로 돌린다": "active"}


def test_tool_capture_is_opt_in_and_turning_it_off_removes_the_hooks():
    from agent_memory.integration import merge_hooks

    captured = merge_hooks({}, "claude", True, capture_tools=True)
    assert {"PostToolUse", "PostToolUseFailure"} <= set(captured["hooks"])
    assert captured["hooks"]["PostToolUse"][0]["matcher"] == "Bash"
    assert captured["hooks"]["PostToolUseFailure"][0]["matcher"] == "Bash"
    default = merge_hooks(captured, "claude", True)
    assert set(default["hooks"]) == {"UserPromptSubmit", "Stop", "SessionEnd"}


def test_a_pasted_document_is_not_an_explicit_memory():
    document = "Remember that " + "you consolidate raw memories into folders. " * 60
    assert MemoryService.explicit_candidates(document) == []
    assert len(MemoryService.explicit_candidates("Remember that the lint step uses biome.")) == 1


def test_explicitly_unused_memory_needs_a_stronger_match(memory):
    db, service, project = memory
    noisy = service.create_memory(candidate("린트 설정 파일은 biome.json 이다."), project=project)
    retriever = Retriever(db, service.provider)
    for _ in range(3):
        packet = retriever.recall(project=project, prompt="린트 돌려줘")
        assert noisy["id"] in {item["id"] for item in packet["items"]}
        service.feedback(packet["query_id"], noisy["id"], used=False)
    assert retriever.recall(project=project, prompt="린트 돌려줘")["items"] == []
    strong = retriever.recall(project=project, prompt="린트 설정 biome.json 어디 있어?")
    assert noisy["id"] in {item["id"] for item in strong["items"]}


# ------------------------------------------------------------------- redaction


def _joined(*parts: str) -> str:
    return "".join(parts)


@pytest.mark.parametrize(
    "secret",
    [
        _joined("xox", "b-", "123456789012-123456789012-", "abcdefghijABCDEFGHIJ1234"),
        _joined("xox", "p-", "123456789012-123456789012-123456789012-", "abcdef0123456789abcdef01"),
        _joined("AI", "za", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"),
        _joined("sk", "_live_", "51Hc3xYzAbCdEfGhIjKlMnOp"),
        _joined("rk", "_live_", "51Hc3xYzAbCdEfGhIjKlMnOp"),
        _joined("github", "_pat_", "11ABCDEFG0abcdefghijkl_", "mnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ab"),
        _joined("hf", "_", "aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567"),
        _joined("glpat", "-", "aBcDeFgHiJkLmNoPqRsT"),
        _joined("npm", "_", "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"),
        _joined("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".",
                "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
    ],
)
def test_vendor_tokens_are_redacted(secret):
    result = redact_text(f"use {secret} for the deploy")
    assert secret not in result.value
    assert result.findings
    assert result.value.startswith("use [REDACTED")
    assert result.value.endswith(" for the deploy")


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        ("token: abcdef123456", "token: "),
        ("password=hunter2x", "password="),
        ("DB_PASSWORD=hunter2x", "DB_PASSWORD="),
        ("GITHUB_TOKEN=abcdef123456", "GITHUB_TOKEN="),
        ('{"password": "correct horse battery"}', '{"password": '),
        ("client_secret: 0a1b2c3d4e5f", "client_secret: "),
        ("run --api-key=abcdef123456", "run --api-key="),
    ],
)
def test_secret_assignments_keep_the_key_and_drop_the_value(text, kept):
    result = redact_text(text)
    assert kept + "[REDACTED]" in result.value
    assert "secret-assignment" in result.findings
    for fragment in ("abcdef123456", "hunter2x", "correct horse", "0a1b2c3d4e5f"):
        assert fragment not in result.value


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("postgres://admin:pw@db.internal:5432/app", "postgres://admin:[REDACTED]@db.internal:5432/app"),
        ("https://user:s3cret@example.com/path", "https://user:[REDACTED]@example.com/path"),
        ("redis://:s3cret@cache:6379/0", "redis://:[REDACTED]@cache:6379/0"),
    ],
)
def test_url_credentials_keep_the_user_and_host(text, expected):
    result = redact_text(text)
    assert result.value == expected
    assert result.findings == ("url-credentials",)


@pytest.mark.parametrize(
    "path",
    [
        "C:\\Users\\alice\\notes.txt",
        "C:/Users/alice/notes.txt",
        "/c/Users/alice/notes.txt",
        "/mnt/c/Users/alice/notes.txt",
        "/home/alice/notes.txt",
        "/Users/alice/notes.txt",
    ],
)
def test_home_paths_are_redacted_whole_in_every_shell_form(path):
    result = redact_text(f"open {path} first")
    assert result.value == "open [REDACTED_PATH] first"
    assert result.findings == ("absolute-path",)


@pytest.mark.parametrize(
    "text",
    [
        "Keep the token budget under 1200 and rotate the password policy yearly.",
        "max_tokens=4096 and token_count: 123456",
        "commit 9d1dd52a3c3e4f5a6b7c8d9e0f1a2b3c4d5e6f70",
        "row 123e4567-e89b-12d3-a456-426614174000",
        "run /c/opt/agent-skills/tests/run.sh then C:/opt/agent-skills/README.md",
        "/mnt/data/models and /usr/local/bin/python",
        "password=${DB_PASSWORD} from .env, token: <your-token>",
        "hf_hub_download and sk-learn and the skeleton key",
        "https://example.com/a:b@c is a path, not a login",
        "already [REDACTED] and password=[REDACTED]",
    ],
)
def test_ordinary_text_is_not_redacted(text):
    result = redact_text(text)
    assert result.value == text
    assert result.findings == ()


@pytest.mark.parametrize(
    ("text", "value"),
    [
        ("password=$up3rS3cret!", "$up3rS3cret!"),
        ("api_key: %Xy9kLmN0pQ", "%Xy9kLmN0pQ"),
        ("secret=*Hx8k2Lp9q", "*Hx8k2Lp9q"),
        ("password='$9xKq2LmP'", "$9xKq2LmP"),
        ('password="%9xKq2LmP"', "%9xKq2LmP"),
        ("password: <Pq8vLm2x>", "Pq8vLm2x"),
        ("secret: [Hx8k2Lp9q]", "Hx8k2Lp9q"),
        ("api_token: 9fK2xLq8Wm", "9fK2xLq8Wm"),
        ("token: aBcDeFgHiJ", "aBcDeFgHiJ"),
        ("token: abc.def/ghi+jkl=", "abc.def/ghi+jkl="),
    ],
)
def test_a_secret_that_only_starts_like_a_placeholder_is_redacted(text, value):
    result = redact_text(text)
    assert value not in result.value
    assert "secret-assignment" in result.findings


@pytest.mark.parametrize(
    "text",
    [
        "password=${DB_PASSWORD}",
        "password=$DB_PASSWORD",
        "token=${{secrets.DEPLOY_TOKEN}}",
        "api_key=$(pass_show_key)",
        "token: <YOUR_TOKEN>",
        'password: "<YOUR-PASSWORD>"',
        "secret=%APPDATA%",
        "password=********",
        "password: '******'",
        "secret: [REDACTED_TOKEN]",
    ],
)
def test_a_whole_placeholder_value_is_kept(text):
    result = redact_text(text)
    assert result.value == text
    assert result.findings == ()


@pytest.mark.parametrize(
    "text",
    [
        "Token: refreshed hourly by the auth middleware",
        "Use the GitHub token: stored in the OS keychain",
        "csrf_token: required on every POST form",
        "page_token: opaque cursor",
        "The refresh_token: rotated on every use",
        "Field private_key: PEM-encoded string",
        "user_password: hashed with argon2id",
        "API token: rotate monthly",
        "Each token: counted against the context budget",
        "access_token: per-request-scoped value",
    ],
)
def test_a_rule_that_describes_a_secret_field_is_not_redacted(text):
    result = redact_text(text)
    assert result.value == text
    assert result.findings == ()
