from __future__ import annotations

import json
import re
from dataclasses import dataclass, replace
from pathlib import Path, PurePosixPath
from typing import Iterable


PLAN_DIR = PurePosixPath(".agents/plans")
LEGACY_GRAPH = PurePosixPath(".agents/plan/graph.yaml")
ID_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
FRONTMATTER_RE = re.compile(
    r"\A---[ \t]*\r?\n(?P<json>.*?)\r?\n---[ \t]*(?:\r?\n|\Z)",
    re.DOTALL,
)
H1_RE = re.compile(r"^# (?P<title>\S.*)$", re.MULTILINE)
H2_RE = re.compile(r"^## (?P<title>[^\r\n]+)[ \t]*$", re.MULTILINE)
FENCE_RE = re.compile(r"^ {0,3}(?P<fence>`{3,}|~{3,})(?P<info>.*)$")
REQUIRED_SECTIONS = (
    "Outcome",
    "Evidence",
    "Decisions",
    "Implementation",
    "Acceptance",
    "Completion",
)
METADATA_KEYS = {"status", "requires", "replaces", "scope", "tags"}
# Optional keys: absent means the default, and a plan without them reads exactly as before.
OPTIONAL_METADATA_KEYS = {"parent"}
VALID_STATUSES = {"active", "done"}
TBD_MARKER = "TBD"
GATE_SECTIONS = ("Outcome", "Decisions", "Completion")


class PlanGraphError(Exception):
    """Expected domain or filesystem error surfaced by the CLI."""

    def __init__(self, message: str, *, code: str = "plan_graph_error") -> None:
        super().__init__(message)
        self.code = code


def _strict_json_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def _reject_json_constant(value: str) -> object:
    raise ValueError(f"non-standard JSON constant: {value}")


@dataclass(frozen=True)
class Diagnostic:
    severity: str
    code: str
    message: str
    plan: str | None = None
    path: str | None = None

    def as_dict(self) -> dict[str, str]:
        data = {
            "severity": self.severity,
            "code": self.code,
            "message": self.message,
        }
        if self.plan is not None:
            data["plan"] = self.plan
        if self.path is not None:
            data["path"] = self.path
        return data


@dataclass(frozen=True)
class Plan:
    id: str
    path: Path
    title: str
    status: str
    requires: tuple[str, ...]
    replaces: tuple[str, ...]
    scope: tuple[str, ...]
    tags: tuple[str, ...]
    body: str
    sections: dict[str, str]
    # "graph": JSON frontmatter, managed by the CLI. "loose": a plan document without it
    # (another planning convention), read for routing only and never rewritten.
    kind: str = "graph"
    status_line: str = ""
    # The plan this one is a piece of; None for a top-level plan.
    parent: str | None = None

    @property
    def is_loose(self) -> bool:
        return self.kind == "loose"

    def metadata(self) -> dict[str, object]:
        data: dict[str, object] = {"status": self.status}
        if self.parent is not None:
            data["parent"] = self.parent
        data.update(
            {
                "requires": list(self.requires),
                "replaces": list(self.replaces),
                "scope": list(self.scope),
                "tags": list(self.tags),
            }
        )
        return data

    def with_metadata(self, **updates: object) -> "Plan":
        return replace(self, **updates)

    def as_summary(self) -> dict[str, object]:
        summary: dict[str, object] = {
            "id": self.id,
            "path": self.path.as_posix(),
            "title": self.title,
            "status": self.status,
            "kind": self.kind,
            "parent": self.parent,
            "requires": list(self.requires),
            "replaces": list(self.replaces),
            "scope": list(self.scope),
            "tags": list(self.tags),
        }
        if self.is_loose:
            summary["status_line"] = self.status_line
        return summary


def plan_path(root: Path, plan_id: str, directory: PurePosixPath = PLAN_DIR) -> Path:
    return root / directory / f"{plan_id}.md"


def recover_command(root: Path, plan: Plan, old_id: str) -> str:
    """How to find a replaced plan: it lived beside its replacement."""
    directory = PurePosixPath(repo_relative(root, plan.path.parent))
    return f"git log --all -- {(directory / f'{old_id}.md').as_posix()}"


