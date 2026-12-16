#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CDP, closeChrome, findChrome, launchChrome, requireWebSocket } from './chrome-cdp.mjs';

const USAGE = `usage: node render.mjs <doc.html> [--pdf [<out.pdf>]] [--shots <dir>] [--max-tiles N]
  --pdf [out.pdf]  A4 PDF with every <details> open (default: <stem>.pdf beside the html); also measures
                   line breaks and page breaks in the print layout (state print); pageGaps
                   lists pages over a third empty, a warning that does not fail the run
  --shots <dir>    tiles <stem>-{desktop,phone,dark}-<n>.png (1280x1600, 390x844 @2x, 1280x1600 dark)
  --max-tiles N    tiles per state, default 4 (slides: every slide light, N dark)
  no --pdf/--shots --shots ${join(tmpdir(), 'html-doc-render', '<stem>')}
stdout: JSON report. exit 0 clean, 1 overflow (page or slide)/line break (early, punctuation first, split word, unit first)/page break (rule at a page top, heading at a page end, short block split)/broken image/external request/console error, 2 usage or browser failure`;

const STATES = [
  { name: 'desktop', width: 1280, height: 1600, scale: 1, mobile: false, scheme: 'light' },
  { name: 'phone', width: 390, height: 844, scale: 2, mobile: true, scheme: 'light' },
  { name: 'dark', width: 1280, height: 1600, scale: 1, mobile: false, scheme: 'dark' },
];
const LOCAL_SCHEMES = new Set(['file:', 'data:', 'blob:', 'about:']);

function usageError(message) {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { doc: null, pdf: false, pdfPath: null, shots: null, maxTiles: 4 };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '-h' || argument === '--help') {
      process.stdout.write(USAGE + '\n');
      process.exit(0);
    } else if (argument === '--pdf') {
      options.pdf = true;
      if (/\.pdf$/i.test(argv[index + 1] || '')) options.pdfPath = argv[++index];
    } else if (argument === '--shots') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) usageError('--shots requires a directory');
      options.shots = argv[++index];
    } else if (argument === '--max-tiles') {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1) usageError('--max-tiles requires a positive integer');
      options.maxTiles = value;
      index++;
    } else if (argument.startsWith('-')) {
      usageError(`unknown option: ${argument}`);
    } else if (options.doc) {
      usageError(`unexpected argument: ${argument}`);
    } else {
      options.doc = argument;
    }
  }
  if (!options.doc) usageError('missing <doc.html>');
  return options;
}

const options = parseArgs(process.argv.slice(2));
requireWebSocket('html-doc render.mjs');
const docPath = resolve(options.doc);
if (!existsSync(docPath) || !statSync(docPath).isFile()) usageError(`not a file: ${options.doc}`);
const stem = basename(docPath, extname(docPath));
const docUrl = pathToFileURL(docPath).href;
const pdfPath = options.pdf ? resolve(options.pdfPath || join(dirname(docPath), `${stem}.pdf`)) : null;
const shotsDir = options.shots ? resolve(options.shots)
  : (options.pdf ? null : join(tmpdir(), 'html-doc-render', stem));

if (!findChrome()) {
  process.stderr.write('Chrome/Edge not found; set CHROME=/path/to/chrome\n');
  process.exit(2);
}

function selectorOf(element) {
  const body = document.body;
  const root = document.documentElement;
  const parts = [];
  for (let node = element; node && node !== body && node !== root && parts.length < 4; node = node.parentElement) {
    if (node.id) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
    let part = node.localName;
    const classes = [...node.classList].slice(0, 2);
    if (classes.length) part += classes.map(name => `.${CSS.escape(name)}`).join('');
    const parent = node.parentElement;
    if (parent) {
      const same = [...parent.children].filter(child => child.localName === node.localName);
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
    }
    parts.unshift(part);
  }
  return parts.join(' > ') || element.localName;
}

