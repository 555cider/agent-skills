"""Plan documents under other conventions, and plans and changes in other worktrees."""

from __future__ import annotations

import contextlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / "scripts" / "plan-graph.py"
SHARED_COPY = SKILL.parent / "worktree-cycle" / "scripts" / "worktree_overlap.py"
sys.path.insert(0, str(SKILL / "scripts"))

from plan_graph import cli  # noqa: E402
from plan_graph.loose import classify, status_line  # noqa: E402

HUD = """# 뷰포트 HUD 개편

> **상태 (코드 대조 2026-11-16)**: 남은 것 2건: 토글 위치, 접힘 기억.

근거 코드: `apps/web/hud.tsx`, `apps/web/panel/`, `Toolbar.tsx`, `ui/menu.mjs:12`,
`apps/web/{hud.tsx,style.css}`, `missing/file.ts`, `pnpm test`.

## 실측

- `Gone.tsx` 는 없다.
"""

DONE = """# 끝난 정리

> **상태: 완료** (근거 — `apps/web/hud.tsx`, 확인 2026-11-16).
"""

YAML = """---
id: old-index
summary: v1 frontmatter
---
# 옛 계획

- 상태: 초안, 결정 전 착수 없음
"""


def write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode("utf-8"))
    return path


class CliCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="plan-graph-loose-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.root = self.base / "repo"
        self.root.mkdir()

    def run_cli(self, *args: str, expect: int = 0, cwd: Path | None = None) -> dict[str, object]:
        command = [sys.executable, str(SCRIPT), *args, "--json"]
        if cwd is None:
            command.extend(["--root", str(self.root)])
        result = subprocess.run(
            command, cwd=cwd or SKILL, capture_output=True, text=True, encoding="utf-8", timeout=60
        )
        self.assertEqual(
            result.returncode, expect, f"{command}\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}"
        )
        payload = json.loads(result.stdout)
        self.assertEqual(set(payload), {"ok", "command", "root", "data", "diagnostics", "changes"})
        return payload

    @staticmethod
    def git(cwd: Path, *args: str) -> str:
        result = subprocess.run(
            ["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True, encoding="utf-8"
        )
        return result.stdout

    @classmethod
    def init_repo_at(cls, root: Path) -> None:
        cls.git(root, "init", "-q", "-b", "main")
        cls.git(root, "config", "user.email", "test@example.com")
        cls.git(root, "config", "user.name", "Test")
        cls.git(root, "config", "commit.gpgsign", "false")

    def init_repo(self) -> None:
        self.init_repo_at(self.root)

    @staticmethod
    def codes(payload: dict[str, object]) -> list[str]:
        return [item["code"] for item in payload["diagnostics"]]


class LoosePlanTests(CliCase):
    def setUp(self) -> None:
        super().setUp()
        for path in (
            "apps/web/hud.tsx",
            "apps/web/style.css",
            "apps/web/panel/a.ts",
            "apps/web/widgets/Toolbar.tsx",
            "src/static/ui/menu.mjs",
        ):
            write(self.root / path, "x\n")
        plans = self.root / "docs" / "plans"
        write(plans / "2026-11-17-viewport-hud.md", HUD)
        write(plans / "2026-11-16-finished.md", DONE)
        write(plans / "2026-08-19-old-index.md", YAML)
        write(plans / "README.md", "# 규약\n\n상태 줄을 단다.\n")
        write(plans / "mockups" / "a.md", "# 목업\n")

    def test_status_lines_follow_the_documented_forms(self) -> None:
        cases = {
            "# T\n\n> **상태 (코드 대조 2026-11-16)**: 남은 것 5건: a\n": ("남은 것 5건: a", "active"),
            "# T\n\n> **상태: 완료** (근거 — x)\n": ("완료 (근거 — x)", "done"),
            "# T\n\n- 상태: 초안, 결정 전 착수 없음\n": ("초안, 결정 전 착수 없음", "active"),
            "# T\n\nStatus: done\n": ("done", "done"),
            "# T\n\n> **상태: 완료 — 남은 것 1건**\n": ("완료 — 남은 것 1건", "active"),
            "# T\n\n## 1. 지금 상태\n\n상태: 완료\n": ("", "active"),
            "# T\n\n상태: 완료됨\n": ("완료됨", "done"),
            "# T\n\nStatus: donezo\n": ("donezo", "active"),
            "# T\n\n```\n상태: 완료\n```\n": ("", "active"),
        }
        for text, (line, state) in cases.items():
            with self.subTest(text=text):
                self.assertEqual(status_line(text), line)
                self.assertEqual(classify(status_line(text)), state)

    def test_documents_without_frontmatter_are_read_with_a_warning(self) -> None:
        doctor = self.run_cli("doctor")
        self.assertEqual(doctor["data"]["counts"], {"plans": 3, "active": 2, "done": 1, "loose": 3})
        self.assertEqual(doctor["data"]["dirs"], [".agents/plans", "docs/plans"])
        self.assertEqual(self.codes(doctor), ["loose_plans"])
        self.assertEqual(doctor["diagnostics"][0]["path"], "docs/plans")

        why = self.run_cli("why", "2026-11-17-viewport-hud")
        plan = why["data"]["plan"]
        self.assertEqual(plan["kind"], "loose")
        self.assertEqual(plan["title"], "뷰포트 HUD 개편")
        self.assertEqual(plan["status"], "active")
        self.assertEqual(plan["status_line"], "남은 것 2건: 토글 위치, 접힘 기억.")
        self.assertEqual(
            plan["scope"],
            [
                "apps/web/hud.tsx",
                "apps/web/panel/**",
                "apps/web/widgets/Toolbar.tsx",
                "src/static/ui/menu.mjs",
                "apps/web/style.css",
            ],
        )
        old = self.run_cli("why", "2026-08-19-old-index")["data"]["plan"]
        self.assertEqual((old["kind"], old["title"], old["status_line"]), ("loose", "옛 계획", "초안, 결정 전 착수 없음"))

        context = self.run_cli("context", "--path", "apps/web/panel/a.ts")
        self.assertEqual(context["data"]["selected"], ["2026-11-17-viewport-hud"])
        self.assertEqual(context["data"]["decision_pack"][0]["kind"], "loose")

    def test_cli_never_rewrites_or_deletes_loose_documents(self) -> None:
        before = {path: path.read_bytes() for path in (self.root / "docs" / "plans").glob("*.md")}
        for args in (
            ("close", "2026-11-17-viewport-hud"),
            ("close", "2026-11-17-viewport-hud", "--force"),
            ("update", "2026-11-17-viewport-hud", "--add-tag", "hud"),
            ("rename", "2026-11-17-viewport-hud", "hud"),
            ("drop", "2026-11-16-finished"),
            ("reopen", "2026-11-16-finished"),
            ("replace", "2026-11-17-viewport-hud", "hud-v2", "--title", "HUD v2", "--tag", "hud"),
        ):
            with self.subTest(args=args):
                payload = self.run_cli(*args, expect=1)
                self.assertEqual(self.codes(payload), ["loose_plan"])
        gc = self.run_cli("gc")
        self.assertEqual(gc["changes"], [])
        after = {path: path.read_bytes() for path in (self.root / "docs" / "plans").glob("*.md")}
        self.assertEqual(before, after)

    def test_configured_directory_is_read_and_written(self) -> None:
        self.init_repo()
        self.git(self.root, "config", "plan-graph.dir", "docs/plans")
        write(self.root / ".agents" / "plans" / "ignored.md", "# 안 읽힘\n")
        payload = self.run_cli("create", "hud-toggle", "--title", "HUD toggle", "--tag", "hud")
        self.assertNotIn("foreign_plan_dir", self.codes(payload))
        created = self.root / "docs" / "plans" / "hud-toggle.md"
        self.assertTrue(created.read_text(encoding="utf-8").startswith("---\n{"))
        doctor = self.run_cli("doctor")
        self.assertEqual(doctor["data"]["dirs"], ["docs/plans"])
        self.assertEqual(doctor["data"]["counts"]["plans"], 4)
        self.assertEqual(doctor["data"]["counts"]["loose"], 3)
        self.fill_and_close(created, "hud-toggle")
        self.assertFalse(created.exists())
        self.assertTrue((self.root / "docs" / "plans" / "2026-11-16-finished.md").exists())

    def fill_and_close(self, path: Path, plan_id: str) -> None:
        content = path.read_text(encoding="utf-8")
        for section in ("Outcome", "Decisions", "Completion"):
            content = content.replace(f"## {section}\n\nTBD", f"## {section}\n\nRecorded.")
        path.write_text(content, encoding="utf-8")
        self.run_cli("close", plan_id)


class StoreToleranceTests(CliCase):
    def test_legacy_v1_store_is_skipped_with_a_warning(self) -> None:
        write(self.root / ".agents" / "plan" / "graph.yaml", "plans: []\n")
        self.run_cli("create", "core", "--title", "Core", "--tag", "core")
        for command in ("status", "doctor"):
            with self.subTest(command=command):
                payload = self.run_cli(command)
                legacy = [item for item in payload["diagnostics"] if item["code"] == "legacy_store"]
                self.assertEqual([item["severity"] for item in legacy], ["warning"])

    def test_frontmatter_in_agents_plans_is_optional_but_broken_json_is_an_error(self) -> None:
        write(self.root / ".agents" / "plans" / "notes.md", "# Notes\n\nStatus: draft\n")
        write(self.root / ".agents" / "plans" / "bad.md", "---\nnot json\n---\n# Bad\n")
        payload = self.run_cli("doctor", expect=1)
        self.assertEqual(sorted(self.codes(payload)), ["invalid_json", "loose_plans"])
        self.assertEqual(payload["data"]["counts"]["loose"], 1)


class OtherWorktreeTests(CliCase):
    """Main worktree on `main`, linked worktrees `a` and `b` beside the repository.

    Built once for the class; a test that changes it undoes the change in a cleanup.
    """

    @classmethod
    def setUpClass(cls) -> None:
        cls.temp = tempfile.TemporaryDirectory(prefix="plan-graph-worktrees-")
        cls.addClassCleanup(cls.temp.cleanup)
        cls.base = Path(cls.temp.name).resolve()
        cls.root = cls.base / "repo"
        cls.root.mkdir()
        cls.init_repo_at(cls.root)
        write(cls.root / ".gitignore", ".plans/\n")
        write(cls.root / "src" / "x.py", "x = 0\n")
        write(cls.root / "src" / "y.py", "y = 0\n")
        write(cls.root / "src" / "z.py", "z = 0\n")
        write(cls.root / "docs" / "plans" / "2026-11-01-shared.md", "# 공유\n\n`src/x.py`\n")
        cls.git(cls.root, "add", "-A")
        cls.git(cls.root, "commit", "-qm", "seed")
        cls.a = cls.base / "wt-a"
        cls.b = cls.base / "wt-b"
        cls.git(cls.root, "worktree", "add", "-q", "-b", "a", str(cls.a))
        cls.git(cls.root, "worktree", "add", "-q", "-b", "b", str(cls.b))
        cls.addClassCleanup(cls.remove_worktrees)
        write(cls.a / "src" / "x.py", "x = 1\n")
        cls.git(cls.a, "commit", "-qam", "a changes x")
        write(cls.a / "src" / "y.py", "y = 1\n")  # uncommitted
        write(cls.b / "src" / "x.py", "x = 2\n")
        cls.git(cls.b, "commit", "-qam", "b changes x")

    def setUp(self) -> None:
        pass

    @classmethod
    def remove_worktrees(cls) -> None:
        for path in (cls.a, cls.b):
            subprocess.run(["git", "-C", str(cls.root), "worktree", "remove", "--force", str(path)],
                           capture_output=True, check=False)

    def overlap_of(self, payload: dict[str, object], path: Path) -> dict[str, object] | None:
        for item in payload["data"]["overlaps"]:
            if Path(item["path"]).resolve() == path.resolve():
                return item
        return None

    def test_committed_and_uncommitted_changes_of_another_worktree_overlap(self) -> None:
        payload = self.run_cli("overlap", cwd=self.b)
        self.assertTrue(payload["data"]["available"])
        self.assertEqual(payload["data"]["here"]["changed"], ["src/x.py"])
        self.assertEqual(payload["data"]["here"]["base"], "main")
        found = self.overlap_of(payload, self.a)
        self.assertIsNotNone(found)
        self.assertEqual((found["branch"], found["shared_files"]), ("a", ["src/x.py"]))
        self.assertEqual(found["plans"], [])
        self.assertIsNone(self.overlap_of(payload, self.root))

        selected = self.run_cli("overlap", "--path", "src/y.py", cwd=self.b)
        self.assertEqual(self.overlap_of(selected, self.a)["shared_files"], ["src/y.py"])
        quiet = self.run_cli("overlap", "--path", "src/z.py", cwd=self.b)
        self.assertEqual(quiet["data"]["overlaps"], [])

    def test_ignored_plans_of_another_worktree_are_read_from_disk(self) -> None:
        self.addCleanup(shutil.rmtree, self.root / ".plans", ignore_errors=True)
        write(self.root / ".plans" / "2026-11-20-x-rework.md", "# x 다시 짜기\n\n- 상태: 진행 중\n\n`src/x.py`\n")
        write(self.root / ".plans" / "2026-11-02-finished.md", "# 끝\n\n상태: 완료\n\n`src/x.py`\n")
        payload = self.run_cli("overlap", cwd=self.b)
        main = self.overlap_of(payload, self.root)
        self.assertIsNotNone(main)
        self.assertTrue(main["main"])
        self.assertEqual(main["shared_files"], [])
        self.assertEqual(
            [(plan["path"], plan["status_line"], plan["matched"]) for plan in main["plans"]],
            [(".plans/2026-11-20-x-rework.md", "진행 중", ["src/x.py"])],
        )
        # The committed docs/plans document is identical here, so it is nobody's own.
        self.assertEqual(self.overlap_of(payload, self.a)["plans"], [])

    def test_editing_my_own_plan_does_not_make_siblings_own_it(self) -> None:
        self.addCleanup(self.git, self.b, "checkout", "--", "docs/plans/2026-11-01-shared.md")
        write(self.b / "docs" / "plans" / "2026-11-01-shared.md", "# 공유 (b 판)\n\n`src/x.py`\n")
        edited = self.run_cli("overlap", cwd=self.b)
        self.assertIsNone(self.overlap_of(edited, self.root))
        self.assertEqual(self.overlap_of(edited, self.a)["plans"], [])
        (self.b / "docs" / "plans" / "2026-11-01-shared.md").unlink()
        deleted = self.run_cli("overlap", cwd=self.b)
        self.assertIsNone(self.overlap_of(deleted, self.root))
        self.assertEqual(self.overlap_of(deleted, self.a)["plans"], [])

    def test_one_unreadable_plan_does_not_hide_other_worktrees(self) -> None:
        self.addCleanup(shutil.rmtree, self.a / ".agents", ignore_errors=True)
        write(
            self.a / ".agents" / "plans" / "weird.md",
            '---\n{"status": "active", "requires": [], "replaces": [], "scope": ["[unclosed"],'
            ' "tags": []}\n---\n# Weird\n',
        )
        payload = self.run_cli("overlap", cwd=self.b)
        self.assertEqual(self.overlap_of(payload, self.a)["shared_files"], ["src/x.py"])
        context = self.run_cli("context", cwd=self.b)
        self.assertIn("2026-11-01-shared", context["data"]["selected"])
        others = context["data"]["other_worktrees"]
        self.assertEqual([Path(item["path"]).resolve() for item in others], [self.a.resolve()])

    def test_context_reports_what_it_could_not_compare(self) -> None:
        self.git(self.root, "config", "branch.a.worktreeCycleBase", "gone")
        self.addCleanup(self.git, self.root, "config", "--unset", "branch.a.worktreeCycleBase")
        overlap = self.run_cli("overlap", cwd=self.b)
        self.assertTrue(any("cannot compare with base 'gone'" in item for item in overlap["data"]["warnings"]))
        context = self.run_cli("context", cwd=self.b)
        incomplete = [item for item in context["diagnostics"] if item["code"] == "other_worktrees_incomplete"]
        self.assertTrue(any("cannot compare with base 'gone'" in item["message"] for item in incomplete))

        output = io.StringIO()
        with mock.patch.object(cli.crossworktree, "collect", side_effect=RuntimeError("boom")), \
                contextlib.redirect_stdout(output):
            cli.main(["context", "--path", "src/x.py", "--root", str(self.b), "--json"])
        payload = json.loads(output.getvalue())
        self.assertTrue(payload["ok"])
        self.assertIn(
            ("other_worktrees_incomplete", "other worktrees not read (boom)"),
            [(item["code"], item["message"]) for item in payload["diagnostics"]],
        )

    def test_detached_main_worktree_is_incomplete_not_clean(self) -> None:
        self.git(self.root, "checkout", "-q", "--detach")
        self.addCleanup(self.git, self.root, "checkout", "-q", "main")
        payload = self.run_cli("overlap", "--path", "src/x.py", cwd=self.b)
        warned = [item for item in payload["data"]["warnings"] if "no base branch" in item]
        self.assertEqual(
            sorted(Path(item.split(": no base branch")[0]).resolve() for item in warned),
            sorted([self.a.resolve(), self.b.resolve()]),
        )
        if SHARED_COPY.exists():
            result = subprocess.run(
                [sys.executable, str(SHARED_COPY), "check", "--repo", str(self.root), "--branch", "b"],
                capture_output=True, text=True, encoding="utf-8", timeout=60, check=True,
            )
            self.assertIn("overlap check incomplete", result.stderr)

    def test_unignored_nested_worktree_is_not_a_change(self) -> None:
        nested = self.root / ".worktrees" / "c"
        self.git(self.root, "worktree", "add", "-q", "-b", "c", str(nested))
        self.addCleanup(lambda: subprocess.run(
            ["git", "-C", str(self.root), "worktree", "remove", "--force", str(nested)],
            capture_output=True, check=False,
        ))
        payload = self.run_cli("overlap", cwd=self.b)
        main = [item for item in payload["data"]["worktrees"] if item["main"]]
        self.assertEqual(main[0]["changed"], 0)

    @unittest.skipUnless(SHARED_COPY.exists(), "worktree-cycle is not installed beside plan-graph")
    def test_worktree_cycle_check_reaches_the_same_judgement(self) -> None:
        mine = self.run_cli("overlap", cwd=self.b)
        result = subprocess.run(
            [sys.executable, str(SHARED_COPY), "check", "--repo", str(self.root), "--branch", "b", "--json"],
            capture_output=True, text=True, encoding="utf-8", timeout=60, check=True,
        )
        theirs = json.loads(result.stdout)
        self.assertEqual(theirs["files"], mine["data"]["here"]["changed"])
        self.assertEqual(
            {(str(Path(item["path"]).resolve()), tuple(item["files"])) for item in theirs["overlaps"]},
            {
                (str(Path(item["path"]).resolve()), tuple(item["shared_files"]))
                for item in mine["data"]["overlaps"]
                if item["shared_files"]
            },
        )


class PlansAcrossWorktreesTests(CliCase):
    """Plans committed on `main`, then worktrees `a` and `b`; plan IDs and Ready seen from each."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.temp = tempfile.TemporaryDirectory(prefix="plan-graph-plans-across-")
        cls.addClassCleanup(cls.temp.cleanup)
        cls.base = Path(cls.temp.name).resolve()
        cls.root = cls.base / "repo"
        cls.root.mkdir()
        cls.init_repo_at(cls.root)
        for name in ("x", "y", "z"):
            write(cls.root / "src" / f"{name}.py", f"{name} = 0\n")
        plans = cls.root / ".agents" / "plans"
        for name, expanded in (("x", True), ("y", False), ("z", True)):
            subprocess.run(
                [sys.executable, str(SCRIPT), "create", f"{name}-work", "--title", f"{name} work",
                 "--scope", f"src/{name}.py", "--root", str(cls.root)],
                check=True, capture_output=True, timeout=60,
            )
            if expanded:
                path = plans / f"{name}-work.md"
                text = path.read_text(encoding="utf-8")
                path.write_bytes(
                    text.replace("## Implementation\n\nTBD", "## Implementation\n\nEdit it.").encode("utf-8")
                )
        cls.git(cls.root, "add", "-A")
        cls.git(cls.root, "commit", "-qm", "seed")
        cls.a = cls.base / "wt-a"
        cls.b = cls.base / "wt-b"
        cls.git(cls.root, "worktree", "add", "-q", "-b", "a", str(cls.a))
        cls.git(cls.root, "worktree", "add", "-q", "-b", "b", str(cls.b))
        cls.addClassCleanup(cls.remove_worktrees)
        write(cls.a / "src" / "x.py", "x = 1\n")
        cls.git(cls.a, "commit", "-qam", "a works on x")
        plan_y = cls.a / ".agents" / "plans" / "y-work.md"
        plan_y.write_bytes(re.sub(rb"(## Decisions\r?\n\r?\n)TBD", rb"\1One.", plan_y.read_bytes()))
        write(cls.b / "src" / "z.py", "z = 2\n")

    def setUp(self) -> None:
        pass

    @classmethod
    def remove_worktrees(cls) -> None:
        for path in (cls.a, cls.b):
            subprocess.run(["git", "-C", str(cls.root), "worktree", "remove", "--force", str(path)],
                           capture_output=True, check=False)

    @staticmethod
    def ids(items: list[dict[str, object]]) -> list[str]:
        return [item["id"] for item in items]

    def test_create_refuses_an_id_another_worktree_holds_uncommitted(self) -> None:
        self.run_cli("create", "new-topic", "--title", "New topic", "--tag", "topic", cwd=self.a)
        self.addCleanup((self.a / ".agents" / "plans" / "new-topic.md").unlink)
        for args in (
            ("create", "new-topic", "--title", "Same topic", "--tag", "topic"),
            ("rename", "z-work", "new-topic"),
        ):
            with self.subTest(args=args):
                refused = self.run_cli(*args, expect=1, cwd=self.b)
                [error] = refused["diagnostics"]
                self.assertEqual(error["code"], "id_reused")
                self.assertIn(".agents/plans/new-topic.md on a at ", error["message"])
                self.assertIn(str(self.a.resolve()).replace("\\", "/").lower(),
                              error["message"].replace("\\", "/").lower())
        self.assertFalse((self.b / ".agents" / "plans" / "new-topic.md").exists())
        self.assertEqual(self.git(self.b, "status", "--porcelain"), " M src/z.py\n")

    def test_status_holds_back_plans_another_worktree_is_on(self) -> None:
        mine = self.run_cli("status", cwd=self.b)["data"]
        self.assertEqual(self.ids(mine["ready"]), ["x-work", "z-work"])
        self.assertEqual(mine["unexpanded"], [])
        held = {item["id"]: item for item in mine["in_progress_elsewhere"]}
        self.assertEqual(sorted(held), ["y-work"])
        x_work = mine["ready"][0]
        self.assertEqual(
            [(other["branch"], other["matched"]) for other in x_work["scope_changed_elsewhere"]],
            [("a", ["src/x.py"])],
        )
        self.assertNotIn("scope_changed_elsewhere", mine["ready"][1])
        self.assertEqual(held["y-work"]["worktrees"][0]["matched"], [".agents/plans/y-work.md"])
        self.assertTrue(held["y-work"]["unexpanded"])
        self.assertEqual(Path(x_work["scope_changed_elsewhere"][0]["path"]).resolve(), self.a.resolve())

        main = self.run_cli("status", cwd=self.root)["data"]
        self.assertEqual(
            {item["id"]: [other["branch"] for other in item["scope_changed_elsewhere"]]
             for item in main["ready"]},
            {"x-work": ["a"], "z-work": ["b"]},
        )
        self.assertEqual(
            {item["id"]: [other["branch"] for other in item["worktrees"]]
             for item in main["in_progress_elsewhere"]},
            {"y-work": ["a"]},
        )

        skipped = self.run_cli("status", "--no-other-worktrees", cwd=self.b)["data"]
        self.assertEqual(self.ids(skipped["ready"]), ["x-work", "z-work"])
        self.assertEqual(self.ids(skipped["unexpanded"]), ["y-work"])
        self.assertEqual(skipped["in_progress_elsewhere"], [])

        text = subprocess.run(
            [sys.executable, str(SCRIPT), "status"], cwd=self.b,
            capture_output=True, text=True, encoding="utf-8", timeout=60, check=True,
        ).stdout
        self.assertIn("In progress elsewhere (", text)
        self.assertIn("  - y-work: y work; unexpanded\n      a  ", text)
        self.assertIn("  - x-work: x work\n      scope files changed in another worktree:\n      a  ", text)


if __name__ == "__main__":
    unittest.main()
