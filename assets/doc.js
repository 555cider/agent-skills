(() => {
// taken before any listener or wrapper is added: the saved copy is this plus the state JSON
const PRISTINE = document.documentElement.cloneNode(true);
const $ = (s, r = document) => [...r.querySelectorAll(s)];
const store = (() => { try { localStorage.setItem('_t', '1'); localStorage.removeItem('_t'); return localStorage; } catch { return null; } })();
const KEY = 'share-doc:' + location.pathname.split('/').pop() + ':' + document.title;

function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = msg; t.classList.add('on');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 1600);
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const a = document.createElement('textarea'); a.value = text; a.style.position = 'fixed'; a.style.opacity = '0';
    document.body.append(a); a.select(); document.execCommand('copy'); a.remove();
  }
}

const links = $('nav.toc a');
if (links.length) {
  const map = new Map(links.map(a => [a.getAttribute('href').slice(1), a]));
  const secs = $('[data-spy]').filter(s => map.has(s.id));
  const nav = links[0].closest('nav');
  let cur = null, queued = false;
  const spy = () => {
    queued = false;
    // a short last section never reaches the line, so the bottom of the page selects it
    const atEnd = scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
    let hit = atEnd ? secs[secs.length - 1] : null;
    if (!hit) for (const s of secs) { if (s.getBoundingClientRect().top <= innerHeight * 0.3) hit = s; else break; }
    hit = hit || secs[0];
    const a = hit ? map.get(hit.id) : null;
    if (a === cur) return;
    if (cur) { cur.classList.remove('on'); cur.removeAttribute('aria-current'); }
    cur = a;
    if (!a) return;
    a.classList.add('on'); a.setAttribute('aria-current', 'true');
    nav.scrollTo({ left: a.offsetLeft - (nav.clientWidth - a.offsetWidth) / 2, top: a.offsetTop - (nav.clientHeight - a.offsetHeight) / 2 });
  };
  const queue = () => { if (!queued) { queued = true; requestAnimationFrame(spy); } };
  addEventListener('scroll', queue, { passive: true });
  addEventListener('resize', queue);
  spy();
}

$('.code .copy').forEach(b => b.addEventListener('click', async () => {
  await copyText(b.parentElement.querySelector('code').innerText);
  toast('복사됨');
}));
$('.sec h2 .anchor').forEach(b => b.addEventListener('click', async () => {
  const url = location.href.split('#')[0] + '#' + b.closest('section').id;
  await copyText(url); history.replaceState(null, '', '#' + b.closest('section').id);
  toast('링크 복사됨');
}));

$('.tabs').forEach((box, n) => {
  const tabs = $('[role=tab]', box), panels = $('[role=tabpanel]', box);
  const pick = (i, focus) => {
    tabs.forEach((t, k) => { t.setAttribute('aria-selected', k === i); t.tabIndex = k === i ? 0 : -1; });
    panels.forEach((p, k) => { p.hidden = k !== i; });
    if (focus) tabs[i].focus();
    if (store && box.dataset.group) store.setItem('share-doc:tab:' + box.dataset.group, tabs[i].textContent.trim());
  };
  const pages = box.classList.contains('pages');
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => {
      pick(i);
      // 페이지 탭: 내려 읽던 자리에서 바꾸면 새 페이지의 처음부터 보이게 탭 줄 위치로 올림.
      if (pages && box.getBoundingClientRect().top < 0) box.scrollIntoView({ block: 'start', behavior: 'instant' });
    });
    t.addEventListener('keydown', e => {
      const d = { ArrowRight: 1, ArrowLeft: -1, Home: -i, End: tabs.length - 1 - i }[e.key];
      if (d !== undefined) { e.preventDefault(); pick((i + d + tabs.length) % tabs.length, true); }
    });
  });
  const saved = store && box.dataset.group && store.getItem('share-doc:tab:' + box.dataset.group);
  const k = saved ? tabs.findIndex(t => t.textContent.trim() === saved) : -1;
  pick(k >= 0 ? k : 0);
});

