#!/usr/bin/env python3
"""Validate the Claude Code marketplace, bundle-plugin and Codex manifests and plugin hooks.

The plugin channel is a second delivery surface for the same skills/<name>/
directories that install.sh ships. Nothing inside skills/ knows about it: the
per-skill plugins are declared entirely in .claude-plugin/marketplace.json,
each entry pointing at ./skills/<name> and declaring `skills: ["."]` because
SKILL.md sits at that directory's root. That decoupling is exactly why the
manifest can drift — adding a skill does not touch the manifest, and CI would
happily publish a marketplace that has never heard of it. This check is what
makes the drift fail the build instead of shipping.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
SKILLS = ROOT / "skills"
MARKETPLACE = ROOT / ".claude-plugin" / "marketplace.json"
PLUGIN = ROOT / ".claude-plugin" / "plugin.json"

# The bundle entry ships every skill at once from the repository root, so it is
# the one entry with no skills/<name> directory behind it.
BUNDLE = "agent-skills"

# Anthropic reserves a set of marketplace names for its own GitHub org; adding
# a marketplace under one of them fails at `claude plugin marketplace add`
# time, i.e. for the user, not for us. "agent-skills" is on that list, which is
# why the marketplace is named after its owner and only the bundle plugin keeps
# the bare name.
RESERVED_MARKETPLACE_NAMES = {
    "agent-skills",
    "anthropic-agent-skills",
    "anthropic-marketplace",
    "anthropic-plugins",
    "claude-code-marketplace",
    "claude-code-plugins",
    "claude-plugins-official",
    "first-party-plugins",
}

SEMVER = re.compile(r"^\d+\.\d+\.\d+$")


def fail(message: str) -> None:
    print(f"ERROR={message}", file=sys.stderr)
    raise SystemExit(1)


def load_json(path: Path) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        fail(f"missing {path.relative_to(ROOT)}")
    except json.JSONDecodeError as exc:
        fail(f"invalid JSON in {path.relative_to(ROOT)}: {exc}")


def require(condition: bool, message: str) -> None:
    if not condition:
        fail(message)


def skill_name_in(skill_md: Path) -> str | None:
    """Read the frontmatter `name:` the way install.sh does — one grep, no YAML."""
    for line in skill_md.read_text(encoding="utf-8").splitlines():
        match = re.match(r"^\s*name:\s*['\"]?([^'\"\s]+)['\"]?\s*$", line)
        if match:
            return match.group(1)
    return None


def validate_bundle_plugin(skills: list[str]) -> None:
    data = load_json(PLUGIN)
    rel = PLUGIN.relative_to(ROOT)
    require(isinstance(data, dict), f"{rel} must be a JSON object")
    require(data.get("name") == BUNDLE, f"{rel}.name must be {BUNDLE!r}")
    version = data.get("version")
    require(
        isinstance(version, str) and bool(SEMVER.match(version)),
        f"{rel}.version must be semver — `claude plugin validate --strict` fails without it",
    )
    require(
        isinstance(data.get("description"), str) and data["description"].strip(),
        f"{rel}.description must be a non-empty string",
    )
    # The bundle declares no components: it is served from the repository root,
    # where skills/ is auto-loaded. Declaring them here as well would collide
    # with the marketplace entry, which Claude Code rejects as a conflict.
    require(
        "skills" not in data,
        f"{rel} must not declare `skills`; the repository root auto-loads skills/",
    )
    require(skills, "no skills found under skills/")


def validate_marketplace(skills: list[str]) -> int:
    data = load_json(MARKETPLACE)
    rel = MARKETPLACE.relative_to(ROOT)
    require(isinstance(data, dict), f"{rel} must be a JSON object")

    name = data.get("name")
    require(isinstance(name, str) and name.strip(), f"{rel}.name must be a non-empty string")
    require(
        name not in RESERVED_MARKETPLACE_NAMES,
        f"{rel}.name {name!r} is reserved for Anthropic marketplaces; users cannot add it",
    )
    require(isinstance(data.get("owner"), dict), f"{rel}.owner must be an object")

    entries = data.get("plugins")
    require(isinstance(entries, list) and entries, f"{rel}.plugins must be a non-empty array")

    seen: list[str] = []
    for index, entry in enumerate(entries, 1):
        where = f"{rel}.plugins[{index}]"
        require(isinstance(entry, dict), f"{where} must be an object")
        entry_name = entry.get("name")
        require(
            isinstance(entry_name, str) and entry_name.strip(),
            f"{where}.name must be a non-empty string",
        )
        require(entry_name not in seen, f"{where}.name {entry_name!r} is declared twice")
        seen.append(entry_name)
        require(
            isinstance(entry.get("description"), str) and entry["description"].strip(),
            f"{where}.description must be a non-empty string",
        )

        source = entry.get("source")
        require(isinstance(source, str) and source, f"{where}.source must be a string path")

        if entry_name == BUNDLE:
            require(source == "./", f"{where}.source must be './' for the bundle entry")
            require(
                "skills" not in entry,
                f"{where} must not declare `skills`; the root plugin.json owns the bundle",
            )
            continue

        require(
            source == f"./skills/{entry_name}",
            f"{where}.source must be './skills/{entry_name}'",
        )
        skill_dir = ROOT / "skills" / entry_name
        require(skill_dir.is_dir(), f"{where}.source points at a missing directory")
        skill_md = skill_dir / "SKILL.md"
        require(skill_md.is_file(), f"{where}.source has no SKILL.md")
        declared = skill_name_in(skill_md)
        require(
            declared == entry_name,
            f"{where}.name is {entry_name!r} but skills/{entry_name}/SKILL.md declares {declared!r}",
        )
        # SKILL.md is at the plugin root, not under skills/, so the entry has to
        # say so; without this the plugin installs with zero skills.
        require(
            entry.get("skills") == ["."],
            f'{where}.skills must be ["."] — SKILL.md sits at the plugin root',
        )
        version = entry.get("version")
        require(
            isinstance(version, str) and bool(SEMVER.match(version)),
            f"{where}.version must be semver",
        )

    listed = sorted(n for n in seen if n != BUNDLE)
    require(BUNDLE in seen, f"{rel} is missing the {BUNDLE!r} bundle entry")
    require(
        listed == sorted(skills),
        "marketplace entries and skills/ disagree: "
        f"only in manifest={sorted(set(listed) - set(skills))}, "
        f"only in skills/={sorted(set(skills) - set(listed))}",
    )
    return len(entries)


# A hook command reaches into its plugin through this placeholder; Claude Code
# sets CLAUDE_PLUGIN_ROOT and Codex PLUGIN_ROOT, so the shipped commands spell
# `${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT}}`. Either name alone is accepted too.
PLUGIN_ROOT_PATH = re.compile(
    r"\$\{(?:CLAUDE_PLUGIN_ROOT(?::-\$\{PLUGIN_ROOT\})?|PLUGIN_ROOT)\}/([^\s\"']+)"
)


def validate_hooks_file(path: Path, plugin_root: Path) -> list[tuple[str, str, object]]:
    """Check one hooks.json and return its (event, command, timeout) entries.

    Plugin hooks run on every prompt; a command pointing at a renamed or
    deleted script fails in each session instead of in CI.
    """
    rel = path.relative_to(ROOT).as_posix()
    data = load_json(path)
    require(isinstance(data, dict), f"{rel} must be a JSON object")
    events = data.get("hooks")
    require(isinstance(events, dict) and events, f"{rel}.hooks must be a non-empty object")
    entries: list[tuple[str, str, object]] = []
    for event, groups in events.items():
        require(isinstance(groups, list) and groups, f"{rel}.hooks.{event} must be a non-empty array")
        for gi, group in enumerate(groups, 1):
            where = f"{rel}.hooks.{event}[{gi}]"
            require(isinstance(group, dict), f"{where} must be an object")
            hooks = group.get("hooks")
            require(isinstance(hooks, list) and hooks, f"{where}.hooks must be a non-empty array")
            for hi, hook in enumerate(hooks, 1):
                hwhere = f"{where}.hooks[{hi}]"
                require(isinstance(hook, dict), f"{hwhere} must be an object")
                require(hook.get("type") == "command", f"{hwhere}.type must be 'command'")
                command = hook.get("command")
                require(
                    isinstance(command, str) and command.strip(),
                    f"{hwhere}.command must be a non-empty string",
                )
                timeout = hook.get("timeout")
                require(
                    timeout is None
                    or (isinstance(timeout, (int, float)) and not isinstance(timeout, bool) and timeout > 0),
                    f"{hwhere}.timeout must be a positive number",
                )
                for target in PLUGIN_ROOT_PATH.findall(command):
                    resolved = (plugin_root / target).resolve()
                    require(
                        resolved.is_relative_to(plugin_root.resolve()),
                        f"{hwhere}.command points outside its plugin: {target}",
                    )
                    require(
                        resolved.is_file(),
                        f"{hwhere}.command runs a missing file: {resolved.relative_to(ROOT).as_posix()}",
                    )
                entries.append((event, command, timeout))
    return entries


def validate_hooks(skills: list[str]) -> int:
    """Validate the bundle's hooks files and each skill's own copies.

    The bundle plugin is served from the repository root and the per-skill
    plugin from skills/<name>, so one skill's hooks exist twice with different
    paths. They must stay the same hooks apart from that prefix. Claude Code
    reads hooks/hooks.json and Codex the hooks.codex.json its manifest names.
    """
    count = 0
    for file_name in ("hooks.json", "hooks.codex.json"):
        bundle_file = ROOT / "hooks" / file_name
        bundle = validate_hooks_file(bundle_file, ROOT) if bundle_file.is_file() else []
        count += bool(bundle)
        for name in skills:
            skill_file = SKILLS / name / "hooks" / file_name
            prefix = "}/skills/" + name + "/"
            bundled = [(e, c.replace(prefix, "}/"), t) for e, c, t in bundle if prefix in c]
            if not skill_file.is_file():
                require(
                    not bundled,
                    f"hooks/{file_name} runs skills/{name} but skills/{name}/hooks/{file_name} is missing; "
                    "the per-skill plugin would ship without its hooks",
                )
                continue
            own = validate_hooks_file(skill_file, SKILLS / name)
            count += 1
            require(
                sorted(own, key=repr) == sorted(bundled, key=repr),
                f"skills/{name}/hooks/{file_name} and the skills/{name} entries in hooks/{file_name} disagree",
            )
    return count


def validate_codex_manifests(skills: list[str]) -> int:
    """`.codex-plugin/plugin.json` beside a Claude manifest must describe the same plugin.

    Codex reads it instead of `.claude-plugin/plugin.json`; it exists to point
    Codex at hooks.codex.json, so the name and version have to follow the
    Claude side and its hooks file has to exist.
    """
    market = {entry["name"]: entry for entry in load_json(MARKETPLACE)["plugins"]}
    bundle = load_json(PLUGIN)
    count = 0
    for root, name, version in (
        (ROOT, BUNDLE, bundle.get("version")),
        *((SKILLS / skill, skill, market.get(skill, {}).get("version")) for skill in skills),
    ):
        path = root / ".codex-plugin" / "plugin.json"
        if not path.is_file():
            continue
        rel = path.relative_to(ROOT).as_posix()
        data = load_json(path)
        require(isinstance(data, dict), f"{rel} must be a JSON object")
        require(data.get("name") == name, f"{rel}.name must be {name!r}")
        require(
            data.get("version") == version,
            f"{rel}.version {data.get('version')!r} must match the Claude manifest's {version!r}",
        )
        hooks = data.get("hooks")
        if hooks is not None:
            require(
                isinstance(hooks, str) and hooks.startswith("./") and (root / hooks).is_file(),
                f"{rel}.hooks must be a ./ path to a file inside the plugin",
            )
        count += 1
    return count


# A skill's tests, evals and maintainer README do not change what an install
# runs, so editing only those needs no new version.
UNSHIPPED_DIRS = {"tests", "evals"}
UNSHIPPED_FILES = {"README.md"}


def git(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args], cwd=ROOT, capture_output=True, text=True, encoding="utf-8"
    )


def json_at(ref: str, path: Path) -> object | None:
    shown = git("show", f"{ref}:{path.relative_to(ROOT).as_posix()}")
    if shown.returncode != 0:
        return None
    try:
        return json.loads(shown.stdout)
    except json.JSONDecodeError:
        return None


def semver(version: object) -> tuple[int, ...] | None:
    if isinstance(version, str) and SEMVER.match(version):
        return tuple(int(part) for part in version.split("."))
    return None


def changed_skills(base: str) -> list[str]:
    diff = git("-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", base, "HEAD", "--", "skills/")
    if diff.returncode != 0:
        fail(f"git diff {base} HEAD failed: {diff.stderr.strip()}")
    names: set[str] = set()
    for line in diff.stdout.splitlines():
        parts = line.split("/")
        if len(parts) < 3:
            continue
        inner = parts[2:]
        if inner[0] in UNSHIPPED_DIRS or (len(inner) == 1 and inner[0] in UNSHIPPED_FILES):
            continue
        names.add(parts[1])
    return sorted(names)


def validate_version_bumps(base: str) -> int:
    """Shipped changes since `base` must raise the skill's and the bundle's version.

    Installs and plugin updates compare versions, so a change shipped under
    the old one never reaches anyone who already has it.
    """
    resolved = git("rev-parse", "--verify", "--quiet", f"{base}^{{commit}}")
    if resolved.returncode != 0:
        fail(f"--base {base!r} is not a commit in this repository")
    changed = changed_skills(base)
    if not changed:
        return 0

    head_market = {e["name"]: e for e in load_json(MARKETPLACE)["plugins"]}
    old = json_at(base, MARKETPLACE)
    base_market = (
        {e.get("name"): e for e in old.get("plugins", []) if isinstance(e, dict)}
        if isinstance(old, dict)
        else {}
    )
    problems = []
    for name in changed:
        if name not in head_market:
            continue
        before = base_market.get(name, {}).get("version")
        after = head_market[name].get("version")
        if semver(before) is not None and not semver(after) > semver(before):
            problems.append(
                f"skills/{name} changed since {base} but its version stayed {before} -> {after} "
                f"in {MARKETPLACE.relative_to(ROOT).as_posix()}"
                + (
                    f" and skills/{name}/.codex-plugin/plugin.json"
                    if (SKILLS / name / ".codex-plugin" / "plugin.json").is_file()
                    else ""
                )
            )
    old_bundle = json_at(base, PLUGIN)
    before = old_bundle.get("version") if isinstance(old_bundle, dict) else None
    after = load_json(PLUGIN).get("version")
    if semver(before) is not None and not semver(after) > semver(before):
        problems.append(
            f"{', '.join(changed)} changed since {base} but the bundle version stayed "
            f"{before} -> {after} in .claude-plugin/plugin.json and .codex-plugin/plugin.json"
        )
    if problems:
        for problem in problems:
            print(f"ERROR={problem}", file=sys.stderr)
        raise SystemExit(1)
    return len(changed)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--base",
        help="also require version bumps for skills whose shipped files changed in BASE..HEAD",
    )
    args = parser.parse_args()
    skills = sorted(d.name for d in SKILLS.iterdir() if (d / "SKILL.md").is_file())
    validate_bundle_plugin(skills)
    count = validate_marketplace(skills)
    hook_files = validate_hooks(skills)
    codex = validate_codex_manifests(skills)
    bumped = f", {validate_version_bumps(args.base)} skills changed since {args.base}" if args.base else ""
    print(
        f"OK plugin manifests ({count} marketplace entries, {len(skills)} skills, "
        f"{hook_files} hooks files, {codex} Codex manifests{bumped})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
