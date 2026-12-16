#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if python3 -c 'import sys' >/dev/null 2>&1; then PY=python3; else PY=python; fi

export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
mkdir -p "$repo/tests" "$repo/.claude-plugin" "$repo/skills/demo/tests"
cp "$ROOT/tests/validate-plugin-manifests.py" "$repo/tests/"
printf -- '---\nname: demo\ndescription: demo skill\n---\nbody\n' >"$repo/skills/demo/SKILL.md"
printf 'test\n' >"$repo/skills/demo/tests/run.sh"
printf 'notes\n' >"$repo/skills/demo/README.md"

manifests() {
  cat >"$repo/.claude-plugin/plugin.json" <<EOF
{"name": "agent-skills", "version": "$1", "description": "bundle"}
EOF
  cat >"$repo/.claude-plugin/marketplace.json" <<EOF
{"name": "test-market", "owner": {"name": "test"}, "plugins": [
  {"name": "agent-skills", "source": "./", "description": "bundle"},
  {"name": "demo", "source": "./skills/demo", "skills": ["."], "version": "$2", "description": "demo"}
]}
EOF
}

manifests 1.0.0 1.0.0
git -C "$repo" init -q
git -C "$repo" config core.autocrlf false
git -C "$repo" add -A
git -C "$repo" commit -qm base
base="$(git -C "$repo" rev-parse HEAD)"

status=0
check() {
  local label="$1" expected="$2" actual=0
  git -C "$repo" add -A
  git -C "$repo" commit -qm "$label"
  "$PY" "$repo/tests/validate-plugin-manifests.py" --base "$base" >"$tmp/out" 2>&1 || actual=$?
  if { [ "$expected" = pass ] && [ "$actual" -eq 0 ]; } || { [ "$expected" = fail ] && [ "$actual" -ne 0 ] && grep -q "version stayed" "$tmp/out"; }; then
    echo "PASS  $label"
  else
    echo "FAIL  $label (expected $expected, exit $actual)"
    cat "$tmp/out"
    status=1
  fi
  git -C "$repo" reset -q --hard "$base"
}

printf 'test 2\n' >>"$repo/skills/demo/tests/run.sh"
printf 'notes 2\n' >>"$repo/skills/demo/README.md"
check "only tests and README changed, no bump" pass

printf 'more\n' >>"$repo/skills/demo/SKILL.md"
check "SKILL.md changed, no bump" fail

printf 'more\n' >>"$repo/skills/demo/SKILL.md"
manifests 1.0.0 1.0.1
check "SKILL.md changed, skill bumped but not the bundle" fail

mkdir -p "$repo/skills/demo/scripts"
printf 'tool\n' >"$repo/skills/demo/scripts/tool.sh"
manifests 1.1.0 1.0.1
check "script added, skill and bundle bumped" pass

exit "$status"
