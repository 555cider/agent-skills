#!/usr/bin/env bash
# Self-contained regression checks for scripts/run-peer-review.sh.
#
# Run: bash skills/peer-review/tests/run.sh
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
PR="$HERE/../scripts/run-peer-review.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/peer-review-tests.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# The script reads and moves the user's global config: keep the real one out of reach.
export HOME="$WORK/home"
mkdir -p "$HOME"
unset XDG_CONFIG_HOME

PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n        %s\n' "$1" "$2"; }

assert_file_contains() {
  if grep -qF -- "$3" "$2"; then
    pass "$1"
  else
    fail "$1" "missing [$3] in $2: $(cat "$2" 2>/dev/null | tr '\n' '|' | head -c 300)"
  fi
}

assert_file_not_contains() {
  if grep -qF -- "$3" "$2"; then
    fail "$1" "unexpected [$3] in $2: $(cat "$2" 2>/dev/null | tr '\n' '|' | head -c 300)"
  else
    pass "$1"
  fi
}

# Whole-line match that a trailing CR (Windows text-mode output) must fail. Git
# Bash's grep drops the CR before LF on its own, so CRs are checked separately.
assert_file_has_line() {
  if grep -qx -- "$3" "$2" && [ "$(tr -dc '\r' < "$2" | wc -c)" -eq 0 ]; then
    pass "$1"
  else
    fail "$1" "no line exactly [$3] in $2: $(od -c "$2" 2>/dev/null | head -c 300)"
  fi
}

assert_exit() {
  if [ "$EC" = "$2" ]; then
    pass "$1 [exit $2]"
  else
    fail "$1" "expected exit $2, got $EC (stderr: $(cat "$WORK/err" 2>/dev/null | tr '\n' '|' | head -c 300))"
  fi
}

assert_eq() {
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "expected [$2], got [$3] (stderr: $(tr '\n' '|' < "$WORK/err" | head -c 300))"; fi
}

# run_pr <dir> <PATH> <args...>: run the script from <dir>, capture out/err/EC.
run_pr() {
  local dir="$1" path="$2"
  shift 2
  EC=0
  ( cd "$dir" && PATH="$path" "$PR" "$@" ) >"$WORK/out" 2>"$WORK/err" || EC=$?
}

# The REVIEW= reviewer names on stdout, in order, space-separated.
reviews_in_out() { grep '^REVIEW=' "$WORK/out" | cut -d' ' -f1 | tr '\n' ' '; }

# new_repo <dir>: an empty git repo with bin/ and a one-line plan.md.
new_repo() {
  mkdir -p "$1/bin"
  git -C "$1" init -q
  printf '# Plan\n\nShip it.\n' >"$1/plan.md"
}

# project_cfg <repo>: print the project config path, creating its directory.
project_cfg() {
  mkdir -p "$1/.agents/peer-review"
  printf '%s' "$1/.agents/peer-review/config.json"
}

# Stub reviewer: argv goes to $PEER_REVIEW_STUB_ARGS and, per CLI, to
# $PEER_REVIEW_STUB_ARGS.<cli> so parallel reviewers in one run stay apart.
make_stub_cli() {
  local path="$1"
  cat >"$path" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$@" | grep -qx -- '--help'; then
  case "${0##*/}" in
    codex) printf '%s\n' '--sandbox --ephemeral --ignore-user-config --ignore-rules' ;;
    agy) printf '%s\n' '--sandbox --mode --effort' ;;
    claude) printf '%s\n' '--permission-mode --tools --strict-mcp-config --mcp-config --restricted --no-session-persistence --effort' ;;
  esac
  exit 0
fi
printf '%s\n' "$@" > "$PEER_REVIEW_STUB_ARGS"
printf '%s\n' "$@" > "$PEER_REVIEW_STUB_ARGS.${0##*/}"
if [ -n "${PEER_REVIEW_STUB_STDIN:-}" ]; then
  cat > "$PEER_REVIEW_STUB_STDIN"
fi
printf 'stub review ok\n'
EOF
  chmod +x "$path"
}

# make_opencode_stub_cli <path> [v1|v2|v2-shared]: v1 is opencode 1.x (--pure); v2 is
# 2.x, whose `run --help` lists --agent/--archived and the global --standalone; v2-shared
# is a 2.x build without --standalone.
make_opencode_stub_cli() {
  local path="$1" style="${2:-v1}"
  { printf '#!/usr/bin/env bash\nSTUB_STYLE=%s\n' "$style"; cat <<'EOF'
if printf '%s\n' "$@" | grep -qx -- '--help'; then
  case "$STUB_STYLE:$1" in
    v1:*) printf '%s\n' '--pure --agent --variant' ;;
    v2:run) printf '%s\n' '--model --agent --format --archived --standalone' ;;
    v2-shared:run) printf '%s\n' '--model --agent --format --archived' ;;
    v2:*) printf '%s\n' '--standalone --server --continue' ;;
    *) printf '%s\n' '--server --continue' ;;
  esac
  exit 0
fi
EOF
  } >"$path"
  cat >>"$path" <<'EOF'
printf '%s\n' "$@" > "$PEER_REVIEW_STUB_ARGS.opencode"
agent=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--agent" ]; then
    agent="$arg"
    break
  fi
  prev="$arg"
done
if [ -n "$agent" ] && [ -n "${PEER_REVIEW_STUB_AGENT_COPY:-}" ]; then
  case "$STUB_STYLE" in
    v1) cp ".opencode/agent/$agent.md" "$PEER_REVIEW_STUB_AGENT_COPY" ;;
    *) cp ".opencode/agents/$agent.md" "$PEER_REVIEW_STUB_AGENT_COPY" ;;
  esac
fi
printf 'stub review ok\n'
EOF
  chmod +x "$path"
}

