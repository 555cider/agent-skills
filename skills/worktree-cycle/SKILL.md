---
name: worktree-cycle
description: Use when starting or finishing work in a git worktree ("워크트리 시작/생성/정리", "dev/main 으로 merge·squash merge 후 정리"), or when work done in a worktree is ready to report. Start branches from the local integration branch HEAD and reserves a dev-server port block; finish lands the branch the way the repository does (squash, merge commit, fast-forward, or a pull request merged on the server) and removes the branch and worktree — only after the user approves. The scripts never push.
license: MIT
compatibility: Bash, git (2.38+ for --strategy pr on squash-merged PRs), and Python 3.10+ for coordinated port allocation and the overlap check. Works on Windows through Git Bash. No network access, no push.
---

# worktree-cycle

Open an isolated git worktree from the local integration branch HEAD, and close it back into
that branch the way the repository lands work. The deterministic git sequence and its guards live in
the scripts, not in prose. `<skill-dir>` is the directory holding this file.

Use the user's language when reporting. Report cleanup exactly as it happened — the finish
script exits non-zero when the worktree or branch could not be removed, and that is a partial
result, not a success.

## Principles

- **Base is the LOCAL integration branch HEAD.** Branching from the remote default
  (`origin/main`, …) drops recent local commits, so the work sits on a stale base and collides
  at merge time. `start` branches only from the local HEAD and asserts it immediately
  after creating the worktree.
- **The scripts never push.** Publishing is a separate step the user asks for — in a
  pull-request repository, pushing the branch and opening the PR.
- **Finishing is the user's call.** "Done" means verified *in the worktree*; base is untouched
  until the user says to land it. End the report with the worktree path, its ports and one
  question — "land on `<base>` (<strategy>)?", or "push the branch and open a PR?" — never
  about pushing base. Not satisfied, keep working in the same worktree. A landing asked for in
  this turn ("다 됐으면 dev 에 넣어") is the approval.
- **Land the way the repository does**: `--strategy squash|merge|ff|pr`, recorded once in
  `git config worktree-cycle.strategy` (or per base). How to choose it, and the pull-request
  flow: [references/landing.md](references/landing.md).
- **Runtime isolation is part of the worktree.** Branch and filesystem isolation buys nothing
  while every worktree runs its dev servers on the same default ports: the second stack fails
  to bind, or binds elsewhere and quietly talks to the wrong backend. `start` therefore
  reserves a port block per worktree, and the rule that cannot be scripted is below —
  **never restart a server you did not start.**

## Lifecycle

| Step | How |
| --- | --- |
| 1. Start | `scripts/start-worktree.sh <name>` — branch `worktree-<name>` from the local integration branch HEAD, then assert the base. |
| 2. Work | `cd <path>`, implement, test. Run the stack you are changing on the **reserved port block**, not on the defaults. **Commit before finishing** so the worktree is clean. |
| 3. Report | Report done-in-the-worktree and ask whether to land it (Principles). **Stop here until the user answers.** |
| 4. Return | Move back to the integration branch (main worktree), **as its own step**. Required: `finish` refuses to run from inside the worktree it is about to delete — and on Windows a shell that merely *started* inside it still locks the directory (see Traps). |
| 5. Finish | `scripts/finish-worktree.sh -b worktree-<name> -m "…"` — land with the repository's strategy, then remove worktree and branch. Pull-request repository: push and open the PR instead, and finish `--strategy pr` after the server merged it ([landing](references/landing.md)). |
| 6. Publish | Only when the user asks: `git push <remote> <base>`. |

## Start

```bash
<skill-dir>/scripts/start-worktree.sh <name> [--base <branch>] [--path <dir>] [--branch <branch>]
                                             [--port-base <n>]
```

- Base is the **local** `<base>` branch HEAD. Without `--base` it is `git config
  worktree-cycle.base` if set, else the branch checked out in the main worktree — the branch
  finish merges into. A base that differs from the main worktree's branch is warned about, and
  a detached main worktree with no `--base` stops the run. If the local base branch is missing,
  the script stops — it does not fall back to the remote, because that fallback is the accident.
