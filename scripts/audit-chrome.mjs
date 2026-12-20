#!/usr/bin/env node
/*
 * ui-audit runner — ZERO-DEPENDENCY path. Drives an already-installed Chrome/Chromium
 * directly over the DevTools Protocol (CDP) using Node's built-in WebSocket (Node >= 22).
 * No pip, no npm install. Use this when Playwright isn't set up (the common case).
 *
 * It injects scripts/audit.js (the deterministic detector) into every render state across a
 * route x viewport x theme x state x adaptation matrix, measures defects, and writes
 * schema-v2 findings.json + advisories.json + coverage.json. Screenshots (viewport frames plus
 * one full page per unadapted cell) are evidence, never the source of truth.
 *
 *   node audit-chrome.mjs http://localhost:3000 \
 *       [--config audit-config.json] [--out-dir .agents/ui-audit] [--routes /,/login] [--no-screenshots]
 *
 * Chrome binary: $CHROME, else google-chrome / chromium / chrome / Edge are auto-detected.
 * Exit code: non-zero if a cell is unverified, an un-baselined Fail exists, or a
 * required-review advisory remains unresolved.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { assessRuleCoverage } from './rule-coverage.mjs';
import { attachSourceLocations, sourceProbeSettings } from './source-locations.mjs';
import { CDP, closeChrome, launchChrome, requireWebSocket, sleep } from './chrome-cdp.mjs';

requireWebSocket('ui-audit audit-chrome.mjs',
  'Upgrade Node; the Python compatibility shim delegates to this same Node runner.');

const HERE = dirname(fileURLToPath(import.meta.url));
const AUDIT_JS = readFileSync(join(HERE, 'audit.js'), 'utf8');
const KEYBOARD_PROBE_JS = readFileSync(join(HERE, 'keyboard-probe.js'), 'utf8');
const POINTER_PROBE_JS = readFileSync(join(HERE, 'pointer-probe.js'), 'utf8');
const INIT = AUDIT_JS + '\n' + KEYBOARD_PROBE_JS + '\n' + POINTER_PROBE_JS +
  '\n;try{window.__uiAuditInstallCLS&&window.__uiAuditInstallCLS();}catch(e){}\n';

// ---------- args ----------
const argv = process.argv.slice(2);
if (!argv[0] || argv[0].startsWith('-')) {
  console.error('usage: node audit-chrome.mjs <base_url> [--config f] [--out-dir d] [--routes /,/a] [--no-screenshots] [--allow-no-sandbox]');
  process.exit(2);
}
const baseUrl = argv[0].replace(/\/$/, '');
const valueOptions = new Set(['--config', '--out-dir', '--routes']);
const flagOptions = new Set(['--no-screenshots', '--allow-no-sandbox']);
for (let index = 1; index < argv.length; index++) {
  const argument = argv[index];
  if (valueOptions.has(argument)) {
    if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
      console.error(`${argument} requires a value`);
      process.exit(2);
    }
    index++;
  } else if (!flagOptions.has(argument)) {
    console.error(`unknown option: ${argument}`);
    process.exit(2);
  }
}
const opt = (name, def) => { const i = argv.indexOf(name); return (i >= 0 && i + 1 < argv.length) ? argv[i + 1] : def; };
const DEFAULT_CONFIG = join(HERE, 'audit-config.default.json');
const configPath = opt('--config', DEFAULT_CONFIG);
// The default directory is regenerated every run, so it carries a `.gitignore` of its own
// and no repository has to list it. A directory the user names is left as theirs.
const DEFAULT_OUT_DIR = '.agents/ui-audit';
const outDir = opt('--out-dir', DEFAULT_OUT_DIR);
const defaultOutDir = !argv.includes('--out-dir');
const noShots = argv.includes('--no-screenshots');
const routesOverride = opt('--routes', null);
const allowNoSandbox = argv.includes('--allow-no-sandbox');
if (typeof process.getuid === 'function' && process.getuid() === 0 && !allowNoSandbox) {
  console.error('Chrome sandbox cannot run as root. Re-run as an unprivileged user, or explicitly pass --allow-no-sandbox after reviewing the risk.');
  process.exit(2);
}
if (allowNoSandbox) console.error('WARNING: Chrome sandbox disabled by explicit --allow-no-sandbox. Audit only trusted local pages.');

// A user who explicitly passes --config must not silently fall back to defaults on a typo'd path.
if (argv.includes('--config') && !existsSync(configPath)) {
  console.error(`--config file not found: ${configPath}`);
  process.exit(2);
}

function configurationError(message) {
  console.error(String(message));
  process.exit(2);
}

let defCfg;
let userCfg;
try {
  defCfg = JSON.parse(readFileSync(DEFAULT_CONFIG, 'utf8'));
  userCfg = existsSync(configPath) && configPath !== DEFAULT_CONFIG
    ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
} catch (error) {
  configurationError(`invalid JSON configuration: ${error && error.message || error}`);
}
const cfg = { ...defCfg, ...userCfg };

/**
 * Git Bash (MSYS) rewrites a POSIX-looking argument before Node sees it: `--routes /settings`
 * arrives as `C:/Program Files/Git/settings`, and `#/a` as `#A:/`. The runner would then audit
 * `http://host` + that string — a page that does not exist — and report it as a navigation error.
 * The install-root prefix is stripped back off; any other drive-letter shape cannot be undone.
 */
function msysRoots() {
  if (!process.env.MSYSTEM) return [];
  const roots = new Set();
  for (const raw of [process.env.EXEPATH, process.env.SHELL]) {
    if (!raw || !/^[A-Za-z]:[\\/]/.test(raw)) continue;
    let root = raw.replace(/\\/g, '/').replace(/\/+$/, '');
    if (/\.exe$/i.test(root)) root = root.slice(0, root.lastIndexOf('/'));
    root = root.replace(/\/(usr\/)?bin$/i, '');
    roots.add(root.toLowerCase() + '/');
  }
  roots.add('c:/program files/git/');
  return [...roots];
}
function cliRoute(raw) {
  for (const root of msysRoots()) {
    if (raw.replace(/\\/g, '/').toLowerCase().startsWith(root)) return '/' + raw.replace(/\\/g, '/').slice(root.length);
  }
  return raw;
}
const routes = routesOverride !== null ? routesOverride.split(',').map(cliRoute) : cfg.routes;
const viewports = cfg.viewports;
const themes = cfg.themes;
const states = cfg.states;
const scrollPositions = cfg.scrollPositions;
const adaptations = cfg.adaptations ?? [];
const auditCfg = cfg.auditConfig || {};
const baseline = cfg.baseline || [];
const themeInitScripts = cfg.themeInitScripts || {};
const THEME_MEDIA = {
  light: [{ name: 'prefers-color-scheme', value: 'light' }],
  dark: [{ name: 'prefers-color-scheme', value: 'dark' }],
  'forced-colors': [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'forced-colors', value: 'active' }, { name: 'prefers-contrast', value: 'more' }],
  'more-contrast': [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-contrast', value: 'more' }],
};
const THEME_MEDIA_PROOF = {
  'forced-colors': '(forced-colors: active) and (prefers-contrast: more)',
  'more-contrast': '(prefers-contrast: more) and (forced-colors: none)',
};
function themeMedia(theme) {
  return THEME_MEDIA[theme] || [{ name: 'prefers-color-scheme', value: theme }];
}
const ADAPTATIONS = ['zoom-200', 'reflow-320', 'text-spacing'];
const VIEWPORT_ADAPTATIONS = ['zoom-200', 'reflow-320'];
const TEXT_SPACING = { lineHeight: 1.5, letterSpacing: 0.12, wordSpacing: 0.16, paragraphSpacing: 2 };
const TEXT_SPACING_CSS = `*,*::before,*::after{line-height:${TEXT_SPACING.lineHeight}!important;letter-spacing:${TEXT_SPACING.letterSpacing}em!important;word-spacing:${TEXT_SPACING.wordSpacing}em!important}p{margin-bottom:${TEXT_SPACING.paragraphSpacing}em!important}`;
const TEXT_SPACING_INIT = `(()=>{const add=()=>{if(document.getElementById('__ui-audit-text-spacing'))return;const s=document.createElement('style');s.id='__ui-audit-text-spacing';s.textContent=${JSON.stringify(TEXT_SPACING_CSS)};document.documentElement.appendChild(s);};if(document.documentElement)add();else{const o=new MutationObserver(()=>{if(document.documentElement){o.disconnect();add();}});o.observe(document,{childList:true});}})();`;
const TEXT_SPACING_PROOF = `(()=>{const el=document.querySelector('p')||document.body;const cs=getComputedStyle(el);const fs=parseFloat(cs.fontSize)||16;const r=v=>Math.round(v*1000)/1000;return{present:!!document.getElementById('__ui-audit-text-spacing'),probe:el.tagName.toLowerCase(),lineHeight:r(parseFloat(cs.lineHeight)/fs),letterSpacing:r(parseFloat(cs.letterSpacing)/fs),wordSpacing:r(parseFloat(cs.wordSpacing)/fs),paragraphSpacing:el.tagName==='P'?r(parseFloat(cs.marginBottom)/fs):null};})()`;
/**
 * Scripts run on every new document, before the app's own code, in every cell.
 *
 * A real app usually stands behind a gate that has nothing to do with the screen under review —
 * an onboarding tour, a cookie banner, a "what's new" modal. Its dim backdrop covers the page, so
 * every `stateSetups` click lands on the overlay and the cell fails as unreachable. That is not a
 * defect in the screen and cannot be dismissed by a click the runner can express; it has to be
 * suppressed before the app boots, which is what this hook is for (seed localStorage, set a flag).
 */
const initScripts = (() => {
  const raw = cfg.initScripts;
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    if (typeof entry !== 'string' || !entry.trim()) configurationError('initScripts entries must be non-empty strings');
  }
  return list;
})();
const stateMocks = cfg.stateMocks || {};
const apiMockPattern = cfg.apiMockPattern || '**/api/**';
const stateSetups = cfg.stateSetups || {};
const keyboardCfg = cfg.keyboardProbe || {};
const hoverCfg = cfg.hoverProbe || {};
const sourceCfg = cfg.sourceProbe ?? {};
const waitForSelector = cfg.waitForSelector || null;
const workers = Number(cfg.workers ?? 2);
const settleMs = Number(process.env.UI_AUDIT_SETTLE_MS ?? cfg.settleMs ?? 1200);

/**
 * Chrome launch mode.
 *
 * The defaults are deliberate, not incidental: `--headless=new` plus `--disable-gpu` pins every
 * run to Chrome's software rasterizer, so a threshold measured on one machine means the same
 * thing on another and in CI, where there is no GPU at all. That determinism is the point of the
 * tool, which is why it stays the default.
 *
 * It is still a rendering choice, and a rendering choice a visual audit should be able to state
 * and change. `disableGpu: false` hands the page back to the real driver (useful when the screen
 * under review is GPU-composited and you want to see what a user with a GPU sees); `headed: true`
 * puts a visible window on screen, which is the fastest way to find out why a cell that "times
 * out waiting for condition" never got where it was going. `chromeArgs` appends anything else.
 *
 * Process-level arguments — the debugging port, the throwaway profile, the sandbox — are not
 * configurable here. They are how the runner talks to Chrome at all, not how the page is painted.
 * The resolved set is recorded in coverage.json so a run's rendering path is part of its evidence.
 */
const chromeHeaded = process.env.UI_AUDIT_HEADED === '1' || cfg.headed === true;
const chromeDisableGpu = process.env.UI_AUDIT_DISABLE_GPU != null
  ? process.env.UI_AUDIT_DISABLE_GPU !== '0'
  : cfg.disableGpu !== false;
const extraChromeArgs = (() => {
  const fromEnv = process.env.UI_AUDIT_CHROME_ARGS;
  const raw = fromEnv != null ? fromEnv.split(/\s+/).filter(Boolean) : cfg.chromeArgs;
  if (raw == null) return [];
  if (!Array.isArray(raw)) configurationError('chromeArgs must be an array of strings');
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) configurationError('chromeArgs entries must be non-empty strings');
  }
  return raw;
})();