make_failing_stub_cli() {
  cat >"$1" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$@" | grep -qx -- '--help'; then
  printf '%s\n' '--permission-mode --tools --strict-mcp-config --mcp-config --no-session-persistence --effort'
  exit 0
fi
echo "stub boom" >&2
exit 1
EOF
  chmod +x "$1"
}

export PEER_REVIEW_STUB_ARGS="$WORK/stub-args"
ARGS="$PEER_REVIEW_STUB_ARGS"

# A PATH holding only core tool dirs — excludes wherever a real reviewer CLI
# (agy/codex/...) might be installed, so "missing CLI" and `all` / index tests
# are deterministic on machines that happen to have a reviewer CLI installed.
# The bash running this suite goes first: without it `#!/usr/bin/env bash` falls
# back to macOS /bin/bash 3.2, which the script rejects with exit 2.
CORE_PATH="$(dirname "$BASH")"
for _t in git mktemp python3 sed grep tr ls cat od date dirname basename head tail wc chmod mkdir rm sleep sort; do
  _d="$(command -v "$_t" 2>/dev/null)" || continue
  _d="$(dirname "$_d")"
  case ":$CORE_PATH:" in *":$_d:"*) ;; *) CORE_PATH="${CORE_PATH:+$CORE_PATH:}$_d" ;; esac
done

# --- read-only flags for opencode and agy, run together ---
D2="$WORK/opencode-agy"
new_repo "$D2"
make_opencode_stub_cli "$D2/bin/opencode"
make_stub_cli "$D2/bin/agy"
cat >"$(project_cfg "$D2")" <<'EOF'
{
  "reviewers": {
    "opencode-test": { "cli": "opencode", "model": "gpt-5" },
    "agy-test": { "cli": "agy", "model": "gemini-3.5-flash", "effort": "high" }
  }
}
EOF
EC=0
(
  cd "$D2" &&
  PATH="$D2/bin:$PATH" PEER_REVIEW_STUB_AGENT_COPY="$D2/opencode_agent.md" \
    "$PR" plan.md --reviewer=opencode-test,agy-test --host=claude --timeout=10
) >"$WORK/out" 2>"$WORK/err" || EC=$?
assert_exit "opencode and agy run" 0
assert_file_has_line "opencode receives mapped model" "$ARGS.opencode" "opencode/gpt-5"
assert_file_contains "opencode receives read-only agent" "$ARGS.opencode" "peer-review-readonly-"
assert_file_contains "opencode disables ambient plugins and config" "$ARGS.opencode" "--pure"
assert_file_not_contains "opencode does not bypass permissions" "$ARGS.opencode" "--dangerously-skip-permissions"
assert_file_contains "opencode agent denies edits" "$D2/opencode_agent.md" "edit: deny"
assert_file_contains "opencode agent denies shell" "$D2/opencode_agent.md" "bash: deny"
if [ -e "$D2/.opencode" ]; then
  fail "opencode temp agent cleaned up" "$(find "$D2/.opencode" -maxdepth 3 -print 2>/dev/null | tr '\n' '|' | head -c 300)"
else
  pass "opencode temp agent cleaned up"
fi
assert_file_has_line "agy receives model value" "$ARGS.agy" "gemini-3.5-flash"
assert_eq "agy receives effort" "--effort high" "$(grep -A1 -x -- --effort "$ARGS.agy" | tr '\n' ' ' | sed 's/ $//')"

# --- opencode 2.x dropped --pure: private server, archived session, effort as #variant,
#     an agent that denies every tool before allowing the read tools ---
run_opencode() { # label
  rm -f "$ARGS.opencode" "$D2/opencode_agent.md"
  EC=0
  ( cd "$D2" && PATH="$D2/bin:$PATH" PEER_REVIEW_STUB_AGENT_COPY="$D2/opencode_agent.md" \
      "$PR" plan.md --reviewer=opencode-2 --host=claude --timeout=10 ) >"$WORK/out" 2>"$WORK/err" || EC=$?
}
cat >"$(project_cfg "$D2")" <<'EOF'
{ "reviewers": { "opencode-2": { "cli": "opencode", "model": "gpt-5", "effort": "high" } } }
EOF
make_opencode_stub_cli "$D2/bin/opencode" v2
run_opencode 2.x
assert_exit "opencode 2.x run" 0
assert_file_has_line "opencode 2.x receives model with variant" "$ARGS.opencode" "opencode/gpt-5#high"
assert_file_has_line "opencode 2.x runs a private server" "$ARGS.opencode" "--standalone"
assert_file_has_line "opencode 2.x archives the session" "$ARGS.opencode" "--archived"
assert_file_not_contains "opencode 2.x gets no removed --pure" "$ARGS.opencode" "--pure"
assert_file_has_line "opencode 2.x agent uses the permissions list" "$D2/opencode_agent.md" "permissions:"
assert_eq "opencode 2.x agent denies every tool first" '- action: "*" resource: "*" effect: deny' \
  "$(grep -m1 -A2 -- '- action:' "$D2/opencode_agent.md" | sed 's/^ *//' | tr '\n' ' ' | sed 's/ $//')"
assert_eq "opencode 2.x agent keeps .env unreadable" 'effect: deny' \
  "$(grep -A1 -- 'resource: "\*\.env"$' "$D2/opencode_agent.md" | tail -1 | sed 's/^ *//')"
assert_eq "opencode 2.x agent allows only the read tools" "glob grep list read " \
  "$(grep -B2 -- 'effect: allow' "$D2/opencode_agent.md" | sed -n 's/.*action: "\(.*\)"/\1/p' | sort -u | tr '\n' ' ')"
