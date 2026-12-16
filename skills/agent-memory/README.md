# Agent Memory v2

Agent Memory is a local, evidence-aware memory layer shared by Codex, Claude,
OpenCode, and other coding agents. It remembers durable preferences,
constraints, decisions, verified procedures, caveats, and handoffs. It is not a
project RAG index and does not archive full transcripts.

SQLite is authoritative. FTS5 and trigram search always work locally;
sqlite-vec and a model provider are optional enhancements. Harness hooks fail
open, so memory cannot block a prompt or tool run.

## Breaking install

v2 has no v1 migration or compatibility layer. If the installer finds the v1
Markdown/index layout, it stops before changing anything:

```bash
./install.sh --local agent-memory --shadow --discard-v1
```

`--discard-v1` explicitly deletes the recognized v1 store without a backup. It
refuses to run when a v2 DB already exists or the resolved target is unsafe.

For a new installation, start in shadow mode:

```bash
./install.sh --local agent-memory --shadow
agent-memory doctor --format json
```

Shadow mode installs semantic hooks while leaving native memory enabled. After
validation, make v2 primary:

```bash
./install.sh --local agent-memory --primary
```

Primary mode disables recognized Claude/Codex native memory and known competing
Claude/Codex memory plugins while preserving unrelated config. Every changed config
is backed up. OpenCode loads its global plugin after restart.

After upgrading an existing store, rebuild the indexes once so records written
by an older version gain the current tokens (Korean stems, identifier parts):

```bash
agent-memory reindex --format json
```

The installer creates a private Python 3.11+ venv in the installed skill and
pins `openai` and `sqlite-vec`. If optional dependency installation fails, the
deterministic SQLite/FTS core remains available.

## Plugin install (Claude Code and Codex)

Installed as the `agent-memory` or `agent-skills` plugin, the skill carries its
own hooks (prompt recall, stop and session-end capture): `hooks/hooks.json` for
Claude Code (`--harness claude`) and `hooks/hooks.codex.json` for Codex
(`--harness codex`), which `.codex-plugin/plugin.json` names. Each host loads its
file from its own plugin cache, so nothing is written to
`~/.claude/settings.json` or `~/.codex/hooks.json`, and plugin updates cannot
leave a hook pointing at a deleted version. The host is named in the file rather
than guessed because one folder can be both `CLAUDE_CONFIG_DIR` and `CODEX_HOME`.
`--harness auto` remains for hand-written hooks: it reads the transcript layout
(`projects/<slug>/<uuid>.jsonl` is Claude Code, `sessions/…/rollout-*.jsonl` is
Codex) before the folder it sits in. The Codex file uses `${PLUGIN_ROOT}` alone:
Codex substitutes it into the command text and on Windows runs the command
through PowerShell, where a shell default such as `${A:-${B}}` comes out empty.
Codex runs a plugin hook only after you trust it once in the TUI (again whenever
the hook file changes).

The plugin needs no venv: the core runs on the system `python3` (3.11+; older
interpreters make the hooks no-ops). For the CLI on your PATH, copy the launcher
once; it finds the current plugin install on every run, so it survives updates.
It sits at `bin/agent-memory` in the `agent-memory` plugin and at
`skills/agent-memory/bin/agent-memory` in the `agent-skills` bundle:

```bash
install -m 755 "<plugin dir>/skills/agent-memory/bin/agent-memory" ~/.local/bin/agent-memory
agent-memory integrate --mode primary --harness all --apply   # optional
```

On Windows copy `bin/agent-memory.cmd` beside it for PowerShell and cmd. Run in
place, the shim uses the skill it ships in; copied elsewhere, it uses the
`~/.agents/skills` install, then hands off to the bash launcher beside it
(through Git Bash) for the plugin lookup.

From a plugin copy, `integrate` only touches hosts that have the plugin enabled:
it removes their settings-file hooks and, in primary mode, turns off their native
memory. Opt-in tool capture and the OpenCode adapter need the `install.sh` copy,
and the plugin hooks are POSIX `bash` commands. Do not install both channels for
the same host: Claude Code or Codex would then run the hooks twice.

## Storage

```text
~/.agents/memory/
  agent-memory.sqlite3        # authoritative DB, WAL enabled
  .worker.lock                # one-shot worker process lock
  backups/integrations/...    # changed harness config only
```

