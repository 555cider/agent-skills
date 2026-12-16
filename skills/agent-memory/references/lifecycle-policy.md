# Lifecycle and policy

## Activation matrix

| Signal | Initial state | Authority |
|---|---|---|
| explicit user remember/correction | active | explicit |
| user approves review candidate | active | approved |
| repeated successful test/check command (across turns) | active | verified |
| repeated failed command caveat | provisional | inferred |
| durable-sounding directive without "remember" ("앞으로 …", "from now on …") | provisional | inferred |
| inferred user preference | provisional | inferred |
| assistant-only claim | provisional | assistant |
| incompatible non-explicit claims | disputed | original authority |

Tool events exist only when hooks were installed with `--capture-tools`.
Repetition counts the repository's already-integrated tool events too, and
needs at least one new event. A failure of a command whose non-zero exit is an
answer (`grep`, `rg`, `test`, `diff`, `which`, `git diff`, …) is never a caveat.
Without a provider, a turn whose pending events hold no tool exit status and
no stated preference queues no worker.

Provider labels are never proof. `explicit` must point to a local user event
that contains an explicit remember request. `verified` procedure/caveat evidence
must match a local tool event's command and exit status. Unproven labels are
demoted before writing.

## Revisions and conflicts

`memories` contains current state. Every create or state transition writes a
complete immutable `memory_revisions` snapshot. An explicit correction retracts
the old record and adds a `supersedes` edge; `remember` lists every record it
retracted this way in `superseded`. A contradiction is a same-kind record
sharing at least half of its words (Jaccard, concept aliases excluded) with
opposite negation; a correction that names `--replaces` retracts only that
record. Ambiguous inferred conflicts make both sides disputed. Neither retracted nor disputed state is actionable.

Current prompts always outrank stored memory. Negation, replacement, and forget
language forces maintenance mode before ranking; all matching old records are
non-actionable.

## Forget

Hard forget deletes the current record, all revisions, evidence, relations,
vector mapping, and index entries in one transaction. It writes only an HMAC of
normalized content, scope, and repo key. The HMAC expires after seven days and
prevents background workers from recreating the memory. An explicit user
remember deletes the matching tombstone and creates a new record.

This deletes structured memory, not every historical copy. Source events expire by
the TTLs below. Managed `backups/rekey` snapshots are retained until explicit, scoped
operator cleanup; external exports are outside this command's control. `forget`
reports these boundaries in `deletion_scope`. Restoring an old database after the
tombstone window can restore old memories; do not describe the seven-day mechanism
as permanent erasure or automatic scrubbing of backups.

## Retention

- prompt/final/tool events: 7 days;
- session-end/handoff events: 14 days;
- forget tombstones: 7 days;
- completed job metadata: 30 days;
- recall query logs and their feedback votes: 60 days (the feedback window;
  deleted by `gc` and the Stop/session-end cleanup);
- procedure/caveat verification horizon: 90 days.

Structured memory has no arbitrary TTL unless `valid_until` is set:
`remember --valid-until YYYY-MM-DD` (00:00 UTC that day) or an ISO timestamp.
A `handoff` without one gets fourteen days from when it is stored, whichever
path stores it (`remember`, a "remember …" prompt, the worker, import);
handoffs stored before that default get fourteen days from their creation on
the next `gc`. Recall skips a record past its `valid_until`; `gc` marks it
expired and deletes elapsed short-term data. Restating a record replaces its
`valid_until` when the user restates it, and only lengthens it otherwise; the
user restating a lapsed record revives it.

## Trust

Project memory is isolated by a repo key: a slug of the main worktree's folder
name plus a hash of the normalized git origin, falling back to a hash of the main
worktree's path (or of cwd outside git). Every linked worktree resolves to the
main worktree through the common git dir, so all of them share one key, one set of
memory, and one set of `trust_grants`. Bare repositories and submodules keep their
toplevel. Global memory is denied by default. `trust_grants` records explicit
repo+kind grants.

A repo `.agent-memory.json` is an additional ceiling:

```json
{"global_memory": {"allow": ["preference"], "deny": ["handoff"]}}
```

It can intersect or remove user grants. It cannot add one. A malformed policy
fails closed for global memory. It is read from the checkout's own toplevel (a
subdirectory does not escape it), so two worktrees on different commits can
hold different ceilings over the same shared grants; each applies its own.

`rekey` moves keys the checkout no longer computes onto the current one: keys
minted by the per-worktree rule, and the path key a checkout had before its
origin was added. Memory rows
get their content hash recomputed, because the hash folds in the key. Tombstone
digests cannot be recomputed — the statement they cover is gone — so a statement
forgotten in a worktree in the last 7 days can be re-remembered from the main tree.

## Worktrees share the repository's memory

