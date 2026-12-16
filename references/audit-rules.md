# UI Audit — audit rules

The exact spec of every rule in `scripts/audit.js`. Each entry: what it measures, the
method, the threshold→severity mapping, confidence, and the false-positive guards.
Keep this in sync with `audit.js`. When you add a measurable failure mode, add the rule
to `audit.js` AND an entry here; taste-only modes go in `scrutiny-checklist.md` instead.

Common exemptions (applied by rules through `isExempt`/`isVisible` as appropriate): `display:none`,
`visibility:hidden`, `opacity<0.05`, `[aria-hidden=true]`, `[inert]`, `[hidden]`,
`[disabled]`/`[aria-disabled=true]`, and the sr-only/visually-hidden 1px-clip pattern.
`whitelist` selectors and `baseline` (rule+selector) entries are dropped from output.

Output policy is independent from severity: high-confidence measurements go to
`findings.json`; `needs-visual`/`visual-judgment` Risk signals become required
advisories; every Polish signal becomes an optional advisory. Suppression runs before
caps, and optional advisory caps are distributed round-robin across rules.

---

## Cross-rule notes

Behaviour and cautions that span several rules or decide how a result is read. `SKILL.md` points here instead of repeating them.

### Colour parsing and text contrast

Computed colours are read as `rgb()`/`rgba()`, `oklab()`, `oklch()`, and `color(srgb …)`; any other colour Chrome paints (`lab()`, `lch()`, `color(display-p3 …)`) goes through a 1px canvas into sRGB, and the keyboard and hover probes read colours the same way. That list is not cosmetic: Chrome returns modern colour functions verbatim and Tailwind v4 emits `oklab()` for every palette entry, so a parser limited to `rgb()` returns "no colour" for such a build — contrast checks skip silently and a modal backdrop measures as absent while it paints correctly. Silence from the colour rules on a modern stack is a reason to check the parser, not evidence of a clean screen.

WCAG text contrast is a confirmed `Fail` below 4.5:1 for normal text or 3:1 for large text, including currently rendered placeholder text. Audit placeholders only while `:placeholder-shown`, and composite computed `::placeholder` opacity into its foreground alpha. A gradient, image, element/ancestor opacity, filter, blend mode, mask, inset shadow, backdrop filter, or otherwise indeterminate paint chain remains a required visual advisory because CSSOM cannot prove the final composited pixels.

### Adaptations and exemptions

- `zoom-200` halves the desktop CSS viewport and doubles its scale, then reruns layout, target, and keyboard checks.
- `reflow-320` uses a 320 CSS-px desktop viewport and fails page-level horizontal scrolling. An intentionally two-dimensional surface must scroll internally or use `data-ui-audit-reflow-exempt="true"` with a documented reason.
- `text-spacing` injects the WCAG 1.4.12 override (line height 1.5, letter spacing 0.12em, word spacing 0.16em, paragraph spacing 2em, all `!important`) before the app loads, on every viewport, then reruns every document rule; `textClip`, `nonScrollableOverflow`, and `horizontalOverflow` are the ones the override usually trips. Polish signals are dropped in that cell; findings and required advisories stay.
- The `forced-colors` theme emulates a dark Windows contrast theme. Chrome computes the forced values, so the colour rules, the keyboard probe, and the icon checks read what the user sees: `box-shadow` and gradient backgrounds compute to `none`, background colours become `Canvas`, `url()` background images and SVG fills other than `currentColor` keep their own colours. Chrome 158 and older still compute a gradient background under emulated forced colors, so the icon check counts only `url()` backgrounds as images. `more-contrast` only sets `prefers-contrast: more`; it catches the page's own high-contrast overrides.
- Target size is checked in every pointer-capable layout. A target below 24×24 CSS px fails only when the WCAG spacing exception also fails. Inline text links are exempt; essential/equivalent cases may use `data-ui-audit-target-exempt="true"` or a whitelist entry.
- The 24–44px mobile comfort range is an optional advisory, not a conformance failure.
- The detector intentionally does not recurse into open shadow roots or inspect pixels/semantics inside `iframe`, `canvas`, `object`, or `embed`. Every visible such surface produces a required `uninspectedSurface` advisory. Resolve it with separate rendered evidence, or add `data-ui-audit-surface-exempt="<reason>"` to that exact host only when equivalent evidence already exists; an empty reason does not exempt it.

- Widget-contract rules that depend on screen size — `multiRowTabs` and `desktopHiddenNav` — are skipped on mobile cells and in `reflow-320`. Wrapped tabs and a hamburger are the correct answer on a narrow screen, not a defect.
- `modalEscapeUnhandled` is proven with trusted `Escape` input and is the only widget-contract `Fail`. The probe closes dialogs, so it runs last in the cell; nothing reads the post-Escape DOM as evidence. Its result lives in `coverage.matrix[].escapeProbe`, and a probe error marks the cell unverified instead of passing. A dialog that genuinely must not be dismissible uses `data-ui-audit-escape-exempt="<reason>"`; an empty reason does not exempt it.
- Other widget-contract exemptions are `data-ui-audit-toggle-exempt` (a switch that really is deferred by design) and `data-ui-audit-nav-exempt` (an app rail or canvas tool with no top-level navigation to show).
- Copy-convention rules (`koreanButtonVerbForm`, `buttonLabelPunctuation`, `genericConfirmLabel`, `mixedSpeechLevel`, `mixedValueFormat`, `freeformValueBadge`) read wording, not pixels, and stay optional `Polish` — except `genericConfirmLabel` on a destructive dialog, which is `Risk`. Deliberate copy uses `data-ui-audit-copy-exempt="<reason>"`; a team that accepts specific Korean button words lists them in `auditConfig.copy.koButtonAllow`. Korean action-noun wording is opt-in through `auditConfig.copy.koButtonNounStyle: true`, never a universal requirement; turn it on when the user's instructions or memory state that convention (e.g. "수정·선택·업로드, not 고치기·고르기·올리기"). The rule reads buttons only, so under that convention also review dialog titles, tooltips, and notifications for the same `~기` forms by hand. Hangul loanwords that most readers know (업로드, 다운로드, 텍스트, 메타데이터) are still Korean product language, not a switch to English. Natural actions such as 더보기 and 닫기 remain accepted. Preserve the product language and terminology; never switch to English to satisfy a wording preference.

### Runner behaviour that shapes results

- `nonTextContrast` recognizes a transparent, borderless input whose immediate wrapper provides a measured 3:1 field boundary; check the wrapper before changing an intentional chip-input design.
- The keyboard probe also measures a changed outline on the focused control's immediate wrapper, as used by `:focus-within` row links and selects; a distant ancestor highlight is not sufficient.
- Keyboard traversal counts the summary of closed `<details>` and excludes its hidden descendants; counting those descendants makes a valid dialog focus trap look incomplete.
- Phone cells (`isMobile: true`) are touch-emulated: `(hover: hover)` and `(pointer: fine)` styles do not apply there, so hover-gated reveals render as they do on a phone.

### Accessible names

`unlabeledInput`, `emptyInteractiveTarget`, `placeholderAsOnlyLabel`, `labelInName`, and the
button-craft name (`buttonVariantSprawl`, `duplicateActionInGroup`) read one accessible name per
control. Before the first rule pass of a cell the runner lists the rendered buttons, links,
fields, and widget roles (`window.__uiAuditNameTargets()`), asks Chrome for each one's computed
name with CDP `Accessibility.getPartialAXTree` (sent concurrently), and hands the names back to
the page (`window.__uiAuditReceiveNames`). The source Chrome used becomes `nameFrom`
(`aria-labelledby`, `aria-label`, `label`, `value`, `contents`, `title`, `placeholder`, `alt`).
Measured on Chrome: 100 controls in 4,400 nodes 33ms, 1,000 controls 190ms, 4,000 controls in
94,000 nodes 1.2s; `getFullAXTree` plus a node lookup took 2–5× longer with a 9–30MB reply, so
the per-element call is the one used.

`audit.js` injected without the runner (MCP, DevTools, Playwright `evaluate`) has no browser
names and falls back to a simplified computation in accname order: `aria-labelledby` (referenced
text), `aria-label`, button `value`, `<label>`, rendered content (`img` alt, `svg > title`,
`aria-hidden` left out), `title`, `placeholder`. It does not follow `aria-label` or hidden
content inside a referenced element, CSS generated content, or embedded-control values. A
control added after the runner collected names also falls back. Each signal that depends on a
name records `measured.nameComputation: "browser" | "simplified"`; the runner's
`coverage.matrix[].accessibleNames` records the collection.

### Cautions when reading results

- Unioning rule names across scroll positions so a top report masks a missing rule in a later viewport report.
- Auditing placeholder styles on a populated or unsupported control where placeholder text is not rendered.
- Treating light-DOM coverage as inspection of shadow-root, frame, canvas, object, or embed contents.
- Treating a typography recommendation such as 1.5 body line-height or one sans-serif family as a WCAG failure.
- Claiming a modal trap from DOM structure without trusted forward and reverse Tab input.
- Reading the DOM after the Escape probe and treating it as cell evidence; the probe closes dialogs on purpose and runs last for that reason.
- Reporting wrapped tabs or a hamburger on a mobile cell; both rules are desktop-only by design.
- Treating a placeholder as the field's label. `unlabeledInput` covers a control with no accessible name, or one named only by its placeholder (Chrome does name a field by its placeholder); `placeholderAsOnlyLabel` covers the control named another way whose only *visible* naming text vanishes at the first keystroke.
- Reporting `alt=""` as a missing alternative text. An empty `alt` is an explicit declaration that the image carries no information, which is the right answer for decoration; `imageMissingAlt` fires only when the attribute is absent entirely.
- Reading a silent `selectAutoSubmit` as proof that nothing auto-submits. Only inline `onchange` attributes are visible to the DOM pass; a listener added with `addEventListener` is not, and belongs to a functional interaction test.
- Demanding a skip link on a page that already has a `main` landmark. The landmark is itself a bypass mechanism, which is why `skipLinkMissing` fires only when neither route exists.
- Assuming the text-pattern rules only understand Korean conventions. `unlinkedContactInfo` recognizes `+country`, NANP, and trunk-`0` phone shapes plus internationalized email addresses; `numericColumnAlignment` reads `1,240,000.50`, `1.240.000,50`, and `1 240 000,50` alike; `flagAsLanguageIndicator` matches language vocabulary in more than twenty languages. A locale these still miss is a rule gap to widen, not a screen that passed.
- Applying Korean button grammar to English. `koreanButtonVerbForm` reads only Hangul labels; English buttons stay verb phrases ("Save draft").
- Reading a counter or delta pill (`12`, `+12%`) or a removable input chip as `freeformValueBadge`. The rule targets value displays whose field has no closed set.
- Evaluating `audit.js` after navigation and assuming CLS was measured; install `__uiAuditInstallCLS()` on the new document as the runner does.

---

## effectiveContrast — `Fail` — auto-measured
Text legibility vs the real rendered background.
- **Method:** TreeWalker over text nodes (skips emoji/symbol-only runs via `\p{L}\p{N}`).
  fg = computed `color`; bg resolved by walking ancestors and compositing translucent
  layers (src-over) until an opaque layer is reached (white fallback). WCAG relative
  luminance uses the current sRGB cutoff `0.04045`, then ratio `(L1+.05)/(L2+.05)`.
- **Threshold:** `< 4.5:1` normal text, `< 3.0:1` large text (`≥24px`, or `≥18.66px` bold).
  A determinate-background result below either applicable threshold is `Fail`.
- **needs-visual fallback:** a `background-image`/gradient or `backdrop-filter`, or
  element/ancestor opacity (`0.05`–`<1`), filter, blend mode, inset box-shadow, or mask makes the final
  paint chain *indeterminate* → emit `Risk/needs-visual` for required pixel
  confirmation rather than claiming a composited ratio CSSOM cannot prove.
- **FP guards:** emoji/symbol-only text skipped; disabled/aria-hidden exempt; brand fixes
  cited for known social buttons (Kakao `#191919/#FEE500`, Naver `#FFFFFF/#03C75A`).

## placeholderContrast — `Fail` / required advisory
- **Method:** inspect only a non-empty placeholder while the control matches
  `:placeholder-shown`, then read `getComputedStyle(input, '::placeholder')` color,
  opacity, size, and weight vs the input's effective background. Multiply the parsed
  color alpha by the clamped computed pseudo-element opacity before src-over compositing.
- **Threshold:** `<4.5:1` for normal placeholder text; `<3.0:1` when it is large
  (`≥24px`, or `≥18.66px` bold). A determinate result below the applicable threshold
  is `Fail`. Placeholders are still not a substitute for labels.
- **needs-visual fallback:** gradient/image/backdrop-filter backgrounds and
  element/ancestor filter, opacity, blend, inset box-shadow, or mask paint chains remain
  `Risk/needs-visual` required review instead of an invented pixel ratio. The
  placeholder pseudo-element's own simple opacity is measured, not deferred.
- **FP guards:** populated controls, empty placeholder attributes, and control types
  that do not currently render placeholder text are skipped; an outer box-shadow does
  not make the interior text backdrop indeterminate.

