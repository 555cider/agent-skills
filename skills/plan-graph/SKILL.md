---
name: plan-graph
description: Use when several agents or git worktrees change one repository at the same time and must see each other's plans and changed files before landing ("다른 워크트리와 겹치는지", "병렬 작업 충돌 확인"); before starting large multi-step work that needs a design plan kept across sessions ("큰 작업 설계", "계획 세우기"); or when writing, routing, or tidying plan documents in `.agents/plans`, `docs/plans`, or `.plans` ("계획 문서 정리", "끝난 계획 지우기"). Not for chat-only plans, checklists, or package dependency diagrams.
license: MIT
compatibility: Requires Python 3.10 or newer, git for default repository-root discovery, and local filesystem access.
---

# Plan Graph

Keep the smallest useful set of persistent plans in context for the next
decision, across every worktree of the repository. A plan is a decision
document, not a task tracker or archive.

Two jobs:

- **Parallel work**: agents in separate git worktrees cannot see each other's
  plans or edits until something lands. `overlap` reads them all.
- **Up-front design**: a multi-step change gets a plan before code, and the
  plans it touches are read first.

Run commands from anywhere inside the Git worktree. Replace `<skill-dir>` with
the directory containing this file. `bin/plan-graph` picks a working Python
3.10+ (`python3`, `python`, then `py -3`; override with `PLAN_GRAPH_PYTHON`).
From PowerShell or cmd, call `<skill-dir>\bin\plan-graph.cmd` instead.

## Plan directories

Plans are read from `git config plan-graph.dir` (repeatable; the first is where
`create` writes). Without it: `.agents/plans`, plus `docs/plans` and `.plans`
when they exist, and `create` writes to `.agents/plans`. A repository with its
own convention keeps it: set `git config plan-graph.dir docs/plans` only when
CLI-managed plans should live there too.

- A document **without plan-graph frontmatter** is a loose plan: its `# ` title,
  its first `상태:`/`Status:` line, and the existing repository paths it names
  in backticks (as scope) are read, with one `loose_plans` warning per
  directory. The CLI never rewrites or deletes it (`loose_plan`): edit it by
  hand under that directory's convention, for example its status line.
- An old v1 `.agents/plan/graph.yaml` is skipped with a `legacy_store`
  warning; every command still runs.

## Check other worktrees

Before editing in a repository with other active worktrees, and again before
reporting or landing:

```bash
<skill-dir>/bin/plan-graph overlap
<skill-dir>/bin/plan-graph overlap --path apps/backend/checkout/
```

Without `--path` it checks this worktree's own changes: committed since its
base plus uncommitted. For each other worktree it reports `shared_files` (that
worktree changed them too, committed or not) and `plans` (its own plan
documents whose scope matches, including ignored `.plans/` files and plans not
landed yet). Then:

- A shared file: read that worktree's plan or diff before editing the file;
  whoever lands second rebases and re-checks it. Tell the user which branch
  holds it.
- A matching plan: read it before writing a plan of your own; continue or
  coordinate instead of filing the same work twice.
- Nothing: proceed. The check is advice and never blocks. It cannot see a
  session that has written nothing yet or keeps its plan outside the
  repository (plan mode, chat), so "none" right after starting is not proof
  that no one else is on the same topic.

worktree-cycle's `start` and `finish` run the same file-level check without
plan-graph installed.

`status` lists a plan another worktree changed since its base (the plan file or
a scope file) under `In progress elsewhere`, with that branch and path, instead
of `Ready`: coordinate with it rather than start the plan here.
`--no-other-worktrees` skips the check.

## Start with context

For a task that has not changed files yet, route its text and any known paths:

```bash
<skill-dir>/bin/plan-graph context \
  --query "add retry recovery to checkout" \
  --path apps/backend/checkout/service.py
```

With no selectors, `context` uses this worktree's changes: staged, unstaged,
untracked, and committed since its base:

```bash
<skill-dir>/bin/plan-graph context
```

A relative `--path` is read from the current directory, and a directory path
selects every plan scoped inside it. An explicit query/path does not mix in an
unrelated dirty worktree unless you add `--worktree`. Use `--plan <id>` when the user names a plan directly.
`other_worktrees` lists the other worktrees touching the routed paths, as in
`overlap`; act on it the same way. An `other_worktrees_incomplete` warning
names a worktree that was not compared, so an empty list is not a clean result.

The decision pack separates:

- `selected`: plans matched by an explicit ID, path scope, or query;
- `ancestors`: the plans a selected plan is a piece of, read first, root first;
- `required`: transitive prerequisite decisions to read first;
- `affected`: active downstream plans that may need propagation review;
- `pieces`: active plans below a selected plan, parent-first (direct children
  with excerpts, deeper ones without, at most 30);
- `overlapping`: active plans that currently match the same concrete files as a
  selected plan without any `requires` ordering.

Every pack item carries a derived `staleness` signal and its `kind` (`graph`
or `loose`, with the `status_line`), and a query that selects nothing lists its
`near_misses`. Read the full selected and required plan files
before changing assumptions. The compact Outcome, Decisions, and Acceptance
excerpts are routing aids, not a substitute for the source documents when
editing them.

