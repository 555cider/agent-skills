# JSON contracts

All public JSON objects use explicit v2 schema names. Additive fields may be
introduced, but consumers must reject a different major schema.

## `memory.record.v2`

```json
{
  "schema": "memory.record.v2",
  "id": "mem_...",
  "kind": "preference",
  "scope": "project",
  "repo_key": "repo-0123456789abcdef",
  "path_globs": ["frontend/**"],
  "statement": "Prefer rendered UI checks after layout edits.",
  "conditions": ["harness=codex"],
  "state": "active",
  "authority": "explicit",
  "confidence": 1.0,
  "valid_from": "2026-07-19T00:00:00.000Z",
  "valid_until": null,
  "stale_after": null,
  "revision": 1,
  "last_verified_at": "2026-07-19T00:00:00.000Z",
  "evidence": []
}
```

Kinds are `preference`, `constraint`, `decision`, `procedure`, `caveat`, and
`handoff`. States are `active`, `provisional`, `disputed`, `retracted`, and
`expired`. Authorities are `explicit`, `approved`, `verified`, `inferred`, and
`assistant`.

Only `state=active` can be actionable, and only after scope, trust, validity,
path, and condition filtering.

## `agent-memory.packet.v2`

`recall --format json` returns:

```json
{
  "schema": "agent-memory.packet.v2",
  "query_id": "qry_...",
  "mode": "recall",
  "items": [],
  "conflicts": [],
  "freshness": {"stale_items": 0, "generated_at": "..."},
  "visibility": {"material": false, "reason": "..."},
  "context": "",
  "trust": {"global_kinds": [], "blocked_global_candidates": 0},
  "backend": {
    "fts5": true,
    "trigram": true,
    "sqlite_vec": false,
    "remote_semantic": false
  },
  "elapsed_ms": 0.5,
  "token_estimate": 0
}
```

`mode` is `recall` or `maintenance`. In maintenance mode, `items` is empty and
matching old records appear under `conflicts` with `actionable=false`.

Each returned item includes record identity, statement, state, authority,
confidence, revision, evidence, retrieval score, `stale`, `truncated`, and
`actionable`. The rendered `context` is bounded to eight records and roughly
1,200 tokens by default; its opening tag carries `query-id`. A record whose
statement alone exceeds the budget is injected as a truncated head with
`truncated=true` and a `review show` pointer instead of being dropped.

A prompt hook that itself stored, superseded, or forgot memory for this prompt
puts `Stored from this prompt: [id | kind] …` (`Already stored, confirmed by
this prompt: …` when the statement existed), `Superseded by this prompt
(retracted): [id] …`, and `Forgotten by this prompt: N record(s) hard-deleted`
lines right after the opening tag; such a packet is `material` even with no
items. After a successful forget its leftover maintenance matches are dropped.

Every exposed item creates a feedback target keyed by `query_id` and memory id.
Exposure does not set `used`; only `feedback --used` does. A recall that shows
nothing is not logged, so its `query_id` has no feedback targets. When the store
is too busy to log a recall that showed something, the packet carries
`logged: false`, its context has no `query-id` and no feedback line, and the
prompt hook's `query_id` is `null`.

## Other command results

- `remember`: one complete `memory.record.v2` plus `superseded`, the records
  this call retracted: `id`, `statement`, and `reason` (`replaces` for the
  `--replaces` target, `contradiction` for an older record it contradicts;
  a call with `--replaces` has no `contradiction` entries).
- `forget`: `removed`, `total`, `tombstone_days`, and `deletion_scope`:
  `structured_memory` is `deleted` or `no_matches`; `events` is
  `retained_until_ttl`; `managed_backups` and `external_exports` are
  `not_modified`; `rehydration_block_days` is 7. These describe the command
  boundary, not a claim that a particular backup exists.
- `feedback`: `query_id`, `memory_ids` (with `memory_id`, the first of them),
  `used`, and `outcome`.
- `gc`: deleted `events`, `tombstones`, `jobs`, and `queries` (recall logs past
  the 60-day feedback window), and `expired` records.
- `review list`: an array of records; `show` also includes immutable revisions
  and relations.
- `policy trust list`: `repo_key`, `memory_kind`, `granted_at` rows.
- `session`: `session_id`, `harness`, `repo_key`, `paused`.
- `worker --once`: `acquired`, per-job `processed` results, and `embedded`
  (records backfilled with embeddings when a provider is configured).
- `doctor`: DB integrity/version/WAL, retrieval backends, provider, queue,
  memory states, trust, integrations, conflicts, v1 artifact detection, and
  `rekey_pending` (keys this checkout used to compute that still hold memory).
- `export`: `agent-memory.export.v2` with `scope`, `repo_key`, `repo_keys`,
  `exported_at`, and `memories`; raw event payloads are excluded.
- `import`: `batch`, `imported`, `merged`, `remapped`, `review_queued`,
  `dry_run`, and `skipped` entries carrying `statement` and `reason`.
- `adopt list`: an array of `source`, `path` (home collapsed to `~`), `scope`,
  `episodic`, `repo_key`.
- `adopt`: the `import` report plus `read` (per file: `source`, `path`, `scope`,
  `episodic`, `records`) and `groups`. A `groups` row is `source`, `scope`,
  `repo_key`, `kind`, `count`, and up to three `examples` — it is what a
  reviewer should be shown so one question resolves the whole adoption. Its
  `skipped` list merges converter drops (`unsafe`, `unknown-project`) with the
  import's own, so a `--dry-run` reports the same outcome the real run produces.
  With `--replace` it also carries `retracted` (`id`, `statement`, `path`): the
  earlier adopted records this run retracted, or would retract under `--dry-run`.
- `review approve ID`: the approved record as `review show` prints it;
  `review reject ID`: `{"removed": [ID]}`.
- `review approve --batch` / `reject --batch`: `batch`, `decision`, `count`, and
  the `resolved` memory ids.

The `batch` token is stored as an `import.batch` evidence row on every record an
import wrote, alongside an `import.<source>` row naming the file family it came
from. Those two evidence kinds are what `review --batch` and `review --source`
match on; no table or column was added for them.