## nonTextContrast — `Fail` / required advisory — measured candidate
Required control boundaries and icon-only control graphics (WCAG 1.4.11).
- **Form controls:** inspect visible text fields, textareas, selects, and custom
  `appearance:none` checkboxes/radios. Compare every non-zero solid border, outline,
  and fill against the adjacent rendered background. At least one required cue must
  reach `3:1`; compare the unrounded ratio and round only report evidence.
- **Icon-only controls:** when a button/link has no visible letter or number, compare
  its symbol, SVG shape fill/stroke paints, and the `background-color` of any mask-image
  icon (on the control, a descendant, or their `::before`/`::after`) with the immediate
  control surface (the parent's surface when the control itself is masked). A stroked
  shape whose fill encloses no area (an open line path without `fill="none"`) counts only
  its stroke. A single solid paint below `3:1` is an auto-measured `Fail`.
- **Forced colors:** when `(forced-colors: active)` matches and a named icon-only control
  (at most 96px a side) has no SVG, symbol, mask, image element, pseudo-element glyph, or
  bordered shape (a descendant, or its own `::before`/`::after` such as a CSS chevron), its
  gradient or colour-fill icon was removed: `Fail`. When its only
  graphic is a `url()` background or `content: url()` image, which keeps its own colours on
  the forced `Canvas`, it is `Risk/needs-visual`.
- **Review fallback:** gradients, images, filters, border images, shadows, indeterminate
  backgrounds, or multiple icon paints with a low-contrast part become
  `Risk/needs-visual`, not an invented failure.
- **FP guards:** disabled/inactive controls and browser-painted native checkboxes/radios
  are exempt. Labeled controls skip icon testing because the icon is not the only
  visible identifier.

## inlineLinkAffordance — `Fail` / required advisory
Prose links that have no persistent non-color cue.
- **Method:** inspect inline anchors inside paragraphs, list items, descriptions,
  blockquotes, and captions only when surrounding non-link text exists. Underlines,
  visible borders/backgrounds/icons, or a font weight/style difference are persistent
  cues and pass.
- **Color-only failure:** if link and surrounding text colors differ by `<3:1`, emit
  `Fail/auto-measured` with WCAG 1.4.1 evidence.
- **Required review:** a color-only link at `≥3:1` must prove a non-color cue on hover
  and keyboard focus. A link that looks identical to prose is a usability
  `Risk/visual-judgment`, not mislabeled as a color-use conformance failure.
- **FP guards:** exclude navigation, menus, toolbars, tablists, button-like ancestors,
  and headings.

## horizontalOverflow — `Fail` — auto-measured
- **Method:** `documentElement.scrollWidth > clientWidth + tol`. Offenders = visible
  elements whose `rect.right > viewport + tol` and that are not inside an `overflow-x:auto/scroll`
  carousel. Reports the widest offenders with overflow px.

## offViewport — `Risk` — auto-measured
- **Method:** visible element whose box is entirely left/right of the viewport
  (`rect.left ≥ vw` or `rect.right ≤ 0`). Excludes `position:fixed` and carousel-track children.
- Catches content accidentally pushed off-screen (vs. intentionally `display:none`).

## stickyOverlapContent — `Fail` — auto-measured
Fixed/sticky chrome covering content. This is the class `full_page` screenshots hide.
- **Method:** for each `position:fixed|sticky` bar (excluding `role=dialog/tooltip/menu`,
  `aria-modal`), intersect its rect with each content text element's rect; at the
  intersection center, `document.elementFromPoint` — if it returns the bar (or a
  descendant), the content is occluded. **Run at scroll-bottom**; overlaps only appear there.

## ancestorCollapse — `Fail` — auto-measured
Content present in the DOM but rendered box collapsed to ~0 (broken flex/height chain).
- **Method:** element with content whose `rect.height ≤ collapsePx` (or width) while
  `scrollHeight` exceeds it; confirms children want more room; walks ancestors to name the
  first node whose `clientHeight ≈ 0` while its parent is large (the break point).
- Common cause: a flex/grid child or routed view missing `min-height:0` / resolved height.

## textClip — `Fail` (clip/escape) / `Risk` (intentional truncation) — auto-measured
- **Method:** element whose `scrollWidth/Height > client + tol`. Two cases:
  (a) **escape** — `overflow:visible` on a control-like element (button/role=button/
  .btn/.chip/.badge or rounded+filled) → text spills out → `Fail`.
  (b) **clip** — `overflow:hidden/clip` hiding content → `Fail`, unless `text-overflow:ellipsis`
  (single-line) or `-webkit-line-clamp` is set → `Risk` (truncation; confirm content is reachable).

## invisibleContent — `Risk` — needs-visual
- **Method:** `visibility:hidden` or `opacity:0` element holding ≥8 chars of real text,
  not in an exempt/intentional container (`aria-hidden`, `inert`, `[hidden]`, `role=tabpanel/
  dialog/tooltip/menu/listbox`, closed `details`), with no real opacity transition/animation
  (NB: default computed `transition-property` is `all` with `0s` — duration must be `>0` to count
  as a fade-in). Reported once at the outermost hidden ancestor.

## targetSizeMinimum — `Fail` / optional `Polish` advisory — auto-measured
- **Method:** inspect interactive elements in every pointer-capable layout, not only mobile.
  A target whose minimum dimension is `<24px` passes when a 24px-diameter circle centered
  on it does not intersect another target or another sub-minimum target's circle (WCAG
  2.5.8 spacing exception); otherwise it is a `Fail`.
- **Comfort advisory:** a mobile target from 24px through 43px is an optional Polish
  advisory. It is not reported as a conformance failure.
- **FP guards:** inline text links and hidden/disabled controls are exempt. Use
  `data-ui-audit-target-exempt=true` only for documented equivalent/essential cases.

## disabledLookingPrimary — required advisory — visual-judgment
- **Method:** an enabled submit or explicitly primary-marked button; flag if its fill
  `saturation < 0.25` AND fill-vs-page contrast `< 1.5:1` (pale, blends in → reads disabled).
  Ghost/outline buttons are skipped, and arbitrary largest buttons are never assumed primary.
  Skipped under forced colors, where every button takes the same system colours.

## selectedStateAmbiguity — `Risk` — visual-judgment
Segmented/tab/radio groups where the wrong item looks active.
- **Method:** group = `[role=tablist]/[role=radiogroup]` or an explicitly marked
  `[data-ui-audit-selection-group]`/`.seg`/`.segmented-control`/`.segment-control`.
  Arbitrary two-button flex rows are excluded because they are commonly CTA pairs.
  prominence = `contrast(itemFill, groupBg)`. **Inversion:** an
  unselected item's prominence `> 1.5` and `> 1.4×` the selected item's. **Ambiguous:** no
  programmatic selection (`aria-selected/current/checked`/active class) yet one item stands
  out (max prominence `> 1.6`).

## chromaticSelectionFill — `Polish` — auto-measured
A selected item marked by a saturated fill: colored chrome competes with the data and status
colors it frames.
- **Method:** every visible `[aria-selected=true]`, `[aria-current]` (not `false`),
  `[aria-pressed=true]`, `[aria-checked=true]` element that paints its own fill. The fill is
  composited over what sits behind it; chroma = `max(r,g,b) − min(r,g,b)` on 0–255.
- **Threshold:** chroma `≥ color.selectionChromaMin` (default `40`). A teal-600 or blue-700 fill
  and a teal-100 tint fire; gray steps and a blue-100 tint (chroma 35) stay quiet.
- **FP guards:** unselected siblings of the same tag painted in the same 30° hue bucket mean
  the hue belongs to the item (a status chip, a category swatch), not to the selection. A fill
  equal to its surroundings is skipped. Inputs are skipped; their checked mark is native.

## valueShadedCells — `Polish` — auto-measured
A plain data table whose numeric cells are tinted by value (heat-map background).
- **Method:** per column of a data table with three or more body rows, take `td` cells whose
  text holds a digit and at most three letters (numbers with units). A cell is shaded when its
  own fill has chroma `≥ color.cellChromaMin` (default `12`) and differs from the table
  background.
- **Threshold:** at least three shaded cells in at least three distinct fills. Anchored on the
  header cell.
- **FP guards:** gray zebra stripes have no chroma; one picked row is one fill; status text
  cells (`Healthy`, `Degraded`) fail the numeric test. A deliberate heat map is recorded as a
  `baseline` entry (`rule` + the reported `selector`), not a `whitelist` selector: the
  whitelist would also silence contrast checks on those tinted cells.

## authModeNavConflict — `Risk` — visual-judgment
- **Method:** auth context (visible `input[type=password]`, route `/login|/signup|/auth`, or
  a mode selector with 로그인/회원가입/login/signup) co-present with a persistent app nav
  (`nav`/`role=navigation`/fixed bottom bar, ≥3 items). Strong flag when an `aria-current`/
  `.active` item points to an authenticated destination (`authedNavWords`: my/account/마이…);
  weaker flag otherwise to verify signed-out browsing is intended.

## brokenOrDistortedMedia — `Fail` (broken) / `Risk` (distortion) — auto-measured
- **Method:** `<img>` with `complete && naturalWidth===0` and a src → broken `Fail`.
  Rendered-vs-natural aspect ratio differs `> 5%` with `object-fit:fill/unset` → distortion `Risk`.
  Rendered CSS px × dpr `> 1.5× naturalWidth` → upscale-blur `Risk`.

## uninspectedSurface — required advisory — needs-visual
- **Method:** report every rendered, non-zero visible `iframe`, `canvas`, `object`,
  `embed`, and light-DOM host with an open `shadowRoot`.
- **Boundary:** the detector deliberately does not recurse into shadow roots, frames,
  or pixel-backed/plugin surfaces. A checked light-DOM rule manifest therefore cannot
  be presented as inspection of their contents.
- **Exemption:** only a non-empty `data-ui-audit-surface-exempt="<reason>"` on the exact
  surface suppresses this rule. An empty attribute does not. Global whitelist and
  rule+selector baseline suppression remain available and observable in coverage.
- **Resolution:** separately inspect the live rendered surface, including keyboard and
  accessible alternatives where applicable, or record why equivalent evidence exists.

## focusTrapLeak — `Risk` candidate / `Fail` after trusted input
- **Structural phase:** for the topmost visible `[role=dialog][aria-modal=true]` or
  `alertdialog`, focusable background controls produce only `Risk/visual-judgment`. Their
  existence cannot prove whether JavaScript prevents focus escape.
- **Keyboard phase:** the runners require initial focus inside the dialog, then focus the last
  and first tab stops and send trusted `Tab` and `Shift+Tab`. A `Fail/auto-measured` requires
  focus to escape or to wrap anywhere other than last→first and first→last.
- **FP guards:** inspect only the topmost modal; honor `whitelist` and `baseline`; record every
  visible modal in coverage while probing the active top layer.

## focusObscured — `Fail` — auto-measured
- **Method:** traverse the current document or modal tab sequence with trusted `Tab` input.
  Intersect each focused control with the viewport and sample its clipped box with
  `elementsFromPoint`. It fails only when no sampled point's top painted element is the
  control or its descendant, or the focused control is wholly outside the viewport.
- **Threshold:** fully obscured only. Partial visibility is not a failure.
- **Coverage guard:** `keyboardProbe.maxSteps` bounds traversal. Hitting the bound or leaving
  the document before all expected tab stops are visited marks the cell unverified.

## focusIndicatorMissing / focusIndicatorContrast — `Fail` — trusted auto-measurement
- **Method:** capture every tabbable element's resting fingerprint, reach it through trusted
  Tab input, then compare outline, border, shadow, background, and pseudo-element styles.
  Browser `outline:auto` and a visible text caret pass. No visible change is
  `focusIndicatorMissing` (WCAG 2.4.7).
- **Contrast:** a simple author outline/border, or a box-shadow whose painted layers are all
  opaque rings with no blur or offset (Tailwind v3 `focus:ring`, shadcn/ui `ring-offset-2`), is
  compared with the adjacent background (outermost ring first, the next ring in when the
  outermost matches the background);
  `<3:1` is `focusIndicatorContrast` (WCAG 1.4.11). Transparent outlines and borders
  (`outline-none`) are not indicators; translucent colours are composited first.
- **Review fallback:** gradients, other shadows (blurred, offset, inset, or translucent), and complex pseudo-element treatments emit
  `focusIndicatorReview` as a required `needs-visual` advisory instead of inventing a ratio.
- **Coverage guard:** the first programmatically positioned traversal target is not used for
  focus-visibility claims; subsequent targets require trusted keyboard input.
- **Forced colors:** a `box-shadow` ring computes to `none`, so a control whose only focus
  cue is a shadow fails. Chrome turns the outline and border colour of the focused element to
  `Highlight`; a bordered control passes on that border, while a colour change on a zero-width
  border or a `none` outline is not counted. A transparent outline beside the shadow ring
  becomes visible and passes.

## layoutShiftCLS — `Fail`(>0.25) / `Risk`(>0.1) — auto-measured
- **Method:** reads a CLS accumulator populated by a `layout-shift` PerformanceObserver. The
  observer must be installed **before navigation** — `__uiAuditInstallCLS()` (the runner does
  this via `add_init_script`). If not installed, emits a `needs-visual` note instead of a number.

