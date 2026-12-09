# UI Audit — Scrutiny Checklist (judgment layer)

This is the **taste layer**, not the detector. `scripts/audit.js` already MEASURES
contrast, overflow, overlap, collapse, clipping, tap targets, focus leaks, CLS,
broken media, and design-system drift (see `references/audit-rules.md`). Do **not**
re-apply those by eye. This file covers what only judgment can settle, applied
*after* you have the audit's measured findings in hand.

Severity words, used the same way the runner uses them:

- **`Fail`** — broken now for some user in this cell: unreadable, unreachable, clipped, or lying
  about state.
- **`Risk`** — works in this cell but breaks with real data, state, locale, viewport, or input, or
  misleads enough to cost a wrong action.
- **`Polish`** — functional and honest, but unpolished: it costs attention, not correctness.

**A measured `Fail` is never downgraded by taste.** Pure visual-judgment findings
cap at `Risk` ("Risk-confirm") unless paired with a measured `Fail`.

Each bullet is tagged:

- **[auto]** — audit already measured it; only verify the call and triage.
- **[hybrid]** — audit flags candidates; you confirm intent, meaning, or severity.
- **[visual]** — no signal in code; pure judgment; capped at `Risk`.

Use these section names as report groups (SKILL.md groups results by failure mode).
Skip empty groups.

## Which sections to read

Always do **Triage the measured findings**, then read only the sections the surface has:

| Surface in the audited screen | Sections |
|---|---|
| Any screen | Page composition · Visual hierarchy · Spacing rhythm · Microcopy · System & brand coherence |
| Long prose, articles, help text | Typography & reading flow |
| Operational, admin, or CRUD screen | Density appropriateness · Tables (when it has one) |
| Empty, error, loading, stale, or partial data states | Data feedback |
| Icons or icon-only controls | Icon consistency |
| Hover, motion, inline edit, show/hide panels, selecting or stepping through items | Motion & affordance nuance |
| Buttons, toolbars, action rows | Buttons: states, variants, effects |
| Tabs, dialogs, forms, menus, badges, carousels, steppers, search | Widget grammar & information scent |
| Charts, KPIs, canvas visualizations | Charts & metrics interpretability |
| Data tables and lists with columns | Tables: column hierarchy |
| Inspectors, property panels, record detail views | Key/value sheets |
| Mobile, zoom, translated, or RTL cells in the matrix | Responsive / i18n / zoom judgment |

---

## Triage the measured findings

Do this before opening any judgment group. It turns raw audit output into a clean finding list.

- **Resolve `needs-visual`.** Any signal with `confidence: needs-visual` (text over a
  gradient/image or through opacity/filter/blend/mask/inset-shadow paint) is unconfirmed.
  Pixel-sample the screenshot for the true composited contrast, then fix it or record the
  cleared case as a `baseline` entry. Never assert a number you did not measure.
- **Inspect opaque surfaces separately.** `uninspectedSurface` means the light-DOM pass
  could not inspect an open shadow root, frame, canvas, object, or embed. Review that
  live surface with the appropriate rendered, keyboard, and accessibility evidence.
  Use `data-ui-audit-surface-exempt="<reason>"` only when equivalent evidence already
  exists; an empty reason is not a resolution.
- **Dedupe to root cause.** The runner merges only an identical `rule + selector`; rows of one
  component still arrive as separate selectors. Report them as one finding with a count and fix
  the component, not 40 rows.
- **Summarize Polish.** Report many small Polish items as one themed line; do not bury Fails
  under a Polish wall.
- **De-escalate intended patterns (the audit cannot read intent — you can):**
  - `overflow-x` on a carousel / horizontal scroller with a visible scroll affordance → not horizontal-overflow.
  - `role=dialog` / `role=tooltip` / `role=menu` overlay covering content → intended occlusion, not stickyOverlap.
  - `sr-only` / visually-hidden clip → intended, not textClip or invisibleContent.
  - a genuinely disabled control reading as disabled → correct, not disabledLookingPrimary.
  - designed `line-clamp` / ellipsis with the full value reachable (tooltip, expand, detail) → intended truncation, not silent textClip.
  - decorative/spacer/`aria-hidden` empty node → not ancestorCollapse.
- **Do NOT de-escalate a measured Fail by calling it intentional.** "Intended" removes a
  false positive; it never rewrites a real contrast ratio or a real off-viewport box.
  If the pattern is intended *and* still fails a threshold, it is still a Fail.

---

## Page composition & scan path  *(mostly [visual])*

The audit sees boxes, not a workflow. Judge whether the screen reads as a composed surface.

- **[visual]** Is there an intended skeleton for the surface type — header/action row →
  filters → summary → primary data → detail/sidebar → pagination/footer? Loose vertical
  dump of individually-styled components = `Polish`; `Risk` when it slows scanning or
  buries priority.
