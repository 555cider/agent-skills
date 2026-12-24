# agent-skills

Collection of [agent skills](https://agentskills.io/specification) shared
across multiple coding-agent harnesses (Claude Code, Codex CLI).

Licensed under [MIT](LICENSE).

## Layout

Skills live under `skills/`, matching the convention of
[anthropics/skills](https://github.com/anthropics/skills) and
[agentskills.io](https://agentskills.io/specification):

```
skills/
  <skill-name>/
    SKILL.md          # frontmatter + prompt body (required)
    evals/            # trigger-evals.json + behavior-evals.json (required by CI)
    tests/run.sh      # deterministic regression suite (required by CI)
    .gitattributes    # copy of the root rules (required by CI; see below)
    scripts/          # supporting scripts (optional)
    references/       # agent-loaded reference docs (optional)
    agents/openai.yaml  # display name and default prompt for Codex (optional)
    assets/           # static assets (optional)
    README.md         # human-facing maintainer notes (optional)
```

The directory name MUST match the `name:` field in `SKILL.md` frontmatter.

`SKILL.md` must stay under 13,500 characters: after compaction Claude Code
re-attaches each invoked skill cut to its first 5,000 tokens, so the tail would
silently disappear. The skills here measure 2.7 to 3.2 characters a token, and
the limit uses the lowest. CI fails at the limit and warns above 10,800; move
long sections to `references/`.

A directory without `SKILL.md` is not a skill. `install.sh`, `uninstall.sh`,
and CI all enumerate `skills/*/SKILL.md`, so a leftover from a rename or an
interrupted checkout is reported and ignored instead of being installed as a
phantom skill. Nothing is ever deleted from the checkout — remove such
directories yourself.

## Skills

- [`skills/agent-memory/`](skills/agent-memory/README.md) - evidence-aware,
  SQLite-authoritative durable memory shared across Claude, Codex, OpenCode,
  and other agents, with redacted observation, lifecycle review, and a
  documented shadow-to-primary rollout.
- [`skills/plan-graph/`](skills/plan-graph/) - see, before anything lands,
  which other git worktrees of the repository change the same files or hold
  plans for them (ignored `.plans/` included); route current tasks and changed
  paths through the repository's plan documents, reading `docs/plans`-style
  documents without frontmatter as they are; and maintain explicit
  prerequisites, replacement lineage, and pruning of closed plan trees through a
  transactional CLI.
- [`skills/peer-review/`](skills/peer-review/) — second-opinion review of
  plans, specs, or design choices via one or more reviewer CLIs (`codex`,
  `claude`, `opencode`, `agy`). Multiple reviewers run in
  parallel; saves each review to `<repo>/.agents/peer-review/reviews/`. Invoked by
  `/peer-review` in Claude Code or natural-language ask in Codex.
- [`skills/ui-audit/`](skills/ui-audit/) - visual QA gate for frontend work,
  built on **measure-don't-eyeball**: a deterministic browser-injected audit
  (`scripts/audit.js`) MEASURES contrast, overflow, sticky-bar overlap, collapsed
  regions, text clipping, line wrapping (early breaks, Korean words split mid-word, narrowed text), tap targets, focus traps, fully obscured keyboard focus, desktop hover feedback, layout shift, broken media,
  image alternative text, accessible names (computed by Chrome through CDP) and visible label in
  name (WCAG 2.5.3), skip links, data-table conventions, standard-widget contracts,
  button craft (variant sprawl, duplicate actions, glyph icons, label padding), hover state
  (layout shift, contrast, tooltips), decorative shadow and motion, near-miss edge alignment,
  forced-colors and prefers-contrast themes (vanished focus rings and icons), WCAG text-spacing
  overrides, and more — then a judgment layer covers composition, hierarchy, data-state
  feedback, copy, and brand coherence. Detect-first-then-judge; severity is
  computed from thresholds, not taste. The audit runs via MCP, a zero-dependency
  Chrome/CDP runner (`scripts/audit-chrome.mjs`), or Playwright; both batch runners
  use real Tab/Shift+Tab and pointer input plus structured interaction-state setup. Defect fixtures
  live under `tests/`.
- [`skills/dom-picker/`](skills/dom-picker/) — turn a UI issue the user
  points at in a **running** web app into a minimal source edit whose rendered
  result is verified on the same element. Its zero-dependency Chromium driver
  runs the transient picker in a named isolated world and closed Shadow DOM,
  persists trusted user requests with screenshots, and survives reloads. Rich DOM,
  accessibility, layout, matched-CSS, and React evidence feeds a deterministic
  source locator; only high-confidence safe edits are applied, and completion
  requires target reacquisition plus observable assertions. See the
  [DOM Picker v2 guide](skills/dom-picker/README.md).
- [`skills/worktree-cycle/`](skills/worktree-cycle/) — the git worktree
  lifecycle as two guarded scripts: **start** branches from the **local**
  integration branch HEAD (by default the branch checked out in the main worktree,
  never the remote default) and asserts that base right
  after creation, so stale-base collisions surface at creation instead of at
  merge time; **finish** — run once the user approves landing — merges back the way
  the repository does (`--strategy squash|merge|ff`, or `git config
  worktree-cycle.strategy`; squash when unset) and removes the worktree and branch. In
  pull-request repositories `--strategy pr` merges nothing and cleans up only once the
  server-merged PR is in base.
  Every guard runs before anything is modified, a merge conflict restores the
  main worktree untouched, untracked files the merge would overwrite are stashed
  rather than deleted, and incomplete cleanup exits non-zero with the remedy that
  matches the actual leftover. The one leftover that is **not** treated as failure
  is Windows' own: a process whose current directory sits inside the worktree locks
  that directory for its lifetime, so git empties and deregisters the worktree but
  cannot delete the directory — measured to defeat both retry and rename during the
  run. That empty residue exits zero and is reclaimed by the next **start** under the
  same name, so it never retires a worktree name. Isolation extends past the branch:
  **start** also reserves a block of ten ports per worktree through a per-user registry
  (`~/.agents/worktree-cycle/ports.json`, moved once from the older `~/.cache/worktree-cycle/`),
  guarded by an OS lock and IPv4/IPv6 bind checks. The `.worktrees/` directory ignores itself
  (start writes a `.gitignore` holding `*` there), so no repository needs a `.gitignore` entry. Python 3.10+ is required for allocation.
  **start** also copies the gitignored files a `.worktreeinclude` names (the file Claude
  Code, Codex and worktrunk read) and runs `git config worktree-cycle.setup` in the new
  worktree with its path, base and port block. **finish** keeps a squashed branch's tip under
  `refs/worktree-cycle/backup/<branch>` and prints the restore command.
  **start** lists the other active worktrees and the area each one changes, and
  **finish** warns, without blocking, when the branch changes files another active
  worktree also changes (the same check plan-graph's `overlap` runs).
  Repository path and branch choose a preferred block; strict server binding still proves
  runtime ownership. The reservation is recorded in the worktree's git directory
  where it cannot dirty the tree and where git deletes it on removal — because branch
  isolation buys nothing while every worktree's dev server fights for :5173. Never pushes.
- [`skills/screen-map/`](skills/screen-map/README.md) — an agent-readable map of a web
  app: which screens exist and the concrete action that moves between any two. Two
  things write it (`.agents/screen-map/map.json`): `crawl` walks the app itself, and `record`
  **attaches to a browser somebody else is driving** — Playwright over CDP, dom-picker,
  a person — and files what they reach. Recording is how the screens behind a login or a
  form submit get mapped at all, since a crawl refuses to press them. Every entry carries
  the commit it was seen at, so a crawl and later recordings can share one file without
  old and new observations tangling. A node is a route
  template plus a deliberately lossy DOM signature, so `/items/1` and `/items/2`
  collapse into one screen while an open modal or dropdown stays its own. It is
  not a sitemap: it records what you click to move between screens, not a URL
  hierarchy. The action policy is **positive recognition** — an action runs only
  when a rule proves it safe,
  unrecognized ones need `--allow-mutating`, and destructive ones are never
  executed under any flag, though their edges are still recorded. Recording never
  dispatches input at all, and never closes a browser it did not open. Later sessions
  ask `route --to '/orders/:id'` and get an executable action sequence, a freshness
  verdict against the current commit, and whether the path was **walked and proved** or
  only **watched once**. It also says the two things a bare path leaves out: a step whose
  control has been seen to land on more than one screen is named rather than promised, and
  a target the map holds no safe way back from is called **one-way** before you walk in
  rather than after. What recording adds to that is the browser's own back button — the one
  screen change with no control behind it, caught by the tab's session-history index
  falling, because a back navigation to another document never reaches a listener inside
  the page it lands on. An app whose URL never moves is mapped too: on request the header's
  icon-only verbs split screens that share every landmark, a fixture query such as `?empty=1`
  can be kept in the route, and `route --to s7` names a screen by id. `route --all` hands back
  every screen with its path, which turns "screenshot every screen and state" into a loop
  instead of a hand-written navigation script.
- [`skills/step-back/`](skills/step-back/) — the two ways effort goes wrong, treated
  as one dial: shipping the first thing that worked, and still verifying something
  that was fine forty tool calls ago. The premise is that the judgment already
  exists — an agent asked mid-grind whether the work should be taking this long
  answers *no*, and is right — and what is missing is a moment when that judgment
  runs. So the skill fixes three **countable** tripwires (about to declare done; the
  same failure or check for the third time; one subgoal past 15 tool calls) and
  replaces the free question with an expensive one: not "was this the best?" but
  "what would I do differently on a rewrite?", and not "should I keep going?" but
  "what am I trying to learn, in one sentence?". Each checkpoint distinguishes missing
  requested work from optional improvements. Repeated firing changes the method when
  evidence has stopped advancing; only a real missing decision or authority goes to the
  user, not the count alone. Invoked by hand with a short reply ("go", "all done?", "is this
  the best?"), it carries that reply out after the recheck instead of ending on a report. Prompt only — no
  scripts, no hooks — and explicitly not permission to narrow the scope the user
  asked for.
- [`skills/shrink-test-input/`](skills/shrink-test-input/) — a sample file the user
  hands over to show a bug or ask for support is evidence, not test input. A test
  pinned to the whole file needs that file forever: a customer's file cannot be
  committed, a gitignored copy makes the test skip on every other machine and CI (a
  green that means nothing), and a few megabytes hide which three objects the test is
  about. So the skill writes the **feature list** first — what the test will observe,
  multiplicity included — pins the verdict on the original, and takes the lightest
  form that keeps every feature: data built in the test, a generator script, a
  reduced cut, and only for size-bound tests the original kept outside. Reduction runs
  against a predicate that includes the format's own reader, so it cannot drift into
  a parse-error path, and a **mutation check** removes each feature in turn to prove
  the test notices. How to cut a given format is each repository's knowledge, not the
  skill's: it looks for that recipe first and, when there is none, leaves one behind
  so the second sample is cheap. Regression corpora, performance inputs and golden
  snapshots stay out of scope. Prompt only.
- [`skills/html-doc/`](skills/html-doc/) — every document written for people to
  read or pass on (a feedback report, a setup guide, a design proposal, a comparison,
  a postmortem, release notes) comes out of one template instead of whatever HTML the
  agent improvises that day. The agent writes a short Markdown source and
  `scripts/build.py` (Python standard library only) turns it into **one
  self-contained HTML file**: styles, script, icons and images inlined, so it opens
  from a mail attachment, offline, and still works as a page, with sortable and
  filterable tables, tabs, step checklists, copy buttons, enlargeable images and, on
  request, per-section reader memos saved into a copy that goes back to the author.
  Diagrams are generated from short lists and chosen by the relationship they show:
  sequence, state transitions, hierarchy, dated timeline, 2×2 quadrant, cycle,
  route map of variants sharing one pipeline,
  layered architecture with routed edges, annotated screenshots, flows and merges.
  The build rejects what breaks self-containment (remote images, scripts, dangling
  `#` links) and warns on the habits that make shared documents worse: filler sections
  such as 개요 or 한계, sentence headings, two-digit years, em-dash run-ons, author-local
  paths. `scripts/render.mjs` then renders desktop, phone and dark tiles plus an A4 PDF
  through Chrome/CDP and fails on overflow, bad line breaks, broken images, any network
  request or console errors, and in the printed layout on a page that starts with a rule,
  a heading left at a page end or a short block split over pages, so the agent reads
  what the reader will see before handing over.
  Parallel parts (options, platforms, results) go into tabs inside the page, and long
  material read topic by topic can become page tabs whose bar stays on screen. The
  same source with `layout: slides` becomes an HTML slide deck (arrow keys, swipe,
  overview, speaker notes, full screen, one slide per PDF page), and the renderer fails
  on any slide whose content does not fit. Not for application UI, product mockups,
  PowerPoint files or editor formats.

## Install

Two channels ship the same skills. **Use one per skill** — a skill installed
through both is loaded twice in every Claude Code session. `install.sh` and
`uninstall.sh` read Claude Code's plugin registry and warn when they find the
other channel's copy of a skill they are about to touch.

| | Claude Code plugin | `install.sh` |
| --- | --- | --- |
| Harnesses | Claude Code, Codex 0.166+ | Claude Code, Codex, anything reading `~/.agents/skills/` |
| Installs into | `~/.claude/plugins/`, `~/.codex/plugins/` | `~/.agents/skills/` + per-harness links |
| Needs a checkout | no | yes (for `install.sh` itself) |
| Update | `/plugin update <name>`; Codex: `codex plugin marketplace upgrade 555cider-agent-skills` | `git pull` in `~/.agents/skills/<name>/` |

### Claude Code plugin

```
/plugin marketplace add 555cider/agent-skills
/plugin install screen-map@555cider-agent-skills     # one skill
/plugin install agent-skills@555cider-agent-skills   # all of them, one plugin
```

The marketplace lists every skill as its own plugin plus one `agent-skills`
bundle that carries all of them — install whichever you want, not both for the
same skill. The marketplace is named `555cider-agent-skills` rather than
`agent-skills` because Anthropic reserves the bare name for its own GitHub
organization; `claude plugin marketplace add` refuses it from anywhere else.

Nothing under `skills/` is arranged for plugins: each entry in
[`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json) points at
`./skills/<name>` and declares `"skills": ["."]`, because `SKILL.md` sits at
that directory's root. The bundle is the repository root itself, described by
[`.claude-plugin/plugin.json`](.claude-plugin/plugin.json), where `skills/` is
auto-loaded.

Codex 0.166+ installs plugins from this same marketplace into
`~/.codex/plugins/cache/`, so the plugin also works there (agent-memory's hooks
need a one-time trust in the Codex TUI). Codex reads `.codex-plugin/plugin.json`,
which points it at `hooks/hooks.codex.json`; Claude Code reads `hooks/hooks.json`. Other
harnesses use `install.sh` below.

### install.sh — every harness

Clone this monorepo just to get `install.sh` — the script installs each
selected skill into its own location (you can `rm -rf` this monorepo
afterwards if you only want to use skills, not edit them).

```bash
git clone https://github.com/555cider/agent-skills.git
cd agent-skills
./install.sh                       # every skill
./install.sh peer-review           # one specific skill
./install.sh peer-review step-back # multiple specific skills
./install.sh --local peer-review   # apply this checkout's local skill files
./install.sh --local agent-memory --shadow   # install + shared recall, keep native memory
./install.sh --local agent-memory --primary  # install + make Agent Memory primary
./install.sh --list                # print available skill names
```

The script wires each selected skill in two steps:

1. If `split/<skill-name>` is published, `git clone -b
   split/<skill-name> --single-branch <this-repo>` into
   `~/.agents/skills/<skill-name>/` — that directory is itself a small git
   repo whose history contains only commits that touched this skill. If the
   split branch is not published yet, the script syncs the local
   `skills/<skill-name>/` checkout instead. `~/.agents/skills/` is the
   [agentskills.io](https://agentskills.io/specification) runtime aggregation
   path; tool-neutral.
2. `~/.claude/skills/<skill-name>/`, `$CLAUDE_CONFIG_DIR/skills/<skill-name>/`
   (when that variable is set), `${CODEX_HOME:-~/.codex}/skills/<skill-name>/` →
   symlink (or NTFS junction on Windows) to `~/.agents/skills/<skill-name>/`.
   Each harness dir is auto-detected; missing ones are skipped, and a dir named
   by both variables is linked once.

Update a split-based install with:

```bash
cd ~/.agents/skills/<skill-name> && git pull
```

The harness links pick up the new content automatically. If a skill was
installed from a local fallback before its split branch existed, re-run
`./install.sh <skill-name>` from the monorepo checkout to refresh it.

For maintainer/dev testing, or when you want to force local files even if a
split branch exists, use local mode:

```bash
./install.sh --local               # copy every local skill into ~/.agents/skills
./install.sh --local ui-audit      # copy one local skill into ~/.agents/skills
```

Local mode does not read `origin` or clone `split/<skill-name>`. It
synchronizes the current checkout's `skills/<skill-name>/` into
`~/.agents/skills/<skill-name>/`: tracked files and untracked files that
`.gitignore` does not exclude (outside a git checkout, every file except
`__pycache__`, `.pytest_cache`, `node_modules` and `.venv`). Files the checkout
no longer has are removed; the target's `.git` (an installed split clone) and
`.venv` (agent-memory's private venv) are kept. Claude/Codex harness links
still point at `~/.agents/skills/<skill-name>/`.

For `agent-memory`, `--shadow` or `--primary` also performs the requested
Claude/Codex/OpenCode integration after installation. It installs the managed
`agent-memory` launcher under `~/.local/bin`, backs up changed harness configs,
creates a private Python venv for its pinned optional provider/vector
dependencies, and prints only the remaining hook-review/restart actions. These
mode flags are rejected unless `agent-memory` is among the selected skills.

See [`skills/agent-memory/README.md`](skills/agent-memory/README.md) for the
storage, trust, provider, and lifecycle contracts.

The `split/<skill-name>` branches are produced by
[`.github/workflows/split.yml`](.github/workflows/split.yml) on every push
to `main` that touches `skills/`, using `git subtree split`. A push splits the
skills it changed plus any whose split branch does not match `skills/<name>`
(an earlier failed run); a manual run or a force-push splits every skill.
Maintainers edit only `main` in this monorepo — the split branches are derived
artifacts and must never be committed to directly. The same workflow runs on
pull requests too: the validators (skill packages, evals, plugin manifests and
plugin hooks files) and the remaining skills' `tests/run.sh` on Ubuntu, plus
`tests/install.sh` and the worktree-cycle, step-back, shrink-test-input, html-doc,
peer-review and agent-memory suites on Ubuntu, macOS (`/bin/bash` 3.2) and
Windows (Git Bash).
Only the split job has write access, and a pull request run can never cancel a
split of `main`.

The script is idempotent — safe to re-run after pulling new skills into
the monorepo. If `~/.agents/skills/<name>/` is already a clone, it's
left alone (run `git pull` there yourself). If the split branch is still
unpublished, it syncs or refreshes the local checkout. Other mismatched
directories or links are reported as warnings and left untouched; remove
them manually if you want the script to manage them. A plain directory is
only refreshed by the default fallback when it already looks like the same
local skill (`SKILL.md` declares the matching `name:`).

**Linking mechanism — POSIX vs Windows.** On macOS and Linux, the script uses
POSIX symlinks (`ln -s`). On Windows + Git Bash / MSYS2 / Cygwin, it uses
NTFS directory junctions (`mklink /J`) instead — junctions behave like a
directory symlink for read access and, unlike `ln -s`, do **not** require
admin rights or Developer Mode. The default `ln -s` on Windows silently
copies the directory contents when those privileges are missing, leaving
the install out of sync; junctions sidestep that. Junctions are local-NTFS
only, so installs from a UNC share or non-NTFS volume will fail with a
clear error rather than silently degrading to a copy.

## Uninstall

```bash
./uninstall.sh <name>                  # remove one skill
./uninstall.sh peer-review step-back   # remove several
./uninstall.sh --all                   # remove every skill declared by this repo
./uninstall.sh --list                  # print this monorepo's skill names
```

For each skill, this removes:

- `~/.claude/skills/<name>` (harness link, if present)
- `$CLAUDE_CONFIG_DIR/skills/<name>` (harness link, if the variable is set and
  the link is present)
- `${CODEX_HOME:-~/.codex}/skills/<name>` (harness link, if present)
- `~/.agents/skills/<name>/` (the installed skill directory, if present)
- for `agent-memory` only: the hooks `--shadow`/`--primary` wrote into
  the Claude `settings.json` and Codex `hooks.json` (under `$CLAUDE_CONFIG_DIR` and
  `$CODEX_HOME` when set, else `~/.claude` and `~/.codex`) and the OpenCode plugin,
  removed first by the skill's own `integrate --mode off`, one harness at a time
  and only where its file carries an agent-memory entry; then the managed
  `~/.local/bin/agent-memory` launcher. If the hooks cannot be removed the skill
  is kept, so the hooks never point at a deleted skill. The memory store
  (`~/.agents/memory/`) and any setting `--primary` turned off, such as
  Claude's `autoMemoryEnabled`, are left as they are.

It does not touch `~/.claude/plugins/`. A skill installed through the plugin
channel is removed with `claude plugin uninstall <name>@555cider-agent-skills`;
`uninstall.sh` reports that copy when it finds one instead of silently leaving
half the skill installed.

Idempotent — re-running is safe; already-absent paths are reported and
skipped. Harness links are removed whether they are POSIX symlinks or NTFS
junctions; a real directory at a harness path is not this tool's and is
skipped with a warning. A `~/.agents/skills/<name>/` git clone with local
changes, unpushed commits, or no upstream is refused rather than deleted.
Re-installing later just re-runs `./install.sh <name>`; the install will clone
`split/<name>` when available or sync the local checkout while the split branch
is still unpublished.

## Adding a new skill (maintainers)

1. Create `skills/<new-skill>/SKILL.md` with the
   [agentskills.io](https://agentskills.io/specification) frontmatter, and copy
   the root `.gitattributes` into `skills/<new-skill>/`. `git subtree split`
   publishes only the skill directory, so the root copy never reaches
   `split/<new-skill>` — without one inside the skill, a Windows clone with
   `core.autocrlf=true` checks it out as CRLF and its scripts break under any
   shell stricter than Git Bash. `tests/validate-skill-evals.py` fails the build
   if the copy is missing or has drifted from the root rules.
2. Add the skill to [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json)
   as its own entry — `"source": "./skills/<new-skill>"`, `"skills": ["."]`,
   a semver `version`, and a one-line description. The bundle plugin picks the
   skill up on its own (it serves the repository root), but the individual
   plugin does not exist until the entry does. Bump that `version` when the
   skill's behavior changes, in the same commit, and bump the bundle's
   `.claude-plugin/plugin.json` with it, and the matching `.codex-plugin/plugin.json`
   where one exists. It is what `claude plugin list` shows and
   what `claude plugin tag` releases against, and an installed copy is not
   refreshed until the version changes: a commit without a bump never reaches
   installs.
   `tests/validate-plugin-manifests.py` fails the build if the manifest and
   `skills/` disagree, so a skill cannot be published half-registered. CI also
   runs it with `--base` (the pull request's base, or the commit before a push)
   and fails when a skill's shipped files changed in that range without its
   version and the bundle's rising. Changes only to the skill's `tests/`,
   `evals/` or top-level `README.md` need no bump.
3. Commit and push to `main`.
4. [`.github/workflows/split.yml`](.github/workflows/split.yml) runs
   `git subtree split --prefix=skills/<new-skill>` and force-pushes the
   result to `split/<new-skill>`. This takes ~30 s.
5. Users get the skill via `./install.sh <new-skill>`, or via
   `/plugin install <new-skill>@555cider-agent-skills` once `main` carries the
   marketplace entry. Before the split branch exists, maintainers can run the
   install command from the monorepo checkout and install the local copy.

Before pushing a manifest change, check it the way a user's client will:

```bash
claude plugin validate .claude-plugin/marketplace.json --strict
claude plugin validate .claude-plugin/plugin.json --strict
python3 tests/validate-plugin-manifests.py --base origin/main
```

The split branches are derived artifacts. Never commit to them
directly — your work will be overwritten on the next `main` push.

## Why this layout

- **Single source of truth for maintainers:** all skills live in one
  monorepo. Cross-cutting changes (frontmatter conventions, shared
  scripts, lint rules) land in one PR.
- **Per-skill independence for users:** once a split branch is published,
  each user's `~/.agents/skills/<name>/` is its own git clone with that
  skill's history only — small, no monorepo overhead, and `git pull` updates
  just that one skill. Before publication, maintainers can install the local
  synced directory from the monorepo checkout.
- **Tool-neutral:** `~/.agents/skills/` is the converging convention; any
  agent that reads it finds the skill without per-tool config.
- **Two distribution surfaces, one source:** the Claude Code plugin channel is
  where Claude Code users expect to find things, and it needs no checkout; but
  it reaches only harnesses with a plugin system (Claude Code, Codex 0.166+).
  `~/.agents/skills/` reaches every harness. Both
  serve the same `skills/<name>/` directories, and neither one required
  rearranging them — the plugin manifests live entirely at the repository root,
  so `git subtree split` and `install.sh` never see them.
- **No symlink chains:** harness dirs link directly to
  `~/.agents/skills/<name>/`. One hop, no intermediate.
