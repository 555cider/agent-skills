# Plan Graph — maintaining, splitting and closing plans

SKILL.md carries the summary; this is the full behavior of the commands that change plans.

## Maintain plans through the CLI

Create the metadata and template, then edit the Markdown decision content:

```bash
<skill-dir>/bin/plan-graph create checkout-recovery \
  --title "Checkout recovery" \
  --scope "apps/backend/checkout/**" \
  --tag checkout \
  --require auth-session
```

Use `update` for metadata and title changes; it preserves the plan body:

```bash
<skill-dir>/bin/plan-graph update checkout-recovery \
  --add-scope "apps/frontend/checkout/**" \
  --remove-require legacy-errors
```

Use `rename` to change an ID and every live `requires` and `parent` reference
together. Use `replace` only after reviewing active dependents; it refuses to
proceed while any still rely on the old plan. Use `reopen` when a retained done
prerequisite needs revision.

Do not hand-edit frontmatter when a CLI operation exists. Directly edit the
Markdown body for evidence, decisions, implementation, and acceptance details,
one section at a time with a file-edit tool; do not rewrite the whole file.
Do not add frontmatter to a loose document to make the CLI manage it unless the
repository adopts plan-graph for that directory; follow its own convention.

## Split large work into a plan tree

When one outcome needs several sessions of work, keep it as a parent plan and
create each piece under it with `--parent`. Order sibling pieces with
`requires`; never make a parent require its child or a child require its
ancestor:

```bash
<skill-dir>/bin/plan-graph create checkout-retry-api \
  --title "Checkout retry API" --parent checkout-recovery \
  --scope "apps/backend/checkout/retry/**" --tag checkout
<skill-dir>/bin/plan-graph tree checkout-recovery
```

- Write a piece down to its implementation steps in the pass that creates it. A
  piece that is only a title still has to be designed by whoever picks it up.
- A piece is small enough when one session can finish it and land it as one
  change: about seven steps at most, with a command or an observable result
  under Acceptance.
- Stop splitting once three or more pieces are `Ready` and unclaimed, and
  implement those first. Plans written far ahead go stale before anyone starts
  them.
- A parent stays `waiting` while any child is active and cannot be closed,
  dropped, or abandoned until its children are done (`active_children`). Close
  the pieces, then fill and close the parent.
- `tree [<id>]` shows the tree with readiness and marks `unexpanded` plans: no
  children and Implementation still `TBD`. Split those further or implement
  them. `status` keeps a dependency-ready unexpanded plan out of `Ready` and
  lists it under `Unexpanded`; write its Implementation or add children before
  starting it.
- `update --parent ID` moves a plan; `update --clear-parent` makes it top-level.
- When a parent's design turns out wrong, `replace OLD NEW --subtree` deletes
  it and every piece under it (saved to the recovery directory) and puts NEW in
  its place. Without `--subtree`, `replace` refuses a plan with active children.

## Close context instead of archiving it

`done` plans remain only while an active plan requires them. Git preserves committed
history; deletion also saves the exact current bytes in a recovery directory.

Before a command that can delete files, inspect its exact change set:

```bash
<skill-dir>/bin/plan-graph close checkout-recovery --dry-run
<skill-dir>/bin/plan-graph close checkout-recovery
```

Apply the same dry-run-first pattern to `drop` and `gc`. Loose plans are never
closed or pruned by the CLI: when one is finished, update or delete it the way
its directory's README says.

Fill Completion when the work lands. Until it closes, `status` lists the plan
under `Implemented`, not `Ready`, so no session builds it again. Close it once
the remaining checks pass, or move what stays open into a new plan and close.

- `close` refuses while Outcome, Decisions, or Completion still hold the `TBD`
  template (`unverified_completion`): fill them with what actually happened
  first. `--force` abandons and removes the plan; it refuses active dependents
  and never satisfies their prerequisites. Revise dependencies explicitly first.
  A successful close reports `unblocked` dependents (marking the unexpanded
  ones) and whether the plan was `retained` for active dependents.
- `close` marks the target done, then removes every done plan that is not a
  prerequisite, ancestor, or descendant of an active plan. Closed pieces of a
  tree stay until its active ancestors close.
- `drop` refuses active dependents, deletes the target, and removes newly
  orphaned done plans.
- `gc` removes already-prunable done plans.

Report every deleted plan path and the returned `recovery_directory`. Its files
preserve uncommitted edits too. Recovery copies are not live plans; inspect and
restore only the intended file. Retention is manual, never automatic deletion.

## doctor

`doctor` checks strict metadata, required headings, path safety, dangling
requirements and parents, live replacement targets, `requires` and parent
cycles, nested stores, and closed plans ready for pruning, lists the plan
directories it read (`dirs`) and how many loose documents they hold, plus the
advisory checks (staleness, scope overlap, near-duplicates; tune with
`--stale-after N`, skip with `--structural-only`).
