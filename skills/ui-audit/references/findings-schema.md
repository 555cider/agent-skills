# UI Audit v2 — configuration and output contract

`audit-chrome.mjs` is the canonical runner. It aggregates one `window.__uiAudit()` report per rendered matrix cell into three JSON documents. Schema v2 is intentionally not compatible with the former flat `findings.json` array.

## Runner configuration

```jsonc
{
  "routes": ["/"],
  "viewports": [{ "name": "desktop", "width": 1280, "height": 900, "isMobile": false, "dpr": 1 }],
  "themes": ["light", "dark", "forced-colors"],
  "states": ["default", "empty", "error", "loading"],
  "adaptations": ["zoom-200", "reflow-320", "text-spacing"],
  "workers": 2,
  "scrollPositions": ["top", "bottom"],
  "settleMs": 400,
  "waitForSelector": null,
  "headed": false,
  "disableGpu": true,
  "chromeArgs": [],
  "themeInitScripts": { "app-dark": "document.documentElement.dataset.theme='dark'" },
  "initScripts": ["localStorage.setItem('onboarding-complete', '1')"],
  "apiMockPattern": "**/api/**",
  "stateMocks": {
    "empty": [{ "pattern": "**/api/items", "method": "GET", "minMatches": 1, "status": 200, "contentType": "application/json", "body": [] }],
    "loading": [{ "pattern": "**/api/items", "method": "GET", "hold": true }]
  },
  "stateSetups": {
    "dialog-open": {
      "actions": [{ "type": "click", "selector": "#open" }],
      "expect": [{ "selector": "[role=dialog]", "state": "visible" }]
    }
  },
  "keyboardProbe": { "maxSteps": 120, "settleMs": 0 },
  "hoverProbe": { "maxTargets": 80, "settleMs": 0, "maxWaitMs": 250, "denseGapPx": 12 },
  "sourceProbe": { "maxPerRule": 10, "root": "." },
  "baseline": [{ "rule": "effectiveContrast", "selector": "#known" }],
  "auditConfig": {
    "contrast": { "normal": 4.5, "large": 3.0, "nonText": 3.0, "colorCue": 3.0 },
    "polish": { "bodyTextMinChars": 40, "bodyTextMinLines": 3, "bodyLineHeight": 1.5 },
    "copy": { "buttonMaxChars": 25, "badgeMaxChars": 20, "badgeSlotMinDistinct": 8, "badgeSlotDistinctRatio": 0.8, "speechLevelMinEach": 2, "koButtonNounStyle": false, "koButtonAllow": [] },
    "whitelist": [".third-party"],
    "maxFindingsPerRule": 60,
    "maxPolish": 15
  }
}
```

`routes`, `viewports`, `themes`, `states`, and `scrollPositions` are required non-empty arrays after defaults and CLI overrides are merged. Routes, themes, and states contain non-empty strings; viewport dimensions and DPR are positive; `isMobile` is boolean; scroll positions are `top`, `mid`, or `bottom`. Built-in themes use media emulation:

| Theme | Emulated media |
|---|---|
| `light` | `prefers-color-scheme: light` |
| `dark` | `prefers-color-scheme: dark` |
| `forced-colors` | `forced-colors: active`, `prefers-contrast: more`, `prefers-color-scheme: dark` (the dark system palette of Windows contrast themes) |
| `more-contrast` | `prefers-contrast: more`, `prefers-color-scheme: light` |

All features of a theme go in one `Emulation.setEmulatedMedia` call; a second call replaces the whole set, so the reduced-motion probe re-sends the theme's features with `prefers-reduced-motion: reduce` and restores them afterwards. A `forced-colors` or `more-contrast` cell records the features in `themeMedia` and is an error when `matchMedia` does not report them after load. Every custom theme requires a non-empty `themeInitScripts.<theme>` script.

