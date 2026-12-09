/** Browser-driver regressions that need real CDP events but not a full crawl. */

import { createServer } from 'node:http';

import { SandboxRefused, launchBrowser, Page } from '../scripts/browser.mjs';
import { playwrightExpr } from '../scripts/model.mjs';

let pass = 0;
let fail = 0;
function check(name, condition, detail = '') {
  if (condition) { pass += 1; console.log('PASS  ' + name); }
  else { fail += 1; console.log('FAIL  ' + name + (detail ? '\n        ' + detail : '')); }
}

// ---------- running as root ----------
//
// No browser is launched here: the guard fires before Chrome is even located, which is
// what makes it testable anywhere. It has to stay a *distinguishable* refusal, because
// the suite's Chrome-absence skip reads the class name — collapse the two and a machine
// with a perfectly good Chrome reports twenty checks as "skipped" and exits green.
{
  const realGetuid = process.getuid;
  const realEnv = process.env.SCREEN_MAP_NO_SANDBOX;
  process.getuid = () => 0;
  delete process.env.SCREEN_MAP_NO_SANDBOX;
  let refusal = null;
  try { await launchBrowser({ headless: true }); }
  catch (error) { refusal = error; }
  check('as root, launching a browser is refused rather than silently unsandboxed',
    refusal instanceof SandboxRefused, refusal ? refusal.constructor.name : 'nothing was thrown');
  if (realEnv === undefined) delete process.env.SCREEN_MAP_NO_SANDBOX;
  else process.env.SCREEN_MAP_NO_SANDBOX = realEnv;
  if (realGetuid) process.getuid = realGetuid; else delete process.getuid;
}

const html = '<!doctype html><html><body><main><h1>Final</h1>'
  + '<button id="target" type="button" onclick="window.__pressed=(window.__pressed||0)+1">보기</button>'
  + '<p><a id="l1" href="/items/1">Open</a></p><p><a id="l2" href="/items/2">Open</a></p>'
  + '<p><a id="l3" href="/items/3">상세</a></p>'
  + '<p><a id="odd" href="/x&#10;y&quot;z\\w">Odd</a></p></main></body></html>';
// A controlled input the way React builds one: `value` is shadowed on the node to track the
// last rendered value, and an `input` event that leaves the real value equal to it is not
// a change. Assigning `el.value` updates the tracker too, so the change is never seen.
const controlled = '<!doctype html><html><body><main><h1>Login</h1><input id="email">'
  + '<script>const el=document.getElementById("email");'
  + 'const native=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value");'
  + 'let tracked=el.value;window.__changes=[];'
  + 'Object.defineProperty(el,"value",{configurable:true,get(){return native.get.call(this)},'
  + 'set(v){tracked=String(v);native.set.call(this,v)}});'
  + 'el.addEventListener("input",()=>{const real=native.get.call(el);'
  + 'if(real!==tracked){tracked=real;window.__changes.push(real)}});</script></main></body></html>';
const server = createServer((req, res) => {
  if (req.url === '/controlled') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(controlled);
    return;
  }
  if (req.url === '/redirect') {
    res.writeHead(302, { location: '/final' });
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

let browser;
let page;
try {
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
  page = await Page.open(browser.cdp);
  await page.navigate(base + '/redirect');

  const started = Date.now();
  const observation = await page.settle({ timeout: 1200, interval: 50, stableRounds: 1, quietMs: 100 });
  const elapsed = Date.now() - started;
  check('a redirected document releases every in-flight request id, so settling beats the timeout fallback',
    page.inflight === 0 && elapsed < 1000,
    JSON.stringify({ inflight: page.inflight, completions: page.completions, elapsed }));

  // Run the generated locator against the real DOM rather than pin its spelling.
  const selectorOf = action => {
    const captured = [];
    const fake = { getByRole: () => ({ and: locator => locator }), locator: selector => { captured.push(selector); return {}; } };
    new Function('page', `return ${playwrightExpr(action)};`)(fake);
    return captured[0];
  };
  const linkTo = id => observation.actions.find(entry => entry.cssFallback === '#' + id);
  const picks = await page.evaluateJson(`(${JSON.stringify(['l1', 'l2', 'odd'].map(id => [id, selectorOf(linkTo(id))]))})`
    + '.map(([id, selector]) => { const found = document.querySelectorAll(selector); return found.length === 1 && found[0].id === id; })');
  check('each same-name link, and one whose href holds a newline, quote and backslash, gets a locator that selects it alone',
    Array.isArray(picks) && picks.every(Boolean), JSON.stringify({ picks, odd: selectorOf(linkTo('odd')) }));

  const fallbackFor = (action, cls) => ({ css: action.cssFallback, name: action.name, href: action.href, class: cls, policy: {} });
  const button = observation.actions.find(entry => entry.name === '보기');
  await page.evaluateJson('(()=>{document.querySelector("#target").textContent="삭제";return true})()');
  const renamed = await page.click(button.key, fallbackFor(button, 'safe'));
  check('a different control at the old CSS position is not pressed: the click reports stale',
    !renamed.ok && renamed.reason === 'stale' && !(await page.evaluateJson('window.__pressed')),
    JSON.stringify(renamed));

  const details = linkTo('l3');
  await page.evaluateJson('(()=>{document.querySelector("#l3").textContent="삭제";return true})()');
  const reclassed = await page.click(details.key, fallbackFor(details, 'safe'));
  check('a link to the same place whose class changed (상세 to 삭제) is not pressed either',
    !reclassed.ok && reclassed.reason === 'stale' && reclassed.found?.class === 'destructive',
    JSON.stringify(reclassed));

  const second = linkTo('l2');
  await page.evaluateJson('(()=>{document.querySelector("#l2").setAttribute("href","/items/9");return true})()');
  const moved = await page.click(second.key, fallbackFor(second, 'safe'));
  check('the same control whose key moved is still found by CSS position, and says so',
    moved.ok && moved.via === 'css', JSON.stringify(moved));

  // A timer left pending after `navigate` holds the process open after the work is done.
  const timers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length;
  const timersBefore = timers();
  await page.navigate(base + '/final');
  check('navigate leaves no timer behind', timers() <= timersBefore, JSON.stringify({ before: timersBefore, after: timers() }));

  await page.navigate(base + '/controlled');
  await page.settle({ timeout: 1200, interval: 50, stableRounds: 1, quietMs: 100 });
  await page.fill('#email', 'crawler@example.invalid');
  const changes = await page.evaluateJson('window.__changes');
  check('fill reaches a React-style controlled input as a change, not a silent assignment',
    Array.isArray(changes) && changes.length === 1 && changes[0] === 'crawler@example.invalid',
    JSON.stringify(changes));
} catch (error) {
  check('browser regression setup completes', false, error?.stack || String(error));
} finally {
  try { if (page) await page.close(); } catch { /* closing anyway */ }
  try { if (browser) await browser.close(); } catch { /* closing anyway */ }
  await new Promise(resolve => server.close(resolve));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