def has_graph_frontmatter(content: str) -> bool:
    """Whether `content` opens with plan-graph frontmatter, broken or not.

    Used outside `.agents/plans`, where a YAML or other tool's frontmatter is someone
    else's convention and must not be reported as a broken plan-graph plan. A JSON
    object holding all five keys is ours; so is a `{` block that no longer parses
    (a hand-edited CLI plan), so that it is reported instead of read as loose. A JSON
    object with other keys (`{"status": "draft", "owner": …}`) is another tool's.
    """
    match = FRONTMATTER_RE.match(content)
    if not match:
        return False
    text = match.group("json").strip()
    try:
        metadata = json.loads(text)
    except ValueError:
        return text.startswith("{")
    return isinstance(metadata, dict) and METADATA_KEYS <= set(metadata)


def strip_frontmatter(content: str) -> str:
    match = FRONTMATTER_RE.match(content)
    return content[match.end():] if match else content


def repo_relative(root: Path, path: Path) -> str:
    try:
        return path.resolve(strict=False).relative_to(root.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def _string_array(
    metadata: dict[str, object],
    key: str,
    *,
    plan_id: str,
    diagnostics: list[Diagnostic],
) -> tuple[str, ...]:
    value = metadata.get(key)
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        diagnostics.append(
            Diagnostic("error", "invalid_metadata", f"{key} must be an array of strings", plan_id)
        )
        return ()
    return tuple(item.strip() for item in value)


def _validate_scope(plan_id: str, patterns: Iterable[str]) -> list[Diagnostic]:
    diagnostics: list[Diagnostic] = []
    for pattern in patterns:
        pure = PurePosixPath(pattern)
        if (
            pattern.startswith("/")
            or "\\" in pattern
            or ".." in pure.parts
            or pattern in {"", "."}
        ):
            diagnostics.append(
                Diagnostic(
                    "error",
                    "invalid_scope",
                    f"scope must be a repository-relative POSIX glob: {pattern!r}",
                    plan_id,
                )
            )
            continue
        try:
            compile_scope(pattern)
        except ValueError as exc:
            diagnostics.append(
                Diagnostic("error", "invalid_scope", str(exc), plan_id)
            )
    return diagnostics


def field_diagnostics(
    plan_id: str,
    *,
    status: object,
    requires: tuple[str, ...],
    replaces: tuple[str, ...],
    scope: tuple[str, ...],
    tags: tuple[str, ...],
    path: str | None = None,
    parent: str | None = None,
) -> list[Diagnostic]:
    """Per-plan metadata checks; the single implementation for parsed and new plans."""
    diagnostics: list[Diagnostic] = []
    if parent is not None and not ID_RE.fullmatch(parent):
        diagnostics.append(
            Diagnostic(
                "error",
                "invalid_relation_id",
                f"parent is not a valid plan ID: {parent!r}",
                plan_id,
                path,
            )
        )
    if status not in VALID_STATUSES:
        diagnostics.append(
            Diagnostic("error", "invalid_status", "status must be 'active' or 'done'", plan_id, path)
        )
    for key, values in (
        ("requires", requires),
        ("replaces", replaces),
        ("scope", scope),
        ("tags", tags),
    ):
        if any(not item.strip() for item in values):
            diagnostics.append(
                Diagnostic("error", "invalid_metadata", f"{key} contains an empty value", plan_id, path)
            )
        if any("\n" in item or "\r" in item for item in values):
            diagnostics.append(
                Diagnostic("error", "invalid_metadata", f"{key} values must be single-line", plan_id, path)
            )
        folded = [item.casefold() for item in values]
        if len(folded) != len(set(folded)):
            diagnostics.append(
                Diagnostic("error", "duplicate_metadata", f"{key} contains duplicate values", plan_id, path)
            )
    if not scope and not tags:
        diagnostics.append(
            Diagnostic("error", "unroutable_plan", "at least one scope or tag is required", plan_id, path)
        )
    for item in _validate_scope(plan_id, scope):
        diagnostics.append(replace(item, path=path))
    for relation, values in (("requires", requires), ("replaces", replaces)):
        for value in values:
            if not ID_RE.fullmatch(value):
                diagnostics.append(
                    Diagnostic(
                        "error",
                        "invalid_relation_id",
                        f"{relation} contains invalid plan ID {value!r}",
                        plan_id,
                        path,
                    )
                )
    return diagnostics


def validate_plan(plan: Plan) -> list[Diagnostic]:
    """Field checks for a plan built in memory (create, update) before it is written."""
    diagnostics: list[Diagnostic] = []
    if not ID_RE.fullmatch(plan.id):
        diagnostics.append(
            Diagnostic("error", "invalid_id", "plan ID must be lowercase kebab-case", plan.id)
        )
    diagnostics.extend(
        field_diagnostics(
            plan.id,
            status=plan.status,
            requires=plan.requires,
            replaces=plan.replaces,
            scope=plan.scope,
            tags=plan.tags,
            parent=plan.parent,
        )
    )
    return diagnostics


def mask_fences(body: str) -> str:
    """`body` with fenced code block lines blanked, offsets and line breaks kept.

    A `# comment` line inside a ``` or ~~~ block is code, not a heading. Matching
    headings against the masked text and slicing the original keeps a shell
    snippet from becoming a second H1 or a phantom section. An opener that never
    closes is left as text: a stray ``` in one section must not swallow every
    section after it.
    """
    out: list[str] = []
    fence: str | None = None
    opened_at = 0
    for line in body.splitlines(keepends=True):
        text = line.rstrip("\r\n")
        match = FENCE_RE.match(text)
        if fence is None:
            # A backtick fence's info string may not contain a backtick (inline code).
            if match and not (match.group("fence")[0] == "`" and "`" in match.group("info")):
                fence = match.group("fence")
                opened_at = len(out)
                out.append(_blank(line))
            else:
                out.append(line)
            continue
        out.append(_blank(line))
        if (
            match
            and match.group("fence")[0] == fence[0]
            and len(match.group("fence")) >= len(fence)
            and not match.group("info").strip()
        ):
            fence = None
    if fence is not None:
        lines = body.splitlines(keepends=True)
        out[opened_at:] = lines[opened_at:]
    return "".join(out)


def _blank(line: str) -> str:
    text = line.rstrip("\r\n")
    return " " * len(text) + line[len(text):]


def heading_matches(pattern: re.Pattern[str], body: str) -> list[re.Match[str]]:
    """Heading matches outside fenced code; offsets index into `body` itself."""
    return list(pattern.finditer(mask_fences(body)))


def parse_plan(
    path: Path, root: Path, content: str | None = None
) -> tuple[Plan | None, list[Diagnostic]]:
    diagnostics: list[Diagnostic] = []
    relative = repo_relative(root, path)
    plan_id = path.stem
    if not ID_RE.fullmatch(plan_id):
        diagnostics.append(
            Diagnostic(
                "error",
                "invalid_id",
                "plan filename must be a lowercase kebab-case ID",
                plan_id,
                relative,
            )
        )
    if path.is_symlink():
        diagnostics.append(
            Diagnostic("error", "symlink_plan", "plan files may not be symlinks", plan_id, relative)
        )
        return None, diagnostics
    if content is None:
        try:
            content = path.read_text(encoding="utf-8-sig")
        except (OSError, UnicodeError) as exc:
            diagnostics.append(
                Diagnostic("error", "read_failed", f"failed to read plan: {exc}", plan_id, relative)
            )
            return None, diagnostics

    match = FRONTMATTER_RE.match(content)
    if not match:
        diagnostics.append(
            Diagnostic(
                "error",
                "missing_frontmatter",
                "plan must start with JSON inside --- frontmatter delimiters",
                plan_id,
                relative,
            )
        )
        return None, diagnostics
    try:
        metadata = json.loads(
            match.group("json"),
            object_pairs_hook=_strict_json_object,
            parse_constant=_reject_json_constant,
        )
    except json.JSONDecodeError as exc:
        diagnostics.append(
            Diagnostic(
                "error",
                "invalid_json",
                f"invalid JSON frontmatter: line {exc.lineno} column {exc.colno}: {exc.msg}",
                plan_id,
                relative,
            )
        )
        return None, diagnostics
    except ValueError as exc:
        diagnostics.append(
            Diagnostic(
                "error",
                "invalid_json",
                f"invalid JSON frontmatter: {exc}",
                plan_id,
                relative,
            )
        )
        return None, diagnostics
    if not isinstance(metadata, dict):
        diagnostics.append(
            Diagnostic("error", "invalid_metadata", "frontmatter must be a JSON object", plan_id, relative)
        )
        return None, diagnostics
    missing_keys = sorted(METADATA_KEYS - set(metadata))
    unknown_keys = sorted(set(metadata) - METADATA_KEYS - OPTIONAL_METADATA_KEYS)
    if missing_keys:
        diagnostics.append(
            Diagnostic(
                "error",
                "missing_metadata",
                "missing metadata keys: " + ", ".join(missing_keys),
                plan_id,
                relative,
            )
        )
    if unknown_keys:
        diagnostics.append(
            Diagnostic(
                "error",
                "unknown_metadata",
                "unknown metadata keys: " + ", ".join(unknown_keys),
                plan_id,
                relative,
            )
        )

    raw_status = metadata.get("status")
    requires = _string_array(metadata, "requires", plan_id=plan_id, diagnostics=diagnostics)
    replaces = _string_array(metadata, "replaces", plan_id=plan_id, diagnostics=diagnostics)
    scope = _string_array(metadata, "scope", plan_id=plan_id, diagnostics=diagnostics)
    tags = _string_array(metadata, "tags", plan_id=plan_id, diagnostics=diagnostics)
    parent: str | None = None
    if "parent" in metadata:
        raw_parent = metadata["parent"]
        # null and "" are rejected rather than read as "no parent": a top-level plan
        # omits the key, so the file has one spelling for it.
        if isinstance(raw_parent, str) and raw_parent.strip():
            parent = raw_parent.strip()
        else:
            diagnostics.append(
                Diagnostic(
                    "error",
                    "invalid_metadata",
                    "parent must be a plan ID string; omit the key for a top-level plan",
                    plan_id,
                    relative,
                )
            )
    diagnostics.extend(
        field_diagnostics(
            plan_id,
            status=raw_status,
            requires=requires,
            replaces=replaces,
            scope=scope,
            tags=tags,
            path=relative,
            parent=parent,
        )
    )
    status = raw_status if raw_status in VALID_STATUSES else "active"

    body = content[match.end():]
    h1_matches = heading_matches(H1_RE, body)
    h1 = h1_matches[0] if h1_matches else None
    if h1 is None:
        diagnostics.append(
            Diagnostic("error", "missing_title", "plan body must contain a '# Title' heading", plan_id, relative)
        )
        title = plan_id
    else:
        title = h1.group("title").strip()
        if body[: h1.start()].strip():
            diagnostics.append(
                Diagnostic(
                    "error",
                    "title_not_first",
                    "the H1 title must be the first non-empty body content",
                    plan_id,
                    relative,
                )
            )
        if len(h1_matches) > 1:
            diagnostics.append(
                Diagnostic(
                    "error",
                    "duplicate_title",
                    "plan body must contain exactly one H1 title",
                    plan_id,
                    relative,
                )
            )

    sections = extract_sections(body)
    section_headings = [match.group("title").strip() for match in heading_matches(H2_RE, body)]
    duplicate_sections = sorted(
        {title for title in section_headings if section_headings.count(title) > 1}
    )
    for section in duplicate_sections:
        diagnostics.append(
            Diagnostic(
                "error",
                "duplicate_section",
                f"duplicate section '## {section}'",
                plan_id,
                relative,
            )
        )
    for section in REQUIRED_SECTIONS:
        if section not in sections:
            diagnostics.append(
                Diagnostic(
                    "error",
                    "missing_section",
                    f"missing required section '## {section}'",
                    plan_id,
                    relative,
                )
            )

    plan = Plan(
        id=plan_id,
        path=path,
        title=title,
        status=str(status),
        requires=requires,
        replaces=replaces,
        scope=scope,
        tags=tags,
        body=body,
        sections=sections,
        parent=parent,
    )
    return plan, diagnostics


def unfilled_sections(plan: Plan, sections: Iterable[str] = REQUIRED_SECTIONS) -> tuple[str, ...]:
    return tuple(
        section
        for section in sections
        if plan.sections.get(section, "").strip() == TBD_MARKER
    )


def extract_sections(body: str) -> dict[str, str]:
    matches = heading_matches(H2_RE, body)
    sections: dict[str, str] = {}
    for index, match in enumerate(matches):
        title = match.group("title").strip()
        start = match.end()
        end = matches[index + 1].start() if index + 1 < len(matches) else len(body)
        sections[title] = body[start:end].strip()
    return sections


def render_plan(plan: Plan) -> str:
    metadata = json.dumps(plan.metadata(), ensure_ascii=False, indent=2)
    body = plan.body.lstrip("\r\n")
    return f"---\n{metadata}\n---\n{body}"


def make_plan(
    *,
    root: Path,
    plan_id: str,
    title: str,
    requires: Iterable[str] = (),
    replaces: Iterable[str] = (),
    scope: Iterable[str] = (),
    tags: Iterable[str] = (),
    directory: PurePosixPath = PLAN_DIR,
    parent: str | None = None,
) -> Plan:
    body_lines = [f"# {title.strip()}", ""]
    for section in REQUIRED_SECTIONS:
        body_lines.extend([f"## {section}", "", "TBD", ""])
    body = "\n".join(body_lines).rstrip() + "\n"
    return Plan(
        id=plan_id,
        path=plan_path(root, plan_id, directory),
        title=title.strip(),
        status="active",
        requires=tuple(dict.fromkeys(requires)),
        replaces=tuple(dict.fromkeys(replaces)),
        scope=tuple(dict.fromkeys(scope)),
        tags=tuple(dict.fromkeys(tags)),
        body=body,
        sections=extract_sections(body),
        parent=parent,
    )


def unexpanded(plan: Plan, has_children: bool) -> bool:
    """An active CLI plan with no children whose Implementation is still the template."""
    return (
        not has_children
        and not plan.is_loose
        and plan.status == "active"
        and plan.sections.get("Implementation", "").strip() == TBD_MARKER
    )


def implemented(plan: Plan) -> bool:
    """An active CLI plan whose Completion is written: built, awaiting verification or close."""
    completion = plan.sections.get("Completion", "").strip()
    return (
        not plan.is_loose
        and plan.status == "active"
        and bool(completion)
        and completion != TBD_MARKER
    )


def replace_title(plan: Plan, title: str) -> Plan:
    matches = heading_matches(H1_RE, plan.body)
    match = matches[0] if matches else None
    if not match:
        raise PlanGraphError(f"{plan.id} has no H1 title", code="missing_title")
    body = plan.body[: match.start()] + f"# {title.strip()}" + plan.body[match.end():]
    return replace(plan, title=title.strip(), body=body, sections=extract_sections(body))


def compile_scope(pattern: str) -> re.Pattern[str]:
    """Compile the documented POSIX glob subset: *, **, and ?."""
    pieces: list[str] = ["^"]
    index = 0
    while index < len(pattern):
        char = pattern[index]
        if char == "*":
            if index + 1 < len(pattern) and pattern[index + 1] == "*":
                index += 2
                if index < len(pattern) and pattern[index] == "/":
                    pieces.append("(?:.*/)?")
                    index += 1
                else:
                    pieces.append(".*")
                continue
            pieces.append("[^/]*")
        elif char == "?":
            pieces.append("[^/]")
        elif char == "[":
            raise ValueError(f"scope character classes are unsupported: {pattern!r}")
        else:
            pieces.append(re.escape(char))
        index += 1
    pieces.append("$")
    return re.compile("".join(pieces))


def scope_matches(pattern: str, path: str) -> bool:
    """Whether `pattern` matches `path`; a path ending in `/` is a directory.

    A directory matches when the scope could own something inside it, or the
    directory itself sits inside the scope: `apps/checkout/` selects
    `apps/checkout/**` and `apps/checkout/api/*.py`, and `apps/` selects both.
    """
    normalized = path.replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    if normalized.endswith("/"):
        return _scope_reaches_directory(pattern, normalized.rstrip("/"))
    return bool(compile_scope(pattern).fullmatch(normalized))


def _scope_reaches_directory(pattern: str, directory: str) -> bool:
    if not directory:
        return True
    pattern_parts = pattern.split("/")
    directory_parts = directory.split("/")
    for index, segment in enumerate(directory_parts):
        if index >= len(pattern_parts):
            return False
        glob = pattern_parts[index]
        if glob == "**":
            return True
        if "**" in glob:
            # `check**` crosses segment boundaries after its prefix: the directory
            # reaches the scope only when its segment can start that match.
            return bool(compile_scope(glob.split("**", 1)[0] + "*").fullmatch(segment))
        if not compile_scope(glob).fullmatch(segment):
            return False
    # Every directory segment matched; the scope continues below (or names) it.
    return True