`adaptations` takes `zoom-200`, `reflow-320`, and `text-spacing`. `text-spacing` injects the WCAG 1.4.12 override before the app's own code: `line-height: 1.5`, `letter-spacing: 0.12em`, `word-spacing: 0.16em` on every element and pseudo-element, and `margin-bottom: 2em` on paragraphs, all `!important`. After load the runner reads the first `p` (else `body`) and records `textSpacing: { status: "applied", … , measuredOn }`. An author `!important` declaration with a more specific selector (`.mb-0`, `.lh-1`) still beats the injected one; the values it changed on that element (more than 0.01em off) go to `textSpacing.overridden` and the cell stays checked. The cell is an error only when the injected style is missing after load or is gone before measurement. Polish signals are not emitted in `text-spacing` cells, where the injected spacing itself moves rhythm and alignment; they are counted in `suppressed.adaptation` and `byRule`. Configuration errors — including every `stateSetups` entry, `keyboardProbe`, `hoverProbe`, `sourceProbe`, and `initScripts` — exit 2 before Chrome launches.

A route is a path, query, or fragment joined to the base URL (`/settings`, `?demo`, `#/list`); a bare `settings` is joined as `/settings`, and a route with a scheme is refused. Git Bash rewrites a `/`-prefixed `--routes` argument into a path under its install root (`C:/Program Files/Git/settings`); the runner strips that root back off and refuses any other drive-letter shape with a `MSYS_NO_PATHCONV=1` hint.

`isMobile: true` cells are touch-emulated, so the page answers `(hover: none)` and `(pointer: coarse)` with touch points as a phone does; device metrics stay `mobile: false` so `innerHeight` is the configured height. Mobile cells skip the `zoom-200`/`reflow-320` adaptations and the hover probe; `text-spacing` runs on every viewport.

`initScripts` (a string or an array of strings) run on every new document before the app's own code, in every cell. Use them to suppress a gate unrelated to the screen under review — an onboarding tour, a cookie banner, a "what's new" modal — whose backdrop would otherwise catch every `stateSetups` click.

`stateMocks.<state>` must be a non-empty array when declared. Every item has a `pattern` and exactly one of `body` or `hold: true`; `method` defaults to `any`, `minMatches` defaults to `1`, `status` defaults to 200, and `contentType` defaults to `application/json`. Methods are case-normalized HTTP tokens; `minMatches` is an integer of at least 1. Non-string bodies are JSON encoded. Empty/error/loading fallback mocks use `apiMockPattern` when no explicit rule exists.

Configured or fallback mocks count as coverage only when CDP Fetch actually intercepts the declared request. Every explicit rule must independently reach its URL pattern, method, and minimum match count, including rules declared for `default`; one matching rule cannot make unmatched siblings green. Inspect `coverage.matrix[].stateMock.rules[]` for per-rule `matches`, `held`, and `status`. A structured setup proves a custom interaction state only when no incomplete explicit mock contract remains; when both are configured, both must succeed.

## State setup and proof

How to reach and prove each configured state. `SKILL.md` keeps only the summary.

A whole-screen matrix with forced data and interaction states:

```jsonc
{
  "routes": ["/", "/settings"],
  "viewports": [
    { "name": "mobile", "width": 390, "height": 844, "isMobile": true, "dpr": 3 },
    { "name": "desktop", "width": 1280, "height": 900, "isMobile": false, "dpr": 1 }
  ],
  "themes": ["light", "dark"],
  "states": ["default", "empty", "error", "loading"],
  "adaptations": ["zoom-200", "reflow-320"],
  "workers": 2,
  "stateMocks": {
    "empty": [{ "pattern": "**/api/items", "method": "GET", "minMatches": 1, "body": [] }],
    "error": [{ "pattern": "**/api/items", "method": "GET", "status": 500, "body": { "error": "forced" } }],
    "loading": [{ "pattern": "**/api/items", "method": "GET", "hold": true }]
  },
  "stateSetups": {
    "dialog-open": {
      "actions": [{ "type": "click", "selector": "#open-dialog" }],
      "expect": [{ "selector": "[role=dialog][aria-modal=true]", "state": "visible" }]
    }
  }
}
```



Structured actions support `click`, `fill`, `press`, `hover`, `check`, `selectOption`, and `upload`; every action selector must match exactly one element. `press` focuses the selector and sends a trusted key: `Enter`, `Space` (or `" "`), `Tab`, `Escape`, arrows, `Home`, `End`, or one character, optionally with `Shift+`, `Alt+`, `Control+`/`Ctrl+`, `Meta+`. Enter, Space, and characters run the browser default action (activate, submit, toggle, type). Use `themeInitScripts` for class/data-attribute themes.

