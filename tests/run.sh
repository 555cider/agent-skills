#!/usr/bin/env bash
# Self-contained regression checks for the screen-map skill.
#
# Run: bash skills/screen-map/tests/run.sh
#
# Windows note: never use process substitution (`--config <(printf ...)`). Node on
# Windows resolves /proc/<pid>/fd/N to C:\proc\... and cannot open it, which is how
# the ui-audit suite once lost 24 cases. Write real files instead.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
CLI="$HERE/../scripts/screen-map.mjs"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/screen-map-tests.XXXXXX")"
SERVER_PID=""
trap '[ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null; rm -rf "$WORK"' EXIT

# Every launched Chrome gets a temporary profile that must be gone when the command ends;
# on Windows a launcher-only kill left the renderers holding it open.
count_profiles() { find "${TMPDIR:-/tmp}" -maxdepth 1 -type d -name 'screen-map-profile-*' | wc -l; }
PROFILES_BEFORE="$(count_profiles)"

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n        %s\n' "$1" "$2"; }

# A sub-suite reports its own `N passed, M failed`; folding that into one PASS hid the
# real size of this suite — 11 lines standing in for well over a hundred assertions, so
# a regression that killed thirty of them still read as one failure.
run_suite() { # name, command...
  local name="$1"; shift
  local status tally
  "$@" > "$WORK/$name.log" 2>&1
  status=$?
  sed 's/^/    /' "$WORK/$name.log"
  tally="$(grep -oE '^[0-9]+ passed, [0-9]+ failed$' "$WORK/$name.log" | tail -1)"
  if [ -n "$tally" ]; then
    PASS=$((PASS + ${tally%% *}))
    FAIL=$((FAIL + $(printf '%s' "$tally" | sed 's/.*, \([0-9]*\) failed/\1/')))
    printf '%s  %s (%s)\n' "$([ "$status" -eq 0 ] && echo PASS || echo FAIL)" "$name" "$tally"
  elif [ "$status" -eq 0 ]; then
    pass "$name"
  else
    fail "$name" "see output above"
  fi
}

# Containers run as root as a matter of course, and Chrome cannot sandbox itself there.
# Say so once and run unsandboxed, rather than letting every browser check below fail —
# or, worse, be skipped as though this machine had no Chrome at all.
if [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
  export SCREEN_MAP_NO_SANDBOX=1
  printf 'note: running as root — Chrome cannot sandbox itself, so the suite runs it unsandboxed.\n\n'
fi

echo "── pure model ───────────────────────────────────────────"
run_suite unit node "$HERE/unit.mjs"

echo
echo "── browser driver ───────────────────────────────────────"
run_suite assert-browser node "$HERE/assert-browser.mjs"

echo
echo "── safety gate ──────────────────────────────────────────"
printf '%s' '{"baseUrl":"https://example.com"}' > "$WORK/off-limits.json"
node "$CLI" crawl --config "$WORK/off-limits.json" > "$WORK/gate.json" 2> "$WORK/gate.err"
GATE_CODE=$?
if [ "$GATE_CODE" -eq 3 ]; then pass "a host outside allowHosts is refused (exit 3)"
else fail "a host outside allowHosts is refused (exit 3)" "exit $GATE_CODE: $(cat "$WORK/gate.json" "$WORK/gate.err" 2>/dev/null | tr '\n' ' ')"; fi

# `Number("abc")` is NaN, and a NaN deadline never passes: the recording never ended.
printf '%s' '{"baseUrl":"http://127.0.0.1:1"}' > "$WORK/local.json"
node "$CLI" record --config "$WORK/local.json" --for abc > "$WORK/for.json" 2> "$WORK/for.err"
FOR_CODE=$?
if [ "$FOR_CODE" -eq 2 ] && grep -q -- '--for' "$WORK/for.json"; then pass "a --for that is not a number is refused before anything is opened (exit 2)"
else fail "a --for that is not a number is refused before anything is opened (exit 2)" "exit $FOR_CODE: $(cat "$WORK/for.json" "$WORK/for.err" 2>/dev/null | tr '\n' ' ')"; fi

echo
echo "── default map directory ────────────────────────────────"
# The map moved from `.screen-map/` to `.agents/screen-map/`. Nothing reads the old place:
# the first command that uses the default moves it, with `git mv` when git tracks it so the
# history follows, and the move itself must not make the map read stale.
mini_map() { # dir, map dir relative to it, git (yes|no)
  mkdir -p "$1/$2"
  printf 'app\n' > "$1/README.md"
  printf '%s\n' '{"baseUrl":"https://example.com"}' > "$1/$2/config.json"
  local commit=""
  if [ "$3" = yes ]; then
    git -C "$1" init -q
    git -C "$1" config user.email tests@example.invalid
    git -C "$1" config user.name "screen-map tests"
    git -C "$1" add -A
    git -C "$1" commit -q -m app
    commit="$(git -C "$1" rev-parse --short HEAD)"
  fi
  printf '{"schema":2,"app":{"commit":"%s"},"run":{},"states":[],"transitions":[],"coverage":{}}\n' "$commit" > "$1/$2/map.json"
  printf 'storage-state.json\n' > "$1/$2/.gitignore"
  if [ "$3" = yes ]; then
    git -C "$1" add -A
    git -C "$1" commit -q -m map
  fi
  printf '{"cookies":[]}\n' > "$1/$2/storage-state.json"
}
status_in() { # dir, output prefix -> runs `status` from that directory with no flags
  (cd "$1" && node "$CLI" status > "$2.json" 2> "$2.err")
}
json_get() { # file, expression over `j`
  node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(eval(process.argv[2])))' "$1" "$2" 2>/dev/null
}
ends_with_default() { # file -> yes when the reported map sits in .agents/screen-map
  json_get "$1" '/[\\/]\.agents[\\/]screen-map[\\/]map\.json$/.test(j.map) ? "yes" : "no"'
}

mini_map "$WORK/dir-new" .agents/screen-map yes
status_in "$WORK/dir-new" "$WORK/dir-new"
if [ "$(ends_with_default "$WORK/dir-new.json")" = yes ] && [ "$(json_get "$WORK/dir-new.json" j.status)" = fresh ] \
  && [ ! -s "$WORK/dir-new.err" ]; then
  pass "with no flag, a command reads .agents/screen-map/map.json"
else
  fail "with no flag, a command reads .agents/screen-map/map.json" "$(cat "$WORK/dir-new.json" "$WORK/dir-new.err" 2>/dev/null | tr '\n' ' ')"
fi

mkdir -p "$WORK/dir-none"
(cd "$WORK/dir-none" && node "$CLI" route --to /x > "$WORK/dir-none.json" 2>/dev/null)
if [ "$(json_get "$WORK/dir-none.json" 'j.hint.includes(".agents/screen-map/config.json")')" = true ]; then
  pass "with no map, the hint names .agents/screen-map/config.json"