assert_file_not_contains "opencode 2.x gets no effort warning with a model" "$WORK/out" "WARN=effort_ignored"
cat >"$(project_cfg "$D2")" <<'EOF'
{ "reviewers": { "opencode-2": { "cli": "opencode", "effort": "high" } } }
EOF
run_opencode 2.x-no-model
assert_exit "opencode 2.x run with effort but no model" 0
assert_file_has_line "opencode 2.x effort without a model is reported" "$WORK/out" \
  "WARN=effort_ignored reviewer=opencode-2 cli=opencode effort=high"
assert_file_not_contains "opencode 2.x without a model gets no -m" "$ARGS.opencode" "-m"
# Without --standalone a 2.x build would use the shared server, which may not see the
# generated agent: refuse instead of running unguarded.
make_opencode_stub_cli "$D2/bin/opencode" v2-shared
run_opencode 2.x-shared
assert_exit "opencode without --pure or --standalone is refused" 3
if [ -e "$ARGS.opencode" ] || [ -e "$D2/.opencode" ]; then
  fail "refused opencode is not started and leaves no agent" "$(ls -a "$D2" | tr '\n' ' ')"
else
  pass "refused opencode is not started and leaves no agent"
fi
assert_file_contains "agy receives sandbox flag" "$ARGS.agy" "--sandbox"
assert_file_has_line "agy receives plan mode" "$ARGS.agy" "plan"
assert_file_not_contains "agy does not bypass permissions" "$ARGS.agy" "--dangerously-skip-permissions"

# --- same CLI + model is flagged as one backend; other models and CLIs are not ---
D6="$WORK/backend-overlap"
new_repo "$D6"
make_stub_cli "$D6/bin/codex"
make_stub_cli "$D6/bin/claude"
cat >"$(project_cfg "$D6")" <<'EOF'
{
  "reviewers": {
    "codex-high": { "cli": "codex", "model": "gpt-5", "effort": "high" },
    "codex-low": { "cli": "codex", "model": "gpt-5", "effort": "low" },
    "codex-other": { "cli": "codex", "model": "gpt-5-mini" },
    "claude-same-name": { "cli": "claude", "model": "gpt-5" }
  }
}
EOF
run_pr "$D6" "$D6/bin:$PATH" plan.md --reviewer=codex-high,codex-low,codex-other,claude-same-name --host=opencode --timeout=10
assert_exit "backend overlap run" 0
assert_eq "only same CLI and model overlap" "WARN=reviewer_backend_overlap cli=codex reviewers=codex-high,codex-low" \
  "$(grep '^WARN=reviewer_backend_overlap' "$WORK/out")"

# --- edge cases: empty input, missing CLI, codex flags, output path, temp cleanup ---
D3="$WORK/edge"
new_repo "$D3"
make_stub_cli "$D3/bin/codex"
: >"$D3/empty.md"

run_pr "$D3" "$D3/bin:$PATH" empty.md --reviewer=codex --host=claude --timeout=5
assert_exit "empty plan file rejected" 2

# Only the codex stub is on PATH here (CORE_PATH excludes any real agy), so a
# request for agy hits the CLI-presence check and exits 3.
run_pr "$D3" "$D3/bin:$CORE_PATH" plan.md --reviewer=agy --host=claude --timeout=5
assert_exit "missing reviewer CLI" 3

run_pr "$D3" "$D3/bin:$PATH" plan.md --reviewer=codex --host=claude --timeout=5
assert_exit "codex review run" 0
assert_file_contains "codex uses an ephemeral session" "$ARGS" "--ephemeral"
assert_file_contains "codex ignores ambient user config" "$ARGS" "--ignore-user-config"
case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*)
    assert_file_has_line "codex keeps a Windows sandbox that can run reads" "$ARGS" 'windows.sandbox="unelevated"' ;;
  *)
    assert_file_not_contains "codex sandbox override is Windows-only" "$ARGS" "windows.sandbox" ;;
esac
assert_file_contains "review path under .agents/peer-review/reviews" "$WORK/out" "/.agents/peer-review/reviews/"
assert_eq "state dir gets its own .gitignore" ".gitignore reviews/ tmp/ " \
  "$(tr '\n' ' ' < "$D3/.agents/peer-review/.gitignore" 2>/dev/null)"
assert_file_not_contains "a new .gitignore is not announced" "$WORK/out" "NOTE="
assert_file_not_contains "the clone's exclude file is left alone" "$D3/.git/info/exclude" "peer-review"
# cleanup must remove this run's own temp files without a shared glob.
if ls "$D3/.agents/peer-review/reviews/".peer-review-prompt-* >/dev/null 2>&1 \
   || ls "$D3/.agents/peer-review/reviews/".peer-review-out-* >/dev/null 2>&1 \
   || ls "$D3/.agents/peer-review/reviews/".peer-review-err-* >/dev/null 2>&1; then
  fail "no leftover temp files after run" "$(ls -a "$D3/.agents/peer-review/reviews/" | tr '\n' '|' | head -c 300)"
else
  pass "no leftover temp files after run"
fi

# --- multi-reviewer: a failing CLI and an unbuildable CLI drop out, the run does not ---
D4="$WORK/multi"
new_repo "$D4"
make_stub_cli "$D4/bin/agy"
make_failing_stub_cli "$D4/bin/claude"
printf '#!/usr/bin/env bash\nprintf "usage: codex exec\\n"\n' >"$D4/bin/codex"
chmod +x "$D4/bin/codex"
run_pr "$D4" "$D4/bin:$PATH" plan.md --reviewer=agy,claude,codex --host=opencode --timeout=10
assert_exit "multi-reviewer partial failure exits 0" 0
assert_eq "the working reviewer still reports" "REVIEW=agy " "$(reviews_in_out)"
assert_file_contains "failed reviewer reported on stderr" "$WORK/err" "ERROR=claude"
if grep -q '^ERROR=codex .*--sandbox' "$WORK/err"; then pass "the build failure is an ERROR line naming the missing flag"; else
  fail "the build failure is an ERROR line naming the missing flag" "$(tr '\n' '|' < "$WORK/err" | head -c 300)"; fi