For local authenticated routes, a fresh browser context starts signed out in every cell. If the app exposes a local demo login, set each route to its login URL with `returnTo` pointing at the target, use `stateSetups.default.actions` to click the login control, and assert a selector unique to the destination page. `waitForSelector` must name an element visible before the setup runs (usually the login control). Confirm the screenshot shows the destination; the report's `route` still names the initial login URL.

`upload` reaches a screen that sits behind a file picker. Its `selector` names the **trigger the user presses**, not the file input — a page commonly creates an `<input type=file>`, clicks it, and removes it again, so the input is never a stable single-match visible selector. The runner intercepts the chooser the press opens and feeds it `files` (paths, resolved against the working directory; a missing path fails the setup instead of timing out).

```jsonc
"import-dialog": {
  "timeoutMs": 45000,
  "actions": [
    { "type": "click", "selector": "#file-menu" },
    { "type": "upload", "selector": "[data-testid='import-csv']", "files": ["fixtures/orders-500.csv"] }
  ],
  "expect": [{ "selector": "[role=dialog]", "state": "visible" }]
}
```

`timeoutMs` (default 5000) covers each action's target wait and every `expect`. Raise it when the state sits behind work that takes much longer than a paint — a parsed upload, a recognition pass, a scene load. The default is right for a click that opens a menu and wrong for those, and an unreachable state is reported as unverified coverage, so leaving it silently shrinks the matrix.

A populated fixture proves only that data reached the DOM. It does not prove a decision or action state that sits below the fold in an independently scrolling pane. Document `top`/`bottom` positions scroll the document, not nested scroll containers. For those surfaces:

- drive the real primary product action through `stateSetups`;
- require a visible post-action expectation inside the target state;
- inspect the post-action screenshots as well as setup proof; and
- leave the cell unverified when no deterministic product action can reach the state instead of using arbitrary page JavaScript or DOM presence as proof.

Data presence also does not prove data density. For variable-length fields, lists, tables, and server messages, include a credible high-density fixture derived from the current API or domain contract: representative maximum item counts, longest supported localized strings, and meaningful null or mixed values. A short one-item fixture cannot verify wrapping, prioritization, disclosure, or action reachability for a dense state. Treat interaction reachability and content density as separate matrix requirements; prove both when the surface has both risks.

Before counting a `bottom` screenshot as below-the-fold evidence, identify the actual scroll container. The runner's `scrollPositions` move `window`; an app can instead scroll a `main` or panel while the window stays at zero. If the requested content is inside such a container, scroll it in a real browser, confirm its `scrollTop` increased, and capture the target in view. A repeated top image is not bottom coverage. Keep the runner's measured cells and this manual scroller check distinct in the report.

The final response also does not prove asynchronous mutation feedback. For an in-scope control that writes remotely or can remain pending beyond the next paint, audit the transition as separate states:

- use `stateMocks` with `hold: true` on the exact mutation request and drive the real control through `stateSetups`;
- require immediate visible progress text plus a disabled, inert, or otherwise proven single-flight control state, using selectors such as `[disabled][aria-busy="true"]` and `[role="status"]`;
- inspect the held-request screenshot instead of treating a later rerender or success toast as pending-state proof;
- exercise success and retryable error recovery separately; and
- add a functional interaction test for request count when repeated activation could duplicate work, because the visual audit does not replace idempotency or submission tests.

Leave the pending cell unverified when the mutation cannot be held deterministically or the expected busy state does not appear.

## In-page report

```jsonc
{
  "meta": {
    "url": "http://localhost:3000/",
    "route": "/", "theme": "dark", "state": "default",
    "viewport": { "w": 390, "h": 844, "dpr": 3 },
    "isMobile": true, "scrollY": 0, "ts": null
  },
  "coverage": {
    "rulesExpected": ["effectiveContrast", "targetSizeMinimum"],
    "rulesRun": ["effectiveContrast", "targetSizeMinimum"],
    "rulesSkipped": [],
    "elementsScanned": 142,
    "counts": { "Fail": 1, "Risk": 0, "Polish": 0 },
    "advisoryCounts": { "required": 0, "optional": 2 },
    "suppressed": {
      "whitelist": 0, "baseline": 1, "perRuleCap": 0, "advisoryCap": 4,
      "byRule": { "designSystemDrift": 4 }
    }
  },
  "findings": [],
  "advisories": []
}
```

