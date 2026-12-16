# CLI contract

Global option:

```text
--memory-home PATH   override AGENT_MEMORY_HOME / ~/.agents/memory
```

Place it before the command. Public terminal commands accept `--format text`
or `--format json`. Expected operational failures print one `ERROR=...` line to
stderr and exit 1; usage errors exit 2; interruption exits 130. Hooks always
exit 0 and emit valid JSON.

## Public commands

```text
remember [STATEMENT]
  --statement TEXT
  --cwd PATH
  --kind preference|constraint|decision|procedure|caveat|handoff
  --scope project|global
  --condition VALUE          repeatable
  --path-glob GLOB           repeatable
  --evidence JSON|kind:text  repeatable
  --replaces ID
  --valid-until DATE|ISO     stop recalling it then; handoff default 14 days

forget [QUERY]
  --id ID
  --cwd PATH
  --all-projects
  --all-matches              confirm deleting >5 query matches

recall [PROMPT]
  --prompt TEXT
  --cwd PATH
  --harness claude|codex|opencode|generic
  --limit N                  default 8
  --token-budget N           default 1200
  --path PATH                repeatable condition context

review list [--state STATE] [--cwd PATH] [--all-projects]
            [--batch TOKEN] [--source NAME] [--scope SCOPE] [--kind KIND]
            [--repo-key KEY]
review show ID
review approve (ID [--force] | --batch TOKEN [--source/--scope/--kind/--repo-key])
review reject  (ID [--force] | --batch TOKEN [--source/--scope/--kind/--repo-key])

policy trust grant --cwd PATH (--kind KIND ... | --all-kinds)
policy trust revoke --cwd PATH [--kind KIND ... | --all-kinds]
policy trust list [--cwd PATH] [--all-projects]

session pause|resume|status
  --cwd PATH
  --harness HARNESS
  --id SESSION_ID            optional exact session

feedback QUERY_ID MEMORY_ID [MEMORY_ID ...] (--used|--unused) [--outcome TEXT]
export [--cwd PATH] [--include-global] [--scope global|project|all]
import [FILE]
  --cwd PATH                 adopt project records into this repository
  --scope global|project|all default all
  --trust                    restore the exported state instead of queueing review
  --dry-run
adopt [list]
  --source NAME              claude-md|claude-memory|codex-agents|codex-memory|remember|all; repeatable
  --cwd PATH                 repository whose project-scoped files are read
  --scan PATH                additional repository root; repeatable
  --home PATH                override the home the global files are read from
  --claude-config-dir PATH   extra Claude Code config dir (profile) whose
                             projects/*/memory is read; repeatable
  --llm                      let the provider classify and restate parsed blocks;
                             reports `llm` (refined or why not)
  --include-episodic         also read session narrative
  --replace                  retract earlier adopted records the files read now
                             no longer produce
  --dry-run
gc
doctor
  --cwd PATH                 checkout whose orphaned keys are listed as rekey_pending
integrate --mode shadow|primary|off --harness all|claude|codex|opencode
  [--disable-known-conflicts] [--capture-tools] [--apply]
rekey
  --cwd PATH                 repository whose orphaned keys are folded; repeatable
  --map OLD=NEW              fold a key no candidate directory reproduces; repeatable
  --apply                    back up the DB, then write; dry-run otherwise
```

`rekey` reports `mappings` (old key, new key, the evidence as `main`,
`worktree:<name>`, `removed-worktree:<slug>`, `origin-added:<main|worktree:name>`
or `map`, and per-table row counts),
`duplicates_retracted`, `contradictions` (at most 50 pairs with the opening of each
statement), `unmatched_same_hash`, and the `backup` path when applied. It moves
`memories` (with recomputed content hashes), `events`, `retrieval_queries`,
`sessions`, `tombstones` and `trust_grants` in one transaction.

