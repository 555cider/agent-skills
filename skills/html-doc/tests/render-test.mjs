#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from '../scripts/chrome-cdp.mjs';

const RENDER = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'render.mjs');

if (!findChrome()) {
  console.log('SKIP  render-test: Chrome/Edge not found (set CHROME to run it)');
  process.exit(0);
}

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) console.log(`PASS  ${label}`);
  else { failures++; console.log(`FAIL  ${label}${detail ? `\n        ${detail}` : ''}`); }
}

function render(args) {
  const result = spawnSync(process.execPath, [RENDER, ...args], { encoding: 'utf8', timeout: 180000 });
  let report = null;
  try { report = JSON.parse(result.stdout); } catch { /* checked by the caller */ }
  return { status: result.status, report, output: `${result.stdout}\n${result.stderr}`.slice(0, 1500) };
}

const work = mkdtempSync(join(tmpdir(), 'html-doc-render-test-'));
const badStem = `bad-${process.pid}-${Date.now()}`;
const defaultShots = join(tmpdir(), 'html-doc-render', badStem);
try {
  const head = '<!doctype html><html lang="ko"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:light dark}'
    + 'body{margin:0 auto;max-width:720px;padding:16px;font:16px/1.6 system-ui,sans-serif}</style></head><body>';

  const clean = join(work, 'clean.html');
  writeFileSync(clean, `${head}<h1>정상 문서</h1><p>본문 한 줄.</p>`
    + '<details><summary>더 보기</summary><p>접힌 내용</p></details></body></html>');
  const pdf = join(work, 'out', 'clean.pdf');
  const shots = join(work, 'shots');
  const good = render([clean, '--pdf', pdf, '--shots', shots]);
  check('clean document exits 0', good.status === 0, good.output);
  check('clean document reports ok', good.report && good.report.ok === true, good.output);
  for (const state of ['desktop', 'phone', 'dark']) {
    const file = join(shots, `clean-${state}-1.png`);
    check(`${state} tile written`, existsSync(file) && statSync(file).size > 0, file);
  }
  check('pdf written', existsSync(pdf) && statSync(pdf).size > 0, pdf);
  check('pdf has at least one page', good.report && good.report.pdf && good.report.pdf.pages >= 1, good.output);
  check('report lists every written file', good.report && good.report.files.length === 4, good.output);

  const bad = join(work, `${badStem}.html`);
  writeFileSync(bad, `${head}<h1>문제 문서</h1>`
    + '<table style="width:2000px"><tr><td>넓은 표</td></tr></table>'
    + '<img src="https://example.invalid/remote.png" alt="원격 그림">'
    + '<div style="height:3000px"></div></body></html>');
  const broken = render([bad, '--max-tiles', '1']);
  const report = broken.report || {};
  check('problem document exits 1', broken.status === 1, broken.output);
  check('default shots directory used', existsSync(join(defaultShots, `${badStem}-desktop-1.png`)), defaultShots);
  check('overflowX names the wide table',
    (report.overflowX || []).some(entry => entry.state === 'desktop' && entry.elements.some(element => /table/.test(element.selector))),
    JSON.stringify(report.overflowX));
  check('externalRequests lists the remote image',
    (report.externalRequests || []).includes('https://example.invalid/remote.png'), JSON.stringify(report.externalRequests));
  check('brokenImages lists the remote image',
    (report.brokenImages || []).some(image => image.src === 'https://example.invalid/remote.png'), JSON.stringify(report.brokenImages));
  check('--max-tiles caps tiles and marks truncation',
    report.states && report.states.desktop.tiles === 1 && report.states.desktop.truncated === true, JSON.stringify(report.states));
  const pdfOnly = render([bad, '--pdf', join(work, 'pdf-only', 'bad.pdf')]);
  const pdfReport = pdfOnly.report || {};
  check('--pdf alone still measures the desktop state', pdfOnly.status === 1 && pdfReport.ok === false
    && (pdfReport.overflowX || []).some(entry => entry.state === 'desktop')
    && (pdfReport.brokenImages || []).length > 0, pdfOnly.output);
  check('--pdf alone writes only the pdf', pdfReport.files && pdfReport.files.length === 1 && pdfReport.states?.desktop?.tiles === 0, JSON.stringify(pdfReport.files));
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const deck = (name, body) => {
    writeFileSync(join(work, `${name}.md`), `---\ntitle: 발표\nlayout: slides\n---\n\n${body}`);
    execFileSync(py, [join(dirname(RENDER), 'build.py'), join(work, `${name}.md`), '-o', join(work, `${name}.html`)], { stdio: 'ignore' });
    return join(work, `${name}.html`);
  };
  const okDeck = deck('deck', '## 하나 {icon=flag}\n\n본문\n\n## 둘 {icon=list}\n\n본문\n');
  const deckShots = join(work, 'deck-shots');
  const deckRun = render([okDeck, '--shots', deckShots, '--pdf']);
  check('deck renders clean', deckRun.status === 0 && deckRun.report?.slideOverflow?.length === 0, deckRun.output);
  check('one image per slide', readdirSync(deckShots).filter(f => /^deck-slide-\d+\.png$/.test(f)).length === 3, readdirSync(deckShots).join(','));
  check('deck pdf has one page per slide', deckRun.report?.pdf?.pages === 3 && deckRun.report?.pdf?.pageSize === '720x405pt', JSON.stringify(deckRun.report?.pdf));
  writeFileSync(join(work, 'page.md'), '---\ntitle: 문서\n---\n\n## 설치 {icon=download}\n\n본문\n');
  execFileSync(py, [join(dirname(RENDER), 'build.py'), join(work, 'page.md'), '-o', join(work, 'page.html')], { stdio: 'ignore' });
  const page = render([join(work, 'page.html'), '--pdf', join(work, 'page.pdf')]);
  check('document pdf stays A4', page.report?.pdf?.pageSize === '595x842pt', JSON.stringify(page.report?.pdf));
  const outlined = path => existsSync(path) && /\/Type\s*\/Outlines/.test(readFileSync(path).toString('latin1'));
  check('document pdf has bookmarks', outlined(join(work, 'page.pdf')));
  check('deck pdf has bookmarks', outlined(deckRun.report?.pdf?.path || ''), JSON.stringify(deckRun.report?.pdf));
  const longDeck = deck('long', '## 하나 {icon=flag}\n\n본문\n\n## 넘침 {icon=list}\n\n' + Array.from({ length: 14 }, (_, i) => `문단 ${i + 1}\n`).join('\n'));
  const long = render([longDeck, '--pdf', join(work, 'long.pdf')]);
  check('a slide taller than the canvas fails with its number', long.status === 1 && long.report?.slideOverflow?.some(x => x.slide === 3), long.output);
  const wrap = join(work, 'wrap.html');
  writeFileSync(wrap, `${head}<h1>회의록 원본은 한 벌,<br>양식 문서는 필요할 때 보고서 서식에서 작성</h1>`
    + '<p>서울 중구 세종대로<br>02-123-4567</p></body></html>');
  const wrapped = render([wrap]);
  check('a <br> in a title fails as an early line break', wrapped.status === 1 && wrapped.report?.lineBreaks?.some(x => x.kind === 'early-break' && x.nextWord === '양식'), wrapped.output);
  check('a <br> in body text is the author\'s line', !wrapped.report?.lineBreaks?.some(x => x.nextWord === '02-123-4567'), JSON.stringify(wrapped.report?.lineBreaks));
  check('a clean document has no line-break findings', good.report?.lineBreaks?.length === 0, JSON.stringify(good.report?.lineBreaks));
  const words = '회의록 원본 정리본 보고서 서식 작성 녹음 전사 화자 분리 파일 관리 결정 대기'.split(' ');
  const paras = Array.from({ length: 48 }, (_, i) => `<p>${words.slice(0, 3 + (i % 12)).join(' ')} ${'가'.repeat(i % 5)} 설정은 <code>config.yaml</code> 에서 바꾸고 <kbd>Ctrl+S</kbd> 로 저장하며 <span class="tag ok">반영 완료</span> 다음 단어가 이어지는 문단 ${i}</p>`).join('');
  const pic = `<img width="160" height="60" alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='60'/%3E">`;
  const figs = `<ul><li>${pic} 목록 항목 설명</li></ul><table><tr><td>${pic} 첫 화면</td><td>설명</td></tr></table>`;
  const busy = join(work, 'busy.html');
  writeFileSync(busy, `${head}<style>body{word-break:keep-all}code{padding:1px 6px;background:#eee;border:1px solid #ccc}kbd{padding:0 6px;border:1px solid #ccc}.tag{display:inline-flex;padding:1px 8px}</style>${paras}${figs}</body></html>`);
  const calm = render([busy]);
  check('inline code, keys, tags and leading images are not early breaks', calm.report?.lineBreaks?.length === 0, JSON.stringify(calm.report?.lineBreaks?.slice(0, 3)));
  const flexText = join(work, 'flex-text.html');
  writeFileSync(flexText, `${head}<p style="display:flex;gap:10px">지금(<span class="nw">24 px</span> 걸음)</p></body></html>`);
  const flexed = render([flexText]);
  check('text split into flex items by a kept-together unit is reported', flexed.status === 1 && flexed.report?.lineBreaks?.some(x => x.kind === 'flex-gap-in-text' && x.word === '24 px'), flexed.output);
  writeFileSync(join(work, 'units.md'), '---\ntitle: 단위\nkind: 보고서\ndate: 2026-12-12\n---\n\n## 표\n\n'
    + '| 화면 | 지금(24 px 걸음) |\n|---|---:|\n' + [1, 2, 3, 4, 5].map(n => `| ${n} | ${n} |`).join('\n')
    + '\n\n:::flow[흐름(24 px 걸음)]\n- 하나 | 설명\n- 둘 | 끝\n:::\n\n:::bars[막대(3 m 거리)]\n- 가 | 3\n- 나 | 5\n:::\n');
  execFileSync(py, [join(dirname(RENDER), 'build.py'), join(work, 'units.md'), '-o', join(work, 'units.html')], { stdio: 'ignore' });
  const units = render([join(work, 'units.html')]);
  check('sortable table headers and figure captions keep 24 px inside their text', !units.report?.lineBreaks?.some(x => x.kind === 'flex-gap-in-text'), JSON.stringify(units.report?.lineBreaks?.slice(0, 3)));
  const printWrap = join(work, 'print-wrap.html');
  writeFileSync(printWrap, `${head}<style>@media print{.pw{font:16px/1.5 monospace;word-break:keep-all}.a{width:19ch}.b{width:17ch}}</style>`
    + '<p class="pw a">bbbbbb aaaa(2026-12-08)</p><p class="pw b">cccccccccccccc 3 m long</p></body></html>');
  const printed = render([printWrap, '--pdf', join(work, 'print-wrap.pdf')]);
  const printBreaks = (printed.report?.lineBreaks || []).filter(x => x.state === 'print');
  check('--pdf measures line breaks in the print layout', printed.status === 1 && !printed.report?.lineBreaks?.some(x => x.state === 'desktop'), printed.output);
  check('a date split at its hyphen is a split word', printBreaks.some(x => x.kind === 'split-word' && /2026-12-08/.test(x.word)), JSON.stringify(printBreaks));
  check('a unit that starts a line is reported', printBreaks.some(x => x.kind === 'unit-starts-line' && x.word === '3 m'), JSON.stringify(printBreaks));
  const paged = join(work, 'paged.html');
  writeFileSync(paged, `${head}<style>@page{size:A4;margin:0}*{margin:0;padding:0}body{font:20px/30px sans-serif;max-width:none;padding:0}`
    + 'hr{border:0;border-top:2px solid #000;height:0}ul{list-style:none}</style>'
    + '<div style="height:1080px"></div><h3>제목</h3><p>제목 뒤 내용</p><div style="height:1100px"></div><hr><p>다음 내용</p>'
    + '<div style="height:1000px"></div><ul><li>하나</li><li>둘</li><li>셋</li><li>넷</li></ul></body></html>');
  const pagedRun = render([paged, '--pdf', join(work, 'paged.pdf')]);
  const pageBreaks = pagedRun.report?.pageBreaks || [];
  const has = (kind, page) => pageBreaks.some(x => x.kind === kind && x.page === page);
  check('print layout pages match the pdf', pagedRun.report?.states?.print?.pages === 4 && pagedRun.report?.pdf?.pages === 4, JSON.stringify([pagedRun.report?.states?.print, pagedRun.report?.pdf]));
  check('a heading left at a page end is reported', has('heading-at-page-end', 1), JSON.stringify(pageBreaks));
  check('a rule at a page top is reported', has('rule-at-page-top', 3), JSON.stringify(pageBreaks));
  check('a short list split over two pages is reported', has('split-block', 3), JSON.stringify(pageBreaks));
  check('page breaks fail the run', pagedRun.status === 1 && pageBreaks.length === 3, pagedRun.output);
  const gappy = join(work, 'gappy.html');
  writeFileSync(gappy, `${head}<style>@page{size:A4;margin:0}*{margin:0;padding:0}body{font:20px/30px sans-serif;max-width:none;padding:0}</style>`
    + '<p>짧은 글</p><div style="height:1100px;break-inside:avoid">통째로 넘어간 덩이</div></body></html>');
  const gapRun = render([gappy, '--pdf', join(work, 'gappy.pdf')]);
  check('a page left mostly empty is a warning, not a failure', gapRun.status === 0
    && gapRun.report?.pageGaps?.length === 1 && gapRun.report.pageGaps[0].page === 1 && gapRun.report.pageGaps[0].share > 0.9,
    JSON.stringify(gapRun.report?.pageGaps) + gapRun.output.slice(0, 300));
  const sections = Array.from({ length: 14 }, (_, i) => `## ${i + 1}절 처리 {icon=edit}\n\n#### 요청\n${'요청 문장 '.repeat(6 + (i % 4) * 5)}\n\n`
    + `:::cols\n#### 진행 현황\n${Array.from({ length: 2 + (i % 4) }, (_, k) => `- 진행 항목 ${k + 1}: 길이(${k + 2} m 이상) ${'설명 '.repeat(6 + ((k + 1) * (i + 3)) % 11)}`).join('\n')}\n`
    + `+++\n#### 진행하지 않은 것\n- 사유 ${'설명 '.repeat(5 + (i * 7) % 13)}\n:::\n\n#### 알아 둘 점\n- 참고 ${'항목 '.repeat(4 + (i * 5) % 17)}\n`).join('\n');
  const rows = Array.from({ length: 12 }, (_, i) => `| ${i + 1}-1 | 항목 ${i + 1} | :ok[반영] | 없음 |`).join('\n');
  writeFileSync(join(work, 'report.md'), `---\ntitle: 기능 개선 요청(2026-12-08) 처리 결과\nlead: 요청 14건 처리\n---\n\n`
    + `## 처리 요약 {icon=pie-chart}\n\n:::cards\n- 14 | 반영 | 전체 | ok\n:::\n\n| 번호 | 구분 | 처리 | 진행하지 않은 것 |\n|---|---|---|---|\n${rows}\n\n${sections}`);
  execFileSync(py, [join(dirname(RENDER), 'build.py'), join(work, 'report.md'), '-o', join(work, 'report.html')], { stdio: 'ignore' });
  const report14 = render([join(work, 'report.html'), '--pdf', join(work, 'report.pdf')]);
  check('a report of short sections prints without page or line break findings or a page over a third empty',
    report14.status === 0 && report14.report?.pageBreaks?.length === 0 && report14.report?.pageGaps?.length === 0 && report14.report?.pdf?.pages > 3,
    JSON.stringify([report14.report?.pageBreaks, report14.report?.pageGaps, report14.report?.lineBreaks, report14.report?.pdf]).slice(0, 1200));
  writeFileSync(join(work, 'tab-pages.md'), '---\ntitle: 쪽 탭\n---\n\n:::tabs{.pages}\n+++ 결과\n### 요약\n본문.\n+++ 방법\n### 기준\n본문.\n:::\n');
  execFileSync(py, [join(dirname(RENDER), 'build.py'), join(work, 'tab-pages.md'), '-o', join(work, 'tab-pages.html')], { stdio: 'ignore' });
  const tabPages = render([join(work, 'tab-pages.html'), '--pdf', join(work, 'tab-pages.pdf')]);
  check('page tabs print the first page under the title, the next on a new sheet', tabPages.report?.pdf?.pages === 2, JSON.stringify(tabPages.report?.pdf));
  const figDir = join(dirname(RENDER), '..', 'tests', 'figs');
  for (const f of existsSync(figDir) ? readdirSync(figDir).filter(n => n.endsWith('.md')).sort() : []) {
    const stem = f.slice(0, -3);
    const out = join(work, `fig-${stem}.html`);
    const built = spawnSync(py, [join(dirname(RENDER), 'build.py'), join(figDir, f), '-o', out, '--strict'], { encoding: 'utf8' });
    check(`fig ${stem} builds with --strict`, built.status === 0, (built.stderr || '').slice(0, 400));
    if (built.status !== 0) continue;
    const shots = process.env.FIG_SHOTS ? join(process.env.FIG_SHOTS, stem) : join(work, `fig-${stem}-shots`);
    const run = render([out, '--shots', shots, '--pdf', join(work, `fig-${stem}.pdf`), '--max-tiles', '2']);
    check(`fig ${stem} renders clean (desktop, phone, dark, print)`, run.status === 0, run.output.slice(0, 600));
  }
  check('no pdf without --pdf', report.pdf === null && !existsSync(join(work, `${badStem}.pdf`)), JSON.stringify(report.pdf));
} finally {
  rmSync(work, { recursive: true, force: true });
  for (const stem of [badStem, 'wrap', 'busy']) rmSync(join(dirname(defaultShots), stem), { recursive: true, force: true });
  try { rmdirSync(dirname(defaultShots)); } catch { /* not empty: another run or the user keeps renders there */ }
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
