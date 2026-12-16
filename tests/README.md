# UI Audit — defect fixtures

These are the RED/GREEN record for `scripts/audit.js`: each broken fixture has planted
defects the audit MUST catch; clean and realistic fixtures are precision gates. The
contract checks measured findings and review advisories independently.

## Fixtures

| File | Reproduces | Must trigger |
|------|-----------|--------------|
| `login.html` | the real dark-theme auth screen | washed-out unselected tab, pale brand-button text (Google/Kakao/Naver), low-contrast placeholders, selected-state inversion, authenticated-nav-on-auth conflict |
| `dashboard.html` | the real dark dashboard | fixed bottom nav clipping the last content row (only visible at scroll-bottom) |
| `kitchensink.html` | a broad defect set | horizontal overflow, ancestor collapse, text clip, target size, off-viewport content, sticky overlap, invisible content, broken image, CLS |
| `layout.html` | layout polish regressions | lone narrow element on its own row, too many buttons in one row |
| `modal.html` / `modal-trapped.html` / `modal-wrong-wrap.html` | leaky, correct, and internally mis-wrapped modal focus | trusted initial/forward/reverse focus containment; correct trap emits no `focusTrapLeak` |
| `modal-trapped-id.html` | a correct trap under an ancestor with an id | the keyboard probe's dialog selector equals the audit's, so the proven trap clears `focusTrapLeak` |
| `focus-obscured.html` | a control painted completely behind fixed UI | `focusObscured` from trusted Tab traversal |
| `state-setup-modal.html` | an interaction state closed on first load | structured click + visible expectation, followed by modal keyboard audit |
| `context-isolation.html` | storage leaking between matrix cells | fresh storage in every browser context |
| `interaction-layout.html` | screenshot-like search/count/sort control group | row inset mismatch, orphaned sort control, dense cursor-only hover |
| `hover-valid.html` | valid background, underline, child-icon, and tooltip hover treatments | no `missingHoverFeedback` and no hover-state rule |
| `component-twins.html` | three copies of one component deeper than six steps, behind a hidden drawer copy | one selector per copy: `effectiveContrast` on each, `missingHoverFeedback` only on the copy without hover; whitelist and baseline for one copy leave the others (run.sh) |
| `hover-motion.html` | growing/lifting/bolding hover, a link that fades on hover, icon buttons with and without tooltips, tooltips that explain in sentences, a loop that ignores reduced motion, uncaught errors | `hoverLayoutShift`, `hoverStateContrast`, `iconButtonNoTooltip`, `tooltipVerbose`, `reducedMotionIgnored`, `scriptError`; colour-only hover, a name plus shortcut line in a title, a hover card, title and delayed `role=tooltip`, a loop stopped by `prefers-reduced-motion`, a spinner in `role=status`, and a caught error stay quiet |
| `target-size.html` | WCAG 24px spacing exception | 4px-gap pair passes, 2px-gap pair fails, inline/exempt targets pass |
| `focus-indicator.html` | trusted focus appearance | missing and low-contrast rings fail (also on an oklch panel, translucent ring or border); complex ring requires review; a changed bottom border is measured instead of the top |
| `adaptations.html` | 200% zoom and 320px reflow | overflow appears only in adaptation cells; internal table scroll passes |
| `high-contrast.html` / `high-contrast-clean.html` | forced colors and `prefers-contrast: more` | `forced-colors`: box-shadow-only focus on a borderless button and a link (`focusIndicatorMissing`), mask and gradient icons (`nonTextContrast` Fail), a dark `url()` icon (required review); `more-contrast`: an override that lowers text contrast; nothing in `light`. Outline rings, a transparent outline beside a shadow ring, currentColor SVG, a mask set to `ButtonText`, and a border-drawn `::after` chevron stay quiet |
| `text-spacing.html` / `text-spacing-clean.html` | WCAG 1.4.12 spacing override | fixed-height box and fixed-width nowrap label clip only in the `text-spacing` cell (`textClip`); a `.mb-0 !important` first paragraph is recorded in `textSpacing.overridden` and the cell stays checked; centered body copy is Polish in `none` only; `min-height`/`min-width` boxes stay quiet |
| `state-mock.html` | CDP Fetch forcing | empty/error/loading each records a real interception |
| `realistic-clean.html` | anonymized app-shell patterns | CTA pair, text descendants, skip link, and valid status tabs stay quiet |
| `newcases.html` | broad polish plus logic-driven UI guidance | non-text contrast, inline-link affordance, long-body alignment/line-height, and their precision guards |
| `contrast-thresholds.html` | WCAG text/placeholder boundaries and complex paint | determinate normal/large failures, visible-only placeholder checks, computed placeholder opacity, large-placeholder precision, and required pixel review for opacity/filter/blend/mask/inset-shadow chains |
| `uninspected-surfaces.html` | light-DOM coverage boundaries | open shadow root, iframe, canvas, object, and embed advisories plus reasoned exemption precision |
| `copy-conventions.html` | Korean button wording, button punctuation/length, generic confirm dialogs, free-form badges, mixed date and empty-value formats | each copy rule plus precision guards (다음/보관함/크기, tabs, ellipsis, outcome labels, enum/counter badges, input chips, footer legal copy) |
| `copy-register.html` | 해요체 and 합니다체 on one screen | `mixedSpeechLevel` |
| `drift.html` | mixed radii, shadows, and hues on peer components | `designSystemDrift` |
| `paleprimary.html` | an enabled primary button painted like a disabled one | `disabledLookingPrimary` |
| `modern-color-functions.html` | oklab/oklch/srgb/lab/lch/display-p3 colours, as Chrome returns them verbatim | `effectiveContrast` measured, not silently skipped |
| `modal-front-overlay.html` | a modal with no backdrop over live content | `missingModalBackdrop` |
| `escape-exempt.html` | a documented non-dismissible dialog | reasoned `data-ui-audit-escape-exempt` keeps `modalEscapeUnhandled` quiet |
| `widget-contract.html` | broken tabs, placeholder-only labels, lone radio, toggle in a submit form, orphaned error, hidden desktop nav | each widget-contract rule; Risk/Polish only, so exit 0 |
| `widget-contract-dialogs.html` | stacked dialogs that ignore Escape | `stackedDialogs`, `modalEscapeUnhandled` (trusted Escape) |
| `widget-contract-clean.html` | the same widgets built to contract | **nothing** from the widget-contract rules |
| `krds-content.html` | images, data tables, contact details | `imageMissingAlt`, `emptyDataCell`, `numericColumnAlignment`, `unlinkedContactInfo`; `alt=""`, account numbers, dates stay quiet |
| `krds-forms.html` | selection components | `selectAutoSubmit`, `missingIndeterminateState`, `accordionPanelScroll` |
| `krds-modal-actions.html` | dialog actions below the visible area | `modalActionsOutOfView` |
| `krds-navigation.html` | skip link, current page, popups, tabs, language flags | `skipLinkMissing`, `navCurrentUnmarked`, `popupExceedsViewport`, `disabledTab`, `nestedTabs`, `flagAsLanguageIndicator` |
| `state-and-reach.html` | form attributes and a control cut by its scroller | `invalidAriaState`, `controlCutByScroller`, `readonlyLooksEditable` |
| `whitelist.html` / `adbanners.html` | low-contrast controls under a whitelisted selector (run.sh only) | every matching instance and its subtree suppressed |
| `source-locations.html` / `source-locations.css` | low-contrast text styled by an external file, a `var()` token, a `style` attribute, a `<style>` element, an ancestor rule, and an `!important` rule that beats a later, more specific one (run.sh only) | `source` names each winning declaration's file, line, and column; `sourceProbe.maxPerRule` caps lookups |
| `runner-input.html` | input emulation and key presses (run.sh only) | phone cells report touch/coarse pointer at the configured `innerHeight`; `press` Enter activates a button; a full-page screenshot |
| `color-chrome.html` | teal selected tab, heat-shaded numeric column | `chromaticSelectionFill`, `valueShadedCells`; neutral selected tab, same-hue chips, status cells, zebra stripes stay quiet |
| `button-craft.html` / `button-craft-clean.html` | seven button looks, one action drawn two ways, duplicate action in a toolbar and a card, bold selected tab | `buttonVariantSprawl`, `duplicateActionInGroup`, `selectionWeightShift`; per-row actions, fixed-width / flex-equal / `::after`-reserved bold tabs, colour-marked tabs, a stacked nav, and a three-look screen stay quiet |
| `button-optics.html` | glyph icons, labels pressed against their button edge, icons a few pixels off their label | `glyphAsIcon`, `crampedButtonLabel`, `iconLabelMisalign`; svg/PUA/ligature icon buttons, letter and page-number keys, roomy and fixed-height buttons, box-centred icons on Latin and Hangul labels, and an icon centred on a two-line label stay quiet |
| `effects-chrome.html` | glow, hard-offset and hairline-halo shadows, a looping dot and a bouncy entrance, `transition: all`/width/450ms, tinted and cream panels, an indigo header border, a tinted secondary button | `decorativeShadow`, `motionAtRest`, `transitionScope`, `tintedChrome`; neutral elevation, focused-field glow ring, aria-busy spinner, 150ms transform/opacity, neutral panel, one-primary toolbar, data-hued filter buttons stay quiet |
| `effects-dark.html` / `effects-dark-clean.html` | a dark app root without `color-scheme`, and the same screen with it | `darkThemeNativeControls` for html and a white native select; a dark-styled field and the `color-scheme: dark` page stay quiet |
| `region-layout.html` | card in a card, non-concentric corner radii, headings crowded under the block above, a menu cut by `overflow:hidden` | `nestedCards`, `nestedRadiusMismatch`, `headingRhythm`, `clippedPopup`; fill-only tile, field box, pill, concentric radius, roomy heading, visible-overflow menu, scroller-owned list, fixed tooltip stay quiet |
| `edge-alignment.html` | form label 2px off its column, card 3px below its row's top line, toolbar button 1px above the shared bottom | `edgeNearMiss` for each; aligned column, 3px-indented list, centred group, top-aligned boxes of different heights, and a lone 2px pair stay quiet |
| `text-wrap.html` | early breaks from `<br>` in an `h1` (also beside a hidden `<br>`), `text-wrap: balance`, nbsp, a nowrap span and an inline-block; a Korean word split by `word-break: normal`; a line opened by `,`; a paragraph and a text wrapper held by `max-width` beside a full-width heading | `textWrapFill` (`earlyBreak` with each cause, `midWordBreak`, `punctuationStartsLine`, `narrowMeasure`); keep-all text, an over-long word, English, a `<br>` line list, address, an exempt poem, pre, a button, a float, centred text, inline element edges, a whole narrowed column under a site header, a margin indent, a two-line `<br>` signature and cell, a hidden `<br>`, an overflow-split file name, and RTL/bidi lines stay quiet |
| `label-in-name.html` | controls whose aria-label or aria-labelledby drops the visible text (「저장」 named `save`, a hidden referenced 보내기, a link, a tab, a submit value, a referenced element named by its own aria-label), a field labelled by an empty reference, a field with an sr-only label and a placeholder | `labelInName` with the name Chrome computed (`nameComputation: browser`), `Risk` for a whole-card link of more than six words, `unlabeledInput`, `placeholderAsOnlyLabel`; 저장하기, 문서 저장, 파일을 저장하기, case and arrows, full-width letters, parenthesised text, sr-only tail, icon-font ligature, self-referencing labelledby, a switch labelled outside that shows 끔 inside, aria-labelled switches showing 켬/Off, a checkbox input's value, count badges (3, +99, a tab's 12), kbd shortcut keys, icon-only, `×`, a single letter, and a disabled control stay quiet. run.sh also injects `audit.js` without the runner and expects the simplified name |
| `clean.html` | a well-built version of the same screens | **nothing** (zero findings) |