else
  fail "with no map, the hint names .agents/screen-map/config.json" "$(cat "$WORK/dir-none.json")"
fi

OLD="$WORK/dir-old"
mini_map "$OLD" .screen-map yes
status_in "$OLD" "$WORK/dir-old"
if grep -q 'moved .screen-map/ to .agents/screen-map/ with git mv' "$WORK/dir-old.err" \
  && [ ! -e "$OLD/.screen-map" ] && [ -s "$OLD/.agents/screen-map/storage-state.json" ] \
  && [ "$(ends_with_default "$WORK/dir-old.json")" = yes ]; then
  pass "a tracked .screen-map/ is moved once with git mv, its ignored session included, and named in one line"
else
  fail "a tracked .screen-map/ is moved once with git mv" "$(cat "$WORK/dir-old.json" "$WORK/dir-old.err" 2>/dev/null | tr '\n' ' '; ls -a "$OLD" "$OLD/.agents/screen-map" 2>&1 | tr '\n' ' ')"
fi
PORCELAIN="$(git -C "$OLD" status --porcelain | sort | tr '\n' '|')"
if [ "$PORCELAIN" = "R  .screen-map/.gitignore -> .agents/screen-map/.gitignore|R  .screen-map/config.json -> .agents/screen-map/config.json|R  .screen-map/map.json -> .agents/screen-map/map.json|" ]; then
  pass "the move is staged as renames, and storage-state.json stays ignored at the new place"
else
  fail "the move is staged as renames, and storage-state.json stays ignored at the new place" "$PORCELAIN"
fi
if [ "$(json_get "$WORK/dir-old.json" j.status)" = fresh ]; then
  pass "a staged move of the map directory leaves the map fresh"
else
  fail "a staged move of the map directory leaves the map fresh" "$(cat "$WORK/dir-old.json")"
fi
git -C "$OLD" commit -q -m "move screen map"
status_in "$OLD" "$WORK/dir-old2"
if [ "$(json_get "$WORK/dir-old2.json" j.status)" = fresh ] && [ ! -s "$WORK/dir-old2.err" ] \
  && [ "$(git -C "$OLD" log --follow --format=%s -- .agents/screen-map/map.json | tr '\n' '|')" = "move screen map|map|" ]; then
  pass "after the move is committed the map is still fresh, says nothing more, and git log --follow reaches its history"
else
  fail "after the move is committed the map is still fresh and keeps its history" \
    "$(cat "$WORK/dir-old2.json" "$WORK/dir-old2.err"; git -C "$OLD" log --follow --oneline -- .agents/screen-map/map.json)"
fi
printf '%s\n' '{"baseUrl":"https://example.org"}' > "$OLD/.agents/screen-map/config.json"
git -C "$OLD" commit -q -am "config changed"
status_in "$OLD" "$WORK/dir-old3"
if [ "$(json_get "$WORK/dir-old3.json" j.status)" = stale ]; then
  pass "a config changed after the move still makes the map stale"
else
  fail "a config changed after the move still makes the map stale" "$(cat "$WORK/dir-old3.json")"
fi

mini_map "$WORK/dir-plain" .screen-map no
status_in "$WORK/dir-plain" "$WORK/dir-plain"
if grep -qx 'screen-map: moved .screen-map/ to .agents/screen-map/' "$WORK/dir-plain.err" \
  && [ ! -e "$WORK/dir-plain/.screen-map" ] && [ "$(ends_with_default "$WORK/dir-plain.json")" = yes ]; then
  pass "outside git, .screen-map/ is moved by a plain rename"
else
  fail "outside git, .screen-map/ is moved by a plain rename" "$(cat "$WORK/dir-plain.json" "$WORK/dir-plain.err" 2>/dev/null | tr '\n' ' ')"
fi

BOTH="$WORK/dir-both"
mini_map "$BOTH" .agents/screen-map yes
mkdir -p "$BOTH/.screen-map"
printf '{"schema":2,"app":{"commit":null},"run":{},"states":[],"transitions":[],"coverage":{}}\n' > "$BOTH/.screen-map/map.json"
status_in "$BOTH" "$WORK/dir-both"
if [ "$(ends_with_default "$WORK/dir-both.json")" = yes ] && [ -s "$BOTH/.screen-map/map.json" ] \
  && grep -q 'using .agents/screen-map/; .screen-map/ is left over' "$WORK/dir-both.err"; then
  pass "with both directories, the new one is used and the leftover is named and left alone"
else
  fail "with both directories, the new one is used and the leftover is named and left alone" "$(cat "$WORK/dir-both.json" "$WORK/dir-both.err" 2>/dev/null | tr '\n' ' ')"
fi

# crawl takes its directory from --config, so naming the new default there moves the old
# one too. The host gate refuses right after the config is read: no browser is needed.
mini_map "$WORK/dir-crawl" .screen-map yes
(cd "$WORK/dir-crawl" && node "$CLI" crawl --config .agents/screen-map/config.json > "$WORK/dir-crawl.json" 2> "$WORK/dir-crawl.err")
CRAWL_CODE=$?
if [ "$CRAWL_CODE" -eq 3 ] && grep -q 'moved .screen-map/ to .agents/screen-map/' "$WORK/dir-crawl.err" \
  && [ -s "$WORK/dir-crawl/.agents/screen-map/config.json" ]; then
  pass "crawl --config .agents/screen-map/config.json moves an old .screen-map/ before reading it"
else
  fail "crawl --config .agents/screen-map/config.json moves an old .screen-map/ before reading it" "exit $CRAWL_CODE: $(cat "$WORK/dir-crawl.json" "$WORK/dir-crawl.err" 2>/dev/null | tr '\n' ' ')"
fi

# An explicit --dir is the user's choice and is left exactly where it is.
mini_map "$WORK/dir-flag" .screen-map yes
(cd "$WORK/dir-flag" && node "$CLI" status --dir .screen-map > "$WORK/dir-flag.json" 2> "$WORK/dir-flag.err")
if [ -s "$WORK/dir-flag/.screen-map/map.json" ] && [ ! -e "$WORK/dir-flag/.agents" ] && [ ! -s "$WORK/dir-flag.err" ] \
  && [ "$(json_get "$WORK/dir-flag.json" j.status)" = fresh ]; then
  pass "an explicit --dir .screen-map is read in place and nothing is moved"
else
  fail "an explicit --dir .screen-map is read in place and nothing is moved" "$(cat "$WORK/dir-flag.json" "$WORK/dir-flag.err" 2>/dev/null | tr '\n' ' ')"
fi