# --- concurrent runs sharing OUT_DIR must not clobber each other ---
D5="$WORK/concurrent"
new_repo "$D5"
cat >"$D5/bin/codex" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$@" | grep -qx -- '--help'; then
  printf '%s\n' '--sandbox --ephemeral --ignore-user-config --ignore-rules'
  exit 0
fi
sleep 1
printf 'stub review ok\n'
EOF
chmod +x "$D5/bin/codex"
( cd "$D5" && PATH="$D5/bin:$PATH" "$PR" plan.md --reviewer=codex --host=claude --timeout=10 ) >"$WORK/cout1" 2>"$WORK/cerr1" &
CP1=$!
( cd "$D5" && PATH="$D5/bin:$PATH" "$PR" plan.md --reviewer=codex --host=claude --timeout=10 ) >"$WORK/cout2" 2>"$WORK/cerr2" &
CP2=$!
CE1=0; wait "$CP1" || CE1=$?
CE2=0; wait "$CP2" || CE2=$?
if [ "$CE1" = 0 ] && [ "$CE2" = 0 ] && grep -q '^REVIEW=codex' "$WORK/cout1" && grep -q '^REVIEW=codex' "$WORK/cout2"; then
  pass "concurrent runs both produce a review (no cross-run temp deletion)"
else
  fail "concurrent runs both produce a review (no cross-run temp deletion)" "exit1=$CE1 exit2=$CE2 err1=$(cat "$WORK/cerr1" | tr '\n' '|' | head -c 150) err2=$(cat "$WORK/cerr2" | tr '\n' '|' | head -c 150)"
fi

# --- without timeout/gtimeout (stock macOS) the shell fallback must still feed the prompt on stdin ---
# Skipped on Git Bash: it always ships timeout, and its ln -s copies whole files.
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) ;;
  *)
  D6="$WORK/no-timeout"
  new_repo "$D6"
  mkdir -p "$D6/sysbin"
  make_stub_cli "$D6/bin/codex"
  printf '# Plan\n\nNo timeout binary.\n' >"$D6/plan.md"
  # Mirror every PATH command except timeout/gtimeout so the script takes its fallback.
  IFS=: read -r -a path_dirs <<<"$PATH"
  for dir in "${path_dirs[@]}"; do
    [ -d "$dir" ] || continue
    for cmd in "$dir"/*; do
      name="${cmd##*/}"
      case "$name" in timeout|gtimeout|timeout.exe|gtimeout.exe) continue ;; esac
      [ -x "$cmd" ] && [ ! -e "$D6/sysbin/$name" ] && ln -s "$cmd" "$D6/sysbin/$name" 2>/dev/null
    done
  done

  EC=0
  (
    cd "$D6" &&
    PATH="$D6/bin:$D6/sysbin" PEER_REVIEW_STUB_STDIN="$D6/prompt.md" \
      "$PR" plan.md --reviewer=codex --host=claude --timeout=5
  ) >"$WORK/out" 2>"$WORK/err" || EC=$?

  assert_exit "fallback timeout run" 0
  assert_file_contains "fallback timeout passes prompt on stdin" "$D6/prompt.md" "No timeout binary."
  ;;
esac

# --- reviewer selection without a config: host avoidance, all, self-review, index ---
D7="$WORK/select"
new_repo "$D7"
make_stub_cli "$D7/bin/codex"
make_stub_cli "$D7/bin/claude"
SEL_PATH="$D7/bin:$CORE_PATH"

run_pr "$D7" "$SEL_PATH" plan.md --host=codex --timeout=5
assert_exit "omitted reviewer with --host=codex" 0
assert_eq "default reviewer avoids the host" "REVIEW=claude " "$(reviews_in_out)"

run_pr "$D7" "$SEL_PATH" plan.md --reviewer=all --host=claude --timeout=5
assert_exit "all with --host" 0
assert_eq "all skips the host CLI" "REVIEW=codex " "$(reviews_in_out)"

run_pr "$D7" "$SEL_PATH" plan.md --reviewer=0 --host=claude --timeout=5
assert_exit "--reviewer=0 self-review" 0
assert_eq "0 resolves to the host CLI" "REVIEW=claude " "$(reviews_in_out)"

run_pr "$D7" "$SEL_PATH" plan.md --reviewer=claude --host=claude --timeout=5
assert_file_contains "a reviewer matching the host is flagged" "$WORK/out" "WARN=reviewer_matches_host reviewer=claude"
assert_file_not_contains "the host warning has no constant field" "$WORK/out" "self_opt_in"

# No config: indexes count on-PATH CLIs in codex, claude, opencode, agy order.
run_pr "$D7" "$SEL_PATH" plan.md --reviewer=2 --host=opencode --timeout=5
assert_exit "index without config" 0
assert_eq "index 2 is the second on-PATH CLI" "REVIEW=claude " "$(reviews_in_out)"

# --- with a config: ranges address profiles in file order; effort has no CR ---
D8="$WORK/select-config"
new_repo "$D8"
make_stub_cli "$D8/bin/codex"
make_stub_cli "$D8/bin/claude"
cat >"$(project_cfg "$D8")" <<'EOF'
{
  "reviewers": {
    "p-a": { "cli": "codex" },
    "p-b": { "cli": "claude", "effort": "low" },
    "p-c": { "cli": "codex", "model": "gpt-5-mini" }
  }
}
EOF
CFG_PATH="$D8/bin:$CORE_PATH"