`expected.json` uses `mustHit`, `mustNotHit`, `mustAdvise`, and `mustNotAdvise`, plus
zero-finding/advisory precision gates.

`text-wrap.html` needs a Korean font (measured with Malgun Gothic and Noto Sans CJK KR;
on Linux `fonts-noto-cjk`). Without one, Hangul falls back to boxes and the early-break
fixtures no longer wrap where they are planted.

## Verify a change to `audit.js`

Serve the fixture directory and point a runner at it:

```bash
# from skills/ui-audit/tests/fixtures
python3 -m http.server 8788 &
node ../../scripts/audit-chrome.mjs http://localhost:8788 \
  --config /tmp/cfg.json --out-dir /tmp/ui-audit-check --no-screenshots
# cfg.json: { "routes": ["/login.html","/dashboard.html","/kitchensink.html","/layout.html","/clean.html"],
#             "viewports":[{"name":"mobile","width":390,"height":844,"isMobile":true,"dpr":3}],
#             "themes":["dark"], "states":["default"], "scrollPositions":["top","bottom"] }
```

Then check `findings.json` and `advisories.json` against `expected.json`. Keyboard contracts require
a runner because synthetic in-page events cannot prove Tab behavior. Hover contracts likewise
require trusted runner pointer movement; dispatching `mouseover` in the page is not proof. For DOM-only rules,
inject `audit.js` via MCP/DevTools and call `__uiAudit({isMobile:true})`.

The automated suite runs fixtures that share a matrix in one browser and matches signals by
route. It also verifies schema v2, pre-launch rejection of invalid configuration, theme init
failure, built-in contrast-theme media and text-spacing override proof, CLI route rewriting under Git Bash, per-rule state interception proof, per-scroll-report
rule completeness, browser-context isolation, suppression behavior, screenshot output, and honest
incomplete-probe coverage.

## Gotcha (handled by the canonical runner)

Do **not** create a mobile context with `is_mobile=True` + `device_scale_factor>1` — Chromium
then reports a bogus `innerHeight` (`height × (dpr+1)`), silently breaking every geometry
rule. The runner keeps CDP `mobile:false`, turns on touch emulation for `isMobile` cells, and
passes `isMobile` to the audit config instead. Desktop cells pin `navigator.maxTouchPoints` to
0: some Windows hosts with no touchscreen report touch points, and the desktop cell would
otherwise inherit them.