# The first version had the session ignored by the repository's own .gitignore
# (`.screen-map/storage-state.json`), with no .gitignore in the directory. That rule stops
# matching once the directory moves, so the move names the session in a .gitignore of its own.
EARLY="$WORK/dir-early"
mini_map "$EARLY" .screen-map yes
git -C "$EARLY" rm -q --cached .screen-map/.gitignore
rm "$EARLY/.screen-map/.gitignore"
printf '.screen-map/storage-state.json\n' > "$EARLY/.gitignore"
git -C "$EARLY" add .gitignore
git -C "$EARLY" commit -q -m "ignore the session at the root"
status_in "$EARLY" "$WORK/dir-early"
git -C "$EARLY" add -A
if grep -q 'storage-state.json added to .agents/screen-map/.gitignore' "$WORK/dir-early.err" \
  && grep -qx 'storage-state.json' "$EARLY/.agents/screen-map/.gitignore" \
  && ! git -C "$EARLY" diff --cached --name-only | grep -q storage-state; then
  pass "a session ignored only by the old root rule stays out of git add -A after the move"
else
  fail "a session ignored only by the old root rule stays out of git add -A after the move" \
    "$(cat "$WORK/dir-early.err"; git -C "$EARLY" diff --cached --name-only | tr '\n' ' ')"
fi

# A repository that ignores the whole old directory: the new place reads as untracked, so
# the move says which rule to change, and the map reads stale until it is changed.
IGN="$WORK/dir-ignored"
mkdir -p "$IGN"
printf '.screen-map/\n' > "$IGN/.gitignore"
mini_map "$IGN" .screen-map yes > /dev/null  # the map commit is empty: git ignores the directory
status_in "$IGN" "$WORK/dir-ignored"
if grep -q 'ignores .screen-map; change that rule to .agents/screen-map' "$WORK/dir-ignored.err" \
  && [ ! -e "$IGN/.screen-map" ] && [ -s "$IGN/.agents/screen-map/map.json" ] \
  && [ "$(json_get "$WORK/dir-ignored.json" j.status)" = stale ]; then
  pass "moving a directory the repository ignores whole names the .gitignore rule to change (stale until then)"
else
  fail "moving a directory the repository ignores whole names the .gitignore rule to change" "$(cat "$WORK/dir-ignored.err")"
fi

# An absolute --config in forward slashes (Git Bash "$PWD/…" reaches node as C:/…) is the
# same default directory as the relative one. The path is built in node: a bare "/" argument
# is itself rewritten by MSYS.
mini_map "$WORK/dir-abs" .screen-map yes
ABS_CONFIG="$(cd "$WORK/dir-abs" && node -p 'const path = require("path"); process.cwd().split(path.sep).join(path.posix.sep)')/.agents/screen-map/config.json"
(cd "$WORK/dir-abs" && node "$CLI" crawl --config "$ABS_CONFIG" > "$WORK/dir-abs.json" 2> "$WORK/dir-abs.err")
ABS_CODE=$?
if [ "$ABS_CODE" -eq 3 ] && grep -q 'moved .screen-map/ to .agents/screen-map/' "$WORK/dir-abs.err"; then
  pass "an absolute forward-slash --config naming the default directory moves an old .screen-map/"
else
  fail "an absolute forward-slash --config naming the default directory moves an old .screen-map/" \
    "exit $ABS_CODE ($ABS_CONFIG): $(cat "$WORK/dir-abs.json" "$WORK/dir-abs.err" 2>/dev/null | tr '\n' ' ')"
fi

echo
echo "── fixture app ──────────────────────────────────────────"
# Everything past this point drives a real browser. Chrome missing is an environment
# fact, not a regression — say so and stop, rather than failing twenty checks that were
# never given a chance to run.
#
# Running as root is a *different* fact, and folding the two together is how a suite
# reports "skipped: Chrome unavailable" on a machine that has Chrome. Containers run as
# root as a matter of course, so the answer there is to accept the unsandboxed browser
# and run, not to quietly skip twenty checks. Say which one happened, either way.
# `pathToFileURL`, not the bare path: on Windows a drive-letter path is not a module
# specifier, and importing one fails the same way a missing Chrome does. That mistake
# skipped the entire browser suite and still printed a green line.
node -e '
  const { pathToFileURL } = require("node:url");
  import(pathToFileURL(process.argv[1]).href)
    .then(m => m.launchBrowser({ headless: true }))
    .then(b => b.close())
    .then(() => process.exit(0), error => {
      console.error(error.message);
      // 78: the browser is here and refused to run this way. That is a real failure of
      // this environment, not an absence, and skipping it would hide twenty checks.
      process.exit(error?.constructor?.name === "SandboxRefused" ? 78 : 77);
    });
' "$HERE/../scripts/browser.mjs" > "$WORK/chrome.err" 2>&1
CHROME_CODE=$?
if [ "$CHROME_CODE" -eq 77 ]; then
  # Print the reason. A bare "skipped" is indistinguishable from a broken probe, which
  # is exactly how a drive-letter import bug once skipped this whole suite in silence.
  pass "browser-driven checks (skipped: no usable Chrome — $(head -c 200 "$WORK/chrome.err" | tr '\n' ' '))"
  printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
  exit 0
elif [ "$CHROME_CODE" -ne 0 ]; then
  fail "a browser can be launched" "$(head -c 400 "$WORK/chrome.err")"
  printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
  exit 1
fi
node "$HERE/fixture-server.mjs" --port-file "$WORK/port" > "$WORK/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do [ -s "$WORK/port" ] && break; sleep 0.1; done
if [ ! -s "$WORK/port" ]; then
  fail "fixture server starts" "$(cat "$WORK/server.log" 2>/dev/null)"
  printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
  exit 1
fi
PORT="$(cat "$WORK/port")"
BASE="http://127.0.0.1:$PORT"
pass "fixture server listening on $PORT"

# One server serves every crawl below, so each has to start from the same fixture
# state. Without this the second crawl inherits the first one's visit counts and the
# drifting label never drifts for it.
reset_fixture() {
  node -e 'fetch(process.argv[1] + "/__reset", { method: "POST" }).catch(() => {})' "$BASE"
}

# An app repository holding one config. It has to be a real git repo: freshness is
# judged by the commit of the directory the map sits in, so a crawl outside one records
# no commit and `status` can never answer.
fixture_app() { # dir, config-json
  mkdir -p "$1/.agents/screen-map"
  printf '%s\n' "$2" > "$1/.agents/screen-map/config.json"
  printf 'fixture app\n' > "$1/README.md"
  git -C "$1" init -q
  git -C "$1" config user.email tests@example.invalid
  git -C "$1" config user.name "screen-map tests"
  git -C "$1" add -A
  git -C "$1" commit -q -m "fixture app"
}

APP="$WORK/app"
fixture_app "$APP" "{
  \"baseUrl\": \"$BASE\",
  \"entrypoints\": [\"/\"],
  \"budget\": { \"maxStates\": 30, \"maxActions\": 120, \"maxMillis\": 180000, \"checkpointEvery\": 1 }
}"