## designSystemDrift — optional advisory — visual-judgment
- **Method:** histograms over visible elements: distinct `border-radius` (`>4`), `box-shadow`
  (`>4`), saturated accent hues in 30° buckets used ≥2× (`>6`), font-size/weight pairs (`>10`).
  Tolerance-gated and capped; never escalates above `Polish` on its own. Exclude data-viz/code.

## loneNarrowElement — optional advisory — auto-measured
- **Method:** checks only top-level interactive controls inside a local semantic control
  group (`data-ui-audit-control-group`, form, role=group, toolbar, filters, controls). A
  narrow control must be alone on its row while an adjacent row contains at least two
  related controls.
- **Threshold:** width `< 180px` (or configured value).
- **FP guards:** ignores headings, labels, skip links, badges, text nodes, button descendants,
  unrelated page content, and `data-ui-audit-layout-exempt=true`.

## excessiveButtonsInRow — optional advisory — auto-measured
- **Method:** counts buttons within the same nearest local action container and rendered row.
- **Threshold:** count `> 4` (or configured value).
- **FP guards:** navigation, tablists, explicit valid control groups, and page-wide common
  ancestors are excluded.

## tinyText — `Polish` / `Risk` — auto-measured
- **Method:** TreeWalker scans visible text nodes. Checks computed `fontSize` of parent elements.
- **Threshold:** computed `fontSize < 11px` (configurable via `tinyTextPx`) is `Polish`; `< 9px` is `Risk` (extremely illegible).
- **FP guards:** skips hidden/exempt elements; ignores elements inside `pre`, `code`, `svg`, `math`, `script`, or `style`.

## unlabeledInput — `Risk` — auto-measured
- **Method:** Finds visible, non-exempt form controls (`input`, `select`, `textarea`) and reads
  their accessible name (see "Accessible names" under Cross-rule notes). Flags a control whose
  name is empty or comes only from its `placeholder`. Excludes non-labeled input types like
  `hidden`, `submit`, `button`, `image`, `reset`.
- **Threshold:** no name from a `<label>`, `aria-labelledby`, `aria-label`, or `title`. An
  `aria-labelledby` that resolves to empty text names nothing; an empty `<label>` labels nothing.
- **Evidence:** `measured.accessibleName`, `nameFrom`, `nameComputation`.

## lineLength — `Polish` — auto-measured
- **Method:** Finds visible block-level text containers (`p`, `article`, `section`, `div`, `span`) with direct text content longer than `lineLenMax` (default `95` characters). Checks if the inner rendered width exceeds the readable limit (`lineLenMax * fontSize * 0.45`).
- **Threshold:** text length `> 95` characters and inner width `> maxLinePixels`.
- **FP guards:** ignores hidden/exempt elements; ignores elements inside formatting/interactive scopes like code blocks, nav, tables, forms, or buttons.

## controlGroupSpacing — `Polish` — auto-measured
- **Method:** inspects multi-row forms and search/toolbar/navigation/pagination control groups with a visible surface (border, radius, or distinct background). It groups controls and direct metadata text by rendered row, then measures every row's left/right inset from the group boundary.
- **Threshold:** any row inset `< 8px`, or left/right inset spread across rows `> 12px` (configurable through `layout.controlGroupMinInset` and `layout.controlGroupRowInsetDelta`).
- **FP guards:** requires at least two active controls and two rendered rows; skips tab/menu groups plus explicit `[data-ui-audit-edge-to-edge=true]` and `[data-ui-audit-layout-exempt=true]` patterns.

## orphanedControlRow — `Polish` — auto-measured
- **Method:** within the same semantic multi-row control group, finds a row containing one narrow interactive control when an adjacent row contains at least two related controls.
- **Threshold:** lone control width `≤ 180px` and `≤ 25%` of group width (configurable through `layout.orphanControlMaxWidth` and `layout.orphanControlMaxRatio`).
- **FP guards:** metadata such as result counts does not count as an interactive peer; explicit `[data-ui-audit-stacked=true]` groups are skipped.

## inconsistentSiblingsSpacing — `Polish` — auto-measured
- **Method:** Groups sibling elements by tag name and classes under a parent (minimum 3 items). Compares computed horizontal margins/paddings.
- **Threshold:** padding/margin differs among sibling elements of the same type.
- **FP guards:** ignores hidden/exempt elements.

## textLineHeightOverlap — `Risk` — auto-measured
- **Method:** Scans text-containing elements to check if computed `line-height` is smaller than computed `font-size * 0.95`.
- **Threshold:** computed `lineHeight < fontSize * 0.95`.
- **FP guards:** ignores elements with `lineHeight === 'normal'`; ignores hidden/exempt elements.

## bodyTextAlignment — optional advisory — auto-measured
- **Method:** inspect prose elements with at least `40` letters/numbers and `3`
  rendered line boxes. Centered or justified long-form text emits `Polish`.
- **FP guards:** short centered copy, headings, navigation, forms, tables, and code
  are excluded. Recommend logical-start alignment rather than assuming every
  writing system reads left-to-right.

## bodyTextLineHeight — optional advisory — auto-measured
- **Method:** on the same long-form candidates, calculate explicit computed
  `line-height / font-size`.
- **Threshold:** ratios from `0.95` through `<1.5` emit `Polish`. Ratios `<0.95`
  remain the stronger `textLineHeightOverlap` Risk; `normal` is skipped because
  CSSOM does not expose a reliable numeric used value.
- This is readability guidance, not a WCAG AA failure. WCAG text-spacing
  conformance requires content to survive user overrides, not every authored
  paragraph to start at `1.5`; the `text-spacing` adaptation applies that override
  and reruns the clipping and overflow rules.

## textWrapFill — `Polish` — auto-measured
Text should fill the width it is given and wrap at the edge. One finding per block and kind
(`measured.kind`).
- **Lines:** every block-level box (`p`, `li`, `td`, `h1`… or any `block`/`list-item`/`table-cell`/
  `inline-block` box) whose own inline flow holds text and that renders at least two lines. Lines
  come from `Range.getClientRects()` per text node (one binary search per soft wrap finds the first
  character of each line), grouped by vertical position in DOM order; a line's left and right edges
  are the min/max of its rects, so RTL and bidi runs measure their real extent; inline elements are walked
  through, so a word split by `<b>`/`<code>`/`<a>` edges (`요약·초안</b>,`) stays one word; an
  `inline-block` or replaced element is one item; a nested block starts a new run of lines.
- **`earlyBreak`:** on a line that is not the last of its run, the free width at the line end
  (`center`, `end` and RTL `start` alignment measured on their own side) is at least the next line's first word
  (the union of its rects on that line, up to a breaking space) plus `max(4px, 0.35em)`. Causes,
  reported when measured: `<br>` at the break, `text-wrap: balance|pretty`, `nbsp` (a U+00A0,
  U+2007, U+202F, U+2060 or U+FEFF cuts the first word off a longer glued run), `white-space:
  nowrap` on the inline run, `inline-block` (the next item is an inline-block holding several
  words; its first word is the unit). With none measured the message says so.
- **`midWordBreak`:** a soft wrap with no space, `<wbr>` or soft hyphen at it, between two letters
  or digits of which at least one is Hangul (usually `word-break: normal`). A word wider than the
  content box on its own (starts its line, runs onto a third line, or measures wider) is left alone.
- **`punctuationStartsLine`:** a soft wrap with no space at it whose next line begins with one of
  `)]}」』》〉·,.、。:;!?%`, when the word around it fits the box (a word split by overflow, such as a
  long file name under `overflow-wrap: anywhere`, is left alone). The fix never suggests a nowrap span (inside `keep-all` text it adds break
  opportunities) or an invisible joiner.
- **`narrowMeasure`:** a text block, or a wrapper above it holding only text (no flex/grid, media,
  form, table or sectioning elements, at most 300 descendants), is held by a binding `max-width`
  below 85% of its parent's content width while a sibling text block (`p`, `h1`–`h6`, list, `dl`,
  `blockquote`, `figure`, `pre`, `table`, or a `div` holding only text) spans at least 95% of it.
  Landmarks and layout boxes (`header`, `nav`, `footer`, `section`, wrappers) do not count, so a
  centred content column under a full-width site header is quiet. The walk climbs at most four boxes, only through block-flow parents, and only
  while each box fills its parent.