`remember` still stores a statement over 500 characters but prints a `WARN=`
line to stderr suggesting it be split or kept in the repository with a pointer.
`--replaces ID` retracts that record even when the statement already exists.
Every record the call retracted — the `--replaces` target or, without
`--replaces`, an older record judged contradictory — is listed in the output's
`superseded`. With `--replaces` only that record is retracted. `feedback` takes
every id it is given in one transaction: if any id was not exposed by that
query, nothing is recorded.
Statements/prompts may come from stdin when omitted. `forget --all-projects`
is intentionally explicit. Query-based forget matches raw statement tokens
only (no concept aliases) and exits 1 when more than five records match
unless `--all-matches` confirms the bulk deletion. `integrate` writes the Claude and
Codex files under `$CLAUDE_CONFIG_DIR` and `$CODEX_HOME` when set, and is dry-run
unless `--apply` is present. Primary mode is blocked by an enabled `remember`
plugin in the selected harnesses' files (Claude `enabledPlugins`, Codex
`config.toml`); `--disable-known-conflicts` switches those entries off, and the
reported `conflicts` are the ones left after the planned writes. A host config that
cannot be parsed is named under `warnings` (also in `doctor`'s `integrations`)
instead of reading as "plugin not installed". `config.toml` edits keep comments
and are refused when the result would not parse back to the intended value.

`export` without `--scope` keeps its original contract: `--cwd` selects the
project and `--include-global` adds global memory. `--scope global` and
`--scope all` need no repository. `import` reads stdin when `FILE` is omitted;
it only adds and merges, never deletes, overwrites, or downgrades what is
already stored. Records arrive as `inferred` — visible to `review list`, never
actionable — unless `--trust` restores the exported authority and state.
Records are matched by content, not by id, so replaying an export into the
store it came from merges instead of duplicating. Its report counts
`imported`, `merged`, `remapped`, `review_queued`, and `skipped` with a reason
per record: `forgotten` (a live tombstone), `inactive` (retracted or expired at
the source), `unknown-project` (project-scoped with no repo key and no
`--cwd`), `unsafe` (redaction refused it), `malformed`. Both `import` and
`adopt` also return a `batch` token naming everything they wrote.

`adopt` reads another agent's markdown memory — `CLAUDE.md`, `CLAUDE.local.md`,
`AGENTS.md`, `{~/.codex,$CODEX_HOME}/memories/{MEMORY.md,memory_summary.md}`
and `memories_v2/memory_summary.md`, `.remember/core-memories.md`, Claude Code
auto-memory (`<config>/projects/<slug>/memory/*.md` for `~/.claude`,
`$CLAUDE_CONFIG_DIR` and each `--claude-config-dir`, and an
`autoMemoryDirectory` folder; read only when `--source claude-memory|all` or
`--claude-config-dir` is given) — converts it to an `agent-memory.export.v2`
payload and feeds it to `import` without `--trust`; records always land in the
review queue. `adopt list` only reports what the machine has and writes nothing.
Scope is decided per record: home files are global, repository files are keyed
to that repository, and a Codex `Task Group` follows its `applies_to: cwd=` line
to the repository it names. A `cwd` naming no local git repository is skipped as
`unknown-project` rather than widened to global, so `--cwd` selects which
repository's own files are read and never re-homes foreign records. Home
directories in a statement are rewritten to `~` before the write path sees them,
because `create_memory` refuses a record that still contains one. Excluded
unless `--include-episodic`: session transcripts, `rollout_summaries/`,
`raw_memories.md`, `.remember/{now,today-*,recent,archive}.md`, and the
`Task Group`/`Task N`/`keywords` scaffolding inside `MEMORY.md`.

Bulk review requires `--batch`; there is no bare `--all`. `--source`, `--scope`,
`--kind` and `--repo-key` narrow within one batch — they are the same axes the
adopt report's `groups` table counts, so any group it shows can be resolved on
its own. A batch resolves across every repository it touched regardless of the
current directory, because one adoption spans the repositories its source spoke
about.

`review approve` and `review reject` touch only `provisional` and `disputed`
records, so a batch that merged onto active memory can neither re-approve nor
delete it. A single ID in another state exits 1 unless `--force`; delete
settled memory with `forget`. Rejection is `forget`, tombstone included: a
statement turned down stays out of the next adoption for the tombstone's life.

## Internal commands

```text
hook --harness HARNESS --event EVENT [--input FILE]
worker --once [--max-jobs N]
record-exposures --session-id ID --at TIME MEMORY_ID [MEMORY_ID ...]
repo-key --cwd PATH
reindex
```

Adapters own `hook`. Stop launches `worker --once` whenever a job is runnable;
session-end only queues its job for the next Stop, because Claude Code cancels
session-end hooks after 1.5 s in total (a plugin hook's `timeout` does not raise
that) and Codex after at most 3 s. Session-end also waits at most 250 ms for a
busy store's write lock before handing the event to the background. A prompt hook
whose recall could not be logged on a busy store hands the exposures to the
background capture it starts anyway, or launches `record-exposures` when the
capture itself went through, so the session is not shown the same records
again. `reindex`
reconstructs FTS/trigram from authoritative records and is used by the
installer/doctor flow.