When you pick the topic yourself, `create` the plan as soon as the topic is
fixed, before research or approval, and fill the sections afterwards: a plan
file in the checkout is the only signal other sessions can see. If the work
will run in a new worktree, start the worktree first and `create` inside it.
`create` refuses an ID another worktree already holds, committed or not
(`id_reused`, naming its branch and path): read that plan instead.

## Decide the plan action

After reviewing the routed plans, choose the smallest truthful action:

- Continue the existing plan when its outcome and assumptions still fit.
- Revise it in place when the same outcome remains valid but decisions changed.
- Create a new plan only for distinct work that should persist across sessions.
- Add `requires` only when the new plan genuinely relies on another plan's
  outcome. Scope or keyword similarity is never a dependency, and plans you
  start in parallel do not require each other.
- Split a plan too large for one session into child plans (`--parent`, below)
  instead of growing one document. Work that one session finishes and lands
  as one change stays one plan.
- Replace a plan when its conclusion is wrong. A replacement starts fresh and
  does not require the plan it replaces.
- Skip persistent plan changes for a one-off task that needs no future context.

After changing a plan's Outcome, Decisions, Acceptance, or interfaces, review
every `affected` and `pieces` plan and, in the same change, update those whose
text now contradicts it.

The router never infers or writes dependency edges. This avoids turning shared
vocabulary into false ordering constraints.

## Act on advisor signals

Advisory signals are derived from Git and file content at read time and are
never persisted. Each one requires a concrete response, not acknowledgement:

- `stale_plan` warning (active plans only), or `staleness.state` of `stale` on a
  pack item (`Staleness:` line in text output): the
  plan's scope changed in that many commits since the plan file itself last
  changed (an ignored plan file: since its last write, `anchored_by:
  file_mtime`). Read the scope diff since `staleness.anchor`, then continue, revise,
  reopen, or replace — do not act on the plan text unread.
- `scope_overlap` warning or an `overlapping` pack entry: another active plan
  owns the same files with no declared ordering. Read that plan before editing
  shared files. Add `requires` only for a genuine ordering. Independent changes
  may legitimately share a file: record the coordination decision rather than
  narrowing truthful scopes just to silence an advisory.
- `possible_duplicate` warning: two active plans look like one piece of work
  filed twice. Merge them with `update`, or differentiate scope and title.
- Empty `selected` with non-empty `near_misses`: read the near-miss plans
  before creating a new plan; the most common routing failure is a duplicate
  plan created over a weak query match.

`why <id>` aggregates readiness, blockers, parent and children, dependents,
staleness, overlaps, replacement lineage, and unfilled sections for one plan — run it before
deciding whether to trust, revise, or replace a specific plan:

```bash
<skill-dir>/bin/plan-graph why checkout-recovery
```

## Maintain plans through the CLI

`create` writes the metadata and template; `update` changes metadata and title
and keeps the body; `rename` changes an ID with every `requires` and `parent`
reference; `replace` (after reviewing active dependents) and `reopen` handle a
wrong conclusion and a retained prerequisite. Never hand-edit frontmatter a
command can change; edit the Markdown body one section at a time.

## Split large work into a plan tree

When one outcome needs several sessions, keep it as a parent and create each
piece with `--parent`; order siblings with `requires`, never parent and child.
A parent stays `waiting` until its children are done. `tree [<id>]` marks
`unexpanded` plans (no children, Implementation `TBD`), which `status` keeps out
of `Ready`. `replace OLD NEW --subtree` swaps a wrong design with its pieces.

## Close context instead of archiving it

Fill Completion when the work lands (`status` then lists it under
`Implemented`), and close it once the remaining checks pass. Run `close`,
`drop` and `gc` with `--dry-run` first. `close` refuses a `TBD` Outcome,
Decisions or Completion, and prunes done plans no active plan needs. Report
every deleted path and the returned `recovery_directory`. Loose plans are never
closed by the CLI.

Full behavior of these commands: [references/lifecycle.md](references/lifecycle.md).
File format: [references/format.md](references/format.md). JSON output and
programmatic use: [references/cli-contract.md](references/cli-contract.md).

## Validate after changes

Run structural validation after editing a plan body or completing CLI changes:

```bash
<skill-dir>/bin/plan-graph doctor
<skill-dir>/bin/plan-graph status
```

`doctor` checks structure, references and cycles plus the advisory checks
above ([details](references/lifecycle.md#doctor)). Fix errors before trusting
`context` or `status`; an error in a plan another session owns is reported to
it, not edited.

In the final response, state only the useful handoff:

- context reviewed and the chosen action;
- other worktrees that overlap (branch, shared files, plan), or none;
- plans and `requires` relationships changed;
- dependents and pieces reviewed, and those updated;
- files pruned, if any;
- validation run and any remaining blocker.

## Do not use Plan Graph for

- a plan written only in chat;
- transient checklists, changelogs, or issue trackers;
- dependency diagrams for code packages or infrastructure;
- moving or reformatting another convention's plan documents.
