#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CDP, closeChrome, findChrome, launchChrome, sleep } from '../scripts/chrome-cdp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
if (typeof WebSocket === 'undefined' || !findChrome()) {
  console.log('SKIP  interact-test: needs Node 22+ and Chrome/Edge/Chromium');
  process.exit(0);
}

const rows = Array.from({ length: 12 }, (_, i) =>
  `| ${i + 1} | 항목 ${String.fromCharCode(65 + i)} | ${i % 4 === 3 ? ':warn[일부]' : ':ok[반영]'} |`).join('\n');
const source = extraTask => `---
title: 상호작용 시험
review: on
toc: on
---

## 표 {icon=table}

| 번호 | 이름 | 처리 |
|---:|---|---|
${rows}

| 단계 | 담당 | 내용 | 비고 |
|---|---|---|---|
| 1 | 운영 | 설정 **완료** 후 \`npm ci\` 실행 | 없음 |
| 2 | 개발 | 배포 | 없음 |
${extraTask ? '\n- [ ] 새 할 일\n' : ''}
## 설치 {icon=download}

:::tabs{group=os}
+++ 첫째
첫째 내용
+++ 둘째
둘째 내용
:::

:::steps[절차]{check}
1. 하나
2. 둘
:::

\`\`\`bash
echo hi
\`\`\`

:term[용어|설명 문장]

| 이름 | 설명 |
|---|---|
| 가 | 표 안의 :term[표용어\\|표 안에 놓인 용어의 설명이 길어서 칸 밖으로 나갈 수 있는 문장] |

:::details[접힌 내용]
안쪽 문장
:::

## 그림 {icon=image}

![그림](a.svg "캡션")

:::compare[전후]
![전](a.svg "전")
![후](b.svg "후")
:::

## 용어 {icon=file-text}

가나다라 마바사 아자차카 타파하 가나다라 마바사 아자차카 타파하 가나다라 마바사 아자차카 :term[끝용어|오른쪽 끝에 놓인 용어의 설명 문장이 길어서 화면 밖으로 나갈 수 있음]
`;

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name}\n        ${detail}`); }
};

const work = mkdtempSync(join(tmpdir(), 'html-doc-interact-'));
let chrome, cdp;
try {
  const py = process.platform === 'win32' ? 'python' : 'python3';
  for (const [dir, extra] of [[work, false], [join(work, 'v2'), true]]) {
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(ROOT, 'assets/examples/before.svg'), join(dir, 'a.svg'));
    copyFileSync(join(ROOT, 'assets/examples/after.svg'), join(dir, 'b.svg'));
    writeFileSync(join(dir, 'doc.md'), source(extra));
    execFileSync(py, [join(ROOT, 'scripts/build.py'), join(dir, 'doc.md'), '-o', join(dir, 'doc.html'), '--strict'], { stdio: 'inherit' });
  }
  writeFileSync(join(work, 'deck.md'), `---
title: 발표 시험
layout: slides
---

## 첫째 {icon=flag}

- 가

:::speaker
첫째 노트
:::

## 둘째 {icon=list}

:::tabs
+++ 가
가 내용
+++ 나
나 내용
:::

## 셋째 {icon=table}

| 가 | 나 |
|---|---|
| 1 | 2 |

## 넷째 {icon=calendar}