function measurePage(deviceWidth) {
  const root = document.documentElement;
  const body = document.body;
  // scrollHeight never drops below the viewport, and a mobile viewport zoomed out to fit a wide
  // page is up to 4x taller than the screen; below that floor the html box is the content.
  const pageHeight = Math.ceil(root.scrollHeight > Math.max(root.clientHeight, window.innerHeight) ? root.scrollHeight
    : Math.max(root.offsetHeight, body ? body.offsetHeight : 0, 1));
  const scrollWidth = Math.max(root.scrollWidth, body ? body.scrollWidth : 0);
  const viewportWidth = root.clientWidth;
  let overflow = null;
  if (scrollWidth > viewportWidth + 1) {
    const offenders = [];
    for (const element of body ? body.querySelectorAll('*') : []) {
      const right = element.getBoundingClientRect().right;
      const parent = element.parentElement;
      if (right <= viewportWidth + 1 || !parent) continue;
      // Only the outermost element that sticks out, and not one its parent clips or scrolls.
      if (parent !== body && parent.getBoundingClientRect().right > viewportWidth + 1) continue;
      if (getComputedStyle(parent).overflowX !== 'visible') continue;
      offenders.push({ selector: selectorOf(element), width: Math.round(element.getBoundingClientRect().width), right: Math.round(right) });
    }
    offenders.sort((a, b) => b.right - a.right);
    overflow = { viewportWidth, scrollWidth, overflowBy: scrollWidth - viewportWidth, elements: offenders.slice(0, 5) };
  } else if (viewportWidth > deviceWidth + 1) {
    overflow = { viewportWidth, scrollWidth, overflowBy: viewportWidth - deviceWidth, elements: [],
      reason: `layout viewport ${viewportWidth}px is wider than the ${deviceWidth}px screen (missing <meta name="viewport">?)` };
  }
  const brokenImages = [...document.images]
    .filter(image => image.complete && image.naturalWidth === 0)
    .map(image => ({ src: image.currentSrc || image.getAttribute('src') || '', selector: selectorOf(image) }));
  const blockOf = node => {
    for (let el = node.parentElement; el; el = el.parentElement) {
      const d = getComputedStyle(el).display;
      if (!d.startsWith('inline') && d !== 'contents') return el;
    }
    return null;
  };
  const skip = 'pre,nav,.toolbar,.mg,figure.fig .fig-art,.deck-ui,.seg,.pill,.chip,.kicker,dialog,[hidden],.print-label,script,style';
  const atom = 'svg,button,.tag,.meter-w,.nw,kbd,code';
  const groups = new Map();
  const groupOf = node => {
    const block = blockOf(node);
    if (!block) return null;
    const cs = getComputedStyle(block);
    if (cs.display.includes('flex') || cs.display.includes('grid') || /nowrap|pre/.test(cs.whiteSpace)) return null;
    if (!groups.has(block)) groups.set(block, { units: [], glued: false, br: false });
    return groups.get(block);
  };
  const push = (group, unit, glue) => {
    const prev = group.units[group.units.length - 1];
    if (glue && group.glued && !group.br && prev) { prev.text += unit.text; prev.rects.push(...unit.rects); return; }
    if (unit.rects.length) group.units.push({ ...unit, afterBr: group.br });
    group.br = false;
  };
  const walker = document.createTreeWalker(body || root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: n => n.nodeType === 1 && n.matches(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  if (!document.body.classList.contains('slides')) for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === 1) {
      if (node.localName === 'br') { const g = groupOf(node); if (g) { g.br = true; g.glued = false; } continue; }
      if (!node.matches(atom) || (node.localName === 'code' && node.getClientRects().length > 1)) continue;
      const g = groupOf(node);
      if (g) {
        push(g, { text: node.textContent.trim() || node.localName, rects: [...node.getClientRects()].filter(r => r.width > 0), own: 0 }, true);
        g.glued = true;
      }
      let last = node;
      while (last.lastChild) last = last.lastChild;
      walker.currentNode = last;
      continue;
    }
    const group = groupOf(node);
    if (!group) continue;
    for (const m of node.data.matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      push(group, { text: m[0], rects: [...range.getClientRects()].filter(r => r.width > 0), node, start: m.index, own: m[0].length }, m.index === 0);
      group.glued = false;
    }
    group.glued = /\S$/.test(node.data);
  }
  const lineBreaks = [];
  // the spaced units build.py keeps on the number's line
  const UNIT = /^(?:mm|cm|km|m²|m³|m|kg|g|°C|℃|°|ms|min|s|h|kHz|MHz|GHz|Hz|KB|kB|MB|GB|TB|px|pt|dpi|kWh|kW|W|V|mA|dB|fps)(?![A-Za-z0-9_²³])/;
  const onLine =(unit, top) => unit.rects.filter(rc => Math.abs(rc.top - top) < rc.height * 0.6);
  for (const [block, { units }] of groups) {
    if (units.length < 2) continue;
    const box = block.getBoundingClientRect();
    const cs = getComputedStyle(block);
    const right = box.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth);
    const width = right - box.left - parseFloat(cs.paddingLeft) - parseFloat(cs.borderLeftWidth);
    const space = parseFloat(cs.fontSize) * 0.35;
    const lines = [];
    for (const w of units) {
      const r = w.rects[0];
      let line = lines[lines.length - 1];
      if (!line || r.top > line.top + r.height * 0.6) { line = { top: r.top, right: -Infinity, first: w, words: [] }; lines.push(line); }
      line.words.push(w);
      for (const rc of onLine(w, line.top)) line.right = Math.max(line.right, rc.right);
      const last = w.rects[w.rects.length - 1];
      if (last.top > r.top + r.height * 0.6) {
        lines.push({ top: last.top, right: Math.max(...onLine(w, last.top).map(rc => rc.right)), first: w, words: [w] });
        if (!w.own) continue;
        const whole = w.rects.reduce((sum, rc) => sum + rc.width, 0);
        const range = document.createRange();
        let at = w.own < w.text.length ? w.own : 0;
        for (let i = 1; i < w.own; i++) {
          range.setStart(w.node, w.start + i);
          range.setEnd(w.node, w.start + i + 1);
          const rc = range.getClientRects()[0];
          if (rc && rc.top > r.top + r.height * 0.6) { at = i; break; }
        }
        const head = w.text[at], tail = w.text[at - 1] || '';
        if (!at || whole >= width - 2) continue;
        if (/[)\]}」』》〉·,.、。:;!?%]/.test(head))
          lineBreaks.push({ kind: 'punctuation-starts-line', selector: selectorOf(block), word: w.text, at });
        else if ((/[\p{L}\p{N}]/u.test(head) && /[\p{L}\p{N}]/u.test(tail))
          || (/\d/.test(head) && tail === '-' && /\d/.test(w.text[at - 2] || '')))
          lineBreaks.push({ kind: 'split-word', selector: selectorOf(block), word: w.text, at });
      }
    }
    const title = block.matches('h1,h2,h3,.lead');
    for (let k = 0; k + 1 < lines.length; k++) {
      const next = lines[k + 1].first;
      const end = lines[k].words[lines[k].words.length - 1];
      if (next !== end && /\d$/.test(end.text) && UNIT.test(next.text))
        lineBreaks.push({ kind: 'unit-starts-line', selector: selectorOf(block), word: `${end.text} ${next.text}` });
      if (next === lines[k].words[lines[k].words.length - 1] || (next.afterBr && !title)) continue;
      const head = onLine(next, lines[k + 1].top);
      const need = Math.max(...head.map(rc => rc.right)) - Math.min(...head.map(rc => rc.left)) + space + 4;
      const slack = right - lines[k].right;
      if (slack > need && slack > 24)
        lineBreaks.push({ kind: 'early-break', selector: selectorOf(block), slack: Math.round(slack), need: Math.round(need), nextWord: next.text,
          line: lines[k].words.map(w => w.text).join(' ').slice(-40) });
    }
  }
  // Text and an inline piece (a kept-together 24 px, bold, code) side by side as children of a
  // flex or grid box become separate items, so the box's gap opens inside the sentence.
  for (const el of (body || root).querySelectorAll('.nw, strong, em, code, a, kbd')) {
    const box = el.parentElement;
    if (!box || box.closest(skip) || !/flex|grid/.test(getComputedStyle(box).display)) continue;
    if (![...box.childNodes].some(n => n.nodeType === 3 && n.data.trim())) continue;
    lineBreaks.push({ kind: 'flex-gap-in-text', selector: selectorOf(box), word: el.textContent.trim().slice(0, 40) });
  }
  return { pageHeight, overflow, brokenImages, lineBreaks: lineBreaks.slice(0, 20) };
}