- **[visual]** "Controls dumped down the left edge": filters, summaries, and lists
  stacked at ragged widths with no columns, gutters, or grouping. Left alignment is fine
  only inside a visible layout system (shared max-width, deliberate columns). `Polish`;
  `Risk` when the main work area feels accidentally pinned to one side.
- **[visual]** A row whose only content is one small button or toggle ("show examples",
  a lone filter switch). Move the control into the header it belongs to (right side of
  the title row) and make secondary jumps text links rather than boxed buttons. `Polish`;
  `Risk` in a dialog where the extra row pushes the primary content down. (`orphanedControlRow`
  measures the case with a crowded neighbouring row; this is the general eye check.)
- **[visual]** A floating toolbar over a canvas or document (zoom, insert row) must be an
  overlay that takes no layout space; give it legibility with an opaque background and
  shadow, not by turning it into a bar that pushes the content. `Polish`.
- **[visual]** Where does the eye start, and is that the right place? Primary actions
  should sit where users expect them (top-right action row, form bottom, etc.), not
  scattered.
- **[visual]** Card-inside-card, duplicate frames, decorative wrappers around
  already-framed controls — sections that look like accidental containers. `Polish`.
  (A bordered or shadowed box inside a card is measured as `nestedCards`, and non-concentric
  corners of nested rounded boxes as `nestedRadiusMismatch`; judge duplicate frames drawn other
  ways here.)
- **[visual]** Navigation depth and shape: side navigation past two levels turns a menu into a
  tree the user has to hold in memory; in-page navigation past three list levels does the same
  to a single document. A breadcrumb belongs on one line above the page title, and pagination
  appears once per screen with first/last, previous/next, and the total made visible. `Polish`;
  `Risk` when depth hides a primary destination.
- **[visual]** Remove lines, fills, shadows, and animation that do not establish
  grouping, hierarchy, state, or affordance. Decorative treatment that competes with
  the task adds cognitive load. `Polish`; `Risk` when it obscures the workflow.

## Visual hierarchy & emphasis  *([visual])*

- **[visual]** Is the most important thing the most prominent? If a secondary action
  outweighs the primary one, or the primary CTA is quieter than surrounding chrome →
  `Risk`.
- **[visual]** Competing CTAs: two or more buttons fighting for "primary" with equal
  weight on the same surface. The top emphasis level — the filled button — should appear
  once per screen; a second one spends the emphasis that made the first one findable. Pick
  one and demote the rest to outline or text. `Risk` on a primary workflow, else `Polish`.
- **[visual]** Emphasis spent on the wrong target (hero-scale type on a label, loud color
  on a rarely-used control). `Polish`.
- **[visual]** Run a squint/thumbnail test on the existing screenshot: reduce detail
  until copy is unreadable. The primary task and action should remain identifiable;
  several equally loud regions or a disappearing CTA is `Risk`.
- **[visual]** Section heading vs. its content: reading only the headings down the left
  edge must tell what the panel holds. A heading that starts on the same left edge as its
  body, at a similar size, makes headings and content one undifferentiated column — the
  reader cannot skim. Each section must read as one group (heading bound to its body by
  proximity, a shared block or rule) while heading and body stay clearly distinct: indent
  the body under the heading, or give the heading its own column, or a clearly stronger
  size/weight/colour step. A pattern users have liked: an icon in the slot where a
  section number would go, a bold one-line heading beside it, the body indented by the
  icon's width, and a thin rule between sections. Small muted caption headings over full-strength content on the
  same edge fail this (the content outshouts its heading). `Risk` on a review/detail panel
  whose job is scanning, else `Polish`.

## Typography & reading flow  *([hybrid]/[visual])*

- **[auto]** Long centered/justified prose and explicit body line-height below `1.5`
  are optional `bodyTextAlignment` / `bodyTextLineHeight` advisories. A line-height
  recommendation is not itself a WCAG AA failure.
- **[auto]** Text that does not fill its width → `textWrapFill` (`Polish`): a line ending early
  while the next word fits (`<br>` in a title, `text-wrap: balance|pretty`, nbsp, nowrap, inline-block), a
  Korean word split mid-word (`word-break: normal`; fix with `keep-all` + `overflow-wrap:
  break-word`), a line opened by a closing mark such as `·`, and a text block held by `max-width`
  beside siblings that fill the parent.
- **[visual]** Prefer a small, role-based type system. One legible sans-serif is a safe
  default, not a universal requirement; a deliberate display/serif face may support
  brand and hierarchy without becoming drift.
- **[visual]** Judge lowercase/x-height and thin weights at the actual smallest body
  size and in the rendered language. Small text that passes contrast can still be hard
  to read; reserve unusually light/heavy weights for large display text.
- **[visual]** Prefer sentence case for multi-word controls and body copy, while
  preserving acronyms, identifiers, proper names, short eyebrows, and brand casing.
  Avoid arbitrary weight proliferation; use `designSystemDrift` as the candidate, not
  a rule that every product must use exactly regular and bold.
