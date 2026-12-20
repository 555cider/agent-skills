# peer-review — profile config (`.agents/peer-review/config.json`)

A JSON config can name multiple "profiles" — each binds a label to a CLI
plus optional `model` / `effort`. This lets the same CLI run with different
settings in one review.

## Schema

```json
{
  "reviewers": {
    "codex-deep":  { "cli": "codex",   "model": "gpt-5",        "effort": "high" },
    "codex-fast":  { "cli": "codex",   "model": "gpt-5-mini",   "effort": "low"  },
    "claude-opus": { "cli": "claude",  "model": "claude-opus-4-7" }
  }
}
```

- `cli` — required unless the profile name itself is one of the known CLI
  names (`codex`, `claude`, `opencode`, `agy`).
- `model` — optional. Forwarded to the CLI's model flag. Omit to let the
  CLI use whatever it defaults to.
- `effort` — optional. Applied where the CLI takes it (codex, Claude, agy,
  and opencode; opencode 2.x only together with `model`, as its `#variant`
  suffix). Where it cannot be applied the reviewer still runs and stdout gets
  `WARN=effort_ignored reviewer=<profile> cli=<cli> effort=<effort>`.
- An empty profile entry (`"opencode": { "cli": "opencode" }`) is
  equivalent to `--reviewer=opencode` with no config at all.
- Any other key (a misspelling such as `"Model"` or `"reasoning_effort"`)
  is ignored with a `config:` warning on stderr; the profile still loads.

Exact flag spellings for `model` and `effort` live in `build_cmd()` in
`scripts/run-peer-review.sh` — do not duplicate them here.

## Overlapping reviewer signals

If multiple selected profiles use the same `cli` and the same effective model
after adapter normalization (including multiple profiles that all omit
`model`), the wrapper emits:

```
WARN=reviewer_backend_overlap cli=<cli> reviewers=<profile-1,profile-2>
```

The profiles still run and keep separate review files. The warning means their
agreement counts as one configured backend signal during synthesis. Different
`effort` values do not remove the overlap. Different effective model values do;
for example, OpenCode's `gpt-5` and `opencode/gpt-5` spellings normalize to the
same effective model. The wrapper does not guess whether models reached through
different CLIs share a provider or model family.

## Search order

1. `<repo>/.agents/peer-review/config.json` (project-local override)
2. `~/.agents/peer-review/config.json` (global)
3. none

The `.gitignore` the script keeps in `<repo>/.agents/peer-review/` ignores
`reviews/`, `tmp/` and itself, not `config.json`: commit the project config to
share profiles, or leave it untracked.

A config at an earlier location is moved once, with a `NOTE=config moved`
line: `<repo>/.peer-review.json` to the project path, and
`${XDG_CONFIG_HOME:-~/.config}/peer-review/config.json` to the global path.
A tracked `.peer-review.json` moves with `git mv` (a staged rename to commit);
an ignored one gets a `config.json` line in `.agents/peer-review/.gitignore` so
it stays ignored. A move that fails prints
`WARN=config_move_failed old=<path> new=<path>`. The earlier location is never
read. When both hold a file the new one is used
and every run prints `NOTE=old config <path> is ignored` until the old file is
deleted.

Requires Python 3.7+ to parse (the first of `python3`, `python` that runs).
Without it, the script logs a warning and falls back to the no-config
behavior.

## Profile-name rules

- `[A-Za-z0-9._-]+`.
- The same `cli` may back several profiles (`codex-deep` + `codex-fast`).
  Each profile gets its own review file.
- Names matching `^[0-9]+$` or `^[0-9]+-[0-9]+$` (e.g. `"3"`, `"1-2"`) are
  rejected to avoid clashing with index/range notation.
- Profiles are listed in JSON-file order; `--reviewer=N` refers to the
  N-th entry (1-based), `--reviewer=L-H` to a contiguous range. Use the
  `list` subcommand to see the current index map.

Used from: `SKILL.md` step 1 (Parse arguments) when resolving
`--reviewer=<profile|index|range>`.