The first scroll position runs all rules. Later positions run only `phase: viewport` rules, currently the scroll-dependent sticky/occlusion checks. `rulesExpected` is the applicable rule manifest for that invocation. Every report must provide array-valued `rulesExpected`, `rulesRun`, and `rulesSkipped`; the expected manifest must be non-empty. The runner validates every invocation independently before aggregating it into a cell, so a rule reported at the top cannot mask its omission from a later viewport report. Whitelist and baseline suppression happen before per-rule and advisory caps. A `selector` names exactly one element: `#id` when no other element has that id, otherwise `tag.class:nth-of-type(n)` steps joined by ` > ` up to such an id or six steps, run on to the root when six steps still match another element. The keyboard and hover probes use the same shape, so a baseline entry covers one copy of a repeated component, and a whitelist entry suppresses a finding whose own element sits inside a match. A baseline entry matches a finding with the same `rule` when its `selector` is the same string or names, in the page, exactly the finding's element, so entries in an older shape (`button#save`, a full path) keep working; an invalid selector or one that names several elements matches only as the same string. `maxPolish` keeps optional advisories round-robin by rule, rarest rule first, so when more rules fire than the cap holds, the rules repeating most lose their tail and each rule with a single signal keeps it; the rest are counted in `suppressed.advisoryCap` and `byRule`.

## Signal shape

```jsonc
{
  "rule": "targetSizeMinimum",
  "severity": "Fail",
  "confidence": "auto-measured",
  "category": "accessibility",
  "standard": "WCAG 2.5.8",
  "selector": "#compact",
  "message": "Pointer target 20×20px is below 24px and its spacing exception fails.",
  "measured": { "w": 20, "h": 20, "nearestGapPx": -2, "nearestSelector": "#peer" },
  "threshold": { "min": 24, "spacingCircleDiameter": 24 },
  "rect": { "x": 16, "y": 120, "w": 20, "h": 20 },
  "suggestedFix": "Increase the hit area or provide enough separation.",
  "scroll": "top",
  "cell": { "route": "/", "viewport": "desktop", "theme": "light", "state": "default", "adaptation": "none" },
  "cells": [],
  "instances": 1
}
```

### `source` candidates

A finding from `audit-chrome.mjs` whose rule names a CSS property to fix carries `source`: for each mapped property, the declaration that won the cascade on the measured element, read with CDP `CSS.getMatchedStylesForNode` after the probes, before Escape.

```jsonc
"source": [
  { "property": "color", "value": "var(--faint)", "ruleSelector": ".hint", "origin": "stylesheet",
    "url": "http://localhost:5173/src/styles/form.css", "path": "src/styles/form.css", "line": 41, "column": 3,
    "token": { "property": "--faint", "value": "#c8c8c8", "ruleSelector": ":root", "origin": "stylesheet",
      "url": "http://localhost:5173/src/styles/tokens.css", "path": "src/styles/tokens.css", "line": 2, "column": 3 } },
  { "property": "background", "value": "#fff", "ruleSelector": "body", "origin": "stylesheet",
    "url": "http://localhost:5173/src/styles/base.css", "path": "src/styles/base.css", "line": 8, "column": 3, "element": "ancestor" }
]
```

A candidate is where to start looking, not proof of the fix: confirm the declaration in the code before editing it. A shared rule, a utility class, a preprocessor or a CSS-in-JS source can make the right edit sit elsewhere.