// The A4 content box: the page minus the @page margins (printToPDF's 0.4in when there are none).
function printBox() {
  const px = value => {
    const m = /^([\d.]+)(mm|cm|in|pt|px)?$/.exec((value || '').trim());
    return m ? parseFloat(m[1]) * { mm: 96 / 25.4, cm: 96 / 2.54, in: 96, pt: 96 / 72, px: 1 }[m[2] || 'px'] : null;
  };
  let page = null;
  const visit = rules => { for (const rule of rules) { if (rule instanceof CSSPageRule) page = rule.style; else if (rule.cssRules) visit(rule.cssRules); } };
  for (const sheet of document.styleSheets) { try { visit(sheet.cssRules); } catch { /* cross-origin sheet */ } }
  const margin = side => (page && px(page.getPropertyValue(`margin-${side}`))) ?? 38.4;
  return { width: 210 * 96 / 25.4 - margin('left') - margin('right'), height: 297 * 96 / 25.4 - margin('top') - margin('bottom') };
}

// Run on the print layout after the body became a row of columns one page box each: Chrome breaks
// columns and pages with one engine (break-*, orphans, widows, margins truncated at a break), so a
// column is a page. KEEP mirrors the print rules in assets/style.css that keep a block whole.
function measurePages(W, H, KEEP) {
  const origin = document.body.getBoundingClientRect();
  const frags = node => {
    let rects;
    if (node.nodeType === 3) { const range = document.createRange(); range.selectNodeContents(node); rects = range.getClientRects(); }
    else rects = node.getClientRects();
    return [...rects].filter(r => r.width > 0 && r.height > 0).map(r => ({
      page: Math.max(0, Math.floor(((r.left + r.right) / 2 - origin.left) / W)), top: r.top - origin.top, bottom: r.bottom - origin.top,
    }));
  };
  // pages of the text lines and pictures inside el, -1 when it shows none, and their height: a
  // broken box stretches to the page end and may spill padding onto a page where nothing shows
  const shown = el => {
    const pages = [], span = new Map();
    const add = f => { for (const x of f) { pages.push(x.page); const s = span.get(x.page); span.set(x.page, s ? [Math.min(s[0], x.top), Math.max(s[1], x.bottom)] : [x.top, x.bottom]); } };
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: n => (n.nodeType === 3 ? /\S/.test(n.data) : n.matches('img,svg,video,canvas'))
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
    });
    if (el.nodeType === 1 && el.matches('img,svg,video,canvas')) add(frags(el));
    for (let node = walker.nextNode(); node; node = walker.nextNode()) add(frags(node));
    return { first: pages.length ? pages[0] : -1, last: pages.length ? pages[pages.length - 1] : -1, pages: new Set(pages), span,
      height: [...span.values()].reduce((sum, [top, bottom]) => sum + bottom - top, 0) };
  };
  // page of the last thing shown before el, -1 when nothing is
  const before = el => {
    for (let e = el; e && e !== document.body; e = e.parentElement)
      for (let s = e.previousElementSibling; s; s = s.previousElementSibling) { const p = shown(s).last; if (p >= 0) return p; }
    return -1;
  };
  const text = el => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const found = [];
  const note = (kind, page, el) => found.push({ kind, page: page + 1, selector: selectorOf(el), text: text(el) });
  const ruled = (s, side) => parseFloat(s[`border${side}Width`]) > 0 && s[`border${side}Style`] !== 'none';
  const drawn = s => s.content !== 'none' && s.display !== 'none' && (ruled(s, 'Top') || ruled(s, 'Bottom'));
  // a rule is at a page top when nothing shows above it on that page
  for (const el of document.querySelectorAll('hr')) {
    const f = frags(el)[0];
    if (f && f.page > 0 && before(el) < f.page) note('rule-at-page-top', f.page, el);
  }
  // the rules between the header and the sections, drawn as a border or a pseudo-element
  for (const el of document.querySelectorAll('main > *')) {
    const f = frags(el);
    if (!f.length) continue;
    const cs = getComputedStyle(el);
    const first = f[0], last = f[f.length - 1];
    if (first.page > 0 && (ruled(cs, 'Top') || drawn(getComputedStyle(el, '::before'))) && before(el) < first.page)
      note('rule-at-page-top', first.page, el);
    else if (last.page > 0 && (ruled(cs, 'Bottom') || drawn(getComputedStyle(el, '::after'))) && shown(el).last < last.page)
      note('rule-at-page-top', last.page, el);
  }
  for (const h of document.querySelectorAll('h2,h3,h4,.box-h,.notes-h,details>summary,.print-label')) {
    const at = shown(h).last;
    if (at < 0) continue;
    let next = -1;
    for (let el = h; el && el !== document.body && next < 0; el = el.parentElement)
      for (let s = el.nextElementSibling; s && next < 0; s = s.nextElementSibling) next = shown(s).first;
    if (next > at) note('heading-at-page-end', at, h);
  }
  const split = [];
  for (const el of document.querySelectorAll(`${KEEP},p,tbody`)) {
    if (split.some(a => a.contains(el))) continue;
    const { pages, height } = shown(el);
    if (pages.size < 2) continue;
    const cs = getComputedStyle(el);
    if (el.localName === 'tbody') {
      // a long table may break, but not with one or two rows on a page
      const rows = new Map();
      for (const tr of el.rows) { const p = shown(tr).first; if (p >= 0) rows.set(p, (rows.get(p) || 0) + 1); }
      if (![...rows.values()].some(n => n < 3)) continue;
    } else if (el.localName === 'p') {
      if (height > 5.5 * (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2)) continue;
    } else if (height > 0.9 * H) continue;
    split.push(el);
    note('split-block', Math.min(...pages), el);
  }
  // pages (but the last) whose empty bottom is over a third of the page; a warning, since the next
  // block may just be too tall for the space
  const all = shown(document.body);
  const pageGaps = [];
  for (let p = 0; p < all.last; p++) {
    const gap = H - (all.span.get(p)?.[1] ?? 0);
    if (gap > H / 3) pageGaps.push({ page: p + 1, gap: Math.round(gap), share: +(gap / H).toFixed(2) });
  }
  return { pages: all.last + 1, pageBreaks: found.slice(0, 20), pageGaps };
}