echo
echo "── crawl (default: nothing mutating runs) ────────────────"
# Ten minutes of walking used to live only in memory: a crash at minute nine lost all
# of it. Checkpoints have to be readable *during* the crawl, and they have to say they
# are partial — a half-map that reads as finished is worse than no map.
reset_fixture
node "$CLI" crawl --config "$APP/.agents/screen-map/config.json" > "$WORK/crawl.json" 2> "$WORK/crawl.err" &
CRAWL_PID=$!
MIDRUN=""
for _ in $(seq 1 300); do
  kill -0 "$CRAWL_PID" 2>/dev/null || break
  if [ -s "$APP/.agents/screen-map/map.json" ]; then
    MIDRUN="$(node -e '
      try {
        const map = require(process.argv[1]);
        process.stdout.write(String(map.run.budgetHit) + " " + map.states.length);
      } catch { /* caught mid-write: try again */ }
    ' "$APP/.agents/screen-map/map.json" 2>/dev/null)"
    [ -n "$MIDRUN" ] && break
  fi
  sleep 0.1
done
wait "$CRAWL_PID"
CRAWL_CODE=$?
if [ "$CRAWL_CODE" -eq 0 ] && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$WORK/crawl.json" 2>/dev/null; then
  pass "crawl completes, with pure JSON on stdout"
else
  fail "crawl completes, with pure JSON on stdout" "exit $CRAWL_CODE: $(cat "$WORK/crawl.json" "$WORK/crawl.err" 2>/dev/null | tr '\n' ' ' | head -c 400)"
fi
if [ "${MIDRUN%% *}" = "incomplete" ] \
  && [ "$(node -e 'process.stdout.write(String(require(process.argv[1]).run.budgetHit))' "$APP/.agents/screen-map/map.json")" = "null" ]; then
  pass "a mid-crawl checkpoint says it is not a finished map, and the finished crawl overwrites it ($MIDRUN states)"
else
  fail "a mid-crawl checkpoint says it is not a finished map, and the finished crawl overwrites it" "mid-run: '$MIDRUN'"
fi
run_suite assert-crawl node "$HERE/assert-crawl.mjs" --map "$APP/.agents/screen-map/map.json" --base "$BASE" --mode default

echo
echo "── queries ──────────────────────────────────────────────"
run_suite assert-queries node "$HERE/assert-queries.mjs" --app "$APP"

echo
echo "── crawl (--allow-mutating) ─────────────────────────────"
APP2="$WORK/app2"
# Only the policy is under test here, so a short walk from the two screens holding the
# submit and the delete button is enough.
fixture_app "$APP2" "{
  \"baseUrl\": \"$BASE\",
  \"entrypoints\": [\"/new\", \"/items/1\"],
  \"budget\": { \"maxStates\": 10, \"maxActions\": 12, \"maxMillis\": 60000 }
}"
reset_fixture
if node "$CLI" crawl --config "$APP2/.agents/screen-map/config.json" --allow-mutating > "$WORK/crawl2.json" 2> "$WORK/crawl2.err"; then
  pass "crawl with --allow-mutating completes"
else
  fail "crawl with --allow-mutating completes" "$(cat "$WORK/crawl2.json" "$WORK/crawl2.err" 2>/dev/null | tr '\n' ' ')"
fi
run_suite assert-crawl-mutating node "$HERE/assert-crawl.mjs" --map "$APP2/.agents/screen-map/map.json" --base "$BASE" --mode mutating

echo
echo "── auth steps ───────────────────────────────────────────"
# Credentials pass through here, and nothing had ever exercised it. `/dashboard` is
# behind a cookie the fixture only sets for one email/password pair, so a crawl that
# reaches it proves the steps ran — and one that does not is redirected to the form.
export SCREEN_MAP_EMAIL='crawler@example.invalid'
export SCREEN_MAP_PASSWORD='hunter2'

