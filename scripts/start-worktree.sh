#!/usr/bin/env bash
# start-worktree.sh — create a git worktree branched from the LOCAL integration branch HEAD.
#
# The point of this script: base is the HEAD of the LOCAL integration branch, not the
# remote default (origin/<default>). Branching from the remote silently drops recent local
# commits, so the work sits on a stale base and collides at squash-merge time. The base is
# asserted right after creation so that accident cannot survive unnoticed. No network, no push.
#
# Usage (from anywhere inside the repository):
#   start-worktree.sh <name> [--base <branch>] [--path <dir>] [--branch <branch>]
#                            [--port-base <n>]
#
# Defaults:
#   base   = HEAD of the LOCAL --base branch. Without --base: `git config worktree-cycle.base`,
#            else the branch checked out in the main worktree. The base is recorded on the new
#            branch so finish-worktree.sh merges back into the same one.
#   branch = worktree-<name>    (symmetric with finish-worktree.sh, which takes this name)
#   path   = <name> under an existing .worktrees/ or .claude/worktrees/, else .worktrees/<name>.
#            That directory gets a .gitignore holding `*`, so it ignores itself in every repository.
#   ports  = a free block of 10 in 20000-29999, derived from the branch name
#
# A relative --path resolves against the directory you invoked the script from.
#
# Ports: branch isolation is not isolation while every worktree runs its dev servers on the
# same default ports. Each worktree therefore also gets a reserved block of 10 ports, written
# to <worktree git-dir>/worktree-ports as sourceable KEY=VALUE. Start only the stack you are
# changing on those ports and leave the shared instances alone. The repository path and branch
# name select a preferred block. A per-user registry (~/.agents/worktree-cycle/ports.json)
# serializes allocations across repositories, and current listeners are checked before assignment.
# The sockets are then released, so strict server binding remains mandatory.
#
# .worktreeinclude in the main worktree (gitignore syntax, the file Claude Code, Codex and
# worktrunk read): untracked files that match it AND that git ignores are copied into the new
# worktree. Links are skipped and files already there are kept.
#
# Setup: `git config worktree-cycle.setup "<cmd>"` runs <cmd> with sh inside the new worktree,
# with WORKTREE_PATH, WORKTREE_BASE (base branch) and WORKTREE_PORT_BASE set. A failed copy or
# setup keeps the worktree, prints how to finish by hand, and exits non-zero.
#
# The other active worktrees are listed at the end with the area each one changes
# (worktree_overlap.py list), so parallel work on the same files is visible before it starts.
#
# If the local base trails its remote counterpart, that is reported and the run continues:
# branching from the local branch is the point. Nothing here touches the network.
#
# To start working: cd <path>. Claude Code users may prefer the native EnterWorktree, but
# then check that settings.local.json sets worktree.baseRef=head — otherwise that path
# branches from the remote default and reintroduces the stale base this script prevents.

set -euo pipefail

BASE=""; BASE_SRC=""; NAME=""; WTPATH=""; BR=""; PORT_BASE=""
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PWD0="$PWD"   # captured before we move to the main worktree; relative args resolve against it

# Port block geometry. 20000-29999 sits below every common ephemeral range (Linux
# 32768-60999, Windows and macOS 49152-65535); customized ranges and other processes can
# still conflict, so the allocator probes bind availability and servers must bind strictly.
PORT_RANGE_START=20000
PORT_BLOCK=10
PORT_BLOCKS=1000
PORT_RANGE_END=$(( PORT_RANGE_START + PORT_BLOCKS * PORT_BLOCK - 1 ))

die()   { echo "‼️  $*" >&2; exit 1; }
warn()  { echo "⚠️  $*" >&2; }
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "$0"; }

