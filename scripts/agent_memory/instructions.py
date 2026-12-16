"""Rules a host already loads from its own instruction files.

Claude Code reads CLAUDE.md (with its `@path` imports), its rules folders,
AGENTS.md when no CLAUDE.md applies, and the project's auto-memory index at
session start; Codex and OpenCode read AGENTS.md. A memory that
restates one of those rules adds nothing when recalled into that host, so recall
skips it there -- and still serves it to the hosts that do not read that file,
which is why the memory is kept rather than deleted. Records `adopt` took from
the project's auto-memory folder are skipped for Claude Code the same way.
"""

from __future__ import annotations

import functools
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Sequence

from .util import base_tokens, evidence_source_path, expand_user_path, user_home

# Per host: files under the user's home, and file names read in every directory
# from the working directory up to the filesystem root. A host whose config
# directory is relocated by an environment variable reads its file from there.
# Claude Code's project files follow more rules (`_claude_paths`).
HOST_HOME_ENV = {"claude": ("CLAUDE_CONFIG_DIR", "CLAUDE.md"), "codex": ("CODEX_HOME", "AGENTS.md")}
HOST_FILES: dict[str, tuple[tuple[Path, ...], tuple[str, ...]]] = {
    "claude": ((Path(".claude/CLAUDE.md"),), ()),
    "codex": ((Path(".codex/AGENTS.md"),), ("AGENTS.md",)),
    "opencode": ((Path(".config/opencode/AGENTS.md"),), ("AGENTS.md",)),
}
# Share of the shorter side's words that must also appear in the other side.
# Measured on a real store: restated rules score 0.5-0.92, unrelated rules
# under 0.3.
MIRROR_CONTAINMENT = 0.5
MIN_RULE_WORDS = 3
_BULLET_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")
# Claude Code follows `@path` imports in CLAUDE.md up to four hops deep, never
# inside code, and loads the auto-memory index up to 200 lines or 25 KB,
# whichever comes first.
MAX_IMPORT_HOPS = 4
AUTO_MEMORY_LINES = 200
AUTO_MEMORY_BYTES = 25_000
# Files whose presence in the working directory or above makes Claude Code read
# CLAUDE.md instead of AGENTS.md (code.claude.com/docs/en/memory#agents-md).
CLAUDE_PROJECT_FILES = ("CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md")
CLAUDE_AGENTS_FILES = ("AGENTS.md", ".claude/AGENTS.md")
AGENTS_MD_PLUGINS = ("cc-plugin-agents-md@builtin", "agents-md@builtin")
MANAGED_CLAUDE_DIR = {
    "win32": Path("C:/Program Files/ClaudeCode"),
    "darwin": Path("/Library/Application Support/ClaudeCode"),
}.get(sys.platform, Path("/etc/claude-code"))
_HTML_COMMENT_RE = re.compile(r"(?s)<!--.*?-->")
_FRONTMATTER_RE = re.compile(r"(?s)\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)")
_PATHS_KEY_RE = re.compile(r"(?m)^paths[ \t]*:")
_IMPORT_RE = re.compile(r"(?:^|(?<=[\s(]))@((?:~|\.{1,2}|[A-Za-z]:)?[\\/]?[^\s`'\"()<>\[\]]+)", re.M)
_FENCE_RE = re.compile(r"(?ms)^\s*(```|~~~).*?^\s*\1[^\n]*$")
_CODE_SPAN_RE = re.compile(r"`[^`\n]*`")
_UNIT_STOP = frozenset({"않는다", "한다", "the", "a", "an", "to", "of", "and", "or", "is", "in", "for"})


def _units(text: str) -> list[str]:
    """Bullets and paragraphs, with a bullet's wrapped lines kept together."""

    units: list[str] = []
    current: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or _BULLET_RE.match(line):
            if current:
                units.append(" ".join(current))
            current = []
            if stripped and not stripped.startswith("#"):
                current = [_BULLET_RE.sub("", line).strip()]
            continue
        current.append(stripped)
    if current:
        units.append(" ".join(current))
    return units


def _expand(raw: str, base: Path, home: Path) -> Path:
    if raw == "~" or raw.startswith(("~/", "~\\")):
        return home / raw[2:]
    path = Path(raw)
    return path if path.is_absolute() else base / path


def _imports(text: str) -> list[str]:
    """`@path` imports outside code, the way Claude Code reads CLAUDE.md."""

    text = _FENCE_RE.sub("", text)
    text = _CODE_SPAN_RE.sub("", text)
    # Sentence punctuation after a path is prose, not part of the file name.
    return [raw.rstrip(".,;:!?") for raw in _IMPORT_RE.findall(text)]