auth_app() { # dir, entry-path, click-step, extra-step
  fixture_app "$1" "{
    \"baseUrl\": \"$BASE\",
    \"entrypoints\": [\"/dashboard\"],
    \"auth\": { \"steps\": [
      { \"kind\": \"goto\", \"path\": \"$2\" },
      $4
      { \"kind\": \"fill\", \"selector\": \"#email\", \"value\": \"\${SCREEN_MAP_EMAIL}\" },
      { \"kind\": \"fill\", \"selector\": \"#password\", \"value\": \"\${SCREEN_MAP_PASSWORD}\" },
      $3,
      { \"kind\": \"waitForPath\", \"path\": \"/dashboard\", \"timeoutMs\": 3000 }
    ] },
    \"budget\": { \"maxStates\": 10, \"maxActions\": 20, \"maxMillis\": 60000 }
  }"
}

routes_of() { # map file -> sorted routes, comma separated
  node -e '
    const map = require(process.argv[1]);
    process.stdout.write([...new Set(map.states.map(s => s.route))].sort().join(","));
  ' "$1"
}

# `role` + `name` clicks a coordinate, so it needs the consent strip to have cleared —
# which is what the `wait` step is for.
reset_fixture
auth_app "$WORK/auth1" "/login?next=/dashboard" \
  '{ "kind": "click", "role": "button", "name": "로그인" }' \
  '{ "kind": "wait", "ms": 900 },'
if node "$CLI" crawl --config "$WORK/auth1/.agents/screen-map/config.json" > "$WORK/auth1.json" 2> "$WORK/auth1.err"; then
  if [ "$(routes_of "$WORK/auth1/.agents/screen-map/map.json")" = "/dashboard,/leaf" ]; then
    pass "goto + wait + fill + click by role and name + waitForPath reaches the screen behind the login"
  else
    fail "goto + wait + fill + click by role and name + waitForPath reaches the screen behind the login" \
      "mapped $(routes_of "$WORK/auth1/.agents/screen-map/map.json")"
  fi
else
  fail "an authenticated crawl completes" "$(cat "$WORK/auth1.json" "$WORK/auth1.err" 2>/dev/null | tr '\n' ' ')"
fi

if node -e '
  const state = require(process.argv[1]);
  const ok = (state.cookies || []).some(c => c.name === "sid" && c.value === "ok");
  process.exit(ok ? 0 : 1);
' "$WORK/auth1/.agents/screen-map/storage-state.json" 2>/dev/null; then
  pass "the session the auth steps opened is written to storage-state.json"
else
  fail "the session the auth steps opened is written to storage-state.json" \
    "$(head -c 300 "$WORK/auth1/.agents/screen-map/storage-state.json" 2>/dev/null)"
fi

# A live session sits next to a map that is meant to be committed. The crawl names it in a
# `.gitignore` of its own, and neither file makes the app look changed.
if grep -qx 'storage-state.json' "$WORK/auth1/.agents/screen-map/.gitignore" 2>/dev/null \
  && [ -z "$(git -C "$WORK/auth1" status --porcelain -- .agents/screen-map/storage-state.json)" ] \
  && [ "$(node "$CLI" status --dir "$WORK/auth1/.agents/screen-map" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).status))')" = fresh ]; then
  pass "storage-state.json is git-ignored by a .gitignore the crawl writes, and the map stays fresh"
else
  fail "storage-state.json is git-ignored by a .gitignore the crawl writes" \
    "$(cat "$WORK/auth1/.agents/screen-map/.gitignore" 2>&1; git -C "$WORK/auth1" status --porcelain)"
fi

if [ "$(node -e 'fetch(process.argv[1] + "/__clicks").then(r => r.json()).then(c => process.stdout.write(String(c.login)))' "$BASE")" = "1" ]; then
  pass "the credentials were actually posted, once"
else
  fail "the credentials were actually posted, once" "server counted a different number of logins"
fi

# The documented difference: with the consent strip stuck up, a click by role and name
# would land on the backdrop, and a DOM click by selector still reaches the button. The
# same app carries a .gitignore the user wrote without the session in it: the crawl keeps
# the user's lines and adds the one that keeps the cookies out of a commit.
reset_fixture
auth_app "$WORK/auth3" "/login?stuck=1" '{ "kind": "click", "selector": "#submit" }' ''
printf 'custom' > "$WORK/auth3/.agents/screen-map/.gitignore"
if node "$CLI" crawl --config "$WORK/auth3/.agents/screen-map/config.json" > "$WORK/auth3.json" 2> "$WORK/auth3.err" \
  && [ "$(routes_of "$WORK/auth3/.agents/screen-map/map.json")" = "/dashboard,/leaf" ]; then
  pass "a click by selector reaches a control under an overlay"
else
  fail "a click by selector reaches a control under an overlay" \
    "$(cat "$WORK/auth3.json" "$WORK/auth3.err" 2>/dev/null | tr '\n' ' ' | head -c 300)"
fi
if [ "$(cat "$WORK/auth3/.agents/screen-map/.gitignore")" = "$(printf 'custom\nstorage-state.json')" ] \
  && [ -z "$(git -C "$WORK/auth3" status --porcelain -- .agents/screen-map/storage-state.json)" ]; then
  pass "an existing .gitignore keeps its lines and gains storage-state.json"
else
  fail "an existing .gitignore keeps its lines and gains storage-state.json" \
    "$(cat "$WORK/auth3/.agents/screen-map/.gitignore"; git -C "$WORK/auth3" status --porcelain)"
fi

echo
echo "── dialogs, popups and downloads ────────────────────────"
fixture_app "$WORK/hazards" "{
  \"baseUrl\": \"$BASE\",
  \"entrypoints\": [\"/hazards\"],
  \"budget\": { \"maxStates\": 10, \"maxActions\": 20, \"maxMillis\": 60000 }
}"
reset_fixture
if node "$CLI" crawl --config "$WORK/hazards/.agents/screen-map/config.json" > "$WORK/hazards.json" 2> "$WORK/hazards.err"; then
  pass "a crawl of the hazard screen completes"
else
  fail "a crawl of the hazard screen completes" "$(cat "$WORK/hazards.json" "$WORK/hazards.err" 2>/dev/null | tr '\n' ' ')"
fi
run_suite assert-hazards node "$HERE/assert-hazards.mjs" --map "$WORK/hazards/.agents/screen-map/map.json" --base "$BASE"

echo
echo "── an app shell whose URL never moves ───────────────────"
fixture_app "$WORK/shell" "{
  \"baseUrl\": \"$BASE\",
  \"entrypoints\": [\"/shell\", \"/shell?mode=empty\"],
  \"routeTemplates\": { \"identityQuery\": [\"mode\"] },
  \"actionPolicy\": { \"replayMutating\": true },
  \"signature\": { \"chrome\": true },
  \"budget\": { \"maxStates\": 20, \"maxActions\": 60, \"maxMillis\": 120000 }
}"
if node "$CLI" crawl --config "$WORK/shell/.agents/screen-map/config.json" --allow-mutating > "$WORK/shell.json" 2> "$WORK/shell.err"; then
  pass "a crawl of the URL-less shell completes"
else
  fail "a crawl of the URL-less shell completes" "$(cat "$WORK/shell.json" "$WORK/shell.err" 2>/dev/null | tr '\n' ' ')"
fi
run_suite assert-shell node "$HERE/assert-shell.mjs" --map "$WORK/shell/.agents/screen-map/map.json" \
  --cli "$CLI" --dir "$WORK/shell/.agents/screen-map"

echo
echo "── config reaches the crawl ─────────────────────────────"
# Everything below is written in config.json and read nowhere else in the suite. Each
# one is a knob the documentation promises works; none had ever been turned.

map_field() { # map file, expression over `map`
  node -e '
    const map = require(process.argv[1]);
    process.stdout.write(String(eval(process.argv[2])));
  ' "$1" "$2"
}

# Running out of budget is this skill's ordinary ending, and `SKILL.md` calls the
# leftover frontier the core of its honesty. Three actions is not enough to walk the
# fixture, so the map must say both what stopped it and what is left.
fixture_app "$WORK/budget" "{
  \"baseUrl\": \"$BASE\",
  \"entrypoints\": [\"/\"],
  \"budget\": { \"maxStates\": 30, \"maxActions\": 3, \"maxMillis\": 60000 }
}"
reset_fixture
if node "$CLI" crawl --config "$WORK/budget/.agents/screen-map/config.json" > "$WORK/budget.json" 2> "$WORK/budget.err" \
  && [ "$(map_field "$WORK/budget/.agents/screen-map/map.json" 'map.run.budgetHit')" = "maxActions" ] \
  && [ "$(map_field "$WORK/budget/.agents/screen-map/map.json" 'map.coverage.frontier.length > 0')" = "true" ]; then
  pass "a crawl that runs out of budget says which one, and leaves the frontier behind"
else
  fail "a crawl that runs out of budget says which one, and leaves the frontier behind" \
    "$(cat "$WORK/budget.json" "$WORK/budget.err" 2>/dev/null | tr '\n' ' ' | head -c 300)"
fi