// Mirrors the print rules in assets/style.css that keep a block on one page.
const KEEP = '.print-sections section.sec,li,tr,figure,blockquote,dl,.cols,.notes,.warnbox,.cards,.card,.bar,.flow li,.lane li,ul:not(:has(>li:nth-child(11))),ol:not(:has(>li:nth-child(11))),.tbl:not(:has(tbody>tr:nth-child(7)))';

const chromeArgs = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions'];
let chrome;
try {
  chrome = await launchChrome({ args: chromeArgs, profilePrefix: 'html-doc-render-' });
} catch (error) {
  process.stderr.write(`browser launch failed: ${error.message}\n`);
  process.exit(2);
}

const report = {
  doc: docPath,
  files: [],
  pdf: null,
  states: {},
  overflowX: [],
  slideOverflow: [],
  lineBreaks: [],
  pageBreaks: [],
  pageGaps: [],
  brokenImages: [],
  externalRequests: [],
  consoleErrors: [],
};
const external = new Set();
const consoleErrors = new Map();
const brokenImages = new Map();
let currentState = 'load';
let cdp;
let exitCode = 0;

function noteConsole(text, origin) {
  const key = `${origin}\u0000${text}`;
  if (consoleErrors.has(key)) consoleErrors.get(key).states.add(currentState);
  else consoleErrors.set(key, { origin, text, states: new Set([currentState]) });
}

