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
| `focus-obscured.html` | a control painted completely behind fixed UI | `focusObscured` from trusted Tab traversal |
| `state-setup-modal.html` | an interaction state closed on first load | structured click + visible expectation, followed by modal keyboard audit |
| `context-isolation.html` | storage leaking between matrix cells | fresh storage in every browser context |
| `interaction-layout.html` | screenshot-like search/count/sort control group | row inset mismatch, orphaned sort control, dense cursor-only hover |
| `hover-valid.html` | valid background, underline, child-icon, and tooltip hover treatments | no `missingHoverFeedback` |
| `target-size.html` | WCAG 24px spacing exception | 4px-gap pair passes, 2px-gap pair fails, inline/exempt targets pass |
| `focus-indicator.html` | trusted focus appearance | missing and low-contrast rings fail; complex ring requires review |
| `adaptations.html` | 200% zoom and 320px reflow | overflow appears only in adaptation cells; internal table scroll passes |
| `state-mock.html` | CDP Fetch forcing | empty/error/loading each records a real interception |
| `realistic-clean.html` | anonymized app-shell patterns | CTA pair, text descendants, skip link, and valid status tabs stay quiet |
| `newcases.html` | broad polish plus logic-driven UI guidance | non-text contrast, inline-link affordance, long-body alignment/line-height, and their precision guards |
| `contrast-thresholds.html` | WCAG text/placeholder boundaries and complex paint | determinate normal/large failures, visible-only placeholder checks, computed placeholder opacity, large-placeholder precision, and required pixel review for opacity/filter/blend/mask/inset-shadow chains |
| `uninspected-surfaces.html` | light-DOM coverage boundaries | open shadow root, iframe, canvas, object, and embed advisories plus reasoned exemption precision |
| `copy-conventions.html` | Korean button wording, button punctuation/length, generic confirm dialogs, free-form badges, mixed date and empty-value formats | each copy rule plus precision guards (다음/보관함/크기, tabs, ellipsis, outcome labels, enum/counter badges, input chips, footer legal copy) |
| `copy-register.html` | 해요체 and 합니다체 on one screen | `mixedSpeechLevel` |
| `drift.html` | mixed radii, shadows, and hues on peer components | `designSystemDrift` |
| `paleprimary.html` | an enabled primary button painted like a disabled one | `disabledLookingPrimary` |
| `modern-color-functions.html` | oklab/oklch/color-mix colours as Tailwind v4 emits them | `effectiveContrast` measured, not silently skipped |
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
| `runner-input.html` | input emulation and key presses (run.sh only) | phone cells report touch/coarse pointer at the configured `innerHeight`; `press` Enter activates a button; a full-page screenshot |
| `color-chrome.html` | teal selected tab, heat-shaded numeric column | `chromaticSelectionFill`, `valueShadedCells`; neutral selected tab, same-hue chips, status cells, zebra stripes stay quiet |
| `clean.html` | a well-built version of the same screens | **nothing** (zero findings) |

`expected.json` uses `mustHit`, `mustNotHit`, `mustAdvise`, and `mustNotAdvise`, plus
zero-finding/advisory precision gates.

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
failure, CLI route rewriting under Git Bash, per-rule state interception proof, per-scroll-report
rule completeness, browser-context isolation, suppression behavior, screenshot output, and honest
incomplete-probe coverage.

## Gotcha (handled by the canonical runner)

Do **not** create a mobile context with `is_mobile=True` + `device_scale_factor>1` — Chromium
then reports a bogus `innerHeight` (`height × (dpr+1)`), silently breaking every geometry
rule. The runner keeps CDP `mobile:false`, turns on touch emulation for `isMobile` cells, and
passes `isMobile` to the audit config instead. Desktop cells pin `navigator.maxTouchPoints` to
0: some Windows hosts with no touchscreen report touch points, and the desktop cell would
otherwise inherit them.