$('table.sortable').forEach(table => {
  const body = table.tBodies[0];
  const rows = [...body.rows];
  const key = (row, c) => {
    const td = row.cells[c]; const t = (td && td.innerText || '').trim();
    const n = t.replace(/[,\s%원건개명초분시간일]/g, '');
    return /^[-+]?\d+(\.\d+)?$/.test(n) ? [0, parseFloat(n)] : [1, t];
  };
  $('th', table).forEach((th, c) => {
    // a <button> inside a repeated print header loses its text in Chrome's PDF output
    const b = document.createElement('span');
    b.setAttribute('role', 'button'); b.tabIndex = 0; b.className = 'sort'; b.title = '정렬';
    b.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); b.click(); } });
    // one label item, so the button's flex gap sits only before the arrow (not inside 지금(24 px …))
    b.innerHTML = '<span>' + th.innerHTML + '</span><span class="arrow" aria-hidden="true"></span>';
    th.textContent = ''; th.append(b); th.setAttribute('aria-sort', 'none');
    b.addEventListener('click', () => {
      const cur = th.getAttribute('aria-sort');
      const dir = cur === 'ascending' ? 'descending' : cur === 'descending' ? 'none' : 'ascending';
      $('th', table).forEach(x => x.setAttribute('aria-sort', 'none'));
      th.setAttribute('aria-sort', dir);
      const order = dir === 'none' ? rows : [...rows].sort((a, z) => {
        const [ta, va] = key(a, c), [tz, vz] = key(z, c);
        const r = ta - tz || (ta ? String(va).localeCompare(String(vz), document.documentElement.lang) : va - vz);
        return dir === 'ascending' ? r : -r;
      });
      body.append(...order);
    });
  });
});

$('.tbl[data-filter]').forEach(wrap => {
  const table = wrap.querySelector('table'), rows = [...table.tBodies[0].rows];
  const bar = document.createElement('div'); bar.className = 'filterbar';
  const input = document.createElement('input');
  input.type = 'search'; input.placeholder = '표 안 검색'; input.setAttribute('aria-label', '표 안 검색');
  bar.append(input);
  const states = [...new Set(rows.flatMap(r => $('.tag', r).map(t => t.dataset.state + '\t' + t.textContent.trim())))];
  let state = '';
  const chips = [];
  if (states.length > 1) {
    const all = ['\t전체', ...states];
    for (const s of all) {
      const [st, label] = s.split('\t');
      const c = document.createElement('button');
      c.type = 'button'; c.className = 'chip' + (st ? ' ' + st : ''); c.textContent = label;
      c.title = st ? label + ' 행만 표시' : '모든 행 표시';
      c.setAttribute('aria-pressed', st === '');
      c.addEventListener('click', () => { state = st; chips.forEach(x => x.setAttribute('aria-pressed', x === c)); apply(); });
      chips.push(c); bar.append(c);
    }
  }
  const count = document.createElement('span'); count.className = 'count'; bar.append(count);
  const apply = () => {
    const q = input.value.trim().toLowerCase(); let n = 0;
    for (const r of rows) {
      const ok = (!q || r.innerText.toLowerCase().includes(q)) && (!state || r.querySelector('.tag[data-state="' + state + '"]'));
      r.hidden = !ok; if (ok) n++;
    }
    count.textContent = n === rows.length ? rows.length + '행' : n + ' / ' + rows.length + '행';
  };
  input.addEventListener('input', apply);
  input.addEventListener('keydown', e => { if (e.key === 'Escape') { input.value = ''; apply(); } });
  wrap.before(bar); apply();
});

const stateEl = document.getElementById('reader-state');
const received = (() => { try { return JSON.parse(stateEl ? stateEl.textContent : '{}'); } catch { return {}; } })();
const has = k => store && store.getItem(k) !== null;