- `property`/`value`: the declaration as written (a shorthand such as `background` or `outline` counts for its longhand); `important: true` when it won as `!important`.
- `origin`: `stylesheet` (a `<link>` or `@import` file; `line`/`column` are 1-based in that file), `style-element` (a `<style>`: in the HTML document when the parser created it, in the file named by Vite's `data-vite-dev-id` when Vite injected it, without a line otherwise), `inline-style` (a `style` attribute; `url` is the document, no line), or `constructed` (a constructed stylesheet from CSS-in-JS; no url or line).
- `path`: the repository file the URL maps to, by dom-picker's rule (`/@fs/`, `webpack://`, query and hash stripped; an absolute path inside the root exactly, else the one listed file whose path meets the URL path's end on a `/` boundary, else a unique basename; two candidates leave no `path`) over `git ls-files` in `sourceProbe.root` (default: the working directory). Absent when nothing matches. `sourceMapURL` is copied when the stylesheet has one: the line is then in generated CSS.
- `element: "ancestor"`: the declaration sits on an ancestor (an inherited `color`, or the element that paints the background behind text). `node`: the selector looked up when it is not the finding's own (the widest `horizontalOverflow` offender, the `ancestorCollapse` break point).
- `token`: when the value uses `var(--x)`, the declaration of `--x` that reaches the element (one level).

No author declaration (a user-agent default or an initial value) leaves the property out, so `source: []` means looked up and nothing found. No `source` field means not looked up: the rule has no mapped property, the rule passed `sourceProbe.maxPerRule` in that cell, or the report came from another runner. Reports from `audit.js` injected through chrome-devtools MCP or Playwright `page.evaluate` never have `source`; there, chrome-devtools-mcp `get_css_styles` or dom-picker's `collectMatchedStyles` give the same lead for one element.

Mapped rules (the table lives in `scripts/source-locations.mjs`):

| Rule | Properties |
|---|---|
| `effectiveContrast`, `hoverStateContrast` | `color`, background of the painting element (`hoverStateContrast` under a real pointer hover on its control) |
| `placeholderContrast` | `::placeholder` `color`, background |
| `nonTextContrast` | `border-color`, `background-color`, `color` |
| `inlineLinkAffordance` | `color`, `text-decoration-line` |
| `horizontalOverflow` | `width`, `min-width`, `white-space` of the widest offender |
| `ancestorCollapse` | `height`, `max-height`, `flex`, `overflow` of the break point |
| `textClip` | `width`, `max-width`, `height`, `max-height`, `overflow`, `white-space` |
| `targetSizeMinimum` | `width`, `height`, `min-width`, `min-height`, `padding` |
| `brokenOrDistortedMedia` | `width`, `height`, `object-fit`, `aspect-ratio` |
| `focusIndicatorMissing`, `focusIndicatorContrast` | `outline`, `outline-color`, `border-color`, `box-shadow` under forced `:focus`/`:focus-visible` |
| `reducedMotionIgnored` | `animation` |

Only the findings channel (Fail and measured Risk) is looked up, the first `sourceProbe.maxPerRule` distinct selectors per rule in each cell (default 10, `0` turns lookups off); repeats of a selector share one lookup, and nodes and matched styles are cached per cell. Cascade layers and user-agent `!important` are not modelled.

Advisories use the same evidence shape and add `review`:

- `required`: uncertain Risk that must be visually resolved or baselined.
- `optional`: Polish heuristic that does not affect the exit code.

`confidence` values are `auto-measured`, `needs-visual`, and `visual-judgment`. `needs-visual` and non-Polish `visual-judgment` signals are required advisories; Polish signals are optional advisories.

Rule identifiers are extensible within schema v2. Adding a detector changes
`coverage.rulesRun` and may add signals without changing the document shape or
schema version.

## `findings.json`

```json
{
  "schemaVersion": 2,
  "findings": [],
  "totals": { "Fail": 0, "Risk": 0, "Polish": 0 }
}
```

Only high-confidence measured signals appear here. `Polish` remains in the totals shape for stable consumers but normally stays zero because Polish signals belong to advisories.

## `advisories.json`

```json
{
  "schemaVersion": 2,
  "advisories": [],
  "totals": { "required": 0, "optional": 0 }
}
```

## `screens/`

Unless `--no-screenshots` is passed, each cell writes `screens/<route>_<viewport>_<theme>_<state>_<adaptation>_<top|bottom>.png` (viewport frames at those scroll positions) and, for `adaptation: none`, `..._none_full.png`: the whole page from a content-size clip, taken after the pointer and keyboard probes and before Escape, cut at 16384 device px per side (16384 / `dpr` CSS px). `coverage.matrix[].fullPageScreenshot` records `captured` with the clip size and `cut`, or `error`; a failed capture does not fail the cell. Screenshots are evidence for judgment, never the source of truth. At the start of a run the runner deletes the PNGs in `screens/` that match its own naming, so no image from an earlier matrix survives; other files stay.

