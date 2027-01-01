#!/usr/bin/env bash
# finish-worktree.sh — merge a finished worktree branch into the local integration branch (one
# squash commit, a merge commit, or a fast-forward — whatever the repository uses), then remove
# the worktree and delete the branch.
#
# Design notes — every guard here exists because the failure it prevents is expensive:
#   - This script NEVER pushes. Publishing the integration branch stays a separate human step.
#   - The worktree base must be the local integration branch HEAD (see start-worktree.sh).
#     A stale base surfaces as a merge conflict; the main worktree is restored and the
#     script stops rather than leaving a half-merged index behind.
#   - Plan documents git ignores (.plans/, an ignored .agents/plans/, ...) do not show in the
#     worktree's status and are in no commit, so removing the worktree would lose them silently.
#     Any that the main worktree does not already hold byte for byte stop the run;
#     --discard-ignored-plans drops them, and is only for when the user said they may go.
#     Other ignored files (node_modules, build output) go with the worktree as before.
#   - A squash merge is not recorded as a merge, so deleting the branch needs -D, not -d.
#   - The main worktree must be clean (tracked files) before merging, so the new commit
#     cannot swallow unrelated staged work and conflict recovery cannot destroy it. pr merges
#     nothing locally and only cleans up, so it skips this.
#   - Cleanup failures are failures: if the worktree or the branch cannot be removed, the
#     script reports what is left over and exits non-zero instead of claiming success.
#   - Untracked files in the main worktree are allowed, but git aborts the merge when an
#     incoming path already exists untracked there (work drafted in the main tree, then
#     committed from the worktree). Those files are stashed automatically — never deleted,
#     never moved aside invisibly — and the stash ref is reported.
#   - Tracked changes in the main worktree stay a hard stop unless --autostash-tracked is
#     given, in which case they are parked and put back after the merge. ff makes no commit
#     that could swallow them, so there only changes to the branch's own files stop it.
#   - A base that trails its remote counterpart is reported, never blocked: this skill works
#     off the LOCAL branch by design. Nothing here touches the network.
#   - A branch whose tip is not in the landed result (squash, squash/rebase PR) is kept under
#     refs/worktree-cycle/backup/<branch> before `branch -D`; the restore command is printed.
#   - Files the branch changes that another active worktree also changes are a warning,
#     never a stop (worktree_overlap.py check; skipped for pr and without Python 3.10+).
#
# Usage (from the MAIN worktree — never from inside the worktree being removed):
#   finish-worktree.sh -b <branch> -m "<conventional commit message>" [-m "<body>" ...]
#                      [-w <worktree-path>] [--base <branch>] [--strategy squash|merge|ff|pr]
#                      [--dry-run] [--no-autostash] [--autostash-tracked]
#                      [--discard-ignored-plans]
#
# A relative -w resolves against the directory you invoked the script from.
#
# Strategy (how the branch lands), first match wins: --strategy; git config
# worktree-cycle.strategy; squash.
#   squash  one new commit on base with the -m message (git merge --squash + commit)
#   merge   a merge commit with the -m message, branch history kept (git merge --no-ff)
#   ff      fast-forward base to the branch, no new commit, -m not used (git merge --ff-only);
#           refuses when base has moved — rebase the branch onto base first
#   pr      merge nothing: the branch went through a pull request merged on the server. Only
#           clean up, and only once the branch content is in base — checked against the
#           remote-tracking base (fetch first; this script never touches the network) or the
#           local base, whichever has it. Squash-, rebase- and merge-commit PRs all count.
#
# Base (the branch merged into), first match wins: --base; the base start-worktree.sh recorded on
# the branch (git config branch.<branch>.worktreeCycleBase); git config worktree-cycle.base. With
# none of them the run stops and asks for --base; it never guesses from the main worktree's branch.
#
# Typical flow:
#   1) implement and commit inside the worktree (tests green)
#   2) return to the main worktree, keeping the worktree on disk
#   3) run this script → merge + cleanup
#   4) publish yourself when ready: git push <remote> <base>

set -euo pipefail

BASE=""
BASE_SET=0
STRATEGY=""
STRATEGY_SET=0
BRANCH=""
MSG=""
WT=""
DRY=0
AUTOSTASH=1
AUTOSTASH_TRACKED=0
DISCARD_PLANS=0
PWD0="$PWD"   # captured before we move to the main worktree

die()   { echo "‼️  $*" >&2; exit 1; }
info()  { echo "· $*"; }
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "$0"; }

