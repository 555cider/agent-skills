#!/usr/bin/env node
// Geometry of :::tree and :::cycle figures, which render.mjs does not measure: boxes that
// overlap, cycle arrows hidden under a box, text cut or a word split inside a box, and art
// wider than its column. States: wide desktop, a 605px column (narrowest desktop with a
// table of contents), a 390px phone and A4 print.
// usage: node tree-cycle-geometry.mjs <doc.html>... [--shots <dir>]
// exit 0 clean, 1 problems (JSON on stdout), 2 usage or browser failure
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const { CDP, closeChrome, findChrome, launchChrome } = await import(pathToFileURL(join(HERE, '..', '..', 'scripts', 'chrome-cdp.mjs')).href);

const args = process.argv.slice(2);
const at = args.indexOf('--shots');
const shots = at >= 0 ? resolve(args.splice(at, 2)[1] || '') : null;
if (!args.length) { process.stderr.write('usage: node tree-cycle-geometry.mjs <doc.html>... [--shots <dir>]\n'); process.exit(2); }
if (!findChrome()) { process.stderr.write('Chrome/Edge not found; set CHROME=/path/to/chrome\n'); process.exit(2); }

const STATES = [
  { name: 'wide', width: 1280, scale: 1, mobile: false },
  { name: 'narrow', width: 1280, scale: 1, mobile: false, main: 637 },
  { name: 'phone', width: 390, scale: 2, mobile: true },
  { name: 'print', width: 688, scale: 1, mobile: false, media: 'print' },
];

function measure() {
  const out = [];
  const shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const hit = (a, b, pad = 0) => a.left < b.right - pad && b.left < a.right - pad && a.top < b.bottom - pad && b.top < a.bottom - pad;
  const name = el => (el.querySelector('b') || el).textContent.trim().slice(0, 24);
  for (const [k, fig] of [...document.querySelectorAll('figure.fig-tree, figure.fig-cycle')].entries()) {
    const art = fig.querySelector('.fig-art').getBoundingClientRect();
    const tree = fig.classList.contains('fig-tree');
    const drawn = shown(fig.querySelector(tree ? '.tr-draw' : '.cy-draw'));
    const listed = shown(fig.querySelector(tree ? '.tr-list' : '.cy-alt'));
    const problems = [];
    if (drawn === listed) problems.push(`drawing shown ${drawn}, list shown ${listed}`);
    const boxes = [...fig.querySelectorAll(drawn ? (tree ? '.tr-n>.tr-box' : '.cy-n, .cy-c') : (tree ? '.tr-list .tr-box' : '.cy-list li'))].filter(shown);
    const rects = boxes.map(b => b.getBoundingClientRect());
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++)
      if (hit(rects[i], rects[j], 1)) problems.push(`overlap: ${name(boxes[i])} / ${name(boxes[j])}`);
    for (const ar of drawn && !tree ? fig.querySelectorAll('.cy-ar') : []) {
      const r = ar.getBoundingClientRect();
      const c = { left: r.left + r.width / 2 - 2, right: r.left + r.width / 2 + 2, top: r.top + r.height / 2 - 2, bottom: r.top + r.height / 2 + 2 };
      const under = boxes.find((b, i) => hit(rects[i], c));
      if (under) problems.push(`arrow under ${name(under)}`);
    }
    for (const el of fig.querySelectorAll('.fig-art *')) {
      if (!shown(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width && (r.left < art.left - 1 || r.right > art.right + 1)) { problems.push(`outside the column: ${el.className || el.localName} ${name(el)}`); break; }
    }
    for (const el of boxes.flatMap(b => [...b.querySelectorAll('b, span')]))
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline') problems.push(`text cut: ${el.textContent.slice(0, 24)}`);
    const walker = document.createTreeWalker(fig.querySelector('.fig-art'), NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!shown(t.parentElement)) continue;
      for (const m of t.data.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(t, m.index);
        range.setEnd(t, m.index + m[0].length);
        const first = range.getClientRects()[0];
        if (!first || [...range.getClientRects()].every(r => Math.abs(r.top - first.top) < 2)) continue;
        // a break after punctuation (담당·기한) is allowed, as in render.mjs; one between two letters is not
        for (let i = 1; i < m[0].length; i++) {
          range.setStart(t, m.index + i);
          range.setEnd(t, m.index + i + 1);
          const rc = range.getClientRects()[0];
          if (!rc || Math.abs(rc.top - first.top) < 2) continue;
          if (/[\p{L}\p{N}]/u.test(m[0][i]) && /[\p{L}\p{N}]/u.test(m[0][i - 1])) problems.push(`word split: ${m[0]}`);
          break;
        }
      }
    }
    const r = fig.getBoundingClientRect();
    out.push({ fig: k + 1, kind: tree ? 'tree' : 'cycle', label: fig.querySelector('figcaption')?.textContent || '', layout: drawn ? 'drawing' : 'list',
      artWidth: Math.round(art.width), rect: { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }, problems });
  }
  return out;
}

const chrome = await launchChrome({ args: ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions'], profilePrefix: 'html-doc-geometry-', timeoutMs: 45000 });
const report = [];
let failed = 0;
try {
  const cdp = await CDP.connect(chrome.wsUrl, { timeoutMs: 60000 });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params = {}) => cdp.send(method, params, sessionId);
  const evaluate = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Page.enable');
  await send('Runtime.enable');
  for (const doc of args) {
    for (const s of STATES) {
      await send('Emulation.setDeviceMetricsOverride', { width: s.width, height: 900, deviceScaleFactor: s.scale, mobile: s.mobile });
      await send('Emulation.setEmulatedMedia', { media: s.media || '', features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      const loaded = cdp.once('Page.loadEventFired', sessionId, 60000);
      await send('Page.navigate', { url: pathToFileURL(resolve(doc)).href });
      await loaded;
      if (s.main) await evaluate(`document.querySelector('main').style.width = '${s.main}px'`);
      await evaluate('document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))', true);
      const figs = await evaluate(`(${measure})()`);
      for (const f of figs) {
        failed += f.problems.length;
        report.push({ doc: basename(doc), state: s.name, ...f });
        if (!shots) continue;
        mkdirSync(shots, { recursive: true });
        const { x, y, width, height } = f.rect;
        const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: x - 12, y: y - 12, width: width + 24, height: height + 24, scale: 1 } });
        writeFileSync(join(shots, `${basename(doc, '.html')}-${f.fig}-${s.name}.png`), Buffer.from(shot.data, 'base64'));
      }
    }
  }
  cdp.close();
} catch (error) {
  process.stderr.write(`geometry check failed: ${error.message}\n`);
  await closeChrome(chrome);
  process.exit(2);
}
await closeChrome(chrome);
process.stdout.write(JSON.stringify(report.map(({ rect, ...r }) => r), null, 1) + '\n');
for (const r of report) for (const p of r.problems) process.stderr.write(`${r.doc} ${r.state} fig ${r.fig}: ${p}\n`);
process.exit(failed ? 1 : 0);
