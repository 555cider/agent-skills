from __future__ import annotations

import argparse
import json
import sys
from dataclasses import replace
from pathlib import Path, PurePosixPath
from typing import Iterable

from . import __version__, advice, crossworktree
from .loose import FileIndex
from .model import (
    GATE_SECTIONS,
    REQUIRED_SECTIONS,
    Diagnostic,
    Plan,
    PlanGraphError,
    make_plan,
    plan_path,
    replace_title,
    unfilled_sections,
)
from .routing import build_context, build_status, build_tree, is_unexpanded, readiness
from .store import (
    Store,
    active_children,
    apply_plan_set,
    assert_new_id,
    dependents_of,
    descendants,
    discover_root,
    git_worktree_paths,
    load_store,
    prunable_done,
    relink_children,
    validate_plan_set,
)


def _common_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--root", type=Path, help="repository root (default: Git toplevel)")
    parser.add_argument("--json", action="store_true", help="emit one JSON result object")
    return parser


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="plan-graph.py",
        description="Route and maintain repository-local persistent plan context.",
    )
    parser.add_argument(
        "--version", action="version", version=f"plan-graph {__version__}"
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    common = _common_parser()

    context = subparsers.add_parser("context", parents=[common], help="build a compact decision pack")
    context.add_argument("--plan", action="append", default=[], help="explicit seed plan ID")
    context.add_argument("--path", action="append", default=[], help="repository path to route")
    context.add_argument("--query", default="", help="natural-language routing query")
    context.add_argument(
        "--worktree",
        action="store_true",
        help="include this worktree's changed paths with explicit selectors",
    )
    context.add_argument(
        "--no-other-worktrees",
        action="store_true",
        help="skip reading the other worktrees (the default selection then holds only uncommitted paths)",
    )

    overlap = subparsers.add_parser(
        "overlap",
        parents=[common],
        help="find other worktrees changing, or planning, the same files",
    )
    overlap.add_argument(
        "--path",
        action="append",
        default=[],
        help="repository path to check (default: this worktree's changes since its base)",
    )

    status = subparsers.add_parser(
        "status", parents=[common], help="show ready, unexpanded, waiting, and retained plans"
    )
    status.add_argument(
        "--no-other-worktrees",
        action="store_true",
        help="skip reading the other worktrees (no plan is held back as in progress elsewhere)",
    )

    tree = subparsers.add_parser(
        "tree", parents=[common], help="show plans as a parent/child tree"
    )
    tree.add_argument("id", nargs="?", help="show only this plan's subtree")

    why = subparsers.add_parser(
        "why", parents=[common], help="explain every signal about one plan"
    )
    why.add_argument("id")

    doctor = subparsers.add_parser(
        "doctor", parents=[common], help="validate the store and find nested stores"
    )
    doctor.add_argument(
        "--stale-after",
        type=int,
        default=advice.STALE_AFTER_DEFAULT,
        help="scope commits since the plan last changed before it counts as stale",
    )
    doctor.add_argument(
        "--structural-only",
        action="store_true",
        help="skip git- and filesystem-backed advisory checks",
    )

    create = subparsers.add_parser("create", parents=[common], help="create a plan template")
    create.add_argument("id")
    create.add_argument("--title", required=True)
    create.add_argument("--parent", help="the plan this one is a piece of")
    _add_fresh_metadata_args(create)
    _add_dry_run(create)

    update = subparsers.add_parser("update", parents=[common], help="update plan metadata or title")
    update.add_argument("id")
    update.add_argument("--title")
    for flag in ("require", "replace", "scope", "tag"):
        update.add_argument(f"--add-{flag}", action="append", default=[])
        update.add_argument(f"--remove-{flag}", action="append", default=[])
    parent_group = update.add_mutually_exclusive_group()
    parent_group.add_argument("--parent", help="move the plan under this parent")
    parent_group.add_argument(
        "--clear-parent", action="store_true", help="make the plan top-level"
    )
    _add_dry_run(update)

    rename = subparsers.add_parser("rename", parents=[common], help="rename an ID and its references")
    rename.add_argument("old")
    rename.add_argument("new")
    rename.add_argument("--title")
    _add_dry_run(rename)

    replace_cmd = subparsers.add_parser(
        "replace", parents=[common], help="replace one plan with a fresh independent plan"
    )
    replace_cmd.add_argument("old")
    replace_cmd.add_argument("new")
    replace_cmd.add_argument("--title", required=True)
    replace_cmd.add_argument(
        "--subtree",
        action="store_true",
        help="also delete every descendant of OLD; NEW starts with no children",
    )
    _add_fresh_metadata_args(replace_cmd)
    _add_dry_run(replace_cmd)

    close_cmd = subparsers.add_parser(
        "close", parents=[common], help="mark a plan done and prune the closed tree"
    )
    close_cmd.add_argument("id")
    close_cmd.add_argument(
        "--force",
        action="store_true",
        help="abandon without completing; refuses active dependents and preserves recovery copies",
    )
    _add_dry_run(close_cmd)

    for name, help_text in (
        ("reopen", "mark a retained done plan active again"),
        ("drop", "delete an unneeded plan and prune orphaned done plans"),
    ):
        command = subparsers.add_parser(name, parents=[common], help=help_text)
        command.add_argument("id")
        _add_dry_run(command)

    gc = subparsers.add_parser("gc", parents=[common], help="prune done plans not needed by active plans")
    _add_dry_run(gc)
    return parser


def _add_fresh_metadata_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--scope", action="append", default=[])
    parser.add_argument("--tag", action="append", default=[])
    parser.add_argument("--require", action="append", default=[])


def _add_dry_run(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--dry-run", action="store_true", help="show changes without writing")


def _diagnostic_text(item: Diagnostic) -> str:
    subject = f" [{item.plan}]" if item.plan else ""
    location = f" ({item.path})" if item.path else ""
    return f"{item.severity.upper()} {item.code}{subject}: {item.message}{location}"


def _emit(
    *,
    ok: bool,
    command: str,
    root: Path | None,
    data: dict[str, object] | None = None,
    diagnostics: Iterable[Diagnostic] = (),
    changes: Iterable[dict[str, object]] = (),
    json_mode: bool,
) -> int:
    diagnostic_list = list(diagnostics)
    change_list = list(changes)
    payload = {
        "ok": ok,
        "command": command,
        "root": str(root) if root is not None else None,
        "data": data or {},
        "diagnostics": [item.as_dict() for item in diagnostic_list],
        "changes": change_list,
    }
    if json_mode:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        for item in diagnostic_list:
            print(_diagnostic_text(item), file=sys.stderr if item.severity == "error" else sys.stdout)
        if ok:
            if command == "context":
                _print_context(data or {})
            elif command == "status":
                _print_status(data or {})
            elif command == "tree":
                _print_tree(data or {})
            elif command == "why":
                _print_why(data or {})
            elif command == "overlap":
                _print_overlap(data or {})
            elif command == "doctor":
                counts = (data or {}).get("counts", {})
                print(f"OK plan store ({counts.get('plans', 0)} plans)")
            else:
                prefix = "DRY-RUN" if (data or {}).get("dry_run") else "OK"
                print(f"{prefix} {command}")
                for change in change_list:
                    target = change.get("plan") or change.get("from") or ""
                    detail = f" -> {change['to']}" if "to" in change else ""
                    print(f"  {change['action']}: {target}{detail}")
                unblocked = (data or {}).get("unblocked") or []
                if unblocked:
                    pending = set((data or {}).get("unblocked_unexpanded") or [])
                    print(
                        "  unblocked: "
                        + ", ".join(f"{p} (unexpanded)" if p in pending else p for p in unblocked)
                    )
                    if pending:
                        print("  unexpanded: " + UNEXPANDED_HINT)
                if (data or {}).get("retained"):
                    print("  retained: still required by active plans")
                if (data or {}).get("recovery_directory"):
                    print("  recovery: " + str(data["recovery_directory"]))
        elif not diagnostic_list:
            print(f"ERROR {command} failed", file=sys.stderr)
    return 0 if ok else 1


def _print_context(data: dict[str, object]) -> None:
    selected = data.get("selected", [])
    required = data.get("required", [])
    affected = data.get("affected", [])
    overlapping = data.get("overlapping", [])
    print("Plan Context")
    print("  Selected: " + (", ".join(selected) if selected else "none"))
    if data.get("ancestors"):
        print("  Ancestors: " + " -> ".join(data["ancestors"]))
    print("  Required: " + (", ".join(required) if required else "none"))
    print("  Affected: " + (", ".join(affected) if affected else "none"))
    if data.get("pieces"):
        more = data.get("pieces_truncated") or 0
        print("  Pieces: " + ", ".join(data["pieces"]) + (f" … +{more} more" if more else ""))
    if overlapping:
        print("  Overlapping: " + ", ".join(overlapping))
    read_order = data.get("read_order", [])
    if read_order:
        print("  Read order: " + " -> ".join(read_order))
    for item in data.get("decision_pack", []):
        print(f"\n[{item['role']}] {item['id']} — {item['title']}")
        if item.get("status_line"):
            print("Status: " + str(item["status_line"]))
        if item.get("matched_by"):
            print("Matched: " + "; ".join(item["matched_by"]))
        staleness_line = _staleness_text(item.get("staleness") or {})
        if staleness_line:
            print(staleness_line)
        for lineage in item.get("lineage", []):
            print(f"Replaced: {lineage['replaced']} (recover: {lineage['recover']})")
        if "outcome" in item:
            print("Outcome:\n" + str(item.get("outcome", "")))
            print("Decisions:\n" + str(item.get("decisions", "")))
            print("Acceptance:\n" + str(item.get("acceptance", "")))
    others = data.get("other_worktrees", [])
    if others:
        print("\nOther worktrees touching these paths (read their plans before editing shared files):")
        _print_overlap_entries(others)
    near_misses = data.get("near_misses", [])
    if near_misses and not selected:
        print("\nNear misses (read these before creating a new plan):")
        for item in near_misses:
            print(f"  - {item['id']} (score {item['score']})")
    candidates = data.get("candidates", [])
    if candidates:
        print("\nNo plan matched; active candidates:")
        for item in candidates:
            state = str(item["readiness"]) + (", unexpanded" if item.get("unexpanded") else "")
            state += ", implemented" if item.get("implemented") else ""
            print(f"  - {item['id']} ({state}): {item['title']}")
    elif not selected:
        print("\nNo active plans matched.")


def _print_overlap_entries(entries: list[dict[str, object]]) -> None:
    for entry in entries:
        label = entry.get("branch") or "detached"
        tag = " (main)" if entry.get("main") else ""
        print(f"  {label}{tag}  {entry['path']}")
        files = entry.get("shared_files") or []
        if files:
            sample = ", ".join(files[:5]) + (f" (+{len(files) - 5} more)" if len(files) > 5 else "")
            print(f"    shared files: {sample}")
        for plan in entry.get("plans") or []:
            status = f" [{plan['status_line']}]" if plan.get("status_line") else ""
            print(f"    plan {plan['path']}: {plan['title']}{status}")
            print("      matches: " + ", ".join(plan["matched"]))


def _print_overlap(data: dict[str, object]) -> None:
    here = data.get("here") or {}
    if not data.get("available"):
        print("Worktree overlap: unavailable (" + "; ".join(data.get("warnings", [])) + ")")
        return
    changed = here.get("changed") or []
    base = here.get("base") or "?"
    print(f"Worktree overlap for {here.get('branch') or 'detached'} ({len(changed)} changed since {base})")
    others = data.get("worktrees") or []
    overlaps = data.get("overlaps") or []
    if overlaps:
        _print_overlap_entries(overlaps)
    else:
        print(f"  none of {len(others)} other worktree(s) changes or plans these paths")
    quiet = [item for item in others if item["path"] not in {entry["path"] for entry in overlaps}]
    for item in quiet:
        if item.get("changed"):
            print(f"  · {item.get('branch') or 'detached'}: {item['changed']} changed in {item['area']}")
    for line in data.get("warnings", []):
        print(f"  (incomplete) {line}")


def _staleness_text(staleness: dict[str, object]) -> str:
    """One line for a pack item whose scope moved on; nothing when fresh or unknown."""
    state = staleness.get("state")
    if state not in {"aging", "stale"}:
        return ""
    churn = staleness.get("commits_since_plan_update")
    anchor = str(staleness.get("anchor") or "")[:12]
    detail = f"{churn} scope commit(s) since the plan last changed"
    if anchor:
        detail += f"; read `git diff {anchor}..HEAD` over its scope"
    return f"Staleness: {state} ({detail})"


def _print_why(data: dict[str, object]) -> None:
    plan = data.get("plan", {})
    print(f"{plan.get('id')} — {plan.get('title')} [{data.get('readiness')}]")
    blockers = data.get("blockers", [])
    if blockers:
        print("  blockers: " + ", ".join(blockers))
    if data.get("parent"):
        line = " -> ".join(data.get("ancestors") or [data["parent"]])
        print(f"  parent: {data['parent']} (ancestors: {line})")
    children = data.get("children", {})
    for kind in ("active", "done"):
        if children.get(kind):
            print(f"  {kind} children: " + ", ".join(children[kind]))
    if data.get("unexpanded"):
        print("  unexpanded: no children and Implementation is TBD")
    if data.get("implemented"):
        print(f"  implemented: {IMPLEMENTED_HINT}")
    dependents = data.get("dependents", {})
    for kind in ("active", "done"):
        if dependents.get(kind):
            print(f"  {kind} dependents: " + ", ".join(dependents[kind]))
    staleness = data.get("staleness", {})
    churn = staleness.get("commits_since_plan_update")
    detail = f" ({churn} scope commit(s) since last plan update)" if churn else ""
    print(f"  staleness: {staleness.get('state')}{detail}")
    for overlap in data.get("overlaps", []):
        print(f"  overlaps {overlap['plan']}: " + ", ".join(overlap["shared_files"]))
    for lineage in data.get("lineage", []):
        print(f"  replaced {lineage['replaced']} (recover: {lineage['recover']})")
    if data.get("prunable"):
        print("  prunable: not required by any active plan; gc will remove it")
    unfilled = data.get("unfilled_sections", [])
    if unfilled:
        print("  unfilled sections: " + ", ".join(unfilled))


UNEXPANDED_HINT = "write Implementation or add children before starting"
IMPLEMENTED_HINT = "Completion is written; verify what it leaves open, then close"
ELSEWHERE_HINT = "another worktree changed the plan file since its base; continue there"
STATUS_HINTS = {
    "unexpanded": UNEXPANDED_HINT,
    "implemented": IMPLEMENTED_HINT,
    "in_progress_elsewhere": ELSEWHERE_HINT,
}
STATUS_LIST_LIMIT = 4


def _short_list(ids: list[str]) -> str:
    if len(ids) <= STATUS_LIST_LIMIT:
        return ",".join(ids)
    return ",".join(ids[:STATUS_LIST_LIMIT]) + f",+{len(ids) - STATUS_LIST_LIMIT} more"


def _print_status(data: dict[str, object]) -> None:
    print("Plan Status")
    groups = (
        ("ready", "Ready"),
        ("in_progress_elsewhere", "In progress elsewhere"),
        ("implemented", "Implemented"),
        ("unexpanded", "Unexpanded"),
        ("waiting", "Waiting"),
        ("retained_done", "Retained done"),
    )
    for key, label in groups:
        items = data.get(key, [])
        if key in ("unexpanded", "implemented", "in_progress_elsewhere"):
            if not items:
                continue
            label += f" ({STATUS_HINTS[key]})"
        print(f"\n{label}:")
        if not items:
            print("  none")
        for item in items:
            suffix = f"; blockers={_short_list(item['blockers'])}" if item.get("blockers") else ""
            if item.get("active_children"):
                suffix += f"; active children={len(item['active_children'])}"
            if key in ("waiting", "in_progress_elsewhere") and item.get("unexpanded"):
                suffix += "; unexpanded"
            if item.get("kind") == "loose":
                line = str(item.get("status_line") or "")
                line = line if len(line) <= 80 else line[:79] + "…"
                suffix += f" (loose: {line})" if line else " (loose)"
            print(f"  - {item['id']}: {item['title']}{suffix}")
            if item.get("scope_changed_elsewhere"):
                print("      scope files changed in another worktree:")
            for other in item.get("worktrees") or item.get("scope_changed_elsewhere") or []:
                print(
                    f"      {other.get('branch') or 'detached'}  {other['path']}"
                    f" ({', '.join(other['matched'])})"
                )
    path = data.get("critical_path", [])
    if path:
        print("\nCritical path: " + " -> ".join(path))


def _print_tree(data: dict[str, object]) -> None:
    top = data.get("top")
    print(f"Plan Tree: {top}" if top else "Plan Tree")
    if data.get("ancestors"):
        print("  under: " + " -> ".join(data["ancestors"]))
    nodes = data.get("nodes", [])
    if not nodes:
        print("  none")
    heading_printed = False
    for node in nodes:
        if node.get("detached") and not heading_printed:
            print("\nDetached (parent missing or on a parent cycle):")
            heading_printed = True
        state = node["status"] if node["status"] == "done" else node["readiness"]
        marks = [state]
        if node.get("unexpanded"):
            marks.append("unexpanded")
        if node.get("implemented"):
            marks.append("implemented")
        if node.get("detached"):
            marks.append(f"{node['detached']}: {node.get('parent')}")
        indent = "  " * (int(node["depth"]) + 1)
        print(f"{indent}- {node['id']}: {node['title']} [{', '.join(marks)}]")


def _error_diagnostic(exc: Exception) -> Diagnostic:
    if isinstance(exc, PlanGraphError):
        return Diagnostic("error", exc.code, str(exc))
    return Diagnostic("error", "io_error", str(exc))


def _load_valid(root: Path) -> Store:
    store = load_store(root)
    if store.errors:
        raise PlanGraphError(store.errors[0].message, code=store.errors[0].code)
    return store


def _cwd_prefix(root: Path) -> PurePosixPath | None:
    """The working directory relative to `root`, or None when it lies outside."""
    try:
        relative = Path.cwd().resolve().relative_to(root.resolve())
    except (OSError, ValueError):
        return None
    return PurePosixPath(relative.as_posix())


def _normalize_paths(root: Path, values: Iterable[str]) -> list[str]:
    """Repository-relative routing paths; directories keep a trailing `/`.

    A relative path is read from the working directory when that lies inside the
    root (run from anywhere), and from the root otherwise (`--root` from outside).
    """
    normalized: list[str] = []
    prefix = _cwd_prefix(root)
    root_resolved = root.resolve()
    for value in values:
        slashed = value.replace("\\", "/")
        is_dir_hint = slashed.endswith("/")
        candidate = Path(value)
        if not candidate.is_absolute():
            pure = PurePosixPath(slashed)
            joined = (prefix / pure) if prefix is not None else pure
            parts: list[str] = []
            for part in joined.parts:
                if part == "..":
                    if not parts:
                        raise PlanGraphError(
                            f"routing path escapes repository root: {value}", code="path_escape"
                        )
                    parts.pop()
                elif part != ".":
                    parts.append(part)
            candidate = root_resolved.joinpath(*parts)
        try:
            relative = candidate.resolve(strict=False).relative_to(root_resolved)
        except ValueError as exc:
            raise PlanGraphError(f"routing path is outside repository root: {value}", code="path_escape") from exc
        path = relative.as_posix()
        if not path or path == ".":
            continue
        if is_dir_hint or candidate.is_dir():
            path += "/"
        if path not in normalized:
            normalized.append(path)
    return normalized


def _apply_list_changes(
    current: tuple[str, ...], additions: Iterable[str], removals: Iterable[str]
) -> tuple[str, ...]:
    remove_set = set(removals)
    values = [value for value in current if value not in remove_set]
    for value in additions:
        if value not in values:
            values.append(value)
    return tuple(values)


def _validated_title(value: str) -> str:
    title = value.strip()
    if not title or "\n" in title or "\r" in title:
        raise PlanGraphError("title must be one non-empty line", code="invalid_title")
    return title


def _active_dependents(plans: dict[str, Plan], target: str) -> list[str]:
    return dependents_of(plans, {target})


def _remove_plans(
    plans: dict[str, Plan], removed: set[str], new_parent: str | None
) -> tuple[dict[str, Plan], list[dict[str, object]]]:
    """`plans` without `removed`, their remaining children moved to `new_parent`, pruned.

    Children move before pruning, so a done child nobody needs is pruned and one still
    required keeps a live parent.
    """
    after = {plan_id: plan for plan_id, plan in plans.items() if plan_id not in removed}
    moved = relink_children(after, removed, new_parent)
    pruned = sorted(prunable_done(after))
    for plan_id in pruned:
        after.pop(plan_id)
    changes: list[dict[str, object]] = [
        {"action": "relink", "plan": plan_id} for plan_id in moved if plan_id in after
    ]
    changes.extend({"action": "prune", "plan": plan_id} for plan_id in pruned)
    return after, changes


def _refuse_active_children(plans: dict[str, Plan], target: str, verb: str, hint: str) -> None:
    """A plan with active pieces below it cannot be finished, abandoned, or removed alone."""
    active = active_children(plans, target)
    if active:
        raise PlanGraphError(
            f"cannot {verb} {target}; active children: {', '.join(active)}. {hint}",
            code="active_children",
        )


def _existing_parent(store: Store, parent: str) -> None:
    if parent not in store.plans:
        raise PlanGraphError(f"unknown parent plan: {parent}", code="unknown_plan")


def _finish_mutation(
    *,
    command: str,
    root: Path,
    before: dict[str, Plan],
    after: dict[str, Plan],
    changes: list[dict[str, object]],
    dry_run: bool,
    json_mode: bool,
    data: dict[str, object] | None = None,
    extra_diagnostics: Iterable[Diagnostic] = (),
) -> int:
    checked = validate_plan_set(after)
    errors = [item for item in checked if item.severity == "error"]
    if errors:
        return _emit(
            ok=False,
            command=command,
            root=root,
            diagnostics=errors,
            changes=changes,
            json_mode=json_mode,
        )
    recovery = None
    if not dry_run:
        recovery = apply_plan_set(root, before, after)
    diagnostics = [
        *extra_diagnostics,
        *(item for item in checked if item.severity == "warning"),
    ]
    return _emit(
        ok=True,
        command=command,
        root=root,
        data={"dry_run": dry_run, **(data or {}),
              **({"recovery_directory": str(recovery)} if recovery else {})},
        diagnostics=diagnostics,
        changes=changes,
        json_mode=json_mode,
    )


def _safe_worktree_paths(root: Path) -> list[str]:
    try:
        return git_worktree_paths(root)
    except PlanGraphError:
        return []


def _handle_context(args: argparse.Namespace, root: Path, store: Store) -> int:
    unknown = sorted(set(args.plan) - set(store.plans))
    if unknown:
        raise PlanGraphError("unknown plan IDs: " + ", ".join(unknown), code="unknown_plan")
    selectors_given = bool(args.plan or args.path or args.query.strip())
    paths = _normalize_paths(root, args.path)
    dirty = _safe_worktree_paths(root)
    files = advice.repo_files(root)
    worktree_warnings: list[Diagnostic] = []
    collected = None if args.no_other_worktrees else _collect_worktrees(root, worktree_warnings)
    if args.worktree or not selectors_given:
        # Committed-since-base files come from the same snapshot, so a worktree whose
        # work is already committed still routes to its plans.
        committed = crossworktree.here_files(root, collected) if collected else []
        paths = list(dict.fromkeys([*paths, *dirty, *committed]))
    others = (
        _other_worktrees(root, paths, files, collected, worktree_warnings)
        if collected and paths else None
    )
    data = build_context(
        root,
        store.plans,
        explicit_plans=args.plan,
        paths=paths,
        query=args.query,
        index=advice.file_index(store.plans, files) if files is not None else None,
    )
    pack_ids = {item["id"] for item in data["decision_pack"]}
    stale_map = advice.staleness(
        root,
        {plan_id: store.plans[plan_id] for plan_id in pack_ids},
        dirty_paths=dirty,
    )
    for item in data["decision_pack"]:
        item["staleness"] = stale_map[item["id"]]
    data["other_worktrees"] = (others or {}).get("overlaps", []) if paths else []
    # Outside a git worktree there are no other worktrees to miss, so `available: false`
    # stays silent; once they are listed, every gap in reading them is reported.
    if others and others.get("available"):
        worktree_warnings.extend(_worktree_warning(str(item)) for item in others.get("warnings", []))
    return _emit(
        ok=True,
        command="context",
        root=root,
        data=data,
        diagnostics=[*store.warnings, *worktree_warnings],
        json_mode=args.json,
    )


def _handle_status(args: argparse.Namespace, root: Path, store: Store) -> int:
    data = build_status(root, store.plans)
    worktree_warnings: list[Diagnostic] = []
    held: dict[str, list[dict[str, object]]] = {}
    collected = None if args.no_other_worktrees else _collect_worktrees(root, worktree_warnings)
    if collected:
        candidates = [item["id"] for key in ("ready", "unexpanded") for item in data[key]]
        try:
            held = crossworktree.in_progress_elsewhere(root, store.plans, candidates, collected)
        except Exception as exc:  # noqa: BLE001 - advisory read of other worktrees
            worktree_warnings.append(_worktree_warning(f"other worktrees not compared ({exc})"))
        if crossworktree.here_known(root, collected):
            worktree_warnings.extend(_worktree_warning(str(item)) for item in collected[1])
    elsewhere: list[dict[str, object]] = []
    for key in ("ready", "unexpanded"):
        kept = []
        for item in data[key]:
            others = held.get(item["id"], [])
            if any(other["plan_changed"] for other in others):
                elsewhere.append({**item, "role": "in_progress_elsewhere", "worktrees": others})
            elif others:
                kept.append({**item, "scope_changed_elsewhere": others})
            else:
                kept.append(item)
        data[key] = kept
    data["in_progress_elsewhere"] = elsewhere
    return _emit(
        ok=True,
        command="status",
        root=root,
        data=data,
        diagnostics=[*store.warnings, *worktree_warnings],
        json_mode=args.json,
    )


def _worktree_warning(message: str) -> Diagnostic:
    return Diagnostic("warning", "other_worktrees_incomplete", message)


def _collect_worktrees(root: Path, warnings: list[Diagnostic]):
    """Advisory: never fails the command that asked; a failure becomes a warning."""
    try:
        return crossworktree.collect(root)
    except Exception as exc:  # noqa: BLE001 - advisory read of other worktrees
        warnings.append(_worktree_warning(f"other worktrees not read ({exc})"))
        return None


def _other_worktrees(
    root: Path,
    selectors: list[str] | None,
    files: list[str] | None,
    collected,
    warnings: list[Diagnostic],
) -> dict[str, object] | None:
    """Advisory: never fails the command that asked; a failure becomes a warning."""
    try:
        return crossworktree.report(
            root, selectors, index=FileIndex.build(files), collected=collected
        )
    except Exception as exc:  # noqa: BLE001 - advisory read of other directories
        warnings.append(_worktree_warning(f"other worktrees not compared ({exc})"))
        return None


def _assert_new_id(
    root: Path, store: Store, plan_id: str, directories: tuple[PurePosixPath, ...]
) -> list[Diagnostic]:
    """`assert_new_id`, plus the plan files of other worktrees that Git history cannot see."""
    warnings = assert_new_id(root, store.plans, plan_id, directories)
    taken = crossworktree.id_taken_elsewhere(root, plan_id, directories)
    if taken:
        where = "; ".join(
            f"{item['file']} on {item['branch'] or 'a detached HEAD'} at {item['path']}"
            for item in taken
        )
        raise PlanGraphError(
            f"plan ID is already used in another worktree: {plan_id} ({where});"
            " continue that plan there or pick another ID",
            code="id_reused",
        )
    return warnings


def _handle_create(args: argparse.Namespace, root: Path, store: Store) -> int:
    id_warnings = _assert_new_id(root, store, args.id, (store.dirs.write, *store.dirs.read))
    if not store.dirs.configured and store.dirs.foreign():
        id_warnings.append(
            Diagnostic(
                "warning",
                "foreign_plan_dir",
                "this repository already keeps plans in "
                + ", ".join(item.as_posix() for item in store.dirs.foreign())
                + f"; writing to {store.dirs.write.as_posix()}. To write there instead,"
                " run `git config plan-graph.dir <dir>`",
                args.id,
            )
        )
    title = _validated_title(args.title)
    unknown = sorted(set(args.require) - set(store.plans))
    if unknown:
        raise PlanGraphError("unknown required plans: " + ", ".join(unknown), code="unknown_plan")
    if args.parent is not None:
        _existing_parent(store, args.parent)
    plan = make_plan(
        root=root,
        plan_id=args.id,
        title=title,
        requires=args.require,
        scope=args.scope,
        tags=args.tag,
        directory=store.dirs.write,
        parent=args.parent,
    )
    after = {**store.plans, args.id: plan}
    return _finish_mutation(
        command="create",
        root=root,
        before=store.plans,
        after=after,
        changes=[{"action": "create", "plan": args.id, "path": plan.path.relative_to(root).as_posix()}],
        dry_run=args.dry_run,
        json_mode=args.json,
        extra_diagnostics=id_warnings,
    )


def _require_plan(store: Store, plan_id: str) -> Plan:
    try:
        return store.plans[plan_id]
    except KeyError as exc:
        raise PlanGraphError(f"unknown plan ID: {plan_id}", code="unknown_plan") from exc


def _require_graph_plan(store: Store, plan_id: str) -> Plan:
    """A plan the CLI may rewrite; documents under another convention are read-only."""
    plan = _require_plan(store, plan_id)
    if plan.is_loose:
        raise PlanGraphError(
            f"{plan_id} ({plan.path.relative_to(store.root).as_posix()}) has no plan-graph"
            " frontmatter; edit it by hand under that directory's convention",
            code="loose_plan",
        )
    return plan


def _handle_update(args: argparse.Namespace, root: Path, store: Store) -> int:
    plan = _require_graph_plan(store, args.id)
    updated = plan
    if args.title is not None:
        updated = replace_title(updated, _validated_title(args.title))
    mappings = (
        ("requires", args.add_require, args.remove_require),
        ("replaces", args.add_replace, args.remove_replace),
        ("scope", args.add_scope, args.remove_scope),
        ("tags", args.add_tag, args.remove_tag),
    )
    for field, additions, removals in mappings:
        updated = replace(
            updated,
            **{field: _apply_list_changes(getattr(updated, field), additions, removals)},
        )
    if args.parent is not None:
        _existing_parent(store, args.parent)
        updated = replace(updated, parent=args.parent)
    elif args.clear_parent:
        updated = replace(updated, parent=None)
    if updated == plan:
        raise PlanGraphError("update contains no effective changes", code="no_changes")
    after = {**store.plans, args.id: updated}
    return _finish_mutation(
        command="update",
        root=root,
        before=store.plans,
        after=after,
        changes=[{"action": "update", "plan": args.id}],
        dry_run=args.dry_run,
        json_mode=args.json,
    )


def _handle_rename(args: argparse.Namespace, root: Path, store: Store) -> int:
    original = _require_graph_plan(store, args.old)
    directory = PurePosixPath(original.path.parent.relative_to(root).as_posix())
    id_warnings = _assert_new_id(root, store, args.new, (directory, *store.dirs.read))
    renamed = replace(original, id=args.new, path=plan_path(root, args.new, directory))
    if args.title is not None:
        renamed = replace_title(renamed, _validated_title(args.title))
    after = {plan_id: plan for plan_id, plan in store.plans.items() if plan_id != args.old}
    after[args.new] = renamed
    if renamed.parent == args.old:
        renamed = replace(renamed, parent=args.new)  # a self-parent stays a cycle
        after[args.new] = renamed
    relinked: list[str] = []
    for plan_id, plan in list(after.items()):
        relinked_plan = plan
        if args.old in plan.requires:
            relinked_plan = replace(
                relinked_plan,
                requires=tuple(args.new if base == args.old else base for base in plan.requires),
            )
        if plan.parent == args.old:
            relinked_plan = replace(relinked_plan, parent=args.new)
        if relinked_plan != plan:
            after[plan_id] = relinked_plan
            if plan_id != args.new:
                relinked.append(plan_id)
    changes: list[dict[str, object]] = [
        {"action": "rename", "from": args.old, "to": args.new}
    ]
    changes.extend({"action": "relink", "plan": plan_id} for plan_id in sorted(relinked))
    return _finish_mutation(
        command="rename",
        root=root,
        before=store.plans,
        after=after,
        changes=changes,
        dry_run=args.dry_run,
        json_mode=args.json,
        extra_diagnostics=id_warnings,
    )


def _handle_replace(args: argparse.Namespace, root: Path, store: Store) -> int:
    old_plan = _require_graph_plan(store, args.old)
    # The replacement takes the replaced plan's place, so its lineage points at the
    # directory where the old file's history is.
    directory = PurePosixPath(old_plan.path.parent.relative_to(root).as_posix())
    title = _validated_title(args.title)
    removed = {args.old}
    if args.subtree:
        removed |= descendants(store.plans, args.old)
    else:
        _refuse_active_children(
            store.plans,
            args.old,
            "replace",
            "Use --subtree to replace the plan together with everything under it.",
        )
    dependents = dependents_of(store.plans, removed)
    if dependents:
        target = f"the subtree of {args.old}" if args.subtree else args.old
        raise PlanGraphError(
            f"cannot replace {target}; active dependents require review: {', '.join(dependents)}",
            code="active_dependents",
        )
    id_warnings = _assert_new_id(root, store, args.new, (directory, *store.dirs.read))
    unknown = sorted(set(args.require) - (set(store.plans) - removed))
    if unknown:
        raise PlanGraphError("unknown required plans: " + ", ".join(unknown), code="unknown_plan")
    # The replacement takes the old plan's place in the tree.
    replacement = make_plan(
        root=root,
        plan_id=args.new,
        title=title,
        requires=args.require,
        replaces=[args.old],
        scope=args.scope,
        tags=args.tag,
        directory=directory,
        parent=old_plan.parent,
    )
    # Done children left under OLD (without --subtree) move to its replacement.
    after, tail = _remove_plans({**store.plans, args.new: replacement}, removed, args.new)
    changes: list[dict[str, object]] = [
        {"action": "replace", "from": args.old, "to": args.new}
    ]
    changes.extend(
        {"action": "drop", "plan": plan_id} for plan_id in sorted(removed - {args.old})
    )
    changes.extend(tail)
    return _finish_mutation(
        command="replace",
        root=root,
        before=store.plans,
        after=after,
        changes=changes,
        dry_run=args.dry_run,
        json_mode=args.json,
        extra_diagnostics=id_warnings,
    )


def _handle_reopen(args: argparse.Namespace, root: Path, store: Store) -> int:
    plan = _require_graph_plan(store, args.id)
    if plan.status == "active":
        raise PlanGraphError(f"{args.id} is already active", code="no_changes")
    after = {**store.plans, args.id: replace(plan, status="active")}
    return _finish_mutation(
        command="reopen",
        root=root,
        before=store.plans,
        after=after,
        changes=[{"action": "reopen", "plan": args.id}],
        dry_run=args.dry_run,
        json_mode=args.json,
    )


def _handle_close(args: argparse.Namespace, root: Path, store: Store) -> int:
    plan = _require_graph_plan(store, args.id)
    if plan.status == "done":
        raise PlanGraphError(
            f"{args.id} is already done; it is retained for its active dependents",
            code="no_changes",
        )
    _refuse_active_children(
        store.plans,
        args.id,
        "abandon" if args.force else "close",
        "Close or drop them first, or replace the plan with --subtree.",
    )
    if args.force:
        dependents = _active_dependents(store.plans, args.id)
        if dependents:
            raise PlanGraphError(
                f"cannot abandon {args.id}; active dependents: {', '.join(dependents)}."
                " Revise their prerequisites explicitly before abandoning this work.",
                code="active_dependents",
            )
        after, tail = _remove_plans(store.plans, {args.id}, plan.parent)
        return _finish_mutation(
            command="close", root=root, before=store.plans, after=after,
            changes=[{"action": "abandon", "plan": args.id}, *tail],
            dry_run=args.dry_run, json_mode=args.json,
            data={"abandoned": True, "unblocked": [], "unblocked_unexpanded": [], "retained": False},
            extra_diagnostics=[Diagnostic("warning", "forced_close", "abandoned without completing", args.id)],
        )
    extra: list[Diagnostic] = []
    gate_unfilled = unfilled_sections(plan, GATE_SECTIONS)
    if gate_unfilled:
        listed = ", ".join(gate_unfilled)
        raise PlanGraphError(
            f"cannot close {args.id}; unfilled sections: {listed}."
            " Fill them with the real outcome, or use --force to abandon the plan.",
            code="unverified_completion",
        )
    note_unfilled = unfilled_sections(
        plan, [s for s in REQUIRED_SECTIONS if s not in GATE_SECTIONS]
    )
    if note_unfilled:
        extra.append(
            Diagnostic(
                "warning",
                "tbd_sections",
                "sections left TBD: " + ", ".join(note_unfilled),
                args.id,
            )
        )
    after = {**store.plans, args.id: replace(plan, status="done")}
    pruned = sorted(prunable_done(after))
    for plan_id in pruned:
        after.pop(plan_id)
    unblocked = sorted(
        plan_id
        for plan_id, item in after.items()
        if item.status == "active"
        and readiness(store.plans, plan_id) == "waiting"
        and readiness(after, plan_id) == "ready"
    )
    # Unblocked but never written: not ready to start until it is expanded.
    unblocked_unexpanded = [plan_id for plan_id in unblocked if is_unexpanded(after, plan_id)]
    changes: list[dict[str, object]] = [{"action": "close", "plan": args.id}]
    changes.extend({"action": "prune", "plan": plan_id} for plan_id in pruned)
    return _finish_mutation(
        command="close",
        root=root,
        before=store.plans,
        after=after,
        changes=changes,
        dry_run=args.dry_run,
        json_mode=args.json,
        data={
            "unblocked": unblocked,
            "unblocked_unexpanded": unblocked_unexpanded,
            "retained": args.id in after,
        },
        extra_diagnostics=extra,
    )


def _handle_drop(args: argparse.Namespace, root: Path, store: Store) -> int:
    plan = _require_graph_plan(store, args.id)
    _refuse_active_children(
        store.plans,
        args.id,
        "drop",
        "Drop or move them first, or replace the plan with --subtree.",
    )
    dependents = _active_dependents(store.plans, args.id)
    if dependents:
        raise PlanGraphError(
            f"cannot drop {args.id}; active dependents: {', '.join(dependents)}",
            code="active_dependents",
        )
    # Done children still needed move up to the dropped plan's parent.
    after, tail = _remove_plans(store.plans, {args.id}, plan.parent)
    changes: list[dict[str, object]] = [{"action": "drop", "plan": args.id}, *tail]
    return _finish_mutation(
        command="drop",
        root=root,
        before=store.plans,
        after=after,
        changes=changes,
        dry_run=args.dry_run,
        json_mode=args.json,
    )


def _handle_gc(args: argparse.Namespace, root: Path, store: Store) -> int:
    pruned = sorted(prunable_done(store.plans))
    after = {plan_id: plan for plan_id, plan in store.plans.items() if plan_id not in pruned}
    return _finish_mutation(
        command="gc",
        root=root,
        before=store.plans,
        after=after,
        changes=[{"action": "prune", "plan": plan_id} for plan_id in pruned],
        dry_run=args.dry_run,
        json_mode=args.json,
    )


def run(args: argparse.Namespace) -> int:
    root = discover_root(args.root)
    if args.command == "doctor":
        store = load_store(root, deep=True)
        advisory: list[Diagnostic] = []
        if not args.structural_only:
            files = advice.repo_files(root)
            index = advice.file_index(store.plans, files) if files is not None else {}
            if files is not None:
                advisory.extend(advice.scope_overlaps(store.plans, index))
            advisory.extend(advice.near_duplicates(store.plans, index))
            # A done plan is history: nobody acts on it, so its churn is not a warning.
            # A loose document is a dated record whose scope is inferred from its prose,
            # so its churn is not a warning either. context and why still report the
            # staleness of any item when it is read.
            report = advice.staleness(
                root,
                {
                    plan_id: plan
                    for plan_id, plan in store.plans.items()
                    if plan.status == "active" and not plan.is_loose
                },
                dirty_paths=_safe_worktree_paths(root),
                stale_after=args.stale_after,
            )
            advisory.extend(advice.stale_warnings(report))
        return _emit(
            ok=not store.errors,
            command="doctor",
            root=root,
            data={
                "counts": {
                    "plans": len(store.plans),
                    "active": sum(plan.status == "active" for plan in store.plans.values()),
                    "done": sum(plan.status == "done" for plan in store.plans.values()),
                    "loose": sum(plan.is_loose for plan in store.plans.values()),
                },
                "dirs": [item.as_posix() for item in store.dirs.read],
            },
            diagnostics=[*store.diagnostics, *advisory],
            json_mode=args.json,
        )

    if args.command == "tree":
        # A view, so it renders a broken store too: a missing parent or a parent
        # cycle shows up as a detached branch next to the store's own errors.
        store = load_store(root)
        if args.id is not None:
            _require_plan(store, args.id)
        return _emit(
            ok=True,
            command="tree",
            root=root,
            data=build_tree(store.plans, args.id),
            diagnostics=store.diagnostics,
            json_mode=args.json,
        )

    if args.command == "overlap":
        selectors = _normalize_paths(root, args.path) if args.path else None
        data = crossworktree.report(root, selectors, index=FileIndex.build(advice.repo_files(root)))
        return _emit(
            ok=True,
            command="overlap",
            root=root,
            data=data,
            json_mode=args.json,
        )

    store = _load_valid(root)
    if args.command == "context":
        return _handle_context(args, root, store)
    if args.command == "why":
        _require_plan(store, args.id)
        files = advice.repo_files(root)
        stale = advice.staleness(
            root,
            {args.id: store.plans[args.id]},
            dirty_paths=_safe_worktree_paths(root),
        )
        data = advice.explain_plan(
            root,
            store.plans,
            args.id,
            index=advice.file_index(store.plans, files) if files is not None else None,
            staleness_report=stale,
        )
        return _emit(
            ok=True,
            command="why",
            root=root,
            data=data,
            diagnostics=store.warnings,
            json_mode=args.json,
        )
    if args.command == "status":
        return _handle_status(args, root, store)
    handlers = {
        "create": _handle_create,
        "update": _handle_update,
        "rename": _handle_rename,
        "replace": _handle_replace,
        "reopen": _handle_reopen,
        "close": _handle_close,
        "drop": _handle_drop,
        "gc": _handle_gc,
    }
    return handlers[args.command](args, root, store)


def _force_utf8_streams() -> None:
    """Emit UTF-8 no matter what the console codepage is.

    Python picks the *locale* encoding for a redirected stdout on Windows — cp949 on a
    Korean install, cp1252 on a Western one. Plan titles, tags and queries are routinely
    non-ASCII, so the JSON this tool exists to be piped into arrives as mojibake, or the
    reader dies decoding it. Worse, `subprocess.run(..., encoding="utf-8")` swallows that
    decode error in its reader thread and hands back `stdout=None`, which reads as "the
    command produced nothing" rather than "the bytes were unreadable".
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8")
        except (ValueError, OSError):
            # A stream that cannot be reconfigured is one we did not open; leave it be.
            pass


def main(argv: list[str] | None = None) -> int:
    _force_utf8_streams()
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return run(args)
    except Exception as exc:
        return _emit(
            ok=False,
            command=args.command,
            root=args.root.absolute() if args.root else None,
            diagnostics=[_error_diagnostic(exc)],
            json_mode=args.json,
        )
