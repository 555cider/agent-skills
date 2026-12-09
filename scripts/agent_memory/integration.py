from __future__ import annotations

import copy
import json
import os
import re
import shlex
import shutil
import sys
import tomllib
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Sequence

from .util import MemoryError, atomic_write
from .util import user_home as default_user_home


INTEGRATION_MARKER = "agent-memory-v2-managed"
LEGACY_INTEGRATION_MARKER = "agent-memory-managed"
MANAGED_LAUNCHER_MARKER = "agent-memory-managed-launcher"
OPENCODE_MARKER = "AGENT_MEMORY_OPENCODE_ADAPTER_V2"
KNOWN_CONFLICT_TOKENS = ("remember-codex-bridge", "remember@")
HOOK_EVENTS: dict[str, tuple[tuple[str, str, int], ...]] = {
    "claude": (
        ("UserPromptSubmit", "user_prompt", 15),
        ("PostToolUse", "tool_completed", 5),
        ("PostToolUseFailure", "tool_completed", 5),
        ("Stop", "assistant_stop", 15),
        ("SessionEnd", "session_end", 15),
    ),
    "codex": (
        ("UserPromptSubmit", "user_prompt", 15),
        ("PostToolUse", "tool_completed", 5),
        ("Stop", "assistant_stop", 15),
    ),
}