# Absolute already? Accept POSIX (/x), MSYS (/c/x) and Windows drive (C:/x, C:\x) forms.
abspath() {
  case "$1" in
    /*|[A-Za-z]:[\\/]*) printf '%s\n' "$1" ;;
    *)                  printf '%s\n' "$PWD0/$1" ;;
  esac
}

# upstream_counterpart <branch> — print a remote-tracking ref worth comparing against, or
# nothing. Reads only refs that are already local; no fetch, no network. @{upstream} alone is
# not enough: a branch can have no upstream configured while refs/remotes/origin/<branch>
# exists and has moved ahead, which is precisely the case that goes unnoticed.
upstream_counterpart() {
  local b="$1" up
  up="$(git rev-parse --abbrev-ref --symbolic-full-name "$b@{upstream}" 2>/dev/null)" || up=""
  if [ -n "$up" ]; then printf '%s\n' "$up"; return 0; fi
  git show-ref --verify --quiet "refs/remotes/origin/$b" && printf '%s\n' "origin/$b"
  return 0
}

# warn_if_base_behind <branch> — advisory only. Branching from the LOCAL branch is the whole
# point of this script, so a behind base is reported, never blocked.
warn_if_base_behind() {
  local b="$1" ref n
  ref="$(upstream_counterpart "$b")"
  [ -n "$ref" ] || return 0
  n="$(git rev-list --count "$b..$ref" 2>/dev/null)" || return 0
  [ -n "$n" ] && [ "$n" -gt 0 ] || return 0
  echo "⚠️  local '$b' is $n commit(s) behind $ref (read from refs you already have; no fetch)." >&2
  echo "    Branching from local '$b' anyway, by design. Pull first if this worktree needs those commits." >&2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --base)    [ $# -ge 2 ] || die "--base requires a value";   BASE="$2"; BASE_SRC="--base"; shift 2;;
    --path)    [ $# -ge 2 ] || die "--path requires a value";   WTPATH="$2"; shift 2;;
    --branch)  [ $# -ge 2 ] || die "--branch requires a value"; BR="$2";     shift 2;;
    --port-base) [ $# -ge 2 ] || die "--port-base requires a value"; PORT_BASE="$2"; shift 2;;
    -h|--help) usage; exit 0;;
    -*) die "unknown argument: $1";;
    *) if [ -z "$NAME" ]; then NAME="$1"; else die "too many arguments: $1"; fi; shift;;
  esac
done

[ -n "$NAME" ] || die "worktree name required — e.g. start-worktree.sh fix-login"
[ -n "$BASE_SRC" ] && [ -z "$BASE" ] && die "--base requires a branch name"
[ -n "$BR" ] || BR="worktree-$NAME"
if [ -n "$WTPATH" ]; then WTPATH="$(abspath "$WTPATH")"; fi

# An explicit --port-base has to land on the same grid as an allocated one, or the two schemes
# would hand out overlapping blocks.
if [ -n "$PORT_BASE" ]; then
  case "$PORT_BASE" in
    ''|*[!0-9]*) die "--port-base must be a number";;
  esac
  [ "$PORT_BASE" -ge "$PORT_RANGE_START" ] && [ "$PORT_BASE" -le $(( PORT_RANGE_END - PORT_BLOCK + 1 )) ] \
    || die "--port-base must be between $PORT_RANGE_START and $(( PORT_RANGE_END - PORT_BLOCK + 1 )) (outside that, the OS can hand the port out as an ephemeral one)"
  [ $(( PORT_BASE % PORT_BLOCK )) -eq 0 ] \
    || die "--port-base must be a multiple of $PORT_BLOCK, so blocks cannot overlap"
fi

# Move to the main worktree so this works from inside any worktree. The list is captured
# first: piping git straight into a head/exit consumer can trip pipefail on SIGPIPE.
WT_LIST="$(git worktree list --porcelain)" || die "not a git repository"
MAIN="$(printf '%s\n' "$WT_LIST" | awk 'NR==1 && /^worktree /{print substr($0,10)}')"
[ -n "$MAIN" ] || die "could not locate the main worktree"
cd "$MAIN"

# Which branch is the base: --base, then `git config worktree-cycle.base`, then whatever the main
# worktree has checked out. The last one is the branch finish-worktree.sh will merge into, so it is
# the only default that cannot disagree with finish; a hard-coded name breaks every repository
# that integrates on something else.
MAIN_BRANCH="$(git symbolic-ref --short -q HEAD 2>/dev/null)" || MAIN_BRANCH=""
if [ -z "$BASE" ]; then
  BASE="$(git config --get worktree-cycle.base 2>/dev/null)" || BASE=""
  [ -z "$BASE" ] || BASE_SRC="git config worktree-cycle.base"
fi
if [ -z "$BASE" ]; then
  [ -n "$MAIN_BRANCH" ] \
    || die "the main worktree ($MAIN) is on a detached HEAD, so there is no default base. Pass --base <branch> or set: git config worktree-cycle.base <branch>"
  BASE="$MAIN_BRANCH"
elif [ -n "$MAIN_BRANCH" ] && [ "$BASE" != "$MAIN_BRANCH" ]; then
  warn "base '$BASE' (from $BASE_SRC) is not the branch checked out in the main worktree ('$MAIN_BRANCH')."
  echo "    finish-worktree.sh merges in the main worktree, so switch it to '$BASE' before finishing." >&2
fi

# base = HEAD of the LOCAL integration branch. If that branch does not exist locally, stop.
# Falling back to the remote is exactly the accident this script exists to prevent.
git show-ref --verify --quiet "refs/heads/$BASE" \
  || die "no local branch '$BASE' (branching from the remote defeats the purpose of this script)"
BASE_SHA="$(git rev-parse "refs/heads/$BASE")"
BASE_SHORT="$(git rev-parse --short "refs/heads/$BASE")"

# Path: existing .worktrees > existing .claude/worktrees > default .worktrees.
if [ -z "$WTPATH" ]; then
  if   [ -d "$MAIN/.worktrees" ];        then WTPATH="$MAIN/.worktrees/$NAME"
  elif [ -d "$MAIN/.claude/worktrees" ]; then WTPATH="$MAIN/.claude/worktrees/$NAME"
  else WTPATH="$MAIN/.worktrees/$NAME"; fi
fi
# An empty directory here is the residue finish leaves on Windows when it could not remove the
# worktree directory itself (see finish-worktree.sh). That lock belongs to whichever process had
# its current directory inside the worktree and outlives the finish run, so finish cannot clear
# it. Refusing the path would let that residue block this worktree name for good, so reclaim it.
# rmdir refuses a non-empty directory, which is exactly the guarantee needed here: real work
# can never be destroyed by this, and anything else still falls through to the guard below.
if [ -d "$WTPATH" ] && rmdir "$WTPATH" 2>/dev/null; then
  echo "· reclaimed an empty leftover directory: $WTPATH"
fi
[ -e "$WTPATH" ] && die "already exists: $WTPATH"
git show-ref --verify --quiet "refs/heads/$BR" && die "branch already exists: $BR"

warn_if_base_behind "$BASE" || true

git worktree add "$WTPATH" -b "$BR" "refs/heads/$BASE"

# The worktree directory ignores itself: a `*` line in .worktrees/.gitignore (or
# .claude/worktrees/.gitignore) keeps every worktree there, and that file too, out of the main
# tree's status without an entry in each repository's own .gitignore. A .gitignore the user
# already keeps there gets only the `*` line; a tracked one is left alone, since editing it
# would dirty the main tree. Any other parent is the caller's directory: it is not written to,
# and a parent inside the repository that git does not ignore is warned about.
parent="$(dirname "$WTPATH")"
container=""
if   [ "$parent" -ef "$MAIN/.worktrees" ];        then container=".worktrees"
elif [ "$parent" -ef "$MAIN/.claude/worktrees" ]; then container=".claude/worktrees"; fi
if [ -n "$container" ] && ! git ls-files --error-unmatch -- "$container/.gitignore" >/dev/null 2>&1; then
  ign="$MAIN/$container/.gitignore"
  if ! { [ -f "$ign" ] && grep -q '^\*[[:space:]]*$' "$ign"; }; then
    if [ -s "$ign" ] && [ -n "$(tail -c 1 "$ign")" ]; then sep=$'\n'; else sep=""; fi
    if printf '%s*\n' "$sep" >> "$ign"; then
      echo "· $container/.gitignore ignores the worktrees there"
    else
      warn "could not write $ign; the worktree may show up as untracked in the main tree."
    fi
  fi
fi
# check-ignore exits 1 for "not ignored" and 128 for a path outside the repository (or the
# repository root itself, given as a parent).
ign_rc=0; ign_rc2=0
git check-ignore -q "$parent" 2>/dev/null || ign_rc=$?
git check-ignore -q "$WTPATH" 2>/dev/null || ign_rc2=$?
if [ "$ign_rc2" = 1 ] && [ "$ign_rc" != 0 ]; then
  warn "$parent is not gitignored — the worktree will show up as untracked in the main tree."
  echo "    Add it to .gitignore or .git/info/exclude." >&2
fi

# Assert the base: the new worktree HEAD must equal the local integration branch HEAD.
# This catches a stale base at creation time instead of at squash-merge time.
NEW_SHA="$(git -C "$WTPATH" rev-parse HEAD)"
[ "$NEW_SHA" = "$BASE_SHA" ] \
  || die "base mismatch: worktree $NEW_SHA != $BASE $BASE_SHA (unexpected — investigate before working)"

# Record the base on the branch so finish-worktree.sh merges back into the same branch even when
# the main worktree has since moved. git drops this with the branch's config on `branch -D`.
git config "branch.$BR.worktreeCycleBase" "$BASE" \
  || warn "could not record the base on '$BR'; pass --base $BASE to finish-worktree.sh"

# Claude Code's rule: a wholly ignored directory is entered only when it matches itself or an
# anchored pattern names it. Matching is check-ignore in an empty repository.
include_matches() {
  local rc=0
  git -C "$inc_dir/m" -c core.excludesFile="$MAIN/.worktreeinclude" check-ignore -z --stdin || rc=$?
  [ "$rc" -le 1 ]
}
include_reaches() {
  local l first lit
  for l in "${INC_ANCHORED[@]}"; do
    case "$l" in
      '**/'*) first="${l#\*\*/}"; first="${first%%/*}"
              case "/$1" in */"$first"/*) return 0 ;; esac ;;
      *)      lit="${l%%[\*\?\[]*}"
              case "$1" in "$lit"*) return 0 ;; esac
              case "$lit" in "$1"*) return 0 ;; esac ;;
    esac
  done
  return 1
}
list_included() {
  local e pending="" d i=0 n_probed=0 n_whole=0 n_reach=0 probed=() whole=() reach=()
  git ls-files -z --others --ignored --exclude-standard --directory > "$inc_dir/all" 2>"$inc_dir/err" || return 1
  {
    while IFS= read -r -d '' e; do
      if [ -n "$pending" ]; then
        case "$e" in "$pending"*) ;; *) printf '%s\0' "$pending" >&4 ;; esac
        pending=""
      fi
      case "$e" in */) pending="$e" ;; *) printf '%s\0' "$e" >&3 ;; esac
    done < "$inc_dir/all"
    [ -z "$pending" ] || printf '%s\0' "$pending" >&4
  } 3> "$inc_dir/files" 4> "$inc_dir/dirs"
  git init -q "$inc_dir/m" || return 1
  include_matches < "$inc_dir/files" > "$inc_dir/ignored" || return 1
  while IFS= read -r -d '' d; do printf '%swtc-dir-probe\0' "$d"; done < "$inc_dir/dirs" > "$inc_dir/probes"
  include_matches < "$inc_dir/probes" > "$inc_dir/probed" || return 1
  INC_ANCHORED=(); INC_ANCHORED_N=0
  while IFS= read -r e || [ -n "$e" ]; do
    e="${e%$'\r'}"
    case "$e" in ''|'#'*|'!'*) continue ;; esac
    e="${e#/}"
    case "${e%/}" in */*) INC_ANCHORED+=("$e"); INC_ANCHORED_N=$((INC_ANCHORED_N + 1)) ;; esac
  done < "$MAIN/.worktreeinclude"
  while IFS= read -r -d '' e; do probed+=("$e"); n_probed=$((n_probed + 1)); done < "$inc_dir/probed"
  while IFS= read -r -d '' d; do
    if [ "$i" -lt "$n_probed" ] && [ "${probed[$i]}" = "${d}wtc-dir-probe" ]; then
      whole+=("$d"); n_whole=$((n_whole + 1)); i=$((i + 1))
    elif [ "$INC_ANCHORED_N" -gt 0 ] && include_reaches "$d"; then
      reach+=("$d"); n_reach=$((n_reach + 1))
    fi
  done < "$inc_dir/dirs"
  if [ "$n_whole" -gt 0 ]; then
    git --literal-pathspecs ls-files -z --others --ignored --exclude-standard -- "${whole[@]}" \
      >> "$inc_dir/ignored" 2>>"$inc_dir/err" || return 1
  fi
  if [ "$n_reach" -gt 0 ]; then
    git --literal-pathspecs ls-files -z --others --ignored --exclude-from=.worktreeinclude -- "${reach[@]}" \
      >> "$inc_dir/ignored" 2>>"$inc_dir/err" || return 1
  fi
}

# Git for Windows lists files through junctions, so every ancestor directory is checked for a link.
INCLUDE_FAILED=0
if [ -f "$MAIN/.worktreeinclude" ]; then
  inc_dir="$(mktemp -d)"
  inc_n=0; inc_kept=0; inc_links=0; inc_rc=0
  list_included || inc_rc=1
  if [ "$inc_rc" != 0 ]; then
    cat "$inc_dir/err" >&2 2>/dev/null || true
    INCLUDE_FAILED=1
    warn "could not list the files .worktreeinclude names; nothing was copied."
  else
    prev_dir="/"; dir_linked=0
    while IFS= read -r -d '' rel; do
      case "$rel" in */) continue ;; esac
      dir=""; case "$rel" in */*) dir="${rel%/*}" ;; esac
      if [ "$dir" != "$prev_dir" ]; then
        prev_dir="$dir"; dir_linked=0; d="$dir"
        while [ -n "$d" ]; do
          if [ -L "$d" ]; then dir_linked=1; break; fi
          case "$d" in */*) d="${d%/*}" ;; *) d="" ;; esac
        done
      fi
      if [ "$dir_linked" = 1 ] || [ -L "$rel" ] || [ ! -f "$rel" ]; then
        inc_links=$((inc_links + 1)); continue
      fi
      if [ -e "$WTPATH/$rel" ] || [ -L "$WTPATH/$rel" ]; then
        inc_kept=$((inc_kept + 1)); continue
      fi
      printf './%s\0' "$rel"
      inc_n=$((inc_n + 1))
    done < "$inc_dir/ignored" > "$inc_dir/copy"
    inc_copied=0
    if [ "$inc_n" -gt 0 ]; then
      tar -cf - --null -T "$inc_dir/copy" | tar -C "$WTPATH" -xf - || INCLUDE_FAILED=1
      while IFS= read -r -d '' rel; do
        if [ -f "$WTPATH/$rel" ]; then inc_copied=$((inc_copied + 1)); else
          INCLUDE_FAILED=1; warn "not copied: ${rel#./}"; fi
      done < "$inc_dir/copy"
    fi
    extra=""
    [ "$inc_kept" = 0 ] || extra="$extra, kept $inc_kept already present"
    [ "$inc_links" = 0 ] || extra="$extra, skipped $inc_links link(s) or special file(s)"
    echo "· .worktreeinclude: copied $inc_copied file(s)$extra"
  fi
  rm -rf "$inc_dir"