A linked git worktree computes its main tree's repo key, so memory written in any
worktree is recalled in all of them. Stores written before that minted one key per
worktree folder; fold those onto the repository once, after the updated launcher is
installed (otherwise hooks keep writing the old keys). Adding an origin to a checkout
that was keyed on its path orphans its key the same way; `doctor --cwd <repo>` lists
every such key as `rekey_pending`:

```bash
agent-memory repo-key --cwd <a linked worktree>          # must print the main tree's key
agent-memory rekey --cwd <repo> [--cwd <repo>] --format json   # dry run
agent-memory rekey --cwd <repo> --apply --format json    # backs up the DB first
```

A key is mapped only when a directory the repository's worktrees could have used
reproduces it under the old rule. Keys that merely share an origin's hash — a removed
worktree of a repository with an origin, or a separate clone — are listed as
`unmatched_same_hash` and left alone until named with `--map OLD=NEW`. Records that
become identical under one key keep the most actionable copy and retract the rest;
pairs that will read as contradictory are listed, not resolved.

## Import

An export file is data from somewhere else, so `import` is a trust boundary,
not a restore. By default every record enters as `inferred`, which activation
can only ever turn into `provisional`: a file from another person cannot mint
an actionable memory, only fill the review queue. `--trust` is the explicit
statement "this came from me" and replays the exported authority, confidence,
and state.

Either way import only adds and merges. It never deletes, never overwrites,
and never lowers the state of a memory already stored, so the worst outcome of
a wrong file is a review queue to reject. A live tombstone still blocks
rehydration, so importing a backup does not resurrect what was forgotten, and
records the source had already retracted or expired are not carried over.

Identity is content, not id: kind, scope, repo key, normalized statement,
conditions, and path globs. Ids are reissued on the way in. Project records
keep their original repo key. With a git origin the hash half of that key is
portable, but the slug half is the main worktree's folder name, so a clone under a
different folder name computes a different key; `--cwd` overrides it to adopt the
records into that checkout, or someone else's project memory into a local one.

## Adoption

`adopt` reads memory another agent already holds — CLAUDE.md, Claude Code auto-memory
(`projects/*/memory/*.md` of each config dir, or the `autoMemoryDirectory`
folder), AGENTS.md, Codex `memories/` and `memories_v2/` under `~/.codex` or
`$CODEX_HOME`, `.remember/core-memories.md` — and hands it to `import`
without `--trust`. It has no separate policy: adopted records enter `inferred`,
activation caps them at `provisional`, tombstones still block them, and identity
is still content. A file the user wrote themselves is treated exactly like a
stranger's, because the parser that split it into statements can be wrong even
when the file is not.

Two decisions are made before the write path sees a record.

**Scope is per record.** A home file is global. A repository file is keyed to
that repository. A Codex `Task Group` follows its `applies_to: cwd=` line to the
repository it names, taking the first path that is a git repository on this
machine when the line names more than one. A line naming no local repository is
skipped as `unknown-project`; it is never widened to global, because a rule that
was true of one checkout injected into every repository is worse than a rule
that arrives nowhere.

**The durability line.** Memory is read into a bounded recall budget, so a
statement about how work should be done is adopted and a record of what was done
once is not. Session transcripts, `rollout_summaries/`, `raw_memories.md`, the
`.remember` daily and weekly narrative, and the `Task Group`/`Task N`/`keywords`
scaffolding inside `MEMORY.md` stay out unless `--include-episodic` asks for
them. `MEMORY.md`'s scaffolding is still read — it is where scope comes from —
but it never becomes a statement.

Home directories are rewritten to `~` before the record is built, in every shell
form (`C:\Users\<name>`, `C:/Users/<name>`, Git Bash `/c/Users/<name>`, WSL
`/mnt/c/Users/<name>`, `/home/<name>`, `/Users/<name>`) and with the rest of a
Windows path turned to `/`, so the same rule written from two shells merges.
`create_memory` refuses a statement containing one outright, and Codex writes
absolute rollout paths into its reusable-knowledge entries, so without the
rewrite the most useful records would be the ones that silently failed.

## Resolving a review queue in bulk

Every import stamps a `batch` token onto each record it writes, as an
`import.batch` evidence row beside an `import.<source>` row. `review` matches on
those, so one adoption can be approved or rejected as one decision instead of
one keystroke per record — a queue nobody can empty is a queue that gets
approved unread.

Bulk resolution requires `--batch`. There is deliberately no bare `--all`:
rejection is a hard delete, and the queue is the only thing between an external
file and the store. `--source`, `--scope` and `--kind` narrow within a batch.
Only `provisional` and `disputed` records are touched, so a batch that merged
onto memory already active can neither re-approve nor delete it. A single id
in any other state is refused unless `--force`.

Rejecting tombstones the statement like any other forget. That is the intended
asymmetry: a rule turned down stays out of the next adoption instead of
rebuilding the queue the reviewer just emptied.