def _read_json(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise MemoryError(f"cannot safely merge JSON config {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise MemoryError(f"JSON config root must be an object: {path}")
    return value


def running_from_plugin(skill_root: Path | None = None) -> bool:
    """True when this copy was installed by Claude Code or Codex as a plugin.

    The plugin ships its own hooks/hooks.json, which both hosts load from their
    plugin cache, so settings-file hooks would only duplicate them — and would
    pin a versioned cache path that the next plugin update deletes.
    """

    root = (skill_root or Path(__file__).resolve().parents[2]).resolve()
    parts = root.parts
    return any(
        parts[index : index + 2] == ("plugins", "cache")
        for index in range(len(parts) - 1)
    )


PLUGIN_IDS = tuple(
    f"{name}@555cider-agent-skills" for name in ("agent-memory", "agent-skills")
)


def _warn(warnings: list[str] | None, message: str) -> None:
    if warnings is None:
        print(f"agent-memory: warning: {message}", file=sys.stderr)
    else:
        warnings.append(message)


def _load_toml(text: str, source: str = "config.toml") -> dict[str, Any]:
    try:
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise MemoryError(f"cannot parse TOML {source}: {exc}") from exc


def _toml_plugin_enabled(data: dict[str, Any], plugin_id: str) -> bool:
    plugins = data.get("plugins")
    table = plugins.get(plugin_id) if isinstance(plugins, dict) else None
    return isinstance(table, dict) and table.get("enabled", True) is not False


def harness_dirs(user_home: Path | None = None) -> tuple[Path, Path]:
    """Claude's and Codex's config dirs. An explicit `user_home` (tests, tools acting
    for another home) ignores the environment; otherwise CLAUDE_CONFIG_DIR and
    CODEX_HOME win, as they do for the harnesses themselves."""

    home = user_home or default_user_home()
    claude = home / ".claude"
    codex = home / ".codex"
    if user_home is None:
        if os.environ.get("CLAUDE_CONFIG_DIR"):
            claude = Path(os.environ["CLAUDE_CONFIG_DIR"]).expanduser()
        if os.environ.get("CODEX_HOME"):
            codex = Path(os.environ["CODEX_HOME"]).expanduser()
    return claude, codex


def _json_section(path: Path, key: str, warnings: list[str] | None) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        _warn(warnings, f"cannot read {path}: {exc}")
        return {}
    section = value.get(key, {}) if isinstance(value, dict) else None
    if not isinstance(section, dict):
        _warn(warnings, f"cannot read {path}: {key} is not an object")
        return {}
    return section


def plugin_hosts(user_home: Path | None = None, *, warnings: list[str] | None = None) -> set[str]:
    """Hosts that have this skill installed and enabled as a plugin.

    An unreadable config counts as "not installed" for that host, and says so
    through `warnings` (stderr when None) instead of hiding the cause.
    """

    claude_dir, codex_dir = harness_dirs(user_home)
    hosts: set[str] = set()
    registry_path = claude_dir / "plugins" / "installed_plugins.json"
    registry = _json_section(registry_path, "plugins", warnings)
    if registry:
        enabled = _json_section(claude_dir / "settings.json", "enabledPlugins", warnings)
        if any(registry.get(key) and enabled.get(key) is not False for key in PLUGIN_IDS):
            hosts.add("claude")
    config = codex_dir / "config.toml"
    if config.exists():
        try:
            data = tomllib.loads(config.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
            _warn(warnings, f"cannot read {config}: {exc}")
        else:
            if any(_toml_plugin_enabled(data, key) for key in PLUGIN_IDS):
                hosts.add("codex")
    return hosts


def _hook_command(harness: str, event: str) -> str:
    if sys.platform == "win32":
        return f"agent-memory hook --harness {harness} --event {event}"
    skill_root = Path(__file__).resolve().parents[2]
    script = skill_root / "scripts" / "memory.py"
    candidates = [
        skill_root / ".venv" / "bin" / "python",
        skill_root / ".venv" / "Scripts" / "python.exe",
    ]
    python = next((path for path in candidates if path.exists()), Path(sys.executable))
    args = [
        str(item)
        for item in (python, script, "hook", "--harness", harness, "--event", event)
    ]
    # A deleted or moved skill makes python exit 2, which Claude Code and Codex
    # treat as "block this prompt". The hook itself always exits 0, so `|| true`
    # only changes that failure into the fail-open the hook promises.
    return shlex.join(args) + " || true"


# Tool capture only learns from shell commands, and every matched call starts a
# Python process. Codex matchers name different tools, so it keeps matching all.
HOOK_MATCHERS: dict[tuple[str, str], str] = {("claude", "tool_completed"): "Bash"}


def _managed_entry(harness: str, event: str, timeout: int) -> dict[str, Any]:
    return {
        "matcher": HOOK_MATCHERS.get((harness, event), ""),
        "hooks": [
            {
                "type": "command",
                "command": _hook_command(harness, event),
                "timeout": timeout,
                "statusMessage": f"Agent Memory v2 {event} ({INTEGRATION_MARKER})",
            }
        ],
    }


def _is_managed_entry(value: Any) -> bool:
    if not isinstance(value, dict) or not isinstance(value.get("hooks"), list):
        return False
    return any(
        isinstance(item, dict)
        and any(
            marker in str(item.get("statusMessage", ""))
            for marker in (INTEGRATION_MARKER, LEGACY_INTEGRATION_MARKER)
        )
        and _is_agent_memory_hook_command(str(item.get("command", "")))
        for item in value["hooks"]
    )


def _is_agent_memory_hook_command(command: str) -> bool:
    try:
        parts = shlex.split(command)
    except ValueError:
        return False
    if len(parts) >= 2 and parts[0] == "agent-memory":
        return parts[1] == "hook"
    return (
        len(parts) >= 3
        and parts[1].replace("\\", "/").rsplit("/", 1)[-1] == "memory.py"
        and parts[2] == "hook"
    )


def merge_hooks(
    config: dict[str, Any], harness: str, enabled: bool, *, capture_tools: bool = False
) -> dict[str, Any]:
    """Install or remove the managed hooks.

    Tool hooks are opt-in: they start a process on every shell command, and
    without a provider all they can learn is that a check passed repeatedly,
    which the repository already says. Measured on a real week: ~2,400 Bash
    calls, ~6 minutes of added latency, no memory produced.
    """

    updated = json.loads(json.dumps(config))
    hooks = updated.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise MemoryError("hooks config must be an object")
    for hook_name, event, timeout in HOOK_EVENTS[harness]:
        current = hooks.get(hook_name, [])
        if not isinstance(current, list):
            raise MemoryError(f"hooks.{hook_name} must be a list")
        kept = [entry for entry in current if not _is_managed_entry(entry)]
        if enabled and (capture_tools or event != "tool_completed"):
            kept.append(_managed_entry(harness, event, timeout))
        if kept:
            hooks[hook_name] = kept
        else:
            hooks.pop(hook_name, None)
    if not hooks:
        updated.pop("hooks", None)
    return updated


def _toml_line(line: str) -> tuple[str, tuple[str, ...], Any] | None:
    """What one physical line declares on its own: ("table"|"array"|"kv", key path, leaf).

    Lines that only make sense with their neighbours (multi-line values) give
    None; every edit is checked against a full parse afterwards.
    """

    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        return None
    try:
        value: Any = tomllib.loads(stripped)
    except tomllib.TOMLDecodeError:
        return None
    path: list[str] = []
    while isinstance(value, dict) and len(value) == 1:
        key, value = next(iter(value.items()))
        path.append(key)
        if stripped.startswith("[") and value == {}:
            break
    if not path:
        return None
    if stripped.startswith("[["):
        return "array", tuple(path), None
    if stripped.startswith("["):
        return "table", tuple(path), None
    return "kv", tuple(path), value


def _toml_key(key: str) -> str:
    return key if re.fullmatch(r"[A-Za-z0-9_-]+", key) else json.dumps(key, ensure_ascii=False)


def _render_toml(lines: list[str]) -> str:
    return "\n".join(lines).rstrip() + "\n"


def _set_toml_bool(text: str, path: tuple[str, ...], value: bool) -> str:
    """Set one boolean, keeping every other line and comment of the file as is.

    Codex refuses to start on a malformed config.toml, so the result must parse
    to exactly the old document plus this value; anything else raises.
    """

    before = _load_toml(text)
    node: Any = before
    for key in path[:-1]:
        node = node.get(key) if isinstance(node, dict) else None
    if isinstance(node, dict) and node.get(path[-1]) is value:
        return text
    rendered = "true" if value else "false"
    parent = path[:-1]
    lines = text.splitlines()
    section: tuple[str, ...] | None = ()
    header: int | None = None
    header_end: int | None = None
    last_under_parent: tuple[int, tuple[str, ...]] | None = None
    result: list[str] | None = None
    for index, line in enumerate(lines):
        parsed = _toml_line(line)
        if parsed is None:
            continue
        kind, keys, leaf = parsed
        if kind != "kv":
            if header is not None and header_end is None:
                header_end = index
            section = keys if kind == "table" else None
            if kind == "table" and keys == parent:
                header = index
            continue
        if section is None:
            continue
        full = section + keys
        if full == path and isinstance(leaf, bool):
            lines[index] = re.sub(
                r"(=\s*)(?:true|false)\b", lambda m: m.group(1) + rendered, line, count=1
            )
            result = lines
            break
        if len(section) <= len(parent) and full[: len(parent)] == parent and len(full) > len(parent):
            last_under_parent = (index, section)
    if result is None:
        if header is not None:
            end = header_end if header_end is not None else len(lines)
            at = header
            for index in range(header + 1, end):
                stripped = lines[index].strip()
                if stripped and not stripped.startswith("#"):
                    at = index
            lines.insert(at + 1, f"{_toml_key(path[-1])} = {rendered}")
        elif last_under_parent is not None:
            at, owner = last_under_parent
            indent = lines[at][: len(lines[at]) - len(lines[at].lstrip())]
            dotted = ".".join(_toml_key(key) for key in path[len(owner) :])
            lines.insert(at + 1, f"{indent}{dotted} = {rendered}")
        else:
            if lines and lines[-1].strip():
                lines.append("")
            lines.append("[" + ".".join(_toml_key(key) for key in parent) + "]")
            lines.append(f"{_toml_key(path[-1])} = {rendered}")
        result = lines
    updated = _render_toml(result)
    expected = copy.deepcopy(before)
    node = expected
    for key in parent:
        node = node.setdefault(key, {}) if isinstance(node, dict) else None
    if isinstance(node, dict):
        node[path[-1]] = value
    try:
        verified = isinstance(node, dict) and tomllib.loads(updated) == expected
    except tomllib.TOMLDecodeError:
        verified = False
    if not verified:
        raise MemoryError(
            f"cannot set {'.'.join(path)} = {rendered} in config.toml without breaking it; "
            "set it by hand"
        )
    return updated


def set_toml_feature(text: str, key: str, enabled: bool) -> str:
    return _set_toml_bool(text, ("features", key), enabled)


def _known_token(value: str) -> str:
    return next((token for token in KNOWN_CONFLICT_TOKENS if token in value), "")


def _enabled_conflict_plugins(data: dict[str, Any]) -> dict[str, str]:
    plugins = data.get("plugins")
    if not isinstance(plugins, dict):
        return {}
    return {
        key: token
        for key, table in plugins.items()
        if (token := _known_token(key))
        and isinstance(table, dict)
        and table.get("enabled", True) is not False
    }


def _conflict_list_tokens(value: Any) -> set[str]:
    if isinstance(value, dict):
        return {token for item in value.values() for token in _conflict_list_tokens(item)}
    if isinstance(value, list):
        found = {_known_token(item) for item in value if isinstance(item, str)} - {""}
        return found | {token for item in value for token in _conflict_list_tokens(item)}
    return set()


def _without_conflict_items(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _without_conflict_items(item) for key, item in value.items()}
    if isinstance(value, list):
        return [
            _without_conflict_items(item)
            for item in value
            if not (isinstance(item, str) and _known_token(item))
        ]
    return value


def enabled_toml_conflicts(text: str) -> set[str]:
    data = _load_toml(text)
    return set(_enabled_conflict_plugins(data).values()) | _conflict_list_tokens(data)


def remove_known_conflicts_from_toml(text: str) -> str:
    data = _load_toml(text)
    for key in sorted(_enabled_conflict_plugins(data)):
        text = _set_toml_bool(text, ("plugins", key, "enabled"), False)
    if not _conflict_list_tokens(data):
        return text
    expected = _without_conflict_items(_load_toml(text))
    string = r'"(?:[^"\\]|\\.)*"|\'[^\']*\''
    lines: list[str] = []
    for line in text.splitlines():
        parsed = _toml_line(line)
        if parsed is None:
            if _known_token(line) and re.fullmatch(rf"\s*(?:{string})\s*,?\s*(?:#.*)?", line):
                continue
        elif parsed[0] == "kv" and _conflict_list_tokens(parsed[2]):
            match = re.fullmatch(r"(.*?=\s*)\[(.*)\](\s*(?:#.*)?)", line)
            if match:
                items = re.findall(string, match.group(2))
                kept = [item for item in items if not _known_token(item)]
                line = match.group(1) + "[" + ", ".join(kept) + "]" + match.group(3)
        lines.append(line)
    updated = _render_toml(lines)
    try:
        verified = tomllib.loads(updated) == expected
    except tomllib.TOMLDecodeError:
        verified = False
    if not verified:
        raise MemoryError(
            "cannot remove the known memory plugins from config.toml without breaking it; "
            "remove them by hand"
        )
    return updated


def enabled_json_plugins(text: str) -> list[str]:
    """Claude `enabledPlugins` keys naming a known conflict that are switched on.

    A disabled entry (`false`) stays in the file after the plugin is turned off,
    so a substring search would keep reporting a conflict that no longer exists.
    """

    try:
        value = json.loads(text)
    except (TypeError, json.JSONDecodeError):
        return []
    plugins = value.get("enabledPlugins") if isinstance(value, dict) else None
    if not isinstance(plugins, dict):
        return []
    return sorted(
        key
        for key, enabled in plugins.items()
        if enabled is True and any(token in key for token in KNOWN_CONFLICT_TOKENS)
    )


def _conflict_tokens(path: Path, text: str) -> set[str]:
    if path.name == "config.toml":
        return enabled_toml_conflicts(text)
    if path.suffix != ".json":
        return set()
    try:
        json.loads(text)
    except json.JSONDecodeError as exc:
        raise MemoryError(f"cannot parse JSON: {exc}") from exc
    return {
        token
        for key in enabled_json_plugins(text)
        for token in KNOWN_CONFLICT_TOKENS
        if token in key
    }


def known_conflicts(
    paths: Sequence[Path], *, warnings: list[str] | None = None
) -> list[dict[str, str]]:
    findings: list[dict[str, str]] = []
    for path in paths:
        if not path.exists():
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        try:
            tokens = _conflict_tokens(path, text)
        except MemoryError as exc:
            _warn(warnings, f"conflict check skipped for {path}: {exc}")
            continue
        findings.extend({"path": str(path), "token": token} for token in sorted(tokens))
    return findings


def _adapter_source() -> str:
    path = Path(__file__).resolve().parents[2] / "adapters" / "opencode.js"
    if not path.exists():
        raise MemoryError(f"OpenCode adapter missing: {path}")
    return path.read_text(encoding="utf-8")


def _backup_files(memory_home: Path, paths: Sequence[Path]) -> Path:
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    root = memory_home / "backups" / "integrations" / stamp
    suffix = 1
    while root.exists():
        root = root.with_name(f"{stamp}-{suffix}")
        suffix += 1
    root.mkdir(parents=True, exist_ok=False)
    os.chmod(root, 0o700)
    for path in paths:
        if not path.exists():
            continue
        relative = str(path).lstrip("/\\").replace(":", "_")
        destination = root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, destination)
    return root


def integration_paths(user_home: Path | None = None) -> dict[str, Path]:
    home = user_home or default_user_home()
    claude_dir, codex_dir = harness_dirs(user_home)
    return {
        "claude": claude_dir / "settings.json",
        "codex_hooks": codex_dir / "hooks.json",
        "codex_config": codex_dir / "config.toml",
        "opencode": home / ".config" / "opencode" / "plugins" / "agent-memory.js",
    }


def _managed_launcher_path() -> Path | None:
    resolved = shutil.which("agent-memory")
    if not resolved:
        return None
    path = Path(resolved)
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    return path if MANAGED_LAUNCHER_MARKER in text else None


def _remaining_conflicts(
    conflicts: Sequence[dict[str, str]], planned: dict[Path, str | None]
) -> list[dict[str, str]]:
    remaining = []
    for item in conflicts:
        path = Path(item["path"])
        text = planned[path] if path in planned else path.read_text(encoding="utf-8", errors="replace")
        if text is not None and item["token"] in _conflict_tokens(path, text):
            remaining.append(item)
    return remaining


def integrate(
    *,
    memory_home: Path,
    mode: str,
    harness: str,
    apply: bool,
    disable_known_conflicts: bool = False,
    capture_tools: bool = False,
    user_home: Path | None = None,
) -> dict[str, Any]:
    if mode not in {"shadow", "primary", "off"}:
        raise MemoryError(f"invalid integration mode: {mode}")
    if harness not in {"all", "claude", "codex", "opencode"}:
        raise MemoryError(f"invalid harness: {harness}")
    plugin = running_from_plugin()
    if plugin and harness == "opencode" and mode != "off":
        raise MemoryError(
            "the OpenCode adapter needs the install.sh copy under ~/.agents/skills; "
            "the plugin covers Claude Code and Codex only"
        )
    selected = (
        (["claude", "codex"] if plugin else ["claude", "codex", "opencode"])
        if harness == "all"
        else [harness]
    )
    skipped: list[str] = []
    warnings: list[str] = []
    if plugin:
        # Only a host that loads the plugin gets its hooks; turning off native
        # memory or hooks anywhere else would leave that host with no memory.
        hosts = plugin_hosts(user_home, warnings=warnings)
        skipped = [name for name in selected if name not in hosts]
        if skipped and harness != "all" and mode != "off":
            raise MemoryError(
                f"{harness} does not have the agent-memory plugin installed and enabled; "
                "install it there or use the install.sh copy"
            )
        if mode != "off":
            selected = [name for name in selected if name in hosts]
    enabled = mode != "off"
    # From a plugin copy, settings-file hooks are only ever removed.
    write_hooks = enabled and not plugin
    if (
        apply
        and write_hooks
        and sys.platform == "win32"
        and "codex" in selected
        and _managed_launcher_path() is None
    ):
        raise MemoryError(
            "cannot apply Windows Codex hooks: managed agent-memory launcher is not on PATH"
        )
    paths = integration_paths(user_home)
    # Only the selected harnesses' files: a Codex plugin says nothing about Claude.
    owned = {
        "claude": [paths["claude"]],
        "codex": [paths["codex_hooks"], paths["codex_config"]],
        "opencode": [paths["opencode"]],
    }
    conflict_list = known_conflicts(
        [path for name in selected for path in owned[name]], warnings=warnings
    )
    blocked = mode == "primary" and bool(conflict_list) and not disable_known_conflicts
    if apply and blocked:
        raise MemoryError(
            "known memory integration conflict found; review doctor output and rerun with --disable-known-conflicts"
        )
    planned: dict[Path, str | None] = {}
    if "claude" in selected:
        value = merge_hooks(_read_json(paths["claude"]), "claude", write_hooks, capture_tools=capture_tools)
        if mode == "primary":
            value["autoMemoryEnabled"] = False
            plugins = value.get("enabledPlugins")
            if disable_known_conflicts and isinstance(plugins, dict):
                for key in enabled_json_plugins(json.dumps(value)):
                    plugins[key] = False
        planned[paths["claude"]] = json.dumps(value, indent=2, ensure_ascii=False) + "\n"
    if "codex" in selected:
        value = merge_hooks(_read_json(paths["codex_hooks"]), "codex", write_hooks, capture_tools=capture_tools)
        planned[paths["codex_hooks"]] = (
            json.dumps(value, indent=2, ensure_ascii=False) + "\n" if value else None
        )
        if mode == "primary":
            text = paths["codex_config"].read_text(encoding="utf-8") if paths["codex_config"].exists() else ""
            if disable_known_conflicts:
                text = remove_known_conflicts_from_toml(text)
            planned[paths["codex_config"]] = set_toml_feature(text, "memories", False)
    if "opencode" in selected:
        source = _adapter_source()
        if enabled:
            planned[paths["opencode"]] = source
        elif paths["opencode"].exists() and OPENCODE_MARKER in paths["opencode"].read_text(
            encoding="utf-8", errors="replace"
        ):
            planned[paths["opencode"]] = None

    changes = []
    for path, content in planned.items():
        current = path.read_text(encoding="utf-8", errors="replace") if path.exists() else None
        if (content is None and path.exists()) or (content is not None and current != content):
            changes.append({"path": str(path), "action": "remove" if content is None else "write"})
    backup: Path | None = None
    if apply and changes:
        backup = _backup_files(memory_home, [Path(item["path"]) for item in changes])
        for path, content in planned.items():
            if not any(item["path"] == str(path) for item in changes):
                continue
            if content is None:
                path.unlink(missing_ok=True)
            else:
                atomic_write(path, content)
    return {
        "mode": mode,
        "harnesses": selected,
        "plugin_hooks": plugin,
        "skipped": skipped if mode != "off" else [],
        "changes": changes,
        # What remains once the planned writes land, so a flag that resolved a
        # conflict does not report it as still present.
        "conflicts": _remaining_conflicts(conflict_list, planned),
        "blocked": blocked,
        "applied": apply,
        "backup": str(backup) if backup else "",
        "warnings": warnings,
    }


def _managed_hook_commands(text: str) -> list[str]:
    try:
        value = json.loads(text)
    except (TypeError, json.JSONDecodeError):
        return []
    hooks = value.get("hooks") if isinstance(value, dict) else None
    if not isinstance(hooks, dict):
        return []
    commands: list[str] = []
    for entries in hooks.values():
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not _is_managed_entry(entry):
                continue
            for item in entry.get("hooks", []):
                command = str(item.get("command", "")) if isinstance(item, dict) else ""
                if command:
                    commands.append(command)
    return commands


def _stale_command(command: str) -> bool:
    """A managed hook whose python or script path no longer exists is dead.

    This happened in the field: an integrate run from a sandboxed skill copy
    left real configs pointing into a temp directory.
    """

    try:
        parts = shlex.split(command)
    except ValueError:
        return True
    if len(parts) >= 2 and parts[0] == "agent-memory":
        return _managed_launcher_path() is None
    if len(parts) < 2:
        return True
    return not (Path(parts[0]).exists() and Path(parts[1]).exists())


def integration_status(user_home: Path | None = None) -> dict[str, Any]:
    paths = integration_paths(user_home)
    status: dict[str, Any] = {}
    warnings: list[str] = []
    for name, path in paths.items():
        text = path.read_text(encoding="utf-8", errors="replace") if path.exists() else ""
        managed = INTEGRATION_MARKER in text or OPENCODE_MARKER in text
        stale = False
        if managed and name in {"claude", "codex_hooks"}:
            commands = _managed_hook_commands(text)
            stale = any(_stale_command(command) for command in commands)
        status[name] = {
            "path": str(path),
            "exists": path.exists(),
            "managed": managed,
            "stale": stale,
        }
    return {
        "adapters": status,
        "plugin_hooks": running_from_plugin(),
        "conflicts": known_conflicts(list(paths.values()), warnings=warnings),
        "warnings": warnings,
    }