fi

SETUP_CMD="$(git config --get worktree-cycle.setup 2>/dev/null)" || SETUP_CMD=""
setup_retry() {
  printf 'cd %q && WORKTREE_PATH=%q WORKTREE_BASE=%q WORKTREE_PORT_BASE=%q sh -c "$(git config --get worktree-cycle.setup)"\n' \
    "$WTPATH" "$WTPATH" "$BASE" "$PORT_BASE"
}

# Reserve a port block for this worktree. The record goes in the worktree's git directory, NOT
# in the worktree itself: finish-worktree.sh requires `git status --porcelain` to be completely
# empty there (untracked included), so a file in the tree would block every finish for the life
# of the worktree. In the git directory it is invisible to status and `git worktree remove`
# deletes it along with everything else it owns.
#
# A failure here is never fatal. The worktree is the point; the ports are a convenience, and
# refusing to create a worktree because a block could not be reserved would be the wrong trade.
PORTS_FILE=""
WT_GITDIR="$(git -C "$WTPATH" rev-parse --absolute-git-dir)"
PORT_ARGS=(--repo "$MAIN" --branch "$BR" --git-dir "$WT_GITDIR")
[ -z "$PORT_BASE" ] || PORT_ARGS+=(--port-base "$PORT_BASE")
PYTHON=""
for candidate in python3 python; do
  if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; assert sys.version_info >= (3, 10)' 2>/dev/null; then
    PYTHON="$candidate"; break
  fi