def _config_dir(harness: str, home: Path) -> Path | None:
    variable, _ = HOST_HOME_ENV.get(harness, ("", ""))
    if variable and os.environ.get(variable):
        return Path(os.environ[variable]).expanduser()
    home_files, _ = HOST_FILES.get(harness, ((), ()))
    return (home / home_files[0]).parent if home_files else None


def _ancestors(cwd: Path) -> list[Path]:
    """`cwd` and the directories above it, without the filesystem root, which
    Claude Code skips."""

    return [directory for directory in (cwd, *cwd.parents) if directory.parent != directory]


def _settings(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _instruction_files_mode(config: Path) -> str:
    """Claude Code's **Project instructions** setting, read from user settings only."""

    configs = _settings(config / "settings.json").get("pluginConfigs")
    for plugin in AGENTS_MD_PLUGINS:
        entry = configs.get(plugin) if isinstance(configs, dict) else None
        options = entry.get("options") if isinstance(entry, dict) else None
        mode = options.get("instructionFiles") if isinstance(options, dict) else None
        if isinstance(mode, str) and mode:
            return mode
    return "claude-md-or-agents-md"


def claude_auto_memory_dir(config: Path | None, project_dirs: Sequence[Path], home: Path) -> Path | None:
    """The `autoMemoryDirectory` Claude Code would use here, if a setting names one.

    Managed settings win, then each project directory's local and shared
    `.claude` settings, then the user's (`config`). The value is absolute or
    `~/`-relative.
    """

    candidates = [MANAGED_CLAUDE_DIR / "managed-settings.json"]
    for directory in project_dirs:
        candidates.extend((directory / ".claude" / "settings.local.json", directory / ".claude" / "settings.json"))
    if config is not None:
        candidates.append(config / "settings.json")
    for path in candidates:
        raw = _settings(path).get("autoMemoryDirectory")
        if not isinstance(raw, str) or not raw.strip():
            continue
        raw = raw.strip()
        if raw.startswith(("~/", "~\\")):
            return home / raw[2:]
        if Path(raw).is_absolute():
            return Path(raw)
    return None


def _rule_files(directory: Path) -> list[Path]:
    """`rules/**/*.md` that load at session start: those without `paths`."""

    if not directory.is_dir():
        return []
    found: list[Path] = []
    for path in sorted(directory.rglob("*.md")):
        try:
            head = path.read_text(encoding="utf-8", errors="replace")[:4096]
        except OSError:
            continue
        match = _FRONTMATTER_RE.match(head)
        if match and _PATHS_KEY_RE.search(match.group(1)):
            continue  # loads only when a matching file is opened
        found.append(path)
    return found


def native_memory_dirs(
    harness: str, cwd: Path, *, home: Path | None = None, project_root: Path | None = None
) -> list[Path]:
    """Claude Code's auto-memory folders for this project, which it loads itself.

    The folder is `<config>/projects/<slug>/memory`, the slug being the project
    path with every non-alphanumeric turned into `-` (or
    CLAUDE_CODE_PROJECT_DIR_NAME), unless an `autoMemoryDirectory` setting
    names another. Worktrees share the main checkout's folder, so the
    repository root is tried as well as `cwd`.
    """

    if harness != "claude":
        return []
    home = home or user_home()
    config = _config_dir(harness, home)
    if config is None:
        return []
    found: list[Path] = []
    directories = list(dict.fromkeys(item.resolve() for item in (cwd, project_root) if item is not None))
    chosen = claude_auto_memory_dir(config, directories, home)
    if chosen is not None:
        candidates = [chosen]
    elif os.environ.get("CLAUDE_CODE_PROJECT_DIR_NAME"):
        candidates = [config / "projects" / os.environ["CLAUDE_CODE_PROJECT_DIR_NAME"] / "memory"]
    else:
        candidates = [
            config / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(directory)) / "memory"
            for directory in directories
        ]
    for memory in candidates:
        try:
            if memory.is_dir() and memory.resolve() not in found:
                found.append(memory.resolve())
        except OSError:
            continue
    return found


NATIVE_MEMORY_EVIDENCE = "import.claude-memory"