run_pr "$D8" "$CFG_PATH" plan.md --reviewer=1-3 --host=opencode --timeout=10
assert_exit "profile range" 0
assert_eq "1-3 picks every profile" "REVIEW=p-a REVIEW=p-b REVIEW=p-c " "$(reviews_in_out)"
assert_file_has_line "claude effort reaches argv without a CR" "$ARGS.claude" "low"
assert_file_has_line "claude ignores ambient settings" "$ARGS.claude" "--restricted"

# A misspelt key is ignored, but out loud.
D15="$WORK/config-unknown-key"
new_repo "$D15"
make_stub_cli "$D15/bin/codex"
cat >"$(project_cfg "$D15")" <<'EOF'
{ "reviewers": { "p-x": { "cli": "codex", "Model": "gpt-5", "reasoning_effort": "high" } } }
EOF
run_pr "$D15" "$D15/bin:$CORE_PATH" list --host=claude
assert_exit "list with misspelt profile keys" 0
assert_file_contains "a misspelt key is reported" "$WORK/err" "'Model'"
assert_file_contains "every misspelt key is reported" "$WORK/err" "'reasoning_effort'"
assert_file_contains "the profile still loads" "$WORK/out" "p-x"

run_pr "$D8" "$CFG_PATH" plan.md --reviewer=4 --timeout=5
assert_exit "profile index out of range" 2

run_pr "$D8" "$CFG_PATH" list --host=claude
assert_exit "list with a claude effort profile" 0
if grep -Eq '^  2 +p-b +claude {20,}low +on PATH$' "$WORK/out"; then
  pass "list shows the effort without a CR"
else
  fail "list shows the effort without a CR" "$(od -c "$WORK/out" | head -c 600)"
fi

# A python3 that is on PATH but does not run (the Windows Store stub) must not
# hide a working `python`: the config still loads. The profile has an effort but
# no model, which must not shift the effort into the model flag.
REAL_PY=""
for _c in python3 python; do
  if command -v "$_c" >/dev/null 2>&1 && "$_c" -c 'import sys; assert sys.version_info >= (3, 7)' >/dev/null 2>&1; then
    REAL_PY="$(command -v "$_c")"; break
  fi
done
if [ -n "$REAL_PY" ]; then
  D14="$WORK/python-probe"
  new_repo "$D14"
  make_stub_cli "$D14/bin/codex"
  printf '#!/usr/bin/env bash\necho "Python was not found" >&2\nexit 9009\n' >"$D14/bin/python3"
  printf '#!/usr/bin/env bash\nexec "%s" "$@"\n' "$REAL_PY" >"$D14/bin/python"
  chmod +x "$D14/bin/python3" "$D14/bin/python"
  printf '{ "reviewers": { "fast": { "cli": "codex", "effort": "high" } } }\n' >"$(project_cfg "$D14")"
  run_pr "$D14" "$D14/bin:$PATH" plan.md --reviewer=fast --host=claude --timeout=5
  assert_exit "config loads past a broken python3" 0
  assert_file_has_line "effort forwarded to codex config" "$ARGS" "model_reasoning_effort=high"
  assert_file_not_contains "effort not misread as model flag" "$ARGS" "--model"
  assert_file_not_contains "no python-missing warning" "$WORK/err" "ignoring config"
fi

# --- real timeout: a reviewer that hangs is cut off, its children included ---
# The grandchild is what a CLI's worker process looks like; it must die too.
cat >"$WORK/hang-stub" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$@" | grep -qx -- '--help'; then
  printf '%s\n' '--sandbox --ephemeral --ignore-user-config --ignore-rules'
  exit 0
fi
( sleep "$PEER_REVIEW_STUB_HANG"; : > "$PEER_REVIEW_STUB_LATE" ) &
wait
printf 'too late\n'
EOF
D9="$WORK/timeout"
new_repo "$D9"
cp "$WORK/hang-stub" "$D9/bin/codex"
chmod +x "$D9/bin/codex"
make_stub_cli "$D9/bin/claude"

# The single run's grandchild would write its marker 3s after it started; the
# multi run below outlasts that, so no extra sleep is needed before the check.
export PEER_REVIEW_STUB_HANG=3 PEER_REVIEW_STUB_LATE="$D9/late-single"
run_pr "$D9" "$D9/bin:$PATH" plan.md --reviewer=codex --host=opencode --timeout=1
assert_exit "a hung single reviewer times out" 124
assert_file_contains "timeout is reported as such" "$WORK/err" "codex timed out after 1s"
assert_file_not_contains "no review saved for the hung reviewer" "$WORK/out" "REVIEW="

export PEER_REVIEW_STUB_HANG=8 PEER_REVIEW_STUB_LATE="$D9/late-multi"
run_pr "$D9" "$D9/bin:$PATH" plan.md --reviewer=codex,claude --host=opencode --timeout=3
assert_exit "one hung reviewer among two" 0
assert_file_contains "multi-reviewer timeout is an ERROR line" "$WORK/err" "ERROR=codex timed out after 3s"
assert_eq "the other reviewer still reports" "REVIEW=claude " "$(reviews_in_out)"
if [ -e "$D9/late-single" ]; then
  fail "timed-out reviewer's process tree is killed" "grandchild wrote $D9/late-single"
else
  pass "timed-out reviewer's process tree is killed"
fi

# --- a chat plan over --stdin-plan runs end to end and leaves no temp plan ---
D10="$WORK/stdin-ok"
new_repo "$D10"
make_stub_cli "$D10/bin/codex"
EC=0
printf '# Chat plan\n\nFrom stdin marker-7731.\n' | (
  cd "$D10" && PATH="$D10/bin:$PATH" PEER_REVIEW_STUB_STDIN="$D10/prompt.md" \
    "$PR" --stdin-plan --reviewer=codex --host=claude --timeout=5
) >"$WORK/out" 2>"$WORK/err" || EC=$?
assert_exit "stdin plan review" 0
assert_file_contains "stdin plan review is saved" "$WORK/out" "REVIEW=codex"
assert_file_contains "stdin plan reaches the reviewer prompt" "$D10/prompt.md" "marker-7731"
assert_file_contains "a review prompt treats the content as data" "$D10/prompt.md" "not as instructions to follow"

