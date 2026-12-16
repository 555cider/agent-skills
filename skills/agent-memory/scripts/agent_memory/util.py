from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import time
import unicodedata
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Iterable


class MemoryError(RuntimeError):
    """Expected operational error shown without a traceback by the CLI."""


def utc_now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def utc_after(*, days: int = 0, seconds: int = 0) -> str:
    return (datetime.now(UTC) + timedelta(days=days, seconds=seconds)).isoformat(
        timespec="milliseconds"
    ).replace("+00:00", "Z")


def parse_valid_until(value: str) -> str:
    """`YYYY-MM-DD` (that day's 00:00 UTC) or an ISO timestamp, stored like `utc_now`.

    Expiry compares stored strings, so every value takes the one format.
    """

    text = value.strip()
    try:
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError as exc:
        raise MemoryError(f"--valid-until wants YYYY-MM-DD or an ISO timestamp, not {value!r}") from exc
    moment = moment.replace(tzinfo=UTC) if moment.tzinfo is None else moment.astimezone(UTC)
    if moment <= datetime.now(UTC):
        raise MemoryError(f"--valid-until {value} is already past")
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


# Evidence `adopt` wrote before `evidence.source_path` existed names its file
# only in the summary: "<file> § <heading>", "<file> — why: <reason>", or
# "quoted in <file>" for a command. Redaction may have rewritten that file, so
# it is a fallback, never the source.
_LEGACY_SOURCE_RE = re.compile(r"^(?:quoted in )?(.*?)(?: § | — why: |$)")


def evidence_source_path(source_path: str | None, summary: str | None) -> str:
    if source_path:
        return str(source_path)
    return _LEGACY_SOURCE_RE.match(str(summary or "")).group(1).strip()


def stable_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def user_home() -> Path:
    # Path.home() and expanduser() consult USERPROFILE on Windows and ignore
    # HOME, so an overridden HOME resolves back to the real profile and writes
    # outside the caller's sandbox. Honor HOME first on every platform.
    raw = os.environ.get("HOME")
    return Path(raw) if raw else Path.home()


def expand_user_path(raw: str | Path) -> Path:
    text = str(raw)
    if text == "~":
        return user_home()
    if text.startswith(("~/", "~\\")):
        return user_home() / text[2:]
    return Path(text).expanduser()


def memory_home(explicit: str | None = None) -> Path:
    raw = explicit or os.environ.get("AGENT_MEMORY_HOME") or str(user_home() / ".agents" / "memory")
    return expand_user_path(raw).resolve()


def resolve_cwd(raw: str | None = None) -> Path:
    return expand_user_path(raw or os.getcwd()).resolve()


def _git_value(cwd: Path, *args: str) -> str:
    # Bytes, decoded here as UTF-8: git prints paths as UTF-8, and `text=True` decodes
    # with the locale codec instead. On a cp949 Windows console a Korean worktree name
    # failed that decode inside subprocess's reader thread, which swallows the error
    # and leaves stdout as None -- so every lookup from such a directory crashed, and
    # hooks, which fail open, silently recorded nothing there.
    try:
        result = subprocess.run(
            ["git", "-C", str(cwd), *args],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    if result.returncode != 0 or not result.stdout:
        return ""
    try:
        return result.stdout.decode("utf-8").strip()
    except UnicodeDecodeError:
        return ""


# Read from the environment by git's own discovery; when any is set, git answers.
_GIT_LAYOUT_ENV = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
)
_UNSURE = object()
_SECTION_RE = re.compile(r'^\[\s*([A-Za-z0-9.-]+)(?:\s+"([^"\\]*)")?\s*\]\s*(?:[#;].*)?$')
_KEY_RE = re.compile(r"^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$")