done
if [ -n "$PYTHON" ] && ASSIGNED="$("$PYTHON" "$SCRIPT_DIR/reserve-ports.py" "${PORT_ARGS[@]}")"; then
  PORT_BASE="$ASSIGNED"
  PORTS_FILE="$WT_GITDIR/worktree-ports"
else
  if [ -n "$PYTHON" ]; then
    echo "⚠️  worktree created at $WTPATH, but the port allocator failed (its error is above)." >&2
  else
    echo "⚠️  worktree created at $WTPATH, but no port reservation: Python 3.10+ not found (tried python3, python)." >&2
  fi
  # %q keeps the retry pasteable when a path holds spaces.
  retry="$(printf '%q ' "${PYTHON:-python3}" "$SCRIPT_DIR/reserve-ports.py" "${PORT_ARGS[@]}")"
  echo "    Do not rerun start. Reserve ports for this worktree with:" >&2
  echo "      ${retry% }" >&2
  if [ -n "$PORT_BASE" ]; then
    if [ -n "$SETUP_CMD" ]; then
      echo "    The setup command (worktree-cycle.setup) was not run. After reserving the ports, run:" >&2
      echo "      $(setup_retry)" >&2
    fi
    exit 1
  fi
  PORT_BASE=""
fi

SETUP_FAILED=0
if [ -n "$SETUP_CMD" ]; then
  echo "· setup (worktree-cycle.setup): $SETUP_CMD"
  setup_rc=0
  ( cd "$WTPATH" && WORKTREE_PATH="$WTPATH" WORKTREE_BASE="$BASE" WORKTREE_PORT_BASE="$PORT_BASE" \
      sh -c "$SETUP_CMD" ) || setup_rc=$?
  if [ "$setup_rc" != 0 ]; then
    SETUP_FAILED=1
    echo "⚠️  worktree created at $WTPATH, but the setup command failed (exit $setup_rc)." >&2
    echo "    Do not rerun start. Fix the cause, then rerun the setup with:" >&2
    echo "      $(setup_retry)" >&2
  fi