- The base is recorded on the new branch (`branch.<branch>.worktreeCycleBase`), so finish merges
  back into the same branch without `--base`. A branch with no recorded base (started before
  this, or by a plain `git worktree add`) needs `--base` or `worktree-cycle.base` at finish.
- Default path: under an existing `.worktrees/` or `.claude/worktrees/`. That directory ignores
  itself: start writes a `.gitignore` holding `*` there (or adds the line to an untracked one), so
  no repository needs a `.gitignore` entry and the main tree status stays empty. A `--path`
  elsewhere in the repository that git does not ignore is warned about. An **empty** directory
  there (the residue of a locked finish) is reclaimed; anything with content stops the run.
- The new worktree HEAD must equal the base HEAD. A base that trails its remote is reported,
  and the run continues.
- Ignored files named by `.worktreeinclude` are copied, then `git config
  worktree-cycle.setup` runs in the new worktree ([references/setup.md](references/setup.md)).
- A **block of 10 ports** is reserved for the worktree and printed with the result.
- The **other active worktrees** are listed last, one line each with the area they change
  (committed since their base plus uncommitted); the main worktree appears only while it is
  dirty. Before editing in an area another worktree is changing, read its plan or diff. See
  [Overlap with other worktrees](#overlap-with-other-worktrees).

### The reserved port block

`cat "$(git rev-parse --absolute-git-dir)/worktree-ports"` inside the worktree prints
`WORKTREE_PORT_BASE` and `WORKTREE_PORT_COUNT=10` (range 20000–29999, coordinated across
repositories). When allocation fails, start prints a `reserve-ports.py …` retry command: run
that, not `start` again. Registry, `--port-base` and failure handling:
[references/ports.md](references/ports.md).

### Dev servers across worktrees

The script can hand out ports. It cannot know which stack you are changing — that part is
yours:

- **Never restart a server you did not start.** A listener you did not launch belongs to
  another worktree, another session, or the main worktree. Killing it to run your own build
  breaks someone else's work with no trace of why.
- **The main worktree's instance is the shared one.** Treat it as read-only infrastructure.
- **Start only the stack you are changing**, on your own block. Point everything else at the
  shared instances — changing the frontend means running the frontend on your port and leaving
  its API base aimed at the shared backend. Nothing else needs restarting.
- **Pin the port.** Use the strict flag (`vite --strictPort`, and the equivalent elsewhere).
  Without it a taken port silently rolls to the next one, and which frontend talks to which
  backend stops being knowable.

> Claude Code can enter the session directly with the native `EnterWorktree`. If you use it,
> confirm that `settings.local.json` sets `worktree.baseRef=head`, since the harness default
> branches from the remote default and reintroduces the stale base. An isolated session is
> blocked from running commands in the main checkout, so leave with `ExitWorktree` before finish.

## Finish

```bash
<skill-dir>/scripts/finish-worktree.sh -b <worktree-branch> -m "feat(scope): summary" [-m "body"]
# repeated -m become paragraphs, as with git commit
# how it lands: --strategy squash|merge|ff|pr (references/landing.md)
# preview: --dry-run  |  explicit worktree path: -w <path>
# integration branch: --base <branch> (default: the base recorded at start, then
#   git config worktree-cycle.base; with neither, --base is required)
# refuse instead of stashing colliding untracked files: --no-autostash
# park the main worktree's tracked changes across the merge: --autostash-tracked
```

Guards stop the run **before anything is modified**: the caller stands inside the worktree;
the main worktree is off base or has tracked changes (`--autostash-tracked` parks them
instead; `ff` stops only for files the branch also changes; `pr` skips this); the branch has nothing beyond base or no common ancestor; the
worktree has uncommitted changes (a failing `git status` counts) or is locked (`git worktree
lock`); a plan document git ignores
(`.plans/`, …) is missing from the main worktree or differs there — copy or reconcile it; pass
`--discard-ignored-plans` only after the user said it can go. A branch whose worktree is
already gone still merges and gets deleted. Each guard's reason: [references/finish.md](references/finish.md#guards).

Once the merge starts:

- **One finish at a time per repository.** Every worktree shares the main worktree's index, so
  the mutating half runs under a lock in the common git dir and a second finish is refused.
- **Untracked files the merge would overwrite are stashed**, never deleted: kept after a
  successful merge, popped after a failed one. Only the stashes finish made are popped (by
  SHA), never the user's own. `--no-autostash` makes them a hard stop.
- **A merge that would conflict is refused in memory** first; one that still conflicts restores the main worktree and stops; a refusal before git touched
  anything leaves the tree exactly as found (no blind `reset --hard`).
- **A failed commit** stops with the merged changes staged and the recovery command printed.
- **A cleanup failure** means the merge already landed: the run exits non-zero and must not be
  re-run — finish by hand as printed. An empty, deregistered directory left by a Windows lock
  is the exception: reported, exit zero.
- A base that trails its remote is reported, never blocked. Nothing fetches or pushes.
- **A squashed branch's tip is kept** under `refs/worktree-cycle/backup/<branch>`; the restore
  command is printed.
- **Files another active worktree also changes** are listed as a warning before the
  summary (skipped for `pr`). The run continues: landing first is legitimate. Put the
  branches and files in the report so the other worktree rebases and re-checks them.

Details and the reasoning behind each: [references/finish.md](references/finish.md).

## Overlap with other worktrees

`scripts/worktree_overlap.py` (Python 3.10+, git only) is what start and finish run. Call it
directly to check at any point, for example before the final review:

```bash
python3 <skill-dir>/scripts/worktree_overlap.py list  [--exclude <this worktree>] [--json]
python3 <skill-dir>/scripts/worktree_overlap.py check --branch <branch> [--base <base>] [--json]
```

A worktree's changes are its branch's commits since its base plus everything uncommitted.
Overlap means the same file path; `check` adds whether the two branches would merge cleanly or
conflict. Both always exit 0. plan-graph's `overlap` runs a byte-identical copy and adds the
other worktrees' plans. Details: [references/finish.md](references/finish.md).

## Traps

- **Windows: any live process holding the worktree locks its directory** — a shell whose cwd is
  inside, or a dev server the harness "stopped" but whose child still runs. Leave in a separate
  step; find leftover servers by port.
- **junction/symlink `node_modules`**: never delete through the link; an own `pnpm install` is
  the cleaner choice.
- **The base can move or be rewritten while you work** — check `HEAD..<base>` before the final
  review; colliding migration numbers merge without conflict.
- **Never write per-worktree state into the worktree itself**; finish needs an empty status.
- **Branch deletion uses `-D`** (a squash is not recorded as a merge); publishing is never
  automatic.

Full explanations: [references/traps.md](references/traps.md).

## Common Mistakes

The guards above already stop the scripted mistakes; these are the ones they cannot see.

- **Finishing on your own, then reporting "done".** The user first sees the work after it is on
  base, where other sessions and the running app already pick it up.

- **Drifting into the main worktree to work, and restarting its dev server there.** The change
  leaves the isolation the skill exists to provide, and the shared instance other sessions
  depend on is replaced with half-finished code. Work in your own worktree, on your own block.
- **Running the dev server on the default port** because the block "seems unnecessary right
  now". The collision appears only once a second worktree exists, and then looks like a broken
  build, not a port clash.
- **Misreading finish's exit.** Non-zero after cleanup warnings means the merge already landed:
  finish the cleanup by hand as printed, do not re-run. The empty-directory residue exits
  **zero**: say the merge landed and mention the leftover. Remove it with `rmdir` from a shell
  that is not standing in it, or leave it for the next `start` to reclaim.