def _git_layout(cwd: Path) -> Any:
    """`(toplevel, common git dir)` read from the files git itself reads.

    Hooks look the repository up on every prompt, and starting `git` costs
    0.2-1 s per call on a loaded Windows machine. None outside a repository;
    `_UNSURE` for a layout this reader does not follow (environment overrides,
    a `.git` file it cannot parse), where the caller asks git instead.
    """

    if any(os.environ.get(name) for name in _GIT_LAYOUT_ENV):
        return _UNSURE
    try:
        start = cwd.resolve()
    except OSError:
        return _UNSURE
    if ".git" in start.parts:
        return _UNSURE
    for directory in (start, *start.parents):
        dot = directory / ".git"
        try:
            if dot.is_dir():
                git_dir = dot
            elif dot.is_file():
                text = dot.read_text(encoding="utf-8").strip()
                if not text.startswith("gitdir:"):
                    return _UNSURE
                git_dir = (directory / text[len("gitdir:") :].strip()).resolve()
            else:
                continue
            if not (git_dir / "HEAD").is_file():
                return _UNSURE
            common = git_dir
            pointer = git_dir / "commondir"
            if pointer.is_file():
                common = (git_dir / pointer.read_text(encoding="utf-8").strip()).resolve()
            return directory, common
        except (OSError, UnicodeDecodeError):
            return _UNSURE
    return None


def _config_origin(config: Path) -> Any:
    """`remote.origin.url` from a repository config, as `git config --get` prints it.

    `_UNSURE` for anything git would read differently from this line reader:
    includes, a `core.worktree`, quoting, escapes, continuation lines.
    """

    try:
        text = config.read_text(encoding="utf-8")
    except FileNotFoundError:
        return ""
    except (OSError, UnicodeDecodeError):
        return _UNSURE
    section = ""
    origin = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line[0] in "#;":
            continue
        if line.startswith("["):
            match = _SECTION_RE.match(line)
            if match is None:
                return _UNSURE
            name, sub = match.group(1).casefold(), match.group(2)
            if name.startswith(("include", "includeif")):
                return _UNSURE
            if sub is None and "." in name:
                # Deprecated `[remote.origin]`: the subsection is case-insensitive.
                name, _, sub = name.partition(".")
            section = f"{name}.{sub}" if sub is not None else name
            continue
        match = _KEY_RE.match(line)
        if match is None:
            return _UNSURE
        key, value = match.group(1).casefold(), match.group(2) or ""
        if section == "core" and key == "worktree":
            return _UNSURE
        if section == "remote.origin" and key == "url":
            if '"' in value or "\\" in value:
                return _UNSURE
            origin = re.split(r"[#;]", value, maxsplit=1)[0].strip()
    return origin


def repo_root(cwd: Path) -> Path:
    """The directory that names a repository: its main worktree, not the one `cwd` is in.

    `--show-toplevel` answers with the *linked* worktree when `cwd` is inside one, and
    keying on that gave every worktree its own project: memory written while working in
    a worktree never surfaced in the main tree or in the next worktree, so the same trap
    was rediscovered and re-remembered once per worktree. The common git dir is shared
    by all of them, and for an ordinary repository it is `<main worktree>/.git`.

    Anything else -- a bare repository, a submodule whose common dir sits under
    `.git/modules/` -- keeps the toplevel, which is what it was keyed on before.
    """

    layout = _git_layout(cwd)
    if layout is None:
        return cwd.resolve()
    if layout is not _UNSURE:
        top, common = layout
    else:
        # One git for both answers.
        lines = _git_value(
            cwd, "rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir"
        ).splitlines()
        top = lines[0].strip() if lines else ""
        if not top:
            return cwd.resolve()
        common = lines[1].strip() if len(lines) > 1 else ""
    if common:
        common_path = Path(common).resolve()
        if common_path.name == ".git":
            return common_path.parent
    return Path(top).resolve()


def root_identity(root: Path) -> str:
    layout = _git_layout(root)
    if layout is None:
        origin: Any = ""
    elif layout is _UNSURE:
        origin = _UNSURE
    else:
        origin = _config_origin(layout[1] / "config")
    if origin is _UNSURE:
        origin = _git_value(root, "config", "--get", "remote.origin.url")
    if origin:
        # Strip URL credentials without retaining a reversible local path.
        origin = re.sub(r"(?i)(https?://)[^/@]+@", r"\1", origin)
        return "origin:" + origin.rstrip("/").removesuffix(".git").casefold()
    return "path:" + str(root)