# `deny` has to beat every other rule, and `allow` has to beat the classifier — with a
# side effect on the server, since a policy that only changes a label proves nothing.
fixture_app "$WORK/policy" "{
  \"baseUrl\": \"$BASE\",
  \"entrypoints\": [\"/new\"],
  \"actionPolicy\": {
    \"deny\": [\"link:link:홈\"],
    \"allow\": [\"submit:button:저장\"]
  },
  \"budget\": { \"maxStates\": 10, \"maxActions\": 4, \"maxMillis\": 60000 }
}"
reset_fixture
node "$CLI" crawl --config "$WORK/policy/.agents/screen-map/config.json" > "$WORK/policy.json" 2> "$WORK/policy.err"
POLICY_CODE=$?
DENIED="$(map_field "$WORK/policy/.agents/screen-map/map.json" \
  '(rows => rows.length > 0 && rows.every(t => t.class === "destructive" && t.classifiedBy === "config-deny"))(map.transitions.filter(t => t.action.key === "link:link:홈"))' 2>/dev/null)"
if [ "$POLICY_CODE" -eq 0 ] && [ "$DENIED" = "true" ]; then
  pass "actionPolicy.deny turns a safe navigation into one the crawl refuses"
else
  fail "actionPolicy.deny turns a safe navigation into one the crawl refuses" \
    "exit $POLICY_CODE, got $DENIED"
fi
# Not `= 1`: the submit is the only way onward from `/new`, so it sits on the replay
# path to everything past it and runs again every time the crawl walks back. That is
# what letting a mutating action through costs, and the count is the evidence.
SUBMITS="$(node -e 'fetch(process.argv[1] + "/__clicks").then(r => r.json()).then(c => process.stdout.write(String(c.submit)))' "$BASE")"
if [ "$SUBMITS" -ge 1 ] 2>/dev/null; then
  pass "actionPolicy.allow runs a form submit that --allow-mutating was not given for ($SUBMITS times, replays included)"
else
  fail "actionPolicy.allow runs a form submit that --allow-mutating was not given for" \
    "the server saw $SUBMITS submits"
fi

echo
echo "── a screen the crawl cannot re-enter ───────────────────"
# `/wizard` is itself only on its first visit. Every action it owns therefore fails the
# same way, and each attempt costs a navigate and a settle — on a real editor with two
# hundred buttons that is where the whole budget goes. The verdict is remembered per
# screen, so it is proven once and read from cache afterwards.
fixture_app "$WORK/wizard" "{
  \"baseUrl\": \"$BASE\",
  \"entrypoints\": [\"/wizard\"],
  \"budget\": { \"maxStates\": 10, \"maxActions\": 20, \"maxMillis\": 60000 }
}"
reset_fixture
if node "$CLI" crawl --config "$WORK/wizard/.agents/screen-map/config.json" > "$WORK/wizard.json" 2> "$WORK/wizard.err"; then
  WIZ="$WORK/wizard/.agents/screen-map/map.json"
  if [ "$(map_field "$WIZ" 'map.transitions.filter(t => t.status === "verified").length')" = "1" ] \
    && [ "$(map_field "$WIZ" 'map.transitions.filter(t => t.status === "blocked").length')" = "2" ]; then
    pass "a screen that stops reproducing itself blocks its remaining actions instead of failing them"
  else
    fail "a screen that stops reproducing itself blocks its remaining actions instead of failing them" \
      "$(map_field "$WIZ" 'JSON.stringify(map.transitions.map(t => [t.action.name, t.status]))')"
  fi
  if [ "$(map_field "$WIZ" 'map.transitions.some(t => /did not reproduce|different screen/.test(t.blockedReason || ""))')" = "true" ]; then
    pass "the block says the screen could not be re-entered, not that the map failed"
  else
    fail "the block says the screen could not be re-entered, not that the map failed" \
      "$(map_field "$WIZ" 'JSON.stringify(map.transitions.map(t => t.blockedReason))')"
  fi
  # The first visit, then one attempt to re-enter; the third action asks no one.
  WIZARD_VISITS="$(node -e 'fetch(process.argv[1] + "/__visits").then(r => r.json()).then(v => process.stdout.write(String(v["/wizard"])))' "$BASE")"
  if [ "$WIZARD_VISITS" = "2" ]; then
    pass "the third action reads the remembered verdict instead of loading the screen again"
  else
    fail "the third action reads the remembered verdict instead of loading the screen again" \
      "the server served /wizard $WIZARD_VISITS times"
  fi
else
  fail "a crawl of the non-reproducible screen completes" \
    "$(cat "$WORK/wizard.json" "$WORK/wizard.err" 2>/dev/null | tr '\n' ' ' | head -c 300)"
fi

echo
echo "── an entrypoint that cannot start a crawl ──────────────"
# A wrong baseUrl, a 404 or an app that never drew used to come back as a one-screen map
# with `ok: true`. Both have to fail, and leave no map behind that reads as a result.
for bad in "/does-not-exist:HTTP 404" "/blank:empty screen"; do
  entry="${bad%%:*}"; expect="${bad#*:}"
  fixture_app "$WORK/entry$entry" "{
    \"baseUrl\": \"$BASE\",
    \"entrypoints\": [\"$entry\"],
    \"budget\": { \"maxStates\": 5, \"maxActions\": 5, \"maxMillis\": 60000 }
  }"
  node "$CLI" crawl --config "$WORK/entry$entry/.agents/screen-map/config.json" --quiet > "$WORK/entry.json" 2> "$WORK/entry.err"
  ENTRY_CODE=$?
  if [ "$ENTRY_CODE" -eq 2 ] && grep -q "\"ok\": false" "$WORK/entry.json" && grep -q "$expect" "$WORK/entry.json" \
    && [ ! -e "$WORK/entry$entry/.agents/screen-map/map.json" ]; then
    pass "an entrypoint that answers with an $expect fails the crawl and writes no map"
  else
    fail "an entrypoint that answers with an $expect fails the crawl and writes no map" \
      "exit $ENTRY_CODE: $(cat "$WORK/entry.json" "$WORK/entry.err" 2>/dev/null | tr '\n' ' ' | head -c 300)"
  fi
done

echo
echo "── storage seed (first-run overlay) ─────────────────────"
# `/gated` decides during mount whether to raise a tour overlay whose backdrop hides
# the screen behind it. Unseeded, that overlay is all the crawl can ever see; the
# seed has to land before the first paint for the real screen to be mapped at all.
seed_app() { # dir, seed-json
  fixture_app "$1" "{
    \"baseUrl\": \"$BASE\",
    \"entrypoints\": [\"/gated\"],
    \"storageSeed\": $2,
    \"budget\": { \"maxStates\": 5, \"maxActions\": 6, \"maxMillis\": 60000 }
  }"
}

reached_items() { # map file -> "yes" when the screen behind the overlay was mapped
  node -e '
    const map = require(process.argv[1]);
    process.stdout.write(map.states.some(state => state.route === "/items") ? "yes" : "no");
  ' "$1"
}

seed_app "$WORK/app5b" '{ "sessionStorage": { "tour-done": "true" } }'
if node "$CLI" crawl --config "$WORK/app5b/.agents/screen-map/config.json" > "$WORK/crawl5b.json" 2> "$WORK/crawl5b.err" \
  && [ "$(reached_items "$WORK/app5b/.agents/screen-map/map.json")" = "yes" ]; then
  pass "a storage seed lands before the first paint, so the screen behind the overlay is mapped"