/** How the page gets painted — the part of the launch line a caller may legitimately change. */
const renderingChromeArgs = [
  ...(chromeHeaded ? [] : ['--headless=new']),
  ...(chromeDisableGpu ? ['--disable-gpu'] : []),
  ...extraChromeArgs,
];

function requireNonEmptyArray(name, value) {
  if (!Array.isArray(value) || value.length === 0) configurationError(`${name} must be a non-empty array`);
}

requireNonEmptyArray('routes', routes);
requireNonEmptyArray('viewports', viewports);
requireNonEmptyArray('themes', themes);
requireNonEmptyArray('states', states);
requireNonEmptyArray('scrollPositions', scrollPositions);

routes.forEach((route, index) => {
  if (typeof route !== 'string' || !route.trim()) configurationError(`routes[${index}] must be a non-empty string`);
  // A route is a path, query, or fragment under the base URL. A scheme or drive letter here is
  // either a second URL (never joined correctly) or a Git Bash path rewrite.
  const rewritten = process.env.MSYSTEM && /^[#?]?[A-Za-z]:[\\/]/.test(route);
  if (rewritten || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(route)) {
    configurationError(`routes[${index}] must be a path under the base URL (starting with /, ?, or #), got ${JSON.stringify(route)}` +
      (rewritten ? '. Git Bash rewrote a /-prefixed argument into a Windows path; re-run with MSYS_NO_PATHCONV=1 or put the routes in --config.' : ''));
  }
});
/** Join a route to the base URL; a bare `settings` is a path, not a suffix of the host. */
function routeUrl(route) {
  return baseUrl + (/^[/?#]/.test(route) ? route : '/' + route);
}
viewports.forEach((viewport, index) => {
  if (!viewport || typeof viewport !== 'object' || Array.isArray(viewport)) configurationError(`viewports[${index}] must be an object`);
  if (typeof viewport.name !== 'string' || !viewport.name.trim()) configurationError(`viewports[${index}].name must be a non-empty string`);
  if (!Number.isFinite(viewport.width) || viewport.width <= 0) configurationError(`viewports[${index}].width must be a positive number`);
  if (!Number.isFinite(viewport.height) || viewport.height <= 0) configurationError(`viewports[${index}].height must be a positive number`);
  if (typeof viewport.isMobile !== 'boolean') configurationError(`viewports[${index}].isMobile must be a boolean`);
  if (viewport.dpr != null && (!Number.isFinite(viewport.dpr) || viewport.dpr <= 0)) configurationError(`viewports[${index}].dpr must be a positive number`);
});
themes.forEach((theme, index) => {
  if (typeof theme !== 'string' || !theme.trim()) configurationError(`themes[${index}] must be a non-empty string`);
});
states.forEach((state, index) => {
  if (typeof state !== 'string' || !state.trim()) configurationError(`states[${index}] must be a non-empty string`);
});
scrollPositions.forEach((position, index) => {
  if (!['top', 'mid', 'bottom'].includes(position)) configurationError(`scrollPositions[${index}] must be one of top, mid, bottom`);
});
if (!adaptations || !Array.isArray(adaptations)) configurationError('adaptations must be an array');
if (!themeInitScripts || typeof themeInitScripts !== 'object' || Array.isArray(themeInitScripts)) configurationError('themeInitScripts must be an object');
if (!stateMocks || typeof stateMocks !== 'object' || Array.isArray(stateMocks)) configurationError('stateMocks must be an object');
for (const theme of themes) {
  if (!THEME_MEDIA[theme] &&
      (typeof themeInitScripts[theme] !== 'string' || !themeInitScripts[theme].trim())) {
    configurationError(`themeInitScripts.${theme} must be a non-empty script for custom theme ${JSON.stringify(theme)}`);
  }
}
if (!Number.isInteger(workers) || workers < 1 || workers > 8) {
  configurationError('workers must be an integer between 1 and 8');
}
for (const adaptation of adaptations) {
  if (!ADAPTATIONS.includes(adaptation)) {
    configurationError(`unsupported adaptation: ${JSON.stringify(adaptation)}`);
  }
}
for (const state of Object.keys(stateMocks)) {
  try { normalizedStateRules(state, stateMocks, apiMockPattern); }
  catch (error) { configurationError(error && error.message || error); }
}
// Setups and probe settings are static configuration too: a typo must stop the run before
// Chrome starts, not surface as one unverified cell per matrix entry.
let keyboardSettings;
let hoverSettings;
let sourceSettings;
try {
  if (!stateSetups || typeof stateSetups !== 'object' || Array.isArray(stateSetups)) throw new Error('stateSetups must be an object');
  for (const state of Object.keys(stateSetups)) validateStateSetup(state, stateSetups[state]);
  keyboardSettings = keyboardProbeSettings(keyboardCfg);
  hoverSettings = hoverProbeSettings(hoverCfg);
  sourceSettings = sourceProbeSettings(sourceCfg);
} catch (error) {
  configurationError(error && error.message || error);
}

// Screenshots this runner names are replaced every run; a PNG left from an earlier matrix
// would otherwise read as evidence for a cell this run never rendered. Other files stay.
const SCREEN_NAME = /_(none|zoom-200|reflow-320|text-spacing)_(top|bottom|full)\.png$/;
const FULL_PAGE_MAX_DEVICE_PX = 16384;
mkdirSync(join(outDir, 'screens'), { recursive: true });
if (defaultOutDir && !existsSync(join(outDir, '.gitignore'))) writeFileSync(join(outDir, '.gitignore'), '*\n');
for (const name of readdirSync(join(outDir, 'screens'))) {
  if (SCREEN_NAME.test(name)) rmSync(join(outDir, 'screens', name), { force: true });
}

// ---------- chrome ----------
// Launch, process-tree cleanup, and the CDP client live in chrome-cdp.mjs, shared verbatim
// with the dom-picker and screen-map skills.
function launchAuditChrome() {
  const args = [...renderingChromeArgs, '--no-first-run', '--disable-extensions'];
  if (allowNoSandbox) args.splice(renderingChromeArgs.length, 0, '--no-sandbox');
  return launchChrome({ args, profilePrefix: 'ui-audit-profile-' });
}

// ---------- aggregation ----------
function countSev(fs) { const c = { Fail: 0, Risk: 0, Polish: 0 }; for (const f of fs) if (c[f.severity] != null) c[f.severity]++; return c; }
// Screenshot filenames are built from this, so every character Windows forbids in a path has to
// go — a route with a query string (`/editor?demo`) otherwise fails every cell at the screenshot
// write with ENOENT, which reads like a missing directory rather than an illegal name.
function slug(r) { return r.replace(/^\//, '').replace(/[\\/:*?"<>|]+/g, '_') || 'root'; }
const severityRank = { Polish: 1, Risk: 2, Fail: 3 };
function sameCell(a, b) {
  return ['route', 'viewport', 'theme', 'state', 'adaptation'].every(field => a && b && a[field] === b[field]);
}
function aggregateFindings(source) {
  const by = new Map();
  for (const finding of source) {
    const cell = finding.cell ? structuredClone(finding.cell) : null;
    // Route is part of the aggregate identity: an identical component selector
    // on two screens is not necessarily the same root cause.
    const key = JSON.stringify([cell && cell.route, finding.rule, finding.selector]);
    if (!by.has(key)) {
      by.set(key, { ...structuredClone(finding), instances: 1, cells: cell ? [cell] : [] });
      continue;
    }
    const current = by.get(key);
    current.instances++;
    if (cell && !current.cells.some(seen => sameCell(cell, seen))) current.cells.push(cell);
    if ((severityRank[finding.severity] || 0) > (severityRank[current.severity] || 0)) {
      by.set(key, { ...structuredClone(finding), instances: current.instances, cells: current.cells });
    }
  }
  return [...by.values()];
}
async function waitFor(fn, timeout = 20000, interval = 50) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error('timed out waiting for condition');
}

async function nextPaint(cdp, sessionId) {
  await runtimeJson(cdp, sessionId,
    'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({ok:true}))))');
}

async function nextFrame(cdp, sessionId) {
  await runtimeJson(cdp, sessionId,
    'new Promise(resolve=>requestAnimationFrame(()=>resolve({ok:true})))');
}

async function runtimeJson(cdp, sessionId, expression) {
  const response = await cdp.send('Runtime.evaluate', {
    expression: `(async()=>JSON.stringify(await (${expression})))()`, returnByValue: true, awaitPromise: true
  }, sessionId);
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || 'page evaluation failed');
  }
  return JSON.parse(response.result.value);
}

function axNameOf(response) {
  const node = response && response.nodes && response.nodes[0];
  if (!node || node.ignored) return null;
  const name = node.name && typeof node.name.value === 'string' ? node.name.value.replace(/\s+/g, ' ').trim() : '';
  const used = ((node.name && node.name.sources) || []).find(source => !source.superseded && source.value && source.value.value);
  let from = null;
  if (name && used) {
    if (used.type === 'contents' || used.type === 'placeholder') from = used.type;
    else if (used.attribute) from = used.attribute;
    else if (/^label/.test(used.nativeSource || '')) from = 'label';
    else from = used.nativeSource || used.type;
  }
  return { name, from };
}

async function collectAccessibleNames(cdp, sessionId) {
  const started = Date.now();
  let listId = null;
  try {
    const listed = await cdp.send('Runtime.evaluate', { expression: 'window.__uiAuditNameTargets()' }, sessionId);
    if (listed.exceptionDetails || !listed.result || !listed.result.objectId) throw new Error(listed.exceptionDetails?.text || 'no name target list');
    listId = listed.result.objectId;
    const props = await cdp.send('Runtime.getProperties', { objectId: listId, ownProperties: true }, sessionId);
    const elements = props.result.filter(p => /^\d+$/.test(p.name)).sort((a, b) => a.name - b.name)
      .map(p => p.value && p.value.objectId);
    const names = await Promise.all(elements.map(objectId => objectId
      ? cdp.send('Accessibility.getPartialAXTree', { objectId, fetchRelatives: false }, sessionId).then(axNameOf, () => null)
      : null));
    const received = await cdp.send('Runtime.callFunctionOn', {
      objectId: listId, functionDeclaration: 'function(names){return window.__uiAuditReceiveNames(this,names);}',
      arguments: [{ value: names }], returnByValue: true,
    }, sessionId);
    if (received.exceptionDetails) throw new Error(received.exceptionDetails.exception?.description || received.exceptionDetails.text);
    return { status: 'checked', driver: 'cdp-accessibility', elements: elements.length,
      named: names.filter(item => item && item.name).length, unnamed: names.filter(item => item && !item.name).length,
      ignored: names.filter(item => !item).length, ms: Date.now() - started };
  } catch (error) {
    return { status: 'error', driver: 'simplified', reason: String(error && error.message || error), ms: Date.now() - started };
  } finally {
    if (listId) await cdp.send('Runtime.releaseObject', { objectId: listId }, sessionId).catch(() => {});
  }
}

const KEY_CODES = {
  Tab: 9, Enter: 13, Escape: 27, Space: 32, ArrowLeft: 37, ArrowUp: 38,
  ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35
};

/** `Shift+Tab` → { key, modifiers }. `Space` is an alias for the ' ' key. Throws on a bad chord. */
function parseKeyChord(chord) {
  if (typeof chord !== 'string' || !chord) throw new Error('key must be a non-empty string');
  const parts = chord === '+' ? ['+'] : chord.split('+');
  let key = parts.pop();
  if (!key) throw new Error(`key chord ${JSON.stringify(chord)} names no key`);
  if (key === 'Space') key = ' ';
  let modifiers = 0;
  for (const modifier of parts) {
    if (modifier === 'Alt') modifiers |= 1;
    else if (modifier === 'Control' || modifier === 'Ctrl') modifiers |= 2;
    else if (modifier === 'Meta') modifiers |= 4;
    else if (modifier === 'Shift') modifiers |= 8;
    else throw new Error(`unsupported key modifier: ${modifier}`);
  }
  return { key, modifiers };
}

async function dispatchKey(cdp, sessionId, chord) {
  const { key, modifiers } = parseKeyChord(chord);
  const windowsVirtualKeyCode = KEY_CODES[key === ' ' ? 'Space' : key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const code = key === ' ' ? 'Space' : key;
  const params = { key, code, modifiers, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode };
  // A key that types is a `keyDown` carrying its text; that is what makes Chrome run the
  // default action (Enter submits or activates, Space toggles). `rawKeyDown` sends the bare
  // keydown event only, so `press Enter` on a button did nothing.
  if (key === 'Enter') params.text = params.unmodifiedText = '\r';
  else if (key.length === 1 && (modifiers & 7) === 0) {
    params.text = (modifiers & 8) ? key.toUpperCase() : key;
    params.unmodifiedText = key;
  }
  await cdp.send('Input.dispatchKeyEvent', { type: params.text ? 'keyDown' : 'rawKeyDown', ...params }, sessionId);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params }, sessionId);
}

async function actionTarget(cdp, sessionId, selector, timeoutMs = 5000) {
  const encoded = JSON.stringify(selector);
  return waitFor(() => runtimeJson(cdp, sessionId, `(()=>{const matches=document.querySelectorAll(${encoded});if(matches.length!==1)return matches.length?{error:'matched '+matches.length+' elements'}:null;const el=matches[0];el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();const s=getComputedStyle(el);if(s.display==='none'||s.visibility==='hidden'||r.width<=0||r.height<=0||el.disabled)return null;return{x:r.left+r.width/2,y:r.top+r.height/2,checked:!!el.checked};})()`), timeoutMs).then(result => {
    if (result.error) throw new Error(`selector ${JSON.stringify(selector)} ${result.error}; actions require exactly one element`);
    return result;
  });
}

/**
 * Static checks for one `stateSetups` entry, run for every entry before Chrome starts. Returns
 * the upload file lists resolved to absolute paths, keyed by action index.
 */
function validateStateSetup(state, spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`stateSetups.${state} must be an object`);
  const actions = spec.actions || [];
  const expects = spec.expect;
  if (!Array.isArray(actions)) throw new Error(`stateSetups.${state}.actions must be an array`);
  if (!Array.isArray(expects) || !expects.length) throw new Error(`stateSetups.${state}.expect must be a non-empty array`);
  // A state can sit behind work that takes much longer than a paint — a parsed upload, a
  // recognition pass, a scene load. The 5s default is right for a click that opens a menu and
  // wrong for those, and a state that cannot be reached is reported as unverified coverage, so
  // the wrong default silently shrinks the matrix.
  if (spec.timeoutMs != null && (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0)) {
    throw new Error(`stateSetups.${state}.timeoutMs must be a positive number of milliseconds`);
  }
  const allowed = new Set(['click', 'fill', 'press', 'hover', 'check', 'selectOption', 'upload']);
  const files = {};
  actions.forEach((action, index) => {
    const at = `stateSetups.${state}.actions[${index}]`;
    if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error(`${at} must be an object`);
    if (!allowed.has(action.type)) throw new Error(`${at}.type is unsupported: ${JSON.stringify(action.type)}`);
    if (typeof action.selector !== 'string' || !action.selector) throw new Error(`${at}.selector must be non-empty`);
    if ((action.type === 'fill' || action.type === 'selectOption') && typeof action.value !== 'string') throw new Error(`${at}.value must be a string`);
    if (action.type === 'press') {
      if (typeof action.key !== 'string' || !action.key) throw new Error(`${at}.key must be non-empty`);
      try { parseKeyChord(action.key); } catch (error) { throw new Error(`${at}.key: ${error.message}`); }
    }
    if (action.type === 'upload') {
      if (!Array.isArray(action.files) || !action.files.length) throw new Error(`${at}.files must be a non-empty array of paths`);
      files[index] = action.files.map(file => {
        if (typeof file !== 'string' || !file) throw new Error(`${at}.files entries must be non-empty paths`);
        const full = resolvePath(file);
        // A missing fixture would otherwise surface as an unexplained chooser timeout.
        if (!existsSync(full)) throw new Error(`${at} file not found: ${full}`);
        return full;
      });
    }
  });
  expects.forEach((expectation, index) => {
    const at = `stateSetups.${state}.expect[${index}]`;
    if (!expectation || typeof expectation !== 'object' || Array.isArray(expectation)) throw new Error(`${at} must be an object`);
    if (typeof expectation.selector !== 'string' || !expectation.selector) throw new Error(`${at}.selector must be non-empty`);
    if (!['visible', 'hidden', 'attached', 'detached'].includes(expectation.state || 'visible')) throw new Error(`${at}.state is unsupported: ${JSON.stringify(expectation.state)}`);
  });
  return files;
}