## `coverage.json`

```jsonc
{
  "schemaVersion": 2,
  "base_url": "http://localhost:3000",
  "generated_at": "2026-07-20T00:00:00.000Z",
  "runner": { "name": "audit-chrome", "version": 2, "workers": 2, "durationMs": 4120,
    "chrome": { "headed": false, "disableGpu": true, "args": ["--headless=new", "--disable-gpu"] } },
  "matrix": [{
    "index": 0,
    "route": "/", "viewport": "desktop", "theme": "light", "state": "empty", "adaptation": "reflow-320",
    "themeDriver": "media", "stateDriver": "configured-mock", "interceptions": 1,
    "stateMock": {
      "configured": true, "explicit": true, "fallback": false,
      "driver": "configured-mock", "status": "checked",
      "rules": [{
        "pattern": "**/api/items", "method": "GET", "minMatches": 1,
        "matches": 1, "held": 0, "status": "checked"
      }]
    },
    "setupDriver": "none",
    "stateSetup": { "status": "not-configured", "actions": 0, "assertions": 0 },
    "keyboardProbe": { "status": "checked", "expected": 8, "visited": 8, "maxSteps": 120 },
    "hoverProbe": { "status": "not-applicable", "expected": 0, "checked": 0, "missing": 0 },
    "reducedMotionProbe": { "status": "checked", "running": 2, "reported": 1 },
    "escapeProbe": { "status": "checked", "dialogs": 1, "modalSelector": "#confirm", "probed": 1, "closed": 1 },
    "scriptErrors": { "status": "checked", "uncaught": 0, "reported": 0 },
    "accessibleNames": { "status": "checked", "driver": "cdp-accessibility", "elements": 42, "named": 40, "unnamed": 1, "ignored": 1, "ms": 12 },
    "sourceProbe": { "status": "checked", "looked": 3, "located": 3, "overCap": 0, "maxPerRule": 10, "calls": 24, "pathRoot": "/work/app" },
    "rulesExpected": ["effectiveContrast", "stickyOverlapContent"],
    "rulesRun": ["effectiveContrast", "stickyOverlapContent"],
    "ruleCoverage": [{
      "scroll": "top", "phase": "all", "status": "checked",
      "rulesExpected": ["effectiveContrast", "stickyOverlapContent"],
      "rulesRun": ["effectiveContrast", "stickyOverlapContent"],
      "rulesMissing": [], "rulesSkipped": []
    }, {
      "scroll": "bottom", "phase": "viewport", "status": "checked",
      "rulesExpected": ["stickyOverlapContent"],
      "rulesRun": ["stickyOverlapContent"],
      "rulesMissing": [], "rulesSkipped": []
    }],
    "suppressed": { "whitelist": 0, "baseline": 0, "perRuleCap": 0, "advisoryCap": 0, "adaptation": 0, "byRule": {} },
    "counts": { "Fail": 0, "Risk": 0, "Polish": 0 },
    "advisoryTotals": { "required": 0, "optional": 0 },
    "timings": { "navigationMs": 800, "stateSetupMs": 0, "detectMs": 80, "keyboardMs": 300, "pointerMs": 0, "motionMs": 90, "escapeMs": 10, "screenshotMs": 20, "totalMs": 1250, "sourceMs": 30 },
    "status": "checked"
  }],
  "totals": { "Fail": 0, "Risk": 0, "Polish": 0 },
  "advisoryTotals": { "required": 0, "optional": 0 }
}
```

Cells are sorted by configuration index even when workers run concurrently. Fresh browser contexts isolate cookies, local storage, cache, and service workers.

`runner.chrome` records the rendering path the numbers came from. By default the run is pinned to Chrome's software rasterizer (`--headless=new --disable-gpu`) so a threshold measured on one machine means the same thing on another and in CI, where there is no GPU at all. `disableGpu: false` hands the page back to the real driver, `headed: true` opens a visible window — the fastest way to see why a cell times out waiting for a condition — and `chromeArgs` appends further flags; `UI_AUDIT_DISABLE_GPU=0`, `UI_AUDIT_HEADED=1`, and `UI_AUDIT_CHROME_ARGS` are the environment equivalents. The debugging port, throwaway profile, and sandbox are not configurable: they are how the runner reaches Chrome, not how the page is painted.