else
  fail "a storage seed lands before the first paint, so the screen behind the overlay is mapped" \
    "$(cat "$WORK/crawl5b.json" "$WORK/crawl5b.err" 2>/dev/null | tr '\n' ' ' | head -c 300)"
fi

echo
echo "── recording a session somebody else drives ─────────────"
# `drive.mjs` stands in for Playwright: it attaches over CDP and dispatches real mouse
# input, sharing no code with the recorder. A recorder tested through the skill's own
# driver would prove only that the two halves agree with each other.
#
# `--port 0` so parallel worktrees cannot collide, and the endpoint comes back through a
# file the way the fixture server's port does. `--for` is a ceiling, not the plan: the
# driver closes the tab when it is done and the recording ends with it. Signals are not
# usable here — MSYS `kill -INT` does not reach a Node process on Windows as SIGINT.
record_session() { # app-dir, driver-args...
  local app="$1"; shift
  rm -f "$WORK/cdp"
  # `--headless`: a visible window paints on its own schedule, and a scripted click that
  # lands before layout settles silently does nothing at all — which reads here as a
  # recorder that missed the click rather than a driver that missed the button.
  node "$CLI" record --config "$app/.agents/screen-map/config.json" --launch --headless --port 0 \
    --endpoint-file "$WORK/cdp" --for 90000 > "$WORK/record.json" 2> "$WORK/record.err" &
  local recorder=$!
  local endpoint=""
  for _ in $(seq 1 200); do [ -s "$WORK/cdp" ] && break; sleep 0.1; done
  endpoint="$(cat "$WORK/cdp" 2>/dev/null)"
  if [ -z "$endpoint" ]; then
    kill "$recorder" 2>/dev/null
    fail "record opens a browser to watch" "$(head -c 400 "$WORK/record.err" 2>/dev/null)"
    return 1
  fi
  # 9222 is the attach default; landing on it means `--port 0` was read as "no port".
  if [ "${endpoint##*:}" = 9222 ]; then
    fail "--port 0 lets the OS pick a free port" "endpoint $endpoint"
  elif [ -z "${PORT0_SEEN:-}" ]; then
    PORT0_SEEN=1
    pass "--port 0 lets the OS pick a free port"
  fi
  node "$HERE/drive.mjs" --port "${endpoint##*:}" "$@" > "$WORK/drive.log" 2>&1
  local driven=$?
  # The recording ends when the driver closes the tab. A driver that died never got there,
  # so cut it loose rather than sitting out the whole `--for` ceiling twice over.
  [ "$driven" -eq 0 ] || kill "$recorder" 2>/dev/null
  wait "$recorder"
  local recorded=$?
  [ "$driven" -eq 0 ] || { fail "the driver walks the fixture" "$(tail -c 400 "$WORK/drive.log")"; return 1; }
  [ "$recorded" -eq 0 ] || { fail "record finishes cleanly" "$(tail -c 400 "$WORK/record.err")"; return 1; }
  return 0
}

# An array, not a string: every one of these labels has a space in it, and word-splitting
# an unquoted string hands `--click` the word `상품` and the driver the word `목록`.
# `--back` presses the browser's own back button. It is in the walk because a person
# driving an app uses it constantly, and it is the one screen change with no control
# behind it — the recorder has to file it as a transition rather than as an arrival from
# nowhere.
WALK=(--goto "$BASE/" --click "상품 목록" --wait 400 --click "상품 보기" --wait 400
      --back --wait 400
      --goto "$BASE/" --wait 400 --click "사용자 메뉴" --wait 400 --click "장바구니" --close)

APPREC="$WORK/app-record"
fixture_app "$APPREC" "{ \"baseUrl\": \"$BASE\", \"entrypoints\": [\"/\"] }"
reset_fixture
if record_session "$APPREC" "${WALK[@]}"; then
  pass "a recorded session completes and writes a map"
  run_suite assert-record node "$HERE/assert-record.mjs" --map "$APPREC/.agents/screen-map/map.json" --mode record

  # Nothing promotes a recorded edge on its own, so replaying one by hand has to be
  # possible — otherwise `observed` is a status an edge can never leave. `--to items`
  # without the slash: Git Bash rewrites a lone `/items` into a Windows path.
  reset_fixture
  if node "$CLI" verify --to items --map "$APPREC/.agents/screen-map/map.json" \
      > "$WORK/verify-observed.json" 2> "$WORK/verify-observed.err"; then
    if node -e '
      const result = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      if (!result.reached) throw new Error("the recorded route did not replay: " + JSON.stringify(result));
      if (result.evidence !== "observed") throw new Error("verify did not say which kind of path it walked: " + JSON.stringify(result.evidence));
      if (!result.note) throw new Error("a replayed recording must say the map still calls it observed");
    ' "$WORK/verify-observed.json" 2> "$WORK/verify-check.err"; then
      pass "a recorded route can be replayed by hand, and verify says it was only ever watched"
    else
      fail "a recorded route can be replayed by hand" "$(cat "$WORK/verify-check.err")"
    fi
  else
    fail "verify replays a recorded route" \
      "$(cat "$WORK/verify-observed.json" "$WORK/verify-observed.err" 2>/dev/null | tr '\n' ' ' | head -c 300)"
  fi

  if node -e '
    const map = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const observed = map.transitions.filter(t => t.status === "observed");
    if (!observed.length) throw new Error("no observed edges left to check");
    if (observed.some(t => t.status === "verified")) throw new Error("verify wrote to the map");
  ' "$APPREC/.agents/screen-map/map.json" 2> "$WORK/verify-write.err"; then
    pass "replaying does not quietly promote the edge: verify reports, it does not write"
  else
    fail "replaying does not quietly promote the edge" "$(cat "$WORK/verify-write.err")"
  fi
fi

# The fixture counts every state-changing hit it receives. Recording must leave all of
# them at zero: it watches, and a watcher that presses anything is not one.
SIDE_EFFECTS="$(node -e '
  fetch(process.argv[1] + "/__clicks").then(r => r.json()).then(c => {
    const dirty = Object.entries(c).filter(([, count]) => count > 0);
    process.stdout.write(dirty.length ? JSON.stringify(dirty) : "clean");
  }).catch(e => process.stdout.write("probe failed: " + e.message));
' "$BASE")"
if [ "$SIDE_EFFECTS" = "clean" ]; then
  pass "recording changed nothing on the server: it never pressed anything itself"
else
  fail "recording changed nothing on the server" "$SIDE_EFFECTS"
fi