async function applyStateSetup(cdp, sessionId, state, setups, defaultTimeoutMs = 5000) {
  const spec = setups[state];
  if (spec == null) return { configured: false, driver: 'none', status: 'not-configured', actions: 0, assertions: 0 };
  const uploadFiles = validateStateSetup(state, spec);
  const actions = spec.actions || [];
  const expects = spec.expect;
  const timeoutMs = spec.timeoutMs ?? defaultTimeoutMs;

  for (let index = 0; index < actions.length; index++) {
    const action = actions[index];
    const point = await actionTarget(cdp, sessionId, action.selector, timeoutMs);
    const encoded = JSON.stringify(action.selector);
    if (action.type === 'click' || (action.type === 'check' && !point.checked)) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 }, sessionId);
    } else if (action.type === 'hover') {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, sessionId);
    } else if (action.type === 'fill') {
      await runtimeJson(cdp, sessionId, `(()=>{const el=document.querySelector(${encoded});el.focus();if(typeof el.select==='function')el.select();return{ok:true};})()`);
      await cdp.send('Input.insertText', { text: action.value }, sessionId);
    } else if (action.type === 'press') {
      await runtimeJson(cdp, sessionId, `(()=>{document.querySelector(${encoded}).focus();return{ok:true};})()`);
      await dispatchKey(cdp, sessionId, action.key);
    } else if (action.type === 'upload') {
      // The selector names the **trigger** the user presses, not the file input. A page commonly
      // creates `<input type=file>`, clicks it and removes it again, so the input is never a
      // stable, visible, single-match selector — and `actionTarget` would reject it as hidden.
      // Intercepting the chooser is what makes such a page reachable at all.
      const files = uploadFiles[index];
      await cdp.send('DOM.enable', {}, sessionId);
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId);
      try {
        // Subscribe before the click: the chooser can open in the same task as the press.
        const opened = cdp.onceFiltered('Page.fileChooserOpened', sessionId, null, timeoutMs);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 }, sessionId);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 }, sessionId);
        const chooser = await opened.catch(() => {
          throw new Error(`stateSetups.${state}.actions[${index}] pressed ${JSON.stringify(action.selector)} but no file chooser opened within ${timeoutMs}ms`);
        });
        if (chooser.backendNodeId == null) {
          throw new Error(`stateSetups.${state}.actions[${index}] file chooser reported no backendNodeId; this Chrome is too old for upload actions`);
        }
        await cdp.send('DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId }, sessionId);
      } finally {
        // Leaving interception on would swallow a chooser a later cell opens for real.
        try { await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }, sessionId); } catch {}
      }
    } else if (action.type === 'selectOption') {
      const value = JSON.stringify(action.value);
      await runtimeJson(cdp, sessionId, `(()=>{const el=document.querySelector(${encoded});for(const option of el.options)option.selected=option.value===${value};el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return{ok:true};})()`);
      const selected = await runtimeJson(cdp, sessionId, `({value:document.querySelector(${encoded}).value})`);
      if (selected.value !== action.value) throw new Error(`stateSetups.${state}.actions[${index}] could not select ${JSON.stringify(action.value)}`);
    }
    if (action.type === 'check') {
      const checked = await runtimeJson(cdp, sessionId, `({checked:!!document.querySelector(${encoded}).checked})`);
      if (!checked.checked) throw new Error(`stateSetups.${state}.actions[${index}] did not check the target`);
    }
    await nextPaint(cdp, sessionId);
  }

  for (let index = 0; index < expects.length; index++) {
    const expectation = expects[index];
    const selector = expectation.selector;
    const expectedState = expectation.state || 'visible';
    const encoded = JSON.stringify(selector);
    await waitFor(async () => {
      const actual = await runtimeJson(cdp, sessionId, `(()=>{const matches=[...document.querySelectorAll(${encoded})];return{count:matches.length,visible:matches.filter(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.height>0;}).length};})()`);
      if (expectedState === 'attached') return actual.count > 0;
      if (expectedState === 'detached') return actual.count === 0;
      if (expectedState === 'visible') return actual.visible > 0;
      return actual.visible === 0;
    }, timeoutMs);
  }
  return { configured: true, driver: 'structured-actions', status: 'checked', actions: actions.length, assertions: expects.length };
}

function globRegex(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$');
}

function normalizedStateRules(state, mocks, fallbackPattern) {
  const explicit = Object.prototype.hasOwnProperty.call(mocks, state);
  let rules = explicit ? mocks[state] : null;
  let fallback = false;
  if (!explicit && ['empty', 'error', 'loading'].includes(state)) {
    fallback = true;
    if (state === 'empty') rules = [{ pattern: fallbackPattern, status: 200, contentType: 'application/json', body: [] }];
    if (state === 'error') rules = [{ pattern: fallbackPattern, status: 500, contentType: 'application/json', body: { error: 'ui-audit forced error' } }];
    if (state === 'loading') rules = [{ pattern: fallbackPattern, hold: true }];
  }
  if (rules == null) {
    if (explicit) throw new Error(`stateMocks.${state} must be a non-empty array`);
    return { explicit: false, fallback: false, rules: [] };
  }
  if (!Array.isArray(rules)) throw new Error(`stateMocks.${state} must be an array`);
  if (explicit && rules.length === 0) throw new Error(`stateMocks.${state} must be a non-empty array`);
  const normalized = rules.map((rule, index) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error(`stateMocks.${state}[${index}] must be an object`);
    if (typeof rule.pattern !== 'string' || !rule.pattern) throw new Error(`stateMocks.${state}[${index}] requires pattern`);
    const hasBody = Object.prototype.hasOwnProperty.call(rule, 'body');
    const holds = rule.hold === true;
    if (hasBody === holds) throw new Error(`stateMocks.${state}[${index}] requires exactly one of body or hold:true`);
    const body = typeof rule.body === 'string' ? rule.body : JSON.stringify(rule.body);
    const rawMethod = rule.method ?? 'any';
    if (typeof rawMethod !== 'string' || !rawMethod.trim()) throw new Error(`stateMocks.${state}[${index}].method must be a non-empty HTTP method or "any"`);
    const method = ['any', '*'].includes(rawMethod.trim().toLowerCase()) ? 'any' : rawMethod.trim().toUpperCase();
    if (method !== 'any' && !/^[!#$%&'*+\-.^_`|~0-9A-Z]+$/.test(method)) throw new Error(`stateMocks.${state}[${index}].method is invalid`);
    const minMatches = rule.minMatches ?? 1;
    if (!Number.isInteger(minMatches) || minMatches < 1) throw new Error(`stateMocks.${state}[${index}].minMatches must be an integer of at least 1`);
    const status = Number(rule.status ?? 200);
    if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error(`stateMocks.${state}[${index}].status must be an integer from 100 to 599`);
    return {
      pattern: rule.pattern,
      matcher: globRegex(rule.pattern),
      method,
      minMatches,
      status,
      contentType: String(rule.contentType || 'application/json'),
      body,
      hold: holds
    };
  });
  return { explicit, fallback, rules: normalized };
}

async function installStateMock(cdp, sessionId, state, mocks, fallbackPattern) {
  const spec = normalizedStateRules(state, mocks, fallbackPattern);
  const proof = {
    configured: spec.rules.length > 0,
    explicit: spec.explicit,
    fallback: spec.fallback,
    driver: spec.explicit ? 'configured-mock' : (spec.fallback ? 'fallback-mock' : (state === 'default' ? 'page-default' : 'none')),
    interceptions: 0,
    held: 0,
    rules: spec.rules.map(rule => ({
      pattern: rule.pattern,
      method: rule.method,
      minMatches: rule.minMatches,
      matches: 0,
      held: 0,
      status: 'not-forced'
    })),
    error: null
  };
  if (!spec.rules.length) return { proof, flush: async () => {}, cleanup: async () => {} };

  const held = new Set();
  const pending = new Set();
  await cdp.send('Fetch.enable', {
    patterns: spec.rules.map(rule => ({ urlPattern: rule.pattern, requestStage: 'Request' }))
  }, sessionId);
  const stop = cdp.listen('Fetch.requestPaused', sessionId, params => {
    const task = (async () => {
      const ruleIndex = spec.rules.findIndex(candidate => candidate.matcher.test(params.request.url) &&
        (candidate.method === 'any' || candidate.method === String(params.request.method || '').toUpperCase()));
      if (ruleIndex < 0) {
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId }, sessionId);
        return;
      }
      const rule = spec.rules[ruleIndex];
      const ruleProof = proof.rules[ruleIndex];
      proof.interceptions++;
      ruleProof.matches++;
      if (rule.hold) {
        proof.held++;
        ruleProof.held++;
        held.add(params.requestId);
        return;
      }
      await cdp.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: rule.status,
        responseHeaders: [{ name: 'Content-Type', value: rule.contentType }],
        body: Buffer.from(rule.body ?? '', 'utf8').toString('base64')
      }, sessionId);
    })().catch(error => { proof.error = String(error && error.message || error); });
    pending.add(task);
    task.finally(() => pending.delete(task));
  });
  return {
    proof,
    flush: async () => {
      while (pending.size) await Promise.allSettled([...pending]);
    },
    cleanup: async () => {
      stop();
      for (const requestId of held) {
        try { await cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId); } catch {}
      }
      await Promise.allSettled([...pending]);
      try { await cdp.send('Fetch.disable', {}, sessionId); } catch {}
    }
  };
}

