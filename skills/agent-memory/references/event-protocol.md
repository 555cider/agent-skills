# Event and adapter protocol

All harness input is normalized to `agent-memory.event.v2` with one of five
kinds: `session_start`, `user_prompt`, `tool_completed`, `assistant_stop`, or
`session_end`.

Common envelope fields are id, session id, harness, repo key, created/expiry
timestamps, compressed payload, payload digest, and redaction findings.

Redaction (`redaction.py`) replaces private keys, bearer tokens, JWTs, vendor
keys and tokens (OpenAI, GitHub, AWS, Google, Stripe, Slack, Hugging Face, GitLab,
npm), `key=value`/`key: value` secrets (`password`, `token`, `DB_PASSWORD`,
`client_secret` and the like; a whole-value placeholder such as `${VAR}`,
`<placeholder>`, `%VAR%` or `****` stays, and an unquoted `key: value` counts
only when the value has a digit, mixed case, or 12+ characters with symbols), the
password in a URL (`scheme://user:[REDACTED]@host`), email addresses, phone
numbers, and home and temporary directory paths (`C:\Users\…`, `C:/Users/…`,
`/c/Users/…`, `/mnt/c/Users/…`, `/home/…`, `/Users/…`, `/tmp/…`).

## Harness mapping

| Meaning | Claude | Codex | OpenCode |
|---|---|---|---|
| user prompt + recall | `UserPromptSubmit` | `UserPromptSubmit` | `chat.message` |
| completed tool | `PostToolUse`, `PostToolUseFailure` (matcher `Bash`) | `PostToolUse` | `tool.execute.after` |
| assistant final | `Stop` | `Stop` | `message.updated` via `event` hook |
| session end | `SessionEnd` | stop is terminal signal | `session.idle` via `event` hook |

Tool hooks are installed only with `integrate --capture-tools`. They start a
process on every shell command (~150 ms on a real store), and without a provider
they can only learn that a check passed repeatedly, which the repository
already shows; one real week was ~2,400 Bash calls for no memory. When enabled,
the Claude tool hooks match `Bash` alone.

OpenCode exposes `message.updated` and `session.idle` only as event-bus types
on the generic `event` hook, not as top-level plugin hooks.

Adapters pass the native JSON object to:

```bash
agent-memory hook --harness <harness> --event <normalized-kind>
```

The hook tolerates unknown native fields. Event ids are derived from native
event/tool/message/prompt ids (`prompt_id` identifies a Claude Stop turn) plus
session and kind; duplicate deliveries use `INSERT OR IGNORE`.

## Stored payloads

- `user_prompt`: redacted prompt, at most 32 KiB.
- `assistant_stop`: redacted final response, at most 32 KiB.
- `tool_completed`: tool name, redacted command, numeric exit status, and a
  redacted 8 KiB head/tail of output for local evidence only. The result is
  read from `tool_response`/`tool_output`/`output`/`result` (Claude Code sends
  `tool_output`); exit status accepts `exit_status`/`exit_code`/`exitCode`/
  `returncode`/`status`. Claude Code reports no exit code for Bash: a
  `PostToolUse` delivery is status 0, a `PostToolUseFailure` delivery takes the
  code from `Exit code N` in its `error` (1 when absent), and an interrupted
  command has no status.
- `session_end`: redacted final/handoff summary, at most 32 KiB. When the
  native event carries no text (Claude Code), the final assistant message is
  read from the tail of `transcript_path`.

Prompts, assistant finals, and tool events expire after seven days. Session-end
events expire after fourteen days.

## Hook output

Prompt hooks recall on the user's own words only: host blocks
(`<task-notification>`, `<agent-message>`, `<system-reminder>`) and pasted text
(`<pasted_content>`) are dropped, and a slash command (`/name args` or
`<command-name>`) contributes its arguments alone; a leading `/word` that exists
as a path on disk is the user's text, not a command. Remember/forget detection
reads the same text without host blocks, and never fires on a slash command.
Prompt hooks emit `{}` when no material memory exists. Otherwise they emit
`hookSpecificOutput.additionalContext`, plus the same `context`, `query_id`,
and visibility fields for OpenCode and diagnostics. A prompt the hook itself
acted on ("remember …", "forget …") is always material: the context says what
was stored, superseded, or forgotten (json-output.md).

A prompt hook still working 8 s after the launcher started
(`AGENT_MEMORY_HOOK_BUDGET` seconds) emits `{}` and exits, so the host's
15 s timeout does not discard the answer and log an error. The repository key is
read from `.git` files; git itself runs only for layouts that reader does not
follow (`GIT_DIR` and similar overrides, config includes, quoted values).

Other hooks emit `{}`. Stop/session-end hooks enqueue work; Stop launches a
detached `worker --once` when any job is runnable, session-end leaves its job to
the next Stop to stay inside the host's session-end budget. The host does not
wait for model consolidation. Set
`AGENT_MEMORY_SYNC_WORKER=1` only in deterministic tests.

All exceptions at this boundary are swallowed after emitting `{}`. The host
prompt, tool, or stop sequence must continue.