- **[visual]** Pure black text is not automatically a defect. Judge tonal hierarchy and
  reading comfort, but never lower foreground contrast merely to make text look softer.

## Density appropriateness  *([visual])*

- **[visual]** Match density to surface type. Marketing/landing can breathe; dense
  operational / admin / CRUD screens should prioritize scanning and comparison, not
  marketing whitespace.
- **[visual]** Operational screen wasting the first viewport (oversized panels, sparse
  dashboard, low-information fields each on their own full-width row) → `Polish`; `Risk`
  when it pushes primary content/actions off the first viewport.
- **[visual]** Full-line helper/guidance/secondary rows or permanently-expanded secondary
  controls (occasional filters/sort) that could collapse into an existing toolbar →
  `Polish`; `Risk` when they cost first-viewport space. Not a finding when those controls
  are the primary scanning tool for the screen.
- **[auto]** Narrow elements (buttons, inputs, badges, etc.) occupying a full row by themselves → `loneNarrowElement` (`Polish`). Prefer sharing the row with other elements.
- **[auto]** Too many buttons listed in a single row → `excessiveButtonsInRow` (`Polish`). Prefer grouping some under a dropdown/menu.
- **[visual]** Proximity before boxes: a frame that only compensates for weak spacing is one
  frame too many; tighten the group first, then remove the box. Repeated cards, columns or
  sections must be real peers, not a framework default applied to unequal content.
  (`nestedCards` measures the card-in-card case.) `Polish`. (Impeccable)
- **[visual]** Spacing comes from one scale (multiples of 4px) and sibling rhythm from `gap`,
  not per-item margins; repetition that helps recognition is not monotony to be varied.
  `Polish`. (Impeccable)
- **[visual]** What one decision needs sits in one place: the user should not flip between
  panels or tabs to compare the values a choice depends on. `Risk` on a primary workflow.
  (Impeccable)


## Spacing rhythm & alignment  *([visual], beyond drift histograms)*

- **[visual]** Optical alignment the audit's numeric drift check misses: icon vs text
  baselines, mixed-size elements that align by box but not by eye, ragged right edges in
  a column that should align. `Polish`.
- **[visual]** Grouping / gestalt: related controls separated, unrelated ones crowded;
  inconsistent gaps that imply the wrong grouping. Within-group proximity should be
  visibly tighter than between-group spacing; prefer spacing/alignment before adding
  another container. `Polish`; `Risk` when grouping miscommunicates which
  fields/actions belong together. (A heading closer to the block above than to its own
  content is measured as `headingRhythm`.)
- **[visual]** Rhythm breaks across repeated items (uneven internal padding, one card
  taller for no reason) even when each item individually passes. `Polish`.
- **[visual]** Ink-level near-misses `edgeNearMiss` cannot see because it reads boxes: a
  heading whose first glyph's side bearing leaves it 1–2px inside the column, hanging
  punctuation, icon ink inside its box, baselines of mixed-size text in one row. Zoom the
  crop before calling it. `Polish`. (Impeccable)

## Data feedback: empty / error / stale / partial  *([hybrid])*

Some structure is measurable (a placeholder exists, a region collapsed), but whether the
states are *meaningfully distinct* is judgment.

- **[hybrid]** Distinguish the states — they need different copy, tone, icon, and recovery:
  - **Empty** = query completed, zero records → explain what's absent + how to add/import/clear filters/broaden.
  - **Load failed** = couldn't fetch/authorize/parse → say so + retry/refresh/reconnect/permission/support path.
  - **Filtered to zero** = data exists but filters exclude all → offer "clear filters", not "create your first item".
  - **Stale after failed refresh** = old data still shown → label what's old, when it last updated, that refresh failed, how to recover.
  - **Partial** = some panels/rows/metrics failed independently → localized error/retry per region, not a whole-page reset.
- **[hybrid]** A shared "No data" placeholder reused for query failure / permission denial
  / server error / offline / timeout hides system failure → `Fail` on a primary data
  workflow, `Risk` elsewhere.
- **[hybrid]** Stale or partial data visually indistinguishable from fresh complete data →
  `Risk`; `Fail` when a user could act on wrong data.
- **[visual]** Empty/error tone: blaming the user, dead-end copy with no next step, or a
  cheery message on a real failure. `Polish`–`Risk` by surface.
- **[visual]** Critical-alert rationing: a page-level urgent banner is for information that is
  both time-critical and consequential, and it should be temporary. More than one at a time
  cancels the urgency of both, and a permanent one becomes furniture the user stops seeing.
  `Risk` when a genuinely urgent notice competes with a standing banner.