function stateMockSnapshot(proof) {
  const rules = (proof.rules || []).map(rule => ({
    pattern: rule.pattern,
    method: rule.method,
    minMatches: rule.minMatches,
    matches: rule.matches,
    held: rule.held,
    status: rule.matches >= rule.minMatches ? 'checked' : 'not-forced'
  }));
  let status = 'not-applicable';
  if (proof.error) status = 'error';
  else if (rules.length) status = rules.every(rule => rule.status === 'checked') ? 'checked' : 'not-forced';
  return {
    configured: proof.configured,
    explicit: proof.explicit,
    fallback: proof.fallback,
    driver: proof.driver,
    status,
    rules
  };
}

function keyboardFinding(rule, selector, message, measured, rect, suggestedFix, options = {}) {
  return { rule, severity: options.severity || 'Fail', confidence: options.confidence || 'auto-measured',
    category: options.category || 'keyboard', standard: options.standard || null, selector, message,
    measured, threshold: options.threshold || {}, rect: rect || null, suggestedFix };
}

function keyboardProbeSettings(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('keyboardProbe must be an object');
  const maxSteps = Number(config.maxSteps ?? 120);
  const settle = Number(config.settleMs ?? 0);
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 1000) throw new Error('keyboardProbe.maxSteps must be an integer between 1 and 1000');
  if (!Number.isInteger(settle) || settle < 0 || settle > 5000) throw new Error('keyboardProbe.settleMs must be an integer between 0 and 5000');
  return { maxSteps, settle };
}

async function runKeyboardProbe(cdp, sessionId, settings, whitelist = [], baselineEntries = []) {
  const { maxSteps, settle } = settings;
  const findings = [];
  const whitelistJson = JSON.stringify(whitelist || []);
  await runtimeJson(cdp, sessionId, 'window.__uiAuditKeyboardProbe.captureFocusBaselines()');
  const modal = await runtimeJson(cdp, sessionId, `window.__uiAuditKeyboardProbe.modalPlan(${whitelistJson})`);
  const violations = [];
  if (modal.present) {
    if (!modal.activeInside) violations.push({ type: 'initial-focus-outside', focused: modal.activeSelector });
    for (const [boundary, chord, direction] of [['last', 'Tab', 'forward'], ['first', 'Shift+Tab', 'reverse']]) {
      const focused = await runtimeJson(cdp, sessionId, `window.__uiAuditKeyboardProbe.focusModalBoundary(${JSON.stringify(boundary)})`);
      if (!focused.ok) { violations.push({ type: 'boundary-focus-failed', direction, focused: focused.active }); continue; }
      await dispatchKey(cdp, sessionId, chord);
      if (settle) await sleep(settle); else await nextFrame(cdp, sessionId);
      const active = await runtimeJson(cdp, sessionId, `window.__uiAuditKeyboardProbe.inspectActive(${whitelistJson})`);
      const expectedSelector = direction === 'forward' ? modal.firstSelector : modal.lastSelector;
      if (!active.inModal) violations.push({ type: 'focus-escaped', direction, focused: active.selector });
      else if (active.selector !== expectedSelector) violations.push({ type: 'wrong-boundary-wrap', direction, focused: active.selector, expected: expectedSelector });
    }
    if (violations.length && !modal.whitelisted) findings.push(keyboardFinding('focusTrapLeak', modal.selector,
      'Modal keyboard focus is not contained: ' + violations.map(v => v.type + (v.direction ? ` (${v.direction})` : '')).join('; ') + '.',
      { violations, tabbableCount: modal.tabbableCount || 0 }, null,
      'Move initial focus into the dialog and wrap forward/reverse Tab at its boundaries.'));
  }

  const traversal = await runtimeJson(cdp, sessionId, 'window.__uiAuditKeyboardProbe.traversalPlan()');
  const expected = Number(traversal.expected || 0);
  const visited = [];
  const obscured = new Set();
  const focusSignals = new Set();
  if (expected) {
    const started = await runtimeJson(cdp, sessionId, 'window.__uiAuditKeyboardProbe.focusTraversalStart()');
    if (!started.ok) return { findings, proof: { status: 'error', reason: 'could not focus first tab stop', expected, visited: 0, dialogs: modal.visibleModalCount || 0, modalSelector: modal.selector || null, maxSteps } };
    for (let step = 0; step < maxSteps; step++) {
      const trusted = step > 0;
      const active = await runtimeJson(cdp, sessionId, `window.__uiAuditKeyboardProbe.inspectActive(${whitelistJson},${trusted})`);
      if (!active.documentFocus || visited.includes(active.selector)) break;
      visited.push(active.selector);
      if (active.fullyObscured && !active.whitelisted && !obscured.has(active.selector)) {
        obscured.add(active.selector);
        findings.push(keyboardFinding('focusObscured', active.selector,
          'Keyboard focus is completely hidden by author-created layout or overlay.',
          { reason: active.reason, coveringSelector: active.coveringSelector }, active.rect,
          'Reflow the surface or add scroll padding so every focused control remains at least partially visible.'));
      }
      const indicator = active.focusIndicator || {};
      if (trusted && !active.whitelisted && !focusSignals.has(active.selector)) {
        focusSignals.add(active.selector);
        if (indicator.status === 'missing') {
          findings.push(keyboardFinding('focusIndicatorMissing', active.selector,
            'Trusted keyboard focus has no visible user-agent or author-provided indicator.',
            { indicator }, active.rect,
            'Preserve the browser outline or add a visible :focus-visible treatment.',
            { standard: 'WCAG 2.4.7' }));
        } else if (indicator.status === 'low-contrast') {
          findings.push(keyboardFinding('focusIndicatorContrast', active.selector,
            `Keyboard focus indicator contrast ${indicator.contrast}:1 is below 3:1.`,
            { indicator }, active.rect,
            'Use an outline or border color with at least 3:1 contrast against adjacent colors.',
            { standard: 'WCAG 1.4.11', threshold: { minContrast: 3 } }));
        } else if (indicator.status === 'review') {
          findings.push(keyboardFinding('focusIndicatorReview', active.selector,
            'Keyboard focus is styled with a complex treatment whose visibility or contrast needs pixel review.',
            { indicator }, active.rect,
            'Pixel-check the focused screenshot; prefer a simple high-contrast outline when possible.',
            { severity: 'Risk', confidence: 'needs-visual', standard: 'WCAG 2.4.7 / 1.4.11' }));
        }
      }
      if (visited.length >= expected) break;
      await dispatchKey(cdp, sessionId, 'Tab');
      if (settle) await sleep(settle); else await nextFrame(cdp, sessionId);
    }
  }
  let status = modal.present || expected ? 'checked' : 'not-applicable';
  let reason;
  if (expected && visited.length < expected) {
    status = 'incomplete';
    reason = `visited ${visited.length} of ${expected} tab stops before focus repeated or left the document`;
  }
  const proof = { status, expected, visited: visited.length, dialogs: modal.visibleModalCount || 0, modalSelector: modal.selector || null, maxSteps };
  if (reason) proof.reason = reason;
  const baselineKeys = new Set((baselineEntries || []).filter(item => item && typeof item === 'object')
    .map(item => `${item.rule}|${item.selector}`));
  return { findings: findings.filter(finding => !baselineKeys.has(`${finding.rule}|${finding.selector}`)), proof };
}

// Escape closes dialogs, so this probe is destructive by design. It must run after
// every rule pass, screenshot, and other probe in the cell; nothing may read the
// post-Escape DOM as evidence for anything else.
async function runEscapeProbe(cdp, sessionId, settings, whitelist = [], baselineEntries = []) {
  const { settle } = settings;
  const plan = await runtimeJson(cdp, sessionId, `window.__uiAuditKeyboardProbe.escapePlan(${JSON.stringify(whitelist || [])})`);
  if (!plan.present) {
    return { findings: [], proof: { status: 'not-applicable', reason: 'no visible modal dialog in this cell', dialogs: 0, probed: 0, closed: 0 } };
  }
  if (plan.exempt) {
    return { findings: [], proof: { status: 'not-applicable', reason: `dialog is exempt: ${plan.exemptReason}`,
      dialogs: plan.visibleModalCount, modalSelector: plan.selector, probed: 0, closed: 0 } };
  }
  // A user presses Escape with their attention — and focus — inside the dialog.
  await runtimeJson(cdp, sessionId, 'window.__uiAuditKeyboardProbe.focusModalBoundary("first")');
  await dispatchKey(cdp, sessionId, 'Escape');
  if (settle) await sleep(settle); else await nextFrame(cdp, sessionId);
  const result = await runtimeJson(cdp, sessionId, `window.__uiAuditKeyboardProbe.escapeResult(${JSON.stringify(plan.selector)})`);
  const findings = [];
  if (result.stillOpen && !plan.whitelisted) {
    findings.push(keyboardFinding('modalEscapeUnhandled', plan.selector,
      'Modal dialog stays open after trusted Escape. Escape is the exit users try before reading anything, so a dialog that ignores it holds the interrupted task hostage to finding the right button.',
      { stillOpen: true, tabbableCount: plan.tabbableCount, visibleModalCount: result.visibleModalCount },
      plan.rect,
      'Close the dialog on Escape and treat it as cancel, leaving the underlying task untouched. If it genuinely must not be dismissible, mark it data-ui-audit-escape-exempt="<reason>".',
      { standard: 'ARIA APG modal dialog', category: 'widget-contract' }));
  }
  const baselineKeys = new Set((baselineEntries || []).filter(item => item && typeof item === 'object')
    .map(item => `${item.rule}|${item.selector}`));
  return {
    findings: findings.filter(finding => !baselineKeys.has(`${finding.rule}|${finding.selector}`)),
    proof: { status: 'checked', dialogs: plan.visibleModalCount, modalSelector: plan.selector,
      probed: 1, closed: result.stillOpen ? 0 : 1 }
  };
}

function pointerFinding(group) {
  return {
    rule: 'missingHoverFeedback',
    severity: 'Risk',
    confidence: 'visual-judgment',
    category: 'heuristic',
    selector: group.groupSelector,
    message: `${group.targets.length} pointer-hovered controls in the same dense semantic group have no visible feedback beyond cursor state.`,
    measured: {
      visualStyleChanged: false,
      cursorChangeIgnored: true,
      dense: true,
      sameSemanticGroup: true,
      targetSelectors: group.targets.map(target => target.selector),
      nearestInteractiveGapPx: Math.min(...group.targets.map(target => target.nearestInteractiveGapPx ?? Infinity)),
      groupSelector: group.groupSelector
    },
    threshold: { denseGapPx: group.denseGapPx },
    rect: group.rect || null,
    suggestedFix: 'Add a visible :hover treatment such as a background, border, underline, shadow, icon, or tooltip change; keep keyboard focus styling distinct too.'
  };
}

