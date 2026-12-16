# Source Location

Run the deterministic locator before ad-hoc searches:

```bash
node scripts/locate-source.mjs --repo=<repo-root> --input=<request.json|snapshot-output.json|->
```

The input is a request record (`payload.picks`) or the JSON line `snapshot` prints without
`--instruction-file` (`payload.pick`).

It enumerates tracked plus non-ignored untracked source, excludes dependencies/build output, uses
fixed-string `rg` arguments (with a Node scan fallback), and returns scored candidates with signal
families and line previews. Page data is never interpolated into a shell command. Source files the
search could not read (permission denied, locked) appear in `warnings`; when nothing matched and
some files could not be read, the locator exits 2 with those errors instead of reporting no match.

## Signals

- Direct CDP matched-style source and framework source hints: React `_debugSource`, or for
  React 19 the first app frame of `_debugStack` mapped back through its source map; Vue
  `type.__file`; Svelte `__svelte_meta.loc`. Only the nearest hinted file gets full weight;
  ancestor components count as weak context.
- `data-testid`, `aria-label`, id, name, and accessible name.
- Distinctive class sequences/tokens, visible and nearby text.
- Framework component names and route segments.

A hinted path becomes a direct signal only when it is an absolute path inside the repository or
matches exactly one tracked file at a `/` boundary (`/src/App.tsx` shared by two monorepo packages
gives none). The driver fetches stack scripts and their maps only from the pinned page origin.

Treat a result as high confidence only when the locator reports it: score at least `0.82`, at least
two independent signal families, and at least `0.12` separation from the runner-up. `0.55+` is
medium; everything else is low. Read the top candidates and confirm the owning markup/style before
editing even at high confidence. Runtime hints are corroborating evidence, never a path bypass.

For monorepos, search the whole repository first and use route/package signals to break ties. Never
rank `.git`, `node_modules`, `dist`, `build`, `.next`, `out`, or `coverage` as source.

## Checking the thresholds

The `0.82`/`0.12` gate is hand-set. To see whether it holds up, keep results under a stable
`--artifacts=DIR` (the default session root is a temporary directory) and run:

```bash
node scripts/locator-report.mjs <artifact-dir>...
```

It reads every `fix-result.json` and reports, per score band, how often the top candidate was a file
the applied edit actually changed, with a 95% Wilson interval. Only applied edits carry an outcome,
so this is precision of the auto-apply tier, not calibration across all scores. Treat a band with
fewer than 20 results as an anecdote, and change a threshold only from a reviewed miss list, never
from the report alone.