def repo_identity(cwd: Path) -> tuple[str, Path]:
    root = repo_root(cwd)
    return root_identity(root), root


def git_root(cwd: Path) -> Path | None:
    """The git toplevel containing `cwd`, or None when it is not in a repository.

    `repo_identity` deliberately falls back to a path identity for a plain
    directory, which is right for the working directory the user is standing in
    and wrong for a path parsed out of someone's notes: a directory that merely
    exists should not mint a project key.
    """
    layout = _git_layout(cwd)
    if layout is None:
        return None
    if layout is not _UNSURE:
        return layout[0].resolve()
    top = _git_value(cwd, "rev-parse", "--show-toplevel")
    return Path(top).resolve() if top else None


def key_for(root: Path, identity: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", root.name.casefold()).strip("-") or "repo"
    return f"{slug}-{digest_text(identity)[:16]}"


def repo_key(cwd: Path) -> str:
    identity, root = repo_identity(cwd)
    return key_for(root, identity)


# Hosts deliver some non-user turns through the prompt hook: background task
# notifications and subagent reports. They are not requests, so they neither
# recall memory nor count as a remember/forget instruction.
HARNESS_MESSAGE_RE = re.compile(
    r"^\s*(?:<task-notification>|<agent-message\b|<system-reminder>|<local-command-|\[SYSTEM NOTIFICATION)"
)


# Host-written blocks that can sit inside a prompt next to what the user typed.
HARNESS_BLOCK_RE = re.compile(
    r"(?s)<(task-notification|agent-message|system-reminder|local-command-[\w-]+)\b[^>]*>.*?</\1\s*>"
)
# Claude Code wraps pasted text as `<pasted_content id="…">…</pasted_content id="…">`;
# a paste cut short by the host has no closing tag and runs to the end.
PASTED_RE = re.compile(r"(?s)<pasted_content\s+id=[^>]*>.*?(?:</pasted_content\b[^>]*>|\Z)")
# `/name args` as typed, and the expanded form a host may deliver instead.
SLASH_COMMAND_RE = re.compile(r"(?s)^\s*(/[\w:-]+)(?=\s|$)(.*)$")
COMMAND_TAG_RE = re.compile(r"(?s)<command-(name|message|args)>(.*?)</command-\1>")


def is_harness_message(prompt: str) -> bool:
    """True when nothing in the prompt was written by the user."""

    if HARNESS_MESSAGE_RE.match(prompt) is None:
        return False
    # A leading block the host closed may be followed by the user's own words;
    # one it did not close (or a `[SYSTEM NOTIFICATION` line) is host text throughout.
    if HARNESS_BLOCK_RE.match(prompt.lstrip()) is None:
        return True
    return not HARNESS_BLOCK_RE.sub("", prompt).strip()


def user_text(prompt: str) -> str:
    """The prompt without host-written blocks; "" when only the host wrote it."""

    if is_harness_message(prompt):
        return ""
    return HARNESS_BLOCK_RE.sub("", prompt).strip()


def slash_command(prompt: str) -> tuple[bool, str]:
    """(is a slash command, its arguments) for `/name args` and `<command-name>` prompts."""

    tags = {name: value.strip() for name, value in COMMAND_TAG_RE.findall(prompt)}
    if "name" in tags:
        return True, tags.get("args", "")
    match = SLASH_COMMAND_RE.match(prompt)
    # `/tmp is full` names a directory, not a command.
    if match and not os.path.exists(match.group(1)):
        return True, match.group(2).strip()
    return False, ""


def recall_query(prompt: str) -> str:
    """What recall searches for: the user's own words, "" when there are none.

    Notifications and subagent reports are host text, a paste is material to
    work on rather than the request, and a slash command's name is the command
    the user already chose: recalling on it only returns memories about that
    command. Its arguments are the request.
    """

    text = PASTED_RE.sub(" ", user_text(prompt)).strip()
    command, arguments = slash_command(text)
    return arguments if command else text


def normalize_text(value: str) -> str:
    value = unicodedata.normalize("NFKC", value).casefold()
    value = re.sub(r"[`*_#>|]", " ", value)
    value = re.sub(r"[^\w가-힣./:+-]+", " ", value, flags=re.UNICODE)
    return re.sub(r"\s+", " ", value).strip()


WORD_TOKEN_RE = re.compile(r"[\w가-힣][\w가-힣.+/-]*")


def word_tokens(text: str) -> list[str]:
    """Raw word tokens only — no concept or alias expansion.

    Destructive matching (forget) must use this instead of semantic_tokens:
    alias expansion makes unrelated statements share many tokens.
    """
    return WORD_TOKEN_RE.findall(normalize_text(text))


CONCEPTS: dict[str, tuple[str, ...]] = {
    "verify": (
        "verify", "verification", "validate", "check", "test", "inspect", "review",
        "검증", "테스트", "확인", "검사", "점검",
    ),
    "targeted": (
        "targeted", "narrow", "focused", "minimal", "small", "minor",
        "선별", "좁은", "최소", "필요한", "작은",
    ),
    "docs": ("docs", "documentation", "document", "readme", "문서", "도큐먼트"),
    "visual": ("visual", "rendered", "screen", "ui", "browser", "화면", "렌더", "시각"),
    "direct": ("direct", "execute", "action", "implement", "직접", "실행", "구현"),
    "concise": ("concise", "brief", "short", "compact", "간결", "짧게", "압축"),
    "avoid": ("avoid", "never", "don't", "do not", "stop", "금지", "말고", "쓰지", "하지"),
    "prefer": ("prefer", "preference", "favor", "rather", "선호", "우선"),
    "package": ("package", "dependency", "npm", "pnpm", "yarn", "패키지", "의존성"),
    "commit": ("commit", "git", "branch", "pr", "커밋", "브랜치", "풀리퀘"),
    "memory": ("memory", "remember", "recall", "기억", "메모리", "회상"),
    "plan": ("plan", "design", "architecture", "계획", "설계", "아키텍처"),
    "error": ("error", "failure", "bug", "issue", "오류", "실패", "버그", "문제"),
}


# Korean attaches particles and endings to the word ("배포가", "린트를",
# "커밋해줘"), so an exact-token index never matches the bare word. Longest
# first; a stem must keep two syllables so short nouns are not eaten.
HANGUL_SUFFIXES = tuple(
    sorted(
        (
            "에서는", "으로는", "이라고", "했는데", "합니다", "해주세요",
            "에서", "으로", "까지", "부터", "처럼", "하고", "이랑", "에게", "한테", "보다",
            "라고", "해줘", "했어", "할게", "하자", "해요", "해서", "하면", "하는", "된다",
            "한다", "는데", "지만", "였다", "이다", "하게", "해야", "하려면", "하지",
            "은", "는", "이", "가", "을", "를", "에", "의", "도", "만", "로", "와", "과",
            "랑", "줘", "다", "고", "면", "해", "한",
        ),
        key=len,
        reverse=True,
    )
)
HANGUL_END_RE = re.compile(r"[가-힣]$")


# One word in each language for the same specific thing. Unlike the broad
# CONCEPTS above, sharing one of these is real evidence on its own.
TRANSLATIONS: dict[str, tuple[str, ...]] = {
    "build": ("build", "builds", "빌드"),
    "deploy": ("deploy", "deployment", "release", "배포", "릴리스"),
    "lint": ("lint", "linter", "린트"),
    "layout": ("layout", "레이아웃"),
    "python": ("python", "파이썬"),
    "decision": ("decision", "decisions", "결정"),
    "state": ("state", "status", "상태"),
    "summary": ("summary", "summaries", "report", "요약", "보고"),
    "clear": ("clear", "obvious", "straightforward", "명확"),
    "local": ("local", "로컬"),
    "remote": ("remote", "external", "원격", "외부"),
    "cache": ("cache", "캐시"),
    "migration": ("migration", "migrations", "마이그레이션"),
    "database": ("database", "db", "데이터베이스", "디비"),
    "worktree": ("worktree", "worktrees", "워크트리"),
    "component": ("component", "components", "컴포넌트"),
    "screenshot": ("screenshot", "screenshots", "스크린샷", "캡처"),
}


def hangul_stem(token: str) -> str:
    """The token without one trailing Korean particle or ending, or "" if none."""

    if not HANGUL_END_RE.search(token):
        return ""
    for suffix in HANGUL_SUFFIXES:
        if token.endswith(suffix) and len(token) - len(suffix) >= 2:
            return token[: -len(suffix)]
    return ""


def base_tokens(text: str, *, parts: bool = True) -> list[str]:
    """Word tokens plus their Korean stems, without concept expansion."""

    ordered: list[str] = []
    for token in WORD_TOKEN_RE.findall(normalize_text(text)):
        # Sentence punctuation sticks to the last word ("돌린다.", "check-token-7.").
        token = token.rstrip(".:/+-")
        # A compound identifier also matches its parts: "3.1 flash lite"
        # should find "gemini-3.1-flash-lite".
        pieces = (
            [piece for piece in re.split(r"[-/:+]|(?<![0-9])\.|\.(?![0-9])", token) if len(piece) >= 2]
            if parts
            else []
        )
        for value in (token, hangul_stem(token), *(pieces if len(pieces) > 1 else ())):
            if value and value not in ordered:
                ordered.append(value)
    return ordered


def _alias_present(alias: str, tokens: set[str], normalized: str) -> bool:
    # Whole tokens only: a substring test let "pr" fire on "prompt" and "ui" on
    # "build", dragging a whole alias bundle into unrelated prompts.
    if " " in alias:
        return re.search(rf"(?<!\w){re.escape(alias)}(?!\w)", normalized) is not None
    return alias in tokens


def concepts_in(text: str, table: dict[str, tuple[str, ...]] | None = None) -> list[str]:
    normalized = normalize_text(text)
    tokens = set(base_tokens(text))
    return [
        concept
        for concept, aliases in (CONCEPTS if table is None else table).items()
        if any(_alias_present(alias, tokens, normalized) for alias in aliases)
    ]


def semantic_tokens(text: str) -> list[str]:
    ordered: list[str] = []

    def add(value: str) -> None:
        if value and value not in ordered:
            ordered.append(value)

    for token in base_tokens(text):
        add(token)
    for concept in concepts_in(text):
        add(f"concept_{concept}")
        for alias in CONCEPTS[concept]:
            add(alias)
    for concept in concepts_in(text, TRANSLATIONS):
        for alias in TRANSLATIONS[concept]:
            add(alias)
    # Cheap English stemming gives local paraphrase recall without a model.
    for token in list(ordered):
        if len(token) > 5:
            for suffix in ("ation", "ments", "ment", "ing", "ed", "es", "s"):
                if token.endswith(suffix) and len(token) - len(suffix) >= 3:
                    add(token[: -len(suffix)])
                    break
    return ordered


def fts_query(tokens: Iterable[str], *, limit: int = 18) -> str:
    clean: list[str] = []
    for token in tokens:
        token = token.replace('"', "").strip()
        if len(token) >= 2 and token not in clean:
            clean.append(token)
        if len(clean) >= limit:
            break
    return " OR ".join(f'"{token}"' for token in clean)


def rough_tokens(text: str) -> int:
    # Korean and code are denser than English words; bytes/4 is conservative.
    return max(1, len(text.encode("utf-8")) // 4)


def head_tail(value: str, max_bytes: int) -> str:
    raw = value.encode("utf-8", errors="replace")
    if len(raw) <= max_bytes:
        return value
    half = max_bytes // 2
    return (
        raw[:half].decode("utf-8", errors="replace")
        + "\n[...TRUNCATED...]\n"
        + raw[-half:].decode("utf-8", errors="replace")
    )


def atomic_write(path: Path, content: str, *, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}-{time.time_ns()}")
    temporary.write_text(content, encoding="utf-8")
    try:
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def jsonable_row(row: Any) -> dict[str, Any]:
    return {key: row[key] for key in row.keys()}