function hoverProbeSettings(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('hoverProbe must be an object');
  const maxTargets = Number(config.maxTargets ?? 80);
  const settle = Number(config.settleMs ?? 0);
  const maxWait = Number(config.maxWaitMs ?? 250);
  const denseGapPx = Number(config.denseGapPx ?? 12);
  if (!Number.isInteger(maxTargets) || maxTargets < 1 || maxTargets > 1000) throw new Error('hoverProbe.maxTargets must be an integer between 1 and 1000');
  if (!Number.isInteger(settle) || settle < 0 || settle > 5000) throw new Error('hoverProbe.settleMs must be an integer between 0 and 5000');
  if (!Number.isInteger(maxWait) || maxWait < settle || maxWait > 5000) throw new Error('hoverProbe.maxWaitMs must be an integer between settleMs and 5000');
  if (!Number.isFinite(denseGapPx) || denseGapPx < 0 || denseGapPx > 100) throw new Error('hoverProbe.denseGapPx must be between 0 and 100');
  return { maxTargets, settle, maxWait, denseGapPx };
}

async function runPointerProbe(cdp, sessionId, isMobile, settings, whitelist = [], baselineEntries = [], contrast = {}) {
  const { maxTargets, settle, maxWait, denseGapPx } = settings;
  if (isMobile) return { findings: [], proof: { status: 'not-applicable', expected: 0, checked: 0, missing: 0, maxTargets } };

  const whitelistJson = JSON.stringify(whitelist || []);
  const plan = await runtimeJson(cdp, sessionId,
    `window.__uiAuditPointerProbe.plan(${whitelistJson},${maxTargets},${denseGapPx},${JSON.stringify(contrast || {})})`);
  if (!plan.expected) return { findings: [], proof: { status: 'not-applicable', expected: 0, checked: 0, missing: 0, maxTargets } };

  const missingTargets = [];
  const coveredTargets = [];
  let stableCovers = 0;
  const hoverSignals = [];
  const tooltipWait = { misses: 0, shortened: false, spentMs: 0, unchecked: 0 };
  const seenTooltips = new Set();
  const initialScroll = await runtimeJson(cdp, sessionId, '({x:window.scrollX,y:window.scrollY})');
  let checked = 0;
  try {
    for (const target of plan.targets) {
      const neutral = await runtimeJson(cdp, sessionId, 'window.__uiAuditPointerProbe.neutralPoint()');
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: neutral.x, y: neutral.y }, sessionId);
      if (settle) await sleep(settle);
      const prepareExpression = `window.__uiAuditPointerProbe.prepare(${JSON.stringify(target.selector)})`;
      let prepared = await runtimeJson(cdp, sessionId, prepareExpression);
      if (!prepared.ok) throw new Error(`hover target ${target.selector}: ${prepared.reason}`);
      // A layer over the control is often transient (the previous target's flyout closing);
      // give it a moment, then skip the control: a pointer cannot hover what it cannot reach.
      // A cover that stays the same element is part of the layout (a view cube's back faces), not
      // a closing flyout: stop retrying it, and stop retrying at all once a cell has several.
      for (let attempt = 0; prepared.covered && attempt < COVER_RETRIES && stableCovers < COVER_STABLE_LIMIT; attempt++) {
        const before = prepared.coveredBy;
        await sleep(COVER_RETRY_MS);
        prepared = await runtimeJson(cdp, sessionId, prepareExpression);
        if (!prepared.ok) throw new Error(`hover target ${target.selector}: ${prepared.reason}`);
        if (prepared.covered && prepared.coveredBy === before) { stableCovers++; break; }
      }
      if (prepared.covered) {
        coveredTargets.push({ selector: target.selector, coveredBy: prepared.coveredBy });
        continue;
      }
      await cdp.send('Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: prepared.point.x, y: prepared.point.y }, sessionId);
      const hoveredAt = Date.now();
      if (settle) await sleep(settle); else await nextFrame(cdp, sessionId);
      const inspectExpression = `window.__uiAuditPointerProbe.inspect(${JSON.stringify(target.selector)},${JSON.stringify(prepared.before)},${JSON.stringify(prepared.tooltipsBefore)})`;
      let result = await runtimeJson(cdp, sessionId, inspectExpression);
      if (!result.ok) throw new Error(`hover target ${target.selector}: ${result.reason}`);
      if (!result.hovered) {
        // Moving onto the control can itself raise a layer over it (a hover card on a neighbour).
        const hit = await runtimeJson(cdp, sessionId,
          `window.__uiAuditPointerProbe.hitAt(${JSON.stringify(target.selector)},${prepared.point.x},${prepared.point.y})`);
        if (!hit.inside) {
          coveredTargets.push({ selector: target.selector, coveredBy: hit.hit });
          continue;
        }
        throw new Error(`hover target ${target.selector}: trusted pointer did not reach the target`);
      }
      if (!result.changed && prepared.delayed && maxWait > settle) {
        await sleep(maxWait - settle);
        result = await runtimeJson(cdp, sessionId, inspectExpression);
        if (!result.ok) throw new Error(`hover target ${target.selector}: ${result.reason}`);
        if (!result.hovered) throw new Error(`hover target ${target.selector}: trusted pointer left the target`);
      }
      if (result.checks.iconOnly && !result.checks.tooltip) {
        result.checks.tooltip = await waitForTooltip(cdp, sessionId, target.selector, hoveredAt, tooltipWait);
      }
      hoverSignals.push(...hoverStateSignals(target, prepared, result, Date.now() - hoveredAt, seenTooltips));
      checked++;
      if (!result.changed && target.sameSemanticGroup && target.groupSelector) {
        missingTargets.push({ ...target, denseGapPx, rect: prepared.rect });
      }
    }
  } finally {
    try {
      const neutral = await runtimeJson(cdp, sessionId, 'window.__uiAuditPointerProbe.neutralPoint()');
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: neutral.x, y: neutral.y }, sessionId);
      await cdp.send('Runtime.evaluate', { expression: `window.scrollTo(${initialScroll.x},${initialScroll.y})` }, sessionId);
    } catch {}
  }
  const baselineKeys = new Set((baselineEntries || []).filter(item => item && typeof item === 'object')
    .map(item => `${item.rule}|${item.selector}`));
  const unbaselined = missingTargets.filter(target => !baselineKeys.has(`missingHoverFeedback|${target.selector}`));
  const grouped = new Map();
  for (const target of unbaselined) {
    if (!grouped.has(target.groupSelector)) grouped.set(target.groupSelector, []);
    grouped.get(target.groupSelector).push(target);
  }
  const clean = [...grouped.entries()].map(([groupSelector, targets]) => pointerFinding({
    groupSelector,
    targets,
    denseGapPx,
    rect: targets[0]?.rect || null
  })).filter(finding => !baselineKeys.has(`${finding.rule}|${finding.selector}`));
  const stateSignals = hoverSignals.filter(signal => !baselineKeys.has(`${signal.rule}|${signal.selector}`));
  const mostlyCovered = coveredTargets.length > 0 && coveredTargets.length * 2 >= plan.expected;
  const proof = {
    status: plan.truncated || mostlyCovered || tooltipWait.unchecked ? 'incomplete' : 'checked',
    expected: plan.expected,
    checked,
    missing: clean.length,
    maxTargets
  };
  if (coveredTargets.length) {
    proof.covered = coveredTargets.length;
    proof.coveredTargets = coveredTargets.slice(0, 5);
  }
  if (tooltipWait.shortened) proof.tooltipWait = 'shortened after 3 icon buttons showed no tooltip within 800ms';
  if (tooltipWait.unchecked) proof.tooltipUnchecked = `${tooltipWait.unchecked} icon buttons not waited on after the ${TOOLTIP_BUDGET_MS}ms tooltip budget`;
  if (plan.truncated) proof.reason = `checked ${checked} of ${plan.expected} hover targets before reaching maxTargets`;
  else if (tooltipWait.unchecked) proof.reason = `${tooltipWait.unchecked} icon buttons were not waited on for a tooltip after the ${TOOLTIP_BUDGET_MS}ms cell budget; split the screen into more routes or states so each cell has fewer icon buttons`;
  else if (mostlyCovered) proof.reason = `${coveredTargets.length} of ${plan.expected} hover targets stayed covered by another layer (first: ${coveredTargets[0].coveredBy}); close the overlay or audit the state behind it`;
  return { findings: clean.concat(stateSignals), proof };
}

const COVER_RETRIES = 3;
const COVER_RETRY_MS = 150;
const COVER_STABLE_LIMIT = 3;

// ---- (unit H) hover state signals, reduced motion, script errors ----
const TOOLTIP_WAIT_MS = 800;
const TOOLTIP_POLL_MS = 100;
const TOOLTIP_BUDGET_MS = 15000;
const TOOLTIP_UNCHECKED = 'unchecked';

// Tooltips open after a 300–700ms delay in most libraries. Once three icon buttons in a cell
// have shown nothing for the full wait, the screen has no hover tooltips, and the rest get one
// short poll instead of 800ms each.
// The cell budget caps the total: past it a button is left unchecked (reported in the proof),
// never flagged on a wait too short for its tooltip delay.
async function waitForTooltip(cdp, sessionId, selector, hoveredAt, state) {
  if (state.spentMs >= TOOLTIP_BUDGET_MS) { state.unchecked++; return TOOLTIP_UNCHECKED; }
  const started = Date.now();
  const deadline = state.misses >= 3 ? started + TOOLTIP_POLL_MS : hoveredAt + TOOLTIP_WAIT_MS;
  const expression = `window.__uiAuditPointerProbe.tooltipCue(${JSON.stringify(selector)})`;
  try {
    while (Date.now() < deadline) {
      await sleep(Math.min(TOOLTIP_POLL_MS, Math.max(0, deadline - Date.now())));
      const cue = await runtimeJson(cdp, sessionId, expression);
      if (cue) { state.misses = 0; return cue; }
    }
  } finally {
    state.spentMs += Date.now() - started;
  }
  if (state.misses >= 3) state.shortened = true;
  else state.misses++;
  return null;
}

// A tooltip names a control; an explanation belongs in a help popover opened on purpose.
// Thresholds: the bimax editor's 332 Korean tooltip/title strings have a median of 5 and a 90th
// percentile of 23 characters; the ones read as explanations run 34-79 characters in 2-3
// sentences. Latin text takes about twice the characters for the same words.
const TOOLTIP_MAX_CHARS = { hangul: 30, other: 60 };
const TOOLTIP_MAX_LINES = 2;
const SENTENCE_END = /(?:[.!?\u3002]|(?:\uB2C8\uB2E4|\uC138\uC694|\uC5B4\uC694|\uC544\uC694|\uD574\uC694|\uB3FC\uC694|\uC608\uC694|\uC5D0\uC694)(?![.!?\u3002]))(?=\s|$)/gu;
function tooltipWording(raw, renderedLines) {
  const text = String(raw || '').replace(/[ \t]+/g, ' ').trim();
  if (!text) return null;
  const segments = text.split(/\n+/).map(part => part.trim()).filter(Boolean);
  let sentences = 0;
  for (const segment of segments) {
    const ends = [...segment.matchAll(SENTENCE_END)];
    // A line without a sentence ending is a list item (a name, a shortcut line), not a sentence.
    if (!ends.length) continue;
    const tail = segment.slice(ends[ends.length - 1].index + ends[ends.length - 1][0].length).trim();
    sentences += ends.length + (tail ? 1 : 0);
  }
  const flat = segments.join(' ');
  const letters = (flat.match(/\p{L}/gu) || []).length;
  const hangul = (flat.match(/[\uAC00-\uD7A3]/gu) || []).length;
  const script = letters && hangul / letters >= 0.3 ? 'hangul' : 'other';
  const chars = [...flat].length;
  const lines = Math.max(renderedLines || 0, segments.length);
  const reasons = [];
  if (sentences >= 2) reasons.push(`${sentences} sentences`);
  if (chars > TOOLTIP_MAX_CHARS[script]) reasons.push(`${chars} characters (> ${TOOLTIP_MAX_CHARS[script]})`);
  if (lines > TOOLTIP_MAX_LINES) reasons.push(`${lines} lines (> ${TOOLTIP_MAX_LINES})`);
  return reasons.length ? { text: flat.slice(0, 160), sentences, chars, script, lines, reasons } : null;
}