- *(Placeholder pinned to a corner of an empty data region, or load-jump CLS, is measured —
  see `ancestorCollapse` / `layoutShiftCLS`. Triage, don't re-eyeball.)*

## Microcopy & content  *([visual])*

- **[visual]** Label clarity: ambiguous, jargon, or truncated-meaning labels; words that
  don't say what the action does. The grammar is locale-specific: English buttons are verb
  phrases ("Save draft"); Korean labels may be natural nouns or verbs according to the
  product voice ("저장", "저장하기", "닫기"). Preserve the product language. An explicit
  team noun convention enables `koreanButtonVerbForm`; otherwise do not apply it. Under that
  convention apply it to titles, tooltips, and notifications too (서식 고치기 → 서식 수정,
  서식을 고쳤습니다 → 서식을 수정했습니다); familiar Hangul loanwords (업로드, 텍스트) are fine.
  Whether the label names the *right* action is still yours. `Risk` on
  primary actions, else `Polish`.
- **[auto]** Trailing `.`/`!`, over-long, or wrapped button labels → `buttonLabelPunctuation`.
- **[auto]** 해요체 and 합니다체 mixed on one screen → `mixedSpeechLevel`. Pick the register the
  product voice uses; footer legal copy is excluded by the rule.
- **[auto]** Dates in two numeric formats, or a table marking empty values two ways
  (`-`, `N/A`, `없음`) → `mixedValueFormat`.
- **[visual]** Double negatives ("~하지 않으면 안 됩니다", "Don't forget to not…") make the reader
  compute the meaning. State the positive requirement. `Polish`; `Risk` on consent or
  destructive copy.
- **[visual]** Contradictory indicators on one item (a "no source" warning beside a
  source chip, "saved" beside an unsaved marker): fix the indicator that is wrong. Do not
  lengthen the wording until both read as true; longer qualifying copy hides the defect
  and reads awkwardly. `Risk`.
- **[visual]** Casing consistency (Title Case vs sentence case mixed across peers),
  punctuation, terminology drift (same concept named two ways). `Polish`.
- **[visual]** Placeholder used as the only label (disappears on input). `Risk`.
- **[visual]** Locale data formatting: numbers, dates, currency, percentages, units shown
  in the wrong or inconsistent locale format (1,000 vs 1.000; MM/DD vs DD/MM; missing
  currency symbol/grouping). `Risk` when values are decision-relevant.

## Icon consistency  *([visual])*

- **[visual]** Same action/status → same icon across the screen and product. Different
  icons for one meaning forces relearning. `Polish`; `Risk` when it misleads.
- **[visual]** Same icon reused for different meanings in nearby menus/toolbars without
  disambiguating label/tooltip. `Risk`.
- **[visual]** Mixed filled and outlined icon families should not imply selection by
  accident. Use a consistent stroke/corner/visual-weight language; reserve fill changes
  for an explicit selected/current state. `Polish`; `Risk` when state is ambiguous.
- **[hybrid]** Text glyphs standing in for icons (☰ ⇅ ⧩ ▸ ✕) beside a real icon set, or
  in a mockup of a product that has one. Check which icon library the components import
  and use it. `Polish`; `Risk` when the glyph renders differently per platform font.
  Measured as `glyphAsIcon` for controls whose whole visible content is the glyph; glyphs
  inside longer labels or in static text stay a visual check here.

## System & brand coherence  *([visual]/[hybrid])*

- **[hybrid]** Does new UI reuse existing shared components / design tokens / utilities,
  or reinvent them? One-off CSS, bespoke button variants, custom spacing that duplicate
  established primitives → `Risk` for repeated components, `Polish` if isolated.
  (The count of button looks per screen and same-name buttons that look different are
  measured as `buttonVariantSprawl`; whether a look matches the shared component is not.)
- **[visual]** Does it feel like the same product? Radius, border weight, spacing scale,
  type, icon size, shadows, hover/focus/disabled treatment should align with nearby
  screens. (Raw radius/shadow/hue *counts* are measured as `designSystemDrift`; this is
  the "does it belong" call on top.)
- **[visual]** Repeated controls with the same role looking like they came from separate
  design systems. `Risk`.
- **[hybrid]** The same data shown on two screens (a form tree in a picker dialog and in a
  manager screen) should share grouping, order, and wording. Search the code for the other
  place before judging one screen alone. `Risk` when they disagree.
- **[hybrid]** The same shared element across routes (tab strip, list header, page bar,
  pagination) measured, not eyeballed: read its rendered height and font size on every
  route that has it and compare the numbers. A 52px strip on one screen and 44px on its
  sibling is invisible one screen at a time. `Polish`; `Risk` when it shifts content on
  navigation.
- **[hybrid]** Capability parity among siblings: when one list offers selection, bulk
  actions, sort, filters, search, or paging, check whether its sibling lists need the
  same, and whether paging uses one style everywhere. `Risk` when a missing capability
  forces a one-at-a-time workflow.
- **[hybrid]** Chrome stays neutral; hue is spent on data and state. Page and panel
  backgrounds, borders, selected rows and tabs, and secondary buttons read as white or a
  neutral gray, not a blue-gray or brand tint (measured as `tintedChrome`). A selected item
  with ARIA state painted in a saturated fill is measured as `chromaticSelectionFill`; mark
  it with a neutral fill plus an outline, a left bar, or a check. Judge the rest here:
  gradient or image chrome the rule cannot read, selection shown only by a class. `Polish`;
  `Risk` when the tinted chrome is louder than the status colors on the same screen.

## Motion & affordance nuance  *([visual], not measured)*

- **[visual]** Does motion respect `prefers-reduced-motion` intent — large/looping/parallax
  motion with no reduced path? `Risk`. Endless or > 5s CSS/Web Animations loops are measured as
  `reducedMotionIgnored`; parallax, scroll-linked, `requestAnimationFrame`, canvas, and video
  motion still need the media query toggled by hand.
- **[visual]** Clickable-looks-static: a real action with no shape/border/fill/underline/
  state affordance, so users won't find it. `Risk`; `Fail` if required for a primary flow.
- **[visual]** Static-looks-clickable: plain text or decoration styled like a button/link
  with no action behind it. `Risk`. (Distinct from contrast, which the audit handles.)
- **[visual]** Similar-looking elements should perform similar actions, and different
  behavior should not borrow the same button/link treatment. Reserve accent color for
  interaction, brand, or semantic state; non-interactive colored text must not masquerade
  as a link.
- **[hybrid]** Do not use color alone for selected/error/success/status meaning. Pair it
  with text, shape, icon, underline, or pattern. `inlineLinkAffordance` measures the
  common prose-link case; confirm other state semantics here.
- **[visual]** An action whose only entry point is hidden — a hover-only pencil, a kebab-menu
  item, the title text itself acting as a button — when the thing it acts on is right there.
  Prefer an always-visible icon button next to the target (rename: pencil beside the title →
  the line becomes an input; Enter/blur saves, Esc cancels). `Risk` for touch layouts.
- **[hybrid]** Mode switches must not move the layout: entering inline edit, opening or
  closing a side panel, or toggling a section should leave the row and screen height
  unchanged. Measure the height before and after; the delta should be 0. `Polish`; `Risk`
  when content jumps under the pointer.
- **[hybrid]** Selecting an item, stepping through items (prev/next, autoplay) or pinning
  a baseline must not move anything around it. Drive at least two different selections
  (the shortest and the longest content) and compare the boundingBox of the caption/detail
  panel, the controls row and the chart below; every delta should be 0. Usual causes:
  caption or detail sized to its content (give it the height of the longest case), a
  toggle label whose width changes (Play ↔ Pause: fix the width), a button that appears
  only in some states (keep its box with `visibility`), selection shown by bolder text,
  auto `scrollIntoView` on every pick. `Risk`: the user loses their place on each click.
  Bolder selected text in a row of tabs, segments, or nav items is measured as
  `selectionWeightShift`; the other causes still need the boundingBox comparison.
- **[visual]** Multi-line inputs that grow with their content read better than a fixed box
  with a drag-resize handle. `Polish`.
- **[visual]** A button whose effect is unclear or duplicated ("Check" when Save already
  validates) — remove it rather than explain it. `Polish`.
- **[visual]** Hover/focus/active/selected affordance that resizes the component or relies
  on a color-only shift that vanishes in one theme. `Polish`–`Risk`. The hover case is
  measured as `hoverLayoutShift`; focus, active, and selected states still need this look.
- **[visual]** A press or reveal animation that cannot be interrupted, or scales and rotates
  around the wrong `transform-origin` (a menu growing from its center instead of its trigger).
  `Polish`. (Vercel)
- **[visual]** Blur, filter, and large-shadow effects spread over whole screens instead of an
  isolated region, or `will-change` left on at rest. `Polish`; `Risk` when scrolling stutters.
  (Impeccable)
- **[visual]** `<meta name="theme-color">` does not match the page background in each theme, so
  the mobile browser bar shows a seam. `Polish`. (Vercel)
- **[hybrid]** A hover-only swap or reveal (an icon replacing a logo, actions appearing on a
  row) not gated by `@media (hover: hover)`. On touch, `:hover` sticks after a tap, so the
  swapped state stays until the next tap elsewhere. Keep `:focus-visible` ungated. `Polish`;
  `Risk` when the stuck state hides content or a label.

## Widget grammar & information scent  *([visual]/[hybrid])*

The audit now measures the widget contracts it can settle from the DOM (`multiRowTabs`,
`placeholderAsOnlyLabel`, `modalEscapeUnhandled`, `modalActionsOutOfView`, `stackedDialogs`,
`singleRadioInGroup`, `toggleInsideSubmitForm`, `missingIndeterminateState`, `selectAutoSubmit`,
`orphanedFieldError`, `desktopHiddenNav`, `navCurrentUnmarked`, `nestedTabs`,
`flagAsLanguageIndicator`, `accordionPanelScroll`). What is left here is the part that needs a
reader: whether the *right* widget was chosen, and whether its words carry enough scent to
predict what happens next. Do not re-eyeball the measured ones.

- **[visual]** Cross-dressing: links styled as buttons or buttons styled as links. Links go
  places; buttons do things. When the two visual languages swap, users hesitate before every
  click. `Risk` on a primary flow, else `Polish`.
- **[auto]** A disabled tab is an optional `disabledTab` advisory, not a defect — several
  design systems support the state. Judge the case: does the strip explain why the tab is
  unavailable and what would unlock it, or would removing it until it applies be honest?
  `Polish`; `Risk` when the disabled tab holds the only route to a primary task.
- **[visual]** Tabs used for a sequential process (checkout, onboarding, setup). Steps have an
  order; tabs promise free movement between peers. Use a wizard with a visible step
  indicator. `Risk`.
- **[visual]** Content users must *compare* split across tabs. Flipping back and forth turns
  recognition back into recall; a comparison table is the answer. `Risk`.
- **[hybrid]** Does this modal earn its interruption — a genuinely blocking decision, an
  irreversible consequence, or input without which nothing proceeds? An overlay greeting
  arrivals before any value is delivered does not. `Risk`.
- **[visual]** Confirmation fatigue: "Are you sure?" on reversible actions. Users learn to
  dismiss reflexively, and the reflex also dismisses the confirmation that mattered. Prefer
  undo. `Risk` when the same reflex guards a destructive action elsewhere.
- **[hybrid]** Outcome labels beat OK/Cancel and Submit. "Delete 3 files" / "Keep files"
  survives contexts where OK/Cancel collapses; "Place order" beats "Submit". A dialog pairing
  확인/예/OK with a dismiss is measured as `genericConfirmLabel` (`Risk` when its copy names a
  destructive action); "Submit"-style generic labels outside dialogs remain yours. `Risk` on
  destructive or committing actions, else `Polish`.
- **[visual]** Information scent in links and buttons: "Click here", "Learn more", "더보기"
  predict nothing. Scanning users read roughly the first 11 characters, so front-load the
  words that carry meaning, and make link text make sense out of context. `Polish`; `Risk`
  when it is the only route to a primary task.
- **[visual]** Icon-only controls outside the small universal set (magnifier, house, gear,
  trash, close). Everything else is a hypothesis awaiting a test; a text label is the
  cheapest usability insurance and teaches the icon until it can stand alone. `Polish`;
  `Risk` when the control is destructive or on a primary flow.
- **[visual]** Convention capital: a redrawn standard symbol spends collective learning
  accumulated across products and sends the bill to every existing user. Redesigning a
  learned icon for fashion is a cost, not a refresh. `Polish`.
- **[hybrid]** Error copy: says what went wrong, precisely where, and the way forward,
  without blaming the user ("illegal", "invalid user", "fatal", a bare error code). A toast
  that self-dismisses is fine for "Message sent" and malpractice for an error the user must
  act on — it evaporates mid-fix. `Risk`; `Fail` when recovery is impossible without it.
- **[visual]** Notification rationing: every needless notification spends the trust the
  important one will need. Badge counts run up on trivia train users to ignore badges.
  `Polish`.
- **[visual]** Field tax: every field costs completions, and optional ones still cost the
  user a decision (notice it, interpret it, decide whether it applies, verify skipping is
  safe). Ask what breaks if the field is deleted. `Polish`; `Risk` on a conversion path.
- **[visual]** Two to four mutually exclusive options hidden in a dropdown. Seeing all the
  choices beats an extra click plus a memory test. `Polish`.
- **[visual]** Disclosure default: a collapsed section is a promise that the page's outline is
  the whole outline. Sections that open by default make the outline lie and push the rest below
  the fold. Prefer one disclosure per section, collapsed. `Polish`; `Risk` when several open
  panels bury the primary action.
- **[visual]** Accordion hit area: the whole header row should be clickable, not just the caret
  or the words. A header that looks like one control but responds in only part of its box costs
  a second attempt every time. `Polish`. (Whether the *panel* scrolls inside itself is measured
  as `accordionPanelScroll`.)
- **[auto]** A badge holding a value that is not from a small closed set — a date, an amount,
  a name, a sentence — is `freeformValueBadge`. Show such values as plain text.
- **[visual]** Badges: a badge is a status marker, not a control — do not make it interactive,
  do not paint it in the service's primary accent (that color belongs to actions), and keep it
  to one per element. Two badges on one item mean neither is the status. `Polish`; `Risk` when
  a badge is the only route to an action.
- **[visual]** Carousel honesty: with a single item, hide the arrows, dots, and counter — cues
  that promise more content than exists. Beyond roughly five slides the later ones are seen by
  almost nobody, so anything that matters should not live there. Keep slide copy to one or two
  lines. `Polish`; `Risk` when a primary message is parked past the first slide.
- **[visual]** Tags: keep the label to about two words, and never mix interactive and static
  tags in one group. Identical shapes that behave differently teach the user to distrust the
  whole group. `Polish`; `Risk` when the mixed group is a filter control.
- **[visual]** Step indicator: labels short enough to read at a glance, and roughly three to
  seven steps. Two steps do not need a wizard; more than seven reads as a form split for the
  designer's convenience rather than the user's. `Polish`.
- **[visual]** Calendar grids: weekday headings are not optional, and every date state
  (available, selected, disabled, today, in-range) needs one consistent visual language plus a
  legend when more than two states coexist. `Risk` when the user must pick a date from states
  they cannot name.
- **[visual]** Radio groups: order the options the way the reader will look for them
  (alphabetical, numeric, or a real domain order), and when the accuracy of the answer matters
  more than the speed, ship no pre-selected default — a default is an answer the user never
  gave. `Polish`; `Risk` on a consequential choice.
- **[hybrid]** Search, when the surface has one: is the box open rather than behind an icon,
  wide enough to show the whole query (~27 characters), does Enter work, does the query
  survive onto the results page? Reformulation is half of search behavior. `Risk` when
  editing a query means retyping it.

## Buttons: states, variants, effects  *([visual]/[hybrid])*

The measured side is `buttonVariantSprawl`, `duplicateActionInGroup`, `selectionWeightShift`,
`glyphAsIcon`, `crampedButtonLabel`, `iconLabelMisalign`, `hoverLayoutShift`,
`hoverStateContrast`, `iconButtonNoTooltip`, `tooltipVerbose`, `decorativeShadow`,
`motionAtRest` and `transitionScope`. Judge the rest here.

- **[hybrid]** A tooltip names the control in a few words (a noun phrase, no full stop, a
  shortcut if any). An explanation the user needs before choosing goes in a help popover they
  open on purpose (a `?` icon), written in full sentences; one they do not need is cut.
  `tooltipVerbose` measures hovered and `title` tooltips; read the tooltips a text button only
  shows after a delay by hand. `Polish`.

- **[hybrid]** Every interactive control has its rest, hover, focus-visible, pressed,
  disabled and busy states, and each state reads in every theme. Drive one control of each
  kind through them; a missing pressed or busy state is the common gap. `Polish`; `Risk` when
  a slow save shows no busy state and invites a second click. (Impeccable)
- **[visual]** Pressed feedback is a press, not a show: a darker fill, an inset or a 1px
  nudge, in one or two CSS declarations. Ripples, glows, springy scale and JS animation on
  press are noise on a work screen. `Polish`.
- **[visual]** Three button variants (filled, outline or tonal, text) cover almost every
  screen; a fourth needs a reason. One filled button per surface, one or two secondary, the
  rest in a menu. `Polish`; `Risk` when two filled buttons compete on a primary workflow.
  (Impeccable)
- **[visual]** Disabled looks inert: no saturated or dark fill, and a reason nearby when the
  user cannot tell why (permission, read-only, missing input). `Polish`. (Impeccable)
- **[hybrid]** A submit stays enabled until the request starts, then shows its busy state
  in place without changing width; the label does not swap to a longer word. `Polish`.
  (Vercel)
- **[visual]** Depth explains state or layer, never decoration: one of border or shadow on
  a surface, not both, and no shadow on resting buttons. `Polish`. (Impeccable)
- **[visual]** Standard controls are not rebuilt for looks (custom scrollbars, bespoke
  checkboxes, non-standard modals) unless the native one cannot do the job. `Polish`.
  (Impeccable)
- **[hybrid]** Transitions that convey state run 150–250 ms on `transform`/`opacity`, exits
  faster than entrances, nothing animates on page load, and `will-change` is not left on at
  rest. `Polish`. (Impeccable, Vercel)

## Charts & metrics interpretability  *([hybrid])*

- **[hybrid]** A canvas, embedded chart, or shadow-root visualization first appears as
  `uninspectedSurface`; do not treat the surrounding checked DOM as chart coverage.
  Inspect pixels, keyboard/touch access, and the text/table alternative separately.
- **[hybrid]** Can the chart be read without context — title, units, axes/scale cues,
  legend meaning, series labels, time range? A pretty chart hiding units or range is a
  finding. `Risk`; `Fail` when it drives a primary decision.
- **[hybrid]** Color-blind ambiguity: series/status/positive-negative distinguished by hue
  alone; would grayscale still parse? `Risk`. (Per-pair contrast is measured; *semantic*
  ambiguity is judgment.)
- **[hybrid]** Tooltip/crosshair reachability: critical values only on hover with no
  touch/keyboard path. `Risk`; `Fail` when the value is needed to decide.
- **[hybrid]** Realistic extremes: very large/negative/decimal/missing values, localized
  formats wrapping into unreadable stacks, overlapping trend badges, or resizing cards so
  comparison breaks. `Risk`.

## Tables: column hierarchy & scan-ability  *([hybrid])*

- **[hybrid]** Do column widths match information hierarchy at *realistic* data — key
  identifiers/names/status/amount/date/actions scannable, not one verbose column starving
  the rest? `Risk` when realistic data makes columns jump, collapse, or dominate.
- **[hybrid]** Numeric/date/status/action columns compact and aligned (numbers
  right-aligned, currency aligned). Wide action columns, cramped identifiers, row actions
  wrapping unpredictably → `Risk` unless intentional.
- **[hybrid]** Proportions hold across zero / one / many / filtered / selected / expanded
  rows. (Render those states; the audit only sees the rows present.)
- **[hybrid]** Cells shaded by their value (heat-map backgrounds on a plain table) turn
  every row into a color patch and fight the status colors. Numeric `td` columns are
  measured as `valueShadedCells`; confirm grid and list layouts built from `div`s here.
  Show magnitude with sort order, right-aligned numbers, or an inline bar; keep cell
  backgrounds neutral. `Polish`; `Risk` when the shading drowns a status color or fails
  contrast in one theme.

## Key/value sheets: inspectors, property panels, detail views  *([visual]/[hybrid])*

A sheet of names and values (an object inspector, a settings detail, a record view) is read
down the value column with the name column as the index. Judge it as a table with two columns,
not as a list of labelled fields.

- **[visual]** What separates a name from its value should be a surface, not a line. A tinted
  name column (one neutral gray fill, a hairline to its right) lets the eye find values without
  reading names; the same rows drawn as two-tone text with a hairline *between rows* read as
  one undifferentiated list, because the strongest line is now the one that separates
  neighbours, not the one that separates key from value. `Polish`; `Risk` when the sheet is
  the primary place values are read.
- **[hybrid]** The value stays on the name's row. A long name wraps inside its column (give it
  break opportunities at `_`, `.` and camelCase boundaries so `maxConcurrentRequests` or
  `billing_contact_email` does not force a horizontal overflow); it does not push the value
  under it. A sheet that decides per set "names this long go stacked, shorter ones go beside"
  by counting characters makes two sets of the same object look like two different widgets.
  Measure: every row's name box and value box share the same top within a few px. `Risk`.