fi
if [ "$INCLUDE_FAILED" = 1 ]; then
  echo "⚠️  worktree created at $WTPATH, but some files .worktreeinclude names were not copied (listed above)." >&2
  echo "    Do not rerun start. Copy them from $MAIN by hand." >&2
fi
[ "$SETUP_FAILED" = 0 ] && [ "$INCLUDE_FAILED" = 0 ] || exit 1

echo
echo "✅ worktree created: $WTPATH"
echo "   branch $BR  ←  local $BASE HEAD ($BASE_SHORT)  [base asserted]"
if [ -n "$PORT_BASE" ]; then
  echo "   ports  $PORT_BASE-$(( PORT_BASE + PORT_BLOCK - 1 ))  →  $PORTS_FILE"
  echo "          run only the stack you are changing on these; point the rest at the shared"
  echo "          instances and never restart a server you did not start."
fi
echo "   start working: cd \"$WTPATH\""
echo "   when done:     finish-worktree.sh -b $BR -m \"<conventional commit>\"   (merges into $BASE)"

# Advisory: the other active worktrees and the area each one changes, so parallel work on the
# same files is visible before it starts. Never fails the run.
if [ -n "$PYTHON" ]; then
  echo
  "$PYTHON" "$SCRIPT_DIR/worktree_overlap.py" list --repo "$MAIN" --exclude "$WTPATH" || true
fi