function hoverStateSignals(target, prepared, result, hoverMs, seenTooltips = new Set()) {
  const out = [];
  const checks = result.checks || {};
  const tip = checks.tooltip && checks.tooltip.text != null ? checks.tooltip : (checks.titleText ? { kind: 'title', text: checks.titleText } : null);
  const wording = tip ? tooltipWording(tip.text, tip.lines) : null;
  if (wording && !seenTooltips.has(wording.text)) {
    seenTooltips.add(wording.text);
    out.push(keyboardFinding('tooltipVerbose', target.selector,
      `Tooltip reads as an explanation, not a name: ${wording.reasons.join(', ')} ("${wording.text}"). A tooltip is read in passing while the pointer rests; a sentence or paragraph there is skimmed or missed.`,
      { kind: tip.kind, ...wording }, result.rect || prepared.rect,
      'Keep the tooltip to the action or object name, a noun phrase without a full stop (plus a shortcut if any). Move the explanation to a help popover the user opens on purpose (a ? icon beside the control), where full sentences are fine. Deliberate: data-ui-audit-tooltip-exempt="<reason>".',
      { severity: 'Polish', category: 'copy', threshold: { maxChars: TOOLTIP_MAX_CHARS, maxSentences: 1, maxLines: TOOLTIP_MAX_LINES } }));
  }
  const shift = checks.layoutShift;
  if (shift) {
    const what = { size: 'changes size', transform: 'moves or scales itself', moved: 'moves', neighbours: 'pushes neighbouring elements' };
    out.push(keyboardFinding('hoverLayoutShift', target.selector,
      `Hover ${shift.kinds.map(kind => what[kind]).join(' and ')}. A hovered control that grows, lifts, or shifts its row slides out from under the pointer and makes the layout twitch; hover should change colour or outline only.`,
      shift, result.rect || prepared.rect,
      'Keep the hover state to colour, background, border colour, or outline (reserve border width at rest); if motion is wanted, let a child carry it, not the hovered box. For deliberate motion mark data-ui-audit-hover-exempt="<reason>".',
      { severity: 'Polish', category: 'heuristic', threshold: { sizePx: 0.5, neighbourPx: 0.5, translatePx: 0.5, scaleDelta: 0.001 } }));
  }
  for (const text of checks.stateContrast || []) {
    const measured = { target: target.selector, text: text.text, hoverRatio: text.ratio, restRatio: text.restRatio,
      fg: text.fg, bg: text.bg, restFg: text.restFg, restBg: text.restBg, fontPx: text.fontPx, bold: text.bold, large: text.large };
    if (text.indeterminate) {
      out.push(keyboardFinding('hoverStateContrast', text.selector,
        `Hovered text "${text.text}" is painted through ${text.reason}; its hover-state contrast needs a pixel check.`,
        { ...measured, ratioVsResolvedBg: text.ratio, bgIndeterminateReason: text.reason }, text.rect,
        `Sample the hovered text pixels from a screenshot and keep at least ${text.min}:1.`,
        { severity: 'Risk', confidence: 'needs-visual', category: 'contrast', standard: 'WCAG 1.4.3', threshold: { min: text.min } }));
    } else {
      out.push(keyboardFinding('hoverStateContrast', text.selector,
        `Hovered text "${text.text}" contrast ${text.ratio}:1 is below ${text.min}:1 (at rest ${text.restRatio}:1).`,
        measured, text.rect,
        `Pick hover colours that keep text at ${text.min}:1 against the hover background.`,
        { severity: 'Fail', confidence: 'auto-measured', category: 'contrast', standard: 'WCAG 1.4.3', threshold: { min: text.min } }));
    }
  }
  if (checks.iconOnly && !checks.tooltip) {
    out.push(keyboardFinding('iconButtonNoTooltip', target.selector,
      'Icon-only button shows no tooltip on hover: no title, no visible role=tooltip, no visible aria-describedby target, no open popover. Users hover an unlabelled icon to learn what it does.',
      { hoveredMs: hoverMs, maxWaitMs: TOOLTIP_WAIT_MS }, result.rect || prepared.rect,
      'Show the action name in a tooltip on hover and keyboard focus (a tooltip component with role=tooltip, or title as a minimum). If the icon is universally understood in context, mark data-ui-audit-tooltip-exempt="<reason>".',
      { severity: 'Polish', category: 'heuristic', threshold: { maxWaitMs: TOOLTIP_WAIT_MS } }));
  }
  return out;
}

const MOTION_RESTORE_WAIT_MS = 1000;
async function runReducedMotionProbe(cdp, sessionId, theme, whitelist = [], baselineEntries = []) {
  const restore = themeMedia(theme);
  await cdp.send('Emulation.setEmulatedMedia',
    { features: restore.concat([{ name: 'prefers-reduced-motion', value: 'reduce' }]) }, sessionId);
  let scan;
  try {
    // Media changes reach CSS on the next style update and matchMedia listeners before the
    // next frame; the short sleep covers a framework re-render triggered by the listener.
    await nextPaint(cdp, sessionId);
    await sleep(50);
    scan = await runtimeJson(cdp, sessionId, `window.__uiAuditPointerProbe.reducedMotionScan(${JSON.stringify(whitelist || [])})`);
  } finally {
    await cdp.send('Emulation.setEmulatedMedia', { features: restore }, sessionId);
    await nextFrame(cdp, sessionId);
    await runtimeJson(cdp, sessionId, `(() => {
      if (!document.getAnimations) return true;
      const finite = document.getAnimations().filter(a => a.playState === 'running' &&
        Number.isFinite(a.effect?.getComputedTiming?.().endTime));
      return Promise.race([Promise.all(finite.map(a => a.finished.catch(() => null))),
        new Promise(resolve => setTimeout(resolve, ${MOTION_RESTORE_WAIT_MS}))]).then(() => true);
    })()`);
  }
  if (!scan.reduce) throw new Error('prefers-reduced-motion emulation did not apply');
  if (!scan.supported) return { findings: [], proof: { status: 'not-applicable', reason: 'document.getAnimations is unavailable', running: 0, reported: 0 } };
  const baselineKeys = new Set((baselineEntries || []).filter(item => item && typeof item === 'object')
    .map(item => `${item.rule}|${item.selector}`));
  const findings = scan.items.map(item => keyboardFinding('reducedMotionIgnored', item.selector,
    `Animation keeps running with prefers-reduced-motion: reduce (${item.animations.map(a => `${a.name}${a.iterations === 'infinite' ? ' infinite' : ''}`).join(', ')}). Users who ask the system for less motion still get a looping or long animation.`,
    { animations: item.animations }, item.rect,
    'Stop or replace the animation under @media (prefers-reduced-motion: reduce) (or the matchMedia equivalent for script-driven motion); a busy indicator belongs inside role=status, role=progressbar, or aria-busy=true. Essential motion: data-ui-audit-reduced-motion-exempt="<reason>".',
    { severity: 'Risk', confidence: 'auto-measured', category: 'accessibility', standard: 'WCAG 2.3.3 / Vercel WIG',
      threshold: { iterations: 'infinite', orActiveDurationMs: 5000 } }))
    .filter(finding => !baselineKeys.has(`${finding.rule}|${finding.selector}`));
  return { findings, proof: { status: 'checked', running: scan.running, reported: findings.length } };
}

// React recovers from these hydration invariants by rendering on the client, and an
// interrupted media play() is a race the visitor never sees (Impeccable script_errors.rs).
const RECOVERABLE_REACT_ERRORS = [418, 419, 422, 423, 425];
function recoverableScriptError(message) {
  const react = /Minified React error #(\d+)(?!\d)/.exec(message);
  if (react && RECOVERABLE_REACT_ERRORS.includes(Number(react[1]))) return 'React recoverable hydration error';
  if (message.includes('AbortError') && message.includes('The play() request was interrupted')) return 'interrupted media play()';
  return null;
}

function scriptErrorSignals(details, baselineEntries = []) {
  const byMessage = new Map();
  for (const item of details) {
    const exception = item.exception || {};
    const described = String(exception.description ?? (exception.value !== undefined ? exception.value : '') ?? '').split('\n')[0].trim();
    const error = described || String(item.text || 'Uncaught error').trim();
    const frame = item.stackTrace?.callFrames?.[0];
    const url = item.url || frame?.url || null;
    const line = Number.isInteger(item.lineNumber) ? item.lineNumber + 1 : (frame ? frame.lineNumber + 1 : null);
    const column = Number.isInteger(item.columnNumber) ? item.columnNumber + 1 : (frame ? frame.columnNumber + 1 : null);
    const key = error;
    if (byMessage.has(key)) { byMessage.get(key).count++; continue; }
    byMessage.set(key, { error, text: String(item.text || ''), url, line, column, count: 1 });
  }
  const baselineKeys = new Set((baselineEntries || []).filter(entry => entry && typeof entry === 'object')
    .map(entry => `${entry.rule}|${entry.selector}`));
  const out = [];
  for (const entry of byMessage.values()) {
    const selector = `uncaught:${entry.error.slice(0, 120)}`;
    if (baselineKeys.has(`scriptError|${selector}`)) continue;
    const where = entry.url ? ` at ${entry.url}${entry.line ? ':' + entry.line : ''}` : '';
    const recoverable = recoverableScriptError(`${entry.text} ${entry.error}`);
    out.push(keyboardFinding('scriptError', selector,
      `Uncaught ${entry.text.includes('(in promise)') ? 'promise rejection' : 'exception'}: ${entry.error}${where}.${recoverable ? ` Classified as ${recoverable}, so it is advisory rather than a broken app.` : ' Whatever the failing code was meant to render or wire up is missing from what this audit measured.'}`,
      { message: entry.error, url: entry.url, line: entry.line, column: entry.column, count: entry.count, inPromise: entry.text.includes('(in promise)') },
      null,
      'Fix or catch the error at its source; a broken script silently removes behaviour the screenshot cannot show.',
      recoverable
        ? { severity: 'Polish', category: 'runtime', threshold: {} }
        : { severity: 'Risk', confidence: 'auto-measured', category: 'runtime', threshold: {} }));
  }
  return out;
}

function signalChannel(signal) {
  return signal.severity === 'Polish' || signal.confidence === 'visual-judgment' || signal.confidence === 'needs-visual'
    ? 'advisory' : 'finding';
}

function addSignal(signal, findings, advisories) {
  if (signalChannel(signal) === 'advisory') {
    signal.review = signal.severity === 'Polish' ? 'optional' : 'required';
    advisories.push(signal);
  } else findings.push(signal);
}