끝
`);
  execFileSync(py, [join(ROOT, 'scripts/build.py'), join(work, 'deck.md'), '-o', join(work, 'deck.html'), '--strict'], { stdio: 'inherit' });
  const filler = Array.from({ length: 60 }, (_, i) => `문단 ${i + 1}.`).join('\n\n');
  writeFileSync(join(work, 'pages.md'), `---\ntitle: 페이지 탭 시험\ntoc: off\n---\n\n:::tabs{.pages}\n+++ 결과\n### 요약\n\n${filler}\n+++ 방법\n### 기준\n\n${filler}\n:::\n`);
  execFileSync(py, [join(ROOT, 'scripts/build.py'), join(work, 'pages.md'), '-o', join(work, 'pages.html'), '--strict'], { stdio: 'inherit' });

  chrome = await launchChrome({ args: ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions'], profilePrefix: 'html-doc-interact-', timeoutMs: 45000 });
  cdp = await CDP.connect(chrome.wsUrl);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params = {}) => cdp.send(method, params, sessionId);
  const errors = [];
  cdp.listen('Runtime.exceptionThrown', sessionId, ({ exceptionDetails }) => errors.push(exceptionDetails.exception?.description || exceptionDetails.text));
  await send('Page.bringToFront');
  await send('Page.enable');
  await send('Runtime.enable');
  const viewport = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  await viewport(1280, 900);
  const downloads = join(work, 'dl');
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  const open = async url => {
    const loaded = cdp.once('Page.loadEventFired', sessionId, 30000);
    await send('Page.navigate', { url });
    await loaded;
    await sleep(150);
  };
  const js = async expression => {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const width = sel => js(`return document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().width`);
  const url = pathToFileURL(join(work, 'doc.html')).href;
  await open(url);

  const firstCells = `return [...document.querySelectorAll('table.sortable tbody tr')].filter(r => !r.hidden).map(r => r.cells[0].innerText.trim())`;
  await js(`document.querySelector('th .sort').click()`);
  check('sort ascending keeps numeric order', (await js(firstCells)).join(',') === '1,2,3,4,5,6,7,8,9,10,11,12');
  await js(`document.querySelector('th .sort').click()`);
  check('sort descending', (await js(firstCells))[0] === '12', JSON.stringify(await js(firstCells)));
  await js(`document.querySelector('th .sort').click()`);
  check('third click restores original order', (await js(firstCells))[0] === '1');
  check('sort control is not a <button> (Chrome drops its text in repeated print headers)', await js(`return document.querySelector('th .sort').tagName`) === 'SPAN');
  check('sort state exposed with aria-sort', await js(`return document.querySelector('th').getAttribute('aria-sort')`) === 'none');

  const chips = await js(`return [...document.querySelectorAll('.filterbar .chip')].map(c => c.textContent)`);
  check('state chips list 전체 and each state', chips.join('|') === '전체|반영|일부', chips.join('|'));
  await js(`[...document.querySelectorAll('.filterbar .chip')].find(c => c.textContent === '일부').click()`);
  check('state chip filters rows', (await js(firstCells)).join(',') === '4,8,12', (await js(firstCells)).join(','));
  await js(`const i = document.querySelector('.filterbar input'); i.value = '항목 H'; i.dispatchEvent(new Event('input'))`);
  check('search combines with state chip', (await js(firstCells)).join(',') === '8');
  check('row count shows filtered/total', await js(`return document.querySelector('.filterbar .count').textContent`) === '1 / 12행');
  await js(`const i = document.querySelector('.filterbar input'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  check('Escape clears the search', (await js(firstCells)).length === 3);

  await js(`document.querySelectorAll('[role=tab]')[1].click()`);
  check('tab switches panel', await js(`const p = document.querySelectorAll('[role=tabpanel]'); return p[0].hidden && !p[1].hidden`));
  await js(`document.querySelectorAll('[role=tab]')[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
  check('arrow key moves to previous tab', await js(`return document.activeElement === document.querySelectorAll('[role=tab]')[0] && !document.querySelectorAll('[role=tabpanel]')[0].hidden`));
  await js(`document.querySelectorAll('[role=tab]')[1].click()`);

  await js(`const c = document.querySelector('.steps li.task input'); c.click()`);
  check('step check updates progress', await js(`return document.querySelector('.steps .prog').textContent`) === '1 / 2');

  const memoBefore = await width('.memo-btn');
  await js(`document.querySelector('.memo-btn').click(); const t = document.querySelector('.memo textarea'); t.value = '첫 절 메모'; t.dispatchEvent(new Event('input'))`);
  check('memo button marks the section', await js(`return document.querySelector('.memo-btn').classList.contains('has')`));
  const memoAfter = await width('.memo-btn');
  check('memo button keeps its width when marked', memoBefore === memoAfter, `${memoBefore} -> ${memoAfter}`);

  const expandBefore = await width('[data-act=expand]');
  await js(`document.querySelector('[data-act=expand]').click()`);
  const expandAfter = await width('[data-act=expand]');
  check('expand opens every details', await js(`return [...document.querySelectorAll('main details')].every(d => d.open)`));
  check('expand toggle keeps its width', expandBefore === expandAfter, `${expandBefore} -> ${expandAfter}`);
  check('expand toggle names the next action', await js(`return document.querySelector('[data-act=expand]').innerText.trim()`) === '모두 접기',
    await js(`return document.querySelector('[data-act=expand]').innerText`));
  await js(`document.querySelector('[data-act=expand]').click()`);

  await js(`document.querySelector('.code .copy').click()`);
  await sleep(100);
  check('copy button confirms', await js(`return document.querySelector('.toast')?.textContent`) === '복사됨');

  await js(`document.querySelector('.term').focus()`);
  check('term tooltip shows on focus', await js(`return getComputedStyle(document.querySelector('.term .tip')).display !== 'none'`));

  await js(`document.querySelector('figure img').click()`);
  check('image opens enlarged', await js(`return document.querySelector('dialog.lightbox').open && !!document.querySelector('dialog.lightbox img').src`));
  await js(`document.querySelector('dialog.lightbox .close').click()`);
  check('enlarged image closes', await js(`return !document.querySelector('dialog.lightbox').open`));

  await js(`const r = document.querySelector('.compare input'); r.value = 20; r.dispatchEvent(new Event('input'))`);
  check('compare slider moves the split', await js(`return document.querySelector('.compare').style.getPropertyValue('--pos')`) === '20%');

  await open(url);
  check('tab choice survives reload', await js(`return !document.querySelectorAll('[role=tabpanel]')[1].hidden`));
  check('check survives reload', await js(`return document.querySelector('.steps li.task input').checked`));
  check('memo survives reload', await js(`return document.querySelector('.memo textarea').value`) === '첫 절 메모');
  await js(`[...document.querySelectorAll('nav.toc a')].pop().click()`);
  let lastOn = false;
  for (let t = 0; t < 30 && !lastOn; t++) { await sleep(100); lastOn = await js(`return [...document.querySelectorAll('nav.toc a')].pop().classList.contains('on')`); }
  check('toc marks the last section at the bottom of the page', lastOn,
    await js(`return [...document.querySelectorAll('nav.toc a.on')].map(a => a.textContent).join(',') + ' @' + scrollY + '/' + (document.documentElement.scrollHeight - innerHeight)`));


  await open(pathToFileURL(join(work, 'v2', 'doc.html')).href);
  check('a task added to an earlier section keeps later checks in place',
    await js(`return document.querySelector('.steps li.task input').checked && !document.querySelector('ul li.task input').checked`),
    await js(`return [...document.querySelectorAll('li.task input')].map(c => c.checked).join(',')`));

  await open(url);
  await js(`document.querySelector('th .sort').click()`);
  await js(`[...document.querySelectorAll('.filterbar .chip')].find(c => c.textContent === '일부').click()`);
  const done = cdp.onceFiltered('Browser.downloadProgress', null, p => p.state === 'completed', 15000);
  await js(`document.querySelector('[data-act=save]').click()`);
  await done;
  const saved = readdirSync(downloads).find(f => f.endsWith('.html'));
  check('save downloads an html copy', !!saved, readdirSync(downloads).join(','));
  if (saved) {
    const text = readFileSync(join(downloads, saved), 'utf8');
    const markup = text.replace(/<(script|style)>[\s\S]*?<\/\1>/g, '');
    const stepsSec = await js(`return document.querySelector('.steps li.task').closest('section').id`);
    check('saved copy embeds memo state', /"memos":\{"[^"]+":"첫 절 메모"\}/.test(text));
    check('saved copy keys checks by section and position', text.includes(`"tasks":{"${stepsSec}:0":true,"${stepsSec}:1":false}`),
      (text.match(/"tasks":\{[^}]*\}/) || [''])[0]);
    check('saved copy carries no state the script adds', !/class="filterbar"|aria-sort=|<tr hidden|class="received"|class="sort"/.test(markup),
      (markup.match(/class="filterbar"|aria-sort=|<tr hidden|class="received"|class="sort"/) || [''])[0]);
    check('saved copy loads no remote resource', !/<(script|link|img)[^>]+(src|href)="https?:/.test(text));
    await open(pathToFileURL(join(downloads, saved)).href);
    check('received copy lists the memo', await js(`return document.querySelector('.received')?.innerText || ''`).then(t => t.includes('메모 1건')));
    check('received copy shows the memo text', await js(`return document.querySelector('.memo textarea').value`) === '첫 절 메모');
    check('received copy restores the check', await js(`return document.querySelector('.steps li.task input').checked`));
    check('received copy has one filter bar per table', await js(`return document.querySelectorAll('.filterbar').length`) === 1,
      String(await js(`return document.querySelectorAll('.filterbar').length`)));
    check('received copy wraps headers once', await js(`return document.querySelectorAll('th .sort .sort').length === 0 && [...document.querySelectorAll('table.sortable th')].every(th => th.querySelectorAll('.arrow').length === 1)`));
    check('received copy shows every row', await js(`return [...document.querySelectorAll('table.sortable tbody tr')].every(r => !r.hidden)`));
    check('received copy has one notice', await js(`return document.querySelectorAll('.received').length`) === 1);
  }

  await viewport(390, 844, true);
  await open(url);
  check('phone width has no horizontal overflow', await js(`return document.documentElement.scrollWidth <= document.documentElement.clientWidth`),
    await js(`return document.documentElement.scrollWidth + '/' + document.documentElement.clientWidth`));
  check('closed term tip takes no space in its table', await js(`const w = document.querySelector('.tbl:has(.term)'); return w.scrollWidth <= w.clientWidth`),
    await js(`const w = document.querySelector('.tbl:has(.term)'); return w.scrollWidth + '/' + w.clientWidth`));
  const cell = await js(`const td = [...document.querySelectorAll('table.stack td')].find(t => t.querySelector('strong'));
    const r = e => e.getBoundingClientRect(); const s = r(td.querySelector('strong')), c = r(td.querySelector('code')), d = r(td);
    return { strongLeft: s.left - d.left, codeLeft: c.left - d.left, dy: Math.abs(s.top - c.top), sTop: s.top - d.top }`);
  check('stacked cell keeps bold and code inline with its text', cell.strongLeft > 60 && cell.codeLeft > cell.strongLeft && cell.dy < 4, JSON.stringify(cell));
  await js(`const t = [...document.querySelectorAll('.term')].sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)[0];
    t.scrollIntoView({ block: 'center', behavior: 'instant' }); t.focus()`);
  await sleep(50);
  const tip = await js(`const t = document.activeElement.querySelector('.tip'); const r = t.getBoundingClientRect();
    return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: 390, h: innerHeight, shown: getComputedStyle(t).display !== 'none' }`);
  check('open term tip stays inside the phone viewport', tip.shown && tip.l >= 0 && tip.r <= tip.w && tip.t >= 0 && tip.b <= tip.h, JSON.stringify(tip));
  check('open term tip adds no horizontal overflow', await js(`return document.documentElement.scrollWidth <= document.documentElement.clientWidth`));

  await viewport(1280, 900);
  await open(url);
  await send('Emulation.setEmulatedMedia', { media: 'print' });
  check('print shows every tab panel', await js(`return [...document.querySelectorAll('[role=tabpanel]')].every(p => getComputedStyle(p).display !== 'none')`));
  check('print hides the toolbar and toc', await js(`return getComputedStyle(document.querySelector('.toolbar')).display === 'none'`));
  await send('Emulation.setEmulatedMedia', { media: '' });
  await viewport(1280, 772);
  const deck = pathToFileURL(join(work, 'deck.html')).href;
  const VK = { ArrowRight: 39, ArrowLeft: 37, ' ': 32, Home: 36, End: 35, o: 79, n: 78, Escape: 27 };
  const key = async k => {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: k, code: k === ' ' ? 'Space' : k.length === 1 ? 'Key' + k.toUpperCase() : k, windowsVirtualKeyCode: VK[k], text: type === 'keyDown' && k.length === 1 ? k : undefined });
    }
    await sleep(60);
  };
  const at = () => js(`return [document.querySelector('.deck-ui .count').textContent, location.hash, document.querySelector('.slide.on').id]`);
  await open(pathToFileURL(join(work, 'pages.html')).href);
  await js(`window.scrollTo({ top: 2500, behavior: 'instant' })`);
  await sleep(100);
  check('page tab bar stays at the top while scrolling', await js(`return Math.abs(document.querySelector('.tabs.pages>[role=tablist]').getBoundingClientRect().top) < 2`));
  await js(`document.querySelectorAll('.tabs.pages [role=tab]')[1].click()`);
  await sleep(100);
  check('switching a page from far down shows its start', await js(`const r = document.querySelector('.tabs.pages').getBoundingClientRect(); return r.top > -2 && r.top < 40 && !document.querySelectorAll('.tabs.pages>[role=tabpanel]')[1].hidden`));
  await open(deck);
  check('deck opens on the cover', (await at()).join('|') === '1 / 5||s1' || (await at()).join('|') === '1 / 5|#1|s1', JSON.stringify(await at()));
  check('previous is disabled on the first slide', await js(`return document.querySelector('[data-act=prev]').disabled`));
  await key('ArrowRight');
  check('ArrowRight moves to slide 2 and the address follows', (await at()).join('|') === '2 / 5|#2|s2', JSON.stringify(await at()));
  check('slides not shown are inert', await js(`return document.getElementById('s1').inert && !document.getElementById('s2').inert`));
  await key(' ');
  check('Space moves forward', (await at())[0] === '3 / 5');
  await key('End');
  check('End jumps to the last slide', (await at())[0] === '5 / 5');
  await sleep(300);
  check('progress bar fills the width on the last slide', await js(`return Math.abs(document.querySelector('.deck-prog span').getBoundingClientRect().width - innerWidth) < 2`));
  check('next is disabled on the last slide', await js(`return document.querySelector('[data-act=next]').disabled`));
  await key('Home');
  check('Home jumps to the cover', (await at())[0] === '1 / 5');
  await open('about:blank');
  await open(deck + '#3');
  check('address #3 opens slide 3', (await at())[0] === '3 / 5');
  await js(`document.querySelector('#s3 [role=tab]').focus()`);
  await key('ArrowRight');
  check('arrow keys on a focused tab switch the tab, not the slide', (await at())[0] === '3 / 5' && await js(`return document.activeElement === document.querySelectorAll('#s3 [role=tab]')[1]`));
  await js(`document.activeElement.blur()`);
  await key('o');
  check('O opens the slide overview', await js(`return document.body.classList.contains('overview') && [...document.querySelectorAll('.slide')].every(s => getComputedStyle(s).visibility === 'visible' && !s.inert)`));
  await js(`document.getElementById('s2').click()`);
  check('clicking a slide in the overview goes there', (await at())[0] === '2 / 5' && await js(`return !document.body.classList.contains('overview')`));
  await key('o');
  await key('Escape');
  check('Escape closes the overview', await js(`return !document.body.classList.contains('overview')`));
  await key('n');
  check('N shows the notes of the current slide', await js(`return !document.querySelector('.notes-panel').hidden && document.querySelector('.notes-panel').textContent.includes('첫째 노트')`));
  await key('ArrowRight');
  check('notes follow the slide', await js(`return !document.querySelector('.notes-panel').textContent.includes('첫째 노트')`));
  check('slide fits the window', await js(`const r = document.querySelector('.slide.on').getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight - 52`));
  await send('Emulation.setEmulatedMedia', { media: 'print' });
  check('print shows every slide and hides the bar', await js(`return [...document.querySelectorAll('.slide')].every(s => getComputedStyle(s).visibility === 'visible' && getComputedStyle(s).transform === 'none') && getComputedStyle(document.querySelector('.deck-ui')).display === 'none'`));
  await send('Emulation.setEmulatedMedia', { media: '' });
  check('no script errors', errors.length === 0, errors.join(' | '));
} finally {
  if (cdp) cdp.close();
  if (chrome) await closeChrome(chrome);
  rmSync(work, { recursive: true, force: true });
}
console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
