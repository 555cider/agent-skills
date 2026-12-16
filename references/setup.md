# worktree-cycle — preparing a new worktree

A worktree is a fresh checkout: gitignored files (`.env`, local config) are missing and
dependencies are not installed. `start` handles both after the base is asserted, in this order:
copy `.worktreeinclude` files, reserve the port block, run the setup command.

## `.worktreeinclude`

The same file Claude Code, the Codex app and worktrunk (`wt step copy-ignored`) read, so one file
serves every tool that makes worktrees for the repository.

```text .worktreeinclude
.env
.env.local
config/secrets.json
```

| Rule | Behavior |
| --- | --- |
| Location | Read from the **main worktree** root, committed or not |
| Syntax | `.gitignore` syntax: no slash matches at any depth, `dir/` matches a directory and everything under it, `!` negates |
| What is copied | Untracked files that match a pattern **and** that git ignores (`.gitignore`, `.git/info/exclude`, `core.excludesFile`). Tracked files and untracked files git does not ignore are never copied |
| Wholly ignored directories | Entered only when the directory itself matches (`cache/`), or a pattern with a slash names it (`vendor/**/config.json`, `**/.claude/skills/*.md`). `.env` alone does not reach `node_modules/pkg/.env` |
| Existing files | A path already present in the new worktree is kept, never overwritten |
| Links | A symlink or junction is skipped, and so is every file under a linked directory |
| Nested repositories | Other worktrees under `.worktrees/` are not entered |
| Output | `· .worktreeinclude: copied N file(s), kept M already present, skipped K link(s) or special file(s)` |

Matching is git's own. `git ls-files --others --ignored --exclude-standard --directory` lists the
ignored files and wholly ignored directories without entering them, `git check-ignore` in an empty
repository whose only exclude file is `.worktreeinclude` picks the matches, and only the reached
directories are walked. The directory rule is Claude Code's, and keeps the walk out of dependency
trees. The copy is one `tar` pipe, so a large directory pattern does not start a process per file.

Do not list dependency directories (`node_modules/`, `.venv/`): copying them is slow and links
inside them are skipped. Install them in the setup command instead.

## Setup command

```bash
git config worktree-cycle.setup "pnpm install --frozen-lockfile"
```

| Variable | Value |
| --- | --- |
| `WORKTREE_PATH` | the new worktree (also the working directory) |
| `WORKTREE_BASE` | the base branch it was started from |
| `WORKTREE_PORT_BASE` | first port of the reserved block, empty when none was reserved |

- Runs with `sh -c` after the port reservation, so it can write the ports into a local config
  file (keep that file ignored, or finish sees an unclean worktree).
- Not run when an explicit `--port-base` could not be reserved; start prints the command to run
  after reserving the ports.

## Failure

A failed copy or setup keeps the worktree and exits non-zero, like a failed port reservation.
Do not rerun `start`:

- Copy: the files that were not copied are listed; copy them from the main worktree by hand.
- Setup: fix the cause, then run the printed command. It reads the setup command from git config
  again, so a corrected `worktree-cycle.setup` is what runs:

```bash
cd <worktree> && WORKTREE_PATH=<worktree> WORKTREE_BASE=<base> WORKTREE_PORT_BASE=<port> sh -c "$(git config --get worktree-cycle.setup)"
```