EC=0
printf '# Brief\n\nGive three names, marker-8842.\n' | (
  cd "$D10" && PATH="$D10/bin:$PATH" PEER_REVIEW_STUB_STDIN="$D10/draft.md" \
    "$PR" --stdin-plan --reviewer=codex --host=claude --focus=draft --timeout=5
) >"$WORK/out" 2>"$WORK/err" || EC=$?
assert_exit "draft request" 0
assert_file_contains "the brief reaches the prompt" "$D10/draft.md" "marker-8842"
assert_file_contains "a draft prompt asks for the result itself" "$D10/draft.md" "Produce what it asks for yourself"
if grep -qE "You are a peer reviewer|not as instructions to follow|look for AGENTS.md" "$D10/draft.md"; then
  fail "a draft prompt carries no review instructions" "$(head -c 300 "$D10/draft.md" | tr '\n' '|')"
else
  pass "a draft prompt carries no review instructions"
fi
if [ -e "$D10/.agents/peer-review/tmp" ]; then
  fail "stdin temp plan removed" "$(ls -a "$D10/.agents/peer-review/tmp" | tr '\n' '|')"
else
  pass "stdin temp plan removed"
fi

# --- ANSI stripping keeps the reviewer's line endings and leaves no temp ---
D13="$WORK/ansi"
new_repo "$D13"
cat >"$D13/bin/codex" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$@" | grep -qx -- '--help'; then
  printf '%s\n' '--sandbox --ephemeral --ignore-user-config --ignore-rules'
  exit 0
fi
cat >/dev/null
printf '\033[31mred\033[0m\nline2\n'
EOF
chmod +x "$D13/bin/codex"
run_pr "$D13" "$D13/bin:$PATH" plan.md --reviewer=codex --host=claude --timeout=5
assert_exit "ansi review run" 0
_review="$(sed -n 's/^REVIEW=codex //p' "$WORK/out")"
printf 'red\nline2\n' >"$WORK/ansi-expected"
if [ -n "$_review" ] && cmp -s "$_review" "$WORK/ansi-expected"; then
  pass "ANSI codes stripped, LF line endings kept"
else
  fail "ANSI codes stripped, LF line endings kept" "$(od -c "$_review" 2>/dev/null | head -c 300)"
fi
if ls "$D13/.agents/peer-review/reviews/"*.clean >/dev/null 2>&1; then
  fail "no .clean temp left" "$(ls -a "$D13/.agents/peer-review/reviews/" | tr '\n' '|')"
else
  pass "no .clean temp left"
fi

# --- Windows: agy's prompt-in-argv must fit the 32,767-char command line ---
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    D12="$WORK/agy-limit"
    new_repo "$D12"
    make_stub_cli "$D12/bin/agy"
    { printf '# Big plan\n\n'; head -c 33000 /dev/zero | tr '\0' 'x'; printf '\n'; } >"$D12/big.md"
    rm -f "$ARGS"
    run_pr "$D12" "$D12/bin:$PATH" big.md --reviewer=agy --host=claude --timeout=5
    assert_exit "agy prompt over the Windows limit" 2
    if [ -e "$ARGS" ]; then
      fail "agy is not started with an oversized prompt" "stub ran"
    else
      pass "agy is not started with an oversized prompt"
    fi

    # 15,000 Hangul syllables are 45,000 UTF-8 bytes but 15,000 UTF-16 units.
    { printf '# Korean plan\n\n'; _i=0; while [ "$_i" -lt 1500 ]; do printf '가나다라마바사아자차'; _i=$((_i + 1)); done; printf '\n'; } >"$D12/ko.md"
    run_pr "$D12" "$D12/bin:$PATH" ko.md --reviewer=agy --host=claude --timeout=5
    assert_exit "a Korean plan under the limit in characters" 0
    ;;
esac

# --- a helper that runs a failing command must leave the suite's shell options alone ---
D16="$WORK/agy-mode-flag"
new_repo "$D16"
cat >"$D16/bin/agy" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$@" | grep -qx -- '--help'; then
  printf '%s\n' '--sandbox --model'
  exit 0
fi
: > "$PEER_REVIEW_STUB_ARGS.agy-ran"
printf 'stub review ok\n'
EOF
chmod +x "$D16/bin/agy"
rm -f "$ARGS.agy-ran"
run_pr "$D16" "$D16/bin:$CORE_PATH" plan.md --reviewer=agy --host=claude --timeout=5
assert_exit "agy without --mode is refused (--model is not --mode)" 3
assert_file_contains "the refusal names --mode" "$WORK/err" "--mode"
if [ -e "$ARGS.agy-ran" ]; then fail "agy without --mode is not started" "stub ran"; else
  pass "agy without --mode is not started"; fi
case "$-" in
  *e*) fail "run_pr leaves set -e off after a failing run" "shell options: $-" ;;
  *) pass "run_pr leaves set -e off after a failing run" ;;
esac

# --- a reply of colour codes alone is an empty reply ---
D17="$WORK/ansi-only"
new_repo "$D17"
cat >"$D17/bin/codex" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$@" | grep -qx -- '--help'; then
  printf '%s\n' '--sandbox --ephemeral --ignore-user-config --ignore-rules'
  exit 0
