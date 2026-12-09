# worktree-cycle — finish in detail

How `scripts/finish-worktree.sh` behaves once its guards have passed, and why. The script is
the source of truth; SKILL.md carries the summary.

## One finish at a time

Each worktree has its own index, but these finish operations all target **the main
worktree's index and working tree**, so two finishes are not independent. `git merge
--squash` *stages* its result without committing, so a second finish sees that staged work as
"local changes", fails, and its recovery would discard it — someone else's merge, thrown away.
The clean-tree guard cannot prevent this on its own: it looks once, and the other session can
stage in the window that follows.

So the mutating half runs under an exclusive lock in the repository's **common** git dir
(`worktree-cycle-finish.lock`), shared by every worktree. A second finish is refused by name
rather than racing; a lock whose owner process is gone is treated as stale and taken over, so a
killed run cannot block the repository forever. The clean guard is then re-checked under the
lock, because anything staged before it was acquired is only visible then.

A merge that fails is also no longer reset blindly. `reset --hard` runs **only** when the index
carries unmerged entries — proof that the merge really ran and left conflicts. When git refuses
*before* touching anything ("local changes would be overwritten"), the tree is left exactly as
found: whatever made it refuse is not ours to discard.

## Untracked files the merge would overwrite

Untracked files are allowed in general, but git aborts a merge when an incoming path already
exists untracked in the main worktree. The usual cause is a draft written in the main tree and
then committed from the worktree — the same paths arrive from both sides. Left unhandled this
surfaces as a merge failure whose message points at the base, which is the wrong diagnosis.

Finish computes that collision set up front (`git diff -z --name-only base...branch` intersected
with `git ls-files -z --others --exclude-standard`; without `-z` git quotes non-ASCII names and
the stash would match nothing) and **stashes exactly those files** before merging. A push that
leaves `refs/stash` unchanged stops the run before anything is merged. Nothing is deleted or
moved aside invisibly:

- The merge succeeds → the stash is **kept, not popped**: the merged commit supersedes those
  drafts, and popping would overwrite the merged content. The run prints the `stash show` and
  `stash drop` commands.
- The merge fails → the stash is **popped**, so a run that changed nothing really leaves
  nothing changed.
- `--no-autostash` turns this back into a hard guard that names the colliding files.

Each stash finish makes (the untracked one, and the tracked one under `--autostash-tracked`) is
remembered by the SHA it got at push time, never by position: the user's own stashes and other
sessions' pushes move `stash@{0}`. `git stash pop` and `git stash drop` reject a raw SHA ("is
not a stash reference"), so the SHA is looked up in `git stash list` and popped as its current
`stash@{n}`. The printed `stash drop` command names that `stash@{n}` too.

## Files another worktree also changes

Before the summary block, finish runs `worktree_overlap.py check` for the branch and prints
every other active worktree (the main one only while dirty) that changes one of the same
files, committed or not. It never stops the run:

- Landing first is a legitimate outcome of parallel work; refusing would only make the
  other session land first instead.
- The cost lands on the other worktree, which has to rebase onto the new base and re-check
  the shared files. The warning exists so the report says which branches those are.
- `--strategy pr` skips it: the merge already happened on the server.
- A worktree git cannot read is reported as an incomplete check, not as an overlap.

## When the base trails its remote

Both scripts compare the base against its remote counterpart and print a warning when the
local branch is behind — then carry on, because working off the local branch is the point.
Nothing fetches; only refs already on disk are read. `@{upstream}` alone is not enough to find
that counterpart: a branch commonly has no upstream configured while `refs/remotes/origin/<base>`
exists and has moved ahead, so the check falls back to `origin/<base>` and stays silent when
neither exists.

## When cleanup fails

The merge has landed by then, so the run reports leftovers and exits non-zero — never re-run it.
Two different leftovers get two different remedies:

- **git could not touch the worktree at all** (the junction case; its `.git` file is still
  there) → unlink the junction, then `git worktree remove --force`.
- **git emptied and deregistered it but the directory survived** (Windows keeps a directory
  locked while a process holds it open) → `git worktree remove` now answers "is not a working
  tree"; the directory itself has to go. Finish handles the common form of this itself: if the
  leftover is empty it is simply `rmdir`-ed and the run succeeds.
- **git deregistered it but reports `Directory not empty`** → ignored content survived, usually
  the worktree's own `node_modules`. Finish prints this recipe with the path filled in: confirm
  every reparse point in it targets a path inside the worktree
  (`Get-ChildItem -Force <path> -Recurse -Depth 2 -Attributes ReparsePoint | % Target`), stop
  anything you started there, then delete it once from outside with
  `cmd //c rmdir //s //q "<path>"` (Git Bash spelling), which does not follow junctions, and
  `git worktree prune`.
- **even the empty directory refuses to go** → this is **not** a failed cleanup and the run
  **exits zero**. See the cwd trap in [traps.md](traps.md) for why nothing in the run can
  clear it, and why the residue blocks nothing.

A worktree directory deleted by hand before finish is not a leftover: git still lists it, and
would refuse to delete a branch checked out there, so finish drops that one registration
(`git worktree remove --force` on the missing path) before `git branch -D`.

Behavior once the merge starts:

- A merge conflict restores the main worktree and stops (`reset --hard`, safe because of the
  clean guard; `git merge --abort` does not apply to a squash, which records no `MERGE_HEAD`,
  and `reset --hard` clears `MERGE_HEAD` for `--strategy merge` too).
- `--strategy merge` runs `git merge --no-ff --no-commit` and commits with `-F`, so a merge
  commit and a squash commit go through the same commit step and the same hook-failure path.
- `--strategy ff` runs `git merge --ff-only` and makes no commit. When base has moved on it is
  refused before anything changes; rebase the branch onto base in its worktree, verify, re-run.
- `--strategy pr` merges nothing. Landed means the branch is an ancestor of the ref (merge or
  fast-forward PR), or merging it into the ref in memory (`git merge-tree --write-tree`, git
  2.38+) gives back the ref's own tree (squash or rebase PR, whose commits were rewritten). It
  tries `<remote>/<base>` first, then the local base, from refs already fetched. A changed file
  with a merge driver (`merge=ours`) must also be byte-identical in the ref. Deleted on both sides
  counts as identical; missing on only one side stops the run as undecidable, naming that side.
  The attribute is read from the branch (`check-attr --source`, git 2.40+); older git falls back
  to the main worktree's checkout. A base that
  later changed the same lines again can hide a landed PR from this test; the refusal says to
  remove the worktree and branch by hand then.
- A failed commit (rejecting hook, or an empty diff because the changes are already in base)
  stops with the staged state and the recovery command spelled out. Nothing is removed.
- A failed worktree removal or branch deletion prints what is left over and **exits non-zero**.
  The merge is already on base at that point, so the run must not be repeated. The
  empty-directory residue above is the one exception: it exits zero.
