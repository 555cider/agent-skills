#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  rmSync(defaultShots, { recursive: true, force: true });
  try { rmdirSync(dirname(defaultShots)); } catch { /* not empty: another run or the user keeps renders there */ }
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
