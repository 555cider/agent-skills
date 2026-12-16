#!/usr/bin/env node
// Measures every :::arch figure in real Chrome with real fonts: no box, label, arrowhead or line
// meets another, box names stay inside their box without splitting a word, labels stay on the stage,
// and narrow screens show the list instead. usage: arch-layout.mjs page.html… ; exit 0 clean, 1 findings.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CDP, closeChrome, findChrome, launchChrome, sleep } from '../../scripts/chrome-cdp.mjs';

const pages = process.argv.slice(2);
if (!findChrome()) { console.log('Chrome/Edge not found'); process.exit(2); }

const VIEWS = [
  { name: '981', width: 981, media: 'screen' },
  { name: '1280', width: 1280, media: 'screen' },
  { name: '1920', width: 1920, media: 'screen' },
  { name: 'print', width: 688, media: 'print' },
  { name: '390', width: 390, media: 'screen', mobile: true },
];

const probe = `(() => {
  const out = [];
  const R = el => el.getBoundingClientRect();
  const meet = (a, b, pad = 0) => a.left < b.right + pad && b.left < a.right + pad && a.top < b.bottom + pad && b.top < a.bottom + pad;
  for (const [n, fig] of [...document.querySelectorAll('figure.fig-arch')].entries()) {
    const art = fig.querySelector('.fig-art'), list = fig.querySelector('.ar-list');
    const narrow = getComputedStyle(art).display === 'none';
    if (narrow) {
      if (getComputedStyle(list).display === 'none') out.push(\`fig \${n}: neither drawing nor list shown\`);
      continue;
    }
    const stage = fig.querySelector('.ar'), S = R(stage), svg = stage.querySelector('svg');
    const sx = S.width / 1000;
    const boxes = [...stage.querySelectorAll('.ar-box')], labels = [...stage.querySelectorAll('.ar-lb')];
    const tips = [...stage.querySelectorAll('.ar-tip')];
    const segs = [];
    for (const [k, p] of [...svg.querySelectorAll('path')].entries()) {
      const pts = [...p.getAttribute('d').matchAll(/[MLQ]([-\\d.]+) ([-\\d.]+)(?: ([-\\d.]+) ([-\\d.]+))?/g)]
        .map(m => [+m[1], +m[2]]);
      for (let i = 1; i < pts.length; i++) {
        const [a, b] = [pts[i - 1], pts[i]];
        segs.push({ k, left: S.left + Math.min(a[0], b[0]) * sx, right: S.left + Math.max(a[0], b[0]) * sx,
          top: S.top + Math.min(a[1], b[1]), bottom: S.top + Math.max(a[1], b[1]) });
      }
    }
    const name = el => el.textContent.trim();
    for (const b of boxes) {
      const r = R(b), t = R(b.querySelector('b'));
      if (t.left < r.left || t.right > r.right || t.top < r.top || t.bottom > r.bottom || b.scrollHeight > b.clientHeight + 1)
        out.push(\`fig \${n}: text spills out of box '\${name(b)}'\`);
      const node = b.querySelector('b').firstChild;
      if (node && node.nodeType === 3) {
        for (const m of node.data.matchAll(/\\S+/g)) {
          const rg = document.createRange(); rg.setStart(node, m.index); rg.setEnd(node, m.index + m[0].length);
          if (rg.getClientRects().length > 1) out.push(\`fig \${n}: word '\${m[0]}' split in box '\${name(b)}'\`);
        }
      }
      for (const s of segs) if (meet(r, s, -1.5)) out.push(\`fig \${n}: a line runs through box '\${name(b)}'\`);
    }
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++)
      if (meet(R(boxes[i]), R(boxes[j]))) out.push(\`fig \${n}: boxes '\${name(boxes[i])}' and '\${name(boxes[j])}' overlap\`);
    for (const [i, l] of labels.entries()) {
      const r = R(l);
      if (r.left < S.left - 0.5 || r.right > S.right + 0.5) out.push(\`fig \${n}: label '\${name(l)}' leaves the stage\`);
      for (const b of boxes) if (meet(r, R(b))) out.push(\`fig \${n}: label '\${name(l)}' covers box '\${name(b)}'\`);
      for (const t of tips) if (meet(r, R(t))) out.push(\`fig \${n}: label '\${name(l)}' covers an arrowhead\`);
      for (const m of labels.slice(i + 1)) if (meet(r, R(m))) out.push(\`fig \${n}: labels '\${name(l)}' and '\${name(m)}' overlap\`);
      for (const s of segs) if (meet(r, s, 0.5)) out.push(\`fig \${n}: a line runs through label '\${name(l)}'\`);
    }
  }
  return out;
})()`;

let findings = 0;
const chrome = await launchChrome({ args: ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run'], profilePrefix: 'html-doc-arch-', timeoutMs: 45000 });
try {
  const cdp = await CDP.connect(chrome.wsUrl);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (m, p = {}) => cdp.send(m, p, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  for (const page of pages) {
    for (const v of VIEWS) {
      await send('Emulation.setEmulatedMedia', { media: v.media });
      await send('Emulation.setDeviceMetricsOverride', { width: v.width, height: 1200, deviceScaleFactor: 1, mobile: !!v.mobile });
      await send('Page.navigate', { url: pathToFileURL(resolve(page)).href });
      await sleep(700);
      const { result } = await send('Runtime.evaluate', { expression: probe, returnByValue: true });
      const found = result.value || [`probe failed: ${JSON.stringify(result)}`];
      findings += found.length;
      for (const f of found.slice(0, 12)) console.log(`FAIL  ${page.split(/[\\/]/).pop()} @${v.name}: ${f}`);
    }
  }
  cdp.close();
} finally {
  await closeChrome(chrome);
}
console.log(findings ? `${findings} arch layout findings` : 'arch layout clean');
process.exit(findings ? 1 : 0);