# Absolute already? Accept POSIX (/x), MSYS (/c/x) and Windows drive (C:/x, C:\x) forms.
abspath() {
  case "$1" in
    /*|[A-Za-z]:[\\/]*) printf '%s\n' "$1" ;;
    *)                  printf '%s\n' "$PWD0/$1" ;;
  esac
}

# Normalize a directory to the shell's own path form so prefix comparison is meaningful.
# Needed on Windows: $PWD is /c/repo while git prints C:/repo, and a naive compare would
# silently skip the "running inside the worktree" guard exactly where it matters most.
# NB: the empty-string check is load-bearing. `cd ""` SUCCEEDS in bash and leaves you where you
# are, so without it realdir "" returns the current directory — which made the guard below
# announce "you are inside the worktree being removed ()" for any branch that has no worktree.
realdir() {
  [ -n "${1:-}" ] || { printf '%s\n' ""; return 0; }
  local dir
  dir="$( (cd "$1" 2>/dev/null && pwd -P) )" || { printf '%s\n' ""; return 0; }
  # Git Bash maps %TEMP% to /tmp for one spelling of a path and not the other, so two
  # names for one directory compared unequal there. cygpath -m gives both one form.
  if command -v cygpath >/dev/null 2>&1; then
    dir="$(cygpath -m "$dir" 2>/dev/null)" || true
  fi
  printf '%s\n' "$dir"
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

# warn_if_base_behind <branch> — advisory only. Branching from and merging into the LOCAL
# branch is the whole point of this skill, so a behind base is reported, never blocked.
warn_if_base_behind() {
  local b="$1" ref n
  ref="$(upstream_counterpart "$b")"
  [ -n "$ref" ] || return 0
  n="$(git rev-list --count "$b..$ref" 2>/dev/null)" || return 0
  [ -n "$n" ] && [ "$n" -gt 0 ] || return 0
  echo "⚠️  local '$b' is $n commit(s) behind $ref (read from refs you already have; no fetch)." >&2
  echo "    Proceeding — this skill works off the local branch by design. Pull first if that matters here." >&2
}

while [ $# -gt 0 ]; do
  case "$1" in
    -b|--branch)   [ $# -ge 2 ] || die "-b/--branch requires a value";   BRANCH="$2"; shift 2;;
    # Repeated -m become paragraphs, as with `git commit -m title -m body`.
    -m|--message)  [ $# -ge 2 ] || die "-m/--message requires a value"
                   if [ -n "$MSG" ]; then MSG="$MSG"$'\n\n'"$2"; else MSG="$2"; fi; shift 2;;
    -w|--worktree) [ $# -ge 2 ] || die "-w/--worktree requires a value"; WT="$2";     shift 2;;
    --base)        [ $# -ge 2 ] || die "--base requires a value";        BASE="$2"; BASE_SET=1; shift 2;;
    --strategy)    [ $# -ge 2 ] || die "--strategy requires a value (squash, merge, ff or pr)"
                   STRATEGY="$2"; STRATEGY_SET=1; shift 2;;
    --dry-run)     DRY=1; shift;;
    --no-autostash)       AUTOSTASH=0; shift;;
    --autostash-tracked)  AUTOSTASH_TRACKED=1; shift;;
    --discard-ignored-plans) DISCARD_PLANS=1; shift;;
    -h|--help)     usage; exit 0;;
    *) die "unknown argument: $1";;
  esac
done

[ -n "$BRANCH" ] || die "-b/--branch required"
[ "$BASE_SET" = "0" ] || [ -n "$BASE" ] || die "--base requires a branch name"
[ "$STRATEGY_SET" = "0" ] || [ -n "$STRATEGY" ] || die "--strategy requires a value (squash, merge, ff or pr)"
if [ -n "$WT" ]; then WT="$(abspath "$WT")"; fi

# Move to the main worktree so this works from inside any worktree. The list is captured
# first: piping git straight into an early-exit consumer can trip pipefail on SIGPIPE.
WT_LIST="$(git worktree list --porcelain)" || die "not a git repository"
MAIN="$(printf '%s\n' "$WT_LIST" | awk 'NR==1 && /^worktree /{print substr($0,10)}')"
[ -n "$MAIN" ] || die "could not locate the main worktree (is this a git repository?)"
cd "$MAIN"

BASE_SOURCE="--base"
if [ -z "$BASE" ]; then
  BASE="$(git config --get "branch.$BRANCH.worktreeCycleBase" 2>/dev/null)" || BASE=""
  BASE_SOURCE="the base recorded when $BRANCH was started (branch.$BRANCH.worktreeCycleBase)"
fi
if [ -z "$BASE" ]; then
  BASE="$(git config --get worktree-cycle.base 2>/dev/null)" || BASE=""
  BASE_SOURCE="git config worktree-cycle.base"
fi
if [ -z "$BASE" ]; then
  # No record: the branch predates recorded bases or was made by a plain `git worktree add`.
  # Merging into whatever the main worktree happens to be on could land it on the wrong
  # branch, so the caller names the base.
  cur_branch="$(git symbolic-ref --short -q HEAD 2>/dev/null)" || cur_branch=""
  die "no base is recorded for $BRANCH and worktree-cycle.base is unset. Pass --base <branch>${cur_branch:+ (the main worktree is on '$cur_branch')}"
fi
git show-ref --verify --quiet "refs/heads/$BASE" \
  || die "base '$BASE' from $BASE_SOURCE does not exist as a local branch. Pass --base <branch> to choose another"

[ "$BRANCH" != "$BASE" ] || die "the target branch is the same as base ($BASE)"

STRATEGY_SOURCE="--strategy"
if [ -z "$STRATEGY" ]; then
  # Per base first: one repository can squash feature → dev and fast-forward hotfix → main.
  STRATEGY="$(git config --get "branch.$BASE.worktreeCycleStrategy" 2>/dev/null)" || STRATEGY=""
  STRATEGY_SOURCE="git config branch.$BASE.worktreeCycleStrategy"
fi
if [ -z "$STRATEGY" ]; then
  STRATEGY="$(git config --get worktree-cycle.strategy 2>/dev/null)" || STRATEGY=""
  STRATEGY_SOURCE="git config worktree-cycle.strategy"
fi
if [ -z "$STRATEGY" ]; then
  # Nothing recorded. Squash is the default, but a base whose recent first-parent history has
  # merge commits lands work some other way (merge commits or pull requests); squashing there
  # would quietly break its convention, so ask instead of guessing.
  # "Recent" = the last 50 first-parent commits; a line with more than two hashes is a merge.
  recent_merge="$(git rev-list --first-parent --parents --max-count=50 "$BASE" 2>/dev/null \
                    | awk 'NF > 2 { print $1; exit }')"
  if [ -n "$recent_merge" ]; then
    die "no strategy is recorded and '$BASE' has merge commits in its recent history, so it may land work as merge commits or pull requests — not squash. Nothing was changed.
    Pass --strategy squash|merge|ff|pr, and record it: git config worktree-cycle.strategy <s>
    (or per base: git config branch.$BASE.worktreeCycleStrategy <s>)."
  fi
  STRATEGY=squash; STRATEGY_SOURCE="default"
fi
case "$STRATEGY" in
  squash|merge|ff|pr) ;;
  *) die "unknown strategy '$STRATEGY' from $STRATEGY_SOURCE — use squash, merge, ff or pr";;
esac
if [ "$STRATEGY" = "ff" ] || [ "$STRATEGY" = "pr" ]; then
  # Neither makes a commit here, so there is nothing for -m to name. Say so instead of
  # silently dropping a message the caller expected to see in the log.
  [ -z "$MSG" ] || info "strategy $STRATEGY makes no new commit — the -m message is not used"
else
  [ -n "$MSG" ] || die "-m/--message required for strategy $STRATEGY (Conventional Commits: 'feat(scope): …')"
fi

# Resolve the worktree path from the branch when it was not given.
if [ -z "$WT" ]; then
  WT="$(printf '%s\n' "$WT_LIST" | awk -v b="branch refs/heads/$BRANCH" '
    /^worktree /{p=substr($0,10)}
    $0==b && !found {print p; found=1}')"
fi
# The branch checked out in the main worktree is not a worktree to clean up — "its worktree"
# would be the main tree. Only reachable under pr (the other strategies require the main tree on
# base), but checked for every strategy so the cleanup below can never aim at $MAIN.
if [ -n "$WT" ] && [ "$(realdir "$WT")" = "$(realdir "$MAIN")" ]; then
  die "'$BRANCH' is checked out in the main worktree ($MAIN), not in a worktree of its own. Switch the main worktree to another branch first; nothing was changed"
fi

# ── guards (nothing is modified until all of them pass) ──────────────────────
# A. The caller must not be standing inside the worktree we are about to delete.
#    On Windows the removal fails outright because the OS locks a process' cwd; on POSIX it
#    succeeds and leaves the caller's shell in a directory that no longer exists.
WT_REAL="$(realdir "$WT")"
if [ -n "$WT" ] && [ -n "$WT_REAL" ]; then
  PWD_REAL="$(realdir "$PWD0")"
  [ -n "$PWD_REAL" ] || PWD_REAL="$PWD0"
  case "$PWD_REAL/" in
    "$WT_REAL"/*) die "you are inside the worktree being removed ($WT). cd to the main worktree ($MAIN) first";;
  esac
fi

# B. The main worktree is on base with a clean TRACKED tree. This keeps the squash commit
#    from swallowing someone else's staged work, and keeps conflict recovery (reset --hard)
#    from destroying it. Untracked scratch files (screenshots, plans) are fine.
#    pr merges nothing into the main worktree, so neither condition applies to it.
TRACKED_DIRTY=0
FF_OVER_DIRTY=0

# ff_overlap_guard — stop when the fast-forward would touch an uncommitted path. The index is
# compared as well as the files (a staged edit can be undone on disk), and a file on one side
# that is a directory on the other counts: git replaces a staged new `x` with an incoming `x/y`.
ff_overlap_guard() {
  local dirty staged incoming both
  dirty="$(git diff -z --no-renames --name-only HEAD | tr '\0' '\n')" \
    && staged="$(git diff -z --no-renames --cached --name-only | tr '\0' '\n')" \
    && incoming="$(git diff -z --no-renames --name-only "$BASE" "$BRANCH" | tr '\0' '\n')" \
    || die "could not compare the main worktree's uncommitted changes with '$BRANCH'. Nothing was changed"
  both="$( { printf '%s\n' "$dirty" "$staged" | sed 's/^/D\t/'; printf '%s\n' "$incoming" | sed 's/^/I\t/'; } \
    | awk -F'\t' '
        $2=="" { next }
        $1=="D" { d[$2]; p=$2; while (sub(/\/[^\/]*$/, "", p)) under[p]; next }
        { hit=($2 in d) || ($2 in under); p=$2
          while (!hit && sub(/\/[^\/]*$/, "", p)) hit=(p in d)
          if (hit) print "      " $2 }')"
  [ -z "$both" ] || die "the main worktree has uncommitted changes to files '$BRANCH' also changes — nothing was changed:
$both
    Commit or stash those first, or pass --autostash-tracked to park them across the fast-forward."
}

if [ "$STRATEGY" != "pr" ]; then
cur="$(git rev-parse --abbrev-ref HEAD)"
[ "$cur" = "$BASE" ] || die "the main worktree is on '$cur', not '$BASE'. Switch to '$BASE' first"
! git rev-parse -q --verify MERGE_HEAD >/dev/null \
  || die "the main worktree is in the middle of a merge — commit or abort it first. Nothing was changed"
if ! { git diff --quiet && git diff --cached --quiet; }; then
  [ -z "$(git ls-files -u)" ] \
    || die "the main worktree has unresolved merge conflicts — finish or abort that merge first. Nothing was changed"
  if [ "$AUTOSTASH_TRACKED" = "1" ]; then TRACKED_DIRTY=1
  elif [ "$STRATEGY" = "ff" ]; then FF_OVER_DIRTY=1
  else die "the main worktree has uncommitted changes to tracked files — commit or stash them first, or pass --autostash-tracked to park them across the merge (untracked scratch files are fine; --strategy ff also leaves changes to other files alone)"
  fi
fi
fi

# C. The branch exists and actually has something to merge — or, for pr, has already landed.
git show-ref --verify --quiet "refs/heads/$BRANCH" || die "no such branch: '$BRANCH'"

# content_in <ref> — the branch's changes are already in <ref>. Ancestry covers merge-commit and
# fast-forward PRs; a squash or rebase PR rewrites the commits, so the second test merges the
# branch into <ref> in memory and asks whether that changes anything.
#
# The in-memory merge honours .gitattributes merge drivers, and a driver that keeps "ours"
# (merge=ours on a CHANGELOG or lockfile) drops the branch's edit and still returns ref's tree —
# a false "landed" that would delete unmerged work. So every path the branch changed that has a
# merge driver must be byte-identical in ref. That can refuse a landed PR whose file base changed
# again later; refusing is the safe side, and the message says what to do.
#
# Returns 0 landed, 1 not landed, 2 cannot tell (CMP_ERROR says why). Paths come from -z: the
# default output quotes non-ASCII names ("\355..."), which check-attr and rev-parse then miss.
CMP_ERROR=""
content_in() {
  local ref="$1" tree mb changed path out rc attr in_ref in_branch
  git merge-base --is-ancestor "$BRANCH" "$ref" 2>/dev/null && return 0
  tree="$(git merge-tree --write-tree "$ref" "$BRANCH" 2>/dev/null)" || return 1
  [ "$tree" = "$(git rev-parse "$ref^{tree}")" ] || return 1
  mb="$(git merge-base "$ref" "$BRANCH" 2>/dev/null)" || return 1
  changed="$(git diff -z --name-only "$mb" "$BRANCH" | tr '\0' '\n')" \
    || { CMP_ERROR="could not list the files '$BRANCH' changes"; return 2; }
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    # check-attr --source is git 2.40+; older git rejects it as a usage error (129), and the
    # attributes of the current checkout are the closest stand-in.
    rc=0; out="$(git check-attr --source="$BRANCH" merge -- "$path" 2>/dev/null)" || rc=$?
    if [ "$rc" = 129 ]; then
      rc=0; out="$(git check-attr merge -- "$path")" || rc=$?
    fi
    [ "$rc" = 0 ] || { CMP_ERROR="could not read the merge attribute of '$path'"; return 2; }
    attr="${out##*: merge: }"
    case "$attr" in unspecified|set|unset|"") continue ;; esac
    in_ref="$(git rev-parse -q --verify "$ref:$path" 2>/dev/null)" || in_ref=""
    in_branch="$(git rev-parse -q --verify "$BRANCH:$path" 2>/dev/null)" || in_branch=""
    [ -n "$in_ref$in_branch" ] || continue
    if [ -z "$in_ref" ]; then
      CMP_ERROR="'$path' has a merge driver, exists in $BRANCH and is missing from $ref"; return 2
    fi
    if [ -z "$in_branch" ]; then
      CMP_ERROR="'$path' has a merge driver, exists in $ref and is missing from $BRANCH"; return 2
    fi
    [ "$in_ref" = "$in_branch" ] || return 1
  done <<EOF
$changed
EOF
  return 0
}
LANDED_REF=""
LANDED_ON="$BASE"   # where the result lives, for the closing messages
if [ "$STRATEGY" = "pr" ]; then
  ahead=0
  for ref in "$(upstream_counterpart "$BASE")" "$BASE"; do
    [ -n "$ref" ] || continue
    rc=0; content_in "$ref" || rc=$?
    if [ "$rc" = 0 ]; then LANDED_REF="$ref"; break; fi
    [ "$rc" = 1 ] || die "cannot tell whether '$BRANCH' landed in $ref: $CMP_ERROR. Nothing was changed.
    Check by hand, then remove the worktree and branch yourself if it did land."
  done
  remote_ref="$(upstream_counterpart "$BASE")"
  [ -n "$LANDED_REF" ] || die "'$BRANCH' is not in ${remote_ref:+$remote_ref or }$BASE yet, so the pull request has not landed — nothing was changed.
    Fetch first if it was merged on the server (git fetch), then re-run. If base has since changed
    the same lines again, this check cannot see the PR; remove the worktree and branch by hand."
  LANDED_ON="$LANDED_REF"
else
  ahead="$(git rev-list --count "$BASE..$BRANCH")"
  [ "$ahead" -gt 0 ] || die "'$BRANCH' has no commits beyond '$BASE' (nothing to merge)"
  # ff can only move base forward. Say so now, before the dry-run exit and before any stash,
  # instead of discovering it mid-run.
  if [ "$STRATEGY" = "ff" ] && ! git merge-base --is-ancestor "$BASE" "$BRANCH"; then
    die "fast-forward impossible — nothing was changed. '$BASE' has commits that '$BRANCH' does not.
    Rebase the branch onto '$BASE' inside its worktree (git -C \"${WT:-<worktree>}\" rebase $BASE),
    verify again, then re-run."
  fi
  if [ "$FF_OVER_DIRTY" = "1" ]; then
    ff_overlap_guard
    info "the main worktree's uncommitted changes touch none of the incoming files; the fast-forward leaves them as they are"
  fi
  # A merge that would conflict is refused here, in memory, before the main worktree is touched.
  # git older than 2.38 has no --write-tree; the conflict recovery after the merge still applies.
  if [ "$STRATEGY" != "ff" ]; then
    rc=0
    mt="$(git -c core.quotepath=false merge-tree --write-tree --name-only --no-messages "$BASE" "$BRANCH" 2>/dev/null)" || rc=$?
    if [ "$rc" = 1 ]; then
      die "merging '$BRANCH' into '$BASE' would conflict — nothing was changed. Conflicting files:
$(printf '%s\n' "$mt" | sed '1d' | awk 'NF' | sed 's/^/      /')
    Rebase the branch onto '$BASE' inside its worktree (git -C \"${WT:-<worktree>}\" rebase $BASE),
    resolve and verify again, then re-run."
    elif [ "$rc" = 129 ]; then
      info "conflict pre-check skipped: git merge-tree --write-tree needs git 2.38+"
    elif [ "$rc" != 0 ]; then
      info "conflict pre-check skipped: git merge-tree exited $rc"
    fi
  fi
fi

# D. The worktree itself is clean, so nothing uncommitted is lost when it is removed.
if [ -n "$WT" ] && [ -d "$WT" ]; then
  wt_status="$(git -C "$WT" status --porcelain --untracked-files=normal)" \
    || die "could not read the status of the worktree ($WT), so it cannot be proven clean. Nothing was changed"
  [ -z "$wt_status" ] || die "the worktree ($WT) has uncommitted changes. Commit them first"
  # A locked worktree refuses a single --force, so step 3 would fail after the merge landed.
  # Someone locked it on purpose; unlocking is theirs to decide.
  wt_lock="$(git -C "$WT" rev-parse --absolute-git-dir)/locked"
  if [ -e "$wt_lock" ]; then
    wt_lock_reason="$(cat "$wt_lock" 2>/dev/null)" || wt_lock_reason=""
    die "the worktree ($WT) is locked${wt_lock_reason:+ ($wt_lock_reason)}, so it could not be removed after the merge. Nothing was changed. If it may go: git -C \"$MAIN\" worktree unlock \"$WT\""
  fi
fi

# D2. Ignored plan documents that exist only in this worktree. The status above cannot show them.
#     Looked for in the plan directories plan-graph reads: its defaults plus every configured one.
if [ -n "$WT" ] && [ -d "$WT" ]; then
  rc=0; plan_config="$(git -C "$WT" config --get-all plan-graph.dir)" || rc=$?
  [ "$rc" -le 1 ] || die "could not read git config plan-graph.dir, so ignored plans cannot be ruled out. Nothing was changed"
  PLAN_DIRS=(.agents/plans .plans docs/plans)
  while read -r dir; do   # default IFS: plan-graph trims these values too
    dir="$(printf '%s' "$dir" | tr '\\' '/' | sed 's|/*$||')"
    # The values plan-graph itself rejects: not a directory below the repository root.
    case "/$dir/" in //*|/./|*/../*|/[A-Za-z]:*) continue ;; esac
    PLAN_DIRS+=("$dir")
  done <<EOF
$plan_config
EOF
  ignored_plans="$(git -C "$WT" --literal-pathspecs ls-files -z --others --ignored --exclude-standard \
                     -- "${PLAN_DIRS[@]}" | tr '\0' '\n')" \
    || die "could not list the ignored files in the plan directories of $WT. Nothing was changed"
  plans_missing=""; plans_differ=""; plans_both=""; last_dir=""; in_link=0
  while IFS= read -r path; do
    case "$path" in
      ""|.gitignore|*/.gitignore|*/.DS_Store|*/Thumbs.db|*/desktop.ini) continue ;;
    esac
    # A link, or a file listed below one (git looks through Windows junctions): the original lives
    # elsewhere, and step 3 drops the link without touching it.
    [ ! -L "$WT/$path" ] || continue
    dir="${path%/*}"
    if [ "$dir" != "$last_dir" ]; then
      last_dir="$dir"; in_link=0
      while :; do
        if [ -L "$WT/$dir" ]; then in_link=1; break; fi
        case "$dir" in */*) dir="${dir%/*}" ;; *) break ;; esac
      done
    fi
    [ "$in_link" = "0" ] || continue
    if [ -f "$MAIN/$path" ]; then plans_both="$plans_both$path"$'\n'
    else plans_missing="$plans_missing      $path"$'\n'; fi
  done <<EOF
$ignored_plans
EOF
  if [ -n "$plans_both" ] && [ "$DISCARD_PLANS" = "0" ]; then
    # Two git calls for all files; a compare process per file takes minutes on Windows.
    hashes="$(printf '%s' "$plans_both" | git -C "$WT" hash-object --no-filters --stdin-paths)" \
      && main_hashes="$(printf '%s' "$plans_both" | git -C "$MAIN" hash-object --no-filters --stdin-paths)" \
      || die "could not compare the ignored plans of $WT with the main worktree. Nothing was changed"
    plans_differ="$(printf '%s\n%s\n%s' "$hashes" "$main_hashes" "$plans_both" | awk '
      { line[NR] = $0 }
      END { n = NR / 3; for (i = 1; i <= n; i++) if (line[i] != line[n + i]) print "      " line[2 * n + i] }')"
  fi
  if [ "$DISCARD_PLANS" = "0" ] && [ -n "$plans_missing$plans_differ" ]; then
    die "git ignores the plan files below, so removing the worktree ($WT) would delete them for good. Nothing was changed.${plans_missing:+
    Only in the worktree — copy the ones worth keeping to the same path in $MAIN:
${plans_missing%?}}${plans_differ:+
    Different in $MAIN — compare before copying, the main copy may be the newer one:
$plans_differ}
    Then re-run. Only if the user confirmed they can go: --discard-ignored-plans."
  fi
fi

# E. Untracked files in the main worktree that the merge would overwrite. Guard B deliberately
#    lets untracked scratch files through, but git aborts the merge when an incoming path
#    already exists untracked here — the common case being work drafted in the main tree and
#    then committed from the worktree. Detect it now so the failure is named accurately instead
#    of surfacing later as a misleading "conflict".
incoming=""
# -z: the default output quotes non-ASCII names ("\355..."), and --pathspec-file-nul below takes
# them literally, so a quoted name stashes nothing.
[ "$STRATEGY" = "pr" ] || incoming="$(git diff -z --name-only "$BASE...$BRANCH" 2>/dev/null | tr '\0' '\n')" \
  || die "'$BRANCH' and '$BASE' have no common ancestor, so this is not a worktree branched from '$BASE'. Nothing was changed; merge by hand if that is really what you want"
untracked="$(git ls-files -z --others --exclude-standard | tr '\0' '\n')"
collide="$(
  { printf '%s\n' "$untracked" | sed 's/^/U\t/'
    printf '%s\n' "$incoming"  | sed 's/^/I\t/'
  } | awk -F'\t' '
      $1=="U" && $2!="" { u[$2]; next }
      $1=="I" && $2!="" && ($2 in u) { print $2 }'
)"
COLLIDE_N=0
COLLIDE_LIST=()
while IFS= read -r line; do
  [ -n "$line" ] && COLLIDE_LIST+=("$line")
done <<EOF
$collide
EOF
COLLIDE_N="${#COLLIDE_LIST[@]}"

if [ "$COLLIDE_N" -gt 0 ] && [ "$AUTOSTASH" = "0" ]; then
  die "$COLLIDE_N untracked file(s) in the main worktree would be overwritten by this merge:
    $(printf '%s ' "${COLLIDE_LIST[@]}")
    Move or delete them, or drop --no-autostash to let them be stashed automatically."
fi

warn_if_base_behind "$BASE" || true

# F. Advisory: files this branch changes that another active worktree also changes. Never
#    blocks (landing first is legitimate); the other worktree has to rebase and re-check.
#    Same judgement as plan-graph's `overlap` (scripts/worktree_overlap.py is a shared copy).
#    pr already landed on the server, so there is nothing left to warn about.
if [ "$STRATEGY" != "pr" ]; then
  OVERLAP_PY=""
  for candidate in python3 python; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; assert sys.version_info >= (3, 10)' 2>/dev/null; then
      OVERLAP_PY="$candidate"; break
    fi
  done
  if [ -n "$OVERLAP_PY" ]; then
    "$OVERLAP_PY" "$(cd "$(dirname "$0")" && pwd)/worktree_overlap.py" check \
      --repo "$MAIN" --branch "$BRANCH" --base "$BASE" ${WT:+--exclude "$WT"} || true
  else
    info "overlap check skipped: Python 3.10+ not found"
  fi
fi

echo "──────────────────────────────────────────────"
if [ "$STRATEGY" = "pr" ]; then
  echo " base             : $BASE  (branch content found in $LANDED_REF @ $(git rev-parse --short "$LANDED_REF"))"
  echo " branch           : $BRANCH  (landed through a pull request — cleanup only)"
else
  echo " base (main tree) : $BASE @ $(git rev-parse --short HEAD)"
  echo " merge branch     : $BRANCH  (+$ahead commit)"
fi
echo " worktree         : ${WT:-<none found>}"
echo " strategy         : $STRATEGY  ($STRATEGY_SOURCE)"
case "$STRATEGY" in ff|pr) ;; *) echo " message          : $MSG" ;; esac
echo " push             : NO  (this script never pushes)"
[ "$COLLIDE_N" -gt 0 ] && echo " autostash        : $COLLIDE_N untracked file(s) the merge would overwrite"
[ "$TRACKED_DIRTY" = "1" ] && echo " autostash        : tracked changes parked and restored after the commit"
echo "──────────────────────────────────────────────"
[ "$DRY" = "1" ] && { info "dry-run — stopping here (nothing was changed)"; exit 0; }

# ── execute ─────────────────────────────────────────────────────────────────
# Serialize against other finishes in this repository.
#
# Every worktree shares ONE index and ONE main working tree, so two finishes are not
# independent: `git merge --squash` STAGES its result without committing, and a second finish
# then sees that staged work as "local changes", fails, and its recovery discards it. Guard B
# cannot prevent that — it looks once, and the other session can stage in the window that
# follows. The mutating half therefore runs under an exclusive lock, taken in the COMMON git
# dir so every worktree of the repository contends for the same one (unlike $GIT_DIR).
LOCK="$(git rev-parse --git-common-dir)/worktree-cycle-finish.lock"
LOCK_HELD=""
release_lock() { if [ -n "${LOCK_HELD:-}" ]; then rm -rf "$LOCK"; LOCK_HELD=""; fi; }
if mkdir "$LOCK" 2>/dev/null; then
  LOCK_HELD=1
  printf '%s
' "$$" > "$LOCK/pid"
else
  holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  # A lock whose owner is gone is stale — a killed run must not block the repository forever.
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    info "removing a stale finish lock left by pid $holder"
    rm -rf "$LOCK"
    if mkdir "$LOCK" 2>/dev/null; then LOCK_HELD=1; printf '%s
' "$$" > "$LOCK/pid"; fi
  fi
  [ -n "$LOCK_HELD" ] || die "another worktree-cycle finish is running here (pid ${holder:-unknown}).
    Two finishes share one index and one working tree, so running them at once can destroy the
    other one's staged merge. Wait for it to finish, then re-run."
fi
trap 'release_lock' EXIT

STASHED=0; STASH_SHA=""; TSTASHED=0; TSTASH_SHA=""

# pr merged on the server: nothing to stash, merge or commit here — straight to cleanup.
if [ "$STRATEGY" = "pr" ]; then
  newsha="$(git rev-parse --short "$LANDED_REF")"
  info "'$BRANCH' is already in $LANDED_REF ($newsha) — cleaning up"
else

# Guard B again, now that the lock is held. The first check ran before the lock existed, so
# anything another session staged in between is only visible now.
if [ "$TRACKED_DIRTY" = "0" ] && ! { git diff --quiet && git diff --cached --quiet; }; then
  [ "$STRATEGY" = "ff" ] || die "the main worktree gained uncommitted tracked changes while this run was starting —
    another session is probably mid-merge. Nothing was changed; re-run once it settles."
  ff_overlap_guard
fi

# 0) Park the colliding untracked files in a stash. Nothing is deleted: a stash is recoverable
#    and visible in `git stash list`, unlike moving the files aside by hand.
# Each stash is identified by the SHA it got at push time, never by position: the user's own
# stashes and other sessions' pushes move stash@{0}. `git stash pop`/`drop` reject a raw SHA
# ("is not a stash reference"), so stash_ref_of maps it to its current stash@{n} first.
# `git stash push` exits 0 when it saved nothing, so success is a new refs/stash, not the exit.
STASHED=0          # untracked-collision stash exists
STASH_SHA=""
TSTASHED=0         # tracked-changes stash exists (--autostash-tracked only)
TSTASH_SHA=""
stash_top() { git rev-parse -q --verify refs/stash 2>/dev/null || true; }
stash_ref_of() {
  local n
  n="$(git stash list --format=%H | awk -v s="$1" '$0 == s { print NR - 1; exit }')"
  [ -z "$n" ] || printf 'stash@{%s}\n' "$n"
}
# stash_hint <sha> — what to type to reach that stash: its stash@{n}, else the SHA itself.
stash_hint() { local r; r="$(stash_ref_of "$1")"; printf '%s\n' "${r:-$1}"; }

# restore_untracked_stash — put the parked untracked files back after a failed merge, so a run
# that changed nothing really leaves nothing changed.
restore_untracked_stash() {
  [ "$STASHED" = "1" ] || return 0
  local ref; ref="$(stash_ref_of "$STASH_SHA")"
  if [ -n "$ref" ] && { git stash pop --index "$ref" >/dev/null 2>&1 || git stash pop "$ref" >/dev/null 2>&1; }; then
    STASHED=0
    info "restored the stashed untracked file(s)"
  else
    echo "⚠️  could not restore the stashed untracked file(s) automatically." >&2
    echo "    They are safe in the stash: git stash pop $(stash_hint "$STASH_SHA")" >&2
  fi
}

# restore_tracked_stash — returns 0 when the tracked changes are back in the worktree.
restore_tracked_stash() {
  [ "$TSTASHED" = "1" ] || return 0
  local ref; ref="$(stash_ref_of "$TSTASH_SHA")"
  if [ -n "$ref" ] && { git stash pop --index "$ref" >/dev/null 2>&1 || git stash pop "$ref" >/dev/null 2>&1; }; then
    TSTASHED=0
    info "restored the main worktree's tracked changes"
    return 0
  fi
  echo "⚠️  could not restore the stashed tracked changes automatically." >&2
  echo "    They are safe in the stash: git stash pop $(stash_hint "$TSTASH_SHA")" >&2
  return 1
}

if [ "$COLLIDE_N" -gt 0 ]; then
  before="$(stash_top)"
  # --pathspec-from-file keeps a large collision set off the command line, where Windows caps
  # the total argv length. --literal-pathspecs: a name like "a[1].txt" must not glob.
  printf '%s\0' "${COLLIDE_LIST[@]}" \
    | git --literal-pathspecs stash push -u -m "worktree-cycle: untracked files overwritten by $BRANCH → $BASE" \
        --pathspec-from-file=- --pathspec-file-nul \
    || die "could not stash the colliding untracked files — nothing was merged"
  STASH_SHA="$(stash_top)"
  [ -n "$STASH_SHA" ] && [ "$STASH_SHA" != "$before" ] \
    || die "stashing the $COLLIDE_N colliding untracked file(s) saved nothing — nothing was merged:
    $(printf '%s ' "${COLLIDE_LIST[@]}")"
  STASHED=1
  info "stashed $COLLIDE_N untracked file(s) into $(stash_hint "$STASH_SHA") ($(git rev-parse --short "$STASH_SHA"))"
fi

if [ "$TRACKED_DIRTY" = "1" ]; then
  before="$(stash_top)"
  pushed=1
  git stash push -m "worktree-cycle: tracked changes parked across $BRANCH → $BASE" || pushed=0
  TSTASH_SHA="$(stash_top)"
  if [ "$pushed" = 0 ] || [ -z "$TSTASH_SHA" ] || [ "$TSTASH_SHA" = "$before" ]; then
    TSTASH_SHA=""
    restore_untracked_stash
    die "could not stash the tracked changes — nothing was merged"
  fi
  TSTASHED=1
  info "stashed the main worktree's tracked changes (restored after the commit)"
fi

restore_all_stashes() {
  restore_tracked_stash || true
  restore_untracked_stash
}

# 1) Merge. On conflict, restore the main worktree — safe because the tree is clean by now,
#    either because guard B proved it or because --autostash-tracked parked the changes.
#    squash and merge both stop before committing, so step 2 commits them the same way (for
#    merge, MERGE_HEAD makes that commit the merge commit). ff has nothing to commit.
case "$STRATEGY" in
  squash) merge_cmd=(git merge --squash "$BRANCH") ;;
  merge)  merge_cmd=(git merge --no-ff --no-commit "$BRANCH") ;;
  # merge.autoStash would re-apply uncommitted changes without their staged part.
  ff)     merge_cmd=(git -c merge.autoStash=false merge --ff-only "$BRANCH") ;;
esac
if ! "${merge_cmd[@]}"; then
  # (ff divergence was refused in guard C; an ff failure here is the generic refusal below.)
  # Two very different failures land here, and only one of them may be reset.
  #
  # Unmerged index entries mean the merge really ran and left conflicts in the tree. A
  # conflicted squash records no MERGE_HEAD, so `git merge --abort` cannot be used ("no merge
  # to abort"); `reset --hard` is the recovery for both strategies — it also clears SQUASH_MSG,
  # and MERGE_HEAD for a real merge.
  # A fast-forward leaves no conflicts: unmerged entries there belong to someone else's merge.
  if [ "$STRATEGY" != "ff" ] && [ -n "$(git ls-files -u)" ]; then
    git reset --hard HEAD
    restore_all_stashes
    die "$STRATEGY merge conflicted → main worktree restored, nothing committed. The branch content overlaps changes already on '$BASE'; check that '$BRANCH' was branched from '$BASE' HEAD, then merge by hand"
  fi
  # Otherwise git refused BEFORE modifying anything — typically "local changes would be
  # overwritten". Resetting here would throw away exactly what made it refuse, which is not
  # ours to discard. Leave the tree as found and say so.
  restore_all_stashes
  die "$STRATEGY merge refused before modifying anything — the tree was left untouched (no reset).
    Usual cause: '$BASE' carries local changes to paths '$BRANCH' also touches, often another
    session's staged merge. Inspect with 'git -C \"$MAIN\" status', let it settle or commit
    those changes, then re-run."
fi

# 2) Commit (squash, merge). -F keeps multi-line messages intact and avoids any argv quoting
#    surprises. A fast-forward already moved base, so there is nothing to commit.
if [ "$STRATEGY" != "ff" ]; then
msgfile="$(mktemp)"
trap 'rm -f "$msgfile"; release_lock' EXIT
printf '%s\n' "$MSG" > "$msgfile"
if ! git commit -F "$msgfile"; then
  # The stash is deliberately NOT popped here: the merge already wrote those paths into the
  # working tree, so a pop would fail or clobber. Name the ref instead.
  stash_note=""
  [ "$TSTASHED" = "1" ] && stash_note="$stash_note
    Your tracked changes are parked in the stash: git stash pop $(stash_hint "$TSTASH_SHA")"
  [ "$STASHED" = "1" ] && stash_note="$stash_note
    Your stashed untracked file(s) are parked too — see 'git stash list'."
  why="a rejecting hook"
  [ "$STRATEGY" = "squash" ] && why="a rejecting hook, or an empty diff when
    '$BRANCH' carries commits whose changes are already in '$BASE'"
  die "commit failed after a successful $STRATEGY merge ($why).
    The merged changes are STAGED in $MAIN — inspect with 'git -C \"$MAIN\" status'.
    To discard them: git -C \"$MAIN\" reset --hard HEAD.
    Nothing was removed; the worktree and branch '$BRANCH' are untouched.$stash_note"
fi
fi
newsha="$(git rev-parse --short HEAD)"
if [ "$STRATEGY" = "ff" ]; then
  info "$BASE fast-forwarded to $newsha"
else
  info "new commit on $BASE: $newsha"
fi
fi   # end of the local merge (everything but pr)

# 2b) Give the tracked changes back now that the squash commit exists. A pop conflict leaves
#     them in the stash — reported as leftover state, like any other incomplete cleanup.
tracked_restore_failed=0
if [ "$TSTASHED" = "1" ]; then
  restore_tracked_stash || tracked_restore_failed=1
fi

# 3) Remove the worktree. --force is safe here because guard D proved it clean and D2 found no
#    ignored plan that exists only there.
#    Links go first: `git worktree remove` follows a Windows junction and empties the original
#    (measured with git 2.53: a node_modules linked to the main worktree's). Four levels cover
#    linked node_modules, .plans and the like. A real node_modules is skipped there and, on
#    Windows, removed whole by `rmdir /s`: git stops at the first junction inside it (pnpm's
#    layout) with "Directory not empty". cmd gets no path argument, since it would parse an `&`.
#    A worktree that still refuses to go is reported below, not worked around.
cleanup_failed="$tracked_restore_failed"
WT_LEFTOVER=""          # directory that survived; decides which recovery advice applies
WT_REGISTERED=0         # 1 = git still considers it a worktree (the junction case)
WT_RESIDUE=""           # empty, deregistered directory that could not be removed — not a failure
BRANCH_LEFTOVER=0
WT_GONE=0               # 1 = the directory was already missing (deleted by hand), registration stale
if [ -n "$WT" ] && [ ! -e "$WT" ]; then WT_GONE=1; fi
if [ -n "$WT" ] && [ -d "$WT" ]; then
  unlinked=1
  git_removed=0
  links="$(cd "$WT" && find . -maxdepth 4 -name node_modules -type d -prune -o -type l -print)" || unlinked=0
  while IFS= read -r link; do
    [ -z "$link" ] || rm -f -- "$WT/$link" || unlinked=0   # no -r: only ever the link itself
  done <<EOF
$links
EOF
  if [ "$unlinked" = "1" ] && command -v cygpath >/dev/null 2>&1; then
    modules="$(cd "$WT" && find . -maxdepth 4 -name node_modules -type d -prune -print)" || modules=""
    while IFS= read -r dir; do
      [ -z "$dir" ] || ( cd "$WT/${dir%/*}" && MSYS_NO_PATHCONV=1 cmd /c "rmdir /s /q node_modules" ) </dev/null || true
    done <<EOF
$modules
EOF
  fi
  if [ "$unlinked" = "0" ]; then
    cleanup_failed=1; WT_LEFTOVER="$WT"; WT_REGISTERED=1
    echo "⚠️  could not remove every link in the worktree, so it was left in place: $WT" >&2
  elif git worktree remove --force "$WT" && git_removed=1 && [ ! -d "$WT" ]; then
    info "worktree removed: $WT"
  elif [ ! -d "$WT" ]; then
    info "worktree removed: $WT"
  elif rmdir "$WT" 2>/dev/null; then
    # Observed for real on Windows: git deregisters the worktree and deletes its contents, then
    # fails on the final rmdir because the OS keeps a directory locked while any process holds
    # it open. `git worktree remove` would now answer "is not a working tree", so the advice we
    # used to print could not work. Finish the job instead — rmdir refuses a non-empty
    # directory, so this can never delete real work. (Do not probe with `rev-parse --git-dir`:
    # from any directory inside the repository that succeeds by finding the parent repo.)
    info "worktree removed: $WT (git left an empty directory behind; removed it)"
  elif [ ! -e "$WT/.git" ] && [ -z "$(ls -A "$WT" 2>/dev/null)" ]; then
    # Same Windows leftover as above, except the empty directory refuses to go too. Measured
    # cause: a process has its current directory inside the worktree — usually the shell that
    # cd'd in, a test run, or an editor — and Windows holds a handle on that directory for the
    # life of that process. The lock is bound to that process, not to elapsed time, so nothing
    # this run can do beats it: retrying rmdir and renaming the directory were both measured to
    # fail while the holder is alive, and it clears on its own once that process exits.
    #
    # Nothing is at risk by this point. The squash landed, the branch is deleted below, git has
    # deregistered the path (no .git file), and the directory is empty. start-worktree.sh
    # reclaims an empty directory, so the residue does not even block reusing the name. Report
    # it and succeed — calling this a failed cleanup would put a red light on every Windows run
    # and train the reader to ignore the one that means something.
    WT_RESIDUE="$WT"
  else
    cleanup_failed=1; WT_LEFTOVER="$WT"
    # A linked worktree always carries a .git file; its presence separates "git could not touch
    # this at all" from "git emptied it but the directory survived".
    # git can also exit 0 with the directory still there (seen on Windows): it is
    # deregistered then, whatever is left inside.
    [ "$git_removed" = "0" ] && [ -e "$WT/.git" ] && WT_REGISTERED=1
    echo "⚠️  could not remove the worktree: $WT" >&2
  fi
fi

# 4) Delete the branch with -D: a squash merge is not recorded as a merge, so -d refuses it
#    (merge and ff would pass -d, but one command keeps the paths alike).
#    A worktree directory deleted by hand is still registered, and git will not delete a branch
#    checked out in a registered worktree. Drop that one stale registration first — `remove
#    --force` on a missing directory deregisters just it, unlike a repository-wide prune.
if [ "$WT_GONE" = "1" ]; then
  git worktree remove --force "$WT" >/dev/null 2>&1 && info "dropped the registration of the missing worktree: $WT"
fi
BACKUP_REF=""
branch_tip="$(git rev-parse "refs/heads/$BRANCH")"
landed_tip="$(git rev-parse "${LANDED_REF:-HEAD}")"
if ! git merge-base --is-ancestor "$branch_tip" "$landed_tip"; then
  if git update-ref -m "worktree-cycle: $BRANCH before branch -D" \
       "refs/worktree-cycle/backup/$BRANCH" "$branch_tip"; then
    BACKUP_REF="refs/worktree-cycle/backup/$BRANCH"
  else
    echo "⚠️  could not keep the branch tip under refs/worktree-cycle/backup/$BRANCH; it was $branch_tip" >&2
  fi
fi
print_backup() {
  [ -n "$BACKUP_REF" ] || return 0
  echo "   restore the branch: git -C \"$MAIN\" branch $BRANCH $BACKUP_REF"
  echo "   drop the backup:    git -C \"$MAIN\" update-ref -d $BACKUP_REF"
}
if git branch -D "$BRANCH"; then
  info "branch deleted: $BRANCH"
else
  cleanup_failed=1; BRANCH_LEFTOVER=1
  echo "⚠️  could not delete the branch: $BRANCH" >&2
  [ -z "$BACKUP_REF" ] || git update-ref -d "$BACKUP_REF" || true
  BACKUP_REF=""
fi

if [ -n "$WT_RESIDUE" ]; then
  echo >&2
  echo "⚠️  an empty directory is left behind: $WT_RESIDUE" >&2
  echo "    Everything that matters is done — the $STRATEGY result is on $LANDED_ON, the branch is gone, and" >&2
  echo "    git no longer tracks this path. On Windows a directory cannot be deleted while any" >&2
  echo "    process has its current directory inside it (a shell that cd'd in, a test run, an" >&2
  echo "    editor). That handle outlives this run, so retrying here cannot clear it." >&2
  echo "    Nothing is blocked: start-worktree.sh reclaims an empty directory. To remove it now," >&2
  echo "    run this from a shell that is not standing in it:  rmdir \"$WT_RESIDUE\"" >&2
fi

if [ "$cleanup_failed" -ne 0 ]; then
  echo >&2
  echo "‼️  merged, but cleanup is incomplete." >&2
  echo "    The $STRATEGY result $newsha IS on $LANDED_ON — do NOT re-run this script." >&2
  echo "    Finish by hand:" >&2
  if [ -n "$WT_LEFTOVER" ] && [ "$WT_REGISTERED" = "1" ]; then
    echo "      - the worktree is still registered. If node_modules (or similar) is a junction," >&2
    echo "        unlink it first — on Windows: cmd //c rmdir \"$WT_LEFTOVER\\node_modules\"" >&2
    echo "        (never rm -rf / Remove-Item -Recurse: those delete through the link and" >&2
    echo "        destroy the original directory), then:" >&2
    echo "          git -C \"$MAIN\" worktree remove --force \"$WT_LEFTOVER\"" >&2
  elif [ -n "$WT_LEFTOVER" ]; then
    # Content that survived deregistration is usually the worktree's own node_modules, which
    # may hold junctions. A recursive delete that follows them destroys their targets.
    wt_native="$WT_LEFTOVER"
    if command -v cygpath >/dev/null 2>&1; then wt_native="$(cygpath -w "$WT_LEFTOVER" 2>/dev/null)" || wt_native="$WT_LEFTOVER"; fi
    echo "      - git already deregistered this worktree, so 'git worktree remove' will answer" >&2
    echo "        \"is not a working tree\". Only the directory is left, with content in it." >&2
    echo "        1. confirm every link inside points into the worktree itself:" >&2
    echo "             PowerShell: Get-ChildItem -Force \"$wt_native\" -Recurse -Depth 2 -Attributes ReparsePoint | % Target" >&2
    echo "             POSIX:      find \"$WT_LEFTOVER\" -maxdepth 3 -type l -exec ls -l {} +" >&2
    echo "        2. stop anything you started there, then from a shell outside it delete it once" >&2
    echo "           with a command that does not follow links (never rm -rf / Remove-Item -Recurse on Windows):" >&2
    echo "             Windows: cmd //c rmdir //s //q \"$wt_native\"   (Git Bash; from PowerShell: cmd /c rmdir /s /q \"$wt_native\")" >&2
    echo "             POSIX:   rm -rf \"$WT_LEFTOVER\"" >&2
    echo "        3. git -C \"$MAIN\" worktree prune" >&2
  fi
  [ "$BRANCH_LEFTOVER" = "1" ] && echo "      - git -C \"$MAIN\" branch -D $BRANCH" >&2
  [ "$tracked_restore_failed" = "1" ] && echo "      - your tracked changes are still stashed: git -C \"$MAIN\" stash pop $(stash_hint "$TSTASH_SHA")" >&2
  print_backup >&2
  exit 1
fi

echo
case "$STRATEGY" in
  squash) landed="squash-merged" ;;
  merge)  landed="merged with a merge commit" ;;
  ff)     landed="fast-forwarded" ;;
  pr)     landed="already landed through a pull request" ;;
esac
echo "✅ done: '$BRANCH' → $LANDED_ON ($newsha), $landed and cleaned up."
if [ "$STASHED" = "1" ]; then
  # Not popped on purpose: the merged commit supersedes those drafts, and popping would
  # overwrite the merged content. Kept so the pre-merge version is never silently lost.
  echo "   $COLLIDE_N untracked file(s) were stashed and left there — the merge supersedes them:"
  echo "     inspect: git -C \"$MAIN\" stash show -p --include-untracked $STASH_SHA"
  echo "     discard: git -C \"$MAIN\" stash drop $(stash_hint "$STASH_SHA")"
fi
if [ "$STRATEGY" = "pr" ]; then
  # The server may have kept the remote branch; deleting it is a network step, so it is named
  # rather than run.
  echo "   remote branch, if the server kept it: git -C \"$MAIN\" push <remote> --delete $BRANCH"
else
  echo "   to publish: git -C \"$MAIN\" push <remote> $BASE"
fi
print_backup
