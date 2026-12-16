# Adopting memory another agent already has

`adopt` reads the memory files Claude Code and Codex keep as plain markdown and
puts them through the same trust boundary as `import`: everything arrives
`inferred`/`provisional` for review, tombstones still block rehydration, and
replaying an adoption merges instead of duplicating.

```bash
agent-memory adopt list --cwd "$PWD" --format json          # what this machine has
agent-memory adopt --cwd "$PWD" --dry-run --format json     # what would be adopted
agent-memory adopt --cwd "$PWD" --format json               # adopt into the queue
```

Sources are `claude-md` (`~/.claude/CLAUDE.md`, `<repo>/CLAUDE.md`,
`<repo>/CLAUDE.local.md`), `codex-agents` (`AGENTS.md`), `codex-memory`
(`memories/MEMORY.md` and `memory_summary.md`, and v2's
`memories_v2/memory_summary.md`, under `~/.codex` and `$CODEX_HOME`), `remember`
(`.remember/core-memories.md`), and `claude-memory` — Claude Code's
auto-memory, `<config>/projects/<slug>/memory/*.md` under `~/.claude`,
`$CLAUDE_CONFIG_DIR` (both environment variables are ignored when `--home` is
given), and every `--claude-config-dir <dir>` (one per extra profile), plus the
folder an `autoMemoryDirectory` setting names: from a config dir's
`settings.json` it holds every project's memory, so only `type: user` facts are
adopted (global) and the rest is skipped as `unknown-project`; from a read
repository's `.claude/settings{.local,}.json` it is keyed to that repository.
v2's `General Tips` section carries no repository, so it is not adopted. Pass `--source` to narrow,
`--scan <repo>` to read another checkout's project files, and `--llm` to let the
configured provider classify and restate what the parser delimited. An `--llm`
run reports `llm`: `provider`, `refined`, `batches`, `failed_batches`, and the
`reason` when it is not refined (no provider configured, or the first provider
error); the parser's records still arrive, and stderr carries a `WARN=` line.

**Claude auto-memory.** It covers every project the harness ran in, so it is read
only with `--source claude-memory`, `--source all`, or `--claude-config-dir`; a
plain `adopt --cwd "$PWD"` does not touch it. The `<slug>` folder names the
directory the session ran in; it is resolved against the disk (case-insensitively
on Windows and macOS) and keyed the way recall keys that directory (git
repository key, or the path identity of a non-git checkout). A slug whose
directory no longer exists is skipped as `unknown-project`. Frontmatter
`type: user` facts are global preferences; every other type stays with its
repository. `MEMORY.md` is the index and is not read. `**Why:**` paragraphs go
into the evidence summary; `**How to apply:**` becomes its own statement; a
label's hard-wrapped lines stay in its paragraph up to the next blank line,
heading, bullet or label; a block over 600 characters is skipped as `too-long`.
Re-running is a one-way sync: identical facts merge, an edited fact arrives as a
new record beside the old one. Claude Code loads this folder itself, so recall in
a Claude session skips records adopted from the current project's folder; Codex
and OpenCode still get them.

**Re-adopting with `--replace`.** It retracts records an earlier `adopt` took
from a file this run read and no longer produces: an edited rule's old wording,
or the sentence fragments versions before the wrapped-paragraph fix stored. Only
records whose every evidence is that import (a command quoted in the same file
included) qualify; an `explicit` record or one another source also produced
stays. The file is matched by the evidence's `source_path`, kept verbatim even
where redaction rewrote the summary. Records adopted before that column existed
are matched by the file named in the summary (`<file> § …`, `quoted in <file>`)
and get the column filled whenever a run produces them again; one whose summary
redaction rewrote (a checkout under another user's home or `/tmp`) is not
matched and stays. Approving the adopted batch does not protect
a record: it accepted the file's content, not that wording. A file whose
checkout cannot be resolved (`unknown-project`) retracts nothing. Run `--replace`
the same way the records were adopted: with or without `--llm`, because the
other mode words them differently and would retract them all. An `--llm` run
that did not refine every record retracts nothing and reports
`replace_skipped`. Preview first:

```bash
agent-memory adopt --source claude-memory --replace --dry-run --format json   # lists `retracted`
agent-memory adopt --source claude-memory --replace --format json
```

**Scope is decided per record, never in bulk.** Home files are global; repo
files are keyed to that repository; a Codex `Task Group` is routed by its
`applies_to: cwd=` line to the repository it names. A `cwd` that is not a git
repository on this machine is skipped as `unknown-project` — it is never widened
to global. Do not pass `--cwd` expecting it to re-home someone else's records;
it selects which repository's own files are read.

**The durability line.** Memory is a rule store read into a ~1,200-token recall
budget, so `adopt` carries statements about how work should be done and leaves
records of what was done once. Session transcripts, `rollout_summaries/`,
`raw_memories.md`, `.remember/now.md`/`today-*.md`/`recent.md`/`archive.md`, and
the `Task Group`/`Task N`/`keywords` scaffolding inside `MEMORY.md` are all
excluded; `--include-episodic` opens the narrative files when the user asks.

**Review the whole adoption as one decision.** The report carries a `batch`
token and a `groups` table counting records by source, scope, repository, and
kind. Render that table, ask the user once which groups to accept, then resolve
each accepted group with a single command:

```bash
agent-memory review approve --batch <token> --scope global --format json
agent-memory review approve --batch <token> --repo-key <key> --format json
agent-memory review reject  --batch <token> --scope project --format json
```

Never walk an adopted queue one `Enter` at a time. Bulk resolution requires
`--batch`; there is no bare `--all`. Rejection tombstones the statement, so a
rule turned down here stays out of the next adoption — say so before rejecting.

Adopted global rules stay invisible to a repository until that repository grants
trust for the kind. Apply `policy trust grant` only when cross-project recall for
that repo/kind was authorized; adoption alone does not grant that trust. Otherwise
report the rules as imported but not eligible for recall in that repository.