# Recording onto a map a crawl already produced. The point is not to re-walk what the
# crawl already proved — that changes nothing by design — but to reach what it refused:
# `/new` submits a POST form, which the default policy classifies mutating and never
# presses, so the screen behind it is a hole only a recording can fill.
#
# The before/after copy is how the "nothing was quietly rewritten" properties are checked.
# Reading a reference value out of git would be wrong as well as awkward: this map's commit
# is deliberately *not* HEAD — the query suite parks an unreachable commit in it to exercise
# `unknown` freshness — and a recording must leave even that alone.
APPSEED="$WORK/app-seeded"
cp -r "$APP" "$APPSEED"
cp "$APPSEED/.agents/screen-map/map.json" "$WORK/seed-before.json"
SEEDED_WALK=(--goto "$BASE/" --wait 400 --click "상품 목록" --wait 400
             --goto "$BASE/new" --wait 400 --type 'input[name="title"]=녹화된 상품'
             --click "저장" --wait 700 --close)
reset_fixture
if record_session "$APPSEED" "${SEEDED_WALK[@]}"; then
  pass "a recording extends an existing crawl map"
  run_suite assert-record-seeded node "$HERE/assert-record.mjs" \
    --map "$APPSEED/.agents/screen-map/map.json" --mode seeded --before "$WORK/seed-before.json"
fi

# Crawling again over a map a recording extended. The crawl rebuilds what it walks; before
# `carryRecorded` it also threw away every edge it had not walked itself, so the submit
# the recording learned — the one thing the crawl cannot reach — vanished, and with it the
# `recordings` history that said it had ever been watched.
if [ -s "$APPSEED/.agents/screen-map/map.json" ]; then
  cp "$APPSEED/.agents/screen-map/map.json" "$WORK/recrawl-before.json"
  reset_fixture
  if node "$CLI" crawl --config "$APPSEED/.agents/screen-map/config.json" --quiet > "$WORK/recrawl.json" 2> "$WORK/recrawl.err"; then
    if node -e '
      const fs = require("node:fs");
      const before = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const after = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      const result = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
      const routeIn = map => id => (map.states.find(s => s.id === id) || {}).route;
      const learned = m => m.transitions.filter(t => t.status === "observed" && t.class === "mutating")
        .map(t => routeIn(m)(t.from) + " :: " + t.action.key + " -> " + routeIn(m)(t.to)).sort();
      const was = learned(before), now = learned(after);
      if (!was.length) throw new Error("the recording left no mutating observed edge to carry");
      if (JSON.stringify(was) !== JSON.stringify(now)) throw new Error("recorded edges lost: " + JSON.stringify({ was, now }));
      if ((after.recordings || []).length !== (before.recordings || []).length) throw new Error("recordings history dropped");
      if (after.run.kind === "record") throw new Error("the run block is still the recording");
      const ids = after.states.map(s => s.id);
      if (new Set(ids).size !== ids.length) throw new Error("duplicate state ids");
      if (!after.transitions.some(t => t.status === "verified")) throw new Error("the crawl proved nothing");
      if (!(result.carriedFromRecordings > 0)) throw new Error("carriedFromRecordings not reported: " + JSON.stringify(result.carriedFromRecordings));
    ' "$WORK/recrawl-before.json" "$APPSEED/.agents/screen-map/map.json" "$WORK/recrawl.json" 2> "$WORK/recrawl-check.err"; then
      pass "re-crawling keeps what a recording learned, and its recordings history"
    else
      fail "re-crawling keeps what a recording learned" "$(cat "$WORK/recrawl-check.err")"
    fi
  else
    fail "a crawl over a recorded map completes" "$(cat "$WORK/recrawl.json" "$WORK/recrawl.err" 2>/dev/null | tr '\n' ' ' | head -c 400)"
  fi
fi

# A single-page app moves between screens with pushState and the back button's popstate,
# so no document ever loads. A recorder woken only by document navigations kept the screen
# it had left as `lastState` after a back, and filed the next click from there.
APPSPA="$WORK/app-spa"
fixture_app "$APPSPA" "{ \"baseUrl\": \"$BASE\", \"entrypoints\": [\"/spa\"] }"
reset_fixture
if record_session "$APPSPA" --goto "$BASE/spa" --wait 600 --click "SPA 둘로" --wait 600 \
    --back --wait 600 --click "SPA 셋으로" --wait 600 --close; then
  if node -e '
    const map = require(process.argv[1]);
    const route = id => (map.states.find(s => s.id === id) || {}).route;
    const observed = map.transitions.filter(t => t.status === "observed")
      .map(t => route(t.from) + " :: " + t.action.name + " -> " + route(t.to));
    const want = ["/spa :: SPA 둘로 -> /spa/two", "/spa/two :: back -> /spa", "/spa :: SPA 셋으로 -> /spa/three"];
    const missing = want.filter(edge => !observed.includes(edge));
    if (missing.length) throw new Error("missing " + JSON.stringify(missing) + " in " + JSON.stringify(observed));
    if (observed.some(edge => edge.startsWith("/spa/two :: SPA 셋으로"))) throw new Error("a click was filed from the screen the back button left");
  ' "$APPSPA/.agents/screen-map/map.json" 2> "$WORK/spa.err"; then
    pass "in a single-page app, back and the next click are filed from the screen actually shown"
  else
    fail "in a single-page app, back and the next click are filed from the screen actually shown" "$(cat "$WORK/spa.err")"
  fi
fi

# A press still waiting for its screen when the tab closes is a click the map does not
# contain. It used to vanish with the tab; it has to be counted like every other drop.
APPCLOSE="$WORK/app-close"
fixture_app "$APPCLOSE" "{ \"baseUrl\": \"$BASE\", \"entrypoints\": [\"/items\"] }"
reset_fixture
if record_session "$APPCLOSE" --goto "$BASE/items" --wait 600 --click "필터" --close-now; then
  if node -e '
    const result = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    if (result.dropReasons?.["tab-closed"] !== 1 || result.droppedActions < 1) throw new Error(JSON.stringify(result.dropReasons));
  ' "$WORK/record.json" 2> "$WORK/close.err"; then
    pass "a press left waiting when its tab closes is counted as dropped"
  else
    fail "a press left waiting when its tab closes is counted as dropped" "$(cat "$WORK/close.err")"
  fi
fi

PROFILES_AFTER=""
for _attempt in 1 2 3 4 5 6 7 8 9 10; do
  PROFILES_AFTER="$(count_profiles)"
  [ "$PROFILES_AFTER" = "$PROFILES_BEFORE" ] && break
  sleep 0.2
done
if [ "$PROFILES_AFTER" = "$PROFILES_BEFORE" ]; then
  pass "Chrome temporary profiles are removed"
else
  fail "Chrome temporary profiles are removed" "before=$PROFILES_BEFORE after=$PROFILES_AFTER"
fi

echo
printf '%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
