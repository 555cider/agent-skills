# worktree-cycle — the reserved port block

`start` reserves a block of ten ports per worktree and records it in the worktree's git
directory:

```bash
cat "$(git rev-parse --absolute-git-dir)/worktree-ports"   # run inside the worktree
# WORKTREE_PORT_BASE=21400
# WORKTREE_PORT_COUNT=10
```

- **Range 20000–29999, ten ports per worktree.** The allocator probes IPv4 and
  IPv6 bind availability and imports legacy sibling reservations.
- **Cross-repository coordination.** Python's OS file lock serializes the per-user
  registry at `~/.agents/worktree-cycle/ports.json`, locked through `ports.lock`
  beside it (`WORKTREE_CYCLE_PORT_REGISTRY` overrides it). Older releases kept it at
  `~/.cache/worktree-cycle/ports.json`: while no new registry exists, the first
  allocation moves that file over under both locks and prints `port registry moved`.
  Once both exist, only the new one is read, and every allocation reports the old one
  still there (an older install writes it); delete it when none is left. Entries whose
  git-dir reservation is gone or unreadable are dropped. Dead allocator processes
  release the OS lock automatically. A corrupt registry fails closed instead of
  being erased.
- **Deterministic preference, not ownership.** Repository path and branch select a
  preferred block. A conflicting reservation or listener makes automatic allocation
  try another block. Unregistered older allocations in other repositories and other
  OS users are outside this registry; their running listeners are still checked.
- **Explicit ports use the same checks.** `--port-base <n>` must be aligned and free.
  Failure exits non-zero after worktree creation and reports that partial state;
  it never silently substitutes another block.
- **Reservation lifetime follows git-dir.** `worktree-ports` lives outside tracked
  content and is removed with the worktree. A missing Python or failed automatic
  allocation leaves a usable worktree with an explicit no-reservation warning.
- **On any allocation failure, start prints the retry command** (`reserve-ports.py
  --repo … --branch … --git-dir …`, plus `--port-base` when given). Run that, not
  `start` again. It blames Python only when no Python 3.10+ was found.
- **Check before binding** when something looks wrong: `Get-NetTCPConnection -LocalPort <p>`
  on Windows, `lsof -i :<p>` or `ss -ltnp` on POSIX. "It built" is not "my code is answering".
- **Probing releases its sockets**, so another process can bind afterwards. Use strict
  server binding, check listeners before launch, and probe the resulting endpoint. A
  reservation file is not evidence that the intended code is serving.