- **[hybrid]** One split for the whole panel. Size the name column once for the sheet (a fixed
  ratio or a shared grid), not per set to that set's longest name; the panel otherwise has a
  ragged seam that moves between sections. Measure the name-column right edge across sections
  and compare the numbers. `Polish`; `Risk` when a resizable panel re-splits each set differently.
- **[visual]** Group headings as dividers, not cards. A set title with its count
  (`Shipping · 3`) on a divider line costs one row; a framed card around every set spends
  a frame on each and makes seven sets read as seven panels. `Polish`.
- **[visual]** Per-row actions (remove, reset, link) sit at the end of the value cell and reveal
  on hover or focus for fine pointers, always visible for coarse pointers; a permanent column of
  bins makes a sheet read as a list of delete buttons. The add action lives at the group heading
  on hover, never as its own full-width row. `Polish`; `Risk` when the hover-only action is the
  only route on touch.
- **[visual]** Units and types belong in the value cell, after the number, in the muted tone
  (`12.5 kg`); a unit in the name column makes the name column the thing the eye has to
  read. `Polish`.
- **[hybrid]** Volume honesty. Count rows and sections at a realistic object: a sheet past
  roughly three screens with every section open has no outline the user can hold, and the
  sections the user can actually change sit wherever the data model put them. Put editable
  sections first, collapse tool-generated or rarely read sets by default (remember the choice per
  set), and give a panel past ~2 screens an outline or jump strip. Do not keep controls open
  that cannot act on this object (a plan picker on an account whose plan is managed by its
  organization): collapse them under what would unlock them. `Risk` when the first viewport
  is spent on sections that do not apply. (`accordionPanelScroll` measures the inner-scroll
  case; the ordering and default-open choice is yours.)

## Responsive / i18n / zoom judgment  *([hybrid])*

- **[hybrid]** Does the mobile layout preserve **task order** and not just shrink — primary
  action still reachable, no squashed toolbars, two-column remnants, or cards reduced to
  whitespace? `Risk`. (Overflow/tap-size/overlap on mobile are measured per viewport;
  task-order preservation is judgment.)
- **[hybrid]** 200% zoom and text-expansion (DE/FR ~30% longer): does layout reflow without
  clipping or losing actions? `Risk`. (Run the audit zoomed / with long-locale fixtures,
  then judge the result.)
- **[hybrid]** RTL: does the layout mirror correctly — directional icons, alignment,
  start/end logical properties — rather than break? `Risk`.

---

## Adding a new failure mode

- **Measurable from the DOM/CSSOM/geometry?** Add a rule to `scripts/audit.js` and document
  it in `references/audit-rules.md`. Do not add it here as an eyeball instruction.
- **Needs taste** (composition, tone, copy, coherence, interpretability)? Add a tagged
  bullet to the right group here, with concrete symptoms and a severity (visual caps at
  `Risk`).
- Keep detection in code and taste in this file. If you find yourself writing "look for X
  pixels of Y" here, it belongs in the audit.