- **FP guards:** `pre`, `code`, `kbd`, `samp`, `textarea`/`input`/`select`, `svg`, `math`,
  `address`, `contenteditable`, buttons (`button`, `[role=button]`, `a.btn`), tabs, menu items and
  options; hidden, sr-only and off-page boxes; multi-column boxes; one-line blocks. A line beside a
  float is not measured. Two or more `<br>` in a row (a blank line) and a preserved newline
  (`pre-wrap`/`pre-line`) are authored breaks. A `<br>` break is reported only in title text
  (`h1`–`h6`, or a font size at least 1.25× the body's); in body text, cells and signatures it is
  the author's chosen line. A `<br>` with `display: none` does not count. A line with
  no letters (an icon over a label) and a next line that starts with a replaced element, a control
  or a one-word inline-block are skipped. `narrowMeasure` reads only `max-width`: a fixed `width` or a margin indent is layout,
  and a `max-width` on the whole column (every sibling narrowed alike, the fix `lineLength`
  suggests) is not reported.
- **Exemption:** `data-ui-audit-wrap-exempt="<reason>"` on the block or an ancestor (an empty
  reason does not exempt), e.g. a poem whose line breaks are the content.
- **Limits:** inline padding at a line end is not added to the line; `::before`/`::after` text and
  bidi reordering are not modelled; `narrowMeasure` cannot tell `max-width: 65ch` from a px value
  because computed styles hold px.

## emptyInteractiveTarget — `Fail` — auto-measured
- **Method:** Finds visible interactive elements (`button`, `a`, `[role=button]`) with zero text content, no visible child images/SVGs, and an empty accessible name (see "Accessible names").
- **Threshold:** presence of empty, unlabeled interactive control.
- **FP guards:** ignores hidden/exempt elements.

## labelInName — `Fail` / `Risk` — auto-measured
The visible label is not part of the accessible name (WCAG 2.5.3 Label in Name). A speech-input
user says what they see ("저장 누르기"); a control named `save` does not answer.
- **Candidates:** visible, non-exempt elements with a non-empty `aria-label` or
  `aria-labelledby` whose role takes its name from content: `button`, `a[href]`,
  `input[type=button|submit|reset]` (the visible label is the `value`), and `role=button`,
  `link`, `checkbox`, `radio`, `switch`, `tab`, `menuitem`, `menuitemcheckbox`,
  `menuitemradio`, `option`, `treeitem`. Same candidate set as axe-core 4.14
  `label-content-name-mismatch` (widget roles that support name from content).
- **Visible text:** rendered text nodes inside the control; for an `input` only the `value` of
  `type=button|submit|reset` (a checkbox's `value` is not shown). Left out: sr-only/clipped text,
  text inside `svg` or `kbd` (shortcut keys), and text set in an icon font (font family matching `icon`, `Material
  Icons`, `Material Symbols`; the ligature name `tune` is an icon, not a label).
  `aria-hidden` text that is painted still counts.
- **Normalisation (both sides):** Unicode NFKC (full-width `ＳＡＶＥ` → `save`), lower case,
  parenthesised text removed (`Export (CSV)` → `export`), every character that is not a
  letter, digit, or combining mark becomes a space (punctuation, symbols, emoji, Private Use
  Area glyphs), then words by `Intl.Segmenter` (word granularity; Japanese and Chinese split
  without spaces), else by spaces.
- **Skip (not interpretable):** visible text that leaves no words, or a single non-digit
  character (`×`, `B`, `새`): the rule cannot tell an icon letter from a label. Same for a name
  that normalises to one such character.
- **Left out of the visible words:** words made only of digits (a count badge `3`, `+99`, a
  tab's `12`). In a `checkbox`, `radio`, `switch`, `menuitemcheckbox`, or `menuitemradio`, state
  words (`on`, `off`, `yes`, `no`, `checked`, `enabled`, `켬`, `끔`, `켜짐`, `꺼짐`, `사용`,
  `미사용`, `선택`, `해제` and their pairs) are its state, not its label.
- **Skip (state text):** a state role named by `aria-labelledby` pointing at visible text outside
  it: that text is its visible label, and everything it shows inside is state.
- **Threshold:** the visible words must appear in order as a contiguous run of words in the
  name. A Hangul word may match a name word that starts with it, so particles and endings
  attach: 「저장」 passes `저장하기` and `문서 저장`, 「파일 저장」 passes `파일을 저장하기`,
  「저장」 fails `save`. More than 6 visible words (a whole-card or row link holding a title,
  price, and status) is `Risk` instead of `Fail` (`threshold.failMaxWords`): which of those
  words is the label needs a look.
- **Evidence:** `measured.visibleText`, `accessibleName`, `nameFrom`, `nameComputation`,
  `labelWords`, `nameWords`.
- **Differences from axe-core:** NFKC folding, the Hangul suffix match, and the state-text skip are ours (axe
  compares whole words only, so it reports `저장` against `저장하기`); icon fonts are
  recognised by font family, not by axe's canvas ligature measurement; axe's
  `valueTextRoles` option and its `aa`/`abc` symbolic-text list are not modelled.
- **Limits:** a Hangul word also matches a longer unrelated word with the same start
  (`저장` in `저장소`). A visible label outside the control (a checkbox's `<label>`) is not
  compared, as in axe.
- **Source:** WCAG 2.2 SC 2.5.3 and its Understanding document; rule definition from
  axe-core 4.14 `label-content-name-mismatch` (MPL-2.0; definition only, no code) and ACT rule `2ee8b8`.

## misalignedRowItems — `Polish` — auto-measured
- **Method:** Finds horizontally adjacent siblings with similar heights. Compares vertical center values.
- **Threshold:** vertical centers differ by `1.5px` to `6px`.
- **FP guards:** ignores elements with height difference `> 5px`; ignores non-adjacent elements.

## accidentalFlexWrap — `Polish` — auto-measured
- **Method:** Detects flex containers with `flex-wrap: wrap` where a single item wraps onto its own row.
- **Threshold:** last row has exactly `1` item while the previous row has `≥ 3` items.
- **FP guards:** ignores containers with `< 4` visible items.

## nonScrollableOverflow — `Risk` — auto-measured
- **Method:** Detects containers with overflowing content (`scrollHeight > clientHeight + 4px`) but scrolling is disabled (`overflow-y: hidden|clip`).
- **Threshold:** overflowing content present with scrolling disabled.
- **FP guards:** ignores elements with `webkitLineClamp` or single-line text ellipsis; ignores `html`, `body`, and `iframe`.

## inconsistentBorderRadius — `Polish` — auto-measured
- **Method:** Groups sibling elements under a parent. Compares computed `border-radius` values.
- **Threshold:** different `border-radius` values among similar sibling elements.
- **FP guards:** ignores hidden/exempt elements.

## excessiveFirstViewportSpacing — `Polish` — auto-measured
- **Method:** Measures the vertical position of the first visible content element.
- **Threshold:** first visible content element is pushed down past `200px` from the top of the viewport.
- **FP guards:** ignores viewport heights `< 400px`; ignores absolute/fixed elements.

## buttonSelfHeightMismatch — `Polish` — auto-measured
- **Method:** Compares rendered heights of horizontally adjacent button-like siblings.
- **Threshold:** adjacent buttons have heights differing by `> 2px`.
- **FP guards:** ignores non-adjacent buttons or buttons not sharing a row.

## stretchedIconDistortion — `Risk` — auto-measured
- **Method:** Finds visible SVG elements with a `viewBox` and compares their rendered aspect ratio with the natural aspect ratio defined in the viewBox.
- **Threshold:** rendered aspect ratio differs from natural aspect ratio by `> 5%`.
- **FP guards:** ignores icons smaller than `5px` in width/height.

## missingClickableCursor — optional advisory — auto-measured
- **Method:** checks custom non-native `[role=button]`, `[role=link]`, and `[onclick]`
  elements. Native buttons, links, checkboxes, radios, and inputs do not require
  `cursor:pointer` and are excluded.
- **Threshold:** clickable element lacks `cursor: pointer`.
- **FP guards:** ignores hidden/exempt elements.

## zoom-200 / reflow-320 / text-spacing — adaptation matrix checks
- `zoom-200` halves the selected desktop CSS viewport and doubles its device scale, then
  reruns document/layout/keyboard rules to catch 200% text loss and clipping.
- `reflow-320` uses a 320 CSS-px desktop viewport. Page-level horizontal overflow fails;
  internally scrollable data surfaces pass. A documented essential two-dimensional surface
  may use `data-ui-audit-reflow-exempt=true`.
- `text-spacing` (WCAG 1.4.12) keeps the viewport, injects the spacing override before the
  app's code, proves it on the first paragraph, and reruns document/layout/keyboard rules.
  A fixed `height` or `width` with `overflow: hidden` around text becomes a `textClip` Fail;
  a box that sizes with `min-height`/`min-width` passes. It runs on phone cells too.
- Adaptations are cell dimensions recorded in coverage rather than detector rule names;
  every signal's `cell.adaptation` identifies the failing mode.

## missingHoverFeedback — required advisory — trusted-input heuristic
- **Method:** the CDP runner moves a trusted fine pointer onto each visible enabled button,
  link, menu/tab action, button-like input, `summary`, or click target. It compares rendered
  target/descendant/near-ancestor and pseudo-element styles; a tooltip also counts.
- **Threshold:** no change in color, background, border, shadow, outline, text decoration, opacity, filter, transform, or font weight after the configured settle/retry window. A cursor-only change does not count.
- **Aggregation:** report one Risk advisory per semantic form/search/toolbar/nav/menu/tab
  group, with every affected target selector as evidence. Standalone and merely adjacent
  controls are still probed for coverage but do not generate noisy advisories.
- **FP guards:** desktop fine-pointer cells only; ignores disabled, hidden, pointer-disabled,
  nested duplicate, whitelist, and baseline targets. `maxTargets` truncation or a probe
  error makes coverage incomplete instead of silently skipping targets.

## multiRowTabs — `Risk` — auto-measured
Wrapped tab strip. A standard widget promises a rule by its shape; a tab strip promises
parallel panels whose positions stay put.
- **Method:** for each `[role=tablist]`, bucket the visible `[role=tab]` rects by `rect.top`
  with a 4px tolerance. Two or more buckets is a wrapped strip. Selecting a back-row tab
  reshuffles the rows, so every other tab moves.
- **Threshold:** `rows > 1` with at least one row holding two or more tabs.
- **FP guards:** mobile cells and the `reflow-320` adaptation are exempt — wrapping is the
  correct answer on a narrow screen. `aria-orientation=vertical` and a one-tab-per-row stack
  (a vertical rail) are exempt. Fewer than three visible tabs is not reported.

## placeholderAsOnlyLabel — `Risk` — auto-measured
A field whose only visible naming text is its placeholder (WCAG 3.3.2).
- **Method:** inspect visible controls with a non-empty `placeholder`. Pass when a visible
  `<label>` wraps or references the control, or `aria-labelledby` resolves to a visible
  non-empty element. Otherwise report when the control's accessible name comes from anything
  but the placeholder (`aria-label`, `aria-labelledby`, `title`, an sr-only `<label>`) — the
  placeholder is then the only label the eye ever gets, and it disappears at the first keystroke.
- **Threshold:** no visible label element + a non-placeholder accessible name.
- **FP guards:** `type=search` and controls inside `[role=search]` are exempt (the
  magnifying-glass convention). Input types that render no placeholder are skipped.
  Mutually exclusive with `unlabeledInput`, which owns the case where nothing but the
  placeholder names the control. A visually-hidden label does not count as a visible label.
- **Evidence:** `measured.accessibleName`, `accessibleNameSource` (where the name came from),
  `nameComputation`.

## modalEscapeUnhandled — `Fail` — trusted auto-measurement
Escape is the exit users try before reading anything.
- **Method:** runner probe, not an in-page rule. After every rule pass, screenshot, and
  other probe in the cell, focus the first tab stop inside the topmost visible
  `[aria-modal=true]` dialog, send trusted `Escape` via CDP, settle, and re-read the visible
  modal list. The dialog still being visible is a `Fail`.
- **Destructive by design:** the probe closes dialogs, so it runs last and nothing reads the
  post-Escape DOM as evidence. Cells are isolated browser contexts, so it cannot leak.
- **Exemption:** `data-ui-audit-escape-exempt="<reason>"` on the dialog itself. An empty
  attribute does not exempt it.
- **Coverage guard:** `coverage.matrix[].escapeProbe` records status, dialog count, and
  whether the dialog closed. A probe error marks the cell unverified rather than passing.

## stackedDialogs — `Risk` — auto-measured
- **Method:** count visible, non-exempt `[aria-modal=true]` dialogs (`role=dialog`,
  `role=alertdialog`, `<dialog open>`). Two or more is a signal reported once on the
  topmost, listing the others.
- **Threshold:** `dialogs ≥ 2`.
- **FP guards:** an outer dialog marked `inert` or `aria-hidden=true` is a correct handoff
  and does not count. Closed `<dialog>` elements and hidden dialogs are skipped.

## singleRadioInGroup — `Risk` — auto-measured
A circle promises "pick exactly one of these"; a group of one cannot be deselected.
- **Method:** group every `input[type=radio]` in the document — visible or not — by
  (form scope, `name`). A visible enabled radio whose group has exactly one member is a
  signal. An unnamed radio is its own group as far as the browser is concerned.
- **Threshold:** `groupSize === 1`.
- **FP guards:** a `[role=radiogroup]` ancestor holding more than one radio (a custom widget
  managing selection) is exempt. Hidden siblings still count toward group size, so a
  transient render is not reported.

## toggleInsideSubmitForm — `Risk` — auto-measured
A switch promises a light switch: it applies the moment it is flipped.
- **Method:** a visible `[role=switch]` inside a `form`/`[role=form]` that also contains a
  visible enabled submit control (`type === 'submit'` or `'image'`, so a bare `<button>`
  counts). The screen then contradicts itself about when the setting takes effect.
- **FP guards:** search forms, forms with no visible submit control, and
  `data-ui-audit-toggle-exempt` are skipped.

## orphanedFieldError — `Risk` — auto-measured
An error message is a one-sentence recovery plan; "something is wrong" is not one (WCAG 3.3.1).
- **Method:** a visible control with `aria-invalid="true"` and no error text of its own —
  no `aria-errormessage`/`aria-describedby` resolving to a visible non-empty element, and no
  visible `[role=alert]`/`.error`/`.field-error`/`.invalid-feedback`/`[data-ui-audit-error]`
  inside its nearest field wrapper.
- **Scope limit:** presence only. Whether the message sits *next to* the field is left to the
  scrutiny checklist — wrapper structures vary too much to measure the distance reliably.
- **FP guards:** hidden/disabled controls and `aria-invalid` absent or `false` are skipped.

## desktopHiddenNav — optional advisory — auto-measured
- **Method:** in a non-mobile, non-`reflow-320` cell with no visible
  `nav`/`[role=navigation]`/`[role=menubar]` carrying three or more visible links, look for a
  visible disclosure control whose `aria-controls` resolves to a hidden one of those
  containers, or — when such a hidden container exists — whose label/class matches a
  hamburger vocabulary (`hamburger`, `menu`, `nav-toggle`, `메뉴`, …) while not expanded.
  Either way the container must hold at least three links: a small utility popup is not
  top-level navigation. `[role=menu]` is deliberately excluded, because a closed dropdown
  sits on almost every page and would make the vocabulary match fire everywhere.
- **Threshold:** hidden top-level navigation on a pointer-capable desktop layout.
- **FP guards:** mobile cells and `reflow-320` are exempt — that is where the hamburger
  belongs. Any visible nav with three or more links suppresses it. Intent varies for app
  rails and canvas tools, so it never escalates above `Polish`; `data-ui-audit-nav-exempt`
  suppresses it explicitly.

## imageMissingAlt — `Fail` — auto-measured
An image with no alternative text (WCAG 1.1.1).
- **Method:** visible `img` and `input[type=image]` that do not carry an `alt` **attribute**
  at all, plus inline `svg[role=img]` with neither a non-empty `<title>` nor an
  `aria-label`/`aria-labelledby` resolving to visible text.
- **Threshold:** attribute absent, no accessible name, rendered box at least 2×2 px.
- **FP guards:** `alt=""` is an explicit declaration that the image carries no information
  and passes — a missing attribute and an empty one are different promises. `role=presentation`,
  `role=none`, `aria-hidden`, and the shared exemptions are skipped. CSS `background-image`
  is out of scope, because CSSOM cannot tell decoration from content there.

## skipLinkMissing — `Risk` — auto-measured
No way past repeated navigation (WCAG 2.4.1).
- **Method:** fires only when the page has **no visible `main`/`[role=main]` landmark** — that
  landmark is itself a bypass mechanism — and a visible `nav`/`[role=navigation]` carries three
  or more visible links. It then reads the first three tab stops in DOM order and looks for a
  same-document anchor (`a[href^="#"]`).
- **Two branches:** no such anchor → the bypass is missing; an anchor whose target id does not
  exist or is `display:none` → the bypass is broken and moves focus nowhere.
- **FP guards:** visibility is deliberately *not* required when searching for the skip link,
  because a skip link is normally hidden until focused. Negative `tabindex` and
  `input[type=hidden]` are excluded from the tab-stop scan.

## selectAutoSubmit — `Risk` — auto-measured
Changing a value executes the form (WCAG 3.2.2 On Input).
- **Method:** `select`, `input[type=radio]`, and `input[type=checkbox]` whose **inline**
  `onchange` attribute calls `submit(`, `.submit(`, or `.requestSubmit(`.
- **Scope limit:** a handler attached with `addEventListener` is invisible to the DOM pass and
  is **not** covered. Absence of this finding is not proof the surface never auto-submits;
  the behavior belongs to a functional interaction test.
- **FP guards:** `data-ui-audit-autosubmit-exempt` on the control suppresses a deliberate case.

## missingIndeterminateState — `Risk` — auto-measured
A select-all box reporting a selection the list does not have.
- **Method:** identify a master checkbox by `aria-controls` resolving to two or more
  checkboxes, by sitting in a `thead` of a table whose body rows hold checkboxes, or by a
  select-all/전체 선택 vocabulary match within its nearest form/table/fieldset/list/group scope.
  Fire when the scope is **partially** selected while the master is neither
  `indeterminate === true` nor `aria-checked="mixed"`.
- **Threshold:** `0 < checked < total`.
- **FP guards:** empty and complete selections are skipped, and a scope smaller than two
  checkboxes is not a select-all relationship.

## modalActionsOutOfView — `Fail` — auto-measured
Dialog actions the user cannot see when the dialog opens.
- **Method:** for the topmost visible `[aria-modal=true]` dialog, find each visible action
  control whose nearest scrolling ancestor **inside the dialog** (`overflow-y:auto|scroll` with
  `scrollHeight > clientHeight + 4`) currently clips it — the control's rect lies entirely below
  that scroller's bottom edge or above its top edge. Reported once per dialog.
- **FP guards:** a dialog with no internal scrolling, an action already on screen, and any
  action pinned with `position:sticky|fixed` between itself and the scroller all pass. Measured
  at the pristine rule pass, before the keyboard and Escape probes move focus.

## emptyDataCell — `Polish` — auto-measured
- **Method:** in a visible data table (has `th`, at least two body rows), a `td` with no text,
  no control, and no image. Reported once per table with the offending cell count and samples.
- **FP guards:** cells spanning columns, `[data-ui-audit-empty-ok]` subtrees, and layout tables
  without header cells are skipped. A blank cell cannot say whether the value is missing, zero,
  not applicable, or still loading, which is why the placeholder is the fix rather than the cell.

## numericColumnAlignment — `Polish` — auto-measured
- **Method:** per column of a data table with three or more uniform body rows, parse the visible
  cell values. When at least `80%` are quantitative the column's computed `text-align` must
  resolve to the end edge. Anchored on the header cell so two offending columns stay distinct.
- **Locale coverage:** the parser accepts all three common grouping conventions —
  `1,240,000.50` (en/ko/ja), `1.240.000,50` (de/es/it/pt), and `1 240 000,50`
  (fr/ru/sv/pl, including NBSP, narrow NBSP, thin space, and the Swiss apostrophe). Currency is
  matched with the Unicode `\p{Sc}` property, so every single-character sign counts, plus a list
  of letter-written codes (`USD`, `CHF`, `kr`, `zł`, `Kč`, …). The unit list carries Korean and
  English/SI suffixes symmetrically, so an English column is recognized on the same terms as a
  Korean one.
- **Threshold:** numeric ratio `≥ 0.8` and computed alignment of `left`/`start` in an LTR column.
- **FP guards:** columns containing any date- or time-shaped value are skipped, as are
  `center`-aligned columns, rows with column spans, and RTL columns whose `start` is already the
  end edge for digits.

## unlinkedContactInfo — `Polish` — auto-measured
- **Method:** TreeWalker over visible text nodes for email addresses and phone numbers. Reported
  once per containing element.
- **Phone shapes:** a union of the real international forms, not the Korean one alone — a `+`
  country code with any grouping, the NANP `555-123-4567` / `(555) 123-4567`, and a national
  trunk-`0` number with either grouped (`02-1234-5678`, `020 7946 0958`, `01 42 68 53 00`) or
  single-block (`030 12345678`, `010-12345678`) subscriber digits. Every match must then hold
  `7`–`15` digits, the E.164 range.
- **Email:** Unicode-aware (`\p{L}`/`\p{N}`), so internationalized addresses with non-ASCII local
  parts and IDN domains are recognized, not only ASCII ones. A bare `@handle` has no local part
  and a host without a dotted TLD does not match.
- **FP guards:** digit boundaries on both ends stop the pattern starting inside a longer run — a
  bank account number such as `1002-123-456789` otherwise contains a phone-shaped substring — and
  a trailing-colon guard stops an opening-hours `09:00` being absorbed as another group. ISO and
  European dates, grouped amounts, ISBNs, IPs, semver strings, US ZIP+4, and SSN-shaped `3-2-4`
  runs are all excluded by the shapes plus the digit-count filter.
- **FP guards:** any text already inside an `a[href]`, plus `pre`, `code`, `kbd`, `samp`,
  `textarea`, and `option` scopes, are excluded. Placeholder attributes are never scanned because
  they are not text nodes.

## popupExceedsViewport — `Risk` — auto-measured
- **Method:** a visible `[role=menu]`, `[role=listbox]`, `[popover]`, `.dropdown-menu`, or
  `[data-ui-audit-popup]` panel at least 40px tall whose box extends past the viewport edge while
  neither the panel nor an ancestor scrolls vertically.
- **Reachability guard:** a panel that moves with the document is still reachable while the page
  has scroll room left, so the finding requires either a `position:fixed` ancestor chain or a
  remaining page scroll distance smaller than the overshoot. This is what separates it from
  `nonScrollableOverflow`, which requires `overflow:hidden|clip`.

## navCurrentUnmarked — `Risk` — auto-measured
- **Method:** a visible `nav`/`[role=navigation]` with three or more visible links where exactly
  one link's `pathname` equals `location.pathname`, and no link in that nav carries
  `aria-current`, `aria-selected="true"`, or an active/current/selected class on itself or its
  list item.
- **FP guards:** navs inside `footer`/`[role=contentinfo]` are excluded; more than one matching
  link means the comparison is not conclusive. A purely visual highlight with no programmatic
  marker is still reported — the state has to reach assistive technology too.

## disabledTab — optional advisory — auto-measured
- **Method:** a visible `[role=tab]` matching `[disabled]` or `[aria-disabled=true]`.
- **Note:** the shared `isExempt` helper drops disabled controls by design, so this rule reads the
  disabled state directly. Here it is the signal, not a reason to skip.
- **Severity:** `Polish`, never higher. Mainstream design systems document a disabled tab as a
  supported state, so whether the strip should carry one is a judgment call the team makes —
  the same reasoning that keeps `desktopHiddenNav` advisory.
- **FP guards:** tabs inside `aria-hidden`/`inert`/`hidden` subtrees are skipped.

## nestedTabs — `Polish` — auto-measured
- **Method:** a visible `[role=tablist]` inside a `[role=tabpanel]`.
- **Threshold:** presence. Two levels of one widget make it ambiguous which layer a click changes.

## flagAsLanguageIndicator — `Polish` — auto-measured
- **Method:** a control whose label, `aria-label`, `name`, `id`, or class matches a language
  vocabulary and that contains either a regional-indicator flag emoji pair or an `img`/`svg`/`use`
  whose `src`/`alt`/`href`/class matches `flag`/`국기`.
- **Vocabulary:** the defect is universal, so the vocabulary is too — `lang`/`language`/`locale`/
  `i18n` plus `langue`, `sprache`, `idioma`, `lingua`, `taal`, `språk`, `kieli`, `nyelv`, `język`,
  `jazyk`, `bahasa`, `ngôn`, `язык`, `мова`, `言語`, `语言`, `語言`, `언어`, `다국어`, `ภาษา`,
  `لغة`. An English-and-Korean list would only ever report English and Korean products.
  Word-boundary guards keep `landing`, `slang`, and `label` from matching.
- **Threshold:** presence of a flag cue in a language control. A flag names a country, not a
  language, so a shared language across countries leaves some readers without a flag of their own.

## accordionPanelScroll — `Polish` — auto-measured
- **Method:** an `[aria-expanded=true][aria-controls]` header whose referenced panel is visible,
  has `overflow-y:auto|scroll`, and overflows (`scrollHeight > clientHeight + 4`).
- **FP guards:** panels that are themselves dialogs, menus, or listboxes are excluded — a bounded
  scroller is correct there. A panel that grows to its content passes.

## missingModalBackdrop — `Risk` — auto-measured
- **Method:** Detects open modals (`[role=dialog]`, `[aria-modal=true]`) that lack a full-screen, semi-transparent z-index backdrop overlay to obscure background content.
- **Threshold:** presence of open modal without a fixed/absolute full-screen overlay behind it. A backdrop candidate must cover at least 90% of the viewport, have semi-transparent background/opacity, and sit below the modal by z-index (or same z-index but earlier DOM order).
- **FP guards:** ignores closed or invisible modals.

## freeformValueBadge — `Polish` — auto-measured
A badge promises a category from a small closed set (status, grade, type).
- **Method:** candidates are elements whose class token contains `badge`/`chip`/`pill`/`lozenge`
  or is a separated `tag`/`label` token, or that carry `[data-ui-audit-badge]`; each must also
  paint a pill (height `≤48px`, radius `≥2px`, and a fill or four-sided border distinct from the
  parent background). Badges are grouped into slots — table column, or parent signature.
- **Threshold:** a value shaped like a date/time, an amount, an email, a URL, or text over
  `badgeMaxChars` (20) / four words; **or** a slot with `≥8` distinct values across `≥8`
  records and a distinct ratio `≥0.8`.
- **FP guards:** interactive badges, removable input chips, badges inside buttons/comboboxes,
  counters and signed deltas (`12`, `99+`, `+12%`), and siblings under one parent (a tag list
  is one record's multi-valued field) do not count as an open set.

## invalidAriaState — `Risk` — auto-measured
- **Method:** every visible `aria-pressed`, `aria-checked`, `aria-expanded`, `aria-selected`
  attribute is compared against its token list (`true`/`false`, plus `mixed` for pressed and
  checked, and `undefined`).
- **Threshold:** any other value, including the empty string a template writes for a boolean
  `false` or `null` (`aria-pressed="${on}"`).
- **FP guards:** subtrees under `aria-hidden`, `inert`, or `hidden` are skipped.

## controlCutByScroller — `Risk` — auto-measured
- **Method:** for each visible control, the nearest ancestor with `overflow-x: auto|scroll` and
  real horizontal overflow; reports the control when its box crosses the container's visible
  width (`clientLeft` + `clientWidth`). Catches the fixed-width popover or panel whose last
  button slid out of view without a page-level overflow.
- **Threshold:** any part of the control past the visible edge (1px tolerance).
- **FP guards:** deliberate horizontal rails — `tablist`/`toolbar`/`menubar`/`listbox`
  containers, `scroll-snap-type`, content wider than 1.5× the box, and controls inside a table
  in the scroller — are skipped.

## readonlyLooksEditable — `Polish` — auto-measured
- **Method:** each visible `readonly` text input or textarea is compared with the first
  editable field of the same tag on the page: border width, style, color, and background.
- **Threshold:** all four equal, so the value the user cannot change reads as an input.
- **FP guards:** disabled fields, borderless transparent fields, and pages without an editable
  peer are skipped.
- **Suggested fix:** show the value as text (or a muted borderless field); if it is edited
  elsewhere, link there; if it has no value, drop the row.

## koreanButtonVerbForm — `Polish` — auto-measured
Optional team convention, enabled only by `auditConfig.copy.koButtonNounStyle: true`.
Korean verbs and verbal nouns are valid labels; this rule checks an explicitly chosen style.
- **Method:** the last Hangul word of each `button`/`[role=button]`/button-type `input` label,
  after trailing digits, punctuation, and emoji are stripped. Controls with another role (tab,
  menu item, switch) are skipped.
- **Threshold:** verb endings (`~합니다`, `~해요`, `~하세요`, `~하다`), `~하기`/`~되기`, a native
  verb stem + `기` (보기, 가기, 열기, 닫기, 내려받기), or `~함`/`~됨`.
- **FP guards:** `-음` is never matched (다음, 처음); box nouns ending in 함 (보관함, 편지함) and
  two-syllable 기 nouns (기기, 크기, 주기) pass; a record opener (below) is skipped; English labels
  are out of scope. Teams can allow
  specific words with `auditConfig.copy.koButtonAllow`. Natural standalone actions
  더보기, 닫기, 열기, 보기, 바로가기 always pass.
- **Suggested fix:** consider a noun (저장하기 → 저장, 서식 고치기 → 서식 수정, 고르기 → 선택,
  올리기 → 업로드) only if it preserves the action and
  product terminology. Keep Korean labels in Korean; a grammatical preference never
  justifies switching the product language. This is optional Polish, not conformance.

## buttonLabelPunctuation — `Polish` — auto-measured
- **Method:** every button label with letters. Flags a trailing `.`/`!`, a label longer than
  `copy.buttonMaxChars` (25), or a label whose text wraps onto a second line box.
- **FP guards:** a trailing `…`/`...` is the "opens a further step" convention and passes;
  icon-only controls are skipped.

**Record openers.** Both button-wording rules above skip a button that wraps a whole list row or
card: one with two or more visible block-level children holding text, stacked on separate lines (a
title over a meta line). Its text is the record's data, not an action label, so a date-only title
or a meta line ending in 수정하기 is not a wording finding. `genericConfirmLabel` reads only a
dialog's exact generic words and needs no such guard.

## genericConfirmLabel — `Polish` / `Risk` — auto-measured
- **Method:** a visible `dialog`/`alertdialog` offering both a generic affirmative
  (확인/예/네/OK/Yes) and a dismiss (취소/아니요/닫기/Cancel/No).
- **Severity:** `Risk` when the dialog copy (outside its buttons) names a destructive or
  committing action (삭제, 탈퇴, 해지, 결제, 제출, 복구할 수 없, delete, cannot be undone…);
  otherwise `Polish`.
- **FP guards:** a lone acknowledgement button asks nothing and passes.

## mixedSpeechLevel — `Polish` — auto-measured
- **Method:** splits each text block's own inline flow into sentences and classifies the final
  Hangul word as 합니다체 (`~니다`, `~니까`, `~십시오`) or 해요체 (`~요`, `~죠`).
- **Threshold:** each register in at least `copy.speechLevelMinEach` (2) sentences.
- **FP guards:** buttons, form options, code, and `footer`/`[role=contentinfo]` legal copy are
  excluded; nouns ending in 요 (필요, 중요, 개요) are not endings.

## mixedValueFormat — `Polish` — auto-measured
- **Dates:** counts valid numeric dates per family (`YYYY-MM-DD`, `YYYY.MM.DD`, `YYYY/MM/DD`,
  `NN/NN/YYYY`, `DD.MM.YYYY`) across the screen; two or more families is a signal. The Korean
  long form (`2026년 9월 11일`) is deliberately not a family — pairing it in prose with compact
  table dates is a design choice.
- **Empty values:** within one data table, two or more different placeholders from
  `-`, `–`, `—`, `N/A`, `없음`, `해당 없음`, `null`, `undefined`, … is a signal.

`data-ui-audit-copy-exempt="<reason>"` on an element or ancestor suppresses every rule in this
copy group; an empty reason does not.

---

## Button craft

Shared candidate set for the two button rules: visible, enabled `button`, `[role=button]`,
`input[type=button|submit|reset]`, and `a` whose class has a `btn`/`button` token. A control
with another widget role (tab, menu item, option, switch, checkbox, radio) is that widget,
not a button. A control nested in another button or link is part of it. Icon-only means no
visible letter or digit (sr-only text and `aria-hidden` glyphs do not count). The name is the
accessible name (see "Accessible names"), whitespace collapsed and case folded.

## buttonVariantSprawl — `Polish` (count) / `Risk` (same name) — auto-measured / visual-judgment
Too many button looks on one screen, or one action drawn two ways.
- **Method:** each candidate gets a signature: height and left/right padding in 2px steps,
  top-left radius (`pill` when it reaches half the height), own fill composited over what
  is behind it (`none` when it matches the surface), top border width and colour, label font
  size and weight (labelled buttons only). Colours are bucketed by 30° hue (gray below
  chroma 32) and lightness in quarters. Labelled and icon-only buttons are counted apart.
- **Threshold:** more than `button.maxVariants` (default `5`) distinct signatures of one kind
  → one `Polish` signal per kind, anchored on `html` (labelled) or `body` (icon-only), with
  each cluster's representative selector, signature, and count in `measured.clusters`.
  Two or more buttons with the same name, kind, and context whose look differs (fill, border,
  pill/rounded/square corners, bold/regular; size ignored) → `Risk` + `visual-judgment`,
  a required review, anchored on the rarer look.
- **FP guards:** state-bearing buttons (`aria-pressed`, `aria-selected`, `aria-checked`,
  `aria-expanded=true`, `aria-current`), buttons inside a selection widget (tablist,
  radiogroup, listbox, menu, menubar, segmented control), the hovered or focus-visible
  button, record openers (see `buttonLabelPunctuation`), boxes taller than 80px, unpainted
  `a` elements, and unpainted labelled buttons that are underlined or have under 4px of side
  padding (text links in button markup) are left out. Size does not split a name's look:
  a toolbar and a dialog footer may use different sizes. The same name is compared only
  within one context: a repeated row (`li`, `tr`, `[role=row|listitem|gridcell]`), a dialog,
  or the page. A row's 「삭제」 is quieter than the toolbar's bulk 「삭제」 by convention, and a
  dialog's confirm button outranks the page button that opened it.
  `data-ui-audit-variant-exempt="<reason>"` on a button or ancestor removes it from both
  checks; an empty reason does not.
- **Limits:** a deliberate design system with three variants in three sizes has nine
  signatures and fires; raise `button.maxVariants` for such a product rather than exempting
  buttons. Hover and focus colours are not part of the signature.
- **Source:** Impeccable `skill/reference/distill.md` (three button variants cover 90% of
  needs) and `operate.md` (same action, same look). Signature and clustering are ours.

## duplicateActionInGroup — `Polish` — auto-measured
Two controls for the same action in one group.
- **Method:** candidates are the button set above plus `[role=menuitem]`. Each is assigned to
  its nearest group, walking up from its parent: a repeated row (`li`, `tr`, `[role=row]`,
  `[role=listitem]`, `[role=gridcell]`), `[role=toolbar]`, `[role=group]`, `form`, `dialog`,
  `[role=dialog|alertdialog]`, `[role=menu]`, `article`, or a card (class token `card`, an
  outer box-shadow, or a visible border on all four sides). The walk stops at `main` and
  `nav`; a button with no group is skipped. Keys: the name (must hold a letter or digit,
  `\p{L}`/`\p{N}`, so Korean counts), and the icon (`svg use` href, an icon-font class, or an
  `img` src) together with `title`.
- **Threshold:** two or more buttons in one group sharing a key → one signal per key, anchored
  on the second button, with the group and member selectors. A pair found by both keys is
  reported once.
- **FP guards:** buttons on the faces of a CSS 3D widget (an ancestor with `transform-style:
  preserve-3d`, such as a CAD view cube that repeats each corner on every face sharing it) are
  one control seen from several sides; every button-craft rule skips them.
- **FP guards:** the row comes first, so each row's own 「삭제」 is that row's action, not a
  duplicate. Page-level repeats outside any group (a header and a hero CTA) are not compared.
  `data-ui-audit-duplicate-exempt="<reason>"` on a button or ancestor.
- **Limits:** a dialog's header close icon and footer 「닫기」 in one dialog or form share a
  name and fire; that is the duplicate this rule names. Different names for one action
  ("Check" when Save already validates) stay a scrutiny-checklist item.
- **Source:** Impeccable `repeated-container-text` (`crates/core/src/browser/text_collectors.rs`,
  `crates/core/src/checks/text_rules.rs`), reshaped from repeated container text to button
  names and icons; the original counts English words only.

## selectionWeightShift — `Polish` — auto-measured
A selected item drawn in a different font weight than its unselected neighbours. Bold text is
wider, so each selection change resizes the item and pushes the items beside it.
- **Method:** groups are `[role=tablist|radiogroup|toolbar|listbox|menubar]`, `nav`,
  `[data-ui-audit-selection-group]`, and `.segmented-control`/`.segment-control`/`.seg`/
  `.segmented`. Items are the group's own tabs, radios, options, menu items, buttons, and
  links (not those of a nested group, not the inner parts of an item) with visible text.
  Exactly one item must be selected (`aria-selected`, `aria-pressed`, or `aria-checked` =
  `true`, or a non-`false` `aria-current`). Its peers are the items that share its row
  (vertical overlap over half the shorter height). Weight is the computed `font-weight` of
  the element holding the first visible text node.
- **Threshold:** a peer whose weight differs from the selected item's by 100 or more.
- **FP guards:** a fixed box: all row items within 1px of the same width and each one sized
  from outside its label (a `min-width`, a non-`auto` `flex-basis`, `flex-grow`, a grid
  parent, or an inner box at least 1px wider than its content, which a set `width`
  produces). A reserved bold width: a non-empty `::after`/`::before` `content` on the item or
  its text element that is hidden, zero-height, or transparent (the `content: attr(data-label)`
  trick); an icon glyph or an underline bar in a pseudo-element does not count. A stacked list (a sidebar
  nav) has no peer on the selected item's row and is skipped. A breadcrumb (`aria-label` or
  class naming bread/crumb/경로/현재 위치) marks a location, not a pick, and is skipped. `data-ui-audit-weight-exempt=
  "<reason>"` or `data-ui-audit-layout-exempt=true` on the group.
- **Limits:** a formatting toolbar whose 「B」 button is bold by design and happens to be the
  one pressed item fires; exempt that toolbar. Selection marked only by an `active` class is
  not read.
- **Source:** user rule (selection by colour and outline, not weight); the
  scrutiny-checklist "Motion & affordance nuance" selection bullet.

<!-- unit B: glyphAsIcon, crampedButtonLabel, iconLabelMisalign -->

## glyphAsIcon — `Polish` — auto-measured
A control whose icon is a text glyph or emoji instead of an icon from the icon set. The glyph
takes its shape, weight, and baseline from whatever font resolves it, so it never matches the
real icons beside it.
- **Method:** every visible `button`, `[role=button]`, `a[href]`, `[role=tab]`,
  `[role=menuitem*]`, `summary` (outermost only) with no visible `svg`/`img` and no CSS
  `mask-image`/`background-image: url()` icon. The visible text is read from painted text nodes
  (sr-only text is skipped; an `aria-hidden` glyph still counts because it is painted). When the
  control has no text, `::before`/`::after` `content` of the control and its first children is
  read instead.
- **Threshold:** after removing variation selectors, ZWJ, and skin-tone modifiers, 1–2 code
  points, every one a Unicode symbol (`\p{S}`: arrows, shapes, `× ✕ ☰ ⋮ ▸ + −`) or an icon-like
  punctuation mark (`… ‹ › « » · • - – — *`). Emoji count; `measured.emoji` marks them.
- **FP guards:** any letter or digit (page numbers, `B` for bold, `가`) passes. Private Use Area
  code points (U+E000–U+F8FF) and fonts whose family names `Material Symbols`,
  `Material Icons`, or `icon` are icon fonts and pass. Footnote back-references (`sup`,
  `role=doc-backlink`/`doc-noteref`) pass. `data-ui-audit-glyph-exempt="<reason>"` exempts.
- Source: Impeccable `skill/reference/craft-floor.md` (skill-ban-glyph-icons).

## crampedButtonLabel — `Polish` — auto-measured
A painted button whose label nearly touches its own edge.
- **Method:** every visible `button`, `[role=button]`, and non-inline `a[href]` (outermost) with
  letter or digit text. The button counts as painted on a side when its fill (alpha > 0.1 and
  composited ≥ 3 RGB units away from what is behind it) or a visible ≥ 1px border bounds that
  side; a border-only button needs two such borders. The content box is the union of the label's
  `Range.getClientRects()` and visible `svg`/`img` boxes; the inset is measured from it to the
  inside of the border box.
- **Threshold:** inset beside the label `< max(8px, 0.5 × font-size)` or above/below
  `< max(4px, 0.3 × font-size)`, and the declared padding on those sides is short too (a line box
  tighter than the font's ascent+descent pushes the text rect toward an edge whose padding is
  generous). Horizontal is reported first.
- **FP guards:** unpainted text buttons and icon-only controls are skipped; label overflow
  (`scrollWidth > clientWidth`) is `textClip`'s finding and skipped here. The browser's own
  button (outset border, `1px 6px` padding) is the platform look and skipped. A near-square
  button (aspect 0.75–1.34) holding one or two characters is an icon-like key and skipped. A
  full-bleed band is not checked beside the text. `data-ui-audit-padding-exempt="<reason>"`
  exempts.
- Unlike the source, buttons of any height are measured; the source skips boxes 30px tall or
  less because it measures every box, not only buttons.
- Source: Impeccable `crates/core/src/browser/quality.rs` (cramped-padding).

## iconLabelMisalign — `Polish` — auto-measured
An icon beside a button, link, or menu label that sits a few pixels above or below the letters.
Box-centring centres the line box, but the eye compares the icon with the letters.
- **Method:** in every visible control (`glyphAsIcon`'s set), each top-level `svg` 8–36px or
  `img` 8–32px with aspect 0.55–1.85 is paired with the nearest text run whose first line is
  horizontally disjoint (gap −2…18px) and within 6px vertically, at 10–48px font size. Icon ink is
  `svg.getBBox()` mapped through `getScreenCTM()` and clipped to the svg box; otherwise the box.
  The label's baseline comes from the Range line rect and canvas `fontBoundingBoxAscent`; the
  optical band of that line is:
  - Hangul-dominant label: ink middle of `한` (measured within 0.5px of the cap-height middle
    and of real labels such as 설정, 저장 at 16px in Segoe UI/Malgun Gothic, so one point is used);
  - all-caps (`text-transform: uppercase` or every Latin letter upper case) or digits only:
    cap-height middle of `H`;
  - mixed case: anywhere from the `x` x-height middle to the cap-height middle.
- **Threshold:** icon ink centre outside the band by 1.5–5px. Beyond 5px the offset is treated
  as deliberate.
- **FP guards:** an icon centred within 2px on a wrapped label or a title+subtitle stack passes.
  Circular `img` avatars (radius ≥ 45% of the short side), super/subscript icons (≤ 13px with
  `vertical-align` super/sub/top/text-top), icons with a non-translation `transform` (a rotated
  chevron), and icons under a running animation are skipped. Icon-font text (ligature names, PUA
  code points) is an icon, not a label. One finding per control.
  `data-ui-audit-icon-align-exempt="<reason>"` exempts.
- **Limit:** `img` ink is its box; a raster icon with uneven padding is judged by its box.
  Font metrics are read from a canvas with the label's computed font, so a web font that has
  not loaded yet is judged by its fallback face.
- Impeccable keeps this as an instrument rather than a defect, so it stays an optional
  advisory here.
- Source: Impeccable `crates/core/src/instrument/optical.rs` (optical.icon-text).

## Effects and chrome colour

Rules in this group take a reasoned exemption on the element or an ancestor:
`data-ui-audit-shadow-exempt` (`decorativeShadow`), `data-ui-audit-motion-exempt` (`motionAtRest`,
`transitionScope`), `data-ui-audit-chrome-exempt` (`tintedChrome`), `data-ui-audit-theme-exempt`
(`darkThemeNativeControls`). An empty reason does not exempt.

## decorativeShadow — `Polish` — auto-measured
A resting shadow used as decoration rather than elevation.
- **Method:** every visible element with a computed `box-shadow`, parsed per layer (colour, x, y,
  blur, spread, `inset`). The focused element and its ancestors are skipped, so a focus ring drawn
  with `box-shadow` never counts. Ink = layer alpha × the element's cumulative opacity.
- **Threshold:** one of three kinds, reported in `measured.kind`:
  - `glow`: a layer with offset ≤ 2px, colour chroma ≥ 30, blur × ink ≥ 3px, whose chromatic layers
    lift the surface behind by ≥ 20 channel units (0.5 × ink × largest channel difference, summed).
  - `hard-offset`: blur 0, spread ≥ 0, offset ≥ 4px on either axis, ink > 0.1.
  - `thin-border-wide-shadow`: three or more cards of one row (same parent or grandparent, tops
    within 8px, sizes within 25%) that each draw a hairline (≤ 1.5px, alpha ≥ 0.28, on two or more
    sides) plus a halo layer with alpha ≥ 0.12 and blur ≥ 32px (a negative spread pulls the blur in).
    Reported once per row.
- **FP guards:** inset layers never count. A glow whose lit area exceeds twice the element's area is
  the light of an indicator (a status dot), not a surface treatment. Neutral elevation shadows, a
  single card or popover with border plus halo, and tight resting shadows pass.
- **Limits:** a black halo on a near-black page still counts toward the hairline-halo kind; the
  rule reads the shadow, not whether it shows.
- Source: Impeccable `crates/core/src/checks/rules.rs` (dark-glow), `checks/hard_offset_shadow.rs`,
  `checks/measures.rs` (gpt-thin-border-wide-shadow).

## motionAtRest — `Polish` — auto-measured
Motion still running on a resting screen.
- **Method:** `document.getAnimations()` filtered to `playState === 'running'` on a visible target
  (pseudo-element targets keep their `::before`/`::after` in the selector).
- **Threshold:** `infinite` — an infinite iteration count on a target outside
  `[aria-busy=true]`, `role=progressbar`, `role=status`, or `<progress>`. `overshoot` — any easing
  of the animation (effect timing, keyframes, or the element's `animation-timing-function` for that
  name) is a `cubic-bezier` with y1 or y2 outside [−0.1, 1.1] or a `linear()` stop outside [0, 1],
  or the animation name contains bounce, elastic, wobble, jiggle, or spring.
- **FP guards:** a finite, non-overshooting entrance animation passes. A loading indicator inside a
  busy/progress/status region passes; the fix for one outside is to add that role, not to remove it.
- **Limits:** only animations running at audit time are seen; one that starts on hover or after a
  delay is out of reach, as are canvas and JS-driven (`requestAnimationFrame`) motion.
- Source: Impeccable `checks/html_patterns.rs` (bounce-easing), `checks/css_scan.rs`
  (pulsing-dot), generalised from CSS text to the running DOM state.

## transitionScope — `Polish` — auto-measured
Transitions that animate too much, the wrong properties, or too slowly.
- **Method:** computed `transition-property`/`-duration`/`-timing-function` on interactive elements
  (links, buttons, fields, `summary`, ARIA widget roles, focusable `tabindex`) and panels (`dialog`,
  `aside`, `nav`, `details`, menu/listbox/tabpanel roles, `*panel*`/`*drawer*`/`*sidebar*`/`*popover*`
  classes). The lists repeat cyclically as CSS does; a property with 0s duration is ignored.
- **Threshold:** `all` — `transition-property` includes `all`. `layout` — it names width, height,
  top, left, right, bottom, `inset*`, `margin*`, or `padding*`. `slow` — an interactive element's
  longest duration exceeds 300ms. `overshoot` — a transition easing that overshoots (same test as
  `motionAtRest`).
- **FP guards:** panel durations are not capped (a drawer may take longer than a press). Elements
  sharing a tag, class, and transition are reported once with a count.
- Source: Vercel WIG (Animation: "Never `transition: all`", "Animate `transform`/`opacity` only");
  Impeccable `skill/reference/operate.md` (150–250ms), `skill/reference/animate.md` (layout-driving
  properties).

## tintedChrome — `Polish` — auto-measured
Screen chrome painted with a hue: page ground, landmarks, large panels, their borders, and secondary
buttons. Hue belongs to data, status, and the one primary action.
- **Method:** chroma = `max(r,g,b) − min(r,g,b)` (0–255) of the composited colour. Cream = every
  channel ≥ 209, R ≥ G ≥ B, and R − B ≥ 6. Checked parts:
  - page ground: `body`'s composited background.
  - `header`, `nav`, `aside`, `main`, `footer`, `banner`/`navigation`/`complementary`/`toolbar` roles,
    and any element covering ≥ 10% of the viewport area: its own fill when it differs from what is
    behind it, otherwise its border sides (≥ 1px, alpha ≥ 0.28).
  - buttons inside one group (toolbar, form, dialog, `[data-ui-audit-action-group]`, `*card*`,
    `*toolbar*`) with a hued fill.
- **Threshold:** chroma ≥ 12 or cream. Buttons: two or more hued buttons in one group; the
  `[type=submit]` (else the most saturated) is the primary and the others are reported. When all
  share one fill, the message says none reads as primary.
- **FP guards:** status and data (`role=status|alert`, `[aria-invalid=true]`, badge/chip/tag/pill
  classes, `[data-status]`, anything inside `svg`/`canvas`), selected items (covered by
  `chromaticSelectionFill`), media, form fields, and table internals are skipped. A full-viewport
  translucent fixed layer is a scrim. A border whose brightest channel is below 64 (gray-900
  `#111827`) shows no hue at hairline width. Switch, checkbox, radio, tab, and option buttons paint
  state. A button whose 30° hue bucket also fills or colours a data chip on the screen carries data
  colour. A red-family button labelled or classed as destructive (delete, remove, danger, 삭제…) is
  a semantic colour.
- **Limits:** Tailwind `gray-900` and `slate-200` or darker panels (chroma 14–29) are reported as
  tinted; that is the intent (neutral means zinc/neutral/stone), so baseline them if the product
  chose blue-gray.
  Gradient and image backgrounds are not read.
- Source: Impeccable `crates/core/src/browser/page_checks.rs` (cream-palette; the cream test is its
  `is_cream_color` warmth floor of 6, not the looser near-cream 2 used only after a cream body is found).

## darkThemeNativeControls — `Polish` — auto-measured
A dark page whose native parts stay light.
- **Method:** the page ground is `body`'s composited background, or, when `body` and `html` paint
  nothing, the fill of an element within three levels that covers ≥ 90% of the viewport (an SPA
  root). Dark = relative luminance < 0.2.
- **Threshold:** `html` computed `color-scheme` lacks `dark` and no `<meta name=color-scheme>`
  names `dark`; or a visible `select`, `textarea`, or text-like `input` has a composited
  background with luminance > 0.6.
- **FP guards:** checkbox, radio, range, colour, file, and button-type inputs are skipped.
- Source: Vercel WIG (Dark Mode & Theming: `color-scheme: dark` on `<html>`, explicit colours on
  native `<select>`).

## Region layout

<!-- unit D: nestedCards, nestedRadiusMismatch, headingRhythm, clippedPopup -->

## nestedCards — `Polish` — auto-measured
A box drawn as a card inside another card: two frames around one group.
- **Method:** a box is card-like when it is rounded or casts a shadow (alpha ≥ 0.05) and either
  shows an edge on three or more sides (a border ≥ 0.5px whose colour, composited over the box's
  fill, is ≥ 8 on one channel away from the surface under it, or an outer shadow reaching ≥ 1px
  past that side, counting half the blur) or has a fill > 3 on one channel away from that surface
  (any background image counts as a fill). An inner card is a card-like box that also shows a
  border or a shadow (a fill alone does not count), holds ≥ 10 characters, is at least 50×30px,
  and is not `absolute`/`fixed`. The nearest card-like ancestor that is not the page frame is
  its outer card. Only the innermost flagged box is reported.
- **Threshold:** any inner card with an outer card.
- **FP guards:** popups and composite controls (`role=menu|listbox|tablist|radiogroup|toolbar`,
  `[popover]`, a dropdown/popover/tooltip/menu/modal/dialog class word); pill or one-line label
  boxes (radius ≥ height/2 − 0.5, or one line of text); a field box around one input/select (plus
  at most one short button row); a frame whose media covers ≥ 60%; a chart figure (svg/canvas
  ≥ 40% with a caption ≤ 140 chars); an output block (≥ 60% preformatted text) and a media player;
  a band touching three of the outer card's inner edges (±1.5px) or a corner tab in a clipped
  column; a row of three or more links/buttons on one line, or a box inside a horizontal
  scroller; the dialog itself or the first card inside one; an outer box spanning the viewport
  width and ≥ 75% of the document height (the page frame). `data-ui-audit-card-exempt="<reason>"` or `data-ui-audit-layout-exempt=true`.
- **Limit:** product mockups drawn as nested panels report like real cards.
- Source: Impeccable `crates/core/src/browser/page_checks.rs` (`check_layout`).

## nestedRadiusMismatch — `Polish` — auto-measured
A rounded box inside a rounded box whose corners are not concentric: the gap bulges at the corner.
- **Method:** child 24–1280px wide and ≥ 24px tall, largest corner radius ≥ 6px and < 45% of its
  short side, with a visible boundary (two or more drawn border sides, a framing shadow, a
  background image, replaced media, or a fill > 16 away from the parent's colour). Parent: one of
  the three nearest ancestors, at least 6px larger on each axis and containing the child, with a
  visible boundary and a largest radius ≥ 8px and < 45%. Radii are per corner, scaled like CSS
  when they overlap; elliptical and non-square percentage corners are skipped, and so are boxes
  under a non-translation transform. Per corner the inset is `min(dx, dy)` between the two border
  boxes, used only when 4–24px with `|dx − dy| ≤ 2.5` and ratio ≤ 1.35; expected inner radius =
  `outer − inset`, excess = `inner − expected`, diagonal ratio = `√2 + ((inner − outer)/inset)(√2 − 1)`.
- **Threshold:** a corner clashes when `inset ≤ outer − 2` and either (`inner ≥ outer − 0.5` and
  excess ≥ 3) or (not a small near-pill control, diagonal ratio ≥ 1.28 and excess ≥ 4); a child
  centred with equal side gaps (≥ 80px wide) also clashes when `inset ≤ outer + 3.5`,
  `inner ≥ outer − 0.5` and excess ≥ 4. Two or more clashing corners report, once per parent (the
  worst child), with the fix value `inner = outer − inset`.
- **FP guards:** a gently stepped radius (excess < 3) and pills/circles (radius ≥ 45% of the short
  side) stay quiet; a transparent wrapper is not a parent. `data-ui-audit-radius-exempt="<reason>"` or `data-ui-audit-layout-exempt=true`.
- Source: Impeccable `crates/core/src/instrument/optical.rs` (`nested_radius_pass`).

## headingRhythm — `Polish` — auto-measured
A section heading sitting closer to the block above than to the content it introduces.
- **Method:** `h2`–`h4` and `[role=heading]` with `aria-level` 2–4 (default 2), in flow (not
  absolute/fixed/sticky), ≥ 3 characters, not run-in (`display:inline`), not in a quotation, and
  not drawing its own top edge. Below = gap to the nearest following block (leaving the heading's
  box through its bottom padding unless that box ends visibly or is one of a run of like boxes;
  never into a sibling landmark or out of `main`). Above = gap from the end of the content of the
  nearest preceding block to the heading cluster; an eyebrow, kicker or touching subtitle above
  the heading (one line, ≤ 80 chars, smaller, uppercase, tracked, or set apart by colour, italics
  or a lighter weight) joins the cluster, and a preceding block that paints no bottom edge lends
  its bottom padding to the gap. Empty spacer boxes count as gap.
- **Threshold:** below 6–160px, and either crowded (`above < 0.75 × below` and `below − above ≥ 12`)
  or even under prose (`above ≤ below + 0.5` when the block above ends in running prose: ≥ 80
  chars on ≥ 2 lines, body-size, at least half the heading's width). Reported only when two or
  more headings on the page match.
- **FP guards:** headings inside a card shorter than 200px; a block above that separates itself
  (an `hr` or a line ≤ 4px, a picture, a full-width bottom border outside a frame, a heading
  stacked above); a wrapper that draws a top edge between the heading and the block above.
  `data-ui-audit-heading-exempt="<reason>"` or `data-ui-audit-layout-exempt=true`.
- **Limit:** a section title that is neither a heading element nor `role=heading` is not seen;
  content drawn in a shadow root counts as an empty spacer.
- Source: Impeccable `crates/core/src/browser/page_checks.rs` (`check_heading_rhythm_dom`).

## clippedPopup — `Risk` — auto-measured
A menu, listbox, tooltip or dialog cut off by an `overflow: hidden|clip` ancestor.
- **Method:** each visible `absolute`/`fixed` element that is, or holds a visible, `dialog`,
  `role=menu|listbox|tooltip|dialog|alertdialog` or `[popover]` layer (not `:modal`, not
  `:popover-open`: the top layer escapes every clip). Walking up from it, a clip applies only once
  the walk reaches the layer's containing block (a positioned or transformed ancestor for
  `absolute`; a transform/perspective/filter/backdrop-filter/contain/container/will-change
  ancestor for `fixed`, so a fixed layer under none of these is never clipped). The nearest
  ancestor with `overflow-x` or `overflow-y` `hidden|clip` is the clipping container; its clip box
  is its padding box.
- **Threshold:** the layer's box passes the clip box by more than 1px on a clipped axis.
- **FP guards:** a scroller met first (`overflow: auto|scroll`) owns the layer (reachable by
  scrolling) and stops the walk; a clip that does not cut the layer lets the walk continue to an
  outer one, so only the nearest cutting clip reports; a page-level clip (`body`, or a box spanning
  the viewport width and the document height) is the viewport edge that `popupExceedsViewport`
  measures; carousel/slider/ticker/scroller/viewport names on the container, its children or the
  layer, `aria-roledescription` carousel/slide, and decorative layers (`aria-hidden`,
  `role=presentation`, decor/bg/overlay names with no text or control) are skipped.
  `data-ui-audit-clip-exempt="<reason>"` or `data-ui-audit-layout-exempt=true`.
- Source: Impeccable `crates/core/src/browser/element_checks.rs` (`check_clipped_overflow`).

<!-- unit E: edgeNearMiss -->
## edgeNearMiss — `Polish` — auto-measured
- **Method:** collects measuring units: a text block (the element's own text plus inline phrases,
  read from `Range.getClientRects()`; its left/right edge and baseline come from the first line
  box), a picture (`img`/`svg`/`canvas`/`video` border box), a painted box (background, border or
  shadow; border box) and a form control. Two units are related only inside the same visual
  container (nearest painted box or `<button>`), the same `header`/`footer`/`aside`, the same
  table and the same positioned layer, and neither contains the other.
  - **Column:** vertical gap ≤ `clamp(3×font, 48, 160)`px and horizontal overlap → compares
    left and right edges.
  - **Row:** horizontal gap ≤ `clamp(2.5×font, 40, 120)`px and vertical overlap ≥ 40% of the
    smaller height → box–box top and bottom (height ratio ≤ 2.5, both ≥ 32px; bottom only between
    the same kind), text–text baseline (both one line, gap ≤ 32px, same font family and size, so
    the first line box's bottom stands for the baseline).
  - A pair that meets on any compared edge passes. The element holding fewer others on its line
    moves (then the smaller, then the later); one finding per element and axis, naming the edge,
    the offset, the direction and the anchor.
- **Threshold:** offset `1`–`4`px. A 1-vs-1 pair with no third element on the anchor's line
  (within `0.5`px, inside a 240px neighbourhood) reports only from `3.5`px. Against an established
  line a structural box (≥ 120×36, outside tables, not a control or link) reports up to `16`px.
- **FP guards:** a list item against the text that leads it (the indent is the design); column
  items centred together (centres within 0.75px, also when only one is centred); boxes side by
  side whose centres meet; two lines each held by other elements (a stagger is a pattern); a
  column edge set by a row predecessor (a sibling ≤ 32px before it on its row: always in a flex
  row or inline flow, in a grid only when no line is established); a painted pill hung left of a text column whose own text sits on that column;
  ragged right of left-aligned text and either side of centred text (no reading); icon-sized
  pictures (≤ 32×32), checkboxes, radios, sliders, `position:absolute|fixed`, rotated or scaled
  elements, inline phrases in prose, left-border-only guide rails, units clipped more than half by
  a scroller; a vertical offset `misalignedRowItems` already reports (adjacent siblings, centres
  1.5–6px apart). Exempt with `data-ui-audit-edge-exempt="<reason>"` (an empty reason does not
  exempt) or `data-ui-audit-layout-exempt=true`.
- **Limits:** boxes, not glyph ink, so a 1–2px optical side bearing or a round glyph's overshoot
  is invisible to it; baselines between different font sizes are not compared; Impeccable's
  page-wide grid-line and column-top passes are not ported.
- Source: Impeccable `crates/core/src/instrument/align.rs` (Impeccable keeps it as an instrument,
  not a rule; this port is an optional advisory).

## Runner probes: hover, reduced motion, script errors

<!-- unit H: hoverLayoutShift, hoverStateContrast, iconButtonNoTooltip, tooltipVerbose, reducedMotionIgnored, scriptError -->

These run in `audit-chrome.mjs` with trusted input or CDP emulation, not in `audit.js`, so they
are absent from `rulesExpected`; the cell's `hoverProbe`, `reducedMotionProbe`, and
`scriptErrors` objects are their coverage proof. The three hover rules ride on the
`missingHoverFeedback` pass: same targets, same desktop fine-pointer cells, same whitelist and
`baseline` (rule + selector) handling. Before reading either side of a hover, the probe finishes
running CSS transitions, so it compares the rest state with the state the user ends up seeing.

## hoverLayoutShift — `Polish` — auto-measured
A hovered control that grows, lifts, or pushes its row.
- **Method:** at rest, record the target's box and computed transform (`transform`,
  `translate`, `scale`), its parent's box, and the boxes of siblings that share its row
  (vertical overlap). Hover with the trusted pointer and read them again, corrected for scroll.
- **Threshold:** target width/height change > 0.5px; a sibling or the parent moving or resizing
  > 0.5px; the transform translating > 0.5px or scaling by any amount (> 0.001); the target moving
  > 0.5px without a transform (relative offsets).
- **FP guards:** a child's transform (an icon nudging inside the button) does not count; an
  absolutely positioned reveal does not move neighbours. A target or neighbour moved by its own
  running animation (a pulsing badge, a spinner) is left out of the comparison; CSS transitions
  are finished only on the target's row and ancestors and the previous target's, so a
  transition-timed toast or carousel elsewhere keeps its clock. `data-ui-audit-hover-exempt="<reason>"`
  on the target or an ancestor exempts it; an empty reason does not.
- **Conflict:** Impeccable `skill/reference/animate.md:65` allows hover motion that keeps the
  hovered box still and lets a child move; this rule matches that, and goes further by flagging
  any self-transform (house taste: hover changes colour or outline only). Source of the
  checklist item: `scrutiny-checklist.md` "Motion & affordance nuance".

## hoverStateContrast — `Fail` — auto-measured
WCAG 1.4.3 applies to every state, hover included.
- **Method:** each visible text element inside the target (letters/digits, not sr-only) is
  measured at rest and while hovered with the `effectiveContrast` formula: foreground composited
  on the resolved background, 4.5:1 (3:1 for ≥24px or ≥18.66px bold), `auditConfig.contrast`
  overrides. The probe renders the text and background pixels from the root down, so element and
  ancestor `opacity` is resolved exactly instead of being sent to review.
- **Threshold:** hover ratio below the minimum → `Fail`. A hover that adds a background image,
  filter, backdrop filter, blend mode, or mask → `Risk` + `needs-visual` (required review).
- **FP guards:** text that `effectiveContrast` already reports at rest (below the minimum or
  unresolved paint, opacity and inset shadow included) is skipped. A hover inset shadow (a hover
  ring) is ignored. Text that appears only on hover (a tooltip inside the button) is not measured.
- Source: Impeccable `crates/core/src/checks/rules.rs` `check_hover_contrast` (static `:hover`
  cascade); here measured on the real hover.

## iconButtonNoTooltip — `Polish` — auto-measured
An icon-only button that never says what it does.
- **Method:** a `button`/`[role=button]` hover target with no visible letter or digit (sr-only
  text and `aria-label` do not count; a glyph such as `⋯` or `×` is still an icon) is hovered,
  then polled every 100ms up to 800ms from hover start, covering the usual 300–700ms tooltip delay.
- **Threshold:** none of: a non-empty `title` on the button, an ancestor, or a descendant
  (`svg > title` too); an `aria-describedby` target that is visible with text; a `[role=tooltip]`
  that became visible; a `[popover]` that opened; a floating layer with text that appeared
  (a Radix/Floating UI/Tippy/Popper portal or a `[role=menu]`, the hover-card and flyout shape
  that names a toolbar group without `role=tooltip`).
- **Cost guard:** after three icon buttons in one cell showed nothing for the full 800ms, the rest
  get a single 100ms poll (`hoverProbe.tooltipWait` records it). The waits in one cell stop at 15s
  in total; buttons after that are left unchecked, not flagged, and the probe becomes
  `incomplete` (`hoverProbe.tooltipUnchecked`).
- **FP guards:** a button that paints nothing (no glyph, element, background image, or
  pseudo-element content) is left to `emptyInteractiveTarget`.
  `data-ui-audit-tooltip-exempt="<reason>"`. A custom tooltip without
  `role=tooltip`, `aria-describedby`, or `popover` is not recognised (limitation); give it
  `role=tooltip`, which assistive technology needs anyway.

Every hover rule hovers a point of the control that hit-testing reaches (the centre, then a 3x3
grid inside its box). A control that another layer still covers after three 150ms retries is
skipped and listed in `hoverProbe.covered`/`coveredTargets` instead of failing the cell: a
pointer cannot hover what it cannot reach (a view cube's back faces, a closing flyout). When half
or more of the targets stay covered (an onboarding dim, a cookie wall), the probe is `incomplete`
with the covering element in its reason, never a silent pass.

## tooltipVerbose — `Polish` — auto-measured
A tooltip that explains instead of naming.
- **Method:** the tooltip found for an icon-only button (its `title`, a visible `role=tooltip`,
  or an `aria-describedby` target), and the `title` of every other hover target, which needs no
  wait. Rendered tooltips also give a line count (box height over line height).
- **Threshold:** any of: two or more sentences (a full stop, `!`, `?`, or a Korean sentence
  ending such as 니다/세요/어요 followed by more text); more than 30 characters when Hangul makes
  up 30% or more of the letters, otherwise more than 60; more than 2 lines. A line without a
  sentence ending is a list item, so a name plus a shortcut line passes.
- **Calibration:** the bimax editor's 332 Korean tooltip and title strings have a median of 5
  and a 90th percentile of 23 characters; the strings this rule flags (about 5%) are the 2-3
  sentence explanations of 34-79 characters.
- **FP guards:** a hover card, popover, or menu (the hover-layer cue) is help opened on
  purpose, where sentences belong, and is not measured. The same text is reported once per
  cell. `data-ui-audit-tooltip-exempt="<reason>"`.
- **Fix:** the action or object name as a noun phrase without a full stop, plus a shortcut;
  move the explanation to a help popover behind a `?` icon beside the control.
- Source: Vercel WIG (short, scannable labels); Microsoft and Material tooltip guidance (brief
  labels, no sentence for a fragment).

## reducedMotionIgnored — `Risk` — auto-measured
Long or endless motion that keeps running when the user asked the system for less.
- **Method:** after every rule, probe, and screenshot in an `adaptation: none` cell (before the
  destructive Escape probe), emulate `prefers-reduced-motion: reduce` alongside the cell's colour
  scheme, wait two frames + 50ms, then read `document.getAnimations()`. The media is restored
  before Escape.
- **Threshold:** a running animation with infinite iterations or an active duration > 5s on a
  visible element. One finding per element, with animation names, iterations, and animated
  properties.
- **FP guards:** busy indicators inside `[aria-busy=true]`, `[role=progressbar]`, or
  `[role=status]`; paused animations; whitelist; `data-ui-audit-reduced-motion-exempt="<reason>"`.
  Motion driven by `requestAnimationFrame`, canvas, or video is invisible to `getAnimations()`
  (limitation).
- Source: Vercel WIG (Animation: honor `prefers-reduced-motion`; loops > 5s; muted decorative
  loops stop under reduced motion).

## scriptError — `Risk` — auto-measured
An uncaught exception or unhandled promise rejection while the cell loaded and was measured.
- **Method:** CDP `Runtime.exceptionThrown` from navigation to the end of the cell. Message (first
  line), URL, line, column, count, and whether it came from a promise go in `measured`; the same
  message is reported once per cell.
- **Selector:** `uncaught:<message, first 120 chars>`, so a known error can be baselined by
  rule + selector.
- **FP guards:** caught errors and `console.error` are not exceptions. React's recoverable
  hydration errors (#418, #419, #422, #423, #425) and an interrupted media `play()` become an
  optional `Polish` advisory. Ad-tech vendor errors are not separated, because an app's own
  bundle often comes from another origin too (a CDN, a dev server beside a backend page)
  (limitation; suppress a known one with a `baseline` entry).
- Source: Impeccable `crates/core/src/script_errors.rs`.
