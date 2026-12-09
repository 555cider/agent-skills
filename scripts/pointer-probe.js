/*
 * Shared pointer-hover inspection helpers for ui-audit.
 *
 * This file only plans targets and compares rendered styles. The runners must
 * supply trusted pointer movement through Playwright or CDP; dispatching a
 * synthetic mouseover event is not evidence that CSS :hover actually rendered.
 */
(function (root) {
  'use strict';

  var TARGETS = 'button,a[href],[role=button],[role=link],[role=menuitem],[role=tab],input,[onclick],summary';
  var GROUPS = 'form,[role=search],[role=toolbar],nav,[role=tablist],[role=menu]';
  var VISUAL_PROPS = [
    'color', 'backgroundColor', 'backgroundImage',
    'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'boxShadow', 'outlineColor', 'outlineStyle', 'outlineWidth',
    'textDecorationColor', 'textDecorationLine', 'textDecorationStyle',
    'opacity', 'filter', 'transform', 'fontWeight'
  ];

  function qsa(selector, rootNode) {
    try { return Array.prototype.slice.call((rootNode || document).querySelectorAll(selector)); }
    catch (error) { return []; }
  }

  function visible(el) {
    if (!el || el.nodeType !== 1) return false;
    for (var details = el.closest('details:not([open])'); details; details = details.parentElement && details.parentElement.closest('details:not([open])')) {
      var summary = details.querySelector(':scope > summary');
      if (!summary || !summary.contains(el)) return false;
    }
    var style = getComputedStyle(el);
    var rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' &&
      style.visibility !== 'collapse' && parseFloat(style.opacity) >= 0.05 &&
      rect.width > 0 && rect.height > 0;
  }

  function candidate(el) {
    if (!visible(el) || el.closest('[hidden],[inert],[aria-hidden=true]')) return false;
    if (el.matches('[disabled],[aria-disabled=true]')) return false;
    if (getComputedStyle(el).pointerEvents === 'none') return false;
    if (el.tagName === 'INPUT') {
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      if (['button', 'submit', 'reset'].indexOf(type) < 0) return false;
    }
    var ancestor = el.parentElement && el.parentElement.closest(TARGETS);
    return !ancestor;
  }

  function whitelisted(el, selectors) {
    return (selectors || []).some(function (selector) {
      try { return !!el.closest(selector); } catch (error) { return false; }
    });
  }

  // The same selector shape as cssPath in audit.js: an id anchors only when no other element
  // shares it, and the six-step suffix stands only when nothing else matches it, so two copies
  // of one component never share a selector.
  function matchesOne(selector) {
    try { return document.querySelectorAll(selector).length === 1; } catch (error) { return false; }
  }

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return String(el);
    var parts = [];
    for (var node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.id && matchesOne('#' + CSS.escape(node.id))) { parts.unshift('#' + CSS.escape(node.id)); break; }
      var part = node.tagName.toLowerCase();
      var classes = typeof node.className === 'string'
        ? node.className.trim().split(/\s+/).slice(0, 2).filter(Boolean) : [];
      if (classes.length) part += '.' + classes.map(CSS.escape).join('.');
      var parent = node.parentElement;
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (child) {
          return child.tagName === node.tagName;
        });
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      if (parts.length === 6 && parent && matchesOne(parts.join(' > '))) break;
    }
    return parts.join(' > ');
  }

  // Planned targets by selector: the runner names a target by its selector, and a hover can
  // re-render the page so that the selector no longer resolves to the planned element.
  var planned = {};
  function plannedTarget(selector) {
    var el = planned[selector];
    if (el && el.isConnected) return el;
    var all = qsa(selector);
    return all.length === 1 ? all[0] : null;
  }

  function rect(el) {
    var value = el.getBoundingClientRect();
    return { x: Math.round(value.left), y: Math.round(value.top),
      w: Math.round(value.width), h: Math.round(value.height) };
  }

  function edgeGap(a, b) {
    var dx = Math.max(0, Math.max(a.left - b.right, b.left - a.right));
    var dy = Math.max(0, Math.max(a.top - b.bottom, b.top - a.bottom));
    if (dx && dy) return Math.sqrt(dx * dx + dy * dy);
    return dx + dy;
  }

  function denseInfo(el, all, denseGapPx) {
    var group = el.closest(GROUPS);
    var sameGroup = group && all.some(function (other) {
      return other !== el && other.closest(GROUPS) === group;
    });
    var ownRect = el.getBoundingClientRect();
    var nearest = Infinity;
    all.forEach(function (other) {
      if (other === el) return;
      nearest = Math.min(nearest, edgeGap(ownRect, other.getBoundingClientRect()));
    });
    return {
      dense: !!sameGroup || nearest <= denseGapPx,
      sameSemanticGroup: !!sameGroup,
      nearestInteractiveGapPx: isFinite(nearest) ? Math.round(nearest * 100) / 100 : null,
      groupSelector: sameGroup ? cssPath(group) : null
    };
  }

  function styleValue(style) {
    var out = {};
    VISUAL_PROPS.forEach(function (property) { out[property] = style[property]; });
    out.content = style.content;
    return out;
  }

  function fingerprint(el) {
    var nodes = [{ key: 'self', node: el }];
    qsa('*', el).filter(visible).slice(0, 20).forEach(function (node, index) {
      nodes.push({ key: 'descendant:' + index + ':' + cssPath(node), node: node });
    });
    var parent = el.parentElement;
    for (var depth = 1; parent && depth <= 2; depth++, parent = parent.parentElement) {
      nodes.push({ key: 'ancestor:' + depth + ':' + cssPath(parent), node: parent });
    }
    var values = {};
    nodes.forEach(function (entry) {
      values[entry.key] = {
        normal: styleValue(getComputedStyle(entry.node)),
        before: styleValue(getComputedStyle(entry.node, '::before')),
        after: styleValue(getComputedStyle(entry.node, '::after'))
      };
    });
    return values;
  }

  function visibleTooltipSelectors(el) {
    var described = (el.getAttribute('aria-describedby') || '').trim().split(/\s+/).filter(Boolean);
    var tooltips = qsa('[role=tooltip]').concat(described.map(function (id) {
      return document.getElementById(id);
    }).filter(Boolean));
    var seen = {};
    return tooltips.filter(visible).map(cssPath).filter(function (selector) {
      if (seen[selector]) return false;
      seen[selector] = true;
      return true;
    }).sort();
  }

  // ---- (unit H) hover state checks: layout shift, state contrast, icon tooltip ----
  // The rest state of each target is kept here between prepare() and inspect() so the
  // runner does not ship element geometry back and forth through JSON.
  var pending = null;
  var contrastMin = { normal: 4.5, large: 3 };
  var ICON_BUTTONS = 'button,[role=button]';
  var colorCanvas = null;

  function exemptReason(el, name) {
    var holder = el.closest('[data-ui-audit-' + name + '-exempt]');
    return holder ? String(holder.getAttribute('data-ui-audit-' + name + '-exempt') || '').trim() : '';
  }

  // A CSS transition is the path to a hover state, not the state. Finishing it reads the
  // state the user ends up seeing and stops a neighbour's hover-out from moving the next target.
  // Scope: the target's row (siblings and descendants) and its ancestors (a tr or card that
  // changes on hover), for this target and the previous one.
  var lastTarget = null;
  function finishTransitions(el) {
    if (!document.getAnimations || typeof root.CSSTransition === 'undefined') return;
    var targets = [el, lastTarget].filter(function (node) { return node && node.isConnected; });
    document.getAnimations().forEach(function (animation) {
      if (!(animation instanceof root.CSSTransition) || animation.playState === 'finished') return;
      var target = animation.effect && animation.effect.target;
      if (!target || !targets.some(function (node) {
        return (node.parentElement || node).contains(target) || target.contains(node);
      })) return;
      try { animation.finish(); } catch (error) { /* an infinite transition cannot finish */ }
    });
    if (el) lastTarget = el;
  }

  // An element moved by its own running animation (a pulse, a spinner) moves with or without
  // the pointer; transitions are the hover path and are finished before reading.
  function animating(node) {
    if (!node || !node.getAnimations) return false;
    return node.getAnimations().some(function (animation) {
      return animation.playState === 'running' &&
        !(typeof root.CSSTransition !== 'undefined' && animation instanceof root.CSSTransition);
    });
  }

  // Computed colours arrive as rgb()/rgba() or, for modern colour functions, verbatim;
  // a 1px canvas converts anything Chrome can paint into sRGB without a parser per syntax.
  function parseColor(value) {
    if (!value) return null;
    var match = /rgba?\(([^)]+)\)/.exec(value);
    if (match) {
      var parts = match[1].split(/[,\s/]+/).map(parseFloat).filter(function (x) { return !isNaN(x); });
      if (parts.length < 3) return null;
      return [parts[0], parts[1], parts[2], parts.length >= 4 ? parts[3] : 1];
    }
    try {
      if (!colorCanvas) {
        var canvas = document.createElement('canvas');
        canvas.width = 1; canvas.height = 1;
        colorCanvas = canvas.getContext('2d', { willReadFrequently: true });
      }
      colorCanvas.clearRect(0, 0, 1, 1);
      colorCanvas.fillStyle = 'rgba(0,0,0,0)';
      colorCanvas.fillStyle = value;
      colorCanvas.fillRect(0, 0, 1, 1);
      var data = colorCanvas.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2], data[3] / 255];
    } catch (error) { return null; }
  }
  function composite(fg, bg) {
    var a = fg[3];
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
  }
  function mix(inner, backdrop, alpha) {
    return [inner[0] * alpha + backdrop[0] * (1 - alpha), inner[1] * alpha + backdrop[1] * (1 - alpha),
      inner[2] * alpha + backdrop[2] * (1 - alpha)];
  }
  function channel(c) { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function luminance(rgb) { return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]); }
  function contrastRatio(a, b) {
    var hi = Math.max(luminance(a), luminance(b)), lo = Math.min(luminance(a), luminance(b));
    return (hi + 0.05) / (lo + 0.05);
  }
  function rgbText(rgb) { return 'rgb(' + rgb.map(Math.round).join(',') + ')'; }
  function round2(x) { return Math.round(x * 100) / 100; }

  // Paint reasons follow effectiveContrast: a background image only counts up to the first
  // opaque background, the other treatments anywhere in the chain. `rest` adds the two that
  // effectiveContrast also treats as unresolved (opacity, inset shadow), so the rest pass can
  // tell which text that rule already sent to review. The hover pass resolves opacity exactly
  // and ignores inset shadows, the usual way a hover ring is drawn.
  function paintReason(chain, rest) {
    var opaqueSeen = false;
    for (var i = 0; i < chain.length; i++) {
      var cs = getComputedStyle(chain[i]);
      var tag = chain[i].tagName.toLowerCase();
      if (!opaqueSeen && cs.backgroundImage && cs.backgroundImage !== 'none') return 'background-image on ' + tag;
      var bg = parseColor(cs.backgroundColor);
      if (bg && bg[3] >= 0.999) opaqueSeen = true;
      if (cs.filter && cs.filter !== 'none') return 'filter on ' + tag;
      if ((cs.backdropFilter && cs.backdropFilter !== 'none') ||
          (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== 'none')) return 'backdrop-filter on ' + tag;
      if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return 'mix-blend-mode on ' + tag;
      var maskImage = cs.maskImage || cs.webkitMaskImage;
      if (maskImage && maskImage !== 'none') return 'mask-image on ' + tag;
      if (rest) {
        var opacity = parseFloat(cs.opacity);
        if (opacity >= 0.05 && opacity < 1) return 'opacity on ' + tag;
        if (cs.boxShadow && /\binset\b/.test(cs.boxShadow)) return 'inset box-shadow on ' + tag;
      }
    }
    return null;
  }

  // Group opacity composites the whole subtree over what lies behind it, so the text pixel
  // and the background pixel are both rendered from the root down.
  function renderPixel(chain, fg) {
    var at = function (index, backdrop) {
      var cs = getComputedStyle(chain[index]);
      var bg = parseColor(cs.backgroundColor);
      var own = bg && bg[3] > 0 ? composite(bg, backdrop) : backdrop;
      var inner = index === 0 ? (fg ? composite(fg, own) : own) : at(index - 1, own);
      var opacity = parseFloat(cs.opacity);
      return opacity < 1 ? mix(inner, backdrop, opacity) : inner;
    };
    return at(chain.length - 1, [255, 255, 255]);
  }

  function textContrast(el, rest) {
    var chain = [];
    for (var node = el; node && node.nodeType === 1; node = node.parentElement) chain.push(node);
    var cs = getComputedStyle(el);
    var fg = parseColor(cs.color);
    if (!fg) return null;
    var px = parseFloat(cs.fontSize);
    var bold = (parseInt(cs.fontWeight, 10) || 400) >= 700;
    var large = px >= 24 || (px >= 18.66 && bold);
    var min = large ? contrastMin.large : contrastMin.normal;
    var textPixel = renderPixel(chain, fg);
    var backgroundPixel = renderPixel(chain, null);
    return {
      ratio: contrastRatio(textPixel, backgroundPixel), min: min, fontPx: px, bold: bold, large: large,
      fg: rgbText(textPixel), bg: rgbText(backgroundPixel), reason: paintReason(chain, rest)
    };
  }

  function textElements(el) {
    var out = [];
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) { return /[\p{L}\p{N}]/u.test(n.textContent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT; }
    });
    var node;
    while ((node = walker.nextNode()) && out.length < 8) {
      var parent = node.parentElement;
      if (parent && out.indexOf(parent) < 0 && visible(parent) && !textHidden(parent)) out.push(parent);
    }
    return out;
  }

  // The sr-only/visually-hidden patterns keep text in innerText but paint none of it.
  function textHidden(el) {
    for (var node = el; node && node.nodeType === 1; node = node.parentElement) {
      // html/body overflow applies to the viewport, and a fixed element (checked below) is not
      // clipped by its ancestors: the walk stops where clipping can no longer reach the text.
      if (node === document.body || node === document.documentElement) return false;
      var cs = getComputedStyle(node);
      var box = node.getBoundingClientRect();
      // A 1px box hides text only when it clips: a zero-width positioning wrapper with visible
      // overflow (an absolutely placed side panel's anchor) still paints its content.
      var clips = /hidden|clip/.test(cs.overflowX + ' ' + cs.overflowY);
      if ((box.width <= 1 || box.height <= 1) && (node === el || clips)) return true;
      if (cs.position === 'absolute' && cs.clip && cs.clip !== 'auto') return true;
      if (cs.clipPath && cs.clipPath.indexOf('inset(50%)') >= 0) return true;
      if (parseFloat(cs.fontSize) === 0) return true;
      if (cs.position === 'fixed') return false;
    }
    return false;
  }

  // An empty button has no icon to explain; emptyInteractiveTarget owns that case.
  function paintsIcon(el) {
    if (el.textContent.trim()) return true;
    if (qsa('*', el).some(visible)) return true;
    var cs = getComputedStyle(el);
    if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
    return ['::before', '::after'].some(function (pseudo) {
      var content = getComputedStyle(el, pseudo).content;
      return content && content !== 'none' && content !== 'normal';
    });
  }

  function iconOnly(el) {
    if (!el.matches(ICON_BUTTONS)) return false;
    return textElements(el).length === 0 && paintsIcon(el);
  }

  // The tooltip's words, for tooltipVerbose: a title string, or a rendered tooltip's text and
  // line count. Help cards and menus (popover, hover layer) carry explanations on purpose and
  // are not measured.
  function titleText(el) {
    var titled = el.closest('[title]');
    if (titled && String(titled.getAttribute('title')).trim()) return String(titled.getAttribute('title'));
    var inner = qsa('[title]', el).filter(function (node) { return String(node.getAttribute('title')).trim(); });
    if (inner.length) return String(inner[0].getAttribute('title'));
    var svgTitle = qsa('svg title', el).filter(function (node) { return node.textContent.trim(); });
    return svgTitle.length ? svgTitle[0].textContent : null;
  }
  function renderedTooltip(node) {
    var cs = getComputedStyle(node);
    var lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2 || 16;
    var box = node.getBoundingClientRect();
    var pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) +
      (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    return { text: node.innerText || node.textContent || '', lines: Math.max(1, Math.round((box.height - pad) / lineHeight)) };
  }

  function titleCue(el) {
    var titled = el.closest('[title]');
    if (titled && String(titled.getAttribute('title')).trim()) return 'title';
    var inner = qsa('[title]', el).filter(function (node) { return String(node.getAttribute('title')).trim(); });
    if (inner.length) return 'title';
    var svgTitle = qsa('svg title', el).filter(function (node) { return node.textContent.trim(); });
    return svgTitle.length ? 'svg-title' : null;
  }

  function openPopovers() {
    return qsa('[popover]').filter(function (node) {
      try { return node.matches(':popover-open') && visible(node); } catch (error) { return false; }
    });
  }

  function tooltipCue(selector) {
    var el = plannedTarget(selector);
    return el ? tooltipCueOf(el) : null;
  }

  function tooltipCueOf(el) {
    var title = titleCue(el);
    if (title) return { kind: title, text: titleText(el) };
    var described = (el.getAttribute('aria-describedby') || '').trim().split(/\s+/).filter(Boolean);
    for (var i = 0; i < described.length; i++) {
      var target = document.getElementById(described[i]);
      if (target && visible(target) && target.textContent.trim()) {
        var described_ = renderedTooltip(target);
        return { kind: 'aria-describedby', selector: cssPath(target), text: described_.text, lines: described_.lines };
      }
    }
    var before = (pending && pending.el === el) ? pending : { tooltips: [], popovers: [], layers: [] };
    var fresh = qsa('[role=tooltip]').filter(function (node) {
      return visible(node) && node.textContent.trim() && before.tooltips.indexOf(node) < 0;
    });
    if (fresh.length) {
      var rendered = renderedTooltip(fresh[0]);
      return { kind: 'role-tooltip', selector: cssPath(fresh[0]), text: rendered.text, lines: rendered.lines };
    }
    var popovers = openPopovers().filter(function (node) { return before.popovers.indexOf(node) < 0; });
    if (popovers.length) return { kind: 'popover', selector: cssPath(popovers[0]) };
    var layers = hoverLayers().filter(function (node) { return (before.layers || []).indexOf(node) < 0; });
    if (layers.length) return { kind: 'hover-layer', selector: cssPath(layers[0]) };
    return null;
  }

  // Hover cards and flyouts that name the control without role=tooltip: a floating layer a
  // positioning library portals to the body (Radix, Floating UI, Tippy, Popper), or a menu.
  var HOVER_LAYERS = '[data-radix-popper-content-wrapper],[data-floating-ui-portal] > *,[data-tippy-root],' +
    '[data-popper-placement],[role=menu]';
  function hoverLayers() {
    return qsa(HOVER_LAYERS).filter(function (node) {
      return visible(node) && /[\p{L}\p{N}]/u.test(node.textContent || '');
    });
  }

  function boxOf(el) {
    var b = el.getBoundingClientRect();
    return { x: b.left, y: b.top, w: b.width, h: b.height };
  }

  function transformOf(el) {
    var cs = getComputedStyle(el);
    var value = cs.transform;
    var m = [1, 0, 0, 1, 0, 0];
    var match = value && /matrix(3d)?\(([^)]+)\)/.exec(value);
    if (match) {
      var n = match[2].split(',').map(parseFloat);
      m = match[1] ? [n[0], n[1], n[4], n[5], n[12], n[13]] : n;
    }
    return {
      tx: m[4], ty: m[5],
      sx: Math.sqrt(m[0] * m[0] + m[1] * m[1]), sy: Math.sqrt(m[2] * m[2] + m[3] * m[3]),
      translate: cs.translate || 'none', scale: cs.scale || 'none'
    };
  }

  function layoutSnapshot(el) {
    var self = boxOf(el);
    var parent = el.parentElement;
    var siblings = [];
    var rowAnimating = false;
    if (parent) {
      for (var i = 0; i < parent.children.length && siblings.length < 30; i++) {
        var child = parent.children[i];
        if (child === el) continue;
        var box = child.getBoundingClientRect();
        if (!(box.top < self.y + self.h && box.bottom > self.y) || !visible(child)) continue;
        if (animating(child)) rowAnimating = true; else siblings.push(child);
      }
    }
    return {
      self: self, transform: transformOf(el),
      parent: parent, parentBox: parent ? boxOf(parent) : null,
      siblings: siblings, siblingBoxes: siblings.map(boxOf), rowAnimating: rowAnimating,
      scroll: { x: root.scrollX, y: root.scrollY }
    };
  }

  function boxDelta(a, b, scrollDx, scrollDy) {
    return Math.max(Math.abs(b.x + scrollDx - a.x), Math.abs(b.y + scrollDy - a.y),
      Math.abs(b.w - a.w), Math.abs(b.h - a.h));
  }

  function layoutShift(el, before) {
    if (!before || exemptReason(el, 'hover') || animating(el)) return null;
    var after = layoutSnapshot(el);
    var dx = after.scroll.x - before.scroll.x, dy = after.scroll.y - before.scroll.y;
    var kinds = [];
    var measured = {};
    var dw = after.self.w - before.self.w, dh = after.self.h - before.self.h;
    if (Math.abs(dw) > 0.5 || Math.abs(dh) > 0.5) { kinds.push('size'); measured.sizeDeltaPx = { w: round2(dw), h: round2(dh) }; }
    var t0 = before.transform, t1 = after.transform;
    var transformMoved = Math.abs(t1.tx - t0.tx) > 0.5 || Math.abs(t1.ty - t0.ty) > 0.5 ||
      Math.abs(t1.sx - t0.sx) > 0.001 || Math.abs(t1.sy - t0.sy) > 0.001 ||
      t1.translate !== t0.translate || t1.scale !== t0.scale;
    if (transformMoved) {
      kinds.push('transform');
      measured.transform = { translatePx: { x: round2(t1.tx - t0.tx), y: round2(t1.ty - t0.ty) },
        scale: { x: round2(t1.sx / (t0.sx || 1)), y: round2(t1.sy / (t0.sy || 1)) },
        translate: t1.translate !== t0.translate ? t1.translate : undefined,
        scaleProperty: t1.scale !== t0.scale ? t1.scale : undefined };
    } else if (!before.rowAnimating) {
      // An animating neighbour in the same row (a pulsing badge) moves this control on its own.
      var mx = after.self.x + dx - before.self.x, my = after.self.y + dy - before.self.y;
      if (Math.abs(mx) > 0.5 || Math.abs(my) > 0.5) { kinds.push('moved'); measured.movedPx = { x: round2(mx), y: round2(my) }; }
    }
    var moved = [];
    before.siblings.forEach(function (sibling, index) {
      if (!sibling.isConnected) return;
      var delta = boxDelta(before.siblingBoxes[index], boxOf(sibling), dx, dy);
      if (delta > 0.5) moved.push({ selector: cssPath(sibling), deltaPx: round2(delta) });
    });
    if (before.parent && before.parent.isConnected && !animating(before.parent)) {
      var parentDelta = boxDelta(before.parentBox, boxOf(before.parent), dx, dy);
      if (parentDelta > 0.5) moved.push({ selector: cssPath(before.parent), deltaPx: round2(parentDelta), parent: true });
    }
    if (moved.length) { kinds.push('neighbours'); measured.neighbours = moved.slice(0, 8); }
    if (!kinds.length) return null;
    measured.kinds = kinds;
    return measured;
  }

  function stateContrast(el, before) {
    if (!before) return [];
    var out = [];
    before.texts.forEach(function (entry) {
      // effectiveContrast already reports text that fails or needs review at rest.
      if (!entry.rest || entry.rest.reason || entry.rest.ratio < entry.rest.min) return;
      if (!entry.el.isConnected || !visible(entry.el)) return;
      var hover = textContrast(entry.el, false);
      if (!hover) return;
      if (!hover.reason && hover.ratio >= hover.min) return;
      out.push({
        selector: cssPath(entry.el), text: entry.el.textContent.trim().replace(/\s+/g, ' ').slice(0, 40),
        rect: rect(entry.el), indeterminate: !!hover.reason, reason: hover.reason,
        ratio: round2(hover.ratio), restRatio: round2(entry.rest.ratio), min: hover.min,
        fg: hover.fg, bg: hover.bg, restFg: entry.rest.fg, restBg: entry.rest.bg,
        fontPx: hover.fontPx, bold: hover.bold, large: hover.large
      });
    });
    return out;
  }

  function rememberRest(el) {
    pending = {
      el: el,
      layout: layoutSnapshot(el),
      texts: textElements(el).map(function (textEl) { return { el: textEl, rest: textContrast(textEl, true) }; }),
      iconOnly: iconOnly(el) && !exemptReason(el, 'tooltip'),
      tooltips: qsa('[role=tooltip]').filter(visible),
      popovers: openPopovers(),
      layers: hoverLayers()
    };
  }

  function hoverChecks(el) {
    var before = pending && pending.el === el ? pending : null;
    return {
      layoutShift: layoutShift(el, before && before.layout),
      stateContrast: stateContrast(el, before),
      iconOnly: !!(before && before.iconOnly),
      tooltip: before && before.iconOnly ? tooltipCueOf(el) : null,
      // A labelled control is not waited on for a tooltip, but its title is there to read.
      titleText: before && !before.iconOnly && !exemptReason(el, 'tooltip') ? titleText(el) : null
    };
  }

  // ---- (unit H) reduced motion ----
  function reducedMotionScan(whitelist) {
    var reduce = !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (!document.getAnimations) return { supported: false, reduce: reduce, running: 0, items: [] };
    var byElement = [];
    var running = 0;
    document.getAnimations().forEach(function (animation) {
      if (animation.playState !== 'running') return;
      var effect = animation.effect;
      var target = effect && effect.target;
      if (!target || target.nodeType !== 1) return;
      var timing = effect.getComputedTiming();
      var endless = timing.iterations === Infinity || timing.endTime === Infinity;
      if (!endless && !(timing.activeDuration > 5000)) return;
      running++;
      if (!visible(target) || target.closest('[aria-busy=true],[role=progressbar],[role=status]')) return;
      if (exemptReason(target, 'reduced-motion') || whitelisted(target, whitelist)) return;
      var properties = [];
      try {
        effect.getKeyframes().forEach(function (frame) {
          Object.keys(frame).forEach(function (key) {
            if (['offset', 'computedOffset', 'easing', 'composite'].indexOf(key) < 0 && properties.indexOf(key) < 0) properties.push(key);
          });
        });
      } catch (error) { /* keyframes unreadable */ }
      var entry = null;
      for (var i = 0; i < byElement.length; i++) if (byElement[i].el === target) entry = byElement[i];
      if (!entry) { entry = { el: target, animations: [] }; byElement.push(entry); }
      entry.animations.push({
        name: animation.animationName || animation.id || animation.constructor.name,
        pseudoElement: effect.pseudoElement || undefined,
        iterations: timing.iterations === Infinity ? 'infinite' : timing.iterations,
        durationMs: Math.round(Number(timing.duration) || 0),
        properties: properties.slice(0, 8)
      });
    });
    return {
      supported: true, reduce: reduce, running: running,
      items: byElement.slice(0, 30).map(function (entry) {
        return { selector: cssPath(entry.el), rect: rect(entry.el), animations: entry.animations.slice(0, 4) };
      })
    };
  }

  function plan(whitelist, maxTargets, denseGapPx, contrast) {
    if (contrast && typeof contrast === 'object') {
      if (contrast.normal != null && Number.isFinite(Number(contrast.normal))) contrastMin.normal = Number(contrast.normal);
      if (contrast.large != null && Number.isFinite(Number(contrast.large))) contrastMin.large = Number(contrast.large);
    }
    var all = qsa(TARGETS).filter(candidate).filter(function (el) {
      return !whitelisted(el, whitelist);
    });
    var selected = all.slice(0, maxTargets);
    planned = {};
    return {
      expected: all.length,
      truncated: all.length > maxTargets,
      targets: selected.map(function (el) {
        var info = denseInfo(el, all, denseGapPx);
        var selector = cssPath(el);
        planned[selector] = el;
        return {
          selector: selector, rect: rect(el), dense: info.dense,
          sameSemanticGroup: info.sameSemanticGroup,
          nearestInteractiveGapPx: info.nearestInteractiveGapPx,
          groupSelector: info.groupSelector
        };
      })
    };
  }

  function neutralPoint() {
    var points = [
      { x: 1, y: 1 }, { x: Math.max(1, root.innerWidth - 2), y: 1 },
      { x: 1, y: Math.max(1, root.innerHeight - 2) },
      { x: Math.max(1, root.innerWidth - 2), y: Math.max(1, root.innerHeight - 2) }
    ];
    for (var i = 0; i < points.length; i++) {
      var hit = document.elementFromPoint(points[i].x, points[i].y);
      if (!hit || !hit.closest(TARGETS)) return points[i];
    }
    return { x: 0, y: 0 };
  }

  // A point the pointer can actually reach: the centre first, then a 3x3 grid inside the box.
  // Another layer (a flyout still closing, a sticky bar, a dimmed backdrop) can sit over part
  // or all of the control; hovering through it would read the covering layer's :hover instead.
  function reachablePoint(el, bounds) {
    var fractions = [0.5, 0.25, 0.75];
    for (var i = 0; i < fractions.length; i++) {
      for (var j = 0; j < fractions.length; j++) {
        var x = bounds.left + bounds.width * fractions[j];
        var y = bounds.top + bounds.height * fractions[i];
        if (x < 0 || y < 0 || x >= root.innerWidth || y >= root.innerHeight) continue;
        var hit = document.elementFromPoint(x, y);
        if (hit && (hit === el || el.contains(hit))) return { x: x, y: y };
      }
    }
    return null;
  }

  function hitAt(selector, x, y) {
    var el = plannedTarget(selector);
    var hit = document.elementFromPoint(x, y);
    return { inside: !!el && !!hit && (hit === el || el.contains(hit)), hit: hit ? cssPath(hit) : null };
  }

  function prepare(selector) {
    var el = plannedTarget(selector);
    if (!el || !candidate(el)) return { ok: false, reason: 'target is no longer actionable' };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    finishTransitions(el);
    rememberRest(el);
    var bounds = el.getBoundingClientRect();
    var style = getComputedStyle(el);
    var transitionMs = String(style.transitionDuration || '').split(',').reduce(function (max, part) {
      var value = parseFloat(part) || 0;
      return Math.max(max, /ms\s*$/.test(part) ? value : value * 1000);
    }, 0);
    var point = reachablePoint(el, bounds);
    if (!point) {
      var center = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      return { ok: true, covered: true, coveredBy: center ? cssPath(center) : null, rect: rect(el) };
    }
    return {
      ok: true,
      point: point,
      before: fingerprint(el),
      tooltipsBefore: visibleTooltipSelectors(el),
      rect: rect(el),
      delayed: transitionMs > 0 || !!el.getAttribute('aria-describedby') || !!document.querySelector('[role=tooltip]')
    };
  }

  function inspect(selector, before, tooltipsBefore) {
    var el = plannedTarget(selector);
    if (!el) return { ok: false, reason: 'target disappeared while hovered' };
    finishTransitions(el);
    var after = fingerprint(el);
    var changed = [];
    var keys = {};
    Object.keys(before || {}).concat(Object.keys(after)).forEach(function (key) { keys[key] = true; });
    Object.keys(keys).forEach(function (key) {
      if (JSON.stringify((before || {})[key]) !== JSON.stringify(after[key])) changed.push(key);
    });
    var previous = {};
    (tooltipsBefore || []).forEach(function (selectorValue) { previous[selectorValue] = true; });
    var tooltipAfter = visibleTooltipSelectors(el);
    var newTooltips = tooltipAfter.filter(function (selectorValue) { return !previous[selectorValue]; });
    return {
      ok: true,
      hovered: el.matches(':hover'),
      changed: changed.length > 0 || newTooltips.length > 0,
      changedNodes: changed.slice(0, 12),
      newTooltips: newTooltips,
      rect: rect(el),
      checks: hoverChecks(el)
    };
  }

  root.__uiAuditPointerProbe = {
    plan: plan,
    neutralPoint: neutralPoint,
    prepare: prepare,
    hitAt: hitAt,
    inspect: inspect,
    tooltipCue: tooltipCue,
    reducedMotionScan: reducedMotionScan
  };
})(typeof window !== 'undefined' ? window : this);