function dedupeSignals(signals) {
  const seen = new Set();
  return signals.filter(signal => {
    const key = `${signal.rule}|${signal.selector}|${signal.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function countAdvisories(items) {
  const counts = { required: 0, optional: 0 };
  for (const item of items) if (counts[item.review] != null) counts[item.review]++;
  return counts;
}

function mergeSuppression(target, source) {
  if (!source) return;
  for (const key of ['whitelist', 'baseline', 'perRuleCap', 'advisoryCap']) target[key] += Number(source[key] || 0);
  for (const [rule, count] of Object.entries(source.byRule || {})) target.byRule[rule] = (target.byRule[rule] || 0) + Number(count || 0);
}

function capOptionalAdvisories(items, max, suppression) {
  const required = items.filter(item => item.review === 'required');
  const optional = items.filter(item => item.review === 'optional');
  if (!Number.isFinite(max) || max < 0 || optional.length <= max) return required.concat(optional);
  const buckets = new Map();
  for (const item of optional) {
    if (!buckets.has(item.rule)) buckets.set(item.rule, []);
    buckets.get(item.rule).push(item);
  }
  // Rarest rules first, as in audit.js fairCap: a rule repeating dozens of times loses its tail
  // before a rule with one signal loses that signal.
  const rules = [...buckets.keys()].sort((a, b) => buckets.get(a).length - buckets.get(b).length);
  const kept = [];
  let cursor = 0;
  while (kept.length < max && rules.length) {
    const ruleIndex = cursor % rules.length;
    const rule = rules[ruleIndex];
    kept.push(buckets.get(rule).shift());
    if (!buckets.get(rule).length) rules.splice(ruleIndex, 1);
    else cursor++;
  }
  const keptSignals = new Set(kept);
  for (const item of optional) {
    if (keptSignals.has(item)) continue;
    suppression.advisoryCap++;
    suppression.byRule[item.rule] = (suppression.byRule[item.rule] || 0) + 1;
  }
  return required.concat(kept);
}

/**
 * Whole-page PNG for composition review. Chrome rasterizes at most ~16384 device px per side,
 * so the CSS clip is capped by DPR. Evidence only: a failure is recorded, never fatal to the cell.
 */
async function captureFullPage(cdp, sessionId, vp, path) {
  const dpr = vp.dpr || 1;
  const limit = Math.floor(FULL_PAGE_MAX_DEVICE_PX / dpr);
  try {
    const scrolled = await runtimeJson(cdp, sessionId, '({x:window.scrollX,y:window.scrollY})');
    await cdp.send('Runtime.evaluate', { expression: 'window.scrollTo(0,0)' }, sessionId);
    await nextPaint(cdp, sessionId);
    const layout = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
    const content = layout.cssContentSize || layout.contentSize;
    const width = Math.max(1, Math.min(limit, Math.ceil(content.width)));
    const height = Math.max(1, Math.min(limit, Math.ceil(content.height)));
    const shot = await cdp.send('Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } }, sessionId);
    writeFileSync(path, Buffer.from(shot.data, 'base64'));
    await cdp.send('Runtime.evaluate', { expression: `window.scrollTo(${scrolled.x},${scrolled.y})` }, sessionId);
    await nextPaint(cdp, sessionId);
    return { status: 'captured', width, height, cut: Math.ceil(content.height) > height };
  } catch (error) {
    return { status: 'error', error: String(error && error.message || error) };
  }
}

function deviceMetrics(vp, adaptation) {
  if (adaptation === 'zoom-200') {
    return { width: Math.max(1, Math.floor(vp.width / 2)), height: Math.max(1, Math.floor(vp.height / 2)), deviceScaleFactor: (vp.dpr || 1) * 2, mobile: false };
  }
  if (adaptation === 'reflow-320') {
    return { width: 320, height: vp.height, deviceScaleFactor: vp.dpr || 1, mobile: false };
  }
  return { width: vp.width, height: vp.height, deviceScaleFactor: vp.dpr || 1, mobile: false };
}

const specs = [];
for (const route of routes) {
  for (const vp of viewports) {
    const cellAdaptations = ['none'].concat(adaptations.filter(item => !vp.isMobile || !VIEWPORT_ADAPTATIONS.includes(item)));
    for (const theme of themes) {
      for (const state of states) {
        for (const adaptation of cellAdaptations) specs.push({ index: specs.length, route, vp, theme, state, adaptation });
      }
    }
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const startedAt = Date.now();
// A Ctrl-C or SIGTERM mid-run is covered by chrome-cdp.mjs: it kills the Chrome tree,
// removes the temporary profile, and exits 130/143.
const chrome = await launchAuditChrome();
let cdp;
let results;
try {
  // Inside the try: a socket that never opens must still take Chrome and its profile down.
  cdp = await CDP.connect(chrome.wsUrl);
  results = await mapLimit(specs, workers, async spec => {
    const { route, vp, theme, state, adaptation } = spec;
    const url = routeUrl(route);
    const identity = { route, viewport: vp.name, theme, state, adaptation };
    const cell = { ...identity, index: spec.index };
    const timings = { navigationMs: 0, stateSetupMs: 0, detectMs: 0, keyboardMs: 0, pointerMs: 0, motionMs: 0, escapeMs: 0, screenshotMs: 0, totalMs: 0 };
    const cellStarted = Date.now();
    const cellFindings = [];
    const cellAdvisories = [];
    const cellRulesSkipped = [];
    const cellRulesExpected = [];
    const cellRulesRun = [];
    const cellRuleCoverage = [];
    const suppression = { whitelist: 0, baseline: 0, perRuleCap: 0, advisoryCap: 0, adaptation: 0, byRule: {} };
    let targetId = null;
    let browserContextId = null;
    let stopDocumentResponses = null;
    let stopExceptions = null;
    const scriptErrors = [];
    let mock = null;
    try {
      const isolated = await cdp.send('Target.createBrowserContext');
      browserContextId = isolated.browserContextId;
      const created = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
      targetId = created.targetId;
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Network.enable', {}, sessionId);
      // Uncaught exceptions from load through the last probe are evidence for scriptError.
      stopExceptions = cdp.listen('Runtime.exceptionThrown', sessionId, params => {
        if (params && params.exceptionDetails) scriptErrors.push(params.exceptionDetails);
      });
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Emulation.setDeviceMetricsOverride', deviceMetrics(vp, adaptation), sessionId);
      // A phone cell must answer `(hover: none)` and `(pointer: coarse)` like a phone, or
      // hover-gated styles render as on a desktop. Touch emulation changes input media only;
      // metrics keep `mobile: false` (see deviceMetrics), so innerHeight stays the viewport height.
      // Each cell gets a fresh target, so a desktop cell never inherits it.
      if (vp.isMobile) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
      // Without emulation Chrome reports the host's touch points, and some Windows PCs with
      // no touchscreen still report them (virtual HID drivers). A desktop cell stands for a
      // mouse-only device on every host.
      else await cdp.send('Page.addScriptToEvaluateOnNewDocument',
        { source: 'Object.defineProperty(Navigator.prototype,"maxTouchPoints",{get:function(){return 0},configurable:true});' }, sessionId);
      await cdp.send('Emulation.setEmulatedMedia', { features: themeMedia(theme) }, sessionId);
      cell.themeDriver = themeInitScripts[theme] ? 'init-script' : 'media';
      if (THEME_MEDIA_PROOF[theme]) cell.themeMedia = themeMedia(theme);
      if (themeInitScripts[theme]) {
        const themeSource = `(()=>{const run=()=>{try{${String(themeInitScripts[theme])}\n;window.__uiAuditThemeInit={ok:true};}catch(e){window.__uiAuditThemeInit={ok:false,error:String(e&&e.message||e)};}};if(document.documentElement)run();else{const o=new MutationObserver(()=>{if(document.documentElement){o.disconnect();run();}});o.observe(document,{childList:true});}})();`;
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: themeSource }, sessionId);
      }
      if (adaptation === 'text-spacing') await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: TEXT_SPACING_INIT }, sessionId);
      // Before INIT and before the app: a gate suppressed after boot has already painted.
      for (const source of initScripts) {
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
      }
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT }, sessionId);
      mock = await installStateMock(cdp, sessionId, state, stateMocks, apiMockPattern);
      cell.stateDriver = mock.proof.driver;

      const navigationStarted = Date.now();
      const loaded = cdp.once('Page.loadEventFired', sessionId, 20000).catch(() => null);
      const documentResponses = [];
      stopDocumentResponses = cdp.listen('Network.responseReceived', sessionId, params => {
        if (params.type === 'Document') documentResponses.push(params);
      });
      const nav = await cdp.send('Page.navigate', { url }, sessionId);
      if (nav.errorText) throw new Error(`navigation failed for ${url}: ${nav.errorText}`);
      await loaded;
      const response = await waitFor(() => documentResponses.find(item => item.frameId === nav.frameId), 20000).catch(() => null);
      const httpStatus = response && response.response && response.response.status;
      if (httpStatus >= 400) throw new Error(`HTTP ${httpStatus} loading ${url}`);
      if (themeInitScripts[theme]) {
        const themeProof = await runtimeJson(cdp, sessionId, 'window.__uiAuditThemeInit||{ok:false,error:"theme init did not run"}');
        if (!themeProof.ok) throw new Error('theme init failed: ' + themeProof.error);
      }
      if (THEME_MEDIA_PROOF[theme]) {
        const query = THEME_MEDIA_PROOF[theme];
        if (!await runtimeJson(cdp, sessionId, `matchMedia(${JSON.stringify(query)}).matches`)) throw new Error(`${theme} emulation did not apply: ${query} does not match`);
      }
      if (adaptation === 'text-spacing') {
        const spacing = await runtimeJson(cdp, sessionId, TEXT_SPACING_PROOF);
        if (!spacing.present) throw new Error('text-spacing override style is missing from the document after load');
        const overridden = {};
        for (const key of ['lineHeight', 'letterSpacing', 'wordSpacing', 'paragraphSpacing']) {
          if (spacing[key] != null && Math.abs(spacing[key] - TEXT_SPACING[key]) > 0.01) overridden[key] = spacing[key];
        }
        cell.textSpacing = { status: 'applied', ...TEXT_SPACING, measuredOn: spacing.probe };
        if (Object.keys(overridden).length) cell.textSpacing.overridden = overridden;
      }
      if (waitForSelector) {
        const encoded = JSON.stringify(waitForSelector);
        await waitFor(() => runtimeJson(cdp, sessionId, `(()=>{const el=document.querySelector(${encoded});if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.height>0;})()`), 15000);
      }
      if (settleMs) await sleep(settleMs); else await nextPaint(cdp, sessionId);
      try { await runtimeJson(cdp, sessionId, 'document.fonts?document.fonts.ready.then(()=>({ok:true})):({ok:true})'); } catch {}
      timings.navigationMs = Date.now() - navigationStarted;

      const setupStarted = Date.now();
      const setupProof = await applyStateSetup(cdp, sessionId, state, stateSetups);
      cell.setupDriver = setupProof.driver;
      cell.stateSetup = { status: setupProof.status, actions: setupProof.actions, assertions: setupProof.assertions };
      if (setupProof.configured) await nextPaint(cdp, sessionId);
      timings.stateSetupMs = Date.now() - setupStarted;
      // Probe findings are matched against baseline selectors as strings; the page adds each
      // entry's selector in the current shape for the element it names (see audit.js).
      let cellBaseline = baseline;
      try {
        cellBaseline = await runtimeJson(cdp, sessionId, `window.__uiAuditBaselineAliases(${JSON.stringify(baseline)})`) || baseline;
      } catch {}

      if (adaptation === 'text-spacing' &&
          !await runtimeJson(cdp, sessionId, `!!document.getElementById('__ui-audit-text-spacing')`)) {
        throw new Error('text-spacing override style was removed before measurement');
      }
      const detectStarted = Date.now();
      cell.accessibleNames = await collectAccessibleNames(cdp, sessionId);
      for (let positionIndex = 0; positionIndex < scrollPositions.length; positionIndex++) {
        const sp = scrollPositions[positionIndex];
        const expr = sp === 'bottom' ? 'window.scrollTo(0, document.body.scrollHeight)'
          : sp === 'mid' ? 'window.scrollTo(0, document.body.scrollHeight/2)' : 'window.scrollTo(0,0)';
        await cdp.send('Runtime.evaluate', { expression: expr }, sessionId);
        await nextPaint(cdp, sessionId);
        const rulePhase = positionIndex === 0 ? 'all' : 'viewport';
        const acfg = JSON.stringify({ ...auditCfg, route, theme, state, adaptation, isMobile: !!vp.isMobile, baseline: cellBaseline, rulePhase });
        const report = await runtimeJson(cdp, sessionId, `window.__uiAudit(${acfg})`);
        const reportRuleCoverage = assessRuleCoverage(report.coverage, { scroll: sp, phase: rulePhase });
        cellRuleCoverage.push(reportRuleCoverage);
        for (const rule of reportRuleCoverage.rulesExpected) if (!cellRulesExpected.includes(rule)) cellRulesExpected.push(rule);
        for (const skipped of reportRuleCoverage.rulesSkipped) if (!cellRulesSkipped.includes(skipped)) cellRulesSkipped.push(skipped);
        for (const rule of reportRuleCoverage.rulesRun) if (!cellRulesRun.includes(rule)) cellRulesRun.push(rule);
        mergeSuppression(suppression, report.coverage?.suppressed);
        for (const signal of report.findings || []) { signal.scroll = sp; signal.cell = identity; cellFindings.push(signal); }
        for (const signal of report.advisories || []) {
          if (adaptation === 'text-spacing' && signal.severity === 'Polish') {
            suppression.adaptation++;
            suppression.byRule[signal.rule] = (suppression.byRule[signal.rule] || 0) + 1;
            continue;
          }
          signal.scroll = sp; signal.cell = identity; cellAdvisories.push(signal);
        }
        if (!noShots && (sp === 'top' || sp === 'bottom')) {
          const shotStarted = Date.now();
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
          writeFileSync(join(outDir, 'screens', `${slug(route)}_${vp.name}_${theme}_${state}_${adaptation}_${sp}.png`), Buffer.from(shot.data, 'base64'));
          timings.screenshotMs += Date.now() - shotStarted;
        }
      }
      timings.detectMs = Date.now() - detectStarted - timings.screenshotMs;

      const pointerStarted = Date.now();
      let pointer;
      try {
        pointer = adaptation === 'none'
          ? await runPointerProbe(cdp, sessionId, !!vp.isMobile, hoverSettings, auditCfg.whitelist || [], cellBaseline, auditCfg.contrast)
          : { findings: [], proof: { status: 'not-applicable', reason: 'hover is not part of adaptation coverage', expected: 0, checked: 0, missing: 0 } };
      } catch (error) {
        pointer = { findings: [], proof: { status: 'error', reason: String(error && error.message || error), expected: 0, checked: 0, missing: 0 } };
      }
      timings.pointerMs = Date.now() - pointerStarted;
      cell.hoverProbe = pointer.proof;
      for (const signal of pointer.findings) {
        signal.scroll = 'pointer'; signal.cell = identity;
        addSignal(signal, cellFindings, cellAdvisories);
      }

      const keyboardStarted = Date.now();
      const keyboard = await runKeyboardProbe(cdp, sessionId, keyboardSettings, auditCfg.whitelist || [], cellBaseline);
      timings.keyboardMs = Date.now() - keyboardStarted;
      cell.keyboardProbe = keyboard.proof;
      if (['checked', 'not-applicable'].includes(keyboard.proof.status)) {
        for (let index = cellAdvisories.length - 1; index >= 0; index--) {
          const signal = cellAdvisories[index];
          if (signal.rule === 'focusTrapLeak' && signal.selector === keyboard.proof.modalSelector && signal.measured?.keyboardProbeRequired) cellAdvisories.splice(index, 1);
        }
      }
      for (const signal of keyboard.findings) {
        signal.scroll = 'keyboard'; signal.cell = identity;
        addSignal(signal, cellFindings, cellAdvisories);
      }

      // Full page after the pointer and keyboard probes: captureBeyondViewport briefly resizes the
      // viewport, which can fire resize handlers that close a menu the probes still had to measure.
      // Before Escape, so an open dialog is still in the picture.
      if (!noShots && adaptation === 'none') {
        const shotStarted = Date.now();
        cell.fullPageScreenshot = await captureFullPage(cdp, sessionId, vp,
          join(outDir, 'screens', `${slug(route)}_${vp.name}_${theme}_${state}_${adaptation}_full.png`));
        timings.screenshotMs += Date.now() - shotStarted;
      }

      // After every measurement and screenshot, before Escape: reduced motion is emulated only
      // for this scan and restored, so nothing else in the cell reads the reduced state.
      const motionStarted = Date.now();
      let motion;
      try {
        motion = adaptation === 'none'
          ? await runReducedMotionProbe(cdp, sessionId, theme, auditCfg.whitelist || [], cellBaseline)
          : { findings: [], proof: { status: 'not-applicable', reason: 'reduced motion is not part of adaptation coverage', running: 0, reported: 0 } };
      } catch (error) {
        motion = { findings: [], proof: { status: 'error', reason: String(error && error.message || error), running: 0, reported: 0 } };
      }
      timings.motionMs = Date.now() - motionStarted;
      cell.reducedMotionProbe = motion.proof;
      for (const signal of motion.findings) {
        signal.scroll = 'motion'; signal.cell = identity;
        addSignal(signal, cellFindings, cellAdvisories);
      }

      const sourceStarted = Date.now();
      try {
        cell.sourceProbe = await attachSourceLocations(cdp, sessionId, cellFindings, sourceSettings);
      } catch (error) {
        cell.sourceProbe = { status: 'error', reason: String(error && error.message || error) };
      }
      timings.sourceMs = Date.now() - sourceStarted;

      // Destructive: Escape closes the dialog, so this is the last thing that
      // touches the page in this cell. No evidence is read from the DOM after it.
      const escapeStarted = Date.now();
      let escape;
      try {
        escape = await runEscapeProbe(cdp, sessionId, keyboardSettings, auditCfg.whitelist || [], cellBaseline);
      } catch (error) {
        escape = { findings: [], proof: { status: 'error', reason: String(error && error.message || error), dialogs: 0, probed: 0, closed: 0 } };
      }
      timings.escapeMs = Date.now() - escapeStarted;
      cell.escapeProbe = escape.proof;
      for (const signal of escape.findings) {
        signal.scroll = 'escape'; signal.cell = identity;
        addSignal(signal, cellFindings, cellAdvisories);
      }

      const scriptSignals = scriptErrorSignals(scriptErrors, cellBaseline);
      cell.scriptErrors = { status: 'checked', uncaught: scriptErrors.length, reported: scriptSignals.length };
      for (const signal of scriptSignals) {
        signal.scroll = 'runtime'; signal.cell = identity;
        addSignal(signal, cellFindings, cellAdvisories);
      }

      const dedupedFindings = dedupeSignals(cellFindings);
      const dedupedAdvisories = capOptionalAdvisories(
        dedupeSignals(cellAdvisories),
        Number(auditCfg.maxPolish ?? defCfg.auditConfig?.maxPolish ?? 15),
        suppression
      );
      cell.counts = countSev(dedupedFindings);
      cell.advisoryTotals = countAdvisories(dedupedAdvisories);
      cell.rulesExpected = cellRulesExpected;
      cell.rulesRun = cellRulesRun;
      cell.ruleCoverage = cellRuleCoverage;
      cell.suppressed = suppression;
      await mock.flush();
      cell.interceptions = mock.proof.interceptions;
      cell.stateMock = stateMockSnapshot(mock.proof);
      if (cellRulesSkipped.length) cell.rulesSkipped = cellRulesSkipped;
      const missingRules = cellRulesExpected.filter(rule => !cellRulesRun.includes(rule));
      if (missingRules.length) cell.rulesMissing = missingRules;
      const incompleteRuleCoverage = cellRuleCoverage.find(report => report.status !== 'checked');

      if (mock.proof.error) {
        cell.status = 'error'; cell.error = 'state mock failed: ' + mock.proof.error;
      } else if (incompleteRuleCoverage) {
        cell.status = 'error';
        cell.error = `audit coverage incomplete at ${incompleteRuleCoverage.scroll}/${incompleteRuleCoverage.phase}: ${incompleteRuleCoverage.error}`;
      } else if (!['checked', 'not-applicable'].includes(keyboard.proof.status)) {
        cell.status = 'error'; cell.error = 'keyboard probe incomplete: ' + (keyboard.proof.reason || keyboard.proof.status);
      } else if (!['checked', 'not-applicable'].includes(pointer.proof.status)) {
        cell.status = 'error'; cell.error = 'hover probe incomplete: ' + (pointer.proof.reason || pointer.proof.status);
      } else if (!['checked', 'not-applicable'].includes(motion.proof.status)) {
        cell.status = 'error'; cell.error = 'reduced-motion probe incomplete: ' + (motion.proof.reason || motion.proof.status);
      } else if (!['checked', 'not-applicable'].includes(escape.proof.status)) {
        cell.status = 'error'; cell.error = 'escape probe incomplete: ' + (escape.proof.reason || escape.proof.status);
      } else {
        const mockProved = cell.stateMock.status === 'checked';
        const stateChecked = mock.proof.explicit
          ? mockProved
          : (state === 'default' || mockProved || setupProof.configured);
        if (stateChecked) cell.status = 'checked';
        else {
          cell.status = 'not-forced';
          const incompleteRule = cell.stateMock.rules.find(rule => rule.status !== 'checked');
          cell.reason = incompleteRule
            ? `state mock rule ${incompleteRule.method} ${incompleteRule.pattern} matched ${incompleteRule.matches}/${incompleteRule.minMatches} required request(s)`
            : mock.proof.configured
              ? `state mock installed but did not prove the state (${mock.proof.driver})`
            : 'non-default state has neither a matching stateMocks rule nor a verified structured setup';
        }
      }
      timings.totalMs = Date.now() - cellStarted;
      cell.timings = timings;
      console.log(`  audited ${cell.status}: ${route} ${vp.name} ${theme} ${state} ${adaptation} -> ${JSON.stringify(cell.counts)}`);
      return { cell, findings: dedupedFindings, advisories: dedupedAdvisories };
    } catch (error) {
      cell.rulesExpected = cellRulesExpected;
      cell.rulesRun = cellRulesRun;
      cell.ruleCoverage = cellRuleCoverage;
      if (cellRulesSkipped.length) cell.rulesSkipped = cellRulesSkipped;
      if (mock) {
        await mock.flush();
        cell.interceptions = mock.proof.interceptions;
        cell.stateMock = stateMockSnapshot(mock.proof);
      }
      cell.status = 'error'; cell.error = String(error && error.message || error);
      timings.totalMs = Date.now() - cellStarted; cell.timings = timings;
      console.error(`  ! ${JSON.stringify(identity)}: ${cell.error}`);
      return { cell, findings: [], advisories: [] };
    } finally {
      if (stopDocumentResponses) stopDocumentResponses();
      if (stopExceptions) stopExceptions();
      if (mock) await mock.cleanup();
      if (targetId) { try { await cdp.send('Target.closeTarget', { targetId }); } catch {} }
      if (browserContextId) { try { await cdp.send('Target.disposeBrowserContext', { browserContextId }); } catch {} }
    }
  });
} finally {
  if (cdp) cdp.close();
  // Confirms the profile is gone and warns on stderr when it is not.
  await closeChrome(chrome);
}

// Aggregate across cells while preserving routes and the worst-severity evidence.
const matrix = results.map(result => result.cell).sort((a, b) => a.index - b.index);
const findings = aggregateFindings(results.flatMap(result => result.findings));
const advisories = aggregateFindings(results.flatMap(result => result.advisories));
const totals = countSev(findings);
const advisoryTotals = countAdvisories(advisories);
const durationMs = Date.now() - startedAt;
writeFileSync(join(outDir, 'findings.json'), JSON.stringify({ schemaVersion: 2, findings, totals }, null, 2));
writeFileSync(join(outDir, 'advisories.json'), JSON.stringify({ schemaVersion: 2, advisories, totals: advisoryTotals }, null, 2));
writeFileSync(join(outDir, 'coverage.json'), JSON.stringify({
  schemaVersion: 2,
  base_url: baseUrl,
  generated_at: new Date().toISOString(),
  runner: {
    name: 'audit-chrome', version: 2, workers, durationMs,
    // Which rendering path produced these numbers matters as much as the numbers: a contrast
    // ratio measured on the software rasterizer and one measured on a real driver can disagree
    // on the same screen, and nothing else in the output would say which one ran.
    chrome: { headed: chromeHeaded, disableGpu: chromeDisableGpu, args: renderingChromeArgs },
  },
  matrix,
  totals,
  advisoryTotals
}, null, 2));

console.log(`\nUI Audit v2: findings ${JSON.stringify(totals)}, advisories ${JSON.stringify(advisoryTotals)} across ${matrix.length} cells -> ${outDir}`);
const errors = matrix.filter(cell => cell.status !== 'checked');
if (errors.length) { console.log(`BLOCKED: ${errors.length} matrix cell(s) were not verified. Review coverage.json before claiming the work complete.`); process.exit(1); }
const fails = findings.filter(f => f.severity === 'Fail');
if (fails.length) { console.log(`BLOCKED: ${fails.length} un-baselined Fail finding(s). Review before claiming the work complete.`); process.exit(1); }
const required = advisories.filter(advisory => advisory.review === 'required');
if (required.length) { console.log(`BLOCKED: ${required.length} required-review advisory item(s) remain unresolved.`); process.exit(1); }
process.exit(0);
