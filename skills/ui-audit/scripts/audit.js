/*
 * ui-audit deterministic audit — the SOURCE OF TRUTH for measurable UI defects.
 *
 * Pure DOM/CSSOM/geometry. No dependencies. Safe to inject into any live page via
 * Playwright `page.evaluate`, Playwright-MCP `browser_evaluate`, chrome-devtools
 * `evaluate_script`, or DevTools console. It MEASURES defects (contrast ratios,
 * overlaps, overflow, collapsed regions, tap targets, ...) instead of asking a
 * model to eyeball a downscaled screenshot — the channel that misses them.
 *
 * Usage:
 *   1. (optional, BEFORE navigation) install the layout-shift observer so CLS is
 *      captured from first paint:  window.__uiAuditInstallCLS && __uiAuditInstallCLS()
 *      The runner injects `__uiAuditInstallCLS` via add_init_script.
 *   2. After the page reaches the state you want to check, call:
 *        const report = window.__uiAudit(config)   // returns JSON-able object
 *   3. The caller scrolls (top/mid/bottom), opens overlays, switches theme/state,
 *      and calls __uiAudit again per cell. Geometry rules reflect the CURRENT
 *      scroll/overlay state, so call at scroll-bottom to catch sticky-bar overlap.
 *
 * Returns: { meta, coverage, findings[], advisories[] } — see
 * references/findings-schema.md. Findings are high-confidence measured defects;
 * heuristics and unresolved visual measurements are kept in a separate channel.
 *
 * Severity is COMPUTED from thresholds, never from feel:
 *   Fail  = broken now in the rendered state (measured past threshold).
 *   Risk  = will break with realistic data/state/locale/viewport, or near threshold.
 *   Polish= functional but visibly unpolished.
 * confidence: "auto-measured" (a number backs it) vs "needs-visual" (script found a
 *   candidate but a pixel/eye confirm is required, e.g. text over a gradient/image).
 */
(function (root) {
  'use strict';

  var cachedElements = [];
  var _getComputedStyle = root.getComputedStyle;
  function getComputedStyle(el, pseudo) {
    if (pseudo) return _getComputedStyle(el, pseudo);
    if (!el || el.nodeType !== 1) return null;
    if (!el.__cs) {
      el.__cs = _getComputedStyle(el);
      cachedElements.push(el);
    }
    return el.__cs;
  }
  var _getBoundingClientRect = root.Element ? root.Element.prototype.getBoundingClientRect : null;

  // ----- layout-shift (CLS) observer; install BEFORE navigation for full capture -----
  function installCLS() {
    if (root.__uiAuditState && root.__uiAuditState.clsInstalled) return;
    root.__uiAuditState = root.__uiAuditState || {};
    root.__uiAuditState.cls = 0;
    root.__uiAuditState.clsSources = [];
    try {
      var po = new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (e) {
          if (e.hadRecentInput) return;
          root.__uiAuditState.cls += e.value;
          (e.sources || []).forEach(function (s) {
            if (s.node && root.__uiAuditState.clsSources.length < 20) {
              root.__uiAuditState.clsSources.push({ value: e.value, node: describe(s.node) });
            }
          });
        });
      });
      po.observe({ type: 'layout-shift', buffered: true });
      root.__uiAuditState.clsInstalled = true;
    } catch (err) { /* layout-shift unsupported */ }
  }
  root.__uiAuditInstallCLS = installCLS;

  // -------------------------------- defaults --------------------------------
  var DEFAULTS = {
    contrast: { normal: 4.5, large: 3.0, nonText: 3.0, colorCue: 3.0 },
    // chroma = max(r,g,b) - min(r,g,b) of the composited fill, 0-255
    color: { selectionChromaMin: 40, cellChromaMin: 12 },
    tap: { fail: 24, risk: 44 },     // CSS px (WCAG 2.5.8 = 24, comfortable = 44)
    overflowTolerancePx: 1,
    collapsePx: 3,
    cls: { risk: 0.1, fail: 0.25 },
    mediaAspectTolerance: 0.05,
    polish: {
      maxRadii: 4,
      maxShadows: 4,
      maxAccentHues: 6,
      maxFontPairs: 10,
      lineLenMax: 95,
      tinyTextPx: 11,
      bodyTextMinChars: 40,
      bodyTextMinLines: 3,
      bodyLineHeight: 1.5
    },
    layout: {
      loneNarrowWidth: 180,
      maxButtonsInRow: 4,
      controlGroupMinInset: 8,
      controlGroupRowInsetDelta: 12,
      orphanControlMaxWidth: 180,
      orphanControlMaxRatio: 0.25
    },
    copy: {
      buttonMaxChars: 25,
      badgeMaxChars: 20,
      badgeSlotMinDistinct: 8,
      badgeSlotDistinctRatio: 0.8,
      speechLevelMinEach: 2,
      koButtonNounStyle: false, // opt-in team convention, not a universal Korean rule
      koButtonAllow: []    // additional Korean button words a team deliberately accepts
    },
    // selectors matching authenticated destinations for the auth-mode-conflict rule
    authedNavWords: ['my', 'account', 'profile', 'mypage', '마이', '계정', '프로필', '내정보'],
    isMobile: null,        // null => infer from innerWidth <= 600
    whitelist: [],         // CSS selectors to ignore entirely
    baseline: [],          // [{rule, selector}] approved/known findings to suppress
    maxFindingsPerRule: 60,
    maxPolish: 15,
    rulePhase: 'all'
  };

  // Central rule metadata keeps execution cost and output policy explicit. Rules
  // that depend on the current scroll position are the only rules repeated by the
  // runner after the top-of-page pass.
  var RULES = [
    ruleDef('effectiveContrast', ruleContrast, 'document', 'contrast', 'WCAG 1.4.3'),
    ruleDef('placeholderContrast', rulePlaceholder, 'document', 'contrast', 'WCAG 1.4.3'),
    ruleDef('nonTextContrast', ruleNonTextContrast, 'document', 'contrast', 'WCAG 1.4.11'),
    ruleDef('inlineLinkAffordance', ruleInlineLinkAffordance, 'document', 'affordance'),
    ruleDef('horizontalOverflow', ruleHOverflow, 'document', 'layout', 'WCAG 1.4.10'),
    ruleDef('offViewport', ruleOffViewport, 'document', 'layout'),
    ruleDef('stickyOverlapContent', ruleStickyOverlap, 'viewport', 'layout'),
    ruleDef('ancestorCollapse', ruleCollapse, 'document', 'layout'),
    ruleDef('textClip', ruleTextClip, 'document', 'layout'),
    ruleDef('invisibleContent', ruleInvisibleContent, 'document', 'visibility'),
    ruleDef('targetSizeMinimum', ruleTapTarget, 'document', 'accessibility', 'WCAG 2.5.8'),
    ruleDef('disabledLookingPrimary', rulePrimaryAffordance, 'document', 'affordance'),
    ruleDef('selectedStateAmbiguity', ruleSelectedState, 'document', 'state'),
    ruleDef('chromaticSelectionFill', ruleChromaticSelectionFill, 'document', 'state'),
    ruleDef('valueShadedCells', ruleValueShadedCells, 'document', 'heuristic'),
    ruleDef('authModeNavConflict', ruleAuthConflict, 'document', 'state'),
    ruleDef('brokenOrDistortedMedia', ruleMedia, 'document', 'media'),
    ruleDef('uninspectedSurface', ruleUninspectedSurface, 'document', 'coverage'),
    ruleDef('focusTrapLeak', ruleFocusTrap, 'document', 'keyboard', 'WCAG 2.1.2'),
    ruleDef('layoutShiftCLS', ruleCLS, 'document', 'stability'),
    ruleDef('designSystemDrift', ruleDrift, 'document', 'heuristic'),
    ruleDef('loneNarrowElement', ruleLoneNarrow, 'document', 'heuristic'),
    ruleDef('excessiveButtonsInRow', ruleExcessiveButtons, 'document', 'heuristic'),
    ruleDef('tinyText', ruleTinyText, 'document', 'typography'),
    ruleDef('unlabeledInput', ruleUnlabeledInput, 'document', 'accessibility', 'WCAG 4.1.2'),
    ruleDef('lineLength', ruleLineLength, 'document', 'heuristic'),
    ruleDef('controlGroupSpacing', ruleControlGroupSpacing, 'document', 'heuristic'),
    ruleDef('orphanedControlRow', ruleOrphanedControlRow, 'document', 'heuristic'),
    ruleDef('inconsistentSiblingsSpacing', ruleInconsistentSpacing, 'document', 'heuristic'),
    ruleDef('textLineHeightOverlap', ruleTextLineHeightOverlap, 'document', 'typography'),
    ruleDef('bodyTextAlignment', ruleBodyTextAlignment, 'document', 'typography'),
    ruleDef('bodyTextLineHeight', ruleBodyTextLineHeight, 'document', 'typography'),
    ruleDef('textWrapFill', ruleTextWrapFill, 'document', 'typography'),
    ruleDef('emptyInteractiveTarget', ruleEmptyInteractiveTarget, 'document', 'accessibility', 'WCAG 4.1.2'),
    ruleDef('labelInName', ruleLabelInName, 'document', 'accessibility', 'WCAG 2.5.3'),
    ruleDef('misalignedRowItems', ruleMisalignedRowItems, 'document', 'heuristic'),
    ruleDef('accidentalFlexWrap', ruleAccidentalFlexWrap, 'document', 'heuristic'),
    ruleDef('nonScrollableOverflow', ruleNonScrollableOverflow, 'document', 'layout'),
    ruleDef('inconsistentBorderRadius', ruleInconsistentBorderRadius, 'document', 'heuristic'),
    ruleDef('excessiveFirstViewportSpacing', ruleExcessiveFirstViewportSpacing, 'document', 'heuristic'),
    ruleDef('buttonSelfHeightMismatch', ruleButtonHeightMismatch, 'document', 'heuristic'),
    ruleDef('stretchedIconDistortion', ruleStretchedIconDistortion, 'document', 'media'),
    ruleDef('missingClickableCursor', ruleMissingClickableCursor, 'document', 'heuristic'),
    ruleDef('missingModalBackdrop', ruleMissingModalBackdrop, 'document', 'visibility'),
    // Widget contract: does the control keep the promise its own shape makes?
    ruleDef('multiRowTabs', ruleMultiRowTabs, 'document', 'widget-contract'),
    ruleDef('placeholderAsOnlyLabel', rulePlaceholderAsOnlyLabel, 'document', 'widget-contract', 'WCAG 3.3.2'),
    ruleDef('stackedDialogs', ruleStackedDialogs, 'document', 'widget-contract'),
    ruleDef('singleRadioInGroup', ruleSingleRadioInGroup, 'document', 'widget-contract'),
    ruleDef('toggleInsideSubmitForm', ruleToggleInsideSubmitForm, 'document', 'widget-contract'),
    ruleDef('orphanedFieldError', ruleOrphanedFieldError, 'document', 'widget-contract', 'WCAG 3.3.1'),
    ruleDef('desktopHiddenNav', ruleDesktopHiddenNav, 'document', 'widget-contract'),
    ruleDef('imageMissingAlt', ruleImageMissingAlt, 'document', 'accessibility', 'WCAG 1.1.1'),
    ruleDef('skipLinkMissing', ruleSkipLinkMissing, 'document', 'keyboard', 'WCAG 2.4.1'),
    ruleDef('selectAutoSubmit', ruleSelectAutoSubmit, 'document', 'widget-contract', 'WCAG 3.2.2'),
    ruleDef('missingIndeterminateState', ruleMissingIndeterminateState, 'document', 'widget-contract'),
    ruleDef('modalActionsOutOfView', ruleModalActionsOutOfView, 'document', 'widget-contract'),
    ruleDef('emptyDataCell', ruleEmptyDataCell, 'document', 'widget-contract'),
    ruleDef('numericColumnAlignment', ruleNumericColumnAlignment, 'document', 'typography'),
    ruleDef('unlinkedContactInfo', ruleUnlinkedContactInfo, 'document', 'affordance'),
    ruleDef('popupExceedsViewport', rulePopupExceedsViewport, 'document', 'layout'),
    ruleDef('navCurrentUnmarked', ruleNavCurrentUnmarked, 'document', 'widget-contract'),
    ruleDef('disabledTab', ruleDisabledTab, 'document', 'widget-contract'),
    ruleDef('nestedTabs', ruleNestedTabs, 'document', 'widget-contract'),
    ruleDef('flagAsLanguageIndicator', ruleFlagAsLanguageIndicator, 'document', 'widget-contract'),
    ruleDef('accordionPanelScroll', ruleAccordionPanelScroll, 'document', 'widget-contract'),
    ruleDef('freeformValueBadge', ruleFreeformValueBadge, 'document', 'widget-contract'),
    ruleDef('invalidAriaState', ruleInvalidAriaState, 'document', 'accessibility', 'WCAG 4.1.2'),
    ruleDef('controlCutByScroller', ruleControlCutByScroller, 'document', 'layout'),
    ruleDef('readonlyLooksEditable', ruleReadonlyLooksEditable, 'document', 'widget-contract'),
    // Copy conventions: wording read from rendered text, not geometry.
    ruleDef('koreanButtonVerbForm', ruleKoreanButtonVerbForm, 'document', 'microcopy'),
    ruleDef('buttonLabelPunctuation', ruleButtonLabelPunctuation, 'document', 'microcopy'),
    ruleDef('genericConfirmLabel', ruleGenericConfirmLabel, 'document', 'microcopy'),
    ruleDef('mixedSpeechLevel', ruleMixedSpeechLevel, 'document', 'microcopy'),
    ruleDef('mixedValueFormat', ruleMixedValueFormat, 'document', 'microcopy'),
    // Button craft: variants, duplicates, selection weight, glyph icons, label inset, icon optics.
    ruleDef('buttonVariantSprawl', ruleButtonVariantSprawl, 'document', 'button'),
    ruleDef('duplicateActionInGroup', ruleDuplicateActionInGroup, 'document', 'button'),
    ruleDef('selectionWeightShift', ruleSelectionWeightShift, 'document', 'stability'),
    ruleDef('glyphAsIcon', ruleGlyphAsIcon, 'document', 'button'),
    ruleDef('crampedButtonLabel', ruleCrampedButtonLabel, 'document', 'button'),
    ruleDef('iconLabelMisalign', ruleIconLabelMisalign, 'document', 'button'),
    // Effects and chrome colour: decorative shadows, motion at rest, transition scope, tinted chrome.
    ruleDef('decorativeShadow', ruleDecorativeShadow, 'document', 'effect'),
    ruleDef('motionAtRest', ruleMotionAtRest, 'document', 'effect'),
    ruleDef('transitionScope', ruleTransitionScope, 'document', 'effect'),
    ruleDef('tintedChrome', ruleTintedChrome, 'document', 'effect'),
    ruleDef('darkThemeNativeControls', ruleDarkThemeNativeControls, 'document', 'effect'),
    // Region layout: nesting, corner radii, heading rhythm, clipped popups, edge alignment.
    ruleDef('nestedCards', ruleNestedCards, 'document', 'layout'),
    ruleDef('nestedRadiusMismatch', ruleNestedRadiusMismatch, 'document', 'layout'),
    ruleDef('headingRhythm', ruleHeadingRhythm, 'document', 'layout'),
    ruleDef('clippedPopup', ruleClippedPopup, 'document', 'layout'),
    ruleDef('edgeNearMiss', ruleEdgeNearMiss, 'document', 'layout')
  ];

  function ruleDef(name, fn, phase, category, standard) {
    return { name: name, fn: fn, phase: phase, category: category, standard: standard || null };
  }

  function audit(userConfig) {
    nthCache = new WeakMap();
    nthCacheOn = true;
    runPaths = { owners: new Map(), byElement: new Map(), single: new Map() };
    var cfg = merge(DEFAULTS, userConfig || {});
    cfg.baseline = baselineWithAliases(cfg.baseline);
    var isMobile = cfg.isMobile == null ? root.innerWidth <= 600 : !!cfg.isMobile;
    var findings = [];
    var rulesExpected = [];
    var rulesRun = [];
    var rulesSkipped = [];
    var elementIndex = qsa('body *');
    var ctx = { cfg: cfg, isMobile: isMobile, findings: findings, scanned: elementIndex.length, elements: elementIndex };

    if (_getBoundingClientRect) {
      root.Element.prototype.getBoundingClientRect = function () {
        if (!this.__rect) {
          this.__rect = _getBoundingClientRect.call(this);
          cachedElements.push(this);
        }
        return this.__rect;
      };
    }

    function clearCache() {
      cachedElements.forEach(function (el) {
        delete el.__cs;
        delete el.__rect;
        delete el.__uiAuditControlGroupData;
      });
      cachedElements = [];
      nthCache = new WeakMap();
      nthCacheOn = false;
      if (_getBoundingClientRect) {
        root.Element.prototype.getBoundingClientRect = _getBoundingClientRect;
      }
    }

    try {
      RULES.forEach(function (rule) {
        if (cfg.rulePhase === 'viewport' && rule.phase !== 'viewport') return;
        var name = rule.name, fn = rule.fn;
        rulesExpected.push(name);
        try {
          fn(ctx);
          rulesRun.push(name);
        } catch (err) {
          rulesSkipped.push(name + ': ' + (err && err.message || err));
        }
      });
    } finally {
      clearCache();
    }

    // Suppress before any cap so approved instances do not starve real defects.
    var suppressed = { whitelist: 0, baseline: 0, perRuleCap: 0, advisoryCap: 0, byRule: {} };
    var clean = findings.filter(function (f) {
      if (cfg.whitelist.some(function (s) { return whitelisted(f, s); })) { suppressed.whitelist++; return false; }
      if (cfg.baseline.some(function (b) { return b.rule === f.rule && b.selector === f.selector; })) { suppressed.baseline++; return false; }
      return true;
    });
    runPaths = null;
    clean = dedupeSignals(clean);

    var metaByName = {};
    RULES.forEach(function (rule) { metaByName[rule.name] = rule; });
    clean.forEach(function (f) {
      var meta = metaByName[f.rule] || { category: 'coverage', standard: null };
      f.category = meta.category;
      if (meta.standard) f.standard = meta.standard;
    });
    clean = capPerRule(clean, cfg.maxFindingsPerRule, suppressed);

    var findingSignals = [];
    var advisorySignals = [];
    clean.forEach(function (f) {
      if (f.severity === 'Polish' || f.confidence === 'visual-judgment' || f.confidence === 'needs-visual') {
        f.review = f.severity === 'Polish' ? 'optional' : 'required';
        advisorySignals.push(f);
      } else {
        findingSignals.push(f);
      }
    });
    var required = advisorySignals.filter(function (f) { return f.review === 'required'; });
    var optional = advisorySignals.filter(function (f) { return f.review === 'optional'; });
    optional = fairCap(optional, cfg.maxPolish, suppressed);
    advisorySignals = required.concat(optional);

    var counts = countSeverities(findingSignals);
    var advisoryCounts = { required: required.length, optional: optional.length };

    return {
      meta: {
        url: location.href,
        route: (userConfig && userConfig.route) || location.pathname,
        viewport: { w: root.innerWidth, h: root.innerHeight, dpr: root.devicePixelRatio || 1 },
        theme: (userConfig && userConfig.theme) || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
        state: (userConfig && userConfig.state) || 'default',
        isMobile: isMobile,
        scrollY: root.scrollY,
        ts: null // per-report; Date is not read in-page. Runner stamps coverage.generated_at.
      },
      coverage: {
        rulesExpected: rulesExpected,
        rulesRun: rulesRun,
        rulesSkipped: rulesSkipped,
        elementsScanned: ctx.scanned,
        counts: counts,
        advisoryCounts: advisoryCounts,
        suppressed: suppressed
      },
      findings: findingSignals,
      advisories: advisorySignals
    };
  }

  function dedupeSignals(items) {
    var seen = {};
    return items.filter(function (f) {
      var key = f.rule + '|' + f.selector + '|' + f.message;
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    });
  }

  function capPerRule(items, max, suppressed) {
    if (!Number.isFinite(max) || max < 1) return items;
    var counts = {};
    return items.filter(function (f) {
      counts[f.rule] = (counts[f.rule] || 0) + 1;
      if (counts[f.rule] <= max) return true;
      suppressed.perRuleCap++;
      suppressed.byRule[f.rule] = (suppressed.byRule[f.rule] || 0) + 1;
      return false;
    });
  }

  // Round-robin across rules prevents one noisy heuristic from consuming the
  // entire optional-advisory budget.
  function fairCap(items, max, suppressed) {
    if (!Number.isFinite(max) || max < 0 || items.length <= max) return items;
    var buckets = {}, order = [];
    items.forEach(function (item) {
      if (!buckets[item.rule]) { buckets[item.rule] = []; order.push(item.rule); }
      buckets[item.rule].push(item);
    });
    // Rarest rules first: when more rules fire than the cap holds, the rule repeating dozens of
    // times loses its tail before a rule with one signal loses that signal.
    order.sort(function (a, b) { return buckets[a].length - buckets[b].length; });
    var out = [], index = 0;
    while (out.length < max && order.length) {
      var rule = order[index % order.length];
      if (buckets[rule].length) out.push(buckets[rule].shift());
      if (!buckets[rule].length) {
        order.splice(index % order.length, 1);
        if (!order.length) break;
      } else index++;
    }
    suppressed.advisoryCap += items.length - out.length;
    items.forEach(function (item) {
      if (out.indexOf(item) < 0) suppressed.byRule[item.rule] = (suppressed.byRule[item.rule] || 0) + 1;
    });
    return out;
  }

  function countSeverities(items) {
    var counts = { Fail: 0, Risk: 0, Polish: 0 };
    items.forEach(function (f) { counts[f.severity] = (counts[f.severity] || 0) + 1; });
    return counts;
  }

  // ------------------------------- rules -------------------------------

  function ruleContrast(ctx) {
    var cfg = ctx.cfg;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        return n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var seen = new Set();
    var n;
    while ((n = walker.nextNode())) {
      // skip emoji/symbol/punctuation-only runs — their contrast is not meaningful
      if (!/[\p{L}\p{N}]/u.test(n.textContent)) continue;
      var el = n.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (!isVisible(el) || isExempt(el)) continue;
      var cs = getComputedStyle(el);
      var fg = parseColor(cs.color);
      if (!fg) continue;
      var bg = contrastBg(el);
      var fgOnBg = fg[3] < 1 ? composite(fg, bg.rgb) : fg.slice(0, 3);
      var ratio = contrast(fgOnBg, bg.rgb);
      var px = parseFloat(cs.fontSize);
      var bold = (parseInt(cs.fontWeight, 10) || 400) >= 700;
      var large = px >= 24 || (px >= 18.66 && bold);
      var min = large ? cfg.contrast.large : cfg.contrast.normal;
      var txt = el.textContent.trim().slice(0, 40);
      if (bg.indeterminate) {
        ctx.findings.push(mk('effectiveContrast', 'Risk', 'needs-visual', cssPath(el),
          'Text "' + txt + '" uses unresolved background or paint compositing — rendered-pixel contrast review is required.',
          { ratioVsResolvedBg: round2(ratio), bgIndeterminateReason: bg.reason }, { min: min }, rectOf(el),
          'Sample the text pixels from a screenshot crop; ensure ' + min + ':1 against the actual rendered background.'));
        continue;
      }
      if (ratio >= min) continue;
      ctx.findings.push(mk('effectiveContrast', 'Fail', 'auto-measured', cssPath(el),
        'Text "' + txt + '" contrast ' + round2(ratio) + ':1 is below ' + min + ':1.',
        { ratio: round2(ratio), fg: rgbStr(fgOnBg), bg: rgbStr(bg.rgb), fontPx: px, bold: bold, large: large },
        { min: min }, rectOf(el),
        brandFix(bg.rgb) || ('Raise foreground/background contrast to at least ' + min + ':1.')));
    }
  }

  function rulePlaceholder(ctx) {
    var cfg = ctx.cfg;
    qsa('input[placeholder], textarea[placeholder]').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var placeholderText = el.getAttribute('placeholder') || '';
      if (!placeholderText.trim() || !el.matches(':placeholder-shown')) return;
      var ph = getComputedStyle(el, '::placeholder');
      var fg = parseColor(ph.color);
      if (!fg) return;
      var placeholderOpacity = parseFloat(ph.opacity);
      if (Number.isFinite(placeholderOpacity)) fg[3] *= Math.max(0, Math.min(1, placeholderOpacity));
      var bg = contrastBg(el, ph);
      var fgOnBg = fg[3] < 1 ? composite(fg, bg.rgb) : fg.slice(0, 3);
      var ratio = contrast(fgOnBg, bg.rgb);
      var px = parseFloat(ph.fontSize || getComputedStyle(el).fontSize);
      var bold = (parseInt(ph.fontWeight || getComputedStyle(el).fontWeight, 10) || 400) >= 700;
      var large = px >= 24 || (px >= 18.66 && bold);
      var min = large ? cfg.contrast.large : cfg.contrast.normal;
      var confidence = bg.indeterminate ? 'needs-visual' : 'auto-measured';
      if (!bg.indeterminate && ratio >= min) return;
      ctx.findings.push(mk('placeholderContrast', confidence === 'needs-visual' ? 'Risk' : 'Fail', confidence, cssPath(el),
        bg.indeterminate
          ? 'Placeholder "' + placeholderText.slice(0, 30) + '" uses unresolved background or paint compositing — rendered-pixel contrast review is required.'
          : 'Placeholder "' + placeholderText.slice(0, 30) + '" contrast ' + round2(ratio) + ':1 below ' + min + ':1.',
        { ratio: round2(ratio), fg: rgbStr(fgOnBg), bg: rgbStr(bg.rgb), fontPx: px, bold: bold, large: large,
          bgIndeterminateReason: bg.reason || null }, { min: min }, rectOf(el),
        'Darken/lighten placeholder text; placeholders are not a substitute for a visible label.'));
    });
  }

  function ruleNonTextContrast(ctx) {
    var min = cfgNumber(ctx.cfg.contrast.nonText, 3);
    var fieldSelector = 'textarea,select,' +
      'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset])' +
      ':not([type=image]):not([type=range]):not([type=color]):not([type=file])';

    qsa(fieldSelector).forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var cs = getComputedStyle(el);
      var type = (el.getAttribute('type') || '').toLowerCase();
      var appearance = cs.appearance || cs.webkitAppearance || '';
      if ((type === 'checkbox' || type === 'radio') && appearance !== 'none') return;

      var adjacent = effectiveBg(el.parentElement || document.body);
      var cues = boundaryContrastCues(cs, adjacent.rgb);
      // A transparent, borderless input can use its immediate wrapper as the
      // visible field boundary (for example, an input inside a chip editor).
      // Check that wrapper against its own adjacent surface before judging the input.
      if (cs.backgroundColor === 'rgba(0, 0, 0, 0)' &&
          parseFloat(cs.borderTopWidth) === 0 && parseFloat(cs.borderRightWidth) === 0 &&
          parseFloat(cs.borderBottomWidth) === 0 && parseFloat(cs.borderLeftWidth) === 0 &&
          el.parentElement) {
        var wrapper = el.parentElement;
        var wrapperCues = boundaryContrastCues(getComputedStyle(wrapper), effectiveBg(wrapper.parentElement || document.body).rgb);
        if (wrapperCues.some(function (cue) { return cue.ratio >= min; })) return;
      }
      var best = cues.reduce(function (current, cue) {
        return !current || cue.ratio > current.ratio ? cue : current;
      }, null);
      var complex = adjacent.indeterminate ||
        (cs.backgroundImage && cs.backgroundImage !== 'none') ||
        (cs.borderImageSource && cs.borderImageSource !== 'none') ||
        (cs.boxShadow && cs.boxShadow !== 'none') ||
        (cs.filter && cs.filter !== 'none');
      if (best && best.ratio >= min) return;

      var confidence = complex ? 'needs-visual' : 'auto-measured';
      var finding = mk('nonTextContrast', confidence === 'auto-measured' ? 'Fail' : 'Risk', confidence, cssPath(el),
        'Form control boundary has no confirmed visual cue at or above ' + min + ':1 against its adjacent background.',
        {
          bestCue: best ? best.kind : 'none',
          bestRatio: best ? round2(best.ratio) : 1,
          cues: contrastEvidence(cues, 6),
          backgroundIndeterminateReason: adjacent.reason || null
        },
        { min: min }, rectOf(el),
        'Raise a required border, underline, or fill cue to at least ' + min + ':1; keep complex effects only when pixel review proves the boundary remains visible.');
      ctx.findings.push(finding);
    });

    var forced = matchMedia('(forced-colors: active)').matches;
    qsa('button,a[href],[role=button],[role=link]').forEach(function (control) {
      if (!isVisible(control) || isExempt(control)) return;
      if (/[\p{L}\p{N}]/u.test((control.innerText || '').trim())) return;
      var hasSvg = qsa('svg', control).some(isVisible);
      var symbolText = (control.innerText || '').trim();
      var drawn = cssIconGraphics(control);
      if (!hasSvg && !symbolText && !drawn.masks.length) {
        if (forced) forcedIconSignal(ctx, control, drawn);
        return;
      }

      var surface = effectiveBg(drawn.selfMasked ? control.parentElement || document.body : control);
      var paints = iconContrastPaints(control, surface.rgb, drawn.masks);
      if (!paints.length) return;
      var low = paints.filter(function (paint) { return paint.ratio < min; });
      if (!low.length && !surface.indeterminate) return;

      var simple = paints.length === 1 && !surface.indeterminate;
      ctx.findings.push(mk('nonTextContrast', simple ? 'Fail' : 'Risk', simple ? 'auto-measured' : 'needs-visual', cssPath(control),
        'Icon-only control has no confirmed icon paint at or above ' + min + ':1 against its immediate surface.',
        {
          paints: contrastEvidence(paints, 8),
          backgroundIndeterminateReason: surface.reason || null
        },
        { min: min }, rectOf(control),
        'Increase the required icon or state indicator contrast to at least ' + min + ':1; pixel-check multi-color icons and icons over imagery.'));
    });
  }

  function ruleInlineLinkAffordance(ctx) {
    var min = cfgNumber(ctx.cfg.contrast.colorCue, 3);
    qsa('a[href]').forEach(function (link) {
      if (!isVisible(link) || isExempt(link)) return;
      if (link.closest('nav,[role=navigation],[role=menu],[role=toolbar],[role=tablist],button,[role=button],h1,h2,h3,h4,h5,h6')) return;
      var prose = link.closest('p,li,dd,dt,blockquote,figcaption');
      if (!prose) return;
      var peer = surroundingTextElement(prose, link);
      if (!peer || hasPersistentLinkCue(link, peer)) return;

      var linkColor = renderedForeground(link);
      var peerColor = renderedForeground(peer);
      if (!linkColor || !peerColor) return;
      var ratio = contrast(linkColor, peerColor);
      var sameColor = rgbDistance(linkColor, peerColor) < 1;
      var message;
      var finding;

      if (sameColor) {
        message = 'Inline link has no persistent non-color cue and looks the same as surrounding text.';
        finding = mk('inlineLinkAffordance', 'Risk', 'visual-judgment', cssPath(link), message,
          { linkVsText: round2(ratio), sameColor: true }, { colorCueMin: min }, rectOf(link),
          'Underline the link or add another persistent non-color cue that distinguishes it from prose.');
      } else if (ratio < min) {
        message = 'Inline link is distinguished only by color, but its color differs from surrounding text by only ' + round2(ratio) + ':1.';
        finding = mk('inlineLinkAffordance', 'Fail', 'auto-measured', cssPath(link), message,
          { linkVsText: round2(ratio), sameColor: false }, { colorCueMin: min }, rectOf(link),
          'Add a persistent underline or other non-color cue; do not rely on a sub-' + min + ':1 text-color difference.');
        finding.standard = 'WCAG 1.4.1';
      } else {
        message = 'Inline link relies on a ' + round2(ratio) + ':1 color difference alone; verify a non-color cue appears on hover and keyboard focus.';
        finding = mk('inlineLinkAffordance', 'Risk', 'visual-judgment', cssPath(link), message,
          { linkVsText: round2(ratio), sameColor: false }, { colorCueMin: min }, rectOf(link),
          'Prefer a persistent underline; otherwise prove a non-color cue on both hover and keyboard focus.');
        finding.standard = 'WCAG 1.4.1';
      }
      ctx.findings.push(finding);
    });
  }

  function ruleHOverflow(ctx) {
    var de = document.documentElement;
    var tol = ctx.cfg.overflowTolerancePx;
    if (de.scrollWidth <= de.clientWidth + tol) return;
    // find widest visible offenders that cross the viewport's right edge
    var vw = de.clientWidth, offenders = [], exemptOverflow = false;
    ctx.elements.forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (ctx.cfg.adaptation === 'reflow-320' && el.closest('[data-ui-audit-reflow-exempt=true]')) {
        var exemptRect = el.getBoundingClientRect();
        if (exemptRect.right > vw + tol) exemptOverflow = true;
        return;
      }
      var cs = getComputedStyle(el);
      if (/(auto|scroll)/.test(cs.overflowX) || insideHorizontalScroller(el)) return;
      var r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > vw + tol && r.left < vw) {
        offenders.push({ el: el, over: Math.round(r.right - vw) });
      }
    });
    if (!offenders.length && exemptOverflow) return;
    offenders.sort(function (a, b) { return b.over - a.over; });
    ctx.findings.push(mk('horizontalOverflow', 'Fail', 'auto-measured', 'html',
      'Page scrolls horizontally: scrollWidth ' + de.scrollWidth + ' > viewport ' + vw + '.',
      { scrollWidth: de.scrollWidth, clientWidth: vw,
        topOffenders: offenders.slice(0, 5).map(function (o) { return { selector: cssPath(o.el), overflowPx: o.over }; }) },
      { tolerancePx: tol }, null,
      'Constrain the widest offender (max-width:100%, min-width:0 on flex children, wrap/truncate text).'));
  }

  function ruleOffViewport(ctx) {
    var vw = document.documentElement.clientWidth;
    ctx.elements.forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (!hasOwnText(el) && el.childElementCount) return;
      var r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      // fully outside horizontally (and not a known carousel/offscreen-by-design pattern)
      if (r.left >= vw - 1 || r.right <= 1) {
        var cs = getComputedStyle(el);
        if (/(auto|scroll)/.test(getComputedStyle(el.parentElement || el).overflowX)) return;
        if (cs.position === 'fixed') return;
        ctx.findings.push(mk('offViewport', 'Risk', 'auto-measured', cssPath(el),
          'Element renders outside the viewport horizontally (left ' + Math.round(r.left) + ', right ' + Math.round(r.right) + ', vw ' + vw + ').',
          { left: Math.round(r.left), right: Math.round(r.right), vw: vw }, {}, rectOf(el),
          'If hidden by design use display:none/visibility:hidden; otherwise bring it on-screen.'));
      }
    });
  }

  function ruleStickyOverlap(ctx) {
    var bars = ctx.elements.filter(function (el) {
      if (!isVisible(el) || isExempt(el)) return false;
      var p = getComputedStyle(el).position;
      if (p !== 'fixed' && p !== 'sticky') return false;
      var role = (el.getAttribute('role') || '').toLowerCase();
      if (role === 'dialog' || role === 'tooltip' || role === 'menu' || el.getAttribute('aria-modal') === 'true') return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!bars.length) return;
    var reported = new Set();
    bars.forEach(function (bar) {
      var br = bar.getBoundingClientRect();
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode: function (n) { return n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT; }
      });
      var n;
      while ((n = walker.nextNode())) {
        var el = n.parentElement;
        if (!el || bar.contains(el) || reported.has(el)) continue;
        if (!isVisible(el) || isExempt(el)) continue;
        var r = el.getBoundingClientRect();
        var ix = intersect(r, br);
        if (!ix) continue;
        // sample the intersection center: if the bar (or its child) is on top, content is occluded
        var cx = ix.x + ix.w / 2, cy = ix.y + ix.h / 2;
        if (cx < 0 || cy < 0 || cx > root.innerWidth || cy > root.innerHeight) continue;
        var top = document.elementFromPoint(cx, cy);
        if (top && (top === bar || bar.contains(top))) {
          reported.add(el);
          ctx.findings.push(mk('stickyOverlapContent', 'Fail', 'auto-measured', cssPath(el),
            'Content "' + el.textContent.trim().slice(0, 30) + '" is covered by a ' + getComputedStyle(bar).position + ' bar (' + cssPath(bar) + ').',
            { contentRect: rectOf(el), barRect: rectOf(bar), overlapPx: Math.round(ix.h) }, {}, rectOf(el),
            'Reserve space for the bar (padding-bottom / scroll-padding / safe-area-inset-bottom) so content is not occluded.'));
        }
      }
    });
  }

  function ruleCollapse(ctx) {
    var px = ctx.cfg.collapsePx;
    ctx.elements.forEach(function (el) {
      if (isExempt(el)) return;
      var hasContent = el.childElementCount > 0 || hasOwnText(el);
      if (!hasContent) return;
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      var r = el.getBoundingClientRect();
      var collapsedH = r.height <= px && el.scrollHeight > px + 4;
      var collapsedW = r.width <= px && el.scrollWidth > px + 4;
      if (!collapsedH && !collapsedW) return;
      // confirm children actually want more room
      var childMax = 0;
      for (var i = 0; i < el.children.length; i++) {
        childMax = Math.max(childMax, el.children[i].scrollHeight, el.children[i].getBoundingClientRect().height);
      }
      if (collapsedH && childMax <= px + 4 && el.scrollHeight <= px + 4) return;
      // walk up to find first ancestor whose box is ~0 while its parent is large (the break point)
      var breakAt = el, p = el;
      while (p && p.parentElement) {
        var ph = p.getBoundingClientRect().height;
        var pph = p.parentElement.getBoundingClientRect().height;
        if (ph <= px && pph > 20) { breakAt = p; break; }
        p = p.parentElement;
      }
      ctx.findings.push(mk('ancestorCollapse', 'Fail', 'auto-measured', cssPath(el),
        'Region has content (scrollHeight ' + el.scrollHeight + ') but rendered box collapsed to ' + Math.round(r.height) + '×' + Math.round(r.width) + '. Likely break at ' + cssPath(breakAt) + '.',
        { renderedH: Math.round(r.height), renderedW: Math.round(r.width), scrollHeight: el.scrollHeight, breakAt: cssPath(breakAt) }, { collapsePx: px }, rectOf(el),
        'A flex/grid sizing chain broke: give the breaking ancestor a resolved height or flex:1; min-height:0; height:100%.'));
    });
  }

  function ruleTextClip(ctx) {
    var tol = ctx.cfg.overflowTolerancePx;
    ctx.elements.forEach(function (el) {
      if (!isVisible(el) || isExempt(el) || !hasOwnText(el)) return;
      var cs = getComputedStyle(el);
      var overX = el.scrollWidth > el.clientWidth + tol, overY = el.scrollHeight > el.clientHeight + tol;
      if (!overX && !overY) return;
      var hidX = /(hidden|clip)/.test(cs.overflowX), hidY = /(hidden|clip)/.test(cs.overflowY);
      var bg = parseColor(cs.backgroundColor);
      var controlLike = el.matches('button,[role=button],input,select,.btn,.chip,.pill,.badge,.tag') ||
        (parseFloat(cs.borderTopLeftRadius) > 0 && bg && bg[3] > 0.1);
      // escaping: content wider than the box but overflow visible on a control -> text spills out
      if (overX && /visible/.test(cs.overflowX) && controlLike) {
        ctx.findings.push(mk('textClip', 'Fail', 'auto-measured', cssPath(el),
          'Text escapes its control box: "' + el.textContent.trim().slice(0, 30) + '" (content ' + el.scrollWidth + 'px > box ' + el.clientWidth + 'px, overflow visible).',
          { scrollW: el.scrollWidth, clientW: el.clientWidth }, {}, rectOf(el),
          'Constrain/wrap/truncate the label, or size the control to its content.'));
        return;
      }
      var clippedX = hidX && overX, clippedY = hidY && overY;
      if (!clippedX && !clippedY) return;
      var ellipsis = cs.textOverflow === 'ellipsis';
      var clamp = cs.webkitLineClamp && cs.webkitLineClamp !== 'none';
      var intentional = (ellipsis && clippedX && !clippedY) || clamp;
      ctx.findings.push(mk('textClip', intentional ? 'Risk' : 'Fail', 'auto-measured', cssPath(el),
        (intentional ? 'Text is truncated' : 'Text is silently clipped') + ': "' + el.textContent.trim().slice(0, 30) + '" (scroll ' + el.scrollWidth + '×' + el.scrollHeight + ' vs client ' + el.clientWidth + '×' + el.clientHeight + ').',
        { scrollW: el.scrollWidth, clientW: el.clientWidth, scrollH: el.scrollHeight, clientH: el.clientHeight, ellipsis: ellipsis, lineClamp: clamp }, {}, rectOf(el),
        intentional ? 'Confirm truncated content is reachable elsewhere (tooltip/expand); otherwise widen/allow wrap.' : 'Allow wrap, add ellipsis with a reveal, or widen the container — content is disappearing.'));
    });
  }

  function ruleInvisibleContent(ctx) {
    ctx.elements.forEach(function (el) {
      var cs = getComputedStyle(el);
      if (cs.display === 'none') return;
      var hiddenVis = cs.visibility === 'hidden';
      var transparent = parseFloat(cs.opacity) === 0;
      if (!hiddenVis && !transparent) return;
      // exempt intentional hidden patterns
      if (el.closest('[aria-hidden=true],[inert],[hidden],[role=tabpanel],[role=dialog],[role=tooltip],[role=menu],[role=listbox],details:not([open])')) return;
      // skip fade-in elements (a real opacity transition or animation is declared).
      // NB: default computed transition-property is "all" with 0s duration — require duration > 0.
      var fadingIn = (/(opacity|all)/.test(cs.transitionProperty) && parseFloat(cs.transitionDuration) > 0) || cs.animationName !== 'none';
      if (transparent && fadingIn) return;
      var t = (el.textContent || '').trim();
      if (t.length < 8 || !/[\p{L}\p{N}]/u.test(t)) return;
      // report once at the outermost hidden ancestor
      var p = el.parentElement;
      if (p) { var pcs = getComputedStyle(p); if (pcs.visibility === 'hidden' || parseFloat(pcs.opacity) === 0) return; }
      ctx.findings.push(mk('invisibleContent', 'Risk', 'needs-visual', cssPath(el),
        (hiddenVis ? 'visibility:hidden' : 'opacity:0') + ' element still holds meaningful text in the DOM: "' + t.slice(0, 30) + '".',
        { textLength: t.length, reason: hiddenVis ? 'visibility:hidden' : 'opacity:0' }, {}, rectOf(el),
        'If it should show, make it visible; if intentionally hidden use display:none or aria-hidden so it is not an invisible-but-present surface.'));
    });
  }

  function ruleTapTarget(ctx) {
    var cfg = ctx.cfg.tap;
    var sel = 'button,[role=button],a[href],input:not([type=hidden]),select,textarea,[onclick],[role=tab],[role=menuitem]';
    var targets = qsa(sel).filter(function (el) {
      if (!isVisible(el) || isExempt(el)) return false;
      if (el.closest('[data-ui-audit-target-exempt=true]')) return false;
      if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') return false; // inline text link
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    targets.forEach(function (el) {
      var r = el.getBoundingClientRect();
      var small = Math.min(r.width, r.height);
      if (small < cfg.fail) {
        var spacing = targetSpacingProof(el, targets, cfg.fail);
        if (!spacing.passes) {
          ctx.findings.push(mk('targetSizeMinimum', 'Fail', 'auto-measured', cssPath(el),
            'Pointer target ' + Math.round(r.width) + '×' + Math.round(r.height) + 'px is below ' + cfg.fail + 'px and its spacing exception fails.',
            { w: Math.round(r.width), h: Math.round(r.height), nearestGapPx: round2(spacing.nearestGapPx), nearestSelector: spacing.nearestSelector },
            { min: cfg.fail, spacingCircleDiameter: cfg.fail }, rectOf(el),
            'Increase the hit area to at least ' + cfg.fail + '×' + cfg.fail + 'px, or provide enough separation for the WCAG spacing exception.'));
        }
      }
      if (ctx.isMobile && small >= cfg.fail && small < cfg.risk) {
        ctx.findings.push(mk('targetSizeMinimum', 'Polish', 'auto-measured', cssPath(el),
          'Pointer target ' + Math.round(r.width) + '×' + Math.round(r.height) + 'px meets the minimum but is under the comfortable ' + cfg.risk + 'px mobile size.',
          { w: Math.round(r.width), h: Math.round(r.height) }, { comfortable: cfg.risk }, rectOf(el),
          'Aim for ' + cfg.risk + 'px touch targets on mobile.'));
      }
    });
  }

  // WCAG 2.5.8 spacing exception: a 24 CSS-px diameter circle centered on a
  // sub-minimum target must not intersect another target (or another such circle).
  function targetSpacingProof(el, targets, diameter) {
    var r = el.getBoundingClientRect();
    var cx = r.left + r.width / 2, cy = r.top + r.height / 2, radius = diameter / 2;
    var proof = { passes: true, nearestGapPx: Infinity, nearestSelector: null };
    targets.forEach(function (other) {
      if (other === el || el.contains(other) || other.contains(el)) return;
      var o = other.getBoundingClientRect();
      var ocx = o.left + o.width / 2, ocy = o.top + o.height / 2;
      var otherSmall = Math.min(o.width, o.height) < diameter;
      var distance;
      if (otherSmall) {
        distance = Math.sqrt(Math.pow(cx - ocx, 2) + Math.pow(cy - ocy, 2)) - diameter;
      } else {
        var dx = Math.max(o.left - cx, 0, cx - o.right);
        var dy = Math.max(o.top - cy, 0, cy - o.bottom);
        distance = Math.sqrt(dx * dx + dy * dy) - radius;
      }
      if (distance < proof.nearestGapPx) {
        proof.nearestGapPx = distance;
        proof.nearestSelector = cssPath(other);
      }
      if (distance < 0) proof.passes = false;
    });
    if (!Number.isFinite(proof.nearestGapPx)) proof.nearestGapPx = null;
    return proof;
  }

  function rulePrimaryAffordance(ctx) {
    // primary submit that is NOT disabled but reads as disabled (pale, low fill contrast)
    if (matchMedia('(forced-colors: active)').matches) return;
    var forms = qsa('form');
    var scopes = forms.length ? forms : [document.body];
    scopes.forEach(function (scope) {
      var btns = qsa('button,[type=submit],[role=button],input[type=submit]', scope).filter(function (b) {
        return isVisible(b) && !isExempt(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      });
      if (!btns.length) return;
      // Candidate primary must carry actual submit/primary semantics. Picking the
      // largest arbitrary button on a page mistakes filters and tabs for CTAs.
      var primary = btns.filter(function (b) {
        return !!b.form && (b.type === 'submit' || b.getAttribute('type') === 'submit');
      })[0];
      if (!primary) primary = btns.filter(function (b) {
        return b.matches('[data-primary=true],.primary,.primary-action,[class*=primary]');
      })[0];
      if (!primary) return;
      var cs = getComputedStyle(primary);
      var fill = parseColor(cs.backgroundColor);
      if (!fill || fill[3] < 0.1) return; // ghost/outline button — different pattern
      var pageBg = effectiveBg(primary.parentElement || document.body).rgb;
      var fillContrast = contrast(fill.slice(0, 3), pageBg);
      var sat = saturation(fill.slice(0, 3));
      if (sat < 0.25 && fillContrast < 1.5) {
        ctx.findings.push(mk('disabledLookingPrimary', 'Risk', 'visual-judgment', cssPath(primary),
          'Primary action "' + primary.textContent.trim().slice(0, 24) + '" is enabled but reads as disabled (pale fill, saturation ' + round2(sat) + ', fill-vs-page contrast ' + round2(fillContrast) + ':1).',
          { saturation: round2(sat), fillVsPage: round2(fillContrast), fill: rgbStr(fill.slice(0, 3)) }, { satMin: 0.25, fillContrastMin: 1.5 }, rectOf(primary),
          'Give the primary action a saturated/filled treatment distinct from disabled and secondary buttons.'));
      }
    });
  }

  function ruleSelectedState(ctx) {
    // segmented/tab/radio groups: ambiguous or inverted selection
    var groups = [];
    qsa('[role=tablist],[role=radiogroup]').forEach(function (g) { groups.push(g); });
    // Non-ARIA custom segmented controls must opt in with an explicit semantic
    // marker. Arbitrary two-button flex rows are normally primary/secondary CTAs.
    qsa('[data-ui-audit-selection-group],.segmented-control,.segment-control,.seg').forEach(function (g) {
      if (groups.indexOf(g) < 0 && !g.closest('nav,[role=navigation]')) groups.push(g);
    });
    var seenG = new Set();
    groups.forEach(function (g) {
      if (seenG.has(g)) return; seenG.add(g);
      var items = Array.prototype.filter.call(g.querySelectorAll('[role=tab],[role=radio],button,a'), function (c) {
        return c.parentElement === g || g.getAttribute('role'); // direct or role-grouped
      }).filter(isVisible);
      if (items.length < 2 || items.length > 4) return;
      // prominence = how much an item's fill stands out from the group's own background.
      // This is what signals "selected" far more reliably than raw fill luminance.
      var containerBg = effectiveBg(g).rgb;
      var info = items.map(function (it) {
        var bg = effectiveBg(it).rgb;
        var selected = it.getAttribute('aria-selected') === 'true' || it.getAttribute('aria-current') != null ||
          it.getAttribute('aria-checked') === 'true' || /\b(active|selected|current|sel)\b/.test(it.className);
        return { el: it, fill: bg, prominence: contrast(bg, containerBg), selected: selected };
      });
      var sel = info.filter(function (i) { return i.selected; });
      // ambiguous: no explicit selection but one item stands out from the container -> which is active is unclear
      if (sel.length === 0) {
        var proms = info.map(function (i) { return i.prominence; });
        var spread = Math.max.apply(null, proms);
        if (spread > 1.6) {
          ctx.findings.push(mk('selectedStateAmbiguity', 'Risk', 'visual-judgment', cssPath(g),
            'Segmented/tab group has no programmatic selected state (aria-selected/current) yet one item stands out — which is active is ambiguous.',
            { maxProminence: round2(spread), items: info.length }, {}, rectOf(g),
            'Mark the active item with aria-selected/aria-current and a clear, higher-emphasis visual state.'));
        }
        return;
      }
      // inversion: an UNSELECTED item stands out from the container more than the selected one does
      var selected = sel[0];
      info.forEach(function (i) {
        if (i.selected) return;
        if (i.prominence > 1.5 && i.prominence > selected.prominence * 1.4) {
          ctx.findings.push(mk('selectedStateAmbiguity', 'Risk', 'visual-judgment', cssPath(i.el),
            'Unselected item "' + i.el.textContent.trim().slice(0, 20) + '" stands out more than the selected one (fill prominence ' + round2(i.prominence) + ':1 vs selected ' + round2(selected.prominence) + ':1).',
            { unselProminence: round2(i.prominence), selProminence: round2(selected.prominence) }, {}, rectOf(i.el),
            'Make the selected item the most prominent; keep unselected items legible but clearly secondary.'));
        }
      });
    });
  }

  function chromaOf(rgb) { return Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]); }

  // The cell's or item's own fill, composited over what sits behind it. Null when the
  // element paints no fill of its own (it shows its ancestor's background).
  function ownFill(el) {
    var c = parseColor(getComputedStyle(el).backgroundColor);
    if (!c || c[3] < 0.05) return null;
    var behind = effectiveBg(el.parentElement || document.body).rgb;
    return c[3] >= 0.999 ? c.slice(0, 3) : composite(c, behind);
  }

  function ruleChromaticSelectionFill(ctx) {
    // Selection marked by a saturated brand/teal fill: the frame competes with the data it
    // frames. A neutral fill plus an outline, bar, or check carries the same state.
    var SELECTED = '[aria-selected=true],[aria-current]:not([aria-current=false]),[aria-pressed=true],[aria-checked=true]';
    qsa(SELECTED).forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (el.matches('input,html,body,main,[role=main]')) return;
      var fill = ownFill(el);
      if (!fill) return;
      var behind = effectiveBg(el.parentElement || document.body).rgb;
      var chroma = chromaOf(fill);
      if (chroma < ctx.cfg.color.selectionChromaMin) return;
      if (contrast(fill, behind) < 1.1 && chromaOf(behind) >= chroma - 10) return; // same fill as its surroundings
      // Siblings painted with the same hue while unselected: the hue is the item's own
      // color (a status chip, a category swatch), not the selection marker.
      var peers = Array.prototype.filter.call((el.parentElement || document.body).children, function (s) {
        return s !== el && s.tagName === el.tagName && !s.matches(SELECTED) && isVisible(s);
      });
      var peerSameHue = peers.some(function (s) {
        var f = ownFill(s);
        return f && chromaOf(f) >= ctx.cfg.color.selectionChromaMin && hueBucket(f) === hueBucket(fill);
      });
      if (peerSameHue) return;
      ctx.findings.push(mk('chromaticSelectionFill', 'Polish', 'auto-measured', cssPath(el),
        'Selected item "' + labelText(el).slice(0, 24) + '" is marked by a saturated fill (' + rgbStr(fill) + '). Colored chrome competes with the data and status colors it frames.',
        { fill: rgbStr(fill), chroma: Math.round(chroma), behind: rgbStr(behind) }, { chromaMax: ctx.cfg.color.selectionChromaMin },
        rectOf(el),
        'Keep the selected fill neutral (a gray step from its surroundings) and carry the state with an outline, a leading bar, or a check icon; spend hue on data and status.'));
    });
  }

  function ruleValueShadedCells(ctx) {
    // A plain data table whose cells are tinted by their value (a heat-map background).
    // Magnitude reads better as sort order, aligned numbers, or an inline bar, and the
    // tint fights status colors. A real heat map is a baseline entry for this rule only;
    // a whitelist selector would also silence contrast checks on the tinted cells.
    dataTables().forEach(function (table) {
      var rows = bodyRows(table);
      if (rows.length < 3) return;
      var tableBg = effectiveBg(table).rgb;
      var columns = rows[0].cells.length;
      for (var index = 0; index < columns; index++) {
        var shaded = [];
        var distinct = {};
        rows.forEach(function (row) {
          var cell = row.cells[index];
          if (!cell || cell.tagName !== 'TD' || !isVisible(cell) || isExempt(cell)) return;
          var text = (cell.innerText || cell.textContent || '').trim();
          if (!/\d/.test(text) || (text.match(/\p{L}/gu) || []).length > 3) return;
          var fill = ownFill(cell);
          if (!fill || chromaOf(fill) < ctx.cfg.color.cellChromaMin || contrast(fill, tableBg) < 1.03) return;
          shaded.push(cell);
          distinct[rgbStr(fill)] = true;
        });
        var fills = Object.keys(distinct);
        if (shaded.length < 3 || fills.length < 3) continue;
        var headerRow = qsa('thead tr', table)[0] || qsa('tr', table).filter(function (r) { return r.querySelector('th'); })[0];
        var header = headerRow && headerRow.cells[index];
        ctx.findings.push(mk('valueShadedCells', 'Polish', 'auto-measured', cssPath(header || shaded[0]),
          'Numeric column paints ' + shaded.length + ' cells in ' + fills.length + ' different tints by value. Every row becomes a color patch and the tints compete with status colors.',
          { column: index + 1, header: header ? labelText(header) : null, shadedCells: shaded.length, distinctFills: fills.slice(0, 6) },
          { distinctFillsMax: 2 }, rectOf(shaded[0]),
          'Keep cell backgrounds neutral and show magnitude with sort order, end-aligned numbers, or an inline bar. For a deliberate heat map, add a baseline entry with this rule and selector.'));
      }
    });
  }

  function ruleAuthConflict(ctx) {
    var hasPassword = qsa('input[type=password]').some(isVisible);
    var routeAuth = /(login|signin|sign-in|signup|sign-up|register|auth)/i.test(location.href);
    var modeWords = /(로그인|회원가입|sign in|sign up|log in|login|register)/i;
    var modeSelector = qsa('[role=tablist],.seg,[class*=tab],[class*=segment]').some(function (g) {
      return isVisible(g) && modeWords.test(g.textContent || '');
    });
    var authCtx = hasPassword || routeAuth || modeSelector;
    if (!authCtx) return;
    // persistent app nav: role=navigation OR fixed bottom bar with >=3 link/tab items
    var navs = qsa('nav,[role=navigation]').concat(ctx.elements.filter(function (el) {
      var cs = getComputedStyle(el);
      return cs.position === 'fixed' && (parseFloat(cs.bottom) === 0) && isVisible(el);
    })).filter(function (el, i, arr) { return arr.indexOf(el) === i; }); // dedupe
    var words = ctx.cfg.authedNavWords;
    var reportedNav = new Set();
    navs.forEach(function (nav) {
      if (!isVisible(nav) || reportedNav.has(nav)) return;
      reportedNav.add(nav);
      var items = qsa('a,[role=tab],button', nav).filter(isVisible);
      if (items.length < 3) return;
      var active = items.filter(function (it) {
        return it.getAttribute('aria-current') != null || it.getAttribute('aria-selected') === 'true' ||
          /\b(active|selected|current)\b/.test(it.className);
      });
      var hit = active.filter(function (it) {
        var t = (it.textContent || '').toLowerCase() + ' ' + (it.getAttribute('href') || '').toLowerCase();
        return words.some(function (w) { return t.indexOf(w) >= 0; });
      });
      if (hit.length) {
        ctx.findings.push(mk('authModeNavConflict', 'Risk', 'visual-judgment', cssPath(nav),
          'Auth screen shows the authenticated app nav with an account/profile tab highlighted ("' + hit[0].textContent.trim().slice(0, 16) + '") — contradictory signed-in/signed-out state.',
          { activeAuthedItem: hit[0].textContent.trim().slice(0, 24) }, {}, rectOf(nav),
          'Hide or neutralize the authenticated nav on auth screens, or do not mark an account tab active while signed out.'));
      } else if (active.length === 0 && (hasPassword || modeSelector)) {
        ctx.findings.push(mk('authModeNavConflict', 'Risk', 'visual-judgment', cssPath(nav),
          'Auth screen shows a persistent app nav (' + items.length + ' items). Verify it does not contradict the signed-out flow.',
          { navItems: items.length }, {}, rectOf(nav),
          'Confirm browsing-while-signed-out is intended; otherwise hide app nav during auth.'));
      }
    });
  }

  function ruleMedia(ctx) {
    qsa('img').forEach(function (img) {
      if (isExempt(img)) return;
      var visible = isVisible(img);
      if (img.complete && img.naturalWidth === 0 && (img.getAttribute('src') || img.srcset)) {
        ctx.findings.push(mk('brokenOrDistortedMedia', 'Fail', 'auto-measured', cssPath(img),
          'Broken image (naturalWidth 0): ' + (img.getAttribute('src') || '').slice(0, 60),
          { src: (img.getAttribute('src') || '').slice(0, 120), alt: img.alt || null }, {}, rectOf(img),
          'Fix the src/path or provide a fallback; ensure meaningful images have alt text.'));
        return;
      }
      if (!visible || !img.naturalWidth) return;
      var r = img.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      var cs = getComputedStyle(img);
      var natAR = img.naturalWidth / img.naturalHeight, renAR = r.width / r.height;
      var diff = Math.abs(renAR - natAR) / natAR;
      if (diff > ctx.cfg.mediaAspectTolerance && (cs.objectFit === 'fill' || cs.objectFit === 'unset' || cs.objectFit === '')) {
        ctx.findings.push(mk('brokenOrDistortedMedia', 'Risk', 'auto-measured', cssPath(img),
          'Image is stretched/squished (rendered AR ' + round2(renAR) + ' vs natural ' + round2(natAR) + ').',
          { renderedAR: round2(renAR), naturalAR: round2(natAR) }, { tolerance: ctx.cfg.mediaAspectTolerance }, rectOf(img),
          'Set object-fit:cover/contain or fix width/height to preserve aspect ratio.'));
      }
      if (r.width * (root.devicePixelRatio || 1) > img.naturalWidth * 1.5) {
        ctx.findings.push(mk('brokenOrDistortedMedia', 'Risk', 'auto-measured', cssPath(img),
          'Image is upscaled (' + Math.round(r.width) + 'css×dpr vs natural ' + img.naturalWidth + 'px) and will look blurry.',
          { renderedW: Math.round(r.width), naturalW: img.naturalWidth, dpr: root.devicePixelRatio || 1 }, {}, rectOf(img),
          'Provide a higher-resolution asset (srcset) for this display size.'));
      }
    });
  }

  function ruleUninspectedSurface(ctx) {
    function renderedSurface(el) {
      var node = el;
      while (node && node.nodeType === 1) {
        var style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || parseFloat(style.opacity) < 0.05) return false;
        node = node.parentElement;
      }
      var bounds = el.getBoundingClientRect();
      return bounds.width >= 1 && bounds.height >= 1;
    }
    var candidates = qsa('iframe,canvas,object,embed');
    ctx.elements.forEach(function (el) {
      if (el.shadowRoot && candidates.indexOf(el) < 0) candidates.push(el);
    });
    candidates.forEach(function (el) {
      if (!renderedSurface(el)) return;
      var exemption = el.getAttribute('data-ui-audit-surface-exempt');
      if (typeof exemption === 'string' && exemption.trim()) return;
      var kind = el.shadowRoot ? 'open-shadow-root' : el.tagName.toLowerCase();
      ctx.findings.push(mk('uninspectedSurface', 'Risk', 'needs-visual', cssPath(el),
        'Visible ' + kind + ' content is outside this light-DOM audit and needs separate rendered inspection.',
        { surface: kind, openShadowRoot: !!el.shadowRoot, exemptionReason: exemption || null },
        { separateInspectionRequired: true }, rectOf(el),
        'Inspect the rendered surface separately, or add data-ui-audit-surface-exempt="<reason>" only when equivalent evidence already exists.'));
    });
  }

  function ruleFocusTrap(ctx) {
    var modals = qsa('[role=dialog][aria-modal=true],[role=alertdialog][aria-modal=true]').filter(function (m) {
      return isVisible(m) && getComputedStyle(m).display !== 'none';
    });
    if (!modals.length) return;
    modals = [modals.map(function (modal, order) {
      var rect = modal.getBoundingClientRect();
      var x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
      var y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
      var hit = document.elementsFromPoint(x, y).some(function (el) {
        return el === modal || modal.contains(el);
      });
      var z = parseInt(getComputedStyle(modal).zIndex, 10);
      return { modal: modal, hit: hit, z: isFinite(z) ? z : 0, order: order };
    }).sort(function (a, b) {
      if (a.hit !== b.hit) return a.hit ? 1 : -1;
      if (a.z !== b.z) return a.z - b.z;
      return a.order - b.order;
    }).pop().modal];
    var FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]';
    modals.forEach(function (modal) {
      var outside = qsa(FOCUSABLE).filter(function (el) {
        if (modal.contains(el) || !isVisible(el)) return false;
        if (el.getAttribute('tabindex') === '-1') return false;
        if (el.closest('[inert],[aria-hidden=true]')) return false;
        return true;
      });
      if (outside.length) {
        ctx.findings.push(mk('focusTrapLeak', 'Risk', 'visual-judgment', cssPath(modal),
          'Modal is open with ' + outside.length + ' focusable element(s) behind it; DOM structure alone cannot prove whether Tab escapes.',
          { outsideFocusableCount: outside.length, firstOutside: cssPath(outside[0]), keyboardProbeRequired: true }, {}, rectOf(modal),
          'Verify initial focus plus forward/reverse Tab boundaries with trusted browser input; add inert as defense in depth.'));
      }
    });
  }

  function ruleCLS(ctx) {
    var s = root.__uiAuditState;
    if (!s || typeof s.cls !== 'number' || !s.clsInstalled) {
      ctx.findings.push(mk('layoutShiftCLS', 'Risk', 'needs-visual', 'html',
        'CLS not measured — the layout-shift observer was not installed before navigation.',
        { installed: false }, {}, null,
        'Install __uiAuditInstallCLS() via add_init_script before navigating so CLS is captured from first paint.'));
      return;
    }
    if (s.cls > ctx.cfg.cls.risk) {
      var sev = s.cls > ctx.cfg.cls.fail ? 'Fail' : 'Risk';
      ctx.findings.push(mk('layoutShiftCLS', sev, 'auto-measured', 'html',
        'Cumulative Layout Shift ' + round2(s.cls) + ' exceeds ' + ctx.cfg.cls.risk + '. Content jumps as it loads.',
        { cls: round2(s.cls), sources: (s.clsSources || []).slice(0, 5) }, { risk: ctx.cfg.cls.risk, fail: ctx.cfg.cls.fail }, null,
        'Reserve space for late content (image width/height, skeletons matching final size, no inserted banners above content).'));
    }
  }

  function ruleLoneNarrow(ctx) {
    var cfg = ctx.cfg.layout || { loneNarrowWidth: 180 };
    var threshold = cfg.loneNarrowWidth;
    var sel = 'button,[role=button],.btn,input:not([type=hidden]),select,textarea';
    var candidates = qsa(sel).filter(function (el) {
      if (!isVisible(el) || isExempt(el)) return false;
      if (el.closest('h1,h2,h3,h4,h5,h6,label,[data-ui-audit-layout-exempt=true]')) return false;
      var closestInteractive = el.closest('button,[role=button],a[href],input,select,textarea');
      if (closestInteractive && closestInteractive !== el) return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.width < threshold;
    });

    candidates.forEach(function (el) {
      var r = el.getBoundingClientRect();
      var group = el.closest('[data-ui-audit-control-group],form,[role=group],.toolbar,.filters,.controls');
      if (!group || group === el) return;
      var controls = qsa(sel, group).filter(function (other) {
        if (other === el || !isVisible(other) || isExempt(other)) return false;
        return other.closest('[data-ui-audit-control-group],form,[role=group],.toolbar,.filters,.controls') === group;
      });
      if (controls.length < 2) return;
      var sameRow = controls.some(function (other) {
        var or = other.getBoundingClientRect();
        var overlap = Math.min(r.bottom, or.bottom) - Math.max(r.top, or.top);
        var minH = Math.min(r.height, or.height);
        return overlap > 0 && (overlap >= minH * 0.5 || overlap >= 10);
      });
      if (sameRow) return;
      var adjacentRows = {};
      controls.forEach(function (other) {
        var top = Math.round(other.getBoundingClientRect().top / 6) * 6;
        adjacentRows[top] = (adjacentRows[top] || 0) + 1;
      });
      var hasPeerRow = Object.keys(adjacentRows).some(function (top) {
        return adjacentRows[top] >= 2 && Math.abs(Number(top) - r.top) < Math.max(180, group.getBoundingClientRect().height);
      });
      if (hasPeerRow) {
        var text = (el.textContent || el.value || '').trim().slice(0, 20);
        ctx.findings.push(mk('loneNarrowElement', 'Polish', 'auto-measured', cssPath(el),
          'Narrow control "' + text + '" (' + Math.round(r.width) + 'px) is stranded beside an adjacent row of related controls.',
          { width: Math.round(r.width), text: text, groupSelector: cssPath(group) }, { threshold: threshold }, rectOf(el),
          'Place this element in the same row as other related controls, or increase its width to fill the row if it must be alone.'));
      }
    });
  }

  function ruleExcessiveButtons(ctx) {
    var cfg = ctx.cfg.layout || { maxButtonsInRow: 4 };
    var maxCount = cfg.maxButtonsInRow;

    function isButton(el) {
      if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || el.classList.contains('btn') || el.classList.contains('button')) {
        return true;
      }
      if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit')) {
        return true;
      }
      return false;
    }

    var buttons = qsa('button,[role=button],input[type=button],input[type=submit],.btn,.button').filter(function (el) {
      if (!isVisible(el) || isExempt(el)) return false;
      var r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      return isButton(el);
    });
    var containers = [];
    buttons.forEach(function (button) {
      var container = button.closest('[data-ui-audit-action-group],[role=toolbar],.actions,.toolbar') || button.parentElement;
      if (container && containers.indexOf(container) < 0) containers.push(container);
    });
    containers.forEach(function (container) {
      if (container.closest('nav,[role=navigation],[role=tablist],[data-ui-audit-valid-control-group=true]')) return;
      var local = buttons.filter(function (button) {
        return (button.closest('[data-ui-audit-action-group],[role=toolbar],.actions,.toolbar') || button.parentElement) === container;
      });
      var rows = [];
      local.forEach(function (button) {
        var br = button.getBoundingClientRect();
        var row = rows.filter(function (candidate) { return Math.abs(candidate[0].rect.top - br.top) < 6; })[0];
        if (row) row.push({ el: button, rect: br });
        else rows.push([{ el: button, rect: br }]);
      });
      rows.forEach(function (row) {
      if (row.length > maxCount) {
        var selectors = row.map(function (item) {
          return (item.el.textContent || '').trim().slice(0, 15) || item.el.tagName.toLowerCase();
        }).join(', ');

        ctx.findings.push(mk('excessiveButtonsInRow', 'Polish', 'auto-measured', cssPath(container),
          'Too many buttons listed in a single row (' + row.length + ' buttons: ' + selectors + '). Consider grouping some under a menu/dropdown.',
          { count: row.length }, { max: maxCount }, rectOf(container),
          'Group some or all of these buttons into a dropdown menu (e.g., a "More" action menu) to clean up the row.'));
      }
      });
    });
  }

  function ruleDrift(ctx) {
    var cfg = ctx.cfg.polish;
    var radii = {}, shadows = {}, hues = {}, fontPairs = {};
    ctx.elements.forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var cs = getComputedStyle(el);
      var r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) return;
      if (parseFloat(cs.borderTopLeftRadius) > 0) radii[cs.borderTopLeftRadius] = 1;
      if (cs.boxShadow && cs.boxShadow !== 'none') shadows[cs.boxShadow.slice(0, 40)] = 1;
      var bg = parseColor(cs.backgroundColor);
      if (bg && bg[3] > 0.2) { var h = hueBucket(bg.slice(0, 3)); if (h != null) hues[h] = (hues[h] || 0) + 1; }
      if (hasOwnText(el)) fontPairs[cs.fontSize + '/' + cs.fontWeight] = 1;
    });
    var nRadii = Object.keys(radii).length, nShadows = Object.keys(shadows).length;
    var nHues = Object.keys(hues).filter(function (h) { return hues[h] >= 2; }).length;
    var nFonts = Object.keys(fontPairs).length;
    if (nRadii > cfg.maxRadii) push('border-radius values', nRadii, cfg.maxRadii, 'Consolidate to a small radius scale (e.g. 4/8/12/full).');
    if (nShadows > cfg.maxShadows) push('box-shadow elevations', nShadows, cfg.maxShadows, 'Use a shared elevation scale instead of one-off shadows.');
    if (nHues > cfg.maxAccentHues) push('distinct saturated hues', nHues, cfg.maxAccentHues, 'Reduce accent colors; reserve hue for meaning (status/brand).');
    if (nFonts > cfg.maxFontPairs) push('font-size/weight pairs', nFonts, cfg.maxFontPairs, 'Tighten the type scale; fewer size/weight combinations read as more designed.');
    function push(what, n, max, fix) {
      ctx.findings.push(mk('designSystemDrift', 'Polish', 'visual-judgment', 'html',
        'Design-system drift: ' + n + ' ' + what + ' in use (>' + max + ').',
        { count: n }, { max: max }, null, fix));
    }
  }

  function ruleTinyText(ctx) {
    var cfg = ctx.cfg.polish || { tinyTextPx: 11 };
    var threshold = cfgNumber(cfg.tinyTextPx, 11);
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        return n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var seen = new Set();
    var n;
    while ((n = walker.nextNode())) {
      if (!/[\p{L}\p{N}]/u.test(n.textContent)) continue;
      var el = n.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (!isVisible(el) || isExempt(el)) continue;
      if (el.closest('pre, code, svg, math, script, style')) continue;

      var cs = getComputedStyle(el);
      var px = parseFloat(cs.fontSize);
      if (isNaN(px) || px >= threshold) continue;

      var txt = el.textContent.trim().slice(0, 30);
      var sev = px < 9 ? 'Risk' : 'Polish';
      ctx.findings.push(mk('tinyText', sev, 'auto-measured', cssPath(el),
        'Text "' + txt + '" is very small (' + round2(px) + 'px) and may be hard to read.',
        { fontSize: round2(px) }, { min: threshold }, rectOf(el),
        'Increase font size to at least ' + threshold + 'px for readability.'));
    }
  }

  function ruleUnlabeledInput(ctx) {
    var inputs = qsa('input, select, textarea').filter(function (el) {
      if (!isVisible(el) || isExempt(el)) return false;
      var t = el.type || '';
      if (t === 'hidden' || t === 'submit' || t === 'button' || t === 'image' || t === 'reset') return false;
      return true;
    });
    inputs.forEach(function (el) {
      var n = accessibleName(el);
      if (n.name && n.from !== 'placeholder') return;
      ctx.findings.push(mk('unlabeledInput', 'Risk', 'auto-measured', cssPath(el),
        'Form control lacks an associated label or accessible name (aria-label, aria-labelledby, title, or <label>)' +
          (n.name ? '; only its placeholder names it, and that text disappears at the first keystroke.' : '.'),
        { type: el.type, id: el.id || null, accessibleName: n.name, nameFrom: n.from, nameComputation: n.computation }, {}, rectOf(el),
        'Provide an accessible label using a <label> element or aria-label/title attribute.'));
    });
  }

  function ruleLineLength(ctx) {
    var cfg = ctx.cfg.polish || { lineLenMax: 95 };
    var maxLen = cfgNumber(cfg.lineLenMax, 95);
    var textEls = qsa('p, article, section, div, span').filter(function (el) {
      if (!isVisible(el) || isExempt(el) || !hasOwnText(el)) return false;
      if (el.closest('pre, code, svg, math, script, style, nav, table, form, button, [role=button]')) return false;
      return true;
    });

    textEls.forEach(function (el) {
      var text = '';
      for (var i = 0; i < el.childNodes.length; i++) {
        var c = el.childNodes[i];
        if (c.nodeType === 3) text += c.textContent;
      }
      text = text.trim();
      if (text.length <= maxLen) return;

      var cs = getComputedStyle(el);
      var fontSize = parseFloat(cs.fontSize) || 16;
      var padLeft = parseFloat(cs.paddingLeft) || 0;
      var padRight = parseFloat(cs.paddingRight) || 0;
      var innerW = el.clientWidth - padLeft - padRight;
      if (innerW <= 0) return;

      var maxW = maxLen * (fontSize * 0.45);
      if (innerW > maxW) {
        ctx.findings.push(mk('lineLength', 'Polish', 'auto-measured', cssPath(el),
          'Line width is too wide (' + Math.round(innerW) + 'px), causing text lines to exceed ' + maxLen + ' characters.',
          { innerWidth: Math.round(innerW), fontSize: fontSize, textLen: text.length }, { max: maxLen }, rectOf(el),
          'Limit the width of the text container (e.g., max-width: 60ch or max-width: ' + Math.round(maxW) + 'px) to improve readability.'));
      }
    });
  }

  function controlGroupData(group) {
    var controlSelector = 'button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=menuitem],[role=tab],summary';
    var controls = qsa(controlSelector, group).filter(function (el) {
      if (!isVisible(el) || isExempt(el)) return false;
      var parentControl = el.parentElement && el.parentElement.closest(controlSelector);
      return !parentControl || !group.contains(parentControl);
    });
    var metadata = qsa('span,p,output,small,strong,div', group).filter(function (el) {
      if (!isVisible(el) || isExempt(el) || !hasOwnText(el)) return false;
      return !el.closest(controlSelector);
    });
    var items = controls.concat(metadata).filter(function (el, index, all) {
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && all.indexOf(el) === index;
    });
    items.sort(function (a, b) {
      var ar = a.getBoundingClientRect(), br = b.getBoundingClientRect();
      return ar.top - br.top || ar.left - br.left;
    });
    var rows = [];
    items.forEach(function (el) {
      var r = el.getBoundingClientRect();
      var row = rows.find(function (candidate) {
        var overlap = Math.min(candidate.bottom, r.bottom) - Math.max(candidate.top, r.top);
        return overlap >= Math.min(candidate.height, r.height) * 0.25 || Math.abs(candidate.top - r.top) < 8;
      });
      if (!row) {
        row = { top: r.top, bottom: r.bottom, height: r.height, items: [], controls: [] };
        rows.push(row);
      }
      row.items.push(el);
      if (controls.indexOf(el) >= 0) row.controls.push(el);
      row.top = Math.min(row.top, r.top);
      row.bottom = Math.max(row.bottom, r.bottom);
      row.height = row.bottom - row.top;
    });
    rows.sort(function (a, b) { return a.top - b.top; });
    return { controls: controls, rows: rows };
  }

  function semanticControlGroups() {
    var selector = 'form,[role=search],[role=toolbar],nav,[aria-label*="pagination" i],[class*="pagination" i],[class*="toolbar" i],[class*="search" i]';
    var seen = {};
    return qsa(selector).filter(function (group) {
      if (!isVisible(group) || isExempt(group)) return false;
      if (group.matches('[role=tablist],[role=menu],[data-ui-audit-edge-to-edge=true],[data-ui-audit-layout-exempt=true]')) return false;
      var data = controlGroupData(group);
      if (data.controls.length < 2 || data.rows.length < 2) return false;
      var signature = data.controls.map(cssPath).sort().join('|');
      if (seen[signature]) return false;
      seen[signature] = true;
      group.__uiAuditControlGroupData = data;
      cachedElements.push(group);
      return true;
    });
  }

  function styledControlSurface(group) {
    var cs = getComputedStyle(group);
    var parent = group.parentElement && getComputedStyle(group.parentElement);
    var border = ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']
      .some(function (property) { return parseFloat(cs[property]) > 0; });
    var rounded = parseFloat(cs.borderTopLeftRadius) > 0 || parseFloat(cs.borderTopRightRadius) > 0 ||
      parseFloat(cs.borderBottomLeftRadius) > 0 || parseFloat(cs.borderBottomRightRadius) > 0;
    var surfaced = parent && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== parent.backgroundColor;
    return border || rounded || surfaced;
  }

  function ruleControlGroupSpacing(ctx) {
    var minInset = cfgNumber(ctx.cfg.layout.controlGroupMinInset, 8);
    var maxDelta = cfgNumber(ctx.cfg.layout.controlGroupRowInsetDelta, 12);
    semanticControlGroups().forEach(function (group) {
      if (!styledControlSurface(group)) return;
      var data = group.__uiAuditControlGroupData || controlGroupData(group);
      var bounds = group.getBoundingClientRect();
      var insets = data.rows.map(function (row) {
        var rects = row.items.map(function (item) { return item.getBoundingClientRect(); });
        var left = Math.min.apply(null, rects.map(function (r) { return r.left; })) - bounds.left;
        var right = bounds.right - Math.max.apply(null, rects.map(function (r) { return r.right; }));
        return { left: round2(left), right: round2(right), items: row.items.length };
      });
      var lefts = insets.map(function (value) { return value.left; });
      var rights = insets.map(function (value) { return value.right; });
      var smallest = Math.min.apply(null, lefts.concat(rights));
      var leftDelta = Math.max.apply(null, lefts) - Math.min.apply(null, lefts);
      var rightDelta = Math.max.apply(null, rights) - Math.min.apply(null, rights);
      if (smallest >= minInset && leftDelta <= maxDelta && rightDelta <= maxDelta) return;
      ctx.findings.push(mk('controlGroupSpacing', 'Polish', 'auto-measured', cssPath(group),
        'Rows in this control group do not share a clear, consistent edge inset.',
        { rowInsets: insets, minInsetPx: round2(smallest), leftInsetDeltaPx: round2(leftDelta), rightInsetDeltaPx: round2(rightDelta) },
        { minInsetPx: minInset, maxRowInsetDeltaPx: maxDelta }, rectOf(group),
        'Give every control-group row a shared horizontal padding token and align its content edges.'));
    });
  }

  function ruleOrphanedControlRow(ctx) {
    var maxWidth = cfgNumber(ctx.cfg.layout.orphanControlMaxWidth, 180);
    var maxRatio = cfgNumber(ctx.cfg.layout.orphanControlMaxRatio, 0.25);
    semanticControlGroups().forEach(function (group) {
      if (group.matches('[data-ui-audit-stacked=true]')) return;
      var data = group.__uiAuditControlGroupData || controlGroupData(group);
      var bounds = group.getBoundingClientRect();
      data.rows.forEach(function (row, index) {
        if (row.controls.length !== 1) return;
        var neighbor = (index > 0 && data.rows[index - 1].controls.length >= 2) ||
          (index + 1 < data.rows.length && data.rows[index + 1].controls.length >= 2);
        if (!neighbor) return;
        var control = row.controls[0];
        var width = control.getBoundingClientRect().width;
        var ratio = bounds.width ? width / bounds.width : 1;
        if (width > maxWidth || ratio > maxRatio) return;
        ctx.findings.push(mk('orphanedControlRow', 'Polish', 'auto-measured', cssPath(control),
          'A narrow control is stranded on its own row next to a denser related control row.',
          { controlWidthPx: round2(width), groupWidthPx: round2(bounds.width), widthRatio: round2(ratio), rowIndex: index, rowCount: data.rows.length },
          { maxWidthPx: maxWidth, maxWidthRatio: maxRatio }, rectOf(control),
          'Place the related control with its peers, or create an explicit secondary toolbar with consistent padding and alignment.'));
      });
    });
  }

  function ruleInconsistentSpacing(ctx) {
    ctx.elements.forEach(function (parent) {
      if (parent.childElementCount < 3) return;
      var groups = {};
      for (var i = 0; i < parent.children.length; i++) {
        var child = parent.children[i];
        if (!isVisible(child) || isExempt(child)) continue;
        var key = child.tagName + '[' + (child.className || '') + ']';
        groups[key] = groups[key] || [];
        groups[key].push(child);
      }
      Object.keys(groups).forEach(function (key) {
        var items = groups[key];
        if (items.length < 3) return;
        var paddings = items.map(function (el) {
          var cs = getComputedStyle(el);
          return Math.round(parseFloat(cs.paddingLeft) || 0);
        });
        var margins = items.map(function (el) {
          var cs = getComputedStyle(el);
          return Math.round(parseFloat(cs.marginLeft) || 0);
        });
        var uniqP = paddings.filter(function (v, idx, self) { return self.indexOf(v) === idx; });
        var uniqM = margins.filter(function (v, idx, self) { return self.indexOf(v) === idx; });
        if (uniqP.length > 1 || uniqM.length > 1) {
          ctx.findings.push(mk('inconsistentSiblingsSpacing', 'Polish', 'auto-measured', cssPath(items[0]),
            'Inconsistent padding/margin among sibling elements of type ' + key + '.',
            { paddings: paddings.slice(0, 5), margins: margins.slice(0, 5) }, {}, rectOf(items[0]),
            'Align the margins and paddings of sibling items to design tokens.'));
        }
      });
    });
  }

  function ruleTextLineHeightOverlap(ctx) {
    qsa('p, span, div, h1, h2, h3, h4, h5, h6, a, button').forEach(function (el) {
      if (!isVisible(el) || isExempt(el) || !hasOwnText(el)) return;
      var cs = getComputedStyle(el);
      var fs = parseFloat(cs.fontSize);
      var lh = cs.lineHeight;
      if (lh === 'normal') return;
      var lhPx = parseFloat(lh);
      if (isNaN(lhPx) || isNaN(fs)) return;
      if (lhPx < fs * 0.95) {
        ctx.findings.push(mk('textLineHeightOverlap', 'Risk', 'auto-measured', cssPath(el),
          'Line height (' + round2(lhPx) + 'px) is smaller than font size (' + round2(fs) + 'px), causing potential text overlapping.',
          { lineHeight: lhPx, fontSize: fs }, {}, rectOf(el),
          'Increase line-height to at least 1.2 or 1.5 times the font-size.'));
      }
    });
  }

  function ruleBodyTextAlignment(ctx) {
    bodyTextCandidates(ctx).forEach(function (candidate) {
      var align = candidate.style.textAlign;
      if (align !== 'center' && align !== 'justify') return;
      ctx.findings.push(mk('bodyTextAlignment', 'Polish', 'auto-measured', cssPath(candidate.el),
        'Long-form text spans ' + candidate.lines + ' rendered lines with ' + align + ' alignment, which weakens a stable reading edge.',
        { textAlign: align, lines: candidate.lines, chars: candidate.chars }, {}, rectOf(candidate.el),
        'Use logical start alignment for long-form text; reserve centered alignment for short headings or compact copy.'));
    });
  }

  function ruleBodyTextLineHeight(ctx) {
    var min = cfgNumber(ctx.cfg.polish && ctx.cfg.polish.bodyLineHeight, 1.5);
    bodyTextCandidates(ctx).forEach(function (candidate) {
      var lineHeight = candidate.style.lineHeight;
      if (lineHeight === 'normal') return;
      var lineHeightPx = parseFloat(lineHeight);
      var fontSize = parseFloat(candidate.style.fontSize);
      if (!Number.isFinite(lineHeightPx) || !Number.isFinite(fontSize) || fontSize <= 0) return;
      var ratio = lineHeightPx / fontSize;
      if (ratio < 0.95 || ratio >= min) return;
      ctx.findings.push(mk('bodyTextLineHeight', 'Polish', 'auto-measured', cssPath(candidate.el),
        'Long-form text uses a ' + round2(ratio) + ' line-height ratio, below the ' + min + ' readability guideline.',
        { lineHeightRatio: round2(ratio), lineHeightPx: round2(lineHeightPx), fontSizePx: round2(fontSize), lines: candidate.lines, chars: candidate.chars },
        { recommendedMin: min }, rectOf(candidate.el),
        'Increase long-form body line-height toward ' + min + '; treat this as readability guidance, not a WCAG AA conformance failure.'));
    });
  }

  function ruleEmptyInteractiveTarget(ctx) {
    qsa('button, a[href], [role=button]').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var txt = (el.textContent || '').trim();
      if (txt.length > 0) return;
      var media = qsa('img, svg', el).filter(isVisible);
      if (media.length > 0) return;
      var n = accessibleName(el);
      if (n.name) return;
      ctx.findings.push(mk('emptyInteractiveTarget', 'Fail', 'auto-measured', cssPath(el),
        'Interactive element has no text content, visible icon, or accessible name.',
        { accessibleName: '', nameComputation: n.computation }, {}, rectOf(el),
        'Add text content, an icon image/svg, or an aria-label attribute.'));
    });
  }

  var LABEL_IN_NAME_ROLES = { button: 1, link: 1, checkbox: 1, radio: 1, 'switch': 1, tab: 1, menuitem: 1,
    menuitemcheckbox: 1, menuitemradio: 1, option: 1, treeitem: 1 };
  var LABEL_IN_NAME_STATE_ROLES = { checkbox: 1, radio: 1, 'switch': 1, menuitemcheckbox: 1, menuitemradio: 1 };
  var LABEL_IN_NAME_STATE_WORDS = /^(on|off|yes|no|checked|unchecked|enabled|disabled|켬|끔|켜짐|꺼짐|켜기|끄기|사용|미사용|예|아니요|선택|해제|선택됨|해제됨)$/;
  var LABEL_IN_NAME_RISK_WORDS = 6;
  function labelledFromOutside(el) {
    return (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean).some(function (id) {
      var t = document.getElementById(id);
      return !!t && !el.contains(t) && isVisible(t) && !isExempt(t) && !!collapsedText(t.textContent);
    });
  }
  var NAME_WORDS = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;
  function nameFromContentRole(el) {
    var role = (el.getAttribute('role') || '').trim().split(/\s+/)[0].toLowerCase();
    if (role) return LABEL_IN_NAME_ROLES[role] ? role : null;
    if (el.tagName === 'BUTTON') return 'button';
    if (el.tagName === 'A' && el.hasAttribute('href')) return 'link';
    if (el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) return 'button';
    return null;
  }
  function labelVisibleText(el) {
    if (el.tagName === 'INPUT') return /^(button|submit|reset)$/i.test(el.type) ? collapsedText(el.value) : '';
    var out = '', prev = null;
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      var p = n.parentElement;
      if (!p || !n.nodeValue.trim() || p.closest('svg,script,style,template,noscript,kbd') || !isVisible(p)) continue;
      if (ICON_FONT_FAMILY.test(getComputedStyle(p).fontFamily || '')) continue;
      var hidden = false;
      for (var a = p; a && a !== el.parentElement; a = a.parentElement) if (opticsSrOnly(a)) { hidden = true; break; }
      if (hidden) continue;
      if (prev && prev !== p && !(/^inline/.test(getComputedStyle(p).display) && /^inline/.test(getComputedStyle(prev).display))) out += ' ';
      out += n.nodeValue;
      prev = p;
    }
    return collapsedText(out);
  }
  function nameWords(text) {
    var s = String(text || '').normalize('NFKC').toLowerCase();
    for (var before = null; before !== s;) { before = s; s = s.replace(/\([^()]*\)/g, ' '); }
    s = s.replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
    if (!s) return [];
    if (!NAME_WORDS) return s.split(' ');
    return Array.from(NAME_WORDS.segment(s)).filter(function (x) { return x.isWordLike; }).map(function (x) { return x.segment; });
  }
  function interpretableWords(words) {
    var joined = words.join('');
    return joined.length > 1 || /^\p{N}$/u.test(joined);
  }
  function nameWordMatches(label, name) {
    return label === name || (/[가-힣]$/.test(label) && name.indexOf(label) === 0);
  }
  function wordsInName(label, name) {
    for (var i = 0; i + label.length <= name.length; i++) {
      var j = 0;
      while (j < label.length && nameWordMatches(label[j], name[i + j])) j++;
      if (j === label.length) return true;
    }
    return false;
  }
  function ruleLabelInName(ctx) {
    qsa('button,a[href],input[type=button],input[type=submit],input[type=reset],[role]').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (!collapsedText(el.getAttribute('aria-label')) && !collapsedText(el.getAttribute('aria-labelledby'))) return;
      var role = nameFromContentRole(el);
      if (!role) return;
      if (LABEL_IN_NAME_STATE_ROLES[role] && labelledFromOutside(el)) return;
      var visible = labelVisibleText(el);
      var stateRole = !!LABEL_IN_NAME_STATE_ROLES[role];
      var labelWords = nameWords(visible).filter(function (w) {
        return !/^\p{N}+$/u.test(w) && !(stateRole && LABEL_IN_NAME_STATE_WORDS.test(w));
      });
      if (!interpretableWords(labelWords)) return;
      var n = accessibleName(el);
      var words = nameWords(n.name);
      if (words.length && !interpretableWords(words)) return;
      if (wordsInName(labelWords, words)) return;
      var long = labelWords.length > LABEL_IN_NAME_RISK_WORDS;
      ctx.findings.push(mk('labelInName', long ? 'Risk' : 'Fail', 'auto-measured', cssPath(el),
        'Visible label "' + visible.slice(0, 40) + '" is not part of the accessible name "' + n.name.slice(0, 60) +
          '". Speech-input users say what they see, and the control does not answer to it.' +
          (long ? ' The control shows ' + labelWords.length + ' words (a card or row link); check which of them is its label.' : ''),
        { role: role, visibleText: visible.slice(0, 80), accessibleName: n.name.slice(0, 120), nameFrom: n.from,
          nameComputation: n.computation, labelWords: labelWords.slice(0, 12), nameWords: words.slice(0, 20) },
        { rule: 'visible words appear in order inside the name', failMaxWords: LABEL_IN_NAME_RISK_WORDS }, rectOf(el),
        'Start the accessible name with the visible text (aria-label="' + visible.slice(0, 20) + ' …"), or drop aria-label so the visible text names the control.'));
    });
  }

  function ruleMisalignedRowItems(ctx) {
    ctx.elements.forEach(function (parent) {
      if (parent.childElementCount < 2) return;
      var kids = Array.prototype.slice.call(parent.children).filter(function (c) {
        return isVisible(c) && !isExempt(c);
      });
      for (var i = 0; i < kids.length - 1; i++) {
        var a = kids[i], b = kids[i+1];
        var ar = a.getBoundingClientRect(), br = b.getBoundingClientRect();
        if (ar.width === 0 || br.width === 0 || ar.height === 0 || br.height === 0) continue;
        if (Math.abs(ar.height - br.height) > 5) continue;

        var horizAdjacent = (ar.right <= br.left + 15) && (br.left <= ar.right + 15);
        if (!horizAdjacent) continue;

        var overlap = Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top);
        if (overlap <= 0) continue;

        var centerA = ar.top + ar.height / 2;
        var centerB = br.top + br.height / 2;
        var diff = Math.abs(centerA - centerB);
        if (diff >= 1.5 && diff <= 6) {
          ctx.findings.push(mk('misalignedRowItems', 'Polish', 'auto-measured', cssPath(a),
            'Adjacent elements in row are misaligned vertically by ' + round2(diff) + 'px.',
            { alignmentOffsetPx: round2(diff) }, {}, rectOf(a),
            'Use display:flex and align-items:center to align adjacent items.'));
        }
      }
    });
  }

  function ruleAccidentalFlexWrap(ctx) {
    ctx.elements.forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var cs = getComputedStyle(el);
      if (cs.display.indexOf('flex') < 0 || cs.flexWrap !== 'wrap') return;

      var kids = Array.prototype.slice.call(el.children).filter(isVisible);
      if (kids.length < 4) return;

      var rows = {};
      kids.forEach(function (c) {
        var r = c.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        var top = Math.round(r.top);
        var found = false;
        Object.keys(rows).forEach(function (k) {
          if (Math.abs(parseFloat(k) - top) < 5) {
            rows[k].push(c);
            found = true;
          }
        });
        if (!found) {
          rows[top] = [c];
        }
      });

      var keys = Object.keys(rows).map(parseFloat).sort(function (a, b) { return a - b; });
      if (keys.length < 2) return;

      var lastRowKey = keys[keys.length - 1];
      var lastRowItems = rows[lastRowKey];
      var prevRowKey = keys[keys.length - 2];
      var prevRowItems = rows[prevRowKey];

      if (lastRowItems.length === 1 && prevRowItems.length >= 3) {
        ctx.findings.push(mk('accidentalFlexWrap', 'Polish', 'auto-measured', cssPath(lastRowItems[0]),
          'A single item wrapped onto its own row in wrap container. Consider adjusting widths.',
          { lastRowCount: 1, prevRowCount: prevRowItems.length }, {}, rectOf(lastRowItems[0]),
          'Adjust item widths or use media queries so wrap creates balanced rows.'));
      }
    });
  }

  function ruleNonScrollableOverflow(ctx) {
    ctx.elements.forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var cs = getComputedStyle(el);
      if (cs.overflowY !== 'hidden' && cs.overflowY !== 'clip') return;
      if (el.scrollHeight <= el.clientHeight + 4) return;
      if (cs.webkitLineClamp && cs.webkitLineClamp !== 'none') return;
      if (cs.textOverflow === 'ellipsis') return;
      if (/^(HTML|BODY|IFRAME)$/.test(el.tagName)) return;

      ctx.findings.push(mk('nonScrollableOverflow', 'Risk', 'auto-measured', cssPath(el),
        'Container has overflowing content (scrollHeight ' + el.scrollHeight + 'px > height ' + el.clientHeight + 'px) but scrolling is disabled (overflow: ' + cs.overflowY + ').',
        { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }, {}, rectOf(el),
        'Change overflow to auto/scroll or ensure content fits within container.'));
    });
  }

  function ruleInconsistentBorderRadius(ctx) {
    ctx.elements.forEach(function (parent) {
      if (parent.childElementCount < 2) return;
      var groups = {};
      for (var i = 0; i < parent.children.length; i++) {
        var child = parent.children[i];
        if (!isVisible(child) || isExempt(child)) continue;
        var key = child.tagName + '[' + (child.className || '') + ']';
        groups[key] = groups[key] || [];
        groups[key].push(child);
      }
      Object.keys(groups).forEach(function (key) {
        var items = groups[key];
        if (items.length < 2) return;
        var radii = items.map(function (el) {
          var cs = getComputedStyle(el);
          return cs.borderTopLeftRadius;
        });
        var uniq = radii.filter(function (v, idx, self) { return self.indexOf(v) === idx; });
        if (uniq.length > 1) {
          ctx.findings.push(mk('inconsistentBorderRadius', 'Polish', 'auto-measured', cssPath(items[0]),
            'Inconsistent border-radius among sibling elements of type ' + key + ' (' + uniq.join(', ') + ').',
            { radii: radii.slice(0, 5) }, {}, rectOf(items[0]),
            'Harmonize the border-radius of sibling components.'));
        }
      });
    });
  }

  function ruleExcessiveFirstViewportSpacing(ctx) {
    if (root.innerHeight < 400) return;
    var elements = qsa('h1, h2, h3, p, button, a, input').filter(function (el) {
      if (!isVisible(el) || isExempt(el)) return false;
      var cs = getComputedStyle(el);
      if (cs.position === 'absolute' || cs.position === 'fixed') return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= 0;
    });
    if (!elements.length) return;
    var tops = elements.map(function (el) { return el.getBoundingClientRect().top; });
    var minTop = Math.min.apply(null, tops);
    if (minTop > 200) {
      ctx.findings.push(mk('excessiveFirstViewportSpacing', 'Polish', 'auto-measured', 'html',
        'Excessive whitespace at the top of the viewport. First content element is pushed down to ' + Math.round(minTop) + 'px.',
        { firstElementTop: Math.round(minTop) }, {}, null,
        'Reduce top padding or margins to pull the primary content above the fold.'));
    }
  }

  function ruleButtonHeightMismatch(ctx) {
    ctx.elements.forEach(function (parent) {
      if (parent.childElementCount < 2) return;
      var buttons = Array.prototype.slice.call(parent.children).filter(function (c) {
        if (!isVisible(c) || isExempt(c)) return false;
        return c.tagName === 'BUTTON' || c.getAttribute('role') === 'button' || c.classList.contains('btn') || c.classList.contains('button');
      });
      if (buttons.length < 2) return;
      for (var i = 0; i < buttons.length - 1; i++) {
        var a = buttons[i], b = buttons[i+1];
        var ar = a.getBoundingClientRect(), br = b.getBoundingClientRect();
        if (ar.width === 0 || br.width === 0 || ar.height === 0 || br.height === 0) continue;

        var overlap = Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top);
        if (overlap <= 0) continue;

        var diff = Math.abs(ar.height - br.height);
        if (diff > 2) {
          ctx.findings.push(mk('buttonSelfHeightMismatch', 'Polish', 'auto-measured', cssPath(a),
            'Adjacent sibling buttons have mismatched heights (' + Math.round(ar.height) + 'px vs ' + Math.round(br.height) + 'px).',
            { heightA: Math.round(ar.height), heightB: Math.round(br.height) }, {}, rectOf(a),
            'Give adjacent buttons the same height or use display:flex with stretch alignment.'));
        }
      }
    });
  }

  function ruleStretchedIconDistortion(ctx) {
    qsa('svg').forEach(function (svg) {
      if (!isVisible(svg) || isExempt(svg)) return;
      var r = svg.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return;
      var vb = svg.getAttribute('viewBox');
      if (!vb) return;
      var parts = vb.trim().split(/[\s,]+/).map(parseFloat);
      if (parts.length !== 4) return;
      var natW = parts[2], natH = parts[3];
      if (natW <= 0 || natH <= 0) return;

      var natAR = natW / natH;
      var renAR = r.width / r.height;
      var diff = Math.abs(renAR - natAR) / natAR;
      if (diff > 0.05) {
        ctx.findings.push(mk('stretchedIconDistortion', 'Risk', 'auto-measured', cssPath(svg),
          'SVG icon is stretched/squished (rendered AR ' + round2(renAR) + ' vs viewBox ' + round2(natAR) + ').',
          { renderedAR: round2(renAR), naturalAR: round2(natAR) }, { tolerance: 0.05 }, rectOf(svg),
          'Preserve the aspect ratio of the SVG or adjust width/height styles to match the viewBox.'));
      }
    });
  }

  function ruleMissingClickableCursor(ctx) {
    // Native buttons, links, and form controls do not require cursor:pointer.
    // Restrict this advisory to custom elements that borrow interactive semantics.
    qsa('[role=button]:not(button),[role=link]:not(a),[onclick]:not(button):not(a):not(input)').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var cs = getComputedStyle(el);
      if (!cs) return;
      if (cs.cursor !== 'pointer') {
        ctx.findings.push(mk('missingClickableCursor', 'Polish', 'auto-measured', cssPath(el),
          'Clickable element has no pointer cursor in its resting rendered state, reducing affordance.',
          { cursor: cs.cursor }, {}, rectOf(el),
          'Apply "cursor: pointer" to the clickable element; visible hover feedback is checked separately by the trusted pointer probe.'));
      }
    });
  }

  function ruleMissingModalBackdrop(ctx) {
    var modals = qsa('[role=dialog],[aria-modal=true]').filter(function (m) {
      return isVisible(m) && getComputedStyle(m).display !== 'none';
    });
    if (!modals.length) return;

    var vw = root.innerWidth, vh = root.innerHeight;
    modals.forEach(function (modal) {
      var mz = zIndexOf(modal, 0);
      var hasBackdrop = false;
      ctx.elements.forEach(function (el) {
        if (hasBackdrop || el === modal || modal.contains(el) || !isVisible(el)) return;
        var r = el.getBoundingClientRect();
        if (r.width < vw * 0.9 || r.height < vh * 0.9) return;
        var cs = getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'absolute') return;
        var z = zIndexOf(el, 0);
        var beforeModal = !!(el.compareDocumentPosition(modal) & Node.DOCUMENT_POSITION_FOLLOWING);
        if (!(z < mz || (z === mz && beforeModal))) return;
        var bg = parseColor(cs.backgroundColor);
        var opaque = bg && (bg[3] > 0.05 && bg[3] < 0.95);
        var opacity = parseFloat(cs.opacity) < 0.99;
        if (opaque || opacity) {
          hasBackdrop = true;
        }
      });
      if (!hasBackdrop) {
        ctx.findings.push(mk('missingModalBackdrop', 'Risk', 'auto-measured', cssPath(modal),
          'Open modal lacks a visible semi-transparent backdrop overlay to obscure background content.',
          {}, {}, rectOf(modal),
          'Add a semi-transparent backdrop overlay behind the modal dialog to focus user attention.'));
      }
    });
  }

  // -------------------------- widget contract --------------------------
  // A standard widget promises a rule by its own shape: a square says "pick any", a
  // circle "pick exactly one", a toggle "this applies now", a tab strip "parallel
  // panels at one level". These rules check that promise. They are about semantics,
  // not pixels, so none of them re-measure what the rendering rules above already do.

  function ruleMultiRowTabs(ctx) {
    // Narrow layouts wrap legitimately; the spatial-memory argument is a desktop one.
    if (ctx.isMobile || ctx.cfg.adaptation === 'reflow-320') return;
    qsa('[role=tablist]').forEach(function (list) {
      if (!isVisible(list) || isExempt(list)) return;
      if (list.getAttribute('aria-orientation') === 'vertical') return;
      var tabs = qsa('[role=tab]', list).filter(function (t) { return isVisible(t) && !isExempt(t); });
      if (tabs.length < 3) return;
      var rows = [];
      tabs.forEach(function (tab) {
        var top = tab.getBoundingClientRect().top;
        var row = null;
        for (var i = 0; i < rows.length; i++) if (Math.abs(rows[i].top - top) <= 4) { row = rows[i]; break; }
        if (row) row.tabs.push(tab); else rows.push({ top: top, tabs: [tab] });
      });
      if (rows.length < 2) return;
      // One tab per row is a vertical rail, not a wrapped horizontal strip.
      if (rows.every(function (r) { return r.tabs.length === 1; })) return;
      ctx.findings.push(mk('multiRowTabs', 'Risk', 'auto-measured', cssPath(list),
        'Tab strip wraps onto more than one row. Selecting a back-row tab reshuffles the rows, so the position users memorized for every other tab moves.',
        { rows: rows.length, tabs: tabs.length, labels: tabs.slice(0, 8).map(labelText) }, { rows: 1 }, rectOf(list),
        'Keep tabs to one row: shorten labels to 1-2 words, reduce the tab count, or move the overflow behind a menu or a different navigation pattern.'));
    });
  }

  function rulePlaceholderAsOnlyLabel(ctx) {
    var PLACEHOLDER_TYPES = { text: 1, email: 1, url: 1, tel: 1, password: 1, number: 1, date: 1,
      'datetime-local': 1, month: 1, week: 1, time: 1 };
    qsa('input[placeholder],textarea[placeholder]').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (!(el.getAttribute('placeholder') || '').trim()) return;
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      // The magnifying-glass search box is an accepted convention; everything else
      // owes the user a label that survives the first keystroke.
      if (type === 'search' || el.closest('[role=search],form[role=search]')) return;
      if (el.tagName === 'INPUT' && !PLACEHOLDER_TYPES[type]) return;
      if (visibleLabelText(el)) return;
      // No visible label at all. `unlabeledInput` already owns the case where nothing
      // names the control; this rule owns the one that is programmatically named but
      // visually labelled by placeholder text only.
      var n = accessibleName(el);
      if (!n.name || n.from === 'placeholder') return;
      ctx.findings.push(mk('placeholderAsOnlyLabel', 'Risk', 'auto-measured', cssPath(el),
        'Field has no persistent visible label. The placeholder is the only visible naming text and it disappears as soon as the user types, so the field is unlabeled exactly while it is being filled in and reviewed.',
        { placeholder: (el.getAttribute('placeholder') || '').trim().slice(0, 60),
          accessibleName: n.name.slice(0, 80), accessibleNameSource: n.from, nameComputation: n.computation },
        {}, rectOf(el),
        'Add a persistent visible <label> outside the field. Keep the placeholder for format examples only.'));
    });
  }

  function ruleStackedDialogs(ctx) {
    var open = qsa('[aria-modal=true],dialog[open]').filter(function (d) {
      if (!isVisible(d) || isExempt(d)) return false;      // isExempt covers inert / aria-hidden handoff
      if (d.tagName === 'DIALOG') return d.hasAttribute('open');
      var role = d.getAttribute('role');
      return role === 'dialog' || role === 'alertdialog';
    });
    if (open.length < 2) return;
    var top = open[open.length - 1];
    ctx.findings.push(mk('stackedDialogs', 'Risk', 'auto-measured', cssPath(top),
      'More than one modal dialog is open at once. Each modal taxes working memory with the task it interrupted; stacking them means the user must hold two suspended tasks to answer one question.',
      { dialogs: open.length, selectors: open.map(cssPath).slice(0, 4) }, { dialogs: 1 }, rectOf(top),
      'Resolve or dismiss the first dialog before opening the second, or merge them into one decision. If the outer dialog is genuinely handed off, mark it inert/aria-hidden.'));
  }

  function ruleSingleRadioInGroup(ctx) {
    // Group by (form scope, name) over ALL radios, visible or not: a hidden sibling
    // still makes the group a real group, and reporting on a transient render is noise.
    var groups = {};
    qsa('input[type=radio]').forEach(function (radio) {
      var key = formKey(radio) + '::' + (radio.name || '');
      (groups[key] = groups[key] || []).push(radio);
    });
    qsa('input[type=radio]').forEach(function (radio) {
      if (!isVisible(radio) || isExempt(radio)) return;
      // An unnamed radio is its own group as far as the browser is concerned, but a
      // custom radiogroup widget may still be managing selection across siblings.
      var group = radio.closest('[role=radiogroup]');
      if (group && qsa('[role=radio],input[type=radio]', group).length > 1) return;
      if (!radio.name) {
        report(radio, 1, 'the radio has no name attribute, so it forms a group of one');
        return;
      }
      var siblings = groups[formKey(radio) + '::' + radio.name] || [];
      if (siblings.length === 1) report(radio, siblings.length, 'no other radio shares this name');
    });

    function report(radio, size, why) {
      ctx.findings.push(mk('singleRadioInGroup', 'Risk', 'auto-measured', cssPath(radio),
        'Radio button is the only member of its group (' + why + '). A radio cannot be deselected once touched, so this control can be switched on but never back off.',
        { groupName: radio.name || null, groupSize: size }, { groupSize: 2 }, rectOf(radio),
        'Use a checkbox for a standalone on/off choice, or give the group the sibling options it implies (adding an explicit "None" option when abstaining is legitimate).'));
    }
  }

  function ruleToggleInsideSubmitForm(ctx) {
    qsa('[role=switch]').forEach(function (toggle) {
      if (!isVisible(toggle) || isExempt(toggle)) return;
      if (toggle.hasAttribute('data-ui-audit-toggle-exempt')) return;
      var form = toggle.closest('form,[role=form]');
      if (!form || form.matches('[role=search]') || form.closest('[role=search]')) return;
      var submit = qsa('button,input[type=submit],input[type=image]', form).filter(function (b) {
        return b.type === 'submit' || b.type === 'image';
      }).filter(function (b) { return isVisible(b) && !isExempt(b); })[0];
      if (!submit) return;
      ctx.findings.push(mk('toggleInsideSubmitForm', 'Risk', 'auto-measured', cssPath(toggle),
        'Toggle switch sits inside a form that commits through a submit button. A switch promises a light-switch effect that applies the moment it is flipped, so the screen contradicts itself about when the setting takes effect.',
        { submitControl: cssPath(submit), submitLabel: labelText(submit) }, {}, rectOf(toggle),
        'Use a checkbox when a submit button commits the choice, or apply the toggle immediately and drop it from the submitted form.'));
    });
  }

  function ruleOrphanedFieldError(ctx) {
    qsa('[aria-invalid=true]').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (!el.matches('input,select,textarea,[role=textbox],[role=combobox],[role=spinbutton],[contenteditable=true]')) return;
      if (referencedVisibleText(el, 'aria-errormessage') || referencedVisibleText(el, 'aria-describedby')) return;
      var wrapper = el.closest('.field,.form-field,.form-group,.form-row,.input-group,label') || el.parentElement;
      if (wrapper && qsa('[role=alert],.error,.error-message,.field-error,.invalid-feedback,[data-ui-audit-error]', wrapper)
        .some(function (n) { return isVisible(n) && (n.innerText || '').trim(); })) return;
      ctx.findings.push(mk('orphanedFieldError', 'Risk', 'auto-measured', cssPath(el),
        'Field is marked invalid but carries no error text of its own. The user is told something is wrong without being told what, where, or how to recover.',
        { ariaInvalid: 'true', ariaDescribedby: el.getAttribute('aria-describedby') || null,
          ariaErrormessage: el.getAttribute('aria-errormessage') || null }, {}, rectOf(el),
        'Put a specific message next to the offending field and connect it with aria-describedby or aria-errormessage. Say what went wrong and how to fix it, without blaming the user.'));
    });
  }

  function ruleDesktopHiddenNav(ctx) {
    // Small screens are exactly where a hamburger is the right answer.
    if (ctx.isMobile || ctx.cfg.adaptation === 'reflow-320') return;
    // Deliberately excludes [role=menu]: a closed dropdown popup is on almost every
    // page and is not the site's top-level navigation. Only containers that hold a
    // real link set count, in either direction.
    var navSelector = 'nav,[role=navigation],[role=menubar]';
    function navLinkCount(nav) {
      return qsa('a,[role=link],[role=menuitem]', nav).filter(function (link) {
        return !isExempt(link) && (link.textContent || '').trim();
      }).length;
    }
    var hasVisibleNav = qsa(navSelector).some(function (nav) {
      if (!isVisible(nav) || isExempt(nav)) return false;
      return qsa('a,[role=link],[role=menuitem]', nav).filter(function (link) {
        return isVisible(link) && !isExempt(link);
      }).length >= 3;
    });
    if (hasVisibleNav) return;
    var hiddenNavExists = qsa(navSelector).some(function (nav) {
      return !isVisible(nav) && navLinkCount(nav) >= 3;
    });
    var toggle = qsa('button,[role=button],a[aria-controls],[aria-expanded]').filter(function (el) {
      if (!isVisible(el) || isExempt(el) || el.hasAttribute('data-ui-audit-nav-exempt')) return false;
      var controlled = el.getAttribute('aria-controls')
        ? document.getElementById(el.getAttribute('aria-controls'))
        : null;
      if (controlled && controlled.matches(navSelector) && !isVisible(controlled) && navLinkCount(controlled) >= 3) return true;
      if (!hiddenNavExists) return false;
      if (el.getAttribute('aria-expanded') === 'true') return false;
      var hint = (labelText(el) + ' ' + (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '') + ' ' +
        (el.getAttribute('aria-label') || '')).toLowerCase();
      return /hamburger|menu-?(toggle|button|btn)?|nav-?(toggle|button|btn)|navigation|메뉴|네비|내비/.test(hint);
    })[0];
    if (!toggle) return;
    ctx.findings.push(mk('desktopHiddenNav', 'Polish', 'auto-measured', cssPath(toggle),
      'Top-level navigation is hidden behind a disclosure control on a pointer-capable desktop layout. Navigation users cannot see is navigation they do not use, and the screen has the room to show it.',
      { toggleLabel: labelText(toggle) || (toggle.getAttribute('aria-label') || ''),
        controls: toggle.getAttribute('aria-controls') || null }, {}, rectOf(toggle),
      'Show top-level navigation inline on desktop and reserve the hamburger for small viewports. If this surface is deliberately chrome-free (an app rail, a canvas tool), mark it data-ui-audit-nav-exempt.'));
  }

  function ruleImageMissingAlt(ctx) {
    // A MISSING alt attribute is the defect. alt="" is an explicit declaration that the
    // image carries no information, which is the correct answer for decoration.
    qsa('img,input[type=image]').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (el.hasAttribute('alt')) return;
      if (el.matches('[role=presentation],[role=none]')) return;
      if (accessibleNameAttr(el)) return;
      var r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      ctx.findings.push(mk('imageMissingAlt', 'Fail', 'auto-measured', cssPath(el),
        'Image has no alt attribute, so assistive technology announces its file name or nothing at all. A missing attribute is not the same promise as alt="", which declares the image decorative.',
        { tag: el.tagName.toLowerCase(), src: (el.getAttribute('src') || '').slice(0, 120) }, {}, rectOf(el),
        'Add alt text describing what the image conveys in this context, or alt="" if it is purely decorative.'));
    });
    qsa('svg[role=img]').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (accessibleNameAttr(el)) return;
      var title = el.querySelector('title');
      if (title && (title.textContent || '').trim()) return;
      ctx.findings.push(mk('imageMissingAlt', 'Fail', 'auto-measured', cssPath(el),
        'Inline SVG declares role="img" but exposes no accessible name, so it is announced as an unlabeled image.',
        { tag: 'svg', role: 'img' }, {}, rectOf(el),
        'Add a non-empty <title> as the first child (referenced with aria-labelledby) or an aria-label. Drop role="img" and add aria-hidden="true" if the graphic is decorative.'));
    });
  }

  function ruleSkipLinkMissing(ctx) {
    // A <main> landmark is itself a bypass mechanism, so the rule only fires when
    // neither route past the repeated navigation exists.
    if (qsa('main,[role=main]').some(function (el) { return isVisible(el); })) return;
    var nav = qsa('nav,[role=navigation]').filter(function (el) {
      if (!isVisible(el) || isExempt(el)) return false;
      return qsa('a[href],[role=link]', el).filter(function (link) {
        return isVisible(link) && (link.textContent || '').trim();
      }).length >= 3;
    })[0];
    if (!nav) return;
    // A skip link is deliberately hidden until focused, so visibility cannot be part of
    // the search: walk the first tab stops in DOM order regardless of how they render.
    var LEAD_STOPS = 3;
    var stops = qsa('a[href],button,input,select,textarea,[tabindex]').filter(function (el) {
      if (el.matches('input[type=hidden]')) return false;
      var index = el.getAttribute('tabindex');
      return !(index != null && parseInt(index, 10) < 0);
    }).slice(0, LEAD_STOPS);
    var skip = stops.filter(function (el) {
      return el.tagName === 'A' && /^#./.test(el.getAttribute('href') || '');
    })[0];
    if (!skip) {
      ctx.findings.push(mk('skipLinkMissing', 'Risk', 'auto-measured', cssPath(nav),
        'Repeated navigation sits ahead of the content with no bypass: no skip link among the first tab stops and no main landmark. Keyboard and screen-reader users tab through the same menu on every screen.',
        { navLinks: qsa('a[href]', nav).length, leadTabStops: stops.length }, { leadTabStops: LEAD_STOPS }, rectOf(nav),
        'Add a skip link as the first focusable element pointing at the content container, and mark that container with <main>.'));
      return;
    }
    var target = document.getElementById(decodeURIComponent((skip.getAttribute('href') || '').slice(1)));
    if (target && getComputedStyle(target).display !== 'none') return;
    ctx.findings.push(mk('skipLinkMissing', 'Risk', 'auto-measured', cssPath(skip),
      'Skip link points at a target that does not exist or is not rendered, so activating it moves focus nowhere and the bypass silently fails.',
      { href: skip.getAttribute('href'), targetFound: !!target }, {}, rectOf(skip),
      'Point the skip link at the id of the rendered content container and give that container a main landmark.'));
  }

  function ruleSelectAutoSubmit(ctx) {
    // Only the inline attribute is readable from the DOM; a listener attached with
    // addEventListener is invisible here and is covered by the checklist instead.
    qsa('select[onchange],input[type=radio][onchange],input[type=checkbox][onchange]').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      if (el.hasAttribute('data-ui-audit-autosubmit-exempt')) return;
      var handler = el.getAttribute('onchange') || '';
      if (!/(^|[^\w.])submit\s*\(|\.\s*(request)?[Ss]ubmit\s*\(/.test(handler)) return;
      ctx.findings.push(mk('selectAutoSubmit', 'Risk', 'auto-measured', cssPath(el),
        'Changing this control submits the form immediately. Users who arrow through the options to read them commit an option they never chose, and there is no way back for anyone whose selection was accidental.',
        { onchange: handler.slice(0, 120) }, {}, rectOf(el),
        'Commit through an explicit submit control. If the surface really must react to the choice, keep the change reversible and announce it; mark a deliberate case data-ui-audit-autosubmit-exempt.'));
    });
  }

  function ruleMissingIndeterminateState(ctx) {
    qsa('input[type=checkbox]').forEach(function (master) {
      if (!isVisible(master) || isExempt(master)) return;
      var children = selectAllScope(master);
      if (children.length < 2) return;
      var checked = children.filter(function (child) { return child.checked; }).length;
      if (checked === 0 || checked === children.length) return;
      if (master.indeterminate === true) return;
      if (master.getAttribute('aria-checked') === 'mixed') return;
      ctx.findings.push(mk('missingIndeterminateState', 'Risk', 'auto-measured', cssPath(master),
        'Select-all checkbox shows a plain on/off state while only some of its options are selected. The box reports a selection the list does not have, and clicking it silently discards or extends the real one.',
        { selected: checked, total: children.length, checked: master.checked, indeterminate: !!master.indeterminate },
        { indeterminate: true }, rectOf(master),
        'Set the master checkbox indeterminate (or aria-checked="mixed") whenever the selection is partial, and clear it when it is empty or complete.'));
    });

    function selectAllScope(master) {
      var referenced = (master.getAttribute('aria-controls') || '').trim().split(/\s+/).filter(Boolean)
        .map(function (id) { return document.getElementById(id); })
        .filter(function (el) { return el && el.matches('input[type=checkbox]'); });
      if (referenced.length >= 2) return referenced;
      var head = master.closest('thead');
      var table = head && head.closest('table');
      if (table) {
        return bodyRows(table).reduce(function (acc, row) {
          return acc.concat(qsa('input[type=checkbox]', row));
        }, []).filter(function (box) { return box !== master; });
      }
      var hint = (labelText(master.closest('label,th,td') || master) + ' ' +
        (master.getAttribute('aria-label') || '') + ' ' + (master.className || '') + ' ' + (master.id || '')).toLowerCase();
      if (!/select[-_ ]?all|check[-_ ]?all|toggle[-_ ]?all|전체\s*선택|모두\s*선택/.test(hint)) return [];
      var scope = master.closest('form,table,fieldset,ul,ol,[role=group],[data-ui-audit-control-group]');
      if (!scope) return [];
      return qsa('input[type=checkbox]', scope).filter(function (box) { return box !== master; });
    }
  }

  function ruleModalActionsOutOfView(ctx) {
    var dialog = topmostModal();
    if (!dialog) return;
    var hidden = qsa('button,input[type=submit],input[type=button],[role=button]', dialog).filter(function (action) {
      if (!isVisible(action) || isExempt(action)) return false;
      var scroller = scrollingAncestor(action, dialog);
      if (!scroller) return false;
      if (pinnedInside(action, scroller)) return false;
      var box = scroller.getBoundingClientRect();
      var rect = action.getBoundingClientRect();
      return rect.top >= box.bottom - 1 || rect.bottom <= box.top + 1;
    });
    if (!hidden.length) return;
    ctx.findings.push(mk('modalActionsOutOfView', 'Fail', 'auto-measured', cssPath(hidden[hidden.length - 1]),
      'Dialog action buttons sit inside the scrolling content and are not on screen when the dialog opens. A modal blocks the rest of the page, so an action the user cannot see is a decision they cannot make.',
      { hiddenActions: hidden.map(function (el) { return labelText(el) || cssPath(el); }).slice(0, 5), count: hidden.length },
      {}, rectOf(hidden[hidden.length - 1]),
      'Move the action row into a footer that stays pinned outside the scrolling area (or make it position:sticky at the bottom of the dialog), and let only the content scroll.'));

    function pinnedInside(action, scroller) {
      for (var n = action; n && n !== scroller; n = n.parentElement) {
        var position = getComputedStyle(n).position;
        if (position === 'sticky' || position === 'fixed') return true;
      }
      return false;
    }
  }

  function ruleEmptyDataCell(ctx) {
    dataTables().forEach(function (table) {
      var empties = bodyRows(table).reduce(function (acc, row) {
        return acc.concat(qsa('td', row).filter(function (cell) {
          if ((parseInt(cell.getAttribute('colspan'), 10) || 1) > 1) return false;
          if (cell.closest('[data-ui-audit-empty-ok]')) return false;
          if ((cell.innerText || cell.textContent || '').trim()) return false;
          return !cell.querySelector('img,svg,input,button,select,textarea,a,[role=button]');
        }));
      }, []);
      if (!empties.length) return;
      ctx.findings.push(mk('emptyDataCell', 'Polish', 'auto-measured', cssPath(table),
        'Data table leaves cells completely blank. A blank cell cannot say whether the value is missing, zero, not applicable, or still loading, and the reader has to guess which.',
        { emptyCells: empties.length, samples: empties.slice(0, 5).map(cssPath) }, {}, rectOf(table),
        'Render an explicit placeholder such as a dash for "no value", and keep zero and "not applicable" visually distinct from it.'));
    });
  }

  function ruleNumericColumnAlignment(ctx) {
    // Grouping and decimal marks are locale-specific: 1,240,000.50 (en/ko), 1.240.000,50
    // (de/es/it/pt), 1 240 000,50 (fr/ru/sv/pl). All three are quantitative and all three
    // belong on the end edge, so the parser recognizes each rather than only the en/ko one.
    var NUMBER_FORMS = [
      /^\d+$/,
      /^\d+[.,]\d+$/,
      /^\d{1,3}(,\d{3})+(\.\d+)?$/,
      /^\d{1,3}(\.\d{3})+(,\d+)?$/,
      /^\d{1,3}( \d{3})+([.,]\d+)?$/
    ];
    // \p{Sc} covers every single-character currency sign (won, dollar, euro, yen, pound,
    // rupee, ruble, lira, shekel, ...); CURRENCY_CODE covers the ones written as letters.
    // Units are listed symmetrically so an English column is recognized on the same terms
    // as a Korean one.
    var CURRENCY_CODE = '(?:USD|EUR|KRW|JPY|CNY|GBP|CHF|SEK|NOK|DKK|PLN|CZK|BRL|INR|RUB|TRY|AUD|CAD|NZD|HKD|SGD|TWD|THB|VND|IDR|MYR|PHP|MXN|ZAR|kr|z\u0142|K\u010d)';
    var UNIT = /\s?(?:%|\uFF05|\u00B0|\u2103|\u2109|\uAC1C|\uAC74|\uBA85|\uC6D0|\uC810|\uC704|\uD68C|\uBC30|\uB144|\uC6D4|\uC77C|\uC2DC\uAC04|\uBD84|\uCD08|kg|g|km|m|cm|mm|t|ha|L|ml|KB|MB|GB|TB|px|pt|pcs|ea|hrs?|min|sec|days?|items?)$/;

    dataTables().forEach(function (table) {
      var rows = bodyRows(table).filter(function (row) {
        return !qsa('td,th', row).some(function (cell) { return (parseInt(cell.getAttribute('colspan'), 10) || 1) > 1; });
      });
      if (rows.length < 3) return;
      var columns = rows[0].cells.length;
      for (var index = 0; index < columns; index++) {
        inspectColumn(table, rows, index);
      }
    });

    function inspectColumn(table, rows, index) {
      var cells = rows.map(function (row) { return row.cells[index]; })
        .filter(function (cell) { return cell && cell.tagName === 'TD' && isVisible(cell) && !isExempt(cell); });
      if (cells.length < 3) return;
      var values = cells.map(function (cell) { return (cell.innerText || cell.textContent || '').trim(); })
        .filter(Boolean);
      if (values.length < 3) return;
      if (values.some(isDateLike)) return;
      var numeric = values.filter(isNumericLike).length;
      if (numeric / values.length < 0.8) return;
      var cs = getComputedStyle(cells[0]);
      var align = cs.textAlign;
      var rtl = cs.direction === 'rtl';
      if (align === 'right' || align === 'end' || align === 'center') return;
      if (align === 'start' && rtl) return;
      if (rtl && align === 'left') return;
      var header = headerFor(table, index);
      // Anchor on the header cell so two offending columns in one table stay distinct
      // signals; dedupe keys on rule + selector + message.
      ctx.findings.push(mk('numericColumnAlignment', 'Polish', 'auto-measured', cssPath(header.el || cells[0]),
        'Numeric column is start-aligned, so the digit places do not line up and the reader cannot compare magnitudes by shape.',
        { column: index + 1, header: header.text, textAlign: align, numericCells: numeric, sampledCells: values.length },
        { textAlign: 'right' }, rectOf(cells[0]),
        'Align quantitative columns (and their headers) to the end edge — right in a left-to-right table — and keep nominal text columns start-aligned.'));
    }

    function headerFor(table, index) {
      var headerRow = qsa('thead tr', table)[0] || qsa('tr', table).filter(function (row) { return row.querySelector('th'); })[0];
      var cell = headerRow && headerRow.cells[index];
      return { el: cell || null, text: cell ? labelText(cell) : null };
    }

    function isNumericLike(value) {
      var cleaned = value
        .replace(/[\u00A0\u202F\u2009\u0027]/g, ' ')   // NBSP, narrow/thin space, Swiss apostrophe
        .trim()
        .replace(/^[(+\-\u2212]/, '')
        .replace(/\)$/, '')
        .replace(new RegExp('^' + CURRENCY_CODE + '\\s?'), '')
        .replace(new RegExp('\\s?' + CURRENCY_CODE + '$'), '')
        .replace(/^\p{Sc}\s?/u, '')
        .replace(/\s?\p{Sc}$/u, '')
        .replace(UNIT, '')
        .trim();
      if (!cleaned) return false;
      return NUMBER_FORMS.some(function (form) { return form.test(cleaned); });
    }

    function isDateLike(value) {
      return /\d{4}[-./]\d{1,2}[-./]\d{1,2}/.test(value) || /\d{1,2}[-./]\d{1,2}[-./]\d{2,4}/.test(value) ||
        /\d{1,2}:\d{2}/.test(value) || /\d{4}\s?[\u5E74\uB144]/.test(value);
    }
  }

  function ruleUnlinkedContactInfo(ctx) {
    // Unicode-aware so internationalized addresses (non-ASCII local parts and IDN domains)
    // are recognized, not only ASCII ones.
    var EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
    // Phone shapes differ by country, so the pattern is a union of the real ones rather than
    // the Korean form alone: +country (any grouping), the NANP 3-3-4, and a national trunk-0
    // number with either grouped or single-block subscriber digits (KR/JP/UK/DE/FR/CN).
    // Digit boundaries on both ends stop it starting inside a longer run — an account number
    // like 1002-123-456789 otherwise yields a phone-shaped substring — and the trailing colon
    // guard stops an opening-hours "09:00" being absorbed as another group.
    var PHONE = /(?<![\d-])(?:\+\d{1,3}(?:[-.\s]?\(?\d{1,4}\)?){1,5}|\(\d{2,4}\)[-.\s]?\d{3,4}[-.\s]?\d{3,4}|\d{3}[-.]\d{3}[-.]\d{4}|\(?0\d{1,3}\)?[-.\s]\d{2,4}(?:[-.\s]\d{2,4}){1,3}|\(?0\d{1,3}\)?[-.\s]\d{5,9})(?![\d\-:])/g;
    // E.164 allows at most 15 digits and no real number has fewer than 7. The length filter
    // is what keeps the looser shapes above from reporting version strings or short ranges.
    var PHONE_MIN_DIGITS = 7, PHONE_MAX_DIGITS = 15;
    var reported = [];
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var parent = node.parentElement;
        if (!parent || !isVisible(parent) || isExempt(parent)) return NodeFilter.FILTER_REJECT;
        if (parent.closest('a[href],pre,code,kbd,samp,script,style,textarea,option')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      var text = node.textContent || '';
      var emails = text.match(EMAIL) || [];
      var phones = (text.match(PHONE) || []).filter(function (candidate) {
        var count = (candidate.match(/\d/g) || []).length;
        return count >= PHONE_MIN_DIGITS && count <= PHONE_MAX_DIGITS;
      }).map(function (candidate) { return candidate.trim(); });
      if (!emails.length && !phones.length) continue;
      var host = node.parentElement;
      if (reported.indexOf(host) >= 0) continue;
      reported.push(host);
      ctx.findings.push(mk('unlinkedContactInfo', 'Polish', 'auto-measured', cssPath(host),
        'Contact details are rendered as plain text. On a phone the number cannot be dialled and the address cannot be mailed without the user copying it out by hand.',
        { emails: emails.slice(0, 3), phones: phones.slice(0, 3) }, {}, rectOf(host),
        'Wrap email addresses in <a href="mailto:…"> and phone numbers in <a href="tel:…"> using the full international form in the href.'));
    }
  }

  function rulePopupExceedsViewport(ctx) {
    qsa('[role=menu],[role=listbox],[popover],.dropdown-menu,[data-ui-audit-popup]').forEach(function (panel) {
      if (!isVisible(panel) || isExempt(panel)) return;
      var rect = panel.getBoundingClientRect();
      if (rect.height < 40 || rect.width < 20) return;
      var overshoot = Math.round(Math.max(rect.bottom - root.innerHeight, -rect.top));
      if (overshoot <= 1) return;
      if (scrollingAncestor(panel, document.body) || scrollsItself(panel)) return;
      // An absolutely positioned panel that moves with the document is still reachable
      // as long as the page has room left to scroll; a pinned one never is.
      var pinned = isPinned(panel);
      var pageSlack = document.documentElement.scrollHeight - root.innerHeight - root.scrollY;
      if (!pinned && pageSlack >= overshoot) return;
      ctx.findings.push(mk('popupExceedsViewport', 'Risk', 'auto-measured', cssPath(panel),
        'Dropdown panel extends past the viewport with no scrolling of its own, so the options past the edge cannot be reached.',
        { panelHeight: Math.round(rect.height), viewportHeight: root.innerHeight, overshootPx: overshoot, pinned: pinned },
        { overshootPx: 0 }, rectOf(panel),
        'Cap the panel with a max-height tied to the viewport and give it overflow-y:auto so the remaining options stay reachable.'));
    });

    function scrollsItself(el) {
      var cs = getComputedStyle(el);
      return /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 4;
    }
    function isPinned(el) {
      for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
        if (getComputedStyle(n).position === 'fixed') return true;
      }
      return false;
    }
  }

  function ruleNavCurrentUnmarked(ctx) {
    qsa('nav,[role=navigation]').forEach(function (nav) {
      if (!isVisible(nav) || isExempt(nav)) return;
      if (nav.closest('footer,[role=contentinfo]')) return;
      var links = qsa('a[href]', nav).filter(function (link) {
        return isVisible(link) && !isExempt(link) && (link.textContent || '').trim();
      });
      if (links.length < 3) return;
      var marked = links.some(function (link) {
        return link.hasAttribute('aria-current') || link.getAttribute('aria-selected') === 'true' ||
          /(^|\s)(active|is-active|current|is-current|selected)(\s|$)/.test(link.className || '') ||
          /(^|\s)(active|is-active|current|is-current|selected)(\s|$)/.test((link.parentElement && link.parentElement.className) || '');
      });
      if (marked) return;
      var here = links.filter(function (link) { return link.pathname === location.pathname; });
      if (here.length !== 1) return;
      ctx.findings.push(mk('navCurrentUnmarked', 'Risk', 'auto-measured', cssPath(here[0]),
        'Navigation contains the screen the user is already on, but nothing marks it as current. The menu answers "where can I go" without answering "where am I".',
        { href: here[0].getAttribute('href'), label: labelText(here[0]), navLinks: links.length }, {}, rectOf(here[0]),
        'Set aria-current="page" on the link for the current screen and give it a visible state that does not rely on color alone.'));
    });
  }

  function ruleDisabledTab(ctx) {
    // isExempt() drops disabled controls by design, so the disabled state is read
    // directly here — it is the finding, not a reason to skip.
    qsa('[role=tab]').forEach(function (tab) {
      if (!isVisible(tab)) return;
      if (tab.closest('[aria-hidden=true],[inert],[hidden]')) return;
      if (!tab.matches('[disabled],[aria-disabled=true]')) return;
      // Polish, not Risk: mainstream design systems document a disabled tab as a supported
      // state, so this is a judgment signal about what the strip teaches, not a measured
      // defect. Same reasoning as desktopHiddenNav.
      ctx.findings.push(mk('disabledTab', 'Polish', 'auto-measured', cssPath(tab),
        'Tab is rendered in a disabled state. A tab that cannot be selected still costs a scan and teaches nothing about why it is unavailable or what would unlock it.',
        { label: labelText(tab), disabled: tab.hasAttribute('disabled') ? 'attribute' : 'aria-disabled' }, {}, rectOf(tab),
        'Remove the tab when it does not apply, or keep it selectable and explain the unavailable state inside its panel.'));
    });
  }

  function ruleNestedTabs(ctx) {
    qsa('[role=tabpanel] [role=tablist]').forEach(function (inner) {
      if (!isVisible(inner) || isExempt(inner)) return;
      var outer = inner.closest('[role=tabpanel]');
      ctx.findings.push(mk('nestedTabs', 'Polish', 'auto-measured', cssPath(inner),
        'Tab strip is nested inside another tab panel. Two levels of the same widget make it ambiguous which layer a click changes and where the user currently stands.',
        { outerPanel: cssPath(outer), innerTabs: qsa('[role=tab]', inner).length }, {}, rectOf(inner),
        'Flatten to one level: promote the inner sections to the outer strip, or use a different grouping (side navigation, accordion) for the second level.'));
    });
  }

  function ruleFlagAsLanguageIndicator(ctx) {
    // The defect is universal, so the vocabulary that finds the control must be too: a
    // switcher labelled "Sprache" or "语言" hides the same flag problem as one labelled
    // "언어", and an en+ko list would only ever report Korean and English products.
    var LANG = new RegExp([
      '(^|[^a-z])lang(uage)?([^a-z]|$)', 'locale', 'i18n',
      'langue', 'sprache', 'idioma', 'lingua', 'taal', 'spr[åa]k', 'kieli', 'nyelv',
      'j[eę]zyk', 'jazyk', 'bahasa', 'ngôn',
      'язык', 'мова',
      '言語', '语言', '語言',
      '언어', '다국어',
      'ภาษา', 'لغة'
    ].join('|'), 'i');
    var FLAG_EMOJI = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
    qsa('select,button,[role=button],[role=combobox],[role=menu],[role=listbox],a').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var hint = [labelText(el), el.getAttribute('aria-label'), el.getAttribute('name'), el.id,
        (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className)]
        .filter(Boolean).join(' ');
      if (!LANG.test(hint)) return;
      var flagImage = qsa('img,svg,use', el).filter(function (node) {
        var mark = [node.getAttribute('src'), node.getAttribute('alt'), node.getAttribute('href'),
          (node.className && node.className.baseVal !== undefined ? node.className.baseVal : node.className)]
          .filter(Boolean).join(' ');
        return /flag|국기/i.test(mark);
      })[0];
      var emoji = FLAG_EMOJI.test(el.textContent || '');
      if (!flagImage && !emoji) return;
      ctx.findings.push(mk('flagAsLanguageIndicator', 'Polish', 'auto-measured', cssPath(el),
        'Language switcher identifies its options with flags. A flag names a country, not a language — one language spans many countries and one country speaks many languages, so some readers see no flag that belongs to them.',
        { cue: flagImage ? 'flag image' : 'flag emoji', control: el.tagName.toLowerCase() }, {}, rectOf(el),
        'Label each option with the language endonym (한국어, English, Español). Keep flags only for an explicit country or region choice.'));
    });
  }

  function ruleAccordionPanelScroll(ctx) {
    qsa('[aria-expanded=true][aria-controls]').forEach(function (header) {
      if (!isVisible(header) || isExempt(header)) return;
      var panel = document.getElementById((header.getAttribute('aria-controls') || '').trim());
      if (!panel || !isVisible(panel) || isExempt(panel)) return;
      if (panel.matches('[role=dialog],[role=menu],[role=listbox],[aria-modal=true]')) return;
      var cs = getComputedStyle(panel);
      if (!/(auto|scroll)/.test(cs.overflowY)) return;
      if (panel.scrollHeight <= panel.clientHeight + 4) return;
      ctx.findings.push(mk('accordionPanelScroll', 'Polish', 'auto-measured', cssPath(panel),
        'Expanded disclosure panel scrolls inside itself. The page now has two scrollbars competing for the same gesture, and content inside the panel never reaches the page scroll position it was expanded to show.',
        { panelHeight: Math.round(panel.clientHeight), contentHeight: Math.round(panel.scrollHeight) }, {}, rectOf(panel),
        'Let the panel grow to its content and leave scrolling to the page. Move genuinely unbounded content to its own screen instead of nesting a scroller.'));
    });
  }

  // A badge promises a category the eye can learn once. Class names find the candidates, the
  // painted pill shape confirms them, and the value set decides: a date, an amount, a sentence,
  // or a field whose every record shows a different value is not a category.
  var BADGE_CLASS = /(badge|chip|pill|lozenge)|(?:^|[-_])(tag|label)s?(?:[-_]|$)/i;
  var COUNTER_VALUE = /^[+\-−±▲▼△▽↑↓]?\s*[\d.,]+\s*[%+]?$/;
  function ruleFreeformValueBadge(ctx) {
    var copy = ctx.cfg.copy || {};
    var maxChars = cfgNumber(copy.badgeMaxChars, 20);
    var minDistinct = cfgNumber(copy.badgeSlotMinDistinct, 8);
    var minRatio = cfgNumber(copy.badgeSlotDistinctRatio, 0.8);
    var accepted = [];
    var slots = {}, order = [];
    ctx.elements.forEach(function (el) {
      var kind = badgeKind(el);
      if (!kind) return;
      // Controls are not value displays: a removable input chip or a filter toggle holds
      // whatever the user typed or chose, which is the point of that widget.
      if (el.matches('a[href],button,input,select,textarea,[role=button],[role=link],[role=option],[role=tab],[role=checkbox],[role=radio],[role=switch]')) return;
      if (el.closest('button,[role=button],[role=combobox],[role=listbox],[role=textbox],[contenteditable=true]')) return;
      if (el.querySelector('a[href],button,input,select,[role=button]')) return;
      if (accepted.some(function (outer) { return outer.contains(el); })) return;
      if (copyHidden(el) || isExempt(el) || copyExempt(el)) return;
      var text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
      if (!/[\p{L}\p{N}]/u.test(text) || COUNTER_VALUE.test(text)) return;   // counters and deltas
      if (!paintedPill(el)) return;
      accepted.push(el);
      var cell = el.closest('td,th');
      var key = kind + '|' + (cell ? cssPath(cell.closest('table')) + '@' + cell.cellIndex : slotSig(el.parentElement));
      if (!slots[key]) { slots[key] = []; order.push(key); }
      slots[key].push({ el: el, text: text, record: cell ? cell.parentElement : el.parentElement, shape: freeformShape(text, maxChars) });
    });
    order.forEach(function (key) {
      var items = slots[key];
      var shaped = items.filter(function (item) { return item.shape; });
      var values = {}, records = [];
      items.forEach(function (item) {
        values[item.text] = true;
        if (records.indexOf(item.record) < 0) records.push(item.record);
      });
      var distinct = Object.keys(values).length;
      // Siblings under one parent are one record's multi-valued field (a tag list), not
      // evidence that the field is open; only variation across records counts.
      var openSet = distinct >= minDistinct && records.length >= minDistinct && distinct / items.length >= minRatio;
      if (!shaped.length && !openSet) return;
      var shown = shaped.length ? shaped : items;
      var why = shaped.length ? shaped[0].shape : 'open value set';
      ctx.findings.push(mk('freeformValueBadge', 'Polish', 'auto-measured', cssPath(shown[0].el),
        'Badge carries a value that is not drawn from a small closed set (' + why + '). A badge promises a category the eye learns once — 대기, 진행, 완료 — so a free-form value in one turns every record into a new token to decode and spends the colour a status needed.',
        { reason: shaped.length ? 'value shape' : 'open value set', shape: shaped.length ? why : null,
          instances: items.length, distinct: distinct,
          samples: shown.slice(0, 4).map(function (item) { return item.text.slice(0, 40); }) },
        { minDistinct: minDistinct, distinctRatio: minRatio, maxChars: maxChars }, rectOf(shown[0].el),
        'Show the value as plain text (a table cell, a metadata line) and keep badges for enumerated values such as status, grade, or type.'));
    });
  }

  // ---------------------------- copy conventions ----------------------------
  // These rules read wording, not geometry. A text pattern cannot know the product's voice
  // guide, so each stays an optional Polish advisory — except a vague "확인" on a destructive
  // decision, where the button label is the last safeguard the user reads.
  // `data-ui-audit-copy-exempt="<reason>"` on an element or ancestor opts deliberate copy out.

  var KO_VERB_END = /(니다|니까|십시오|[세해돼되어아게래까워와줘봐져춰네]요|하다|되다|하자)$/;
  var KO_GI_STRONG = /(하기|되기|시키기)$/;
  // Verb stems that become a nominal with 기 (보기, 가기, 쓰기 ...). The second set also ends
  // common nouns (기기, 우기), so it only counts in words of three syllables or more.
  var KO_GI_STEM = '보가오쓰읽찾받내열닫넣빼담듣끄켜풀붙떼들접펴걸놓쌓씻팔잇';
  var KO_GI_STEM_LONG = '기이리치우르누꾸추루';
  var KO_BOX_NOUN = /(보관|편지|수신|발신|사서|우편|모금|투표|제안|건의|알림|쪽지|메일|메시지)함$/;
  var KO_NOUN_FIX = /^(.+?)(하기|되기|시키기|합니다|됩니다|하십시오|하세요|해요|돼요|되요|하다|되다|하자|할게요|할래요|함|됨)$/;
  // Native -기 verbs with a common Sino-Korean or loanword action noun. Looked up by the whole
  // label first, then by its last word so "서식 고치기" suggests "서식 수정".
  var KO_WORD_FIX = {
    '찾기': '검색', '내려받기': '다운로드', '글쓰기': '작성', '고치기': '수정', '고르기': '선택',
    '올리기': '업로드', '빼기': '제외', '되돌리기': '복원', '바꾸기': '변경', '지우기': '삭제',
    '숨기기': '숨김', '보내기': '전송', '붙이기': '첨부'
  };
  var KO_NATURAL_ACTIONS = ['더보기', '닫기', '열기', '보기', '바로가기'];

  function koreanVerbForm(word) {
    var chars = Array.from(word);
    if (chars.length < 2) return null;
    if (KO_VERB_END.test(word)) return 'verb';
    if (KO_GI_STRONG.test(word)) return 'nominal -기';
    if (chars[chars.length - 1] === '기') {
      var stem = chars[chars.length - 2];
      if (KO_GI_STEM.indexOf(stem) >= 0 || (chars.length >= 3 && KO_GI_STEM_LONG.indexOf(stem) >= 0)) return 'nominal -기';
    }
    // "-음" is left alone on purpose: 다음 and 처음 are the most common button nouns there are.
    if (/[함됨]$/.test(word) && !KO_BOX_NOUN.test(word)) return 'nominal -ㅁ';
    return null;
  }

  // A template that writes `aria-pressed="${on}"` renders false as an empty attribute; an empty
  // or misspelled state token is not "false", so assistive tech reports no state or the default.
  var ARIA_STATE_TOKENS = {
    'aria-pressed': ['true', 'false', 'mixed', 'undefined'],
    'aria-checked': ['true', 'false', 'mixed', 'undefined'],
    'aria-expanded': ['true', 'false', 'undefined'],
    'aria-selected': ['true', 'false', 'undefined']
  };
  function ruleInvalidAriaState(ctx) {
    Object.keys(ARIA_STATE_TOKENS).forEach(function (attr) {
      qsa('[' + attr + ']').forEach(function (el) {
        if (!isVisible(el) || el.closest('[aria-hidden=true],[inert],[hidden]')) return;
        var value = el.getAttribute(attr);
        if (ARIA_STATE_TOKENS[attr].indexOf(value.trim().toLowerCase()) >= 0) return;
        ctx.findings.push(mk('invalidAriaState', 'Risk', 'auto-measured', cssPath(el),
          attr + '="' + value + '" is not a valid state token, so assistive technology cannot announce the control\'s state.',
          { attribute: attr, value: value }, { allowed: ARIA_STATE_TOKENS[attr] }, rectOf(el),
          'Render the boolean as a string ("true"/"false"), e.g. String(on), instead of interpolating false or null.'));
      });
    });
  }

  // A control pushed past the visible width of an overflow:auto panel (a fixed-width popover, a
  // side panel) is reachable only by a sideways scroll the panel does not look like it offers.
  // Deliberate horizontal rails — tab strips, toolbars, snap carousels, wide tables, content far
  // wider than the box — are left alone.
  function ruleControlCutByScroller(ctx) {
    qsa('button,[role=button],a[href],input:not([type=hidden]),select,textarea').forEach(function (el) {
      if (!isVisible(el) || isExempt(el)) return;
      var r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      for (var anc = el.parentElement; anc && anc !== document.body; anc = anc.parentElement) {
        var cs = getComputedStyle(anc);
        if (cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') continue;
        if (anc.scrollWidth <= anc.clientWidth + 1) return;
        if (anc.matches('[role=tablist],[role=toolbar],[role=menubar],[role=listbox]')) return;
        if (cs.scrollSnapType && cs.scrollSnapType !== 'none') return;
        if (anc.scrollWidth > anc.clientWidth * 1.5) return;
        var table = el.closest('table');
        if (table && anc.contains(table)) return;
        var a = anc.getBoundingClientRect();
        var visLeft = a.left + anc.clientLeft;
        var visRight = visLeft + anc.clientWidth;
        if (r.right <= visRight + 1 && r.left >= visLeft - 1) return;
        var hidden = Math.round(Math.max(r.right - visRight, visLeft - r.left));
        ctx.findings.push(mk('controlCutByScroller', 'Risk', 'auto-measured', cssPath(el),
          'Control extends ' + hidden + 'px past the visible width of its scroll container (' + anc.clientWidth + 'px wide, content ' + anc.scrollWidth + 'px); it is reachable only by scrolling sideways.',
          { hiddenPx: hidden, containerWidth: anc.clientWidth, scrollWidth: anc.scrollWidth, container: cssPath(anc) }, { hiddenPx: 0 }, rectOf(el),
          'Let the row wrap, shorten the label, or widen the container so every control fits its visible width.'));
        return;
      }
    });
  }

  // A value the user cannot change, drawn exactly like an editable field, invites typing that does
  // nothing. Compared with an editable field of the same tag on the same page.
  function ruleReadonlyLooksEditable(ctx) {
    var sel = 'input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=range]):not([type=color]):not([type=file]),textarea';
    var editable = qsa(sel).filter(function (el) {
      return !el.readOnly && !el.disabled && isVisible(el) && !isExempt(el);
    });
    qsa(sel).forEach(function (el) {
      if (!el.readOnly || el.disabled || !isVisible(el) || isExempt(el)) return;
      var peer = editable.filter(function (o) { return o.tagName === el.tagName; })[0];
      if (!peer) return;
      var a = getComputedStyle(el), b = getComputedStyle(peer);
      if (a.borderTopWidth !== b.borderTopWidth || a.borderTopStyle !== b.borderTopStyle) return;
      if (a.borderTopColor !== b.borderTopColor || a.backgroundColor !== b.backgroundColor) return;
      if (parseFloat(a.borderTopWidth) === 0 && a.backgroundColor === 'rgba(0, 0, 0, 0)') return;
      ctx.findings.push(mk('readonlyLooksEditable', 'Polish', 'auto-measured', cssPath(el),
        'Read-only field is drawn with the same border and background as an editable field, so it looks like it accepts input.',
        { border: a.borderTopWidth + ' ' + a.borderTopStyle + ' ' + a.borderTopColor, background: a.backgroundColor, peer: cssPath(peer) }, {}, rectOf(el),
        'Show the value as plain text (or a muted, borderless field); if it is edited elsewhere, link there.'));
    });
  }

  function ruleKoreanButtonVerbForm(ctx) {
    if ((ctx.cfg.copy || {}).koButtonNounStyle !== true) return;
    var allow = (ctx.cfg.copy || {}).koButtonAllow || [];
    buttonCopyCandidates(ctx).forEach(function (item) {
      var core = item.text.replace(/[\s\d()[\]{}.,!?…·:;+%~\p{Extended_Pictographic}]+$/u, '');
      var token = core.split(' ').pop() || '';
      var word = (token.match(/[가-힣]+$/) || [''])[0];
      if (allow.indexOf(word) >= 0) return;
      if (KO_NATURAL_ACTIONS.indexOf(core.replace(/\s+/g, '')) >= 0) return;
      var form = koreanVerbForm(word);
      if (!form) return;
      var stem = word.match(KO_NOUN_FIX);
      var prefix = core.slice(0, core.length - word.length);
      var mapped = KO_WORD_FIX[core.replace(/\s+/g, '')] || (KO_WORD_FIX[word] && prefix + KO_WORD_FIX[word]);
      var fix = stem ? prefix + stem[1]
        : mapped ? mapped
        // "공지사항 바로가기" is a link to 공지사항: the destination's name is the label.
        : word === '바로가기' && prefix.trim() ? prefix.trim()
        : null;
      ctx.findings.push(mk('koreanButtonVerbForm', 'Polish', 'auto-measured', cssPath(item.el),
        'Korean button label ends in a verb or verbal-noun form ("' + word + '"). This project explicitly selected an action-noun convention; check consistency with its terminology.',
        { label: item.text, ending: word, form: form, instances: item.count }, { convention: 'action noun' }, rectOf(item.el),
        fix ? 'Consider "' + fix + '" if it preserves the intended action.' : 'Keep the product language and choose a natural action label consistent with the team glossary; do not translate solely to satisfy this convention.'));
    });
  }

  function ruleButtonLabelPunctuation(ctx) {
    var maxChars = cfgNumber((ctx.cfg.copy || {}).buttonMaxChars, 25);
    buttonCopyCandidates(ctx).forEach(function (item) {
      var reasons = [];
      // A trailing ellipsis is the "opens a further step" convention, not sentence punctuation.
      if (/[.!。！]$/.test(item.text) && !/(\.\.\.|…)$/.test(item.text)) reasons.push('trailing punctuation');
      var chars = Array.from(item.text).length;
      var lines = item.el.tagName === 'INPUT' ? 1 : textLineCount(item.el);
      if (chars > maxChars) reasons.push('long label');
      if (lines > 1) reasons.push('wrapped label');
      if (!reasons.length) return;
      ctx.findings.push(mk('buttonLabelPunctuation', 'Polish', 'auto-measured', cssPath(item.el),
        'Button label has ' + reasons.join(', ') + '. A button names one action in a few words; sentence punctuation turns it into a statement, and a label that runs long or wraps stops scanning as a single target.',
        { label: item.text, reasons: reasons, chars: chars, lines: lines, instances: item.count }, { maxChars: maxChars, maxLines: 1 }, rectOf(item.el),
        'Drop the trailing punctuation and cut the label to the action plus its object; move any explanation into helper text beside the button.'));
    });
  }

  var GENERIC_CONFIRM = /^(확인|예|네|ok|okay|yes)$/i;
  var DISMISS_LABEL = /^(취소|아니요|아니오|아니|닫기|나중에|cancel|no|close|dismiss|not now)$/i;
  var DESTRUCTIVE_COPY = /(삭제|탈퇴|해지|초기화|폐기|취소하|취소할|취소됩|취소돼|결제|송금|이체|제출|복구할 수 없|되돌릴 수 없|\b(delete|remove|erase|discard|reset|pay|payment|transfer|submit|permanently|cannot be undone|can't be undone)\b)/i;
  var OUTCOME_NOUN = /(삭제|탈퇴|해지|초기화|폐기|결제|송금|이체|제출|취소)/;
  function ruleGenericConfirmLabel(ctx) {
    qsa('[role=dialog],[role=alertdialog],dialog[open]').forEach(function (dialog) {
      if (copyHidden(dialog) || copyExempt(dialog)) return;
      var controls = qsa('button,[role=button],input[type=submit],input[type=button]', dialog).filter(function (control) {
        return !copyHidden(control) && control.closest('[role=dialog],[role=alertdialog],dialog') === dialog;
      });
      var confirm = controls.filter(function (control) { return GENERIC_CONFIRM.test(copyLabel(control)); })[0];
      var dismiss = controls.filter(function (control) { return DISMISS_LABEL.test(copyLabel(control)); })[0];
      // A lone acknowledgement ("저장했어요" + 확인) asks nothing, so a generic word is fine there.
      if (!confirm || !dismiss) return;
      var body = '';
      var walker = document.createTreeWalker(dialog, NodeFilter.SHOW_TEXT);
      for (var node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.parentElement.closest('button,[role=button]')) body += node.textContent + ' ';
      }
      var destructive = DESTRUCTIVE_COPY.test(body);
      var outcome = (body.match(OUTCOME_NOUN) || [])[1];
      ctx.findings.push(mk('genericConfirmLabel', destructive ? 'Risk' : 'Polish', 'auto-measured', cssPath(confirm),
        'Decision dialog answers with a generic "' + copyLabel(confirm) + '" beside "' + copyLabel(dismiss) + '". The pair only makes sense to a reader who has parsed the question, and the reflex that clicks it on harmless dialogs clicks it here too' + (destructive ? ' — on an action that cannot be taken back.' : '.'),
        { dialog: cssPath(dialog), confirm: copyLabel(confirm), dismiss: copyLabel(dismiss), destructive: destructive }, {}, rectOf(confirm),
        outcome ? 'Name the outcome on the button — "' + outcome + '" — and keep "' + copyLabel(dismiss) + '" as the way out.'
          : 'Replace "' + copyLabel(confirm) + '" with the outcome the button commits (적용, 저장, "Delete 3 files"), so the choice survives a reader who skips the question.'));
    });
  }

  var KO_FORMAL_END = /(니다|니까|십시오)$/;
  var KO_POLITE_END = /([가-힣]요|죠)$/;
  var KO_YO_NOUN = /(필요|중요|주요|개요|수요|강요|동요|요요)$/;
  function ruleMixedSpeechLevel(ctx) {
    var minEach = cfgNumber((ctx.cfg.copy || {}).speechLevelMinEach, 2);
    var formal = [], polite = [];
    var seen = [];
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!/[가-힣]/.test(node.textContent) || !node.parentElement) continue;
      var block = textBlockOf(node.parentElement);
      if (seen.indexOf(block) >= 0) continue;
      seen.push(block);
      // Button wording belongs to koreanButtonVerbForm, and legal copy in the footer keeps its
      // own register by convention.
      if (block.closest('script,style,noscript,pre,code,kbd,samp,textarea,select,option,button,[role=button],footer,[role=contentinfo]')) continue;
      if (copyHidden(block) || copyExempt(block)) continue;
      inlineText(block).split(/\n+|(?<=[.!?。？！])\s+/).forEach(function (sentence) {
        var trimmed = sentence.replace(/[\s.!?。？！…~"'”’」』)\]\p{Extended_Pictographic}]+$/u, '');
        var word = (trimmed.match(/[가-힣]+$/) || [''])[0];
        if (Array.from(word).length < 2) return;
        var entry = { el: block, sentence: trimmed.slice(-40) };
        if (KO_FORMAL_END.test(word)) formal.push(entry);
        else if (KO_POLITE_END.test(word) && !KO_YO_NOUN.test(word)) polite.push(entry);
      });
    }
    if (formal.length < minEach || polite.length < minEach) return;
    var minority = formal.length <= polite.length ? formal : polite;
    ctx.findings.push(mk('mixedSpeechLevel', 'Polish', 'auto-measured', cssPath(minority[0].el),
      'Screen mixes 합니다체 (' + formal.length + ' sentences) and 해요체 (' + polite.length + ' sentences). One product speaking in two registers reads as two authors, and the switch lands on the reader at every sentence boundary.',
      { formal: formal.length, polite: polite.length,
        formalSamples: formal.slice(0, 3).map(function (e) { return e.sentence; }),
        politeSamples: polite.slice(0, 3).map(function (e) { return e.sentence; }) },
      { minEach: minEach }, rectOf(minority[0].el),
      'Pick the register the product voice uses and rewrite the ' + (minority === formal ? '합니다체' : '해요체') + ' sentences to match. Footer legal copy is already excluded.'));
  }

  // Numeric date families only: a long form such as "2026년 9월 11일" in prose beside a compact
  // table date is a deliberate pairing, while 2026-09-11 beside 2026.09.11 is drift.
  var DATE_FAMILIES = [
    { name: 'YYYY-MM-DD', re: /(?:^|[^\d./-])(\d{4})-(\d{1,2})-(\d{1,2})(?![\d-])/g, order: 'ymd' },
    { name: 'YYYY.MM.DD', re: /(?:^|[^\d./-])(\d{4})\. ?(\d{1,2})\. ?(\d{1,2})(?!\d)/g, order: 'ymd' },
    { name: 'YYYY/MM/DD', re: /(?:^|[^\d./-])(\d{4})\/(\d{1,2})\/(\d{1,2})(?![\d/])/g, order: 'ymd' },
    { name: 'NN/NN/YYYY', re: /(?:^|[^\d./-])(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])/g, order: 'mdy' },
    { name: 'DD.MM.YYYY', re: /(?:^|[^\d./-])(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)/g, order: 'dmy' }
  ];
  var EMPTY_VALUE_TOKENS = ['-', '–', '—', '―', '--', 'N/A', 'n/a', 'NA', '없음', '해당 없음', '해당없음', 'null', 'undefined', 'None'];
  function ruleMixedValueFormat(ctx) {
    var families = {};
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      var text = node.textContent;
      var parent = node.parentElement;
      if (!/\d{4}/.test(text) || !parent) continue;
      if (parent.closest('script,style,noscript,pre,code,kbd,samp,textarea')) continue;
      if (copyHidden(parent) || copyExempt(parent)) continue;
      DATE_FAMILIES.forEach(function (family) {
        family.re.lastIndex = 0;
        var match;
        while ((match = family.re.exec(text))) {
          if (!validDate(match, family.order)) continue;
          if (!families[family.name]) families[family.name] = { count: 0, el: parent, sample: match[0].trim() };
          families[family.name].count++;
        }
      });
    }
    var names = Object.keys(families);
    if (names.length >= 2) {
      var rarest = names.slice().sort(function (a, b) { return families[a].count - families[b].count; })[0];
      var counts = {};
      names.forEach(function (name) { counts[name] = families[name].count; });
      ctx.findings.push(mk('mixedValueFormat', 'Polish', 'auto-measured', cssPath(families[rarest].el),
        'Screen writes dates in ' + names.length + ' numeric formats (' + names.join(', ') + '). The reader has to re-parse every date, and 03/04 style values stop being comparable at a glance.',
        { kind: 'date', families: counts, samples: names.map(function (name) { return families[name].sample; }) }, { maxFamilies: 1 },
        rectOf(families[rarest].el), 'Format every date on the screen through one shared formatter; keep a long form only for prose where it is deliberate.'));
    }
    dataTables().forEach(function (table) {
      if (copyExempt(table)) return;
      var tally = {};
      bodyRows(table).forEach(function (row) {
        Array.prototype.forEach.call(row.cells, function (cell) {
          var value = (cell.innerText || '').trim();
          if (EMPTY_VALUE_TOKENS.indexOf(value) >= 0) tally[value] = (tally[value] || 0) + 1;
        });
      });
      var tokens = Object.keys(tally);
      if (tokens.length < 2) return;
      ctx.findings.push(mk('mixedValueFormat', 'Polish', 'auto-measured', cssPath(table),
        'Table marks missing values ' + tokens.length + ' different ways (' + tokens.join(', ') + '). Different placeholders read as different meanings — missing, zero, not applicable — even when the data means the same thing.',
        { kind: 'empty value', tokens: tally }, { maxTokens: 1 }, rectOf(table),
        'Choose one placeholder for "no value" and render it from one place; use a distinct word only where the meaning is genuinely different (미정 vs 해당 없음).'));
    });
  }

  function validDate(match, order) {
    var y, m, d;
    if (order === 'ymd') { y = +match[1]; m = +match[2]; d = +match[3]; }
    else if (order === 'dmy') { d = +match[1]; m = +match[2]; y = +match[3]; }
    else { y = +match[3]; m = Math.min(+match[1], +match[2]); d = Math.max(+match[1], +match[2]); }
    return y >= 1900 && y <= 2199 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
  }

  // ------------------------- button craft (unit A) -------------------------
  // Thresholds partly derived from Impeccable (Apache-2.0); see ../NOTICE.md.
  // Variant ceiling from Impeccable distill.md ("three button variants cover 90%"); the
  // signature, the clustering, and the same-name comparison are our own measurement.
  var CRAFT_BUTTON_SEL = 'button,[role=button],input[type=button],input[type=submit],input[type=reset]';
  var CRAFT_SELECTION_SEL = '[role=tablist],[role=radiogroup],[role=listbox],[role=menu],[role=menubar],[role=tree],' +
    '[data-ui-audit-selection-group],.segmented-control,.segment-control,.seg,.segmented';
  var CRAFT_STATE_SEL = '[aria-pressed=true],[aria-pressed=mixed],[aria-selected=true],[aria-checked=true],' +
    '[aria-expanded=true],[aria-current]:not([aria-current=false])';
  var CRAFT_GROUP_SEL = '[role=toolbar],[role=group],form,dialog,[role=dialog],[role=alertdialog],[role=menu],article';
  var CRAFT_ROW_SEL = 'li,tr,[role=row],[role=listitem],[role=gridcell]';

  function craftExempt(el, name) {
    var host = el.closest('[data-ui-audit-' + name + '-exempt]');
    return !!host && !!(host.getAttribute('data-ui-audit-' + name + '-exempt') || '').trim();
  }
  // Text the user can see: sr-only spans and aria-hidden icon ligatures do not count.
  function craftVisibleText(el) {
    if (el.tagName === 'INPUT') return (el.value || '').replace(/\s+/g, ' ').trim();
    var out = '';
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      var p = n.parentElement;
      if (!p || !isVisible(p) || isExempt(p)) continue;
      out += n.nodeValue;
    }
    return out.replace(/\s+/g, ' ').trim();
  }
  // Whitespace collapsed and case folded so 「저장」 and 「 저장 」, Save and SAVE meet.
  function craftName(el) {
    return accessibleName(el).name.replace(/\s+/g, ' ').trim().toLowerCase();
  }
  // Every visible, enabled button-shaped control. Other widget roles (tab, menu item,
  // option, switch) are named and styled by their own widget, so they are not buttons here.
  function craftButtons(ctx) {
    if (ctx.craftButtonList) return ctx.craftButtonList;
    var els = qsa(CRAFT_BUTTON_SEL).concat(qsa('a[class]').filter(function (a) {
      return /(^|[\s_-])(btn|button)([\s_-]|$)/i.test(a.className || '');
    }));
    var list = [], seen = new Set();
    els.forEach(function (el) {
      if (seen.has(el)) return;
      seen.add(el);
      var role = (el.getAttribute('role') || '').toLowerCase();
      if (role && role !== 'button') return;
      if (el.parentElement && el.parentElement.closest(CRAFT_BUTTON_SEL + ',a[href]')) return;
      if (copyHidden(el) || isExempt(el)) return;
      if (craftOn3dSurface(el)) return;
      var text = craftVisibleText(el);
      list.push({ el: el, text: text, kind: /[\p{L}\p{N}]/u.test(text) ? 'text' : 'icon', name: craftName(el) });
    });
    ctx.craftButtonList = list;
    return list;
  }
  // Hit regions drawn on the faces of a CSS 3D widget (a CAD view cube repeats each corner and
  // edge region on every face that shares it) are one control seen from several sides, not
  // separate buttons with their own look or a duplicated action.
  function craftOn3dSurface(el) {
    for (var p = el.parentElement, depth = 0; p && depth < 8; p = p.parentElement, depth++) {
      if (getComputedStyle(p).transformStyle === 'preserve-3d') return true;
    }
    return false;
  }
  // The element that carries the label's font: the parent of the first visible text node.
  function craftTextHost(el) {
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      if (/\S/.test(n.nodeValue) && n.parentElement && isVisible(n.parentElement) && !isExempt(n.parentElement)) return n.parentElement;
    }
    return el;
  }
  function craftColorKey(rgb) {
    var l = (Math.max(rgb[0], rgb[1], rgb[2]) + Math.min(rgb[0], rgb[1], rgb[2])) / 510;
    var hue = chromaOf(rgb) < 32 ? 'gray' : 'h' + hueBucket(rgb);
    return hue + '/L' + Math.round(l * 4);
  }
  // Signature of a button's look, quantized so sub-pixel and near-identical shades meet:
  // height and side padding in 2px steps, radius (pill when it reaches half the height),
  // fill and border colour in hue/lightness buckets, font size and weight.
  function craftSignature(el, kind) {
    var cs = getComputedStyle(el);
    var r = el.getBoundingClientRect();
    var behind = effectiveBg(el.parentElement || document.body).rgb;
    var fill = ownFill(el);
    if (fill && rgbDistance(fill, behind) < 6) fill = null;
    var fillKey = fill ? craftColorKey(fill) : 'none';
    var bw = parseFloat(cs.borderTopWidth) || 0;
    var bc = parseColor(cs.borderTopColor);
    var borderKey = 'none';
    if (bw >= 0.5 && cs.borderTopStyle !== 'none' && bc && bc[3] > 0.05) {
      var bcRgb = bc[3] >= 0.999 ? bc.slice(0, 3) : composite(bc, fill || behind);
      if (rgbDistance(bcRgb, fill || behind) >= 10) borderKey = Math.round(bw) + 'px ' + craftColorKey(bcRgb);
    }
    var radiusRaw = cs.borderTopLeftRadius || '0px';
    var rad = parseFloat(radiusRaw) || 0;
    var pill = /%$/.test(radiusRaw) ? rad >= 25 : rad >= r.height / 2 - 0.5;
    var radiusKey = pill ? 'pill' : String(Math.round(rad));
    var host = craftTextHost(el);
    var hcs = getComputedStyle(host);
    var weight = parseInt(hcs.fontWeight, 10) || 400;
    var two = function (v) { return Math.round((parseFloat(v) || 0) / 2) * 2; };
    var parts = ['h' + two(r.height), 'radius ' + radiusKey, 'fill ' + fillKey, 'border ' + borderKey];
    if (kind === 'text') parts.push('font ' + Math.round(parseFloat(hcs.fontSize)) + '/' + Math.round(weight / 100) * 100);
    parts.push('pad ' + two(cs.paddingLeft) + '/' + two(cs.paddingRight));
    // The look without size: what tells two buttons apart as different kinds of action.
    var look = ['fill ' + fillKey, 'border ' + borderKey, 'corners ' + (pill ? 'pill' : rad < 1 ? 'square' : 'rounded')];
    if (kind === 'text') look.push(weight >= 600 ? 'bold' : 'regular');
    return { sig: parts.join(' · '), look: look.join(' · '), painted: !!fill || borderKey !== 'none',
      underline: /underline/.test(cs.textDecorationLine || ''), padX: (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0),
      height: r.height };
  }
  // Buttons whose look is a variant choice: not state-bearing (pressed, selected, expanded),
  // not inside a selection widget, not a row/card opener, not hovered or focused right now,
  // and not a text button styled as a link.
  function craftVariantCandidates(ctx) {
    if (ctx.craftVariantList) return ctx.craftVariantList;
    ctx.craftVariantList = craftButtons(ctx).filter(function (it) {
      var el = it.el;
      if (craftExempt(el, 'variant')) return false;
      if (el.matches(CRAFT_STATE_SEL) || el.closest(CRAFT_SELECTION_SEL)) return false;
      if (el.matches(':hover') || el.matches(':focus-visible')) return false;
      if (recordOpener(el)) return false;
      var s = craftSignature(el, it.kind);
      if (s.height > 80) return false;  // a tile or card opener, not an action button
      if (el.tagName === 'A' && !s.painted) return false;
      if (it.kind === 'text' && !s.painted && (s.underline || s.padX < 4)) return false;
      it.sig = s.sig;
      it.look = s.look;
      return true;
    });
    return ctx.craftVariantList;
  }

  function ruleButtonVariantSprawl(ctx) {
    var max = cfgNumber(ctx.cfg.button && ctx.cfg.button.maxVariants, 5);
    var items = craftVariantCandidates(ctx);
    ['text', 'icon'].forEach(function (kind) {
      var clusters = {}, order = [];
      items.forEach(function (it) {
        if (it.kind !== kind) return;
        if (!clusters[it.sig]) { clusters[it.sig] = { sig: it.sig, count: 0, el: it.el }; order.push(it.sig); }
        clusters[it.sig].count++;
      });
      if (order.length <= max) return;
      var list = order.map(function (k) { return clusters[k]; }).sort(function (a, b) { return b.count - a.count; });
      var what = kind === 'text' ? 'labelled buttons' : 'icon-only buttons';
      // A page-level signal. The runner merges signals by route + rule + selector, so the two
      // kinds take two page anchors instead of a button that a same-name signal may also use.
      ctx.findings.push(mk('buttonVariantSprawl', 'Polish', 'auto-measured', kind === 'text' ? 'html' : 'body',
        'Button variant sprawl: ' + order.length + ' distinct looks among ' + what + ' on one screen (>' + max + '). Each extra look asks the user to learn another kind of action.',
        { kind: kind, variants: order.length, clusters: list.slice(0, 12).map(function (c) {
          return { selector: cssPath(c.el), signature: c.sig, count: c.count };
        }) }, { maxVariants: max }, null,
        'Collapse to a primary, a secondary, and a quiet variant in one or two sizes; map every other look onto those.'));
    });
    // Same action, different look: two 「저장」 buttons that do not match read as two actions.
    // Compared within one context only: a row's own action is quieter than the toolbar's bulk
    // action by convention, and a dialog's confirm button outranks the page button that opened it.
    var byName = {}, names = [];
    items.forEach(function (it) {
      if (!it.name || !/[\p{L}\p{N}]/u.test(it.name)) return;
      var context = it.el.closest(CRAFT_ROW_SEL) ? 'row' : it.el.closest('dialog,[role=dialog],[role=alertdialog]') ? 'dialog' : 'page';
      var key = it.kind + '|' + context + '|' + it.name;
      if (!byName[key]) { byName[key] = { name: it.name, kind: it.kind, looks: {}, lookOrder: [] }; names.push(key); }
      var g = byName[key];
      if (!g.looks[it.look]) { g.looks[it.look] = { look: it.look, els: [] }; g.lookOrder.push(it.look); }
      g.looks[it.look].els.push(it.el);
    });
    names.forEach(function (key) {
      var g = byName[key];
      if (g.lookOrder.length < 2) return;
      var looks = g.lookOrder.map(function (l) { return g.looks[l]; }).sort(function (a, b) { return a.els.length - b.els.length; });
      var odd = looks[0].els[0];
      ctx.findings.push(mk('buttonVariantSprawl', 'Risk', 'visual-judgment', cssPath(odd),
        'Buttons named "' + g.name.slice(0, 24) + '" take ' + looks.length + ' different looks. The same action should look the same everywhere, or users read them as different actions.',
        { name: g.name, nameComputation: accessibleName(odd).computation, looks: looks.map(function (l) {
          return { look: l.look, count: l.els.length, selectors: l.els.slice(0, 4).map(cssPath) };
        }) }, { looksPerName: 1 }, rectOf(odd),
        'Give every button for this action the same variant (size may follow its context), or rename the one that really does something else.'));
    });
  }

  // The nearest container that makes a set of buttons one group: a repeated row first
  // (each row's 「삭제」 is that row's own action), then toolbar/group/form/dialog/menu,
  // then a card-like box (four-sided border or an outer shadow).
  function craftActionGroup(el) {
    for (var n = el.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      if (n.matches(CRAFT_ROW_SEL) || n.matches(CRAFT_GROUP_SEL)) return n;
      if (n.matches('main,[role=main],nav,[role=navigation]')) return null;
      if (/(^|[\s_-])card([\s_-]|$)/i.test(typeof n.className === 'string' ? n.className : '')) return n;
      var cs = getComputedStyle(n);
      if (cs.boxShadow && cs.boxShadow !== 'none' && !/\binset\b/.test(cs.boxShadow)) return n;
      var boxed = ['Top', 'Right', 'Bottom', 'Left'].every(function (side) {
        var c = parseColor(cs['border' + side + 'Color']);
        return (parseFloat(cs['border' + side + 'Width']) || 0) >= 0.5 && cs['border' + side + 'Style'] !== 'none' && c && c[3] > 0.05;
      });
      if (boxed) return n;
    }
    return null;
  }
  function craftIconKey(el) {
    var use = el.querySelector('svg use');
    if (use) {
      var href = use.getAttribute('href') || use.getAttribute('xlink:href');
      if (href) return 'use:' + href;
    }
    var nodes = [el].concat(qsa('*', el));
    for (var i = 0; i < nodes.length; i++) {
      var cls = typeof nodes[i].className === 'string' ? nodes[i].className : (nodes[i].getAttribute('class') || '');
      if (/(^|\s)(icon|fa[srlbd]?|fa-[\w-]+|bi|bi-[\w-]+|lucide[\w-]*|material-(icons|symbols)[\w-]*|ri-[\w-]+|ti-[\w-]+|codicon[\w-]*|icon-[\w-]+)(\s|$)/.test(cls)) {
        return 'class:' + cls.trim().split(/\s+/).sort().join(' ');
      }
    }
    var img = el.querySelector('img[src]');
    return img ? 'img:' + img.getAttribute('src') : '';
  }

  function ruleDuplicateActionInGroup(ctx) {
    var items = craftButtons(ctx).slice();
    qsa('[role=menuitem]').forEach(function (el) {
      if (copyHidden(el) || isExempt(el)) return;
      var text = craftVisibleText(el);
      items.push({ el: el, text: text, kind: /[\p{L}\p{N}]/u.test(text) ? 'text' : 'icon', name: craftName(el) });
    });
    var groups = [], byGroup = new Map();
    items.forEach(function (it) {
      if (craftExempt(it.el, 'duplicate')) return;
      var g = craftActionGroup(it.el);
      if (!g) return;
      if (!byGroup.has(g)) { byGroup.set(g, { keys: {}, order: [] }); groups.push(g); }
      var bucket = byGroup.get(g);
      var add = function (key, label) {
        if (!bucket.keys[key]) { bucket.keys[key] = { label: label, els: [] }; bucket.order.push(key); }
        bucket.keys[key].els.push(it.el);
      };
      if (it.name && /[\p{L}\p{N}]/u.test(it.name)) add('name|' + it.name, it.name);
      var icon = craftIconKey(it.el);
      var title = (it.el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (icon && title) add('icon|' + icon + '|' + title, title);
    });
    groups.forEach(function (g) {
      var bucket = byGroup.get(g);
      var reported = [];
      bucket.order.forEach(function (key) {
        var entry = bucket.keys[key];
        if (entry.els.length < 2) return;
        // The same pair found by name and again by icon+title is one duplicate.
        if (entry.els.every(function (el) { return reported.indexOf(el) >= 0; })) return;
        reported = reported.concat(entry.els);
        var dup = entry.els[1];
        var how = key.indexOf('icon|') === 0 ? 'the same icon and title' : 'the same name';
        ctx.findings.push(mk('duplicateActionInGroup', 'Polish', 'auto-measured', cssPath(dup),
          entry.els.length + ' buttons with ' + how + ' "' + entry.label.slice(0, 24) + '" sit in one group. Two controls for one action make the user wonder how they differ.',
          { name: entry.label, nameComputation: key.indexOf('name|') === 0 ? accessibleName(dup).computation : null,
            count: entry.els.length, group: cssPath(g), selectors: entry.els.slice(0, 4).map(cssPath) },
          { maxPerGroup: 1 }, rectOf(dup),
          'Keep one button for the action in this group; if the two really differ, name each by its outcome.'));
      });
    });
  }

  // A selected item drawn in a different font weight than its unselected siblings. Bold text
  // is wider, so every selection change resizes the item and pushes its neighbours.
  var WEIGHT_GROUP_SEL = '[role=tablist],[role=radiogroup],[role=toolbar],[role=listbox],[role=menubar],nav,' +
    '[data-ui-audit-selection-group],.segmented-control,.segment-control,.seg,.segmented';
  var WEIGHT_ITEM_SEL = '[role=tab],[role=radio],[role=option],[role=menuitemradio],[role=menuitem],button,a[href],' +
    '[aria-selected],[aria-pressed],[aria-checked],[aria-current]';
  function weightSelected(el) {
    var cur = el.getAttribute('aria-current');
    return el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true' ||
      el.getAttribute('aria-checked') === 'true' || (cur != null && cur !== '' && cur !== 'false');
  }
  // Content width the item's own text and icons need, versus the inner box it gets.
  function weightSlack(el) {
    var cs = getComputedStyle(el);
    var range = document.createRange();
    range.selectNodeContents(el);
    var content = range.getBoundingClientRect().width;
    var inner = el.getBoundingClientRect().width - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0) -
      (parseFloat(cs.borderLeftWidth) || 0) - (parseFloat(cs.borderRightWidth) || 0);
    return inner - content;
  }
  // Width set from outside the label: an explicit min-width or flex-basis, flex-grow,
  // a grid track, or a box wider than its content (a fixed width).
  function weightFixedBox(el) {
    var cs = getComputedStyle(el);
    var pcs = el.parentElement ? getComputedStyle(el.parentElement) : null;
    if (parseFloat(cs.minWidth) > 0) return true;
    if (cs.flexBasis && !/^(auto|content|0(px|%)?)$/.test(cs.flexBasis)) return true;
    if (parseFloat(cs.flexGrow) > 0) return true;
    if (pcs && /grid/.test(pcs.display)) return true;
    return weightSlack(el) >= 1;
  }
  // The hidden bold copy of the label in a pseudo-element: text content that takes no visible
  // space of its own (hidden, zero height, or transparent). An icon-font glyph or an underline
  // bar in ::before/::after is not a reservation.
  function weightReserved(el, host) {
    return [el, host].some(function (n) {
      return ['::after', '::before'].some(function (pseudo) {
        var pcs = getComputedStyle(n, pseudo);
        var content = pcs.content;
        if (!content || content === 'none' || content === 'normal' || content === '""' || content === "''") return false;
        return pcs.visibility === 'hidden' || parseFloat(pcs.height) === 0 || parseFloat(pcs.opacity) === 0;
      });
    });
  }

  function ruleSelectionWeightShift(ctx) {
    qsa(WEIGHT_GROUP_SEL).forEach(function (g) {
      if (!isVisible(g) || isExempt(g) || craftExempt(g, 'weight') || g.closest('[data-ui-audit-layout-exempt=true]')) return;
      // A breadcrumb's current page is a location, not a pick among siblings.
      var gName = (g.getAttribute('aria-label') || '') + ' ' + (typeof g.className === 'string' ? g.className : '');
      if (/bread|crumb|경로|현재 위치/i.test(gName)) return;
      var items = qsa(WEIGHT_ITEM_SEL, g).filter(function (it) {
        if (!isVisible(it) || isExempt(it) || copyHidden(it)) return false;
        if (it.parentElement.closest(WEIGHT_GROUP_SEL) !== g) return false;        // belongs to a nested group
        var outer = it.parentElement.closest(WEIGHT_ITEM_SEL);
        if (outer && g.contains(outer)) return false;                              // inner part of an item
        return /[\p{L}\p{N}]/u.test(craftVisibleText(it));
      });
      var selected = items.filter(weightSelected);
      if (selected.length !== 1) return;
      var sel = selected[0];
      var selRect = sel.getBoundingClientRect();
      // Only a row of items reflows sideways; a stacked list keeps each item on its own line.
      var peers = items.filter(function (it) {
        if (it === sel) return false;
        var r = it.getBoundingClientRect();
        return Math.min(r.bottom, selRect.bottom) - Math.max(r.top, selRect.top) > Math.min(r.height, selRect.height) / 2;
      });
      if (!peers.length) return;
      var selHost = craftTextHost(sel);
      var selWeight = parseInt(getComputedStyle(selHost).fontWeight, 10) || 400;
      var other = peers.filter(function (p) {
        var w = parseInt(getComputedStyle(craftTextHost(p)).fontWeight, 10) || 400;
        return Math.abs(w - selWeight) >= 100;
      });
      if (!other.length) return;
      var otherWeight = parseInt(getComputedStyle(craftTextHost(other[0])).fontWeight, 10) || 400;
      var row = [sel].concat(peers);
      var widths = row.map(function (it) { return it.getBoundingClientRect().width; });
      var equalWidths = Math.max.apply(null, widths) - Math.min.apply(null, widths) <= 1;
      if (equalWidths && row.every(weightFixedBox)) return;
      if (weightReserved(sel, selHost)) return;
      ctx.findings.push(mk('selectionWeightShift', 'Polish', 'auto-measured', cssPath(sel),
        'Selected item "' + labelText(sel).slice(0, 24) + '" switches font weight (' + selWeight + ' vs ' + otherWeight + ' unselected). Bold text is wider, so every selection change resizes the item and shifts its neighbours.',
        { selectedWeight: selWeight, unselectedWeight: otherWeight, group: cssPath(g), items: row.length,
          widths: widths.map(round2) },
        { sameWeight: true }, rectOf(sel),
        'Keep one weight and mark the selection with colour, an underline bar, or an outline; or reserve the bold width (fixed item width, or a hidden ::after carrying the label in bold).'));
    });
  }
  // ------------------------ button optics (unit B) ------------------------
  // Thresholds partly derived from Impeccable (Apache-2.0); see ../NOTICE.md.
  var OPTICS_CONTROL = 'button,[role=button],a[href],[role=tab],[role=menuitem],[role=menuitemcheckbox],' +
    '[role=menuitemradio],summary';
  // Glyphs that stand in for icons although Unicode files them as punctuation, not symbols.
  var GLYPH_PUNCT = /^[…‹›«»·•‥\-–—*]$/u;
  var ICON_FONT_FAMILY = /material symbols|material icons|icon/i;

  // A short reason is required: an empty attribute value does not exempt.
  function opticsExempt(el, name) {
    var attr = 'data-ui-audit-' + name + '-exempt';
    var host = el.closest('[' + attr + ']');
    return !!host && !!(host.getAttribute(attr) || '').trim();
  }
  // Visually hidden here means "paints nothing a sighted user reads": the sr-only clip pattern.
  // aria-hidden is NOT hidden — a decorative glyph marked aria-hidden is exactly what is painted.
  function opticsSrOnly(el) {
    var cs = getComputedStyle(el);
    var r = el.getBoundingClientRect();
    if (cs.position === 'absolute' && r.width <= 1 && r.height <= 1) return true;
    if (cs.clipPath && cs.clipPath.indexOf('inset(50%)') >= 0) return true;
    if (/^rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)$/.test(cs.clip || '')) return true;
    return false;
  }
  function opticsPainted(el, control) {
    for (var n = el; n && n !== control.parentElement; n = n.parentElement) {
      if (!isVisible(n) || opticsSrOnly(n)) return false;
    }
    return true;
  }
  // Visible text runs of a control: [{ node, el, text, lines: [{top,bottom,left,right}] }].
  function opticsTextRuns(control) {
    var runs = [];
    var walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      var text = node.textContent.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      var el = node.parentElement;
      if (!el || el.closest('svg,script,style,template') || !opticsPainted(el, control)) continue;
      var range = document.createRange();
      range.selectNodeContents(node);
      var rects = Array.prototype.slice.call(range.getClientRects()).filter(function (r) {
        return r.width >= 1 && r.height >= 1;
      });
      if (!rects.length) continue;
      // Icon-font text (a ligature name or a Private Use Area code point) is an icon, not a label.
      var iconFont = ICON_FONT_FAMILY.test(getComputedStyle(el).fontFamily || '') ||
        opticsCodePoints(text.replace(/\s/g, '')).every(function (ch) { return opticsGlyphKind(ch) === 'pua'; });
      runs.push({ node: node, el: el, text: text, lines: opticsLines(rects), iconFont: iconFont });
    }
    return runs;
  }
  function opticsLines(rects) {
    var lines = [];
    rects.slice().sort(function (a, b) { return a.top - b.top; }).forEach(function (r) {
      var line = null;
      for (var i = 0; i < lines.length; i++) {
        if (Math.abs(lines[i].top - r.top) < 2 || Math.abs(lines[i].bottom - r.bottom) < 2) { line = lines[i]; break; }
      }
      if (!line) { lines.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right }); return; }
      line.top = Math.min(line.top, r.top); line.bottom = Math.max(line.bottom, r.bottom);
      line.left = Math.min(line.left, r.left); line.right = Math.max(line.right, r.right);
    });
    return lines;
  }
  function opticsIcons(control) {
    return qsa('svg,img', control).filter(function (icon) {
      if (icon.tagName.toLowerCase() === 'svg' && icon.parentElement && icon.parentElement.closest('svg')) return false;
      if (!opticsPainted(icon, control)) return false;
      var r = icon.getBoundingClientRect();
      return r.width >= 1 && r.height >= 1;
    });
  }
  function opticsCodePoints(text) { return text.match(/[\s\S]/gu) || []; }
  function opticsGlyphKind(ch) {
    var cp = ch.codePointAt(0);
    if (cp >= 0xE000 && cp <= 0xF8FF) return 'pua';
    if (/[\p{L}\p{N}]/u.test(ch)) return 'text';
    if (/\p{Extended_Pictographic}/u.test(ch) && cp > 0x2BFF) return 'emoji';
    if (/\p{S}/u.test(ch) || GLYPH_PUNCT.test(ch)) return 'symbol';
    return 'other';
  }
  var opticsCanvas = null;
  function opticsMeasure(cs, sample) {
    if (!opticsCanvas) opticsCanvas = document.createElement('canvas').getContext('2d');
    if (!opticsCanvas) return null;
    opticsCanvas.font = [cs.fontStyle, cs.fontWeight, cs.fontSize, cs.fontFamily].join(' ');
    return opticsCanvas.measureText(sample);
  }

  function ruleGlyphAsIcon(ctx) {
    qsa(OPTICS_CONTROL).forEach(function (control) {
      if (!isVisible(control) || isExempt(control) || opticsExempt(control, 'glyph')) return;
      if (control.parentElement && control.parentElement.closest(OPTICS_CONTROL)) return;
      // A footnote back-reference is a typographic convention, not a toolbar icon.
      if (control.closest('sup,[role=doc-backlink],[role=doc-noteref]')) return;
      var r = control.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      if (opticsIcons(control).length) return;
      var cssIcon = [control].concat(qsa('*', control)).some(function (n) {
        var cs = getComputedStyle(n);
        return (cs.maskImage && cs.maskImage !== 'none') || (cs.webkitMaskImage && cs.webkitMaskImage !== 'none') ||
          /url\(/.test(cs.backgroundImage || '');
      });
      if (cssIcon) return;

      var runs = opticsTextRuns(control);
      if (runs.some(function (run) { return run.iconFont; })) return;
      var text = runs.map(function (run) { return run.text; }).join('').replace(/\s+/g, '');
      var host = runs.length ? runs[0].el : null;
      var source = 'text';
      if (!text) {
        // A glyph painted by CSS content on the control or a direct child is the same habit.
        [control].concat(Array.prototype.slice.call(control.children, 0, 4)).some(function (n) {
          return ['::before', '::after'].some(function (pseudo) {
            var content = getComputedStyle(n, pseudo).content || '';
            var m = /^"(.*)"$/.exec(content);
            if (!m || !m[1].trim()) return false;
            text = m[1].replace(/\s+/g, '');
            host = n;
            source = pseudo;
            return true;
          });
        });
      }
      if (!text || !host) return;
      var chars = opticsCodePoints(text.replace(/[︎️‍⃣]/g, '').replace(/[\u{1F3FB}-\u{1F3FF}]/gu, ''));
      if (chars.length < 1 || chars.length > 2) return;
      var kinds = chars.map(opticsGlyphKind);
      if (kinds.indexOf('pua') >= 0 || kinds.indexOf('text') >= 0 || kinds.indexOf('other') >= 0) return;
      if (ICON_FONT_FAMILY.test(getComputedStyle(host).fontFamily || '')) return;
      var emoji = kinds.indexOf('emoji') >= 0;
      ctx.findings.push(mk('glyphAsIcon', 'Polish', 'auto-measured', cssPath(control),
        'Control draws its icon with ' + (emoji ? 'an emoji' : 'a text glyph') + ' "' + chars.join('') + '" instead of an icon from the icon set. Glyphs change shape, weight, and baseline with the fallback font, so they never match the real icons beside them.',
        { glyph: chars.join(''), codePoints: chars.map(function (c) { return 'U+' + c.codePointAt(0).toString(16).toUpperCase(); }),
          emoji: emoji, source: source, fontFamily: getComputedStyle(host).fontFamily },
        { maxGlyphs: 2, allowed: 'svg/img icon, icon font (PUA or ligature)' }, rectOf(control),
        'Replace the glyph with the matching icon from the product icon set (svg) and keep the accessible name on the control (aria-label or visible text).'));
    });
  }

  function ruleCrampedButtonLabel(ctx) {
    var tol = ctx.cfg.overflowTolerancePx;
    var layoutWidth = document.documentElement.clientWidth || root.innerWidth;
    qsa('button,[role=button],a[href]').forEach(function (control) {
      if (!isVisible(control) || isExempt(control) || opticsExempt(control, 'padding')) return;
      if (control.parentElement && control.parentElement.closest('button,[role=button],a[href]')) return;
      var cs = getComputedStyle(control);
      if (cs.display === 'inline' || cs.display === 'contents') return;
      // Text that overruns the box is textClip's finding, not a padding one.
      if (control.scrollWidth > control.clientWidth + tol || control.scrollHeight > control.clientHeight + tol) return;
      var allRuns = opticsTextRuns(control);
      var runs = allRuns.filter(function (run) { return !run.iconFont && /[\p{L}\p{N}]/u.test(run.text); });
      if (!runs.length) return;
      var r = control.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      // The browser's own button (outset border, 1px 6px padding) is the platform look, not a
      // padding the author chose.
      if (cs.borderTopStyle === 'outset' && cs.borderBottomStyle === 'outset') return;
      // A near-square button holding one or two characters (B, I, 2, 가) is an icon-like key
      // centred in its box; padding is not how it is spaced.
      var chars = opticsCodePoints(runs.map(function (run) { return run.text; }).join('').replace(/\s/g, ''));
      var aspect = r.width / r.height;
      if (chars.length <= 2 && aspect >= 0.75 && aspect <= 1.34) return;

      var sides = ['Top', 'Right', 'Bottom', 'Left'];
      var border = sides.map(function (s) { return parseFloat(cs['border' + s + 'Width']) || 0; });
      var borderShown = sides.map(function (s, i) {
        var c = parseColor(cs['border' + s + 'Color']);
        return border[i] >= 1 && cs['border' + s + 'Style'] !== 'none' && !!c && c[3] > 0.1;
      });
      var fill = parseColor(cs.backgroundColor);
      var filled = false;
      if (fill && fill[3] > 0.1) {
        var around = effectiveBg(control.parentElement || document.body).rgb;
        filled = rgbDistance(composite(fill, around), around) >= 3;
      }
      if (!filled && borderShown.filter(Boolean).length < 2) return;
      var fullBleed = r.left <= 2 && r.right >= layoutWidth - 2;

      var box = { top: Infinity, right: -Infinity, bottom: -Infinity, left: Infinity };
      function grow(t, rt, b, l) {
        box.top = Math.min(box.top, t); box.right = Math.max(box.right, rt);
        box.bottom = Math.max(box.bottom, b); box.left = Math.min(box.left, l);
      }
      allRuns.forEach(function (run) {
        run.lines.forEach(function (line) { grow(line.top, line.right, line.bottom, line.left); });
      });
      opticsIcons(control).forEach(function (icon) {
        var ir = icon.getBoundingClientRect();
        grow(ir.top, ir.right, ir.bottom, ir.left);
      });
      var inner = { top: r.top + border[0], right: r.right - border[1], bottom: r.bottom - border[2], left: r.left + border[3] };
      var inset = [box.top - inner.top, inner.right - box.right, inner.bottom - box.bottom, box.left - inner.left];
      if (inset.some(function (v) { return v < -tol; })) return;
      var pad = sides.map(function (s) { return parseFloat(cs['padding' + s]) || 0; });
      var fontPx = parseFloat(getComputedStyle(runs[0].el).fontSize) || parseFloat(cs.fontSize) || 16;
      var vMin = Math.max(4, 0.3 * fontPx), hMin = Math.max(8, 0.5 * fontPx);
      var vSides = [0, 2].filter(function (i) { return filled || borderShown[i]; });
      var hSides = fullBleed ? [] : [1, 3].filter(function (i) { return filled || borderShown[i]; });
      function tightest(list) {
        return list.reduce(function (best, i) { return best < 0 || inset[i] < inset[best] ? i : best; }, -1);
      }
      // Both the measured inset and the declared padding must be short: a line box tighter than
      // the font's ascent+descent pushes the text rect toward a border that has generous padding.
      var vSide = tightest(vSides), hSide = tightest(hSides);
      var vCramped = vSide >= 0 && inset[vSide] < vMin && Math.min.apply(null, vSides.map(function (i) { return pad[i]; })) < vMin;
      var hCramped = hSide >= 0 && inset[hSide] < hMin && Math.min.apply(null, hSides.map(function (i) { return pad[i]; })) < hMin;
      if (!vCramped && !hCramped) return;
      var axis = hCramped ? 'beside' : 'above and below';
      var side = hCramped ? hSide : vSide;
      var need = hCramped ? hMin : vMin;
      ctx.findings.push(mk('crampedButtonLabel', 'Polish', 'auto-measured', cssPath(control),
        'Button label "' + labelText(control) + '" has ' + round2(Math.max(0, inset[side])) + 'px of space ' + axis +
          ' it (' + sides[side].toLowerCase() + ' edge); ' + round2(fontPx) + 'px text needs at least ' + round2(need) + 'px, so the label touches its own edge.',
        { insetTop: round2(inset[0]), insetRight: round2(inset[1]), insetBottom: round2(inset[2]), insetLeft: round2(inset[3]),
          paddingPx: pad.map(round2), fontPx: round2(fontPx), painted: filled ? 'background' : 'border', axis: hCramped ? 'horizontal' : 'vertical' },
        { horizontalMin: round2(hMin), verticalMin: round2(vMin), rule: 'max(8px, 0.5em) beside, max(4px, 0.3em) above/below' },
        rectOf(control),
        'Raise the button padding (or its fixed height/width) so the label clears the painted edge by at least ' + round2(hMin) + 'px beside and ' + round2(vMin) + 'px above and below.'));
    });
  }

  function ruleIconLabelMisalign(ctx) {
    qsa(OPTICS_CONTROL).forEach(function (control) {
      if (!isVisible(control) || isExempt(control) || opticsExempt(control, 'icon-align')) return;
      if (control.parentElement && control.parentElement.closest(OPTICS_CONTROL)) return;
      var runs = opticsTextRuns(control).filter(function (run) { return !run.iconFont && /[\p{L}\p{N}]/u.test(run.text); });
      if (!runs.length) return;
      var allLines = [];
      runs.forEach(function (run) { allLines = allLines.concat(run.lines); });
      var stack = opticsLines(allLines);
      var paraTop = Math.min.apply(null, stack.map(function (l) { return l.top; }));
      var paraBottom = Math.max.apply(null, stack.map(function (l) { return l.bottom; }));

      var reported = false;
      opticsIcons(control).forEach(function (icon) {
        if (reported) return;
        var icon_ = opticsIconInk(icon, control);
        if (!icon_) return;
        var ink = icon_.ink;
        var best = null;
        runs.forEach(function (run) {
          var cs = getComputedStyle(run.el);
          var fontPx = parseFloat(cs.fontSize);
          if (!(fontPx >= 10 && fontPx <= 48)) return;
          var line0 = run.lines[0];
          var overlap = Math.min(icon_.box.right, line0.right) - Math.max(icon_.box.left, line0.left);
          if (overlap > 2) return;
          var gap = icon_.box.right <= line0.left ? line0.left - icon_.box.right : icon_.box.left - line0.right;
          if (gap < -2 || gap > 18) return;
          if (ink.bottom < line0.top - 6 || ink.top > line0.bottom + 6) return;
          if (!best || Math.max(0, gap) < best.gap) best = { run: run, cs: cs, fontPx: fontPx, line0: line0, gap: Math.max(0, gap) };
        });
        if (!best) return;
        var iconCy = (ink.top + ink.bottom) / 2;
        // An icon centred on a wrapped label or a title+subtitle stack is a deliberate choice.
        if (stack.length >= 2 && Math.abs(iconCy - (paraTop + paraBottom) / 2) <= 2) return;
        var band = opticsBand(best);
        if (!band) return;
        var delta = iconCy < band.top ? iconCy - band.top : (iconCy > band.bottom ? iconCy - band.bottom : 0);
        var abs = Math.abs(delta);
        if (abs < 1.5 || abs > 5) return;
        reported = true;
        ctx.findings.push(mk('iconLabelMisalign', 'Polish', 'auto-measured', cssPath(control),
          'Icon in "' + labelText(control) + '" sits ' + round2(abs) + 'px ' + (delta > 0 ? 'below' : 'above') + ' the label\'s ' + band.anchor +
            '. The eye lines the icon up with the letters, not with the line box, so a few pixels read as a dropped or lifted icon.',
          { deltaPx: round2(delta), iconCenterY: round2(iconCy), bandTop: round2(band.top), bandBottom: round2(band.bottom),
            anchor: band.anchor, labelScript: band.script, inkSource: icon_.source, icon: cssPath(icon), fontPx: round2(best.fontPx) },
          { minPx: 1.5, maxPx: 5, note: 'outside 5px is treated as a deliberate offset, not a near miss' },
          rectOf(control),
          'Nudge the icon by ' + round2(abs) + 'px ' + (delta > 0 ? 'up' : 'down') + ' (e.g. translateY or a margin on the icon), or size the icon box to the text\'s cap height so centring lands on the letters.'));
      });
    });
  }

  // Painted ink of an icon in client coordinates. svg: the geometry box mapped to the screen;
  // img: its box (no pixel access). Returns null for icons this rule does not judge.
  function opticsIconInk(icon, control) {
    var tag = icon.tagName.toLowerCase();
    var r = icon.getBoundingClientRect();
    var maxDim = tag === 'img' ? 32 : 36;
    if (r.width < 8 || r.height < 8 || r.width > maxDim || r.height > maxDim) return null;
    var aspect = r.width / Math.max(1, r.height);
    if (aspect < 0.55 || aspect > 1.85) return null;
    var cs = getComputedStyle(icon);
    if (tag === 'img') {
      var radius = parseFloat(cs.borderTopLeftRadius) || 0;
      if (radius >= Math.min(r.width, r.height) * 0.45) return null; // circular avatar
    }
    if (/^(super|sub|top|text-top)$/.test(cs.verticalAlign) && r.width <= 13 && r.height <= 13) return null;
    if (cs.transform && cs.transform !== 'none') {
      var m = /matrix\(([^)]+)\)/.exec(cs.transform);
      var v = m ? m[1].split(',').map(parseFloat) : null;
      if (!v || Math.abs(v[0] - 1) > 0.001 || Math.abs(v[1]) > 0.001 || Math.abs(v[2]) > 0.001 || Math.abs(v[3] - 1) > 0.001) return null;
    }
    for (var n = icon; n && n !== control.parentElement; n = n.parentElement) {
      var ncs = getComputedStyle(n);
      if (ncs.animationName && ncs.animationName !== 'none' && ncs.animationPlayState !== 'paused') return null;
    }
    var box = { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    var ink = box, source = 'box';
    if (tag === 'svg' && icon.getBBox && icon.getScreenCTM) {
      try {
        var bb = icon.getBBox();
        var ctm = icon.getScreenCTM();
        if (bb && ctm && bb.width > 0 && bb.height > 0) {
          var xs = [], ys = [];
          [[bb.x, bb.y], [bb.x + bb.width, bb.y], [bb.x, bb.y + bb.height], [bb.x + bb.width, bb.y + bb.height]].forEach(function (p) {
            xs.push(ctm.a * p[0] + ctm.c * p[1] + ctm.e);
            ys.push(ctm.b * p[0] + ctm.d * p[1] + ctm.f);
          });
          var clipped = {
            top: Math.max(box.top, Math.min.apply(null, ys)), bottom: Math.min(box.bottom, Math.max.apply(null, ys)),
            left: Math.max(box.left, Math.min.apply(null, xs)), right: Math.min(box.right, Math.max.apply(null, xs))
          };
          if (clipped.bottom - clipped.top >= 3 && clipped.right - clipped.left >= 3) { ink = clipped; source = 'getBBox'; }
        }
      } catch (err) { /* detached or non-rendered svg: fall back to the box */ }
    }
    return { box: box, ink: ink, source: source };
  }

  // The optical band of a label's first line. Capitals, digits, and Hangul read centred on one
  // height, so the band collapses to that middle; mixed-case Latin reads centred anywhere between
  // the cap-height and x-height middles.
  function opticsBand(best) {
    var cs = best.cs, line0 = best.line0;
    var metrics = opticsMeasure(cs, 'H');
    if (!metrics || !metrics.fontBoundingBoxAscent) return null;
    var asc = metrics.fontBoundingBoxAscent, desc = metrics.fontBoundingBoxDescent || 0;
    var scale = asc + desc > 0 ? (line0.bottom - line0.top) / (asc + desc) : 1;
    var baseline = line0.top + asc * scale;
    var capMid = baseline - metrics.actualBoundingBoxAscent * scale / 2;
    var x = opticsMeasure(cs, 'x');
    var xMid = x && x.actualBoundingBoxAscent > 2 ? baseline - x.actualBoundingBoxAscent * scale / 2 : capMid;
    var text = best.run.text;
    var hangul = (text.match(/\p{Script=Hangul}/gu) || []).length;
    var latin = (text.match(/\p{Script=Latin}/gu) || []).length;
    var upper = (text.match(/\p{Lu}/gu) || []).length;
    var digits = (text.match(/\p{N}/gu) || []).length;
    if (hangul && hangul >= latin) {
      var h = opticsMeasure(cs, '한');
      var hMid = h && h.actualBoundingBoxAscent > 2
        ? baseline - (h.actualBoundingBoxAscent - (h.actualBoundingBoxDescent || 0)) * scale / 2 : capMid;
      return { top: hMid, bottom: hMid, anchor: 'Hangul ink middle', script: 'hangul' };
    }
    if (cs.textTransform === 'uppercase' || (latin >= 2 && upper === latin) || (!latin && digits)) {
      return { top: capMid, bottom: capMid, anchor: 'cap-height middle', script: 'caps' };
    }
    return { top: Math.min(capMid, xMid), bottom: Math.max(capMid, xMid), anchor: 'optical text centre (cap-height to x-height middles)', script: 'mixed' };
  }
  // -------------------- effects and chrome colour (unit C) --------------------
  // Thresholds for glow, hard-offset and hairline-halo shadows, bouncy easing and cream grounds
  // come from Impeccable (Apache-2.0); transition and dark-theme checks from the Vercel Web
  // Interface Guidelines (MIT). See ../NOTICE.md.
  var FX = {
    glowMaxOffset: 2, glowMinChroma: 30, glowMinStrength: 3, glowMinLift: 20, glowMaxAreaRatio: 2,
    hardMinOffset: 4, hardMinInk: 0.1,
    hairlineMaxWidth: 1.5, hairlineMinAlpha: 0.28, haloMinBlur: 32, haloMinAlpha: 0.12, haloMinRow: 3,
    transitionMaxMs: 300, chromeChromaMin: 12, borderMinMaxChannel: 64, creamMinChannel: 209, creamMinWarmth: 6,
    panelMinViewportShare: 0.1, darkGroundMaxLuminance: 0.2, lightControlMinLuminance: 0.6
  };
  var FX_LAYOUT_PROPS = /^(width|height|top|left|right|bottom|inset(-.+)?|margin(-.+)?|padding(-.+)?)$/;
  var FX_INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],' +
    '[role=tab],[role=menuitem],[role=option],[role=switch],[role=checkbox],[role=radio],[tabindex]:not([tabindex="-1"])';
  var FX_PANEL = 'dialog,[role=dialog],[role=alertdialog],aside,nav,[role=complementary],[role=navigation],' +
    '[role=tabpanel],[role=menu],[role=listbox],details,[class*=panel],[class*=drawer],[class*=sidebar],[class*=popover]';
  var FX_LANDMARK = 'header,nav,aside,main,footer,[role=banner],[role=navigation],[role=complementary],[role=toolbar]';
  var FX_STATUS = '[role=status],[role=alert],[aria-invalid=true],.badge,.chip,.tag,.pill,[class*=badge],[class*=chip],[data-status]';
  var FX_SELECTED = '[aria-selected=true],[aria-current]:not([aria-current=false]),[aria-pressed=true],[aria-checked=true]';

  // A reasoned per-element exemption: `data-ui-audit-<name>-exempt="<reason>"` on the element or
  // an ancestor. An empty reason does not exempt.
  function fxReasoned(el, name) {
    var attr = 'data-ui-audit-' + name + '-exempt';
    var holder = el && el.closest && el.closest('[' + attr + ']');
    return !!(holder && String(holder.getAttribute(attr) || '').trim());
  }
  function fxSplitTop(value) {
    var parts = [], depth = 0, cur = '';
    for (var i = 0; i < value.length; i++) {
      var ch = value.charAt(i);
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }
  // Computed box-shadow layers: colour first, then x y blur spread in px, then `inset`.
  function fxShadowLayers(value) {
    if (!value || value === 'none') return [];
    return fxSplitTop(value).map(function (text) {
      var m = text.match(/(?:rgba?|oklab|oklch|color)\([^)]*\)/i);
      var color = m ? parseColor(m[0]) : null;
      var rest = m ? text.replace(m[0], ' ') : text;
      var v = (rest.match(/-?\d*\.?\d+(?:e-?\d+)?px/g) || []).map(parseFloat);
      return {
        text: text, color: color, alpha: color ? color[3] : 1, inset: /\binset\b/.test(rest),
        x: v[0] || 0, y: v[1] || 0, blur: v[2] || 0, spread: v[3] || 0
      };
    });
  }
  function fxOpacity(el) {
    var o = 1;
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      var v = parseFloat(getComputedStyle(n).opacity);
      if (isFinite(v)) o *= v;
    }
    return o;
  }
  function fxSeconds(token) {
    var n = parseFloat(token);
    if (!isFinite(n)) return 0;
    return /ms\s*$/.test(token) ? n / 1000 : n;
  }
  function fxBouncyEasing(easing) {
    if (!easing) return null;
    var re = /cubic-bezier\(([^)]*)\)/g, m;
    while ((m = re.exec(easing))) {
      var v = m[1].split(',').map(parseFloat);
      if (v[1] < -0.1 || v[1] > 1.1 || v[3] < -0.1 || v[3] > 1.1) return m[0];
    }
    var lre = /linear\(([^)]*)\)/g;
    while ((m = lre.exec(easing))) {
      var over = m[1].split(',').some(function (stop) {
        var n = parseFloat(stop.trim());
        return isFinite(n) && (n > 1 || n < 0);
      });
      if (over) return m[0];
    }
    return null;
  }
  function fxCream(rgb) {
    return Math.min(rgb[0], rgb[1], rgb[2]) >= FX.creamMinChannel && rgb[0] >= rgb[1] && rgb[1] >= rgb[2] &&
      rgb[0] - rgb[2] >= FX.creamMinWarmth;
  }
  function fxTinted(rgb) { return chromaOf(rgb) >= FX.chromeChromaMin || fxCream(rgb); }
  function fxDataViz(el) { return !!el.closest('svg,canvas'); }

  function ruleDecorativeShadow(ctx) {
    var active = document.activeElement;
    var halos = [];
    ctx.elements.forEach(function (el) {
      var cs = getComputedStyle(el);
      if (!cs.boxShadow || cs.boxShadow === 'none') return;
      if (!isVisible(el) || isExempt(el) || fxReasoned(el, 'shadow')) return;
      if (active && active !== document.body && (el === active || el.contains(active))) return; // focus ring
      var r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return;
      var layers = fxShadowLayers(cs.boxShadow);
      var opacity = fxOpacity(el);

      // Glow: a coloured halo around the box, strong enough to light the surface it lands on.
      var surface = effectiveBg(el.parentElement || document.body).rgb;
      var glowLayers = layers.filter(function (l) {
        if (l.inset || !l.color) return false;
        if (Math.max(Math.abs(l.x), Math.abs(l.y)) > FX.glowMaxOffset) return false;
        if (chromaOf(l.color) < FX.glowMinChroma) return false;
        return l.blur / 2 + l.spread > 0 && l.blur * l.alpha * opacity >= FX.glowMinStrength / 2;
      });
      var strongest = glowLayers.filter(function (l) { return l.blur * l.alpha * opacity >= FX.glowMinStrength; })[0];
      if (strongest) {
        var lift = glowLayers.reduce(function (sum, l) {
          var diff = Math.max(Math.abs(l.color[0] - surface[0]), Math.abs(l.color[1] - surface[1]), Math.abs(l.color[2] - surface[2]));
          return sum + 0.5 * l.alpha * opacity * diff;
        }, 0);
        var extent = strongest.blur / 2 + strongest.spread;
        var area = r.width * r.height;
        var lit = (r.width + 2 * extent) * (r.height + 2 * extent) - area;
        if (lift >= FX.glowMinLift && lit <= area * FX.glowMaxAreaRatio) {
          push('glow', 'a coloured glow (' + strongest.text + ')',
            { kind: 'glow', shadow: strongest.text, lift: Math.round(lift), chroma: Math.round(chromaOf(strongest.color)) },
            { glowMinChroma: FX.glowMinChroma, glowMinLift: FX.glowMinLift },
            'Drop the coloured halo. Show elevation with a neutral, low-alpha shadow and state with an outline or fill step.');
          return;
        }
      }
      // Hard offset: an unblurred, offset copy of the box (the "brutalist sticker" look).
      var hard = layers.filter(function (l) {
        return !l.inset && l.alpha * opacity > FX.hardMinInk && l.blur === 0 && l.spread >= 0 &&
          Math.max(Math.abs(l.x), Math.abs(l.y)) >= FX.hardMinOffset;
      })[0];
      if (hard) {
        push('hard-offset', 'a hard offset shadow with no blur (' + hard.text + ')',
          { kind: 'hard-offset', shadow: hard.text }, { hardMinOffsetPx: FX.hardMinOffset },
          'Remove the offset copy, or use a soft neutral elevation shadow if the surface really floats.');
        return;
      }
      // Hairline border plus wide halo: collected here, judged per row below.
      var halo = layers.filter(function (l) {
        return !l.inset && l.alpha >= FX.haloMinAlpha && l.blur + 2 * Math.min(l.spread, 0) >= FX.haloMinBlur;
      })[0];
      if (!halo) return;
      var sides = ['Top', 'Right', 'Bottom', 'Left'].filter(function (side) {
        var w = parseFloat(cs['border' + side + 'Width']) || 0;
        var c = parseColor(cs['border' + side + 'Color']);
        return w > 0 && w <= FX.hairlineMaxWidth && cs['border' + side + 'Style'] !== 'none' && c && c[3] >= FX.hairlineMinAlpha;
      });
      if (sides.length >= 2) halos.push({ el: el, rect: r, halo: halo });

      function push(kind, what, measured, threshold, fix) {
        ctx.findings.push(mk('decorativeShadow', 'Polish', 'auto-measured', cssPath(el),
          'Resting "' + (labelText(el) || el.tagName.toLowerCase()).slice(0, 24) + '" draws ' + what + '. Decorative shadow effects compete with content in a work screen.',
          measured, threshold, rectOf(el), fix));
      }
    });

    // A row of three or more same-size cards that all wear the hairline + wide-halo pair.
    var reported = [];
    halos.forEach(function (item) {
      if (reported.indexOf(item) >= 0) return;
      var keys = [item.el.parentElement, item.el.parentElement && item.el.parentElement.parentElement];
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        if (!key) continue;
        var row = halos.filter(function (o) {
          if (reported.indexOf(o) >= 0 || !key.contains(o.el) || o.el === key) return false;
          var depth = 0;
          for (var n = o.el.parentElement; n && n !== key; n = n.parentElement) depth++;
          if (depth !== k) return false;
          return Math.abs(o.rect.top - item.rect.top) < 8 &&
            Math.abs(o.rect.width - item.rect.width) <= item.rect.width * 0.25 &&
            Math.abs(o.rect.height - item.rect.height) <= item.rect.height * 0.25;
        });
        if (row.length < FX.haloMinRow) continue;
        row.forEach(function (o) { reported.push(o); });
        ctx.findings.push(mk('decorativeShadow', 'Polish', 'auto-measured', cssPath(item.el),
          row.length + ' cards in one row each draw a hairline border plus a ' + Math.round(item.halo.blur) + 'px halo shadow. Border and wide glow together read as generated decoration.',
          { kind: 'thin-border-wide-shadow', cards: row.length, shadow: item.halo.text },
          { hairlineMaxPx: FX.hairlineMaxWidth, haloMinBlurPx: FX.haloMinBlur, minRow: FX.haloMinRow }, rectOf(item.el),
          'Keep one edge treatment: the hairline border alone, or a tight neutral shadow without the border.'));
        break;
      }
    });
  }

  function ruleMotionAtRest(ctx) {
    if (typeof document.getAnimations !== 'function') return;
    var seen = {};
    document.getAnimations().forEach(function (anim) {
      if (anim.playState !== 'running') return;
      var effect = anim.effect;
      var el = effect && effect.target;
      if (!el || el.nodeType !== 1) return;
      var pseudo = effect.pseudoElement || '';
      if (!isVisible(el) || isExempt(el) || fxReasoned(el, 'motion')) return;
      var r = el.getBoundingClientRect();
      if (!pseudo && (r.width < 1 || r.height < 1)) return;
      var name = anim.animationName || anim.transitionProperty || anim.id || '';
      var timing = effect.getComputedTiming ? effect.getComputedTiming() : {};
      var easings = [effect.getTiming ? effect.getTiming().easing : ''];
      try { effect.getKeyframes().forEach(function (k) { easings.push(k.easing); }); } catch (e) { /* no keyframes */ }
      if (anim.animationName) {
        var acs = getComputedStyle(el, pseudo || null);
        var names = fxSplitTop(acs.animationName || ''), fns = fxSplitTop(acs.animationTimingFunction || '');
        var at = names.indexOf(anim.animationName);
        if (at >= 0 && fns.length) easings.push(fns[at % fns.length]);
      }
      var kinds = [], detail = {};
      var busy = el.closest('[aria-busy=true],[role=progressbar],[role=status],progress');
      if (timing.iterations === Infinity && !busy) kinds.push('infinite');
      var bouncy = null;
      easings.some(function (e) { bouncy = fxBouncyEasing(e); return !!bouncy; });
      if (bouncy) detail.easing = bouncy;
      if (bouncy || /bounce|elastic|wobble|jiggle|spring/i.test(name)) kinds.push('overshoot');
      if (!kinds.length) return;
      var selector = cssPath(el) + pseudo;
      var key = selector + '|' + kinds.join(',');
      if (seen[key]) return;
      seen[key] = true;
      var why = kinds.map(function (k) {
        return k === 'infinite' ? 'loops forever outside a loading region' : 'uses an overshooting (bouncy) curve';
      }).join(' and ');
      ctx.findings.push(mk('motionAtRest', 'Polish', 'auto-measured', selector,
        'Animation "' + (name || 'unnamed') + '" on "' + (labelText(el) || el.tagName.toLowerCase()).slice(0, 24) + '" ' + why + '. Motion on a resting work screen pulls the eye away from content.',
        { kinds: kinds, name: name || null, easing: detail.easing || null, iterations: timing.iterations === Infinity ? 'infinite' : timing.iterations },
        { infiniteOnlyIn: '[aria-busy=true],[role=progressbar],[role=status],progress', easingYRange: [-0.1, 1.1] }, rectOf(el),
        kinds.indexOf('infinite') >= 0
          ? 'Stop the loop at rest. A loading spinner belongs inside role="status" or an aria-busy="true" region so it is announced and ends with the load.'
          : 'Use a plain ease-out curve (no overshoot) and keep motion to a short press or reveal.'));
    });
  }

  function ruleTransitionScope(ctx) {
    var candidates = qsa(FX_INTERACTIVE + ',' + FX_PANEL);
    var groups = {};
    candidates.forEach(function (el) {
      if (!isVisible(el) || isExempt(el) || fxReasoned(el, 'motion')) return;
      var cs = getComputedStyle(el);
      var props = fxSplitTop(cs.transitionProperty || '');
      var durations = fxSplitTop(cs.transitionDuration || '').map(fxSeconds);
      var easings = fxSplitTop(cs.transitionTimingFunction || '');
      if (!props.length || !durations.length) return;
      var interactive = el.matches(FX_INTERACTIVE);
      var kinds = [], layout = [], slowest = 0, bouncy = null;
      props.forEach(function (prop, i) {
        var d = durations[i % durations.length];
        if (!(d > 0) || prop === 'none') return;
        if (prop === 'all') { if (kinds.indexOf('all') < 0) kinds.push('all'); }
        else if (FX_LAYOUT_PROPS.test(prop)) layout.push(prop);
        slowest = Math.max(slowest, d);
        if (!bouncy && easings.length) bouncy = fxBouncyEasing(easings[i % easings.length]);
      });
      if (layout.length) kinds.push('layout');
      if (interactive && slowest * 1000 > FX.transitionMaxMs) kinds.push('slow');
      if (bouncy) kinds.push('overshoot');
      if (!kinds.length) return;
      // One finding per shared style: a button class repeated forty times is one fix.
      var sig = el.tagName + '.' + (typeof el.className === 'string' ? el.className : '') + '|' + cs.transitionProperty + '|' + cs.transitionDuration + '|' + cs.transitionTimingFunction;
      if (groups[sig]) { groups[sig].count++; return; }
      groups[sig] = { el: el, count: 1, kinds: kinds, layout: layout, slowest: slowest, bouncy: bouncy, transition: cs.transition };
    });
    Object.keys(groups).forEach(function (sig) {
      var g = groups[sig];
      var why = g.kinds.map(function (k) {
        if (k === 'all') return 'transitions `all`';
        if (k === 'layout') return 'animates layout (' + g.layout.join(', ') + ')';
        if (k === 'slow') return 'takes ' + Math.round(g.slowest * 1000) + 'ms';
        return 'eases with an overshoot (' + g.bouncy + ')';
      }).join(', ');
      ctx.findings.push(mk('transitionScope', 'Polish', 'auto-measured', cssPath(g.el),
        '"' + (labelText(g.el) || g.el.tagName.toLowerCase()).slice(0, 24) + '"' + (g.count > 1 ? ' and ' + (g.count - 1) + ' more with the same style' : '') + ' ' + why + '.',
        { kinds: g.kinds, transition: g.transition, layoutProps: g.layout, slowestMs: Math.round(g.slowest * 1000), count: g.count },
        { interactiveMaxMs: FX.transitionMaxMs, allowedProps: 'named properties; transform and opacity for movement' }, rectOf(g.el),
        'List the properties (color, background-color, border-color, opacity, transform), move or resize with transform instead of width/top/margin, keep control feedback at 150–250ms, and use a plain ease-out.'));
    });
  }

  function ruleTintedChrome(ctx) {
    var vw = root.innerWidth, vh = root.innerHeight;
    var minArea = vw * vh * FX.panelMinViewportShare;
    function skip(el) {
      return !isVisible(el) || isExempt(el) || fxReasoned(el, 'chrome') || fxDataViz(el) ||
        !!el.closest(FX_STATUS) || el.matches(FX_SELECTED);
    }
    function report(el, part, rgb, extra, fix) {
      var cream = chromaOf(rgb) < FX.chromeChromaMin;
      var measured = { part: part, color: rgbStr(rgb), chroma: Math.round(chromaOf(rgb)), cream: cream };
      Object.keys(extra || {}).forEach(function (k) { measured[k] = extra[k]; });
      ctx.findings.push(mk('tintedChrome', 'Polish', 'auto-measured', el === document.body ? 'body' : cssPath(el),
        'Screen chrome (' + part + ') is painted ' + (cream ? 'a cream/beige tint' : 'a hue') + ' (' + rgbStr(rgb) + '). Tinted frames compete with the data and status colours they hold.',
        measured, { chromaMax: FX.chromeChromaMin, creamWarmthMax: FX.creamMinWarmth }, rectOf(el),
        fix || 'Paint page, panel, and border chrome white or a neutral gray step; spend hue on data, status, and the one primary action.'));
    }

    // Page ground.
    var ground = effectiveBg(document.body);
    if (!ground.indeterminate && !fxReasoned(document.body, 'chrome') && fxTinted(ground.rgb)) report(document.body, 'page background', ground.rgb);

    // Landmarks and large painted panels, with their borders.
    ctx.elements.forEach(function (el) {
      var landmark = el.matches(FX_LANDMARK);
      var r = el.getBoundingClientRect();
      if (!landmark && r.width * r.height < minArea) return;
      if (el.matches('img,video,picture,iframe,canvas,svg,table *,button,a,input,select,textarea')) return;
      if (skip(el)) return;
      var cs = getComputedStyle(el);
      var behind = effectiveBg(el.parentElement || document.body).rgb;
      if (cs.backgroundImage === 'none') {
        var raw = parseColor(cs.backgroundColor);
        var fill = ownFill(el);
        var scrim = raw && raw[3] < 0.95 && /fixed|absolute/.test(cs.position) && r.width >= vw * 0.9 && r.height >= vh * 0.9;
        if (fill && !scrim && fxTinted(fill) && rgbDistance(fill, behind) > 3) {
          report(el, landmark ? el.tagName.toLowerCase() + ' background' : 'panel background', fill);
          return;
        }
      }
      var inside = effectiveBg(el).rgb;
      var tinted = ['Top', 'Right', 'Bottom', 'Left'].filter(function (side) {
        var w = parseFloat(cs['border' + side + 'Width']) || 0;
        var c = parseColor(cs['border' + side + 'Color']);
        if (!(w >= 1) || cs['border' + side + 'Style'] === 'none' || !c || c[3] < 0.28) return false;
        var line = c[3] >= 0.999 ? c.slice(0, 3) : composite(c, inside);
        // A near-black hairline (Tailwind gray-900 #111827) shows no hue at border width.
        return Math.max(line[0], line[1], line[2]) >= FX.borderMinMaxChannel && chromaOf(line) >= FX.chromeChromaMin;
      });
      if (tinted.length) {
        var c0 = parseColor(cs['border' + tinted[0] + 'Color']);
        report(el, 'border ' + tinted.join('/').toLowerCase(), c0[3] >= 0.999 ? c0.slice(0, 3) : composite(c0, inside), { sides: tinted.length },
          'Draw panel borders in a neutral gray; a coloured edge reads as a status or selection marker.');
      }
    });

    // Secondary buttons: within one group, one hued (primary) button is allowed.
    var dataHues = {};
    qsa(FX_STATUS).forEach(function (chip) {
      if (!isVisible(chip) || chip.matches('button,[role=button],input')) return;
      var f = ownFill(chip);
      if (f && chromaOf(f) >= FX.chromeChromaMin) dataHues[hueBucket(f)] = true;
      var fg = parseColor(getComputedStyle(chip).color);
      if (fg && chromaOf(fg) >= 40) dataHues[hueBucket(fg)] = true;
    });
    var GROUP = '[role=toolbar],form,dialog,[role=dialog],[role=alertdialog],[data-ui-audit-action-group],[class*=card],[class*=toolbar]';
    var byGroup = [];
    qsa('button,[role=button],input[type=button],input[type=submit],a.btn,a.button').forEach(function (b) {
      if (!isVisible(b) || isExempt(b) || fxReasoned(b, 'chrome') || b.matches(FX_SELECTED) || b.closest(FX_STATUS)) return;
      // Switches, checkboxes, tabs and options paint their state, not an action's rank.
      if (b.matches('[role=switch],[role=checkbox],[role=radio],[role=tab],[role=option],[role=menuitemcheckbox],[role=menuitemradio]')) return;
      var group = b.closest(GROUP);
      if (!group) return;
      var f = ownFill(b);
      if (!f || chromaOf(f) < FX.chromeChromaMin) return;
      var hue = hueBucket(f);
      if (hue != null && dataHues[hue]) return; // the hue codes data elsewhere on the screen
      var destructive = (hue === 0 || hue === 360 || hue === 330) &&
        /delete|remove|destroy|danger|destructive|삭제|제거|탈퇴|해지/i.test(labelText(b) + ' ' + (typeof b.className === 'string' ? b.className : ''));
      if (destructive) return;
      var entry = byGroup.filter(function (g) { return g.group === group; })[0];
      if (!entry) byGroup.push(entry = { group: group, buttons: [] });
      entry.buttons.push({ el: b, fill: f });
    });
    byGroup.forEach(function (entry) {
      if (entry.buttons.length < 2) return;
      var primary = entry.buttons.filter(function (o) { return o.el.matches('[type=submit]'); })[0] ||
        entry.buttons.slice().sort(function (a, b) { return chromaOf(b.fill) - chromaOf(a.fill); })[0];
      var extra = entry.buttons.filter(function (o) { return o !== primary; });
      var alike = !primary.el.matches('[type=submit]') && extra.every(function (o) { return rgbDistance(o.fill, primary.fill) <= 3; });
      var names = entry.buttons.map(function (o) { return '"' + labelText(o.el).slice(0, 16) + '"'; }).join(', ');
      ctx.findings.push(mk('tintedChrome', 'Polish', 'auto-measured', cssPath(extra[0].el),
        (alike
          ? entry.buttons.length + ' buttons in one group (' + names + ') share the same hued fill ' + rgbStr(primary.fill) + ', so none reads as the primary action.'
          : entry.buttons.length + ' buttons in one group are painted with hue (' + extra.map(function (o) { return '"' + labelText(o.el).slice(0, 16) + '" ' + rgbStr(o.fill); }).join(', ') +
            ' beside primary "' + labelText(primary.el).slice(0, 16) + '").') + ' Only the primary action should carry colour.',
        { part: 'secondary buttons', group: cssPath(entry.group), primary: alike ? null : labelText(primary.el),
          tinted: (alike ? entry.buttons : extra).map(function (o) { return labelText(o.el); }) },
        { huedButtonsPerGroupMax: 1 }, rectOf(extra[0].el),
        'Keep one coloured primary button per group; draw the others white or neutral gray with a gray border.'));
    });
  }

  // The page ground: body's composited background, or, when body and html paint nothing, the
  // fill of an app root that covers the viewport (SPAs paint the theme on `#root`).
  function fxGround() {
    var paints = function (el) { var c = parseColor(getComputedStyle(el).backgroundColor); return c && c[3] > 0.05; };
    if (paints(document.body) || paints(document.documentElement)) return effectiveBg(document.body).rgb;
    var vw = root.innerWidth, vh = root.innerHeight;
    var level = [document.body];
    for (var depth = 0; depth < 3; depth++) {
      var next = [];
      for (var i = 0; i < level.length; i++) {
        for (var j = 0; j < level[i].children.length; j++) {
          var child = level[i].children[j], r = child.getBoundingClientRect();
          if (r.width < vw * 0.9 || r.height < vh * 0.9 || !isVisible(child)) continue;
          if (paints(child)) return effectiveBg(child).rgb;
          next.push(child);
        }
      }
      level = next;
    }
    return effectiveBg(document.body).rgb;
  }

  function ruleDarkThemeNativeControls(ctx) {
    var ground = fxGround();
    if (luminance(ground) >= FX.darkGroundMaxLuminance) return;
    var html = document.documentElement;
    if (!fxReasoned(html, 'theme')) {
      var scheme = getComputedStyle(html).colorScheme || '';
      var meta = document.querySelector('meta[name=color-scheme]');
      var declared = /\bdark\b/.test(scheme) || !!(meta && /\bdark\b/.test(meta.getAttribute('content') || ''));
      if (!declared) {
        ctx.findings.push(mk('darkThemeNativeControls', 'Polish', 'auto-measured', 'html',
          'The page paints a dark ground (' + rgbStr(ground) + ') but <html> does not declare color-scheme: dark, so scrollbars, form fields, and native popups stay light.',
          { ground: rgbStr(ground), luminance: round2(luminance(ground)), colorScheme: scheme || 'normal' },
          { groundLuminanceBelow: FX.darkGroundMaxLuminance, colorScheme: 'dark' }, null,
          'Set `color-scheme: dark` on html for the dark theme (or `light dark` when the theme follows the system).'));
      }
    }
    qsa('select,textarea,input').forEach(function (el) {
      if (el.tagName === 'INPUT' && /^(hidden|checkbox|radio|range|color|file|submit|button|reset|image)$/i.test(el.type)) return;
      if (!isVisible(el) || isExempt(el) || fxReasoned(el, 'theme')) return;
      var bg = effectiveBg(el).rgb;
      if (luminance(bg) <= FX.lightControlMinLuminance) return;
      ctx.findings.push(mk('darkThemeNativeControls', 'Polish', 'auto-measured', cssPath(el),
        'A light ' + el.tagName.toLowerCase() + ' (' + rgbStr(bg) + ') sits on the dark page. Native fields and Windows dark-mode select lists then flash white.',
        { background: rgbStr(bg), luminance: round2(luminance(bg)), ground: rgbStr(ground) },
        { controlLuminanceMax: FX.lightControlMinLuminance }, rectOf(el),
        'Give fields and native selects an explicit dark background-color and color, and declare color-scheme: dark on html.'));
    });
  }
  // ------------------------- region layout (unit D) -------------------------
  // Detection logic and thresholds ported from Impeccable (Apache-2.0); see ../NOTICE.md.
  var REGION_SIDES = ['Top', 'Right', 'Bottom', 'Left'];
  var REGION_NOT_CARD = /^(html|body|input|select|textarea|img|video|canvas|picture|svg|button|option|hr|br|iframe)$/;
  var REGION_MEDIA = /^(img|picture|video|canvas|svg|iframe)$/;
  var REGION_POPUP_CLASS = /(^|[^a-z0-9])(dropdown|popover|tooltip|menu|modal|dialog)([^a-z0-9]|$)/i;
  var REGION_POPUP_LAYER = 'dialog,[role=menu],[role=listbox],[role=tooltip],[role=dialog],[role=alertdialog],[popover]';
  var REGION_DECOR_WORDS = /(^|[^a-z0-9])(art|bg|background|badge|blob|crop|decor|dot|glow|grain|image|mask|ornament|overlay|photo|scrim|shadow|shine|texture)([^a-z0-9]|$)/i;
  var REGION_VIEWPORT_WORDS = /(^|[^a-z0-9])(carousel|comparison|compare|fisheye|flickity|marquee|owl|preview|reel|rolling|scroller|slick|slide|slider|slideshow|splide|split|swiper|tempwrap|ticker|viewport)([^a-z0-9]|$)/i;

  function regionExempt(el, name) {
    if (el.closest('[data-ui-audit-layout-exempt=true]')) return true;
    var attr = 'data-ui-audit-' + name + '-exempt';
    var host = el.closest('[' + attr + ']');
    return !!host && !!(host.getAttribute(attr) || '').trim();
  }
  function regionPx(cs, prop) { var v = parseFloat(cs[prop]); return isFinite(v) ? v : 0; }
  function regionIdent(el) { return (el.getAttribute('class') || '') + ' ' + (el.id || ''); }
  function regionMaxDelta(a, b) { return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])); }
  function regionShadowLayers(value) {
    if (!value || value === 'none') return [];
    var parts = [], depth = 0, cur = '';
    for (var i = 0; i < value.length; i++) {
      var ch = value.charAt(i);
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    return parts.map(function (raw) {
      var m = raw.match(/[a-z-]+\([^)]*\)|#[0-9a-f]{3,8}\b/i);
      var color = m ? parseColor(m[0]) : null;
      var rest = m ? raw.replace(m[0], ' ') : raw;
      var nums = (rest.match(/-?\d*\.?\d+/g) || []).map(parseFloat);
      return { inset: /\binset\b/.test(rest), x: nums[0] || 0, y: nums[1] || 0, blur: nums[2] || 0, spread: nums[3] || 0,
        alpha: color ? color[3] : 1 };
    });
  }
  function regionCasts(l) { return l.alpha >= 0.05 && !!(l.x || l.y || l.blur > 0 || l.spread); }
  function regionRadii(cs) { return [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius]; }
  function regionOwnFillOver(cs, surface) {
    var c = parseColor(cs.backgroundColor);
    if (!c || c[3] <= 0) return surface;
    return c[3] >= 0.999 ? c.slice(0, 3) : composite(c, surface);
  }
  // A border side that draws: at least 0.5px, a drawing style, not faint, and (against a known
  // surface) at least 8 on one channel away from it once composited over the box's own fill.
  function regionBorderShows(cs, side, surface) {
    if (regionPx(cs, 'border' + side + 'Width') < 0.5) return false;
    var style = cs['border' + side + 'Style'];
    if (!style || style === 'none' || style === 'hidden') return false;
    var color = parseColor(cs['border' + side + 'Color']);
    if (!color || color[3] < 0.05) return false;
    if (!surface) return true;
    return regionMaxDelta(composite(color, regionOwnFillOver(cs, surface)), surface) >= 8;
  }
  // Drawn as a card, read from the computed box: rounded or casting a shadow, and either an edge
  // on three or more sides (borders, or shadows reaching 1px past the box) or a fill that differs
  // from the surface under it. A one-edge divider band is not a card.
  function regionCardLike(ctx, el) {
    var cache = ctx.regionCardCache || (ctx.regionCardCache = new Map());
    if (cache.has(el)) return cache.get(el);
    var out = (function () {
      if (REGION_NOT_CARD.test(el.tagName.toLowerCase())) return false;
      var cs = getComputedStyle(el);
      var layers = regionShadowLayers(cs.boxShadow);
      var casts = layers.some(regionCasts);
      var rounded = regionRadii(cs).some(function (v) { return parseFloat(v) > 0; });
      if (!casts && !rounded) return false;
      var surface = el.parentElement ? effectiveBg(el.parentElement).rgb : [255, 255, 255];
      var sides = REGION_SIDES.map(function (side) { return regionBorderShows(cs, side, surface); });
      layers.forEach(function (l) {
        if (l.inset || l.alpha < 0.05) return;
        var reach = l.spread + l.blur / 2;   // a Gaussian blur shows about half its radius
        [reach - l.y, reach + l.x, reach + l.y, reach - l.x].forEach(function (r, i) { if (r >= 1) sides[i] = true; });
      });
      if (sides.filter(Boolean).length >= 3) return true;
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
      var fill = parseColor(cs.backgroundColor);
      if (!fill || fill[3] <= 0) return false;
      return regionMaxDelta(regionOwnFillOver(cs, surface), surface) > 3;
    })();
    cache.set(el, out);
    return out;
  }
  function regionShowsEdge(el) {
    var cs = getComputedStyle(el);
    if (regionShadowLayers(cs.boxShadow).some(regionCasts)) return true;
    return REGION_SIDES.some(function (side) { return regionBorderShows(cs, side, null); });
  }
  function regionLineHeight(cs) {
    var fs = parseFloat(cs.fontSize) || 16;
    return cs.lineHeight === 'normal' ? fs * 1.2 : (parseFloat(cs.lineHeight) || fs * 1.2);
  }
  // A pill, a chip, an eyebrow label or a button drawn as a box: one line of text.
  function regionLabelBox(el, rect) {
    var cs = getComputedStyle(el);
    var rawRadius = String(cs.borderTopLeftRadius);
    var radius = parseFloat(rawRadius);
    if (/%/.test(rawRadius)) radius = radius / 100 * rect.height;
    if (isFinite(radius) && rect.height > 0 && radius >= rect.height / 2 - 0.5) return true;
    var lh = regionLineHeight(cs);
    if (!el.children.length && rect.height <= lh * 3 && renderedTextLines(el) === 1) return true;
    var chrome = regionPx(cs, 'paddingTop') + regionPx(cs, 'paddingBottom') +
      regionPx(cs, 'borderTopWidth') + regionPx(cs, 'borderBottomWidth');
    return rect.height - chrome <= lh * 1.5;
  }
  // The box a form draws around one input or select (optionally with one short button row).
  function regionFieldBox(el) {
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 && n.textContent.trim()) return false;
    }
    function isButton(c) {
      var t = c.tagName.toLowerCase(), type = (c.getAttribute('type') || '').toLowerCase();
      return t === 'button' || c.getAttribute('role') === 'button' || (t === 'input' && /^(submit|button|image|reset)$/.test(type));
    }
    var fields = 0, buttonRows = 0;
    for (var i = 0; i < el.children.length; i++) {
      var c = el.children[i];
      var tag = c.tagName.toLowerCase(), type = (c.getAttribute('type') || '').toLowerCase();
      if (tag === 'textarea' || tag === 'select' ||
          (tag === 'input' && !/^(hidden|checkbox|radio|submit|button|image|reset)$/.test(type))) { fields++; continue; }
      if (tag === 'input' && type === 'hidden') continue;
      var cr = c.getBoundingClientRect();
      if (cr.width <= 1 && cr.height <= 1) continue;
      var kids = Array.prototype.slice.call(c.children);
      var short = labelText(c).length <= 20 && !c.querySelector('h1,h2,h3,h4,h5,h6,[role=heading]');
      if ((isButton(c) || (kids.length && kids.every(isButton))) && short) {
        if (++buttonRows > 1) return false;
        continue;
      }
      return false;
    }
    return fields > 0;
  }
  function regionMediaFrame(el, rect) {
    var area = rect.width * rect.height;
    if (!(area > 0)) return false;
    return qsa('img,picture,video,canvas,iframe', el).some(function (m) {
      var r = m.getBoundingClientRect();
      var w = Math.max(0, Math.min(rect.right, r.right) - Math.max(rect.left, r.left));
      var h = Math.max(0, Math.min(rect.bottom, r.bottom) - Math.max(rect.top, r.top));
      return w * h >= area * 0.6;
    });
  }
  // A box from the left edge across the whole width covering 75% of the document: the page itself.
  function regionPageFrame(el) {
    var r = el.getBoundingClientRect();
    var vw = Math.min(root.innerWidth, document.documentElement.clientWidth || root.innerWidth);
    var docH = document.documentElement.scrollHeight;
    return r.left <= 1 && r.width >= vw * 0.98 && docH > 0 && r.height >= docH * 0.75;
  }
  // Which of the outer card's inner edges (top, right, bottom, left) the inner box sits on (±1.5px).
  function regionTouchedEdges(inner, outer) {
    var a = inner.getBoundingClientRect(), b = outer.getBoundingClientRect();
    var cs = getComputedStyle(outer);
    function near(x, y) { return Math.abs(x - y) <= 1.5; }
    return [
      near(a.top, b.top + regionPx(cs, 'borderTopWidth')),
      near(a.right, b.right - regionPx(cs, 'borderRightWidth')),
      near(a.bottom, b.bottom - regionPx(cs, 'borderBottomWidth')),
      near(a.left, b.left + regionPx(cs, 'borderLeftWidth'))
    ];
  }
  // A band along three or more of the card's own edges, or a corner tab inside a clipped column
  // of the card: part of the card, not a second one.
  function regionCardPart(inner, outer) {
    var t = regionTouchedEdges(inner, outer);
    if (t.filter(Boolean).length >= 3) return true;
    if (!((t[0] || t[2]) && (t[1] || t[3]))) return false;
    var a = inner.getBoundingClientRect();
    for (var c = inner.parentElement; c; c = c.parentElement) {
      var cs = getComputedStyle(c);
      var clips = /(hidden|clip|auto|scroll)/.test(cs.overflowX + ' ' + cs.overflowY);
      var r = c.getBoundingClientRect();
      var spansW = Math.abs(a.width - r.width) <= 1.5 && r.height - a.height > 1.5;
      var spansH = Math.abs(a.height - r.height) <= 1.5 && r.width - a.width > 1.5;
      if (clips && (spansW || spansH)) return true;
      if (c === outer) break;
    }
    return false;
  }
  // A frame around output: most of its text is preformatted (pre/code/samp/kbd/output or
  // white-space: pre*), on a card that is not itself set in monospace.
  function regionOutputBlock(el, outer) {
    if (/mono|courier|consolas|menlo/i.test(getComputedStyle(outer).fontFamily)) return false;
    var total = (el.textContent || '').replace(/\s+/g, '').length;
    if (!total) return false;
    return [el].concat(qsa('*', el)).some(function (n) {
      var ws = getComputedStyle(n).whiteSpace;
      var pre = /^(pre|code|samp|kbd|output)$/i.test(n.tagName) || /^pre/.test(ws) || ws === 'break-spaces';
      return pre && (n.textContent || '').replace(/\s+/g, '').length >= total * 0.6;
    });
  }
  // A frame around a chart or drawing: an svg/canvas covering ≥40% of the box, a caption of at
  // most 140 characters beside it, and no control outside the figure.
  function regionFigureBox(el, rect) {
    var area = rect.width * rect.height;
    if (!(area > 0)) return false;
    var total = (el.textContent || '').replace(/\s+/g, '').length;
    var controls = qsa('a[href],button,input,select,textarea,[role=button],[role=link],[role=slider]', el);
    return qsa('svg,canvas', el).some(function (fig) {
      if (fig.parentElement && fig.parentElement.closest('svg')) return false;
      var r = fig.getBoundingClientRect();
      var w = Math.max(0, Math.min(rect.right, r.right) - Math.max(rect.left, r.left));
      var h = Math.max(0, Math.min(rect.bottom, r.bottom) - Math.max(rect.top, r.top));
      if (w * h < area * 0.4) return false;
      var caption = total - (fig.textContent || '').replace(/\s+/g, '').length;
      return caption > 0 && caption <= 140 && controls.every(function (c) { return fig.contains(c); });
    });
  }
  // A media player: audio/video plus a seek control, or a visible player with controls, holding
  // no more than a caption of its own text.
  function regionMediaPlayer(el) {
    var media = qsa('audio,video', el);
    if (!media.length) return false;
    var shown = media.some(function (m) {
      var r = m.getBoundingClientRect();
      return m.hasAttribute('controls') && r.width > 0 && r.height > 0;
    });
    var seek = !!el.querySelector('[role=slider],progress,input[type=range]');
    if (!shown && !seek) return false;
    var controlText = qsa('button,[role=button],[role=slider],progress,input', el).reduce(function (n, c) {
      return n + (c.textContent || '').trim().length;
    }, 0);
    return (el.textContent || '').trim().length - controlText <= 140;
  }
  // A row of three or more links/buttons on one line (a tab strip, a segmented control), or a
  // box inside a horizontal scroller.
  function regionControlStrip(ctx, el) {
    var p = el.parentElement;
    if (p) {
      var pcs = getComputedStyle(p);
      if (/(auto|scroll)/.test(pcs.overflowX) && p.scrollWidth > p.clientWidth + 1) return true;
    }
    var kids = Array.prototype.slice.call(el.children);
    if (kids.length < 3) return false;
    var rects = [];
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      var role = (c.getAttribute('role') || '').trim().toLowerCase();
      var r = c.getBoundingClientRect();
      if (!(/^(a|button)$/i.test(c.tagName) || /^(link|button|tab)$/.test(role))) return false;
      if (r.height > 64 || r.width <= 0 || r.height <= 0 || regionCardLike(ctx, c)) return false;
      rects.push(r);
    }
    var first = rects[0];
    return rects.every(function (r) {
      return Math.min(r.bottom, first.bottom) - Math.max(r.top, first.top) > Math.min(r.height, first.height) * 0.5;
    });
  }
  function regionIsDialog(el) {
    return el.tagName === 'DIALOG' || /^(dialog|alertdialog)$/.test((el.getAttribute('role') || '').trim()) ||
      el.getAttribute('aria-modal') === 'true';
  }
  // The dialog itself, or the first card inside one (a modal's panel inside its overlay).
  function regionDialogCard(ctx, outer) {
    if (regionIsDialog(outer)) return true;
    for (var a = outer.parentElement; a && a !== document.body; a = a.parentElement) {
      if (regionIsDialog(a)) return true;
      if (regionCardLike(ctx, a)) return false;
    }
    return false;
  }
  function regionPopupRole(el) {
    return (el.getAttribute('role') || '').toLowerCase().split(/\s+/).some(function (t) {
      return /^(menu|listbox|tablist|radiogroup|toolbar)$/.test(t);
    });
  }

  function ruleNestedCards(ctx) {
    var flagged = [];
    ctx.elements.forEach(function (el) {
      if (!regionCardLike(ctx, el)) return;
      if (!isVisible(el) || isExempt(el) || regionExempt(el, 'card')) return;
      var cs = getComputedStyle(el);
      if (cs.position === 'absolute' || cs.position === 'fixed') return;
      if (cs.display === 'inline' || cs.display === 'contents') return;
      if (REGION_POPUP_CLASS.test(el.getAttribute('class') || '') || el.hasAttribute('popover') || regionPopupRole(el)) return;
      if ((el.textContent || '').trim().length < 10) return;
      var rect = el.getBoundingClientRect();
      if (rect.width < 50 || rect.height < 30) return;
      // Fill-only boxes (a tinted stat tile, a chat bubble) are not inner cards.
      if (!regionShowsEdge(el) || regionLabelBox(el, rect) || regionFieldBox(el) || regionMediaFrame(el, rect)) return;
      if (regionFigureBox(el, rect)) return;
      for (var p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (!regionCardLike(ctx, p) || regionPageFrame(p)) continue;
        if (isVisible(p) && !regionCardPart(el, p) && !regionControlStrip(ctx, el) && !regionDialogCard(ctx, p) &&
            !regionOutputBlock(el, p) && !regionMediaPlayer(el)) {
          flagged.push({ el: el, outer: p });
        }
        break;
      }
    });
    flagged.forEach(function (hit) {
      if (flagged.some(function (o) { return o !== hit && hit.el.contains(o.el); })) return;
      var ics = getComputedStyle(hit.el);
      var edge = regionShadowLayers(ics.boxShadow).some(regionCasts) ? 'shadow' : 'border';
      ctx.findings.push(mk('nestedCards', 'Polish', 'auto-measured', cssPath(hit.el),
        'Card inside a card: this box draws its own ' + edge + ' inside a card that already frames it, so one group reads as two nested containers.',
        { outer: cssPath(hit.outer), innerEdge: edge, innerRadius: ics.borderTopLeftRadius, outerRadius: getComputedStyle(hit.outer).borderTopLeftRadius },
        { framesPerGroup: 1 }, rectOf(hit.el),
        'Drop the inner border/shadow and separate the group with spacing, a heading or a thin divider, or remove the outer card so only one frame remains.'));
    });
  }

  function regionTransformed(el) {
    var t = getComputedStyle(el).transform;
    return !!t && t !== 'none' && !/^matrix\(1,\s*0,\s*0,\s*1,/.test(t);
  }
  // Per-corner circular radii in px with the CSS overlap scale applied; null for elliptical or
  // non-square percentage corners and for a box with no rounding.
  function regionCornerRadii(el, rect) {
    var raw = regionRadii(getComputedStyle(el));
    var minDim = Math.min(rect.width, rect.height);
    var out = [];
    for (var i = 0; i < 4; i++) {
      var parts = String(raw[i]).trim().split(/\s+/);
      if (parts.length > 1 && parts[0] !== parts[1]) return null;
      var v = parts[0];
      if (/%$/.test(v)) {
        if (Math.abs(rect.width - rect.height) > 1) return null;
        out.push(parseFloat(v) / 100 * minDim);
      } else out.push(parseFloat(v) || 0);
    }
    if (!out.some(function (r) { return r > 0; })) return null;
    var f = 1;
    [[out[0] + out[1], rect.width], [out[3] + out[2], rect.width], [out[0] + out[3], rect.height], [out[1] + out[2], rect.height]]
      .forEach(function (p) { if (p[0] > p[1] && p[0] > 0) f = Math.min(f, p[1] / p[0]); });
    return out.map(function (r) { return r * f; });
  }
  // Whether a box shows where its corners are: an edge (two or more drawn border sides, a
  // framing shadow, a background image, replaced media) or a fill that differs from `backdrop`.
  function regionBoundary(el, backdrop) {
    var cs = getComputedStyle(el);
    var bgImage = !!cs.backgroundImage && cs.backgroundImage !== 'none';
    var shadow = regionShadowLayers(cs.boxShadow).some(function (l) {
      return l.alpha > 0.04 && !!(l.x || l.y || l.blur > 0 || l.spread) && (!l.inset || l.blur >= 1 || Math.abs(l.spread) >= 0.5);
    });
    var sides = 0;
    REGION_SIDES.forEach(function (side) {
      if (regionPx(cs, 'border' + side + 'Width') < 0.5) return;
      var st = cs['border' + side + 'Style'];
      if (!st || st === 'none' || st === 'hidden') return;
      var c = parseColor(cs['border' + side + 'Color']);
      if (!c || c[3] <= 0.04) return;
      if (backdrop && rgbDistance(composite(c, backdrop), backdrop) <= 20) return;
      sides++;
    });
    var bg = parseColor(cs.backgroundColor);
    if (bg && bg[3] <= 0.04) bg = null;
    if (bg && backdrop && rgbDistance(composite(bg, backdrop), backdrop) <= 16) bg = null;
    var edge = /^(img|video|canvas|picture)$/i.test(el.tagName) || bgImage || shadow || sides >= 2;
    return { visible: edge || !!bg, bgImage: bgImage };
  }

  function ruleNestedRadiusMismatch(ctx) {
    var SQRT2 = Math.SQRT2;
    var byParent = new Map();
    var hits = [];
    ctx.elements.forEach(function (el) {
      if (el.namespaceURI === 'http://www.w3.org/2000/svg') return;
      var rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 24 || rect.width > 1280) return;
      if (!isVisible(el) || isExempt(el) || regionExempt(el, 'radius')) return;
      var childRadii = regionCornerRadii(el, rect);
      if (!childRadii) return;
      var childMax = Math.max.apply(null, childRadii);
      var childMin = Math.min(rect.width, rect.height);
      if (childMax < 6 || childMax >= childMin * 0.45) return;
      if (regionTransformed(el) || !regionBoundary(el, null).visible) return;
      var parent = el.parentElement;
      for (var depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
        if (parent === document.body || parent === document.documentElement) break;
        if (regionTransformed(parent)) break;
        if (!isVisible(parent)) continue;
        var pr = parent.getBoundingClientRect();
        if (pr.width < rect.width + 6 || pr.height < rect.height + 6 ||
            rect.left < pr.left - 0.5 || rect.top < pr.top - 0.5 || rect.right > pr.right + 0.5 || rect.bottom > pr.bottom + 0.5) continue;
        var backdrop = parent.parentElement ? effectiveBg(parent.parentElement).rgb : [255, 255, 255];
        var pb = regionBoundary(parent, backdrop);
        if (!pb.visible) continue;
        var parentRadii = regionCornerRadii(parent, pr);
        if (!parentRadii) break;
        var parentMax = Math.max.apply(null, parentRadii);
        if (parentMax < 8 || parentMax >= Math.min(pr.width, pr.height) * 0.45) break;
        var childBackdrop = null;
        if (!pb.bgImage) {
          var pfill = parseColor(getComputedStyle(parent).backgroundColor);
          childBackdrop = pfill && pfill[3] > 0.04 ? (pfill[3] >= 0.999 ? pfill.slice(0, 3) : composite(pfill, backdrop)) : backdrop;
        }
        if (!regionBoundary(el, childBackdrop).visible) break;

        var dxl = rect.left - pr.left, dxr = pr.right - rect.right, dyt = rect.top - pr.top, dyb = pr.bottom - rect.bottom;
        var fullW = dxl >= 3 && dxr >= 3 && Math.abs(dxl - dxr) <= 2.5 && rect.width >= 80;
        var fullH = dyt >= 3 && dyb >= 3 && Math.abs(dyt - dyb) <= 2.5 && rect.height >= 80 && rect.width >= 80;
        var corners = [
          [parentRadii[0], childRadii[0], dxl, dyt], [parentRadii[1], childRadii[1], dxr, dyt],
          [parentRadii[2], childRadii[2], dxr, dyb], [parentRadii[3], childRadii[3], dxl, dyb]
        ];
        var clashing = 0, worst = null;
        corners.forEach(function (c) {
          var outerR = c[0], innerR = c[1], dx = c[2], dy = c[3];
          if (outerR < 8 || innerR < 6 || dx < 3 || dy < 3) return;
          var inset = Math.min(dx, dy), maxGap = Math.max(dx, dy);
          if (maxGap - inset > 2.5 || maxGap / inset > 1.35) return;
          if (inset < 4 || inset > 24) return;
          var expected = Math.max(0, outerR - inset);
          var excess = innerR - expected;
          var diag = SQRT2 + ((innerR - outerR) / inset) * (SQRT2 - 1);
          var nearPill = childMin <= 48 && innerR >= childMin * 0.35;
          var arcClash = inset <= outerR - 2 &&
            ((innerR >= outerR - 0.5 && excess >= 3) || (!nearPill && diag >= 1.28 && excess >= 4));
          var spanEqual = (fullW || fullH) && inset <= outerR + 3.5 && innerR >= outerR - 0.5 && excess >= 4;
          if (!arcClash && !spanEqual) return;
          clashing++;
          if (!worst || diag > worst.diag) worst = { outerR: outerR, innerR: innerR, inset: inset, expected: expected, excess: excess, diag: diag };
        });
        if (clashing >= 2 && worst) {
          var entry = { child: el, parent: parent, worst: worst, clashing: clashing, extra: 0 };
          if (byParent.has(parent)) {
            var prev = hits[byParent.get(parent)];
            prev.extra++;
            if (worst.diag > prev.worst.diag) { prev.child = el; prev.worst = worst; prev.clashing = clashing; }
          } else {
            byParent.set(parent, hits.length);
            hits.push(entry);
          }
        }
        break;
      }
    });
    hits.forEach(function (h) {
      var w = h.worst;
      var exp = Math.round(w.expected * 10) / 10;
      ctx.findings.push(mk('nestedRadiusMismatch', 'Polish', 'auto-measured', cssPath(h.child),
        'Inner corner radius ' + round2(w.innerR) + 'px sits ' + round2(w.inset) + 'px inside an outer radius of ' + round2(w.outerR) +
        'px: the gap between the two curves bulges at the corners instead of staying even.',
        { parent: cssPath(h.parent), outerRadius: round2(w.outerR), innerRadius: round2(w.innerR), insetPx: round2(w.inset),
          expectedRadius: exp, excessPx: round2(w.excess), diagonalRatio: round2(w.diag), clashingCorners: h.clashing, otherChildren: h.extra },
        { innerRadius: 'outer radius - inset', excessPx: '< 3' }, rectOf(h.child),
        'Set the inner radius to ' + exp + 'px (outer ' + round2(w.outerR) + 'px - inset ' + round2(w.inset) + 'px)' +
          (exp < 2 ? ', i.e. square inner corners, or widen the inset.' : '.')));
    });
  }

  // ---- heading rhythm helpers ----
  function regionFlow(el) {
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.05) return false;
    if (/^(absolute|fixed|sticky)$/.test(cs.position)) return false;
    var r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1;
  }
  function regionIsContents(el) { return getComputedStyle(el).display === 'contents'; }
  function regionOverlapX(a, b) { return Math.min(a.right, b.right) - Math.max(a.left, b.left) >= 8; }
  function regionShadowPaints(cs) { return regionShadowLayers(cs.boxShadow).some(regionCasts); }
  // A background image that bands the whole box (tiled on both axes, sized to cover, or a
  // gradient at the box's own size); an icon placed once beside a heading does not.
  function regionImageBand(cs) {
    if (!cs.backgroundImage || cs.backgroundImage === 'none') return false;
    if (/text/.test(cs.backgroundClip || '') || /text/.test(cs.webkitBackgroundClip || '')) return false;
    var size = String(cs.backgroundSize || 'auto').split(',')[0].trim();
    if (size === 'cover') return true;
    var repeat = String(cs.backgroundRepeat || '').split(',')[0].trim();
    if (/gradient\(/.test(cs.backgroundImage) && /^(auto|auto auto|100% 100%)$/.test(size)) return true;
    return /^(repeat|space|round)( (repeat|space|round))?$/.test(repeat);
  }
  // A box that paints an edge on `side`: a fill, a background band, a border there or a shadow.
  function regionPaintsEdge(el, side) {
    if (regionIsContents(el)) return false;
    var cs = getComputedStyle(el);
    var bg = parseColor(cs.backgroundColor);
    if (bg && bg[3] > 0.05) return true;
    if (regionImageBand(cs)) return true;
    if (regionPx(cs, 'border' + side + 'Width') > 0) return true;
    return regionShadowPaints(cs);
  }
  function regionBandDiffers(el) {
    var bg = parseColor(getComputedStyle(el).backgroundColor);
    if (!bg || bg[3] <= 0.05) return false;
    var back = el.parentElement ? effectiveBg(el.parentElement).rgb : [255, 255, 255];
    return regionMaxDelta(composite(bg, back), back) > 3;
  }
  function regionDrawsBottomEdge(el) {
    if (regionIsContents(el)) return false;
    var cs = getComputedStyle(el);
    return regionPx(cs, 'borderBottomWidth') > 0 || regionShadowPaints(cs) || regionBandDiffers(el);
  }
  function regionDrawsTopEdge(el) {
    if (regionIsContents(el)) return false;
    var cs = getComputedStyle(el);
    if (regionPx(cs, 'borderTopWidth') > 0 || regionImageBand(cs)) return true;
    return regionShadowPaints(cs) || regionBandDiffers(el);
  }
  // What makes an empty box more than space: a fill that shows against its band, an image band,
  // a top or bottom rule, or a shadow.
  function regionSpacerPaints(el) {
    var cs = getComputedStyle(el);
    var bg = parseColor(cs.backgroundColor);
    if (bg && bg[3] > 0.05) {
      if (bg[3] < 1 || regionBandDiffers(el)) return true;
      // Over an image or gradient band, a solid fill covers it and shows as a strip.
      for (var a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        var acs = getComputedStyle(a);
        if (regionImageBand(acs)) return true;
        var abg = parseColor(acs.backgroundColor);
        if (abg && abg[3] > 0.05) break;
      }
    }
    if (regionImageBand(cs)) return true;
    if (regionPx(cs, 'borderTopWidth') > 0 || regionPx(cs, 'borderBottomWidth') > 0) return true;
    return regionShadowPaints(cs);
  }
  // An empty box that only adds space: no words, no media or control, nothing that shows.
  function regionSpacer(el) {
    if (/^(hr|img|svg|video|canvas|picture|iframe|input|textarea|select|button|meter|progress)$/i.test(el.tagName)) return false;
    if ((el.textContent || '').trim()) return false;
    if (el.querySelector('img,svg,video,canvas,picture,iframe,input,textarea,select,button,meter,progress,hr')) return false;
    if (regionSpacerPaints(el)) return false;
    return !qsa('*', el).slice(0, 20).some(regionSpacerPaints);
  }
  function regionHasWords(el) {
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 3 && n.textContent.trim()) return true;
    return false;
  }
  function regionFontSize(el) { return parseFloat(getComputedStyle(el).fontSize) || 16; }
  function regionRendered(el) {
    return Array.prototype.filter.call(el.children, function (k) {
      var cs = getComputedStyle(k);
      if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') return false;
      var r = k.getBoundingClientRect();
      return r.width >= 1 && r.height >= 1;
    });
  }
  function regionLowestChild(el) {
    var best = null;
    regionRendered(el).forEach(function (k) {
      if (regionSpacer(k)) return;
      if (!best || k.getBoundingClientRect().bottom > best.getBoundingClientRect().bottom) best = k;
    });
    return best;
  }
  // Where the block's content ends: a block that paints no bottom edge lends its bottom padding
  // to the gap below it.
  function regionContentBottom(el) {
    var cur = el;
    var bottom = null;
    for (var i = 0; i < 8 && bottom == null; i++) {
      var r = cur.getBoundingClientRect();
      if (regionPaintsEdge(cur, 'Bottom') || REGION_MEDIA.test(cur.tagName.toLowerCase())) { bottom = r.bottom; break; }
      var low = regionLowestChild(cur);
      if (!low) { bottom = r.bottom - Math.max(0, regionPx(getComputedStyle(cur), 'paddingBottom')); break; }
      cur = low;
    }
    if (bottom == null) bottom = cur.getBoundingClientRect().bottom;
    return Math.min(bottom, el.getBoundingClientRect().bottom);
  }
  function regionPrevBox(n) {
    for (var s = n.previousElementSibling; s; s = s.previousElementSibling) {
      if (regionIsContents(s)) {
        var kids = Array.prototype.slice.call(s.children).reverse();
        for (var i = 0; i < kids.length; i++) {
          var kr = kids[i].getBoundingClientRect();
          if (kr.width >= 1 && kr.height >= 1) return kids[i];
        }
      } else {
        var r = s.getBoundingClientRect();
        if (getComputedStyle(s).display !== 'none' && r.width >= 1 && r.height >= 1) return s;
      }
    }
    return null;
  }
  function regionFlowBox(s, rect, fromEnd, pick) {
    if (regionIsContents(s)) {
      var kids = Array.prototype.slice.call(s.children);
      if (fromEnd) kids.reverse();
      for (var i = 0; i < kids.length; i++) {
        var b = regionFlowBox(kids[i], rect, fromEnd, pick);
        if (b && !regionSpacer(b)) return b;
      }
      return null;
    }
    if (!regionFlow(s)) return null;
    var sr = s.getBoundingClientRect();
    return pick(sr) && regionOverlapX(sr, rect) ? s : null;
  }
  // One of a run of like boxes (accordion rows, list items, a card grid): its fill marks the card.
  function regionRepeats(el, h) {
    var cls = el.getAttribute('class') || '';
    var hTag = h.tagName;
    function laysOut(s) {
      var cs = getComputedStyle(s), r = s.getBoundingClientRect();
      return cs.display !== 'none' && cs.position !== 'absolute' && cs.position !== 'fixed' && r.width >= 1 && r.height >= 1 && !regionSpacer(s);
    }
    function alike(s) {
      return s.tagName === el.tagName && (s.getAttribute('class') || '') === cls && !!s.querySelector(hTag.toLowerCase());
    }
    var s;
    for (s = el.previousElementSibling; s; s = s.previousElementSibling) if (laysOut(s)) { if (alike(s)) return true; break; }
    for (s = el.nextElementSibling; s; s = s.nextElementSibling) if (laysOut(s)) return alike(s);
    return false;
  }
  // A short one-line label set apart from its group by colour, italics or a lighter weight.
  function regionSetApart(line, h, words) {
    var container = line.parentElement;
    if (!container || (line.textContent || '').trim().replace(/\s+/g, ' ').length > 40) return false;
    if (renderedTextLines(words) !== 1) return false;
    var ws = getComputedStyle(words), cs = getComputedStyle(container), hs = getComputedStyle(h);
    function differ(a, b) {
      var ca = parseColor(a.color), cb = parseColor(b.color);
      return !!ca && !!cb && (regionMaxDelta(ca, cb) >= 32 || Math.abs(ca[3] - cb[3]) >= 0.25);
    }
    if (differ(ws, cs) && differ(ws, hs)) return true;
    function italic(s) { return /^(italic|oblique)/.test(s.fontStyle); }
    if (italic(ws) && !italic(cs) && !italic(hs)) return true;
    var weight = parseFloat(ws.fontWeight), around = parseFloat(cs.fontWeight);
    return isFinite(weight) && isFinite(around) && weight <= around - 300;
  }
  function regionEyebrow(line, h, headingSize, textSize, opens) {
    var els = [line].concat(qsa('*', line)).slice(0, 40);
    for (var i = 0; i < els.length; i++) {
      var e = els[i];
      if (!regionHasWords(e)) continue;
      var cs = getComputedStyle(e);
      var size = parseFloat(cs.fontSize) || 16;
      if (size > headingSize) continue;
      if (size < textSize * 0.92 || cs.textTransform === 'uppercase') return true;
      var tracking = parseFloat(cs.letterSpacing);
      if (isFinite(tracking) && tracking >= 0.5) return true;
      var cased = (e.textContent || '').replace(/[^A-Za-z]/g, '');
      if (cased.length >= 3 && cased === cased.toUpperCase()) return true;
      if (opens && regionSetApart(line, h, e)) return true;
    }
    return false;
  }
  // Fold an eyebrow, kicker or subtitle above the heading into its cluster.
  function regionClusterTop(h, rect, textSize, below) {
    var topEl = h, top = rect.top, cursor = h, folded = 0, guard = 0;
    var hSize = regionFontSize(h);
    while (folded < 3 && guard++ < 16) {
      var sib = regionPrevBox(cursor);
      if (!sib) {
        var p = cursor.parentElement;
        if (!p || p === document.body) break;
        var starts = regionIsContents(p) || (Math.abs(p.getBoundingClientRect().top - top) <= 1 && !regionPaintsEdge(p, 'Top'));
        if (!starts) break;
        cursor = p;
        continue;
      }
      if (regionSpacer(sib)) { cursor = sib; continue; }
      if (!regionFlow(sib)) break;
      var sr = sib.getBoundingClientRect();
      if (!regionOverlapX(sr, rect)) break;
      var gap = top - sr.bottom;
      if (gap < 0 || sr.height > 60) break;
      var opens = !regionPrevBox(sib);
      var wide = gap >= 28;
      if (wide && !(opens && gap < below && gap <= 64)) break;
      var t = (sib.textContent || '').trim();
      if (!t || /^H[1-6]$/.test(sib.tagName) || t.length > 80) break;
      var subtitle = !wide && opens && gap <= 2 && regionFontSize(sib) <= hSize && renderedTextLines(sib) === 1;
      if (!subtitle && !regionEyebrow(sib, h, hSize, textSize, opens)) break;
      topEl = sib; top = sr.top; cursor = sib; folded++;
    }
    return { el: topEl, top: top };
  }
  // How many sibling blocks to weigh when looking for the nearest one above or below. In block
  // flow the first one met in source order is the nearest; only a flex or grid parent can lay
  // siblings out in another order (`order`, reversed direction, placement), so a few more are
  // compared there. Scanning every sibling made the rule quadratic on long documents.
  function regionSiblingBudget(node) {
    var p = node.parentElement;
    while (p && regionIsContents(p)) p = p.parentElement;
    var display = p ? getComputedStyle(p).display : '';
    return /(flex|grid)/.test(display) ? 6 : 1;
  }
  function regionEdgeAbove(h, startEl, top, rect) {
    var inset = regionPaintsEdge(startEl, 'Top') ? 0 : Math.max(0, regionPx(getComputedStyle(startEl), 'paddingTop'));
    var pick = function (sr) { return sr.bottom <= top + 2; };
    for (var node = startEl; node && node !== document.body;) {
      var nearest = null;
      var budget = regionSiblingBudget(node);
      for (var s = node.previousElementSibling; s && budget > 0; s = s.previousElementSibling) {
        var b = regionFlowBox(s, rect, true, pick);
        if (!b || regionSpacer(b)) continue;
        budget--;
        var bottom = regionContentBottom(b);
        if (!nearest || bottom > nearest.bottom) nearest = { bottom: bottom, el: b };
      }
      if (nearest) return { bottom: nearest.bottom - inset, el: nearest.el };
      var p = node.parentElement;
      if (!p || p === document.body) return null;
      if (regionDrawsTopEdge(p) || (regionPaintsEdge(p, 'Top') && regionRepeats(p, h))) return null;
      node = p;
    }
    return null;
  }
  function regionEdgeBelow(h, rect) {
    var pick = function (sr) { return sr.top >= rect.bottom - 2; };
    for (var node = h; node && node !== document.body;) {
      var nearest = null;
      var budget = regionSiblingBudget(node);
      for (var s = node.nextElementSibling; s && budget > 0; s = s.nextElementSibling) {
        var b = regionFlowBox(s, rect, false, pick);
        if (!b || regionSpacer(b)) continue;
        budget--;
        var t = b.getBoundingClientRect().top;
        if (!nearest || t < nearest.top) nearest = { top: t, el: b };
      }
      if (nearest) {
        if (node !== h && nearest.el.matches('footer,aside,nav,[role=contentinfo],[role=complementary],[role=navigation]')) return null;
        return nearest;
      }
      var p = node.parentElement;
      if (!p) return null;
      if (p !== document.body && !regionIsContents(p) && (regionDrawsBottomEdge(p) || regionRepeats(p, h))) return null;
      if (p.matches('main,[role=main]')) return null;
      node = p;
    }
    return null;
  }
  // The block above separates itself: a rule, a picture forming its bottom edge, a full-width
  // bottom border outside a frame, or a heading stacked above.
  function regionBlockSeparates(el) {
    var er = el.getBoundingClientRect();
    if (el.tagName === 'HR' || er.height <= 4) return true;
    if (!(el.textContent || '').trim() && el.querySelector('img,picture,video,canvas,svg,iframe')) return true;
    var cur = el, framed = false;
    for (var i = 0; i < 8 && cur; i++) {
      var cs = getComputedStyle(cur), cr = cur.getBoundingClientRect();
      framed = framed || regionPx(cs, 'borderTopWidth') > 0 || regionPx(cs, 'borderLeftWidth') > 0 || regionPx(cs, 'borderRightWidth') > 0;
      if (!framed && regionPx(cs, 'borderBottomWidth') > 0 && cr.width >= er.width * 0.9) return true;
      var tag = cur.tagName.toLowerCase();
      if (REGION_MEDIA.test(tag) && cr.width >= er.width * 0.5) return true;
      if (/^h[1-6]$/.test(tag) || cur.getAttribute('role') === 'heading') return true;
      var kids = regionRendered(cur).reverse();
      cur = null;
      for (var k = 0; k < kids.length; k++) {
        if (kids[k].getBoundingClientRect().bottom >= er.bottom - 2) { cur = kids[k]; break; }
      }
    }
    return false;
  }
  function regionClosingText(block) {
    var cur = block;
    for (var i = 0; i < 12 && cur; i++) {
      if (REGION_MEDIA.test(cur.tagName.toLowerCase()) || regionDrawsBottomEdge(cur)) return null;
      if (regionHasWords(cur)) return cur;
      cur = regionLowestChild(cur);
    }
    return null;
  }
  // Running prose: ≥80 characters on ≥2 lines, body-size text, at least half the heading's width.
  function regionEndsInProse(block, h, textSize) {
    var t = regionClosingText(block);
    if (!t || /^H[1-6]$/.test(t.tagName) || t.getAttribute('role') === 'heading') return false;
    var size = regionFontSize(t);
    if (size >= regionFontSize(h) || size > textSize * 1.25) return false;
    if ((t.textContent || '').trim().replace(/\s+/g, ' ').length < 80) return false;
    if (t.getBoundingClientRect().width < h.getBoundingClientRect().width * 0.5) return false;
    return renderedTextLines(t) >= 2;
  }
  function regionHeadingLevelOk(h) {
    if (h.getAttribute('role') === 'heading') {
      var level = parseInt(h.getAttribute('aria-level'), 10);
      if (isNaN(level)) level = /^H[1-6]$/.test(h.tagName) ? +h.tagName.charAt(1) : 2;
      return level >= 2 && level <= 4;
    }
    return /^H[2-4]$/.test(h.tagName);
  }

  function ruleHeadingRhythm(ctx) {
    var bodySize = regionFontSize(document.body);
    var cands = [];
    qsa('h2,h3,h4,[role=heading]').forEach(function (h) {
      if (!regionHeadingLevelOk(h)) return;
      if (!regionFlow(h) || isExempt(h) || regionExempt(h, 'heading')) return;
      if (h.closest('blockquote,q')) return;
      if (getComputedStyle(h).display === 'inline') return;
      var text = (h.textContent || '').trim().replace(/\s+/g, ' ');
      if (text.length < 3) return;
      if (regionPaintsEdge(h, 'Top')) return;
      var rect = h.getBoundingClientRect();
      var below = regionEdgeBelow(h, rect);
      if (!below) return;
      var belowGap = below.top - rect.bottom;
      var textSize = Math.max(bodySize, regionFontSize(below.el));
      var cluster = regionClusterTop(h, rect, textSize, belowGap);
      var above = regionEdgeAbove(h, cluster.el, cluster.top, rect);
      if (!above) return;
      for (var c = h.parentElement; c && c !== document.body; c = c.parentElement) {
        if (regionCardLike(ctx, c) && c.getBoundingClientRect().height < 200) return;
      }
      var aboveGap = Math.max(0, cluster.top - above.bottom);
      belowGap = Math.max(0, belowGap);
      if (belowGap < 6 || belowGap > 160) return;
      var crowded = aboveGap < belowGap * 0.75 && belowGap - aboveGap >= 12;
      var even = !crowded && aboveGap <= belowGap + 0.5 && regionEndsInProse(above.el, h, textSize);
      if ((crowded || even) && !regionBlockSeparates(above.el)) {
        cands.push({ el: h, text: text.slice(0, 60), above: aboveGap, below: belowGap, kind: crowded ? 'crowded' : 'even under prose', prev: above.el });
      }
    });
    if (cands.length < 2) return;
    cands.forEach(function (c) {
      var target = Math.round(Math.max(c.below * 1.5, c.below + 12));
      ctx.findings.push(mk('headingRhythm', 'Polish', 'auto-measured', cssPath(c.el),
        'Heading "' + c.text + '" has ' + Math.round(c.above) + 'px above and ' + Math.round(c.below) +
          'px below: it reads as bound to the block above instead of the section it opens (' + cands.length + ' headings on this page).',
        { abovePx: Math.round(c.above), belowPx: Math.round(c.below), pattern: c.kind, blockAbove: cssPath(c.prev), headingsOnPage: cands.length },
        { abovePx: '>= 0.75 x below and within 12px, more than below under prose' }, rectOf(c.el),
        'Give the heading more space above than below (about ' + target + 'px above for ' + Math.round(c.below) +
          'px below) so it groups with the content it introduces.'));
    });
  }

  // ---- clipped popup ----
  function regionAbsCb(cs) {
    return cs.position !== 'static' || regionFixedCb(cs);
  }
  function regionFixedCb(cs) {
    if (cs.transform && cs.transform !== 'none') return true;
    if (cs.perspective && cs.perspective !== 'none') return true;
    if (cs.filter && cs.filter !== 'none') return true;
    if ((cs.backdropFilter && cs.backdropFilter !== 'none') || (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== 'none')) return true;
    if (cs.contain && /(paint|layout|strict|content)/.test(cs.contain)) return true;
    if (cs.containerType && cs.containerType !== 'normal') return true;
    return !!cs.willChange && /(transform|perspective|filter)/.test(cs.willChange);
  }
  function regionPopupLayer(el) {
    try { if (el.matches(':modal') || el.matches(':popover-open')) return false; } catch (e) { /* older engines */ }
    if (el.matches(REGION_POPUP_LAYER)) return true;
    return qsa(REGION_POPUP_LAYER, el).some(function (d) {
      var r = d.getBoundingClientRect();
      return isVisible(d) && r.width >= 1 && r.height >= 1;
    });
  }
  function regionDecorative(el) {
    if (el.closest('[aria-hidden=true]')) return true;
    var role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'none' || role === 'presentation') return true;
    if (!REGION_DECOR_WORDS.test(regionIdent(el))) return false;
    return !(el.textContent || '').trim() && !el.querySelector('a[href],button,input,select,textarea,[role=button],[role=menuitem],[role=option]');
  }
  function regionPageShell(el) {
    var r = el.getBoundingClientRect();
    var vw = Math.min(root.innerWidth, document.documentElement.clientWidth || root.innerWidth);
    var page = document.documentElement.getBoundingClientRect();
    return r.left <= 1 && r.width >= vw * 0.98 && r.top - page.top <= 1 && page.height > 0 && r.height >= page.height * 0.98;
  }
  function regionIntentionalViewport(el) {
    if (/(carousel|slide)/i.test(el.getAttribute('aria-roledescription') || '')) return true;
    if (REGION_VIEWPORT_WORDS.test(regionIdent(el))) return true;
    return Array.prototype.some.call(el.children, function (c) { return REGION_VIEWPORT_WORDS.test(regionIdent(c)); });
  }

  function ruleClippedPopup(ctx) {
    var reported = [];
    ctx.elements.forEach(function (child) {
      var cs = getComputedStyle(child);
      if (cs.position !== 'absolute' && cs.position !== 'fixed') return;
      if (!regionPopupLayer(child)) return;
      if (!isVisible(child) || isExempt(child) || regionExempt(child, 'clip')) return;
      if (regionDecorative(child) || REGION_VIEWPORT_WORDS.test(regionIdent(child))) return;
      if (reported.some(function (r) { return r.contains(child) || child.contains(r); })) return;
      var r = child.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      var fixed = cs.position === 'fixed';
      var contained = false;
      for (var a = child.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        var acs = getComputedStyle(a);
        // Overflow clips a positioned box only when the box's containing block sits at or inside the
        // clipping element: a fixed layer under no transform/filter/contain ancestor escapes every clip.
        if (!contained) contained = fixed ? regionFixedCb(acs) : regionAbsCb(acs);
        if (!contained) continue;
        if (acs.display === 'contents') continue;
        // A scroller between owns the layer: what it cuts is reachable by scrolling.
        if (/(auto|scroll)/.test(acs.overflowX) || /(auto|scroll)/.test(acs.overflowY)) return;
        var clipX = /^(hidden|clip)$/.test(acs.overflowX), clipY = /^(hidden|clip)$/.test(acs.overflowY);
        if (!clipX && !clipY) continue;
        var ar = a.getBoundingClientRect();
        if (ar.width <= 0 || ar.height <= 0) continue;
        // A page-level clip is the viewport edge, which popupExceedsViewport measures.
        if (a === document.body || regionPageShell(a)) return;
        if (!isVisible(a) || regionIntentionalViewport(a)) return;
        var left = ar.left + a.clientLeft, top = ar.top + a.clientTop;
        var right = left + a.clientWidth, bottom = top + a.clientHeight;
        var over = { top: clipY ? top - r.top : 0, right: clipX ? r.right - right : 0, bottom: clipY ? r.bottom - bottom : 0, left: clipX ? left - r.left : 0 };
        var side = Object.keys(over).reduce(function (best, k) { return over[k] > over[best] ? k : best; }, 'top');
        if (over[side] <= 1) continue;
        reported.push(child);
        var role = child.getAttribute('role') || (child.tagName === 'DIALOG' ? 'dialog' : child.hasAttribute('popover') ? 'popover' : 'popup');
        var px = Math.round(over[side]);
        ctx.findings.push(mk('clippedPopup', 'Risk', 'auto-measured', cssPath(child),
          'Popup (' + role + ') extends ' + px + 'px past the ' + side + ' edge of a container with overflow ' +
            (clipX && clipY ? acs.overflowX : (clipX ? 'x ' + acs.overflowX : 'y ' + acs.overflowY)) + ', which cuts it off there.',
          { overshootPx: px, side: side, container: cssPath(a), overflowX: acs.overflowX, overflowY: acs.overflowY,
            popupRect: rectOf(child), clipBox: { x: Math.round(left), y: Math.round(top), w: Math.round(right - left), h: Math.round(bottom - top) } },
          { overshootPx: 1 }, rectOf(child),
          'Render the popup outside the clipping container (top layer via popover/dialog, or a body-level portal positioned to its trigger), or drop overflow hidden/clip from the container.'));
        return;
      }
    });
  }
  // ------------------------- edge alignment (unit E) -------------------------
  // Ported from Impeccable's `align` instrument (Apache-2.0; see ../NOTICE.md). Impeccable reads
  // glyph ink; this port reads boxes: a text block by its first rendered line, media, painted
  // boxes and form controls by their border box. Precision over recall: a pair that lines up
  // under any reading passes, and a 1-vs-1 pair needs a clearly visible offset.
  var EDGE = {
    min: 1, max: 4, soloMin: 3.5, clusterMax: 16, sameLine: 0.5, baselineMin: 1.2,
    centreMin: 0.75, reach: 240, structuralW: 120, structuralH: 36, iconMax: 32
  };
  var EDGE_NAMES = { left: 'left edge', right: 'right edge', top: 'top edge', bottom: 'bottom edge', baseline: 'baseline' };

  function ruleEdgeNearMiss(ctx) {
    var atoms = edgeAtoms(ctx);
    var groups = new Map();
    atoms.forEach(function (a) {
      if (!groups.has(a.container)) groups.set(a.container, []);
      groups.get(a.container).push(a);
    });
    var byEl = new Map();
    atoms.forEach(function (a) {
      if (!byEl.has(a.el)) byEl.set(a.el, []);
      byEl.get(a.el).push(a);
    });
    var shared = { byEl: byEl, kids: new Map(), inside: new Map() };
    var best = new Map();
    groups.forEach(function (group) {
      group.sort(function (p, q) { return p.r.t - q.r.t || p.order - q.order; });
      var env = edgeEnv(group, shared);
      for (var i = 0; i < group.length; i++) {
        for (var j = i + 1; j < group.length; j++) {
          // Sorted by top: once b starts below a's column reach, every later b does too.
          if (group[j].r.t > group[i].r.b + 160) break;
          var m = edgePairMiss(group[i], group[j], env);
          if (!m) continue;
          // One finding per element and axis: the best-held anchor, then the smallest move.
          var key = m.mover.order + '|' + m.axis;
          var cur = best.get(key);
          if (!cur || m.support > cur.support || (m.support === cur.support && m.delta < cur.delta)) best.set(key, m);
        }
      }
    });
    Array.from(best.values()).sort(function (p, q) { return p.mover.order - q.mover.order || (p.axis < q.axis ? -1 : 1); })
      .forEach(function (m) { ctx.findings.push(edgeFinding(m)); });
  }

  function edgeAtoms(ctx) {
    var vw = document.documentElement.clientWidth;
    var sx = root.scrollX || 0, sy = root.scrollY || 0;
    var inf = 1e9;
    var noClip = { l: -inf, t: -inf, r: inf, b: inf };
    var bodyInfo = { container: document.body, landmark: null, table: null, li: false, floatRoot: null,
      opacity: 1, plain: true, clip: noClip };
    var infos = new Map();
    function infoOf(el) {
      if (!el || el === document.body || el === document.documentElement) return bodyInfo;
      if (infos.has(el)) return infos.get(el);
      var p = infoOf(el.parentElement);
      var cs = getComputedStyle(el);
      var tag = el.tagName.toLowerCase();
      var r = el.getBoundingClientRect();
      var pos = cs.position;
      var op = parseFloat(cs.opacity);
      var clip = pos === 'fixed' ? noClip : p.clip;
      var clipX = /(hidden|scroll|auto|clip)/.test(cs.overflowX), clipY = /(hidden|scroll|auto|clip)/.test(cs.overflowY);
      if (clipX || clipY) {
        clip = { l: clipX ? Math.max(clip.l, r.left) : clip.l, t: clipY ? Math.max(clip.t, r.top) : clip.t,
          r: clipX ? Math.min(clip.r, r.right) : clip.r, b: clipY ? Math.min(clip.b, r.bottom) : clip.b };
      }
      var out = {
        // The container children share: an element that paints a box a reader sees as one
        // (not a full-bleed band), or a self-contained <button>.
        container: ((edgePaints(cs) || tag === 'button') && r.width < vw - 1) ? el : p.container,
        landmark: /^(aside|footer|header)$/.test(tag) ? el : p.landmark,
        table: tag === 'table' ? el : p.table,
        li: p.li || tag === 'li',
        floatRoot: (pos === 'absolute' || pos === 'fixed') ? el : p.floatRoot,
        opacity: p.opacity * (isNaN(op) ? 1 : op),
        plain: p.plain && edgePlainTransform(cs.transform),
        clip: clip
      };
      infos.set(el, out);
      return out;
    }
    function shown(r, clip) {
      if (r.r + sx <= 1 || r.b + sy <= 1) return false; // tucked off the document (skip links)
      var w = Math.min(r.r, clip.r) - Math.max(r.l, clip.l), h = Math.min(r.b, clip.b) - Math.max(r.t, clip.t);
      return w >= Math.max(0.5 * (r.r - r.l), 1) && h >= Math.max(0.5 * (r.b - r.t), 1);
    }

    var atoms = [];
    ctx.elements.forEach(function (el, index) {
      var tag = el.tagName.toLowerCase();
      if (/^(script|style|noscript|template|br|wbr|option|optgroup|datalist|area|map|source|track)$/.test(tag)) return;
      if (el.ownerSVGElement) return; // shapes inside an <svg>; the <svg> itself is the atom
      if (!isVisible(el) || isExempt(el) || edgeExempt(el)) return;
      var cs = getComputedStyle(el);
      var self = infoOf(el), parent = infoOf(el.parentElement);
      if (cs.position === 'absolute' || cs.position === 'fixed') return; // placed by coordinates, not a line
      if (!self.plain || self.opacity < 0.1) return;
      var br = el.getBoundingClientRect();
      if (br.width < 1 || br.height < 1) return;
      var box = { l: br.left, t: br.top, r: br.right, b: br.bottom, w: br.width, h: br.height };
      var base = { el: el, order: index * 2, landmark: self.landmark, table: self.table, li: self.li,
        floatRoot: self.floatRoot, centred: edgeCentredBox(el, box) };

      if (/^(img|svg|canvas|video)$/.test(tag)) {
        // Icon-sized pictures are skipped: their drawn ink sits inside the box by an unknown inset.
        if (box.w <= EDGE.iconMax && box.h <= EDGE.iconMax) return;
        if (shown(box, parent.clip)) atoms.push(edgeAtom(base, 'media', box, parent.container));
        return;
      }
      if (/^(input|select|textarea)$/.test(tag)) {
        if (tag === 'input' && /^(checkbox|radio|range|color|hidden)$/.test((el.type || '').toLowerCase())) return;
        if (shown(box, parent.clip)) atoms.push(edgeAtom(base, 'surface', box, parent.container));
        return;
      }
      var paints = edgePaints(cs) && br.width < vw - 1;
      var prose = edgeInlinePhrase(el);
      if (paints && !prose && !edgeOnlyLeftBorder(cs) && shown(box, parent.clip)) {
        atoms.push(edgeAtom(base, 'surface', box, parent.container));
      }
      if (prose || !hasOwnText(el)) return;
      var lines = edgeTextLines(el);
      if (!lines.length) return;
      var u = lines.reduce(function (acc, l) {
        return { l: Math.min(acc.l, l.l), t: Math.min(acc.t, l.t), r: Math.max(acc.r, l.r), b: Math.max(acc.b, l.b) };
      }, lines[0]);
      var tr = { l: u.l, t: u.t, r: u.r, b: u.b, w: u.r - u.l, h: u.b - u.t };
      // Text inside its own painted box is compared with that box's other contents only.
      if (!shown(tr, paints ? self.clip : parent.clip)) return;
      var align = cs.textAlign;
      var trimmed = (el.textContent || '').trim();
      var text = base;
      text.order = index * 2 + 1;
      text.centred = base.centred || /center/.test(align);
      var t = edgeAtom(text, 'text', tr, paints ? el : parent.container);
      t.first = lines[0];
      t.lines = lines.length;
      t.align = /right|end/.test(align) ? 'right' : (/center/.test(align) ? 'center' : 'left');
      t.fontSize = parseFloat(cs.fontSize) || 16;
      t.fontFamily = cs.fontFamily;
      t.symbol = trimmed.length === 1 && !/[\p{L}\p{N}]/u.test(trimmed);
      atoms.push(t);
    });
    return atoms;
  }

  function edgeAtom(base, kind, r, container) {
    return { el: base.el, order: base.order, kind: kind, r: r, container: container, landmark: base.landmark,
      table: base.table, li: base.li, floatRoot: base.floatRoot, centred: base.centred };
  }

  // Line boxes of the text an element sets itself (its own text plus inline phrases inside it).
  function edgeTextLines(el) {
    var rects = [];
    (function walk(node) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var c = node.childNodes[i];
        if (c.nodeType === 3) {
          if (!c.textContent.trim()) continue;
          var range = document.createRange();
          range.selectNodeContents(c);
          Array.prototype.forEach.call(range.getClientRects(), function (r) {
            if (r.width >= 1 && r.height >= 1) rects.push(r);
          });
          if (range.detach) range.detach();
        } else if (c.nodeType === 1 && isVisible(c)) {
          var d = getComputedStyle(c).display;
          if (d === 'inline' || d === 'contents') walk(c);
        }
      }
    })(el);
    rects.sort(function (p, q) { return p.top - q.top || p.left - q.left; });
    var lines = [];
    rects.forEach(function (r) {
      var mid = (r.top + r.bottom) / 2;
      var line = null;
      for (var k = 0; k < lines.length; k++) if (mid >= lines[k].t && mid <= lines[k].b) { line = lines[k]; break; }
      if (!line) { lines.push({ l: r.left, t: r.top, r: r.right, b: r.bottom, hMin: r.height, hMax: r.height }); return; }
      line.l = Math.min(line.l, r.left); line.r = Math.max(line.r, r.right);
      line.t = Math.min(line.t, r.top); line.b = Math.max(line.b, r.bottom);
      line.hMin = Math.min(line.hMin, r.height); line.hMax = Math.max(line.hMax, r.height);
    });
    return lines;
  }

  // Per-group lookups built once, so a pair never rescans the whole group: edge values bucketed
  // by half pixel (sorted along the other axis), same-parent siblings sorted by top, and memos.
  function edgeEnv(group, shared) {
    var lines = {};
    var siblings = new Map();
    group.forEach(function (a) {
      var parent = a.el.parentElement;
      if (!siblings.has(parent)) siblings.set(parent, { items: [], span: 0 });
      var s = siblings.get(parent);
      s.items.push(a);
      s.span = Math.max(s.span, a.r.h);
    });
    siblings.forEach(function (s) { s.items.sort(function (p, q) { return p.r.t - q.r.t; }); });
    return {
      shared: shared,
      siblings: siblings,
      pred: new Map(),
      lines: function (edge) {
        if (lines[edge]) return lines[edge];
        var horizontal = edge === 'left' || edge === 'right';
        var buckets = new Map();
        group.forEach(function (o) {
          var rd = edgeReading(o, edge);
          if (!rd) return;
          var key = Math.round(rd.v * 2);
          if (!buckets.has(key)) buckets.set(key, { items: [], span: 0 });
          var bucket = buckets.get(key);
          bucket.items.push(o);
          bucket.span = Math.max(bucket.span, horizontal ? o.r.h : o.r.w);
        });
        buckets.forEach(function (bucket) {
          bucket.items.sort(horizontal ? function (p, q) { return p.r.t - q.r.t; } : function (p, q) { return p.r.l - q.r.l; });
        });
        lines[edge] = buckets;
        return buckets;
      }
    };
  }

  // First index in `items` (sorted by `key`) whose key is at least `min`.
  function edgeLowerBound(items, key, min) {
    var lo = 0, hi = items.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (key(items[mid]) < min) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function edgePairMiss(a, b, env) {
    var rel = edgeRelation(a, b);
    if (!rel) return null;
    var edges;
    if (rel.kind === 'column') edges = ['left', 'right'];
    else if (a.kind === 'text' && b.kind === 'text') edges = ['baseline'];
    else if (a.kind !== 'text' && b.kind !== 'text') edges = ['top', 'bottom'];
    else return null;
    // Intended centring: a centred item whose centre already meets its partner's.
    if (rel.kind === 'column' && (a.centred || b.centred) &&
        Math.abs((a.r.l + a.r.r) / 2 - (b.r.l + b.r.r) / 2) < EDGE.centreMin) return null;
    // Boxes side by side whose centres meet are centred on one line, whatever their heights.
    if (rel.kind === 'row' && a.kind !== 'text' &&
        Math.abs((a.r.t + a.r.b) / 2 - (b.r.t + b.r.b) / 2) < EDGE.centreMin) return null;

    var chosen = null;
    for (var k = 0; k < edges.length; k++) {
      var edge = edges[k];
      var horizontal = edge === 'left' || edge === 'right';
      // A list's indent against the text that leads it is the design.
      if (edge === 'left' && a.li !== b.li) return null;
      if (edge === 'baseline' && !edgeBaselineComparable(a, b, rel.gap)) continue;
      if (edge === 'top' || edge === 'bottom') {
        var hRatio = Math.max(a.r.h, b.r.h) / Math.max(1, Math.min(a.r.h, b.r.h));
        if (hRatio > 2.5 || Math.min(a.r.h, b.r.h) < 32 || (edge === 'bottom' && a.kind !== b.kind)) continue;
      }
      var va = edgeReading(a, edge), vb = edgeReading(b, edge);
      if (!va || !vb) continue;
      var d = Math.abs(va.v - vb.v);
      // The pair already shares a line under this reading: it lines up.
      if (d < (edge === 'baseline' ? EDGE.baselineMin : EDGE.min)) return null;
      var supA = edgeSupport(env, edge, va.v, a, b), supB = edgeSupport(env, edge, vb.v, a, b);
      var maxSup = Math.max(supA, supB);
      // An item after a sibling on a row has its x set by that sibling, not by a column line. In a
      // flex row or inline flow that holds even when another element happens to share the x; a
      // grid track is a real line, so there it only matters when no line is established.
      if (rel.kind === 'column' && horizontal) {
        var predA = edgeRowPredecessor(a, env), predB = edgeRowPredecessor(b, env);
        if (predA === 'flow' || predB === 'flow' || (maxSup === 0 && (predA || predB))) continue;
      }
      var sameSize = horizontal ? Math.abs(a.r.w - b.r.w) < 1 : Math.abs(a.r.h - b.r.h) < 1;
      if (!((va.strong && vb.strong) || sameSize || maxSup >= 1)) continue;
      var clusterStructural = maxSup >= 1 && !a.table && !b.table &&
        (horizontal ? (edgeStructural(a) || edgeStructural(b)) : (edgeStructural(a) && edgeStructural(b)));
      if (!(d <= EDGE.max || (clusterStructural && d <= EDGE.clusterMax))) continue;
      // Two lines side by side, each held by others: a stagger is a pattern, not a miss.
      if (supA >= 1 && supB >= 1) continue;
      var aMoves;
      if (supA !== supB) aMoves = supA < supB;
      else {
        var areaA = a.r.w * a.r.h, areaB = b.r.w * b.r.h;
        aMoves = Math.abs(areaA - areaB) > 1 ? areaA < areaB : a.order > b.order;
      }
      var mover = aMoves ? a : b, anchor = aMoves ? b : a;
      var mv = aMoves ? va.v : vb.v, av = aMoves ? vb.v : va.v, sup = aMoves ? supB : supA;
      if (d > EDGE.max) {
        // The wider cluster window is for structural boxes, never an indented text line, and
        // not a painted pill hung left of a text column while its own text sits on that column.
        if (!edgeStructural(mover)) continue;
        if (edge === 'left' && mover.kind === 'surface' && anchor.kind === 'text' &&
            edgeInside(mover.el, env.shared).some(function (o) { return Math.abs(o.r.l - av) <= 4; })) continue;
      }
      // Without a third element confirming the line, only a clearly visible offset counts.
      if (sup === 0 && d < EDGE.soloMin) continue;
      // misalignedRowItems already reports adjacent siblings whose centres are 1.5-6px apart.
      if (!horizontal && edgeRowItemsSignal(mover.el, anchor.el, env.shared)) continue;
      var m = { edge: edge, axis: horizontal ? 'x' : 'y', mover: mover, anchor: anchor, moverAt: mv, anchorAt: av,
        delta: d, support: sup, relation: rel.kind, gap: rel.gap };
      if (!chosen || m.support > chosen.support || (m.support === chosen.support && m.delta < chosen.delta)) chosen = m;
    }
    return chosen;
  }

  function edgeRelation(a, b) {
    if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) return null;
    if (!edgeSameScope(a, b)) return null;
    var font = Math.max(a.fontSize || 16, b.fontSize || 16);
    var ra = a.r, rb = b.r;
    var vgap = Math.max(ra.t, rb.t) - Math.min(ra.b, rb.b);
    var hoverlap = Math.min(ra.r, rb.r) - Math.max(ra.l, rb.l);
    if (vgap >= -1 && vgap <= Math.min(160, Math.max(48, 3 * font)) && hoverlap > 0) {
      return { kind: 'column', gap: Math.max(0, vgap) };
    }
    var hgap = Math.max(ra.l, rb.l) - Math.min(ra.r, rb.r);
    var voverlap = Math.min(ra.b, rb.b) - Math.max(ra.t, rb.t);
    if (hgap >= -1 && hgap <= Math.min(120, Math.max(40, 2.5 * font)) && voverlap >= 0.4 * Math.min(ra.h, rb.h)) {
      return { kind: 'row', gap: Math.max(0, hgap) };
    }
    return null;
  }

  function edgeSameScope(a, b) {
    return a.landmark === b.landmark && a.table === b.table && a.floatRoot === b.floatRoot;
  }

  // Baselines are read as the first line box's bottom, which equals the baseline offset only
  // between runs of one font at one size; anything else is left alone.
  function edgeBaselineComparable(a, b, gap) {
    if (gap > 32 || a.lines !== 1 || b.lines !== 1 || a.symbol || b.symbol) return false;
    if (Math.abs(a.fontSize - b.fontSize) >= 0.5 || a.fontFamily !== b.fontFamily) return false;
    return a.first.hMax - a.first.hMin <= 0.5 && b.first.hMax - b.first.hMin <= 0.5;
  }

  // The value of `edge` on an atom, and whether the atom aligns by it (strong) or only might.
  function edgeReading(a, edge) {
    if (a.kind === 'text') {
      if (edge === 'left') return a.align === 'left' && !a.centred ? { v: a.first.l, strong: true } : null;
      if (edge === 'right') return a.align === 'right' ? { v: a.first.r, strong: true } : null;
      if (edge === 'baseline') return { v: a.first.b, strong: true };
      return null;
    }
    if (edge === 'left') return { v: a.r.l, strong: true };
    if (edge === 'right') return { v: a.r.r, strong: false };
    if (edge === 'top') return { v: a.r.t, strong: true };
    if (edge === 'bottom') return { v: a.r.b, strong: false };
    return null;
  }

  // How many other nearby atoms of the group hold the line at `v` (bounded to 240px so an
  // unrelated section far down the page does not manufacture support).
  // Only the half-pixel buckets within 0.5px of `v` are read, and inside them only the atoms
  // whose span along the other axis can reach the pair.
  function edgeSupport(env, edge, v, a, b) {
    var pr = { l: Math.min(a.r.l, b.r.l), t: Math.min(a.r.t, b.r.t), r: Math.max(a.r.r, b.r.r), b: Math.max(a.r.b, b.r.b) };
    var horizontal = edge === 'left' || edge === 'right';
    var buckets = env.lines(edge);
    var n = 0;
    for (var key = Math.round(2 * v - 1), last = Math.round(2 * v + 1); key <= last; key++) {
      var bucket = buckets.get(key);
      if (!bucket) continue;
      var items = bucket.items;
      var i = horizontal
        ? edgeLowerBound(items, function (o) { return o.r.t; }, pr.t - EDGE.reach - bucket.span)
        : edgeLowerBound(items, function (o) { return o.r.l; }, pr.l - EDGE.reach - bucket.span);
      for (; i < items.length; i++) {
        var o = items[i];
        if ((horizontal ? o.r.t - pr.b : o.r.l - pr.r) > EDGE.reach) break;
        if (o === a || o === b || !edgeSameScope(o, a)) continue;
        if (horizontal) {
          var vgap = Math.max(0, Math.max(o.r.t, pr.t) - Math.min(o.r.b, pr.b));
          if (vgap > EDGE.reach || Math.min(o.r.r, pr.r) - Math.max(o.r.l, pr.l) <= 0) continue;
        } else {
          var hgap = Math.max(0, Math.max(o.r.l, pr.l) - Math.min(o.r.r, pr.r));
          if (hgap > EDGE.reach || Math.min(o.r.b, pr.b) - Math.max(o.r.t, pr.t) <= 0) continue;
        }
        if (Math.abs(edgeReading(o, edge).v - v) <= EDGE.sameLine) n++;
      }
    }
    return n;
  }

  // 'flow' when a sibling just before it on its row places it (flex or inline flow), 'grid' when
  // the parent is a grid, '' when nothing precedes it. Only same-parent atoms that overlap it
  // vertically are read.
  function edgeRowPredecessor(a, env) {
    if (env.pred.has(a)) return env.pred.get(a);
    var parent = a.el.parentElement;
    var sib = env.siblings.get(parent);
    var found = false;
    var items = sib.items;
    for (var i = edgeLowerBound(items, function (o) { return o.r.t; }, a.r.t - sib.span); i < items.length && !found; i++) {
      var s = items[i];
      if (s.r.t > a.r.b) break;
      if (s.el === a.el || s.el.contains(a.el) || a.el.contains(s.el)) continue;
      var hgap = a.r.l - s.r.r;
      var voverlap = Math.min(a.r.b, s.r.b) - Math.max(a.r.t, s.r.t);
      found = hgap >= -1 && hgap <= 32 && voverlap >= 0.4 * Math.min(a.r.h, s.r.h);
    }
    var kind = !found ? '' : (parent && /grid/.test(getComputedStyle(parent).display) ? 'grid' : 'flow');
    env.pred.set(a, kind);
    return kind;
  }

  // Non-surface atoms of `el` and its subtree (the text and pictures a painted box holds).
  function edgeInside(el, shared) {
    if (shared.inside.has(el)) return shared.inside.get(el);
    var out = [];
    [el].concat(qsa('*', el)).forEach(function (node) {
      (shared.byEl.get(node) || []).forEach(function (o) { if (o.kind !== 'surface') out.push(o); });
    });
    shared.inside.set(el, out);
    return out;
  }

  // A container, card, panel or media block; controls are not, their offsets are row placement.
  function edgeStructural(a) {
    if (a.kind === 'text' || a.el.matches('button,input,select,textarea,[role=button],[role=tab],a[href]')) return false;
    return a.r.w >= EDGE.structuralW && a.r.h >= EDGE.structuralH;
  }

  // Same test as misalignedRowItems, so one vertical offset is not reported twice.
  function edgeRowItemsSignal(x, y, shared) {
    var parent = x.parentElement;
    if (!parent || parent !== y.parentElement) return false;
    // A parent's visible children are listed once per audit, with each child's position.
    var kids = shared.kids.get(parent);
    if (!kids) {
      kids = new Map();
      Array.prototype.filter.call(parent.children, function (c) { return isVisible(c) && !isExempt(c); })
        .forEach(function (c, index) { kids.set(c, index); });
      shared.kids.set(parent, kids);
    }
    var ix = kids.has(x) ? kids.get(x) : -1, iy = kids.has(y) ? kids.get(y) : -1;
    if (ix < 0 || iy < 0 || Math.abs(ix - iy) !== 1) return false;
    var ar = (ix < iy ? x : y).getBoundingClientRect(), br = (ix < iy ? y : x).getBoundingClientRect();
    if (Math.abs(ar.height - br.height) > 5) return false;
    if (!(ar.right <= br.left + 15 && br.left <= ar.right + 15)) return false;
    if (Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top) <= 0) return false;
    var diff = Math.abs((ar.top + ar.height / 2) - (br.top + br.height / 2));
    return diff >= 1.5 && diff <= 6;
  }

  function edgeCentredBox(el, box) {
    var p = el.parentElement;
    if (!p || p === document.documentElement) return false;
    var pr = p.getBoundingClientRect(), pcs = getComputedStyle(p);
    var left = box.l - (pr.left + (parseFloat(pcs.borderLeftWidth) || 0) + (parseFloat(pcs.paddingLeft) || 0));
    var right = (pr.right - (parseFloat(pcs.borderRightWidth) || 0) - (parseFloat(pcs.paddingRight) || 0)) - box.r;
    return left > 1 && Math.abs(left - right) <= 1;
  }

  function edgePaints(cs) {
    var bg = parseColor(cs.backgroundColor);
    if (bg && bg[3] > 0.04) return true;
    if ((cs.backgroundImage && cs.backgroundImage !== 'none') || (cs.boxShadow && cs.boxShadow !== 'none')) return true;
    return ['Top', 'Right', 'Bottom', 'Left'].some(function (s) { return edgeHasBorder(cs, s); });
  }
  function edgeHasBorder(cs, side) {
    if (!(parseFloat(cs['border' + side + 'Width']) > 0)) return false;
    var style = cs['border' + side + 'Style'];
    if (!style || style === 'none' || style === 'hidden') return false;
    var c = parseColor(cs['border' + side + 'Color']);
    return !!(c && c[3] > 0.04);
  }
  // A vertical guide rail (sub-nav tree, blockquote bar) with no fill or other edge.
  function edgeOnlyLeftBorder(cs) {
    var bg = parseColor(cs.backgroundColor);
    if ((bg && bg[3] > 0.04) || (cs.backgroundImage && cs.backgroundImage !== 'none') ||
        (cs.boxShadow && cs.boxShadow !== 'none')) return false;
    return edgeHasBorder(cs, 'Left') && !['Top', 'Right', 'Bottom'].some(function (s) { return edgeHasBorder(cs, s); });
  }
  function edgePlainTransform(t) {
    if (!t || t === 'none') return true;
    var m = /^matrix\(([^)]*)\)$/.exec(t.trim());
    if (!m) return false;
    var p = m[1].split(',').map(parseFloat);
    return p.length === 6 && Math.abs(p[0] - 1) < 1e-3 && Math.abs(p[1]) < 1e-3 && Math.abs(p[2]) < 1e-3 && Math.abs(p[3] - 1) < 1e-3;
  }
  // An inline phrase (code, mark, an inline-block pill) inside running prose flows with the
  // sentence and never needs to meet a layout edge.
  function edgeInlinePhrase(el) {
    var d = getComputedStyle(el).display;
    if (d !== 'inline' && d.indexOf('inline-') !== 0) return false;
    for (var cur = el, p = el.parentElement; p; cur = p, p = p.parentElement) {
      var pd = getComputedStyle(p).display;
      if (pd.indexOf('flex') >= 0 || pd.indexOf('grid') >= 0) return false;
      for (var i = 0; i < p.childNodes.length; i++) {
        var n = p.childNodes[i];
        if (n === cur) continue;
        if (n.nodeType === 3 && n.textContent.trim()) return true;
        if (n.nodeType === 1) {
          var cd = getComputedStyle(n).display;
          if ((cd === 'inline' || cd === 'contents') && (n.textContent || '').trim()) return true;
        }
      }
      if (pd !== 'inline' && pd !== 'contents') return false;
    }
    return false;
  }
  function edgeExempt(el) {
    if (el.closest('[data-ui-audit-layout-exempt=true]')) return true;
    var host = el.closest('[data-ui-audit-edge-exempt]');
    return !!(host && (host.getAttribute('data-ui-audit-edge-exempt') || '').trim());
  }

  function edgeDescribe(a) {
    var tag = a.el.tagName.toLowerCase();
    var name = a.el.id ? tag + '#' + a.el.id : tag;
    var text = a.kind === 'text' || a.kind === 'surface' ? labelText(a.el).slice(0, 24) : '';
    if (a.kind === 'media') text = (a.el.getAttribute('alt') || a.el.getAttribute('aria-label') || '').slice(0, 24);
    return name + (text ? ' "' + text + '"' : '');
  }

  function edgeFinding(m) {
    var horizontal = m.axis === 'x';
    var d = Math.round(m.delta * 10) / 10;
    var move = horizontal ? (m.moverAt > m.anchorAt ? 'left' : 'right') : (m.moverAt > m.anchorAt ? 'up' : 'down');
    var side = horizontal ? (m.moverAt > m.anchorAt ? 'right of' : 'left of') : (m.moverAt > m.anchorAt ? 'below' : 'above');
    var why = (m.relation === 'column' ? 'stacked in one column, ' : 'side by side in one row, ') + Math.round(m.gap) + 'px apart';
    var held = m.support ? '; ' + m.support + ' other element' + (m.support > 1 ? 's hold' : ' holds') + ' that line' : '';
    var edgeName = EDGE_NAMES[m.edge];
    return mk('edgeNearMiss', 'Polish', 'auto-measured', cssPath(m.mover.el),
      'The ' + edgeName + ' of ' + edgeDescribe(m.mover) + ' sits ' + d + 'px ' + side + ' the ' + edgeName + ' of ' +
        edgeDescribe(m.anchor) + ' (' + why + held + '); move it ' + d + 'px ' + move + '.',
      { edge: m.edge, deltaPx: d, move: move, anchor: cssPath(m.anchor.el), relation: m.relation,
        gapPx: Math.round(m.gap), lineSupport: m.support },
      { minPx: EDGE.min, maxPx: EDGE.max, soloMinPx: EDGE.soloMin, clusterMaxPx: EDGE.clusterMax, sameLinePx: EDGE.sameLine },
      rectOf(m.mover.el),
      'Put both on one ' + (m.edge === 'baseline' ? 'baseline' : 'line') +
        ': share the same container padding, margin or grid track instead of nudging one element.');
  }

  var WRAP = { minGapPx: 4, spaceEm: 0.35, narrowRatio: 0.85, fillRatio: 0.95, hostDepth: 4, columnMaxNodes: 300 };
  var WRAP_SKIP = 'button,[role=button],[role=tab],[role=menuitem],[role=option],select,option,textarea,input,' +
    'pre,code,kbd,samp,svg,math,address,[contenteditable]:not([contenteditable=false])';
  var WRAP_BLOCK = /^(block|flow-root|list-item|table-cell|table-caption|inline-block)$/;
  var WRAP_FLOW = /^(block|flow-root|list-item)$/;
  var WRAP_ATOMIC = /^(img|svg|video|canvas|input|select|textarea|button|iframe|object|embed|progress|meter|picture|audio)$/;
  var WRAP_COLUMN_BREAKERS = /^(img|picture|video|canvas|iframe|input|select|textarea|button|form|nav|header|footer|aside|section|article|main|table)$/;
  var WRAP_BREAK = /[ \t\n\r\f\u1680\u2000-\u2006\u2008-\u200b\u205f\u3000]/;
  var WRAP_SPACE = /[ \t\n\r\f\u3000]/;
  var WRAP_GLUE = /[\u00a0\u2007\u202f\u2060\ufeff]/;
  var WRAP_INK = /[^\s\u2060\u200b\u00ad\ufeff]/;
  var WRAP_HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;
  var WRAP_WORD = /[\p{L}\p{N}]/u;
  var WRAP_TEXT_SIBLING = /^(p|h[1-6]|ul|ol|dl|li|blockquote|figure|figcaption|pre|table)$/;
  var WRAP_CLOSE = /[)\]}」』》〉·,.、。:;!?%]/;
  var WRAP_FIX = {
    '<br>': 'remove the <br> and let the line run to the box edge',
    'text-wrap: balance': 'drop text-wrap: balance',
    'text-wrap: pretty': 'drop text-wrap: pretty',
    nbsp: 'replace the non-breaking space or word joiner with a normal space',
    'white-space: nowrap': 'drop white-space: nowrap from the inline run',
    'inline-block': 'make the inline-block inline so its words can wrap'
  };

  function ruleTextWrapFill(ctx) {
    var range = document.createRange(), floats = null, hosts = new Set(), seen = new Set();
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.parentElement || !WRAP_INK.test(n.nodeValue)) continue;
      var block = textBlockOf(n.parentElement);
      if (seen.has(block)) continue;
      seen.add(block);
      if (!wrapCandidate(block)) continue;
      var runs = wrapLines(block, range);
      var total = runs.reduce(function (sum, run) { return sum + run.length; }, 0);
      if (total < 2) continue;
      if (!floats) floats = wrapFloats(ctx);
      wrapBlockFindings(ctx, block, runs, total, range, floats);
      var narrow = wrapNarrowHost(block);
      if (!narrow || hosts.has(narrow.host)) continue;
      hosts.add(narrow.host);
      var pct = Math.round((1 - narrow.width / narrow.parentWidth) * 100);
      ctx.findings.push(mk('textWrapFill', 'Polish', 'auto-measured', cssPath(narrow.host),
        'Text is held to ' + Math.round(narrow.width) + 'px by ' + narrow.limit + ' while its sibling <' + narrow.sibling.localName + '> "' +
          labelText(narrow.sibling).slice(0, 24) + '" fills the ' + Math.round(narrow.parentWidth) + 'px parent (' + pct +
          '% narrower); it wraps over ' + total + ' lines inside the narrowed box.',
        { kind: 'narrowMeasure', widthPx: Math.round(narrow.width), parentWidthPx: Math.round(narrow.parentWidth), narrowerPct: pct,
          limit: narrow.limit, sibling: cssPath(narrow.sibling), lines: total },
        { maxNarrowerPct: Math.round((1 - WRAP.narrowRatio) * 100) }, rectOf(narrow.host),
        'Remove the max-width so the text fills its parent like its siblings and wraps at the parent edge; to shorten lines, narrow the parent column for every sibling instead.'));
    }
  }

  function wrapBlockFindings(ctx, block, runs, total, range, floats) {
    var cs = getComputedStyle(block), box = wrapContentBox(block), early = [], mid = [], punct = [];
    var title = /^h[1-6]$/.test(block.localName) || parseFloat(cs.fontSize) >= 1.25 * (parseFloat(getComputedStyle(document.body).fontSize) || 16);
    runs.forEach(function (run) {
      for (var k = 0; k + 1 < run.length; k++) {
        var b = run[k + 1];
        if (b.br > 1 || wrapNewlineBetween(run[k], b)) continue;
        var e = b.br && !title ? null : wrapEarly(block, cs, box, run[k], b, range, floats);
        if (e) early.push(e);
        var edge = wrapBoundary(run, k, box, range);
        if (edge) (edge.punct ? punct : mid).push(edge.at);
      }
    });
    if (early.length) {
      var worst = early.reduce(function (w, x) { return x.gap - x.need > w.gap - w.need ? x : w; });
      var causes = [];
      early.forEach(function (x) { x.causes.forEach(function (c) { if (causes.indexOf(c) < 0) causes.push(c); }); });
      var fix = causes.map(function (c) { return WRAP_FIX[c]; });
      if (!fix.length) fix.push('look for a width-reserving inline box or an invisible glue character before the next word');
      ctx.findings.push(mk('textWrapFill', 'Polish', 'auto-measured', cssPath(block),
        'Text breaks early on ' + early.length + ' of ' + (total - 1) + ' wrapped line' + (total > 2 ? 's' : '') + ': "' + worst.at + '" leaves ' +
          Math.round(worst.gap) + 'px free at the line end, and the next word "' + worst.word + '" needs ' + Math.round(worst.need) + 'px' +
          (causes.length ? '; cause: ' + causes.join(', ') : '; cause not identified') + '.',
        { kind: 'earlyBreak', lines: total, earlyLines: early.length, gapPx: Math.round(worst.gap), nextWord: worst.word,
          needPx: Math.round(worst.need), causes: causes },
        { needPx: 'next word + max(' + WRAP.minGapPx + 'px, ' + WRAP.spaceEm + 'em)' }, rectOf(block),
        fix.join('; ').replace(/^./, function (c) { return c.toUpperCase(); }) + '. Text should fill the width it is given and wrap at the edge.'));
    }
    if (mid.length) {
      ctx.findings.push(mk('textWrapFill', 'Polish', 'auto-measured', cssPath(block),
        'Korean text breaks inside a word on ' + mid.length + ' line' + (mid.length > 1 ? 's' : '') + ' ("' + mid[0] +
          '"); word-break is ' + cs.wordBreak + ', so lines split between syllables instead of between words.',
        { kind: 'midWordBreak', lines: total, midWordLines: mid.length, at: mid[0], wordBreak: cs.wordBreak, overflowWrap: cs.overflowWrap },
        { wordFitsLine: true }, rectOf(block),
        'Set word-break: keep-all with overflow-wrap: break-word on the text (once on body covers the page): lines break between words, and a word longer than the line still wraps.'));
    }
    if (punct.length) {
      ctx.findings.push(mk('textWrapFill', 'Polish', 'auto-measured', cssPath(block),
        'A line starts with a punctuation mark split from the word before it on ' + punct.length + ' line' + (punct.length > 1 ? 's' : '') +
          ' ("' + punct[0] + '").',
        { kind: 'punctuationStartsLine', lines: total, punctuationLines: punct.length, at: punct[0] }, {}, rectOf(block),
        'Rephrase so the mark is not a break point (a comma and space instead of a middle dot: 보고, 변경), or remove what adds the break opportunity before it (<wbr>, U+200B, a nowrap span).'));
    }
  }

  function wrapCandidate(el) {
    var cs = getComputedStyle(el);
    if (!WRAP_BLOCK.test(cs.display) || !isVisible(el) || isExempt(el) || el.closest(WRAP_SKIP) || craftExempt(el, 'wrap')) return false;
    var link = el.closest('a[class]');
    if (link && /(^|[\s_-])(btn|button)([\s_-]|$)/i.test(link.className || '')) return false;
    if (cs.columnCount !== 'auto' || cs.columnWidth !== 'auto') return false;
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (r.right <= 0 || r.bottom + root.scrollY <= 0 || r.left >= Math.max(document.documentElement.scrollWidth, root.innerWidth)) return false;
    var lh = parseFloat(cs.lineHeight);
    if (!isFinite(lh)) lh = (parseFloat(cs.fontSize) || 16) * 1.2;
    return r.height - regionPx(cs, 'paddingTop') - regionPx(cs, 'paddingBottom') - regionPx(cs, 'borderTopWidth') - regionPx(cs, 'borderBottomWidth') >= lh * 1.5;
  }

  function wrapContentBox(el) {
    var r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    var left = r.left + regionPx(cs, 'borderLeftWidth') + regionPx(cs, 'paddingLeft');
    var right = r.right - regionPx(cs, 'borderRightWidth') - regionPx(cs, 'paddingRight');
    return { left: left, right: right, width: right - left };
  }

  function wrapFloats(ctx) {
    return ctx.elements.filter(function (el) { return getComputedStyle(el).float !== 'none' && isVisible(el); }).map(function (el) {
      var r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      return { top: r.top - regionPx(cs, 'marginTop'), bottom: r.bottom + regionPx(cs, 'marginBottom'),
        left: r.left - regionPx(cs, 'marginLeft'), right: r.right + regionPx(cs, 'marginRight') };
    });
  }

  function wrapCharEnd(s, i) {
    var c = s.charCodeAt(i);
    return c >= 0xd800 && c <= 0xdbff && i + 1 < s.length ? i + 2 : i + 1;
  }
  function wrapCharRect(node, i, range) {
    var s = node.nodeValue, c = s.charCodeAt(i);
    if (c >= 0xdc00 && c <= 0xdfff && i > 0) i--;
    range.setStart(node, i);
    range.setEnd(node, wrapCharEnd(s, i));
    var rs = range.getClientRects();
    for (var k = 0; k < rs.length; k++) if (rs[k].height > 0) return rs[k];
    return null;
  }
  function wrapTopAt(node, i, range) {
    for (var len = node.nodeValue.length; i < len; i++) {
      var r = wrapCharRect(node, i, range);
      if (r) return r.top;
    }
    return Infinity;
  }

  // One binary search per soft wrap: rect reads grow with lines × log(length), not with characters.
  function wrapTextSegs(node, range) {
    var s = node.nodeValue, len = s.length, tops = [], rects = [];
    range.selectNodeContents(node);
    Array.prototype.forEach.call(range.getClientRects(), function (r) {
      if (r.height < 1) return;
      rects.push(r);
      if (!tops.some(function (t) { return Math.abs(t - r.top) < r.height / 2; })) tops.push(r.top);
    });
    tops.sort(function (a, b) { return a - b; });
    var cuts = [0], segs = [];
    for (var j = 1; j < tops.length; j++) {
      var threshold = (tops[j - 1] + tops[j]) / 2, lo = cuts[j - 1], hi = len;
      while (lo < hi) {
        var m = (lo + hi) >> 1;
        if (wrapTopAt(node, m, range) >= threshold) hi = m; else lo = m + 1;
      }
      cuts.push(lo);
    }
    for (j = 0; j < cuts.length && tops.length; j++) {
      var start = cuts[j], end = j + 1 < cuts.length ? cuts[j + 1] : len, fv = -1, lv = -1;
      if (end <= start) continue;
      for (var i = start; i < end; i++) if (WRAP_INK.test(s[i])) { if (fv < 0) fv = i; lv = i; }
      var fr = fv < 0 ? null : wrapCharRect(node, fv, range), lr = fv < 0 ? null : wrapCharRect(node, lv, range);
      if (!fr || !lr) { segs.push({ t: 'space', node: node, start: start, end: end }); continue; }
      var seg = { t: 'text', node: node, start: start, end: end, top: fr.top, bottom: fr.bottom,
        left: Math.min(fr.left, lr.left), right: Math.max(fr.right, lr.right) };
      rects.forEach(function (r) {
        if (r.width > 0 && Math.abs(r.top - tops[j]) < r.height / 2) { seg.left = Math.min(seg.left, r.left); seg.right = Math.max(seg.right, r.right); }
      });
      segs.push(seg);
    }
    return segs;
  }

  function wrapLines(block, range) {
    var runs = [], run = null, line = null, pend = { br: 0, wbr: false };
    function charsOf(seg) {
      var s = seg.node.nodeValue, pre = /^(pre|pre-wrap|pre-line|break-spaces)$/.test(getComputedStyle(seg.node.parentElement).whiteSpace);
      for (var i = seg.start; i < seg.end; i++) line.chars.push({ ch: s[i], node: seg.node, i: i, pre: pre });
    }
    function place(seg) {
      if (seg.t === 'space') { if (line) charsOf(seg); return; }
      if (!line || (seg.top + seg.bottom) / 2 > line.bottom) {
        if (!run) { run = []; runs.push(run); }
        line = { top: seg.top, bottom: seg.bottom, left: seg.left, right: seg.right, chars: [], br: pend.br, wbr: pend.wbr };
        run.push(line);
      } else {
        line.top = Math.min(line.top, seg.top);
        line.bottom = Math.max(line.bottom, seg.bottom);
        line.left = Math.min(line.left, seg.left);
        line.right = Math.max(line.right, seg.right);
      }
      pend = { br: 0, wbr: false };
      if (seg.t === 'atomic') line.chars.push({ atomic: seg.el }); else charsOf(seg);
    }
    (function walk(node) {
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { wrapTextSegs(c, range).forEach(place); continue; }
        if (c.nodeType !== 1) continue;
        var cs = getComputedStyle(c);
        if (c.localName === 'br' && cs.display !== 'none') { pend.br++; continue; }
        if (c.localName === 'wbr') { pend.wbr = true; continue; }
        if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed' || cs.float !== 'none') continue;
        var atomic = WRAP_ATOMIC.test(c.localName);
        if (!atomic && (cs.display === 'inline' || cs.display === 'contents' || cs.display.indexOf('ruby') === 0)) { walk(c); continue; }
        if (!atomic && cs.display.indexOf('inline') !== 0) { run = null; line = null; pend = { br: 0, wbr: false }; continue; }
        var r = c.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          place({ t: 'atomic', el: c, top: r.top, bottom: r.bottom, left: r.left - regionPx(cs, 'marginLeft'), right: r.right + regionPx(cs, 'marginRight') });
        }
      }
    })(block);
    return runs;
  }

  function wrapEdgeInk(chars, fromEnd) {
    for (var n = 0; n < chars.length; n++) {
      var i = fromEnd ? chars.length - 1 - n : n;
      if (chars[i].atomic || WRAP_INK.test(chars[i].ch)) return i;
    }
    return -1;
  }
  function wrapText(chars) {
    return chars.map(function (c) { return c.atomic ? '' : c.ch; }).join('').replace(/\s+/g, ' ').trim();
  }
  function wrapNewlineBetween(a, b) {
    var p = wrapEdgeInk(a.chars, true), f = wrapEdgeInk(b.chars, false);
    return a.chars.slice(p + 1).concat(b.chars.slice(0, Math.max(f, 0))).some(function (c) { return c.pre && c.ch === '\n'; });
  }

  function wrapEarly(block, cs, box, a, b, range, floats) {
    if (!a.chars.some(function (c) { return !c.atomic && WRAP_WORD.test(c.ch); })) return null;
    if (floats.some(function (f) { return f.top < a.bottom - 1 && f.bottom > a.top + 1 && f.left < box.right - 1 && f.right > box.left + 1; })) return null;
    var align = cs.textAlign, rtl = cs.direction === 'rtl', gap;
    if (/center/.test(align)) gap = box.width - (a.right - a.left);
    else if (/right/.test(align) || (!/left/.test(align) && (align === 'end') !== rtl)) gap = a.left - box.left;
    else gap = box.right - a.right;
    var unit = wrapUnit(b, block, range);
    if (!unit) return null;
    var need = unit.width + Math.max(WRAP.minGapPx, (parseFloat(cs.fontSize) || 16) * WRAP.spaceEm);
    if (gap < need) return null;
    var causes = [], tw = ((cs.textWrapStyle || '') + ' ' + (cs.textWrap || '')).match(/balance|pretty/);
    if (b.br === 1) causes.push('<br>');
    if (tw) causes.push('text-wrap: ' + tw[0]);
    if (unit.glue) causes.push('nbsp');
    if (unit.nowrap) causes.push('white-space: nowrap');
    if (unit.inlineBlock) causes.push('inline-block');
    var tail = wrapText(a.chars);
    return { gap: gap, need: need, word: unit.text, causes: causes, at: (tail.length > 16 ? '…' + tail.slice(-16) : tail) + ' | ' + unit.text };
  }

  function wrapUnit(line, block, range) {
    var chars = line.chars, f = wrapEdgeInk(chars, false);
    if (f < 0) return null;
    if (chars[f].atomic) return wrapInlineBlockWord(chars[f].atomic, range);
    var e = f, glue = false;
    for (; e < chars.length && !chars[e].atomic && !WRAP_BREAK.test(chars[e].ch); e++) {
      if (WRAP_GLUE.test(chars[e].ch)) { glue = chars.slice(e + 1).some(function (c) { return c.atomic || WRAP_INK.test(c.ch); }); break; }
    }
    var last = e - 1;
    while (last > f && !WRAP_INK.test(chars[last].ch)) last--;
    range.setStart(chars[f].node, chars[f].i);
    range.setEnd(chars[last].node, wrapCharEnd(chars[last].node.nodeValue, chars[last].i));
    var left = Infinity, right = -Infinity;
    Array.prototype.forEach.call(range.getClientRects(), function (r) {
      if (r.width <= 0 || Math.min(r.bottom, line.bottom) - Math.max(r.top, line.top) <= r.height / 2) return;
      left = Math.min(left, r.left);
      right = Math.max(right, r.right);
    });
    if (!(right > left)) return null;
    var nowrap = false;
    for (var p = chars[f].node.parentElement; p && p !== block && !nowrap; p = p.parentElement) {
      var pcs = getComputedStyle(p);
      nowrap = pcs.textWrapMode === 'nowrap' || /^(nowrap|pre)$/.test(pcs.whiteSpace);
    }
    return { width: right - left, text: wrapText(chars.slice(f, last + 1)).slice(0, 24), glue: glue, nowrap: nowrap };
  }

  function wrapInlineBlockWord(el, range) {
    if (WRAP_ATOMIC.test(el.localName)) return null;
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), node, start = -1;
    for (node = walker.nextNode(); node && (start = node.nodeValue.search(WRAP_INK)) < 0; node = walker.nextNode());
    if (!node) return null;
    var s = node.nodeValue, end = start;
    while (end < s.length && !WRAP_BREAK.test(s[end]) && !WRAP_GLUE.test(s[end])) end++;
    if (!WRAP_INK.test((el.textContent || '').replace(s.slice(start, end), ''))) return null;
    var wr = wrapCharRect(node, end - 1, range);
    if (!wr) return null;
    var width = wr.right - el.getBoundingClientRect().left + regionPx(getComputedStyle(el), 'marginLeft');
    return { width: width, text: s.slice(start, end).slice(0, 24), inlineBlock: true };
  }

  function wrapBoundary(run, k, box, range) {
    var a = run[k], b = run[k + 1], ac = a.chars, bc = b.chars;
    if (b.br) return null;
    var p = wrapEdgeInk(ac, true), f = wrapEdgeInk(bc, false);
    if (p < 0 || f < 0 || ac[p].atomic || bc[f].atomic) return null;
    var between = ac.slice(p + 1).concat(bc.slice(0, f));
    if (between.some(function (c) { return c.atomic || WRAP_SPACE.test(c.ch); })) return null;
    var x = ac[p].ch, y = bc[f].ch, punct = WRAP_CLOSE.test(y);
    if (!punct && (b.wbr || between.some(function (c) { return WRAP_BREAK.test(c.ch) || c.ch === '\u00ad'; }))) return null;
    if (!punct && (!WRAP_WORD.test(x) || !WRAP_WORD.test(y) || !(WRAP_HANGUL.test(x) || WRAP_HANGUL.test(y)))) return null;
    var q = p, e = f;
    while (q > 0 && !ac[q - 1].atomic && !WRAP_BREAK.test(ac[q - 1].ch)) q--;
    if (wrapEdgeInk(ac.slice(0, q), false) < 0) return null;
    while (e + 1 < bc.length && !bc[e + 1].atomic && !WRAP_BREAK.test(bc[e + 1].ch)) e++;
    if (e + 1 >= bc.length && k + 2 < run.length && !run[k + 2].br) return null;
    while (q < p && !WRAP_INK.test(ac[q].ch)) q++;
    while (e > f && !WRAP_INK.test(bc[e].ch)) e--;
    var qa = wrapCharRect(ac[q].node, ac[q].i, range), pa = wrapCharRect(ac[p].node, ac[p].i, range);
    var fb = wrapCharRect(bc[f].node, bc[f].i, range), eb = wrapCharRect(bc[e].node, bc[e].i, range);
    if (!qa || !pa || !fb || !eb) return null;
    var width = Math.max(pa.right, qa.right) - Math.min(pa.left, qa.left) + Math.max(eb.right, fb.right) - Math.min(eb.left, fb.left);
    return width > box.width - 0.5 ? null : { punct: punct, at: wrapText(ac).slice(-12) + '|' + wrapText(bc).slice(0, 12) };
  }

  function wrapNarrowHost(block) {
    for (var cur = block, depth = 0; depth < WRAP.hostDepth && cur !== document.body; depth++, cur = cur.parentElement) {
      var parent = cur.parentElement, cs = getComputedStyle(cur);
      if (!parent || !WRAP_FLOW.test(cs.display) || !WRAP_FLOW.test(getComputedStyle(parent).display)) return null;
      if (cs.float !== 'none' || cs.position === 'absolute' || cs.position === 'fixed') return null;
      var pw = wrapContentBox(parent).width, w = cur.getBoundingClientRect().width;
      if (pw <= 0) return null;
      if (w >= pw * WRAP.narrowRatio) continue;
      var mw = cs.maxWidth, v = /%$/.test(mw) ? parseFloat(mw) / 100 * pw : parseFloat(mw);
      if (mw === 'none' || (isFinite(v) && v > w + 1) || craftExempt(cur, 'wrap') || (cur !== block && !wrapTextColumn(cur))) return null;
      var sibling = wrapFillingSibling(parent, cur, pw);
      return sibling ? { host: cur, width: w, parentWidth: pw, limit: 'max-width: ' + mw, sibling: sibling } : null;
    }
    return null;
  }

  function wrapTextColumn(el) {
    var all = el.getElementsByTagName('*');
    if (all.length > WRAP.columnMaxNodes) return false;
    for (var i = 0; i < all.length; i++) {
      if (WRAP_COLUMN_BREAKERS.test(all[i].localName) || /flex|grid/.test(getComputedStyle(all[i]).display)) return false;
    }
    return true;
  }

  function wrapFillingSibling(parent, cur, pw) {
    for (var c = parent.firstElementChild; c; c = c.nextElementSibling) {
      if (c === cur || !isVisible(c) || isExempt(c) || /^(hr|br|script|style|template)$/.test(c.localName)) continue;
      var cs = getComputedStyle(c), r = c.getBoundingClientRect();
      if (cs.position === 'absolute' || cs.position === 'fixed' || cs.float !== 'none' || /^(inline|contents)$/.test(cs.display)) continue;
      if (r.height < 1 || r.width < pw * WRAP.fillRatio || !WRAP_INK.test(c.textContent || '')) continue;
      if (WRAP_TEXT_SIBLING.test(c.localName) || (c.localName === 'div' && hasOwnText(c) && !c.firstElementChild)) return c;
    }
    return null;
  }

  // ------------------------------ helpers ------------------------------
  function copyExempt(el) {
    var host = el.closest('[data-ui-audit-copy-exempt]');
    return !!host && !!(host.getAttribute('data-ui-audit-copy-exempt') || '').trim();
  }
  // isVisible() reads the element's own display only; a control inside a closed menu still
  // reports its own display value, so wording rules also require a painted box.
  function copyHidden(el) {
    if (!isVisible(el) || el.closest('[aria-hidden=true],[inert],[hidden]')) return true;
    var r = el.getBoundingClientRect();
    return r.width < 1 || r.height < 1;
  }
  function copyLabel(el) {
    var text = el.tagName === 'INPUT' ? (el.value || '') : (el.innerText || el.textContent || '');
    return text.trim().replace(/\s+/g, ' ').replace(/[.!。！]+$/, '');
  }
  function buttonCopyCandidates(ctx) {
    if (ctx.buttonCopy) return ctx.buttonCopy;
    var groups = {}, order = [];
    qsa('button,[role=button],input[type=submit],input[type=button],input[type=reset]').forEach(function (el) {
      // A <button> playing another widget's role (tab, menu item, option, switch) is named by
      // that widget's conventions, not by action wording.
      if ((el.getAttribute('role') || 'button').toLowerCase() !== 'button') return;
      if (el.parentElement && el.parentElement.closest('button,[role=button]')) return;
      if (copyHidden(el) || copyExempt(el)) return;
      if (recordOpener(el)) return;
      var text = (el.tagName === 'INPUT' ? (el.value || '') : (el.innerText || el.textContent || '')).trim().replace(/\s+/g, ' ');
      if (!/\p{L}/u.test(text)) return;   // icon-only controls are named by aria-label, not copy
      if (!groups[text]) { groups[text] = { el: el, text: text, count: 0 }; order.push(text); }
      groups[text].count++;
    });
    ctx.buttonCopy = order.map(function (text) { return groups[text]; });
    return ctx.buttonCopy;
  }
  // A button that wraps a whole list row or card opens a record. It has two or more
  // block-level children with text, stacked on separate lines (a title over a meta line).
  // Its text is the record's data, not an action label, so copy rules skip it.
  function recordOpener(el) {
    var tops = [];
    Array.prototype.forEach.call(el.children || [], function (child) {
      var cs = getComputedStyle(child);
      if (cs.display === 'none' || /^inline/.test(cs.display) || cs.display === 'contents') return;
      // Any visible text counts: a record title is often a date or a number with no letters.
      if (!(child.textContent || '').trim()) return;
      var r = child.getBoundingClientRect();
      if (r.width >= 1 && r.height >= 1) tops.push(r);
    });
    for (var i = 1; i < tops.length; i++) {
      if (tops[i].top >= tops[i - 1].bottom - 1) return true;
    }
    return false;
  }
  // Line boxes of an element's own text, ignoring icons: a new line starts when a text
  // fragment's top sits more than half a line below the current line's top.
  function textLineCount(el) {
    var rects = [];
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      var range = document.createRange();
      range.selectNodeContents(node);
      Array.prototype.forEach.call(range.getClientRects(), function (r) { if (r.width >= 1 && r.height >= 1) rects.push(r); });
      if (range.detach) range.detach();
    }
    rects.sort(function (a, b) { return a.top - b.top; });
    var lines = 0, top = -Infinity, height = 0;
    rects.forEach(function (r) {
      if (r.top - top > height / 2) { lines++; top = r.top; height = r.height; }
    });
    return lines;
  }
  function textBlockOf(el) {
    var n = el;
    while (n.parentElement && n !== document.body) {
      var display = getComputedStyle(n).display;
      if (display !== 'inline' && display !== 'contents') break;
      n = n.parentElement;
    }
    return n;
  }
  // Text of a block's own inline flow; nested blocks become line breaks so their sentences
  // are counted once, by their own block.
  function inlineText(block) {
    var out = '';
    (function walk(node) {
      for (var child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) out += child.textContent;
        else if (child.nodeType === 1) {
          if (child.tagName === 'BR') { out += '\n'; continue; }
          var display = getComputedStyle(child).display;
          if (display === 'none') continue;
          if (display === 'inline' || display === 'contents') walk(child);
          else out += '\n';
        }
      }
    })(block);
    return out;
  }
  function badgeKind(el) {
    if (el.hasAttribute('data-ui-audit-badge')) return 'data';
    var cls = typeof el.className === 'string' ? el.className : (el.className && el.className.baseVal) || '';
    var tokens = cls.split(/\s+/);
    for (var i = 0; i < tokens.length; i++) {
      var m = tokens[i].match(BADGE_CLASS);
      if (m) return (m[1] || m[2]).toLowerCase();
    }
    return null;
  }
  function paintedPill(el) {
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.height > 48) return false;
    var cs = getComputedStyle(el);
    if ((parseFloat(cs.borderTopLeftRadius) || 0) < 2) return false;
    var parentBg = el.parentElement ? effectiveBg(el.parentElement).rgb : [255, 255, 255];
    var fill = colorAgainst(cs.backgroundColor, parentBg);
    if (fill && contrast(fill, parentBg) > 1.05) return true;
    return ['Top', 'Right', 'Bottom', 'Left'].every(function (side) {
      var style = cs['border' + side + 'Style'];
      return (parseFloat(cs['border' + side + 'Width']) || 0) >= 1 && style !== 'none' && style !== 'hidden';
    });
  }
  function freeformShape(text, maxChars) {
    if (/\d{4}\s?[-./년]\s?\d{1,2}|\d{1,2}[/.]\d{1,2}[/.]\d{2,4}|(^|\D)\d{1,2}:\d{2}(\D|$)/.test(text)) return 'date/time';
    if (/\p{Sc}\s?\d|\d\s?(원|달러|엔|위안|KRW|USD|EUR|JPY)(?![가-힣A-Za-z])/u.test(text)) return 'amount';
    if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text)) return 'email';
    if (/(https?:\/\/|www\.)/i.test(text)) return 'url';
    if (Array.from(text).length > maxChars || text.split(/\s+/).length >= 4) return 'long text';
    return null;
  }
  function slotSig(el) {
    if (!el) return 'root';
    var cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '';
    return el.tagName + (cls ? '.' + cls : '');
  }
  function qsa(sel, root2) { return Array.prototype.slice.call((root2 || document).querySelectorAll(sel)); }
  function labelText(el) { return ((el && (el.innerText || el.textContent)) || '').trim().replace(/\s+/g, ' ').slice(0, 40); }
  function formKey(el) {
    if (!el.form) return 'doc';
    var forms = Array.prototype.indexOf.call(document.forms, el.form);
    return 'form:' + forms;
  }
  function referencedVisibleText(el, attr) {
    var ids = (el.getAttribute(attr) || '').trim().split(/\s+/).filter(Boolean);
    return ids.some(function (id) {
      var target = document.getElementById(id);
      // A visually-hidden target is not a label the user can read while typing, and
      // not an error message they can see next to the field.
      return !!target && isVisible(target) && !isExempt(target) &&
        !!(target.innerText || target.textContent || '').trim();
    });
  }
  function visibleLabelText(el) {
    var wrapping = el.closest('label');
    if (wrapping && isVisible(wrapping) && !isExempt(wrapping) && (wrapping.innerText || '').trim()) return true;
    if (el.id) {
      var associated = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (associated && isVisible(associated) && !isExempt(associated) && (associated.innerText || '').trim()) return true;
    }
    return referencedVisibleText(el, 'aria-labelledby');
  }
  function accessibleNameAttr(el) {
    if ((el.getAttribute('aria-label') || '').trim()) return true;
    return referencedVisibleText(el, 'aria-labelledby');
  }
  var NAME_TARGET_SEL = 'button,a,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=switch],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],' +
    '[role=option],[role=treeitem],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton]';
  function nameTargets() {
    return qsa(NAME_TARGET_SEL).filter(function (el) { return el.getClientRects().length > 0; });
  }
  function receiveNames(els, names) {
    var map = new WeakMap();
    for (var i = 0; i < els.length; i++) {
      var got = names && names[i];
      if (got && typeof got.name === 'string') map.set(els[i], { name: got.name, from: got.from || null });
    }
    root.__uiAuditAxNames = map;
    return map;
  }
  function accessibleName(el) {
    var map = root.__uiAuditAxNames;
    var got = map && map.get(el);
    if (got) return { name: got.name, from: got.from, computation: 'browser' };
    var s = simplifiedName(el);
    return { name: s.name, from: s.from, computation: 'simplified' };
  }
  function collapsedText(text) { return String(text || '').replace(/\s+/g, ' ').trim(); }
  function renderedForName(el) {
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true });
    var cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
  }
  function contentName(el) {
    var out = '';
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === 1) {
        if (n.closest('[aria-hidden=true]')) continue;
        if (n.tagName === 'IMG') out += ' ' + (n.getAttribute('alt') || '') + ' ';
        else if (n.tagName.toLowerCase() === 'svg') {
          var t = n.querySelector('title');
          if (t) out += ' ' + (t.textContent || '') + ' ';
        }
        continue;
      }
      var p = n.parentElement;
      if (!p || p.closest('[aria-hidden=true],svg,script,style,template,noscript') || !renderedForName(p)) continue;
      out += n.nodeValue;
    }
    return collapsedText(out);
  }
  function simplifiedName(el) {
    var by = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean).map(function (id) {
      var t = document.getElementById(id);
      return t ? t.textContent : '';
    }).join(' ');
    if (collapsedText(by)) return { name: collapsedText(by), from: 'aria-labelledby' };
    var aria = collapsedText(el.getAttribute('aria-label'));
    if (aria) return { name: aria, from: 'aria-label' };
    var tag = el.tagName;
    var type = (el.getAttribute('type') || '').toLowerCase();
    var field = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
    if (tag === 'INPUT' && /^(button|submit|reset)$/.test(type)) {
      var value = collapsedText(el.value);
      if (value) return { name: value, from: 'value' };
      if (type !== 'button') return { name: type === 'submit' ? 'Submit' : 'Reset', from: 'contents' };
    }
    if (tag === 'INPUT' && type === 'image') {
      var alt = collapsedText(el.getAttribute('alt'));
      if (alt) return { name: alt, from: 'alt' };
    }
    if (el.labels && el.labels.length) {
      var labelled = collapsedText(Array.prototype.map.call(el.labels, function (l) { return l.textContent; }).join(' '));
      if (labelled) return { name: labelled, from: 'label' };
    }
    if (!field) {
      var content = contentName(el);
      if (content) return { name: content, from: 'contents' };
    }
    var title = collapsedText(el.getAttribute('title'));
    if (title) return { name: title, from: 'title' };
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      var placeholder = collapsedText(el.getAttribute('placeholder'));
      if (placeholder) return { name: placeholder, from: 'placeholder' };
    }
    return { name: '', from: null };
  }
  function topmostModal() {
    var open = qsa('[aria-modal=true],dialog[open]').filter(function (d) {
      if (!isVisible(d) || isExempt(d)) return false;
      if (d.tagName === 'DIALOG') return d.hasAttribute('open');
      var role = d.getAttribute('role');
      return role === 'dialog' || role === 'alertdialog';
    });
    return open[open.length - 1] || null;
  }
  // Nearest ancestor of `el` (exclusive) up to and including `bound` that actually
  // scrolls vertically. Used to tell "below the fold of its own scroller" apart from
  // "just a tall element on a scrolling page".
  function scrollingAncestor(el, bound) {
    for (var n = el.parentElement; n && n.nodeType === 1; n = n.parentElement) {
      var cs = getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 4) return n;
      if (n === bound) break;
    }
    return null;
  }
  function dataTables() {
    return qsa('table').filter(function (table) {
      if (!isVisible(table) || isExempt(table)) return false;
      if (!table.querySelector('th')) return false;   // a layout table has no header cells
      return bodyRows(table).length >= 2;
    });
  }
  function bodyRows(table) {
    var body = qsa('tbody tr', table);
    if (body.length) return body.filter(function (row) { return !row.querySelector('th'); });
    return qsa('tr', table).filter(function (row) { return !row.querySelector('th'); });
  }
  function hasOwnText(el) {
    for (var i = 0; i < el.childNodes.length; i++) {
      var c = el.childNodes[i];
      if (c.nodeType === 3 && c.textContent.trim()) return true;
    }
    return false;
  }
  function boundaryContrastCues(cs, adjacent) {
    var cues = [];
    var fill = colorAgainst(cs.backgroundColor, adjacent);
    if (fill) cues.push({ kind: 'background', ratio: contrast(fill, adjacent), color: rgbStr(fill) });
    ['Top', 'Right', 'Bottom', 'Left'].forEach(function (side) {
      var width = parseFloat(cs['border' + side + 'Width']) || 0;
      var style = cs['border' + side + 'Style'];
      if (width < 1 || style === 'none' || style === 'hidden') return;
      var paint = colorAgainst(cs['border' + side + 'Color'], adjacent);
      if (paint) cues.push({ kind: 'border' + side, ratio: contrast(paint, adjacent), color: rgbStr(paint), width: width });
    });
    var outlineWidth = parseFloat(cs.outlineWidth) || 0;
    if (outlineWidth >= 1 && cs.outlineStyle !== 'none' && cs.outlineStyle !== 'hidden' && cs.outlineStyle !== 'auto') {
      var outline = colorAgainst(cs.outlineColor, adjacent);
      if (outline) cues.push({ kind: 'outline', ratio: contrast(outline, adjacent), color: rgbStr(outline), width: outlineWidth });
    }
    return cues;
  }
  function cssIconGraphics(control) {
    var out = { masks: [], images: [], glyphs: 0, strokes: 0, media: qsa('img,picture,canvas,video,input[type=image]', control).some(isVisible), selfMasked: false };
    [control].concat(qsa('*', control)).forEach(function (node) {
      if (node.closest('svg') || !isVisible(node)) return;
      [null, '::before', '::after'].forEach(function (pseudo) {
        var cs = getComputedStyle(node, pseudo);
        if (pseudo && (cs.content === 'none' || cs.content === 'normal' || cs.display === 'none')) return;
        var mask = cs.maskImage || cs.webkitMaskImage;
        if (mask && mask !== 'none') {
          out.masks.push(cs.backgroundColor);
          if (node === control && !pseudo) out.selfMasked = true;
          return;
        }
        if ((cs.backgroundImage && cs.backgroundImage !== 'none') || (pseudo && /^url\(/.test(cs.content))) out.images.push(pseudo ? cssPath(node) + pseudo : cssPath(node));
        if (pseudo && /^"[^"]+"/.test(cs.content)) out.glyphs++;
        if ((node !== control || pseudo) && ['Top', 'Right', 'Bottom', 'Left'].some(function (side) {
          return (parseFloat(cs['border' + side + 'Width']) || 0) > 0 && !/^(none|hidden)$/.test(cs['border' + side + 'Style']);
        })) out.strokes++;
      });
    });
    return out;
  }
  function forcedIconSignal(ctx, control, drawn) {
    if (drawn.media || drawn.glyphs || drawn.strokes) return;
    if (!control.getAttribute('aria-label') && !control.getAttribute('aria-labelledby') && !control.getAttribute('title')) return;
    var rect = control.getBoundingClientRect();
    if (Math.max(rect.width, rect.height) > 96) return;
    if (drawn.images.length) {
      ctx.findings.push(mk('nonTextContrast', 'Risk', 'needs-visual', cssPath(control),
        'Under forced colors this icon-only control shows only a background image, which keeps its own colours while the surface turns to the system Canvas colour.',
        { forcedColors: true, images: drawn.images.slice(0, 4) }, { min: cfgNumber(ctx.cfg.contrast.nonText, 3) }, rectOf(control),
        'Draw the icon as inline SVG with fill="currentColor", or under @media (forced-colors: active) give it a system colour (ButtonText); pixel-check the image against Canvas.'));
      return;
    }
    ctx.findings.push(mk('nonTextContrast', 'Fail', 'auto-measured', cssPath(control),
      'Icon-only control paints no icon under forced colors: no SVG, glyph, image, mask, or bordered shape is left once gradients, background fills, and shadows are removed.',
      { forcedColors: true, iconPaint: 'none' }, { min: cfgNumber(ctx.cfg.contrast.nonText, 3) }, rectOf(control),
      'Draw the icon as inline SVG with fill="currentColor" (or a mask whose background-color is ButtonText under @media (forced-colors: active)), so the system palette paints it.'));
  }
  function iconContrastPaints(control, surface, masks) {
    var paints = {};
    var symbol = (control.innerText || '').trim();
    if (symbol && !/[\p{L}\p{N}]/u.test(symbol)) add(getComputedStyle(control).color, 1, 'symbol');
    (masks || []).forEach(function (color) { add(color, 1, 'mask'); });
    qsa('svg path,svg circle,svg rect,svg ellipse,svg line,svg polyline,svg polygon,svg text,svg use', control).forEach(function (node) {
      if (!isVisible(node)) return;
      var cs = getComputedStyle(node);
      var stroked = (parseFloat(cs.strokeWidth) || 0) > 0 && cs.stroke && cs.stroke !== 'none';
      if (!stroked || hasFillArea(node)) add(cs.fill, finiteOr(parseFloat(cs.fillOpacity), 1), 'fill');
      if (stroked) add(cs.stroke, finiteOr(parseFloat(cs.strokeOpacity), 1), 'stroke');
    });
    return Object.keys(paints).map(function (key) { return paints[key]; });

    function add(value, opacity, kind) {
      if (!value || value === 'none') return;
      var parsed = parseColor(value);
      if (!parsed) return;
      parsed[3] *= opacity;
      if (parsed[3] <= 0.05) return;
      var rgb = parsed[3] < 1 ? composite(parsed, surface) : parsed.slice(0, 3);
      var key = rgb.map(function (channel) { return Math.round(channel); }).join(',');
      if (!paints[key]) paints[key] = { kind: kind, color: rgbStr(rgb), ratio: contrast(rgb, surface) };
    }
  }
  function hasFillArea(node) {
    if (typeof node.isPointInFill !== 'function' || typeof node.getBBox !== 'function') return true;
    try {
      var box = node.getBBox();
      var hits = 0;
      for (var i = 0; i < 7; i++) {
        for (var j = 0; j < 7; j++) {
          if (node.isPointInFill(new DOMPoint(box.x + box.width * (i + 0.5) / 7, box.y + box.height * (j + 0.31) / 7)) && ++hits > 1) return true;
        }
      }
      return false;
    } catch (e) { return true; }
  }
  function contrastEvidence(items, max) {
    return items.slice(0, max).map(function (item) {
      var evidence = {};
      Object.keys(item).forEach(function (key) { evidence[key] = key === 'ratio' ? round2(item[key]) : item[key]; });
      return evidence;
    });
  }
  function surroundingTextElement(container, excluded) {
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (excluded.contains(node)) return NodeFilter.FILTER_REJECT;
        if (!/[\p{L}\p{N}]/u.test(node.textContent || '')) return NodeFilter.FILTER_REJECT;
        var parent = node.parentElement;
        return parent && isVisible(parent) && !isExempt(parent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var node = walker.nextNode();
    return node ? node.parentElement : null;
  }
  function hasPersistentLinkCue(link, peer) {
    var cs = getComputedStyle(link);
    var peerStyle = getComputedStyle(peer);
    if (cs.textDecorationLine && cs.textDecorationLine !== 'none') return true;
    if (qsa('svg,img', link).some(isVisible)) return true;
    if (Math.abs((parseInt(cs.fontWeight, 10) || 400) - (parseInt(peerStyle.fontWeight, 10) || 400)) >= 100) return true;
    if (cs.fontStyle !== peerStyle.fontStyle) return true;
    var peerBg = effectiveBg(peer).rgb;
    var linkBg = colorAgainst(cs.backgroundColor, peerBg);
    if (linkBg && contrast(linkBg, peerBg) > 1.1) return true;
    return ['Top', 'Right', 'Bottom', 'Left'].some(function (side) {
      var width = parseFloat(cs['border' + side + 'Width']) || 0;
      return width >= 1 && cs['border' + side + 'Style'] !== 'none' && cs['border' + side + 'Style'] !== 'hidden';
    });
  }
  function renderedForeground(el) {
    var color = parseColor(getComputedStyle(el).color);
    if (!color) return null;
    var bg = effectiveBg(el).rgb;
    return color[3] < 1 ? composite(color, bg) : color.slice(0, 3);
  }
  function rgbDistance(a, b) {
    var dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return Math.sqrt(dr * dr + dg * dg + db * db);
  }
  function colorAgainst(value, background) {
    var parsed = parseColor(value);
    if (!parsed || parsed[3] <= 0.05) return null;
    return parsed[3] < 1 ? composite(parsed, background) : parsed.slice(0, 3);
  }
  function bodyTextCandidates(ctx) {
    if (ctx.bodyTextCandidates) return ctx.bodyTextCandidates;
    var cfg = ctx.cfg.polish || {};
    var minChars = cfgNumber(cfg.bodyTextMinChars, 40);
    var minLines = cfgNumber(cfg.bodyTextMinLines, 3);
    ctx.bodyTextCandidates = qsa('p,li,dd,dt,blockquote').map(function (el) {
      if (!isVisible(el) || isExempt(el) || el.closest('nav,[role=navigation],[role=menu],[role=toolbar],form,table,pre,code')) return null;
      var text = (el.innerText || el.textContent || '').trim();
      var chars = Array.from(text).filter(function (char) { return /[\p{L}\p{N}]/u.test(char); }).length;
      if (chars < minChars) return null;
      var lines = renderedTextLines(el);
      if (lines < minLines) return null;
      return { el: el, style: getComputedStyle(el), chars: chars, lines: lines };
    }).filter(Boolean);
    return ctx.bodyTextCandidates;
  }
  function renderedTextLines(el) {
    var range = document.createRange();
    range.selectNodeContents(el);
    var tops = [];
    Array.prototype.forEach.call(range.getClientRects(), function (rect) {
      if (rect.width < 1 || rect.height < 1) return;
      if (!tops.some(function (top) { return Math.abs(top - rect.top) < 2; })) tops.push(rect.top);
    });
    if (range.detach) range.detach();
    return tops.length;
  }
  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (parseFloat(cs.opacity) < 0.05) return false;
    // A display:contents element has no box of its own; what it shows depends on its parent.
    if (cs.display === 'contents') return isVisible(el.parentElement);
    // Under a display:none ancestor or content-visibility:hidden the element keeps its own
    // computed display but renders nothing (a closed drawer or menu).
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true });
    return el.getClientRects().length > 0;
  }
  function isExempt(el) {
    if (!el) return true;
    if (el.closest('[aria-hidden=true],[inert],[hidden]')) return true;
    if (el.matches && el.matches('[disabled],[aria-disabled=true]')) return true;
    var cs = getComputedStyle(el);
    // sr-only / visually-hidden 1px clip pattern
    var r = el.getBoundingClientRect();
    if ((cs.position === 'absolute') && r.width <= 1 && r.height <= 1 && /(hidden|clip)/.test(cs.overflow)) return true;
    if (cs.clipPath && cs.clipPath.indexOf('inset(50%)') >= 0) return true;
    return false;
  }
  // A computed color is not always `rgb()`. Chrome returns modern color functions verbatim, and
  // Tailwind v4 emits `oklab()`/`oklch()` for every palette entry — so a build on it used to hand
  // every colour rule an unparseable string. That does not surface as a failure: `null` reads as
  // "no colour here", so contrast checks silently skipped and a modal backdrop measured as absent
  // while it was painting correctly. Anything Chrome can compute has to be readable here.
  function srgbFromLinear(c) {
    var v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(v * 255)));
  }
  function oklabToRgb(L, a, b) {
    var l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    var m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    var s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    var l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
    return [
      srgbFromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
      srgbFromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
      srgbFromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)
    ];
  }
  /** `12`, `50%`, `none` → number. `none` is CSS Color 4 for "missing", which behaves as 0. */
  function colorComponent(token, percentBasis) {
    if (token == null || token === 'none') return 0;
    var value = parseFloat(token);
    if (isNaN(value)) return 0;
    return token.indexOf('%') >= 0 ? (value / 100) * percentBasis : value;
  }
  function splitColorArgs(body) {
    var parts = body.split('/');
    return {
      channels: parts[0].trim().split(/[\s,]+/).filter(Boolean),
      alpha: parts.length > 1 ? parts[1].trim() : null
    };
  }
  function parseColor(s) {
    if (!s) return null;
    var m = s.match(/rgba?\(([^)]+)\)/);
    if (m) {
      var parts = m[1].split(/[,\s/]+/).map(parseFloat).filter(function (x) { return !isNaN(x); });
      if (parts.length < 3) return null;
      return [parts[0], parts[1], parts[2], parts.length >= 4 ? parts[3] : 1];
    }
    // `transparent` computes to rgba(0,0,0,0) in Chrome, so it never reaches here; a keyword that
    // did would be unreadable anyway and `null` is the honest answer for it.
    var lab = s.match(/^\s*okla(?:b)\(([^)]+)\)\s*$/i);
    var lch = s.match(/^\s*oklch\(([^)]+)\)\s*$/i);
    if (lab || lch) {
      var args = splitColorArgs((lab || lch)[1]);
      if (args.channels.length < 3) return null;
      var L = colorComponent(args.channels[0], 1);
      var alpha = args.alpha == null ? 1 : colorComponent(args.alpha, 1);
      var rgb;
      if (lab) {
        // a/b are ±0.4 at 100% (CSS Color 4).
        rgb = oklabToRgb(L, colorComponent(args.channels[1], 0.4), colorComponent(args.channels[2], 0.4));
      } else {
        var chroma = colorComponent(args.channels[1], 0.4);
        var hueToken = args.channels[2];
        var hue = hueToken === 'none' ? 0 : parseFloat(hueToken) || 0;
        var rad = (hue * Math.PI) / 180;
        rgb = oklabToRgb(L, chroma * Math.cos(rad), chroma * Math.sin(rad));
      }
      return [rgb[0], rgb[1], rgb[2], alpha];
    }
    var srgb = s.match(/^\s*color\(\s*srgb\s+([^)]+)\)\s*$/i);
    if (srgb) {
      var srgbArgs = splitColorArgs(srgb[1]);
      if (srgbArgs.channels.length < 3) return null;
      var channel = function (token) {
        return Math.max(0, Math.min(255, Math.round(colorComponent(token, 1) * 255)));
      };
      return [
        channel(srgbArgs.channels[0]),
        channel(srgbArgs.channels[1]),
        channel(srgbArgs.channels[2]),
        srgbArgs.alpha == null ? 1 : colorComponent(srgbArgs.alpha, 1)
      ];
    }
    return canvasColor(s);
  }
  // lab(), lch(), color(display-p3 …) and the rest: a 1px canvas converts anything Chrome can
  // paint into sRGB, as pointer-probe.js does.
  var colorCanvas = null;
  function canvasColor(value) {
    if (!root.CSS || !CSS.supports('color', value)) return null;
    try {
      if (!colorCanvas) {
        var canvas = document.createElement('canvas');
        canvas.width = 1; canvas.height = 1;
        colorCanvas = canvas.getContext('2d', { willReadFrequently: true });
      }
      colorCanvas.clearRect(0, 0, 1, 1);
      colorCanvas.fillStyle = value;
      colorCanvas.fillRect(0, 0, 1, 1);
      var data = colorCanvas.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2], data[3] / 255];
    } catch (e) { return null; }
  }
  function composite(fg, bg) { // src-over, fg has alpha
    var a = fg[3];
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
  }
  function contrastBg(el, pseudoStyle) {
    var bg = effectiveBg(el);
    var paintReason = complexPaintReason(el, pseudoStyle);
    if (!paintReason) return bg;
    return {
      rgb: bg.rgb,
      indeterminate: true,
      reason: [bg.reason, paintReason].filter(Boolean).join('; ')
    };
  }
  function complexPaintReason(el, pseudoStyle) {
    var pseudoReason = stylePaintReason(pseudoStyle, 'placeholder pseudo-element', false);
    if (pseudoReason) return pseudoReason;
    var n = el;
    while (n && n.nodeType === 1) {
      var reason = stylePaintReason(getComputedStyle(n), n.tagName.toLowerCase(), true);
      if (reason) return reason;
      n = n.parentElement;
    }
    return null;
  }
  function stylePaintReason(cs, label, includeOpacity) {
    if (!cs) return null;
    var opacity = parseFloat(cs.opacity);
    if (includeOpacity && Number.isFinite(opacity) && opacity >= 0.05 && opacity < 1) return 'opacity on ' + label;
    if (cs.filter && cs.filter !== 'none') return 'filter on ' + label;
    if ((cs.backdropFilter && cs.backdropFilter !== 'none') ||
        (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== 'none')) return 'backdrop-filter on ' + label;
    if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return 'mix-blend-mode on ' + label;
    if (cs.boxShadow && /\binset\b/.test(cs.boxShadow)) return 'inset box-shadow on ' + label;
    var maskImage = cs.maskImage || cs.webkitMaskImage;
    if (maskImage && maskImage !== 'none') return 'mask-image on ' + label;
    return null;
  }
  function effectiveBg(el) {
    var indeterminate = false, reason = null;
    var acc = null; // accumulated translucent layers from el upward
    var n = el;
    while (n && n.nodeType === 1) {
      var cs = getComputedStyle(n);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') { indeterminate = true; reason = 'background-image/gradient on ' + n.tagName.toLowerCase(); }
      if (cs.backdropFilter && cs.backdropFilter !== 'none') { indeterminate = true; reason = 'backdrop-filter'; }
      var c = parseColor(cs.backgroundColor);
      if (c && c[3] > 0) {
        if (c[3] >= 0.999) {
          var base = c.slice(0, 3);
          return { rgb: acc ? compositeStack(acc, base) : base, indeterminate: indeterminate, reason: reason };
        } else {
          acc = acc ? acc.concat([c]) : [c];
        }
      }
      n = n.parentElement;
    }
    var white = [255, 255, 255];
    return { rgb: acc ? compositeStack(acc, white) : white, indeterminate: indeterminate, reason: reason };
  }
  function compositeStack(layers, base) {
    // layers ordered nearest-first; composite from base up
    var out = base.slice();
    for (var i = layers.length - 1; i >= 0; i--) out = composite(layers[i], out);
    return out;
  }
  function srgb(c) { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function luminance(rgb) { return 0.2126 * srgb(rgb[0]) + 0.7152 * srgb(rgb[1]) + 0.0722 * srgb(rgb[2]); }
  function contrast(a, b) { var L1 = luminance(a), L2 = luminance(b), hi = Math.max(L1, L2), lo = Math.min(L1, L2); return (hi + 0.05) / (lo + 0.05); }
  function saturation(rgb) {
    var r = rgb[0] / 255, g = rgb[1] / 255, b = rgb[2] / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx === 0) return 0;
    var l = (mx + mn) / 2;
    var d = mx - mn;
    if (d === 0) return 0;
    return l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  }
  function hueBucket(rgb) {
    var r = rgb[0] / 255, g = rgb[1] / 255, b = rgb[2] / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d < 0.12) return null; // near-gray, not an accent
    var h;
    if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
    h = Math.round(h * 60); if (h < 0) h += 360;
    return Math.round(h / 30) * 30; // 30deg buckets
  }
  function intersect(a, b) {
    var x = Math.max(a.left, b.left), y = Math.max(a.top, b.top);
    var x2 = Math.min(a.right, b.right), y2 = Math.min(a.bottom, b.bottom);
    if (x2 <= x || y2 <= y) return null;
    return { x: x, y: y, w: x2 - x, h: y2 - y };
  }
  function insideHorizontalScroller(el) {
    for (var parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      var style = getComputedStyle(parent);
      if (/(auto|scroll)/.test(style.overflowX) && parent.scrollWidth > parent.clientWidth + 1) return true;
    }
    return false;
  }
  function rectOf(el) { var r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; }
  function round2(x) { return Math.round(x * 100) / 100; }
  function finiteOr(value, fallback) { return Number.isFinite(value) ? value : fallback; }
  // An explicit 0 in the config is a setting, not a missing value.
  function cfgNumber(value, fallback) { return value == null || value === '' ? fallback : finiteOr(Number(value), fallback); }
  function rgbStr(rgb) { return 'rgb(' + rgb.map(Math.round).join(',') + ')'; }
  function zIndexOf(el, fallback) { var z = parseInt(getComputedStyle(el).zIndex, 10); return isNaN(z) ? fallback : z; }
  function brandFix(bg) {
    // suggest brand-correct foregrounds for common social buttons
    var hex = rgbToHex(bg);
    var BRAND = { '#fee500': 'Kakao spec: #191919 text on #FEE500.', '#ffe600': 'Kakao spec: #191919 text on #FEE500.', '#03c75a': 'Naver spec: #FFFFFF text on #03C75A.' };
    return BRAND[hex] || null;
  }
  function rgbToHex(rgb) { return '#' + rgb.map(function (c) { return ('0' + Math.round(c).toString(16)).slice(-2); }).join(''); }
  function describe(node) { return node && node.nodeType === 1 ? cssPath(node) : String(node); }
  // The same selector shape as cssPath in keyboard-probe.js and pointer-probe.js: the runner
  // compares probe selectors with these (focusTrapLeak clearing, baseline keys). A selector
  // names one element: an id anchors it only when no other element shares the id, and the
  // six-step suffix stands only when nothing else matches it.
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return String(el);
    if (runPaths && runPaths.byElement.has(el)) return runPaths.byElement.get(el);
    var parts = [];
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.id && matchesOne('#' + CSS.escape(n.id))) { parts.unshift('#' + CSS.escape(n.id)); break; }
      var sel = n.tagName.toLowerCase();
      var cls = (n.className && typeof n.className === 'string') ? n.className.trim().split(/\s+/).slice(0, 2).filter(Boolean) : [];
      if (cls.length) sel += '.' + cls.map(CSS.escape).join('.');
      var parent = n.parentElement;
      if (parent) {
        var nth = nthOfType(parent);
        if (nth.counts[n.tagName] > 1) sel += ':nth-of-type(' + nth.index.get(n) + ')';
      }
      parts.unshift(sel);
      if (parts.length === 6 && parent && matchesOne(parts.join(' > '))) break;
    }
    var path = parts.join(' > ');
    if (runPaths) { runPaths.owners.set(path, el); runPaths.byElement.set(el, path); }
    return path;
  }
  // Within one run the DOM cannot change, so each selector is counted once: copies of one
  // component share their six-step suffix, and counting it per copy made long lists quadratic.
  function matchesOne(selector) {
    if (runPaths && runPaths.single.has(selector)) return runPaths.single.get(selector);
    var one;
    try { one = document.querySelectorAll(selector).length === 1; } catch (e) { one = false; }
    if (runPaths) runPaths.single.set(selector, one);
    return one;
  }
  // Same-tag positions per parent, counted once: filtering a parent's children on every call made
  // reporting on a long flat list quadratic. The cache lives only inside one synchronous audit
  // run, when the DOM cannot change; cssPath called between runs (the layout-shift observer)
  // counts afresh, because a list can be swapped for another of the same length meanwhile.
  var nthCache = new WeakMap();
  var nthCacheOn = false;
  function nthOfType(parent) {
    var info = nthCacheOn ? nthCache.get(parent) : null;
    if (info && info.length === parent.children.length) return info;
    info = { length: parent.children.length, counts: {}, index: new Map() };
    for (var i = 0; i < parent.children.length; i++) {
      var child = parent.children[i];
      info.counts[child.tagName] = (info.counts[child.tagName] || 0) + 1;
      info.index.set(child, info.counts[child.tagName]);
    }
    if (nthCacheOn) nthCache.set(parent, info);
    return info;
  }
  // Selectors made in this audit run: `owners` maps each to its element, so a whitelist judges
  // the finding's own element. Outside a run it is null and the selector is resolved instead.
  var runPaths = null;
  // A finding is whitelisted when its own element matches, or sits inside, a whitelist
  // selector's subtree, so a whitelist of `.btn` suppresses findings on every `.btn` and their
  // contents. Page-level findings whose selector is 'html' are only suppressed by a selector
  // that matches <html>.
  function whitelisted(finding, sel) {
    try {
      var el = runPaths && runPaths.owners.get(finding.selector);
      if (!el) {
        var all = document.querySelectorAll(finding.selector);
        el = all.length === 1 ? all[0] : null;
      }
      return !!(el && el.closest(sel));
    } catch (e) { return false; }
  }
  // Baseline entries match by element: an entry whose selector names exactly one element also
  // matches that element's selector in the current shape, so entries written in an older shape
  // (`button#save`, a full path) keep working. An invalid or ambiguous selector matches only
  // as the same string.
  function baselineWithAliases(baseline) {
    var out = [];
    (Array.isArray(baseline) ? baseline : []).forEach(function (entry) {
      if (!entry || typeof entry !== 'object') return;
      out.push(entry);
      if (typeof entry.selector !== 'string' || !entry.selector) return;
      var all;
      try { all = document.querySelectorAll(entry.selector); } catch (e) { return; }
      if (all.length !== 1) return;
      var current = cssPath(all[0]);
      if (current !== entry.selector) out.push({ rule: entry.rule, selector: current });
    });
    return out;
  }
  function mk(rule, severity, confidence, selector, message, measured, threshold, rect, suggestedFix) {
    return { rule: rule, severity: severity, confidence: confidence, selector: selector, message: message,
      measured: measured || {}, threshold: threshold || {}, rect: rect || null, suggestedFix: suggestedFix || null };
  }
  function merge(a, b) {
    var out = {};
    Object.keys(a).forEach(function (k) { out[k] = a[k]; });
    Object.keys(b || {}).forEach(function (k) {
      if (a[k] && typeof a[k] === 'object' && !Array.isArray(a[k]) && b[k] && typeof b[k] === 'object') out[k] = merge(a[k], b[k]);
      else out[k] = b[k];
    });
    return out;
  }

  root.__uiAudit = audit;
  root.__uiAuditBaselineAliases = baselineWithAliases;
  root.__uiAuditNameTargets = nameTargets;
  root.__uiAuditReceiveNames = function (els, names) { receiveNames(els, names); return { received: els.length }; };
})(typeof window !== 'undefined' ? window : this);