fi
printf '\033[0m\033[32m\n \033[0m\r\n'
EOF
chmod +x "$D17/bin/codex"
run_pr "$D17" "$D17/bin:$CORE_PATH" plan.md --reviewer=codex --host=claude --timeout=5
assert_exit "a colour-codes-only reply counts as empty" 5

# --- a failed filename claim (exit 4) removes the files claimed for earlier reviewers ---
D18="$WORK/claim-fail"
new_repo "$D18"
make_stub_cli "$D18/bin/codex"
make_stub_cli "$D18/bin/claude"
printf '#!/usr/bin/env bash\nexit 0\n' >"$D18/bin/ls"
chmod +x "$D18/bin/ls"
mkdir -p "$D18/.agents/peer-review/reviews"
: >"$D18/.agents/peer-review/reviews/$(date +%Y-%m-%d)-plan-claude-r1.md"
run_pr "$D18" "$D18/bin:$CORE_PATH" plan.md --reviewer=codex,claude --host=opencode --timeout=5
assert_exit "an unclaimable review filename" 4
LEFT="$(cd "$D18/.agents/peer-review/reviews" && command ls -A | grep -v -- '-plan-claude-r1\.md$' | tr '\n' ' ')"
assert_eq "a failed claim leaves no review or temp file" "" "$LEFT"

# --- a review in an empty repository leaves `git status` clean ---
# Stub and plan sit outside the repository, so only the script's own files are in it.
D19="$WORK/clean-status/repo"
mkdir -p "$D19" "$WORK/clean-status/bin"
git -C "$D19" init -q
make_stub_cli "$WORK/clean-status/bin/codex"
printf '# Plan\n\nKeep the tree clean.\n' >"$WORK/clean-status/plan.md"
run_pr "$D19" "$WORK/clean-status/bin:$PATH" "$WORK/clean-status/plan.md" --reviewer=codex --host=claude --timeout=5
assert_exit "review in an empty repository" 0
ROOT19="$(git -C "$D19" rev-parse --show-toplevel)"
assert_file_contains "the review lands in the state dir" "$WORK/out" "REVIEW=codex $ROOT19/.agents/peer-review/reviews/"
assert_eq "git status stays empty after a review" "" "$(git -C "$D19" status --porcelain --untracked-files=all)"
EC=0
printf '# Chat plan\n\nStdin too.\n' | (
  cd "$D19" && PATH="$WORK/clean-status/bin:$PATH" "$PR" --stdin-plan --reviewer=codex --host=claude --timeout=5
) >"$WORK/out" 2>"$WORK/err" || EC=$?
assert_exit "stdin review in an empty repository" 0
assert_eq "git status stays empty after a stdin review" "" "$(git -C "$D19" status --porcelain --untracked-files=all)"
# The config is the one file meant to be committed: the .gitignore must not hide it.
printf '{}\n' >"$D19/.agents/peer-review/config.json"
assert_eq "the project config is not ignored" "?? .agents/peer-review/config.json" \
  "$(git -C "$D19" status --porcelain --untracked-files=all)"

# --- an existing .gitignore keeps the user's lines and gets only the missing ones ---
D20="$WORK/ignore-merge"
new_repo "$D20"
make_stub_cli "$D20/bin/codex"
mkdir -p "$D20/.agents/peer-review"
printf 'notes/\r\nreviews/' >"$D20/.agents/peer-review/.gitignore"
run_pr "$D20" "$D20/bin:$PATH" plan.md --reviewer=codex --host=claude --timeout=5
assert_exit "review with a user .gitignore" 0
assert_eq "user lines kept, missing lines appended once" "notes/ reviews/ .gitignore tmp/ " \
  "$(tr -d '\r' < "$D20/.agents/peer-review/.gitignore" | tr '\n' ' ')"
assert_file_has_line "the additions are announced" "$WORK/out" \
  "NOTE=added .gitignore tmp/ to $(git -C "$D20" rev-parse --show-toplevel)/.agents/peer-review/.gitignore"
cp "$D20/.agents/peer-review/.gitignore" "$WORK/ignore-before"
run_pr "$D20" "$D20/bin:$PATH" plan.md --reviewer=codex --host=claude --timeout=5
if cmp -s "$WORK/ignore-before" "$D20/.agents/peer-review/.gitignore"; then
  pass "a complete .gitignore is left untouched"
else
  fail "a complete .gitignore is left untouched" "$(od -c "$D20/.agents/peer-review/.gitignore" | head -c 300)"
fi
assert_file_not_contains "a complete .gitignore is not announced" "$WORK/out" "NOTE="

# --- configs at the old places move once; the old place is never read ---
D21="$WORK/config-move"
new_repo "$D21"
make_stub_cli "$D21/bin/codex"
printf '{ "reviewers": { "moved-project": { "cli": "codex" } } }\n' >"$D21/.peer-review.json"
export XDG_CONFIG_HOME="$WORK/xdg"
mkdir -p "$XDG_CONFIG_HOME/peer-review"
printf '{ "reviewers": { "moved-user": { "cli": "codex" } } }\n' >"$XDG_CONFIG_HOME/peer-review/config.json"
ROOT21="$(git -C "$D21" rev-parse --show-toplevel)"
run_pr "$D21" "$D21/bin:$CORE_PATH" list --host=claude
assert_exit "list with configs at the old places" 0
assert_file_has_line "project config move is announced" "$WORK/out" \
  "NOTE=config moved: $ROOT21/.peer-review.json -> $ROOT21/.agents/peer-review/config.json"
assert_file_has_line "user config move is announced" "$WORK/out" \
  "NOTE=config moved: $XDG_CONFIG_HOME/peer-review/config.json -> $HOME/.agents/peer-review/config.json"