The DB separates:

- redacted, compressed event journal entries;
- current memory records and immutable revisions;
- evidence and relation graph edges;
- leased/retryable jobs and dead letters;
- retrieval exposure/use feedback;
- per-repo, per-kind global trust grants;
- contentless seven-day forget tombstones;
- FTS5, trigram, and optional sqlite-vec indexes.

Raw prompt/final events expire after seven days; session-end handoff events
expire after fourteen, and so does a `handoff` memory unless `remember
--valid-until` says otherwise. Procedures and caveats become stale after ninety days
without verification and are downranked, not deleted.

## Everyday commands

```bash
agent-memory recall --cwd "$PWD" --harness codex --prompt "current request" --format json

agent-memory remember --cwd "$PWD" --kind preference \
  --statement "Prefer targeted verification for small changes"

agent-memory forget --cwd "$PWD" --id mem_...

agent-memory review list --cwd "$PWD" --format json
agent-memory review approve mem_...

agent-memory policy trust grant --cwd "$PWD" --kind preference
agent-memory session pause --cwd "$PWD" --harness codex
agent-memory session resume --cwd "$PWD" --harness codex

agent-memory doctor --format json
agent-memory gc --format json
```

Normal recall injects only active, in-scope, trusted, condition-matching
records. Negation/change/forget prompts switch to maintenance mode: old matches
are explicitly non-actionable and the current prompt wins. Provisional,
disputed, retracted, and expired records are never actionable.

## Optional provider

The deterministic core is the default:

```bash
unset AGENT_MEMORY_PROVIDER
```

Enable the built-in OpenAI provider explicitly:

```bash
export AGENT_MEMORY_PROVIDER=openai
export OPENAI_API_KEY='...'
# Optional overrides:
export AGENT_MEMORY_OPENAI_MODEL=gpt-5.6-luna
export AGENT_MEMORY_EMBEDDING_MODEL=text-embedding-3-small
```

API keys are read only from the environment. Requests use `store=false` and
send only redacted user prompts, final assistant responses, plus tool
name/command/exit status. Raw tool output and file contents never cross the
provider boundary.

To use a local or custom model executable:

```bash
export AGENT_MEMORY_PROVIDER=command
export AGENT_MEMORY_PROVIDER_COMMAND='/absolute/path/to/provider'
```

The JSON stdin/stdout protocol is documented in
[references/providers.md](references/providers.md). Set
`AGENT_MEMORY_SEMANTIC_RECALL=1` only when online/query-time embeddings are an
acceptable latency and privacy tradeoff. Without it, stored embeddings are kept
but unused and recall stays fully local. When a provider is configured, the
background worker embeds new and historical active records — explicit
remembers included. After changing `AGENT_MEMORY_EMBEDDING_MODEL`, run
`agent-memory reindex` to rebuild the vector index.

## Repository policy

Global memory is denied until the user grants individual kinds. A repository
may only tighten those grants with `.agent-memory.json`:

```json
{
  "global_memory": {
    "allow": ["preference", "constraint"],
    "deny": ["handoff"]
  }
}
```

Setting `"global_memory": false` blocks all global recall for that repo. This
file cannot create or widen user trust.

## Uninstall or disable

Remove adapters while retaining the DB:

```bash
agent-memory integrate --mode off --harness all --apply
```

`uninstall.sh agent-memory` removes the managed launcher and skill links. It
does not delete `~/.agents/memory/agent-memory.sqlite3`.

## Verification

```bash
bash skills/agent-memory/tests/run.sh
python3 skills/agent-memory/tests/benchmark.py
python3 skills/agent-memory/tests/replay_prompts.py   # retrieval changes only
```

`replay_prompts.py` replays the prompts your store captured in the last seven
days against a copy of it (the store itself is never written) and reports how
many received memory and at what token cost. Run it before and after a
retrieval change; `tests/golden_retrieval.json` covers correctness, the replay
covers how much a change injects on real work.

The suite covers lifecycle, hard forget, redaction, trust, hook parity,
provider failure, bilingual/paraphrase retrieval, and adapter safety. The full
benchmark gates 50,000-record recall at 100 ms p95 and prompt-hook latency at
150 ms p95.