`ruleCoverage[]` preserves the manifest proof for each `window.__uiAudit()` invocation in configured scroll order. Each entry records `scroll`, `phase`, `rulesExpected`, `rulesRun`, `rulesMissing`, `rulesSkipped`, and `checked | error`; error entries also include `error`. Missing/non-array manifest fields, an empty expected manifest, skipped rules, or expected rules absent from that report's run list are errors. The cell-level `rulesExpected`, `rulesRun`, `rulesMissing`, and `rulesSkipped` fields remain aggregate compatibility evidence, not the completeness decision. Any error entry makes the cell an error even when the cell-level unions look complete.

`escapeProbe` records the trusted-Escape contract for the topmost modal in the cell: `checked` with `closed: 1` when the dialog dismissed, `checked` with `closed: 0` alongside a `modalEscapeUnhandled` Fail when it did not, and `not-applicable` when no modal was open or the dialog carried a non-empty `data-ui-audit-escape-exempt` reason. The probe is destructive — it closes dialogs — so the runner fires it last in the cell and reads no further evidence from the DOM afterwards. Any other status makes the cell an error.

`hoverProbe` covers `missingHoverFeedback` and the hover-state rules (`hoverLayoutShift`, `hoverStateContrast`, `iconButtonNoTooltip`, `tooltipVerbose`); it adds `tooltipWait` when the per-target tooltip wait was shortened after three icon buttons showed none, and `covered`/`coveredTargets` (first five, with the covering element) for controls skipped because another layer covered every reachable point; half or more covered makes it `incomplete`. `tooltipUnchecked` counts icon buttons left unchecked after the cell's 15s tooltip budget, which also makes it `incomplete`. `reducedMotionProbe` counts long or endless animations still running under emulated `prefers-reduced-motion: reduce` (`running`) and how many elements were reported (`reported`); it runs in every `adaptation: none` cell, after screenshots and before Escape, waits up to 1s after restoring the preference for entry animations it restarted, and an error status makes the cell an error. `scriptErrors` counts uncaught exceptions and promise rejections from load to the end of the cell (`uncaught`) and the distinct messages reported as `scriptError` (`reported`). These runner rules are not part of `rulesExpected`/`rulesRun`; their probe objects are the coverage proof. `sourceProbe` records the `source` lookups: findings looked up (`looked`), those with at least one candidate (`located`), distinct selectors past the cap (`overCap`), CDP calls, and `pathRoot` (null when `git ls-files` failed there, so no `path`); `errors`/`firstError` count lookups that failed. It is evidence only: `not-applicable` (nothing mapped, or the cap is 0) or `error` never changes the cell status.

`accessibleNames` records the Chrome-computed names collected before the first rule pass (see "Accessible names" in `audit-rules.md`): `elements` listed, `named` with a non-empty name, `unnamed` with an empty one, `ignored` outside the accessibility tree (they fall back to the simplified name). `status: "error"` with `driver: "simplified"` and a `reason` means every name in the cell came from the simplified computation; the cell is still measured, so it does not change the cell status. Signals that depend on a name carry `measured.nameComputation` (`browser` or `simplified`) and `measured.nameFrom` (or `accessibleNameSource` on `placeholderAsOnlyLabel`).

`interceptions` remains the schema-v2 aggregate match count for existing consumers. New consumers should use `stateMock.rules[]` to prove each declared rule. Each rule object retains `pattern`, normalized `method`, `minMatches`, observed `matches`, held-request count, and `checked | not-forced` status.

Cell status:

- `checked`: intended state, every explicit mock rule, and all required probes/rules were verified.
- `not-forced`: a state lacked setup proof or at least one explicit mock rule missed its method/count contract.
- `error`: navigation, theme, mock, setup, rule, or trusted-probe failure.

Any status other than `checked`, any un-baselined Fail, or any required advisory makes the runner exit 1. All three JSON documents are still written.