function isExternal(url) {
  try { return !LOCAL_SCHEMES.has(new URL(url).protocol); }
  catch { return false; }
}

try {
  cdp = await CDP.connect(chrome.wsUrl, { timeoutMs: 60000 });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params = {}) => cdp.send(method, params, sessionId);
  const evaluate = async (expression, awaitPromise = false) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (result.exceptionDetails) throw new Error(`page script failed: ${result.exceptionDetails.text}`);
    return result.result.value;
  };

  cdp.listen('Network.requestWillBeSent', sessionId, ({ request }) => {
    if (isExternal(request.url)) external.add(request.url);
  });
  cdp.listen('Network.webSocketCreated', sessionId, ({ url }) => external.add(url));
  // External requests are blocked, not fetched: the shots then show what an offline reader sees,
  // and the run never waits on (or leaks to) the network.
  cdp.listen('Fetch.requestPaused', sessionId, ({ requestId, request }) => {
    const reply = isExternal(request.url)
      ? send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      : send('Fetch.continueRequest', { requestId });
    reply.catch(() => {});
  });
  cdp.listen('Runtime.consoleAPICalled', sessionId, ({ type, args }) => {
    if (type !== 'error' && type !== 'assert') return;
    noteConsole(args.map(arg => arg.value ?? arg.description ?? '').join(' '), 'console');
  });
  cdp.listen('Runtime.exceptionThrown', sessionId, ({ exceptionDetails }) => {
    noteConsole(exceptionDetails.exception?.description || exceptionDetails.text, 'exception');
  });
  cdp.listen('Log.entryAdded', sessionId, ({ entry }) => {
    if (entry.level !== 'error') return;
    if (/ERR_BLOCKED_BY_CLIENT/.test(entry.text) && isExternal(entry.url || '')) return;
    noteConsole(entry.url ? `${entry.text} ${entry.url}` : entry.text, entry.source || 'log');
  });

  for (const method of ['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable']) await send(method);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });

  const load = async state => {
    currentState = state.name;
    await send('Emulation.setDeviceMetricsOverride',
      { width: state.width, height: state.height, deviceScaleFactor: state.scale, mobile: state.mobile });
    await send('Emulation.setEmulatedMedia', { media: state.media || '', features: [{ name: 'prefers-color-scheme', value: state.scheme }] });
    const loaded = cdp.once('Page.loadEventFired', sessionId, 60000);
    const navigation = await send('Page.navigate', { url: docUrl });
    if (navigation.errorText) throw new Error(`navigation failed: ${navigation.errorText}`);
    await loaded;
    await evaluate("document.head.insertAdjacentHTML('beforeend', '<style>*,*::before,*::after{transition:none!important;animation:none!important}</style>')");
    await evaluate('document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))', true);
  };

  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    const stale = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(${[...STATES.map(s => s.name), 'slide', 'slide-dark'].join('|')})-\\d+\\.png$`);
    for (const name of readdirSync(shotsDir)) if (stale.test(name)) rmSync(join(shotsDir, name), { force: true });
  }

  // with --pdf alone the desktop state is still measured, only not captured
  for (const state of shotsDir ? STATES : STATES.slice(0, 1)) {
    await load(state);
    const measured = await evaluate(`(() => { const selectorOf = ${selectorOf}; return (${measurePage})(${state.width}); })()`);
    if (measured.overflow) report.overflowX.push({ state: state.name, ...measured.overflow });
    for (const lb of measured.lineBreaks) report.lineBreaks.push({ state: state.name, ...lb });
    for (const image of measured.brokenImages) {
      if (!brokenImages.has(image.src)) brokenImages.set(image.src, { ...image, states: [] });
      brokenImages.get(image.src).states.push(state.name);
    }
    const slideCount = await evaluate("document.body.classList.contains('slides') ? document.querySelectorAll('.deck > .slide').length : 0");
    if (slideCount && !state.mobile) {
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 772, deviceScaleFactor: 1, mobile: false });
      if (state.name === 'desktop') {
        const over = await evaluate(`[...document.querySelectorAll('.deck > .slide')].map((s, i) => ({ slide: i + 1, title: s.dataset.title, by: Math.max(s.scrollHeight - s.clientHeight, s.scrollWidth - s.clientWidth) })).filter(x => x.by > 1)`);
        report.slideOverflow.push(...over);
      }
      const shots = shotsDir ? Math.min(slideCount, state.name === 'desktop' ? 60 : options.maxTiles) : 0;
      for (let k = 1; k <= shots; k++) {
        await evaluate(`location.hash = '#${k}'; new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`, true);
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        const file = join(shotsDir, `${stem}-${state.name === 'desktop' ? 'slide' : 'slide-dark'}-${k}.png`);
        writeFileSync(file, Buffer.from(shot.data, 'base64'));
        report.files.push(file);
      }
      report.states[state.name] = { width: 1280, slides: slideCount, tiles: shots, tilesNeeded: slideCount, truncated: !!shotsDir && slideCount > shots };
      continue;
    }
    // One tall capture sliced by clip, not scrollTo per tile: every pixel of the page lands in
    // exactly one tile, and sticky/fixed elements sit where print puts them instead of
    // covering the top of every later tile.
    const needed = Math.max(1, Math.ceil(measured.pageHeight / state.height));
    const tiles = shotsDir ? Math.min(needed, options.maxTiles) : 0;
    for (let tile = 0; tile < tiles; tile++) {
      const y = tile * state.height;
      const height = Math.max(1, Math.min(state.height, measured.pageHeight - y));
      const shot = await send('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true, clip: { x: 0, y, width: state.width, height, scale: 1 },
      });
      const file = join(shotsDir, `${stem}-${state.name}-${tile + 1}.png`);
      writeFileSync(file, Buffer.from(shot.data, 'base64'));
      report.files.push(file);
    }
    report.states[state.name] = { width: state.width, pageHeight: measured.pageHeight, tiles, tilesNeeded: needed, truncated: !!shotsDir && needed > tiles };
  }

  // The print layout at the A4 content width: line breaks as printed, then where the pages break.
  if (pdfPath && !(await evaluate("document.body.classList.contains('slides')"))) {
    const box = await evaluate(`(${printBox})()`);
    await load({ name: 'print', width: Math.round(box.width), height: Math.round(box.height), scale: 1, mobile: false, scheme: 'light', media: 'print' });
    await evaluate('document.querySelectorAll("details").forEach(details => { details.open = true; })');
    const measured = await evaluate(`(() => { const selectorOf = ${selectorOf}; return (${measurePage})(${Math.round(box.width)}); })()`);
    if (measured.overflow) report.overflowX.push({ state: 'print', ...measured.overflow });
    for (const lb of measured.lineBreaks) report.lineBreaks.push({ state: 'print', ...lb });
    await evaluate(`document.head.insertAdjacentHTML('beforeend', '<style>html{overflow:visible}body{width:${box.width}px;height:${box.height}px;column-count:1;column-gap:0;column-fill:auto}</style>')`);
    const paged = await evaluate(`(() => { const selectorOf = ${selectorOf}; return (${measurePages})(${box.width}, ${box.height}, ${JSON.stringify(KEEP)}); })()`);
    report.pageBreaks.push(...paged.pageBreaks);
    report.pageGaps.push(...paged.pageGaps);
    report.states.print = { width: Math.round(box.width), pageHeight: Math.round(box.height), pages: paged.pages };
  }

  if (pdfPath) {
    await load({ ...STATES[0], name: 'pdf' });
    await evaluate('document.querySelectorAll("details").forEach(details => { details.open = true; })');
    const printed = await send('Page.printToPDF', {
      paperWidth: 8.27, paperHeight: 11.69, printBackground: true, preferCSSPageSize: true,
      displayHeaderFooter: false, generateDocumentOutline: true, transferMode: 'ReturnAsBase64',
    });
    const bytes = Buffer.from(printed.data, 'base64');
    mkdirSync(dirname(pdfPath), { recursive: true });
    writeFileSync(pdfPath, bytes);
    report.files.push(pdfPath);
    const box = /\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(bytes.toString('latin1'));
    report.pdf = {
      path: pdfPath,
      pages: (bytes.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length,
      pageSize: box ? `${Math.round(box[3] - box[1])}x${Math.round(box[4] - box[2])}pt` : null,
    };
  }
} catch (error) {
  process.stderr.write(`render failed: ${error.message}\n`);
  exitCode = 2;
} finally {
  if (cdp) cdp.close();
  await closeChrome(chrome);
}

if (exitCode === 2) process.exit(2);

report.brokenImages = [...brokenImages.values()];
report.externalRequests = [...external];
report.consoleErrors = [...consoleErrors.values()].map(entry => ({ ...entry, states: [...entry.states] }));
const problems = report.overflowX.length + report.slideOverflow.length + report.lineBreaks.length + report.pageBreaks.length + report.brokenImages.length + report.externalRequests.length + report.consoleErrors.length;
report.ok = problems === 0;
const cut = Object.entries(report.states).filter(([, s]) => s.truncated && !s.slides).map(([name, s]) => `${name} ${s.tiles}/${s.tilesNeeded}`);
if (cut.length) process.stderr.write(`tiles cut by --max-tiles: ${cut.join(', ')}; rerun with a larger --max-tiles to see the rest\n`);
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
process.exit(problems ? 1 : 0);