def from_native_memory(record: dict[str, Any], directories: Sequence[Path]) -> bool:
    """True when `adopt` took the record from one of these auto-memory folders."""

    wanted = {os.path.normcase(str(item)) for item in directories}
    for item in record.get("evidence") or []:
        if item.get("kind") != NATIVE_MEMORY_EVIDENCE:
            continue
        label = evidence_source_path(item.get("source_path"), item.get("summary"))
        if not label:
            continue
        try:
            parent = expand_user_path(label).resolve().parent
        except OSError:
            continue
        if os.path.normcase(str(parent)) in wanted:
            return True
    return False


def _claude_paths(cwd: Path, home: Path) -> list[Path]:
    """What Claude Code loads at session start, in its order: managed and user
    CLAUDE.md, user rules, then from the top directory down CLAUDE.md files,
    rules without `paths`, and AGENTS.md when the setting lets it in."""

    config = _config_dir("claude", home) or home / ".claude"
    mode = _instruction_files_mode(config)
    paths = [MANAGED_CLAUDE_DIR / "CLAUDE.md"]
    if mode == "managed-only":
        return paths
    user_file = config / "CLAUDE.md"
    paths.append(user_file)
    paths.extend(_rule_files(config / "rules"))
    directories = list(reversed(_ancestors(cwd)))
    # The user's own CLAUDE.md, met again as `~/.claude/CLAUDE.md` on the way
    # up from a project under the home directory, does not count.
    has_claude_md = any(
        (directory / name).is_file() and (directory / name) != user_file
        for directory in directories
        for name in CLAUDE_PROJECT_FILES
    )
    reads_agents = mode == "claude-md-and-agents-md" or (mode == "claude-md-or-agents-md" and not has_claude_md)
    for directory in directories:
        paths.extend(directory / name for name in ("CLAUDE.md", ".claude/CLAUDE.md"))
        paths.extend(_rule_files(directory / ".claude" / "rules"))
        paths.append(directory / "CLAUDE.local.md")
        if reads_agents:
            paths.extend(directory / name for name in CLAUDE_AGENTS_FILES)
    return paths


def loaded_rules(
    harness: str, cwd: Path, *, home: Path | None = None, project_root: Path | None = None
) -> list[str]:
    home = home or user_home()
    if harness == "claude":
        paths = _claude_paths(cwd, home)
    else:
        home_files, local_names = HOST_FILES.get(harness, ((), ()))
        paths = [home / relative for relative in home_files]
        variable, file_name = HOST_HOME_ENV.get(harness, ("", ""))
        if variable and os.environ.get(variable):
            paths = [Path(os.environ[variable]).expanduser() / file_name]
        for directory in (cwd, *cwd.parents):
            paths.extend(directory / name for name in local_names)
    rules: list[str] = []
    seen: set[Path] = set()
    follows_imports = harness == "claude"

    def read(path: Path, depth: int, *, index: bool = False) -> None:
        try:
            resolved = path.resolve()
            if resolved in seen or not resolved.is_file():
                return
            seen.add(resolved)
            if index:
                with resolved.open("rb") as handle:
                    head = handle.read(AUTO_MEMORY_BYTES)
                text = "\n".join(head.decode("utf-8", errors="ignore").splitlines()[:AUTO_MEMORY_LINES])
            else:
                text = resolved.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return
        if follows_imports:
            match = _FRONTMATTER_RE.match(text)
            if match:
                text = text[match.end():]
            text = _HTML_COMMENT_RE.sub("", text)
        rules.extend(_units(text))
        if follows_imports and depth < MAX_IMPORT_HOPS:
            for raw in _imports(text):
                read(_expand(raw, resolved.parent, home), depth + 1)

    for path in paths:
        read(path, 0)
    for memory in native_memory_dirs(harness, cwd, home=home, project_root=project_root):
        read(memory / "MEMORY.md", MAX_IMPORT_HOPS, index=True)
    return rules


# Recall checks every candidate against every loaded rule; each rule's words are
# worked out once per process, not once per candidate (0.4 s per prompt on a
# 130-rule profile).
@functools.lru_cache(maxsize=4096)
def _words(text: str) -> frozenset[str]:
    return frozenset(word for word in base_tokens(text) if len(word) >= 2 and word not in _UNIT_STOP)


def mirrored(statement: str, rules: Sequence[str]) -> bool:
    words = _words(statement)
    if len(words) < MIN_RULE_WORDS:
        return False
    for rule in rules:
        other = _words(rule)
        if len(other) >= MIN_RULE_WORDS and len(words & other) / min(len(words), len(other)) >= MIRROR_CONTAINMENT:
            return True
    return False