const seen = {};
const tasks = $('li.task input').map(cb => {
  const sec = cb.closest('section.sec'), sid = sec ? sec.id : '';
  seen[sid] = seen[sid] || 0;
  return { cb, id: sid + ':' + seen[sid]++ };
});
tasks.forEach(({ cb, id }) => {
  const k = KEY + ':task:' + id;
  if (has(k)) cb.checked = store.getItem(k) === '1';
  else if (received.tasks && id in received.tasks) cb.checked = !!received.tasks[id];
  const sync = () => {
    cb.closest('li').classList.toggle('done', cb.checked);
    const box = cb.closest('.steps, .sec-body');
    const prog = box && box.querySelector(':scope > .box-h .prog, :scope > .prog');
    if (prog) {
      const all = $('li.task input', box);
      prog.textContent = all.filter(x => x.checked).length + ' / ' + all.length;
    }
  };
  cb.addEventListener('change', () => { if (store) store.setItem(k, cb.checked ? '1' : '0'); sync(); });
  sync();
});

if (document.body.classList.contains('review')) {
  const memos = $('section.sec').map(sec => {
    const btn = sec.querySelector('.memo-btn'), box = sec.querySelector('.memo'), ta = box.querySelector('textarea');
    const k = KEY + ':memo:' + sec.id;
    ta.value = has(k) ? store.getItem(k) : ((received.memos || {})[sec.id] || '');
    const sync = () => {
      const on = !!ta.value.trim();
      btn.classList.toggle('has', on);
      btn.title = on ? '메모 있음' : '이 절에 메모';
      btn.setAttribute('aria-label', btn.title);
      if (on) box.hidden = false;
      btn.setAttribute('aria-expanded', !box.hidden);
    };
    btn.addEventListener('click', () => { box.hidden = !box.hidden; sync(); if (!box.hidden) ta.focus(); });
    ta.addEventListener('input', () => { if (store) store.setItem(k, ta.value); sync(); });
    ta.addEventListener('keydown', e => { if (e.key === 'Escape' && !ta.value.trim()) { box.hidden = true; sync(); btn.focus(); } });
    sync();
    return { id: sec.id, title: sec.querySelector('h2 > span').textContent, ta };
  });
  const got = memos.filter(m => (received.memos || {})[m.id]);
  if (got.length) {
    const note = document.createElement('div'); note.className = 'received';
    note.innerHTML = '<b></b><ul></ul>';
    note.querySelector('b').textContent = '메모 ' + got.length + '건' + (received.at ? ' · ' + received.at : '');
    for (const m of got) {
      const li = document.createElement('li'), a = document.createElement('a');
      a.href = '#' + m.id; a.textContent = m.title; li.append(a); note.querySelector('ul').append(li);
    }
    document.querySelector('header.top').append(note);
  }
  $('[data-act=save]').forEach(b => b.addEventListener('click', () => {
    const state = {
      at: new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date()),
      memos: Object.fromEntries(memos.filter(m => m.ta.value.trim()).map(m => [m.id, m.ta.value])),
      tasks: Object.fromEntries(tasks.map(({ cb, id }) => [id, cb.checked])),
    };
    const clone = PRISTINE.cloneNode(true);
    clone.querySelector('#reader-state').textContent = JSON.stringify(state).replace(/</g, '\\u003c');
    const blob = new Blob(['<!doctype html>\n' + clone.outerHTML], { type: 'text/html' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = document.title.replace(/[\\/:*?"<>|]/g, '').trim() + ' (메모).html';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('메모 ' + Object.keys(state.memos).length + '건을 담은 사본 저장');
  }));
}

const lb = document.querySelector('dialog.lightbox');
lb.addEventListener('click', e => { if (e.target === lb || e.target.closest('.close')) lb.close(); });
$('main img').forEach(img => {
  if (img.closest('.compare')) return;
  img.tabIndex = 0; img.title = '눌러서 크게 보기';
  const open = () => { const big = lb.querySelector('img') || lb.appendChild(document.createElement('img')); big.src = img.src; big.alt = img.alt; lb.showModal(); };
  img.addEventListener('click', open);
  img.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
});

$('.compare').forEach(box => {
  const range = box.querySelector('input[type=range]');
  const set = () => box.style.setProperty('--pos', range.value + '%');
  range.addEventListener('input', set); set();
});

let tipOn = null;
const placeTip = t => {
  const tip = t.querySelector('.tip'), r = t.getBoundingClientRect(), w = document.documentElement.clientWidth;
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  tip.style.left = Math.max(8, Math.min(r.left, w - tw - 8)) + 'px';
  tip.style.top = (r.top - th - 6 >= 8 ? r.top - th - 6 : Math.min(r.bottom + 6, innerHeight - th - 8)) + 'px';
};
const hideTip = t => { t.classList.remove('open'); if (tipOn === t) tipOn = null; };
const showTip = t => { if (tipOn && tipOn !== t) hideTip(tipOn); t.classList.add('open'); tipOn = t; placeTip(t); };
$('.term').forEach(t => {
  t.addEventListener('mouseenter', () => showTip(t));
  t.addEventListener('mouseleave', () => { if (document.activeElement !== t) hideTip(t); });
  t.addEventListener('focus', () => showTip(t));
  t.addEventListener('click', () => showTip(t));
  t.addEventListener('keydown', e => { if (e.key === 'Escape') hideTip(t); });
  t.addEventListener('blur', () => hideTip(t));
});
addEventListener('scroll', () => { if (tipOn) placeTip(tipOn); }, { passive: true });
addEventListener('resize', () => { if (tipOn) placeTip(tipOn); });

$('[data-act=print]').forEach(b => b.addEventListener('click', () => window.print()));
$('[data-act=expand]').forEach(b => {
  const ds = $('main details');
  const label = b.querySelector('span'); label.className = 'swap'; label.textContent = '';
  const words = ['모두 펼치기', '모두 접기'].map(w => { const s = document.createElement('span'); s.textContent = w; label.append(s); return s; });
  const sync = () => {
    const shut = ds.some(d => !d.open);
    words[0].setAttribute('aria-hidden', !shut); words[1].setAttribute('aria-hidden', shut);
    b.title = shut ? '접힌 내용 모두 펼치기' : '펼친 내용 모두 접기';
  };
  b.addEventListener('click', () => { const open = ds.some(d => !d.open); ds.forEach(d => { d.open = open; }); sync(); });
  ds.forEach(d => d.addEventListener('toggle', sync));
  sync();
});
let printState = [];
addEventListener('beforeprint', () => {
  printState = $('details').map(d => [d, d.open]); printState.forEach(([d]) => { d.open = true; });
  $('[role=tabpanel]').forEach(p => { p.dataset.wasHidden = p.hidden ? '1' : ''; p.hidden = false; });
});
addEventListener('afterprint', () => {
  printState.forEach(([d, o]) => { d.open = o; });
  $('[data-was-hidden]').forEach(x => { x.hidden = x.dataset.wasHidden === '1'; delete x.dataset.wasHidden; });
});
if (document.body.classList.contains('slides')) {
  const body = document.body, slides = $('.deck > .slide'), n = slides.length;
  const count = document.querySelector('.deck-ui .count'), bar = document.querySelector('.deck-ui .deck-prog span');
  const notes = document.querySelector('.notes-panel');
  const btn = act => document.querySelector('.deck-ui [data-act=' + act + ']');
  let cur = 0;
  slides.forEach((s, i) => { s.dataset.n = (i + 1) + ' / ' + n; s.setAttribute('aria-roledescription', '슬라이드'); s.setAttribute('aria-label', (i + 1) + ' / ' + n); });
  const fit = () => {
    const ui = body.classList.contains('full') ? 0 : 52;
    const w = innerWidth, h = innerHeight - ui;
    const s = Math.min(w / 960, h / 540) * (w < 700 ? 0.98 : 0.96);
    document.documentElement.style.setProperty('--s', s.toFixed(4));
  };
  const show = (i, push) => {
    cur = Math.max(0, Math.min(n - 1, i));
    slides.forEach((s, k) => { const on = k === cur; s.classList.toggle('on', on); if (body.classList.contains('overview')) s.inert = false; else s.inert = !on; });
    count.textContent = (cur + 1) + ' / ' + n;
    bar.style.width = (n > 1 ? cur / (n - 1) * 100 : 100) + '%';
    btn('prev').disabled = cur === 0; btn('next').disabled = cur === n - 1;
    const sp = slides[cur].querySelector('.speaker');
    notes.innerHTML = sp ? sp.innerHTML : '';
    const h = '#' + (cur + 1);
    if (location.hash !== h) history[push ? 'pushState' : 'replaceState'](null, '', h);
  };
  const fromHash = () => { const m = /^#(\d+)$/.exec(location.hash); if (m) return +m[1] - 1; const t = location.hash && document.getElementById(location.hash.slice(1)); const k = t ? slides.findIndex(s => s.contains(t)) : -1; return k >= 0 ? k : 0; };
  const overview = on => {
    body.classList.toggle('overview', on); btn('overview').setAttribute('aria-pressed', on);
    fit(); show(cur);
    if (on) slides[cur].scrollIntoView({ block: 'center' }); else scrollTo(0, 0);
  };
  const toggleNotes = () => { notes.hidden = !notes.hidden; btn('notes').setAttribute('aria-pressed', !notes.hidden); };
  const full = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.(); };
  btn('prev').addEventListener('click', () => show(cur - 1, true));
  btn('next').addEventListener('click', () => show(cur + 1, true));
  btn('overview').addEventListener('click', () => overview(!body.classList.contains('overview')));
  btn('notes').addEventListener('click', toggleNotes);
  btn('full').addEventListener('click', full);
  addEventListener('beforeprint', () => slides.forEach(s => { s.inert = false; }));
  addEventListener('afterprint', () => show(cur));
  btn('notes').setAttribute('aria-pressed', 'false'); btn('overview').setAttribute('aria-pressed', 'false');
  slides.forEach((s, i) => s.addEventListener('click', () => { if (body.classList.contains('overview')) { show(i, true); overview(false); } }));
  addEventListener('keydown', e => {
    if (e.altKey || e.ctrlKey || e.metaKey || document.querySelector('dialog[open]')) return;
    const t = e.target;
    if (t.closest && t.closest('input, textarea, select, [contenteditable], [role=tab], [role=button].sort')) return;
    const k = e.key;
    if (body.classList.contains('overview')) {
      if (k === 'Escape' || k === 'o' || k === 'O') { e.preventDefault(); overview(false); }
      return;
    }
    if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(k)) {
      if ((k === ' ' || k === 'Enter') && t.closest && t.closest('button, a, summary, [tabindex]:not(body)')) return;
      e.preventDefault(); show(cur + 1, true);
    } else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(k)) { e.preventDefault(); show(cur - 1, true); }
    else if (k === 'Home') { e.preventDefault(); show(0, true); }
    else if (k === 'End') { e.preventDefault(); show(n - 1, true); }
    else if (k === 'o' || k === 'O') { e.preventDefault(); overview(true); }
    else if (k === 'n' || k === 'N') { e.preventDefault(); toggleNotes(); }
    else if (k === 'f' || k === 'F') { e.preventDefault(); full(); }
  });
  let sx = null, sy = 0;
  addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') { sx = e.clientX; sy = e.clientY; } });
  addEventListener('pointerup', e => {
    if (sx === null || body.classList.contains('overview')) { sx = null; return; }
    const dx = e.clientX - sx, dy = e.clientY - sy; sx = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) show(cur + (dx < 0 ? 1 : -1), true);
  });
  let idle;
  addEventListener('pointermove', () => { body.classList.add('moving'); clearTimeout(idle); idle = setTimeout(() => body.classList.remove('moving'), 1800); });
  document.addEventListener('fullscreenchange', () => { body.classList.toggle('full', !!document.fullscreenElement); btn('full').setAttribute('aria-pressed', !!document.fullscreenElement); fit(); });
  addEventListener('resize', fit);
  addEventListener('popstate', () => show(fromHash()));
  addEventListener('hashchange', () => show(fromHash()));
  fit(); show(fromHash());
}
})();