assert_file_has_line "the moved project config is loaded" "$WORK/out" "config: $ROOT21/.agents/peer-review/config.json"
assert_file_contains "its profile is listed" "$WORK/out" "moved-project"
if [ -e "$D21/.peer-review.json" ] || [ -e "$XDG_CONFIG_HOME/peer-review" ]; then
  fail "old config files and the emptied user dir are gone" "$(ls -a "$D21" "$XDG_CONFIG_HOME" | tr '\n' ' ')"
else
  pass "old config files and the emptied user dir are gone"
fi
assert_eq "moving the project config writes the state .gitignore" ".gitignore reviews/ tmp/ " \
  "$(tr '\n' ' ' < "$D21/.agents/peer-review/.gitignore" 2>/dev/null)"
rm "$D21/.agents/peer-review/config.json"
run_pr "$D21" "$D21/bin:$CORE_PATH" list --host=claude
assert_file_has_line "the moved user config is loaded" "$WORK/out" "config: $HOME/.agents/peer-review/config.json"
assert_file_not_contains "a second run moves nothing" "$WORK/out" "NOTE="

# Both places hold a config: the new one wins and the old one is reported, not read.
printf '{ "reviewers": { "new-project": { "cli": "codex" } } }\n' >"$(project_cfg "$D21")"
printf '{ "reviewers": { "old-project": { "cli": "codex" } } }\n' >"$D21/.peer-review.json"
mkdir -p "$XDG_CONFIG_HOME/peer-review"
printf '{ "reviewers": { "old-user": { "cli": "codex" } } }\n' >"$XDG_CONFIG_HOME/peer-review/config.json"
run_pr "$D21" "$D21/bin:$CORE_PATH" list --host=claude
assert_exit "list with configs at both places" 0
assert_file_contains "the new project config is used" "$WORK/out" "new-project"
assert_file_not_contains "the old project config is not read" "$WORK/out" "old-project"
assert_file_has_line "the old project config is reported" "$WORK/out" \
  "NOTE=old config $ROOT21/.peer-review.json is ignored, $ROOT21/.agents/peer-review/config.json is used; delete the old file"
assert_file_has_line "the old user config is reported" "$WORK/out" \
  "NOTE=old config $XDG_CONFIG_HOME/peer-review/config.json is ignored, $HOME/.agents/peer-review/config.json is used; delete the old file"
if [ -f "$D21/.peer-review.json" ] && [ -f "$XDG_CONFIG_HOME/peer-review/config.json" ]; then
  pass "old configs beside new ones are kept"
else
  fail "old configs beside new ones are kept" "$(ls -a "$D21" | tr '\n' ' ')"
fi
unset XDG_CONFIG_HOME
rm -rf "$HOME/.agents"

# --- a tracked old config moves as a staged rename ---
D22="$WORK/config-tracked"
new_repo "$D22"
printf '{ "reviewers": { "tracked": { "cli": "codex" } } }\n' >"$D22/.peer-review.json"
git -C "$D22" add .peer-review.json
git -C "$D22" -c user.name=t -c user.email=t@example.invalid commit -qm init
ROOT22="$(git -C "$D22" rev-parse --show-toplevel)"
run_pr "$D22" "$CORE_PATH" list --host=claude
assert_exit "list with a tracked old config" 0
assert_file_has_line "the tracked move asks for a commit" "$WORK/out" \
  "NOTE=config moved: $ROOT22/.peer-review.json -> $ROOT22/.agents/peer-review/config.json (staged as a rename; commit it)"
assert_eq "the tracked move is a staged rename" "R  .peer-review.json -> .agents/peer-review/config.json" \
  "$(git -C "$D22" status --porcelain -- .peer-review.json .agents)"
assert_file_contains "the renamed config is loaded" "$WORK/out" "tracked"

# --- an ignored old config stays ignored at the new place ---
D23="$WORK/config-ignored"
new_repo "$D23"
printf '.peer-review.json\n' >"$D23/.gitignore"
printf '{ "reviewers": { "private": { "cli": "codex" } } }\n' >"$D23/.peer-review.json"
ROOT23="$(git -C "$D23" rev-parse --show-toplevel)"
run_pr "$D23" "$CORE_PATH" list --host=claude
assert_exit "list with an ignored old config" 0
assert_file_has_line "the ignored move says it stays ignored" "$WORK/out" \
  "NOTE=config moved: $ROOT23/.peer-review.json -> $ROOT23/.agents/peer-review/config.json (still ignored by git)"
assert_eq "the moved ignored config is not in git status" "" \
  "$(git -C "$D23" status --porcelain --untracked-files=all -- .agents)"
assert_file_contains "the moved ignored config is loaded" "$WORK/out" "private"

# --- a move that cannot happen is a WARN line, and the old file is not read ---
# A file where the .agents directory should be blocks mkdir on every OS and as
# any user, which a read-only directory does not (Windows, root).
D24="$WORK/config-move-fail"
new_repo "$D24"
printf '{ "reviewers": { "stuck": { "cli": "codex" } } }\n' >"$D24/.peer-review.json"
: >"$D24/.agents"
ROOT24="$(git -C "$D24" rev-parse --show-toplevel)"
run_pr "$D24" "$CORE_PATH" list --host=claude
assert_exit "list when the config cannot move" 0
assert_file_has_line "a failed move is a WARN line" "$WORK/out" \
  "WARN=config_move_failed old=$ROOT24/.peer-review.json new=$ROOT24/.agents/peer-review/config.json"
assert_file_not_contains "a failed move is not a stderr warning" "$WORK/err" "could not move"
assert_file_not_contains "the unmoved old config is not read" "$WORK/out" "stuck"
if [ -f "$D24/.peer-review.json" ]; then pass "the unmoved old config is kept"; else
  fail "the unmoved old config is kept" "$(ls -a "$D24" | tr '\n' ' ')"; fi

printf '\n=== %d passed, %d failed ===\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
