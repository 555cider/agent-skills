/**
 * screen-map pure model: route templating, state signatures, action classification,
 * graph queries, and rendering. No I/O, no browser — every function here is
 * exercised by tests/unit.mjs without launching Chrome.
 */

import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 2;

/**
 * Statuses a stored route may be built from, weakest last.
 *
 * `verified` was walked and proved to land where the map says. `observed` happened once,
 * in front of a recorder, and was never replayed — which is a real claim about the app and
 * a much weaker claim about reproducibility. Nothing may quietly treat the second as the
 * first: every query names which of the two it is standing on.
 */
export const VERIFIED_ONLY = new Set(['verified']);
export const VERIFIED_OR_OBSERVED = new Set(['verified', 'observed']);

/**
 * Bring a v1 map forward in memory. A map on disk predates provenance entirely, and the
 * honest reading of it is "one crawl, at the commit the run recorded" — so that is what
 * every entry gets. Refusing to load it instead would strand every map made before this
 * version behind a re-crawl nobody asked for.
 */
export function migrateMap(map) {
  if (!map || map.schema !== 1) return map;
  const commit = (map.app && map.app.commit) || null;
  const at = (map.run && (map.run.finishedAt || map.run.startedAt)) || null;
  const stamped = item => ({
    ...item,
    source: 'crawl',
    commit,
    recordedAt: at,
    lastObservedCommit: commit,
    lastObservedAt: at,
    ...(item.status === 'verified' ? { verifiedAtCommit: commit } : {}),
  });
  return {
    ...map,
    schema: 2,
    states: (map.states || []).map(stamped),
    transitions: (map.transitions || []).map(stamped),
  };
}

// ---------- route templating ----------

const DEFAULT_SEGMENT_PATTERNS = [
  '^\\d+$',                                                            // numeric id
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$', // uuid
  '^[0-9a-fA-F]{24,}$',                                                // long hex id
];

/** Glob with `*` = one segment, `**` = the rest. Anchored. */
function globToRegExp(glob) {
  let out = '^';
  const parts = String(glob).split('/');
  parts.forEach((part, index) => {
    if (index > 0) out += '/';
    if (part === '**') { out += '.*'; return; }
    out += part.split('*').map(chunk => chunk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
  });
  return new RegExp(out + '$');
}

/**
 * Collapse volatile path segments so `/items/1` and `/items/2` become one node.
 * Overrides win over segment patterns so an app can pin its own shapes.
 *
 * The query is dropped unless `routeTemplates.identityQuery` names a parameter: an app
 * whose screen states are switched by `?empty=1` or `?mock=error` renders the same
 * structure under the same path, so without the parameter in the route those states
 * collapse into the default screen and nothing can ask for them.
 */
export function routeTemplate(pathname, config = {}, search = '') {
  const raw = normalizePath(pathname);
  const rules = config.routeTemplates || {};
  return templatePath(raw, rules) + identityQuery(search, rules.identityQuery);
}

function templatePath(raw, rules) {
  for (const override of rules.overrides || []) {
    if (override && override.match && globToRegExp(override.match).test(raw)) {
      return normalizePath(override.template || raw);
    }
  }
  const patterns = (rules.segmentPatterns || DEFAULT_SEGMENT_PATTERNS).map(source => new RegExp(source));
  const templated = raw.split('/').map(segment => {
    if (!segment) return segment;
    return patterns.some(pattern => pattern.test(segment)) ? ':id' : segment;
  }).join('/');
  return normalizePath(templated);
}

/** `?b=2&a=1` with names `[a]` -> `?a=1`. Sorted, so the order a URL happens to use never splits a screen. */
function identityQuery(search, names) {
  if (!Array.isArray(names) || !names.length || !search) return '';
  const params = new URLSearchParams(String(search).replace(/^\?/, ''));
  const kept = [...new Set(names)].filter(name => params.has(name)).sort()
    .map(name => [name, params.get(name)]);
  return kept.length ? '?' + new URLSearchParams(kept).toString() : '';
}

/**
 * A route as a caller types it (`--to '/cart?ref=mail'`) in the form the map stores it:
 * path normalized, and only the parameters the crawl kept (`app.identityQuery`), sorted,
 * first value each — the same rule `routeTemplate` applied. A map without identity
 * parameters drops the query, as lookups always did.
 */
export function canonicalRoute(route, names = []) {
  const raw = String(route ?? '/');
  const cut = raw.search(/[?#]/);
  if (cut < 0) return normalizePath(raw);
  const query = raw[cut] === '?' ? raw.slice(cut).split('#')[0] : '';
  return normalizePath(raw.slice(0, cut)) + identityQuery(query, names);
}

export function normalizePath(pathname) {
  let value = String(pathname || '/');
  const cut = value.search(/[?#]/);
  if (cut >= 0) value = value.slice(0, cut);
  try { value = decodeURI(value); } catch { /* keep raw when undecodable */ }
  if (!value.startsWith('/')) value = '/' + value;
  value = value.replace(/\/{2,}/g, '/');
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value || '/';
}

/**
 * The navigation target for an auth step. `normalizePath` answers "are these the same
 * screen", so it drops the query; an auth recipe asks the opposite question and needs
 * the query it was given — `?openLogin=true`, `?next=/somewhere`, an SSO `?code=`.
 * Normalizing a navigation target sends the browser somewhere else and reports nothing;
 * the run then dies several steps later at a selector that was never going to be on the
 * page it actually landed on.
 */
export function authTarget(path) {
  const raw = String(path ?? '/');
  const cut = raw.search(/[?#]/);
  return cut < 0 ? normalizePath(raw) : normalizePath(raw.slice(0, cut)) + raw.slice(cut);
}

/**
 * Identity of a replay attempt: which entrypoint, walked through which transitions. Two
 * attempts sharing a key are the same walk and reach the same verdict, so a failure can
 * be remembered against it. A map that has since grown a different route to the screen
 * produces a different key, and is therefore tried again.
 */
export function replayPathKey(resolved) {
  return String(resolved.origin) + '>' + (resolved.path || []).map(transition => transition.id).join('>');
}

/**
 * Whether a request is evidence that a render is still pending.
 *
 * Playwright's `networkidle` counts every resource type except favicons and EventSource,
 * and its own documentation calls the option DISCOURAGED — "rely on web assertions to
 * assess readiness instead". Both halves of that are worth taking seriously. Against a
 * dev server the strict rule never fires at all: Vite ships the app as hundreds of
 * unbundled modules, and a page long since drawn keeps streaming them, so every wait runs
 * to its timeout and returns the same screen it had a moment after loading.
 *
 * So this counts only what can carry new content into the page, and leans on the
 * fingerprint-stability half of `settle` — the assertion Playwright points to, which
 * plain networkidle does not have — to catch a screen that has not finished drawing.
 * EventSource is excluded for Playwright's reason and not a different one: an open stream
 * never ends, so counting it means never settling.
 */
const SETTLE_RELEVANT = new Set(['XHR', 'Fetch', 'Document']);

export function countsTowardSettle(resourceType) {
  // An absent type is counted: waiting too long is recoverable, while settling early
  // writes a half-drawn screen into the map as though it were a screen.
  if (!resourceType) return true;
  return SETTLE_RELEVANT.has(resourceType);
}

/**
 * `.gitignore` text that names `entry`, or null when `existing` already does. The user's
 * lines and line endings stay as they are; the entry is added at the end.
 */
export function gitignoreWith(existing, entry) {
  if (existing == null) return entry + '\n';
  const lines = existing.split(/\r?\n/).map(line => line.trim());
  if (lines.includes(entry) || lines.includes('/' + entry)) return null;
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const head = existing === '' || /\n$/.test(existing) ? existing : existing + eol;
  return head + entry + eol;
}

/**
 * The storage-seed script for a page, or null when there is nothing to seed. Values go
 * in with `setItem`, so the app sees exactly what a previous session would have left.
 * Never put a credential here — a seed suppresses first-run UI, and `auth.steps` is the
 * only thing that should be handling secrets.
 */
export function storageSeedSource(seed) {
  if (!seed) return null;
  const local = Object.entries(seed.localStorage || {}).map(([key, value]) => [key, String(value)]);
  const session = Object.entries(seed.sessionStorage || {}).map(([key, value]) => [key, String(value)]);
  if (!local.length && !session.length) return null;
  return '(()=>{try{'
    + `for(const [k,v] of ${JSON.stringify(local)}) localStorage.setItem(k,v);`
    + `for(const [k,v] of ${JSON.stringify(session)}) sessionStorage.setItem(k,v);`
    + '}catch(e){/* opaque origin — nothing to seed */}})()';
}

// ---------- state signature ----------

function stableStringify(value) {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map(key => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * Structure only — landmarks, form identities, input field names, the open dialog,
 * and the active tab. Everything that varies with *data* is excluded, headings
 * above all: on a detail screen the h1 is the entity's title, so hashing it turns
 * one screen into one node per record. Headings are still carried in the
 * observation for the state's title and evidence; they just do not decide identity.
 *
 * `chrome` is the set of icon-only controls in the banner and navigation landmarks —
 * `뒤로`, `그룹 메뉴`, `설정`. An app that never changes its URL draws a list screen and
 * the next list screen down with identical landmarks and fields, and only the header's
 * verbs tell them apart. Text-bearing controls stay out: a header button reading
 * `Project X ▾` names a record. The key is omitted when empty so a map of an app without
 * such controls keeps the signatures it already had.
 */
export function fingerprintSignature(fingerprint = {}, config = {}) {
  const canonical = {
    landmarks: [...(fingerprint.landmarks || [])].sort(),
    forms: [...(fingerprint.forms || [])].sort(),
    fields: [...(fingerprint.fields || [])].sort(),
    tabs: [...(fingerprint.tabs || [])].sort(),
    overlay: fingerprint.overlay ? { role: fingerprint.overlay.role, name: fingerprint.overlay.name } : null,
  };
  if (signsChrome(config) && fingerprint.chrome && fingerprint.chrome.length) {
    canonical.chrome = [...fingerprint.chrome].sort();
  }
  return 'h:' + createHash('sha1').update(stableStringify(canonical)).digest('hex').slice(0, 12);
}

/**
 * `signature.chrome: true` in the config. Off by default: most apps have an icon-only
 * control in a header (menu, search, profile), so hashing chrome unasked would change the
 * signature of nearly every existing map and orphan its recordings. An app whose URL never
 * moves needs it, and building.md says so.
 */
export function signsChrome(config = {}) {
  return !!(config && config.signature && config.signature.chrome === true);
}

export function stateKey(route, signature) { return route + '\u0000' + signature; }

export function stateKind(fingerprint = {}) { return fingerprint.overlay ? 'overlay' : 'page'; }

/** Prefer a real heading, fall back to the document title, then the route. */
export function stateTitle(observation = {}) {
  const overlay = observation.fingerprint && observation.fingerprint.overlay;
  // An unlabelled overlay is better described by what it is than by the page title
  // showing through behind it.
  if (overlay) return overlay.name || overlay.role;
  const headings = (observation.fingerprint && observation.fingerprint.headings) || [];
  if (headings.length) return headings[0];
  if (observation.title) return String(observation.title).trim();
  return observation.route || '/';
}

// ---------- action classification ----------

export const DEFAULT_DESTRUCTIVE_PATTERNS = [
  '삭제', '제거', '지우기', '비우기', '폐기', '탈퇴', '초기화',
  '발송', '보내기', '전송', '제출하고 보내',
  '결제', '구매', '주문하기', '환불', '입금', '출금', '송금',
  '승인', '반려', '거절', '차단', '정지', '해지', '취소하기',
  '배포', '게시',
  // Logging out destroys the crawl's own session, which makes everything after it
  // a lie. Treat it as destructive even though it loses no user data.
  '로그아웃', '로그 아웃', '세션 종료',
  'logout', 'log out', 'sign out', 'signout',
  'delete', 'remove', 'destroy', 'purge', 'drop', 'erase', 'wipe',
  'send', 'dispatch', 'publish', 'deploy', 'release',
  'pay', 'purchase', 'checkout', 'refund', 'charge', 'withdraw', 'transfer',
  'approve', 'reject', 'ban', 'suspend', 'terminate', 'deactivate', 'unsubscribe',
];

export const DEFAULT_SAFE_PATTERNS = [
  '닫기', '취소', '뒤로', '이전', '다음', '더보기', '접기', '펼치기',
  '필터', '검색', '정렬', '보기', '상세', '목록', '홈', '새로고침', '전체',
  '메뉴', '탭', '선택',
  'close', 'cancel', 'back', 'previous', 'next', 'more', 'less',
  'expand', 'collapse', 'filter', 'search', 'sort', 'view', 'details', 'detail',
  'list', 'home', 'refresh', 'reload', 'all', 'open menu', 'menu', 'skip',
];

/**
 * A name whose head noun is a viewing word names a *screen*, not the verb inside it.
 * Korean puts that head last, so `승인 대기 목록` is a list of things awaiting
 * approval and `전송 내역` is a log of sends — both were classified `destructive` by
 * the verbs they contain, which meant a crawl never followed them and the map never
 * learned the screens behind them.
 *
 * This only ever *suppresses* a destructive match; it never promotes anything. The
 * action is then judged by the remaining rules, so a bare button still lands on
 * `mutating` rather than `safe`.
 */
export const DEFAULT_VIEW_NOUNS = [
  '목록', '리스트', '이력', '내역', '현황', '조회', '통계', '요약', '상세', '정보', '보기', '화면', '페이지',
  'list', 'history', 'log', 'report', 'summary', 'details', 'detail', 'info', 'status', 'page', 'view',
];

/**
 * Hangul has no word boundary, so `\b` does nothing to it: `/\b게시\b/` still matches
 * `게시판`. What bounds a Korean verb stem is the set of endings that may legally
 * follow it — `게시하기` is the verb, `게시판` is a different noun that happens to
 * start with the same two syllables. Anything else in Hangul directly after the stem
 * means this is not that verb.
 */
const KO_VERB_TAIL = '(?:하기|하다|하는|하며|하고|하여|해서|해요|합니다|됩니다|했[가-힣]*|하겠[가-힣]*'
  + '|하시[가-힣]*|되었[가-힣]*|한|할|함|해|됨|된|되기)?';

/**
 * English destructive verbs match their inflections too: failing closed on `Deletes`
 * costs one unexplored edge, missing it costs data. The safe lexicon deliberately
 * does *not* inflect — every extra thing it matches is an extra thing that gets
 * clicked without --allow-mutating.
 */
const EN_INFLECTION = '(?:s|es|d|ed|ing)?';

const HANGUL = /[가-힣]/;
const patternCache = new Map();

function escapeRegExp(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function boundedPattern(pattern, inflect) {
  const cacheKey = (inflect ? 'i:' : 'x:') + pattern;
  const cached = patternCache.get(cacheKey);
  if (cached) return cached;
  const source = escapeRegExp(String(pattern));
  const built = HANGUL.test(pattern)
    ? new RegExp(source + KO_VERB_TAIL + '(?![가-힣])')
    : new RegExp('\\b' + source + (inflect ? EN_INFLECTION : '') + '\\b', 'i');
  patternCache.set(cacheKey, built);
  return built;
}

/**
 * Substring matching was the original implementation, and it was wrong in both
 * directions at once. `Install` contained `all` and came back **safe** — executed
 * during an ordinary crawl, which is precisely what the policy promises never
 * happens. `게시판` contained `게시` and came back **destructive**, so a bulletin
 * board was never opened.
 */
function matchesAny(name, patterns, inflect = false) {
  const haystack = String(name || '');
  if (!haystack) return false;
  return patterns.some(pattern => boundedPattern(pattern, inflect).test(haystack));
}

function looksLikeAView(name, nouns) {
  const trimmed = String(name || '').trim().toLowerCase();
  if (!trimmed) return false;
  return nouns.some(noun => {
    const lower = String(noun).toLowerCase();
    return HANGUL.test(noun)
      ? trimmed.endsWith(lower)
      : new RegExp('\\b' + escapeRegExp(lower) + 's?$').test(trimmed);
  });
}

/**
 * The guarantee is one-directional: an action runs by default only when it is
 * *positively recognized* as safe. Everything unrecognized falls to
 * `unknownActionClass` (default `mutating`), which needs --allow-mutating. An
 * exact user-authored allow entry reclassifies a heuristic false positive;
 * anything that remains destructive is never executed.
 */
export function classifyAction(action = {}, policy = {}) {
  const destructive = policy.destructivePatterns || DEFAULT_DESTRUCTIVE_PATTERNS;
  const safe = policy.safePatterns || DEFAULT_SAFE_PATTERNS;
  const viewNouns = policy.viewNouns || DEFAULT_VIEW_NOUNS;
  const unknownClass = policy.unknownActionClass === 'destructive' ? 'destructive' : 'mutating';

  if ((policy.deny || []).includes(action.key)) {
    return { class: 'destructive', classifiedBy: 'config-deny', reason: 'listed in actionPolicy.deny' };
  }
  if ((policy.allow || []).includes(action.key)) {
    return { class: 'safe', classifiedBy: 'config-allow', reason: 'listed in actionPolicy.allow' };
  }
  if (action.download) {
    return { class: 'destructive', classifiedBy: 'download', reason: 'download link' };
  }
  // The browser's own back button. Only a recording ever produces one — the crawl's
  // `goBack` is recovery and not app behaviour — and going back does not press anything,
  // so this is safe by construction rather than by recognition. It stays under
  // `actionPolicy.deny`, which is checked above.
  if (action.kind === 'history') {
    return { class: 'safe', classifiedBy: 'browser-history', reason: 'browser history traversal' };
  }
  // A same-origin link whose name reads destructive stays refused: `GET /delete?id=1`
  // exists, and the markup cannot tell it apart from a navigation. The reason says it
  // was a link so a human reviewing map.md can see the one case worth an
  // `actionPolicy.allow` entry.
  if (matchesAny(action.name, destructive, true) && !looksLikeAView(action.name, viewNouns)) {
    return {
      class: 'destructive',
      classifiedBy: 'lexicon',
      reason: action.kind === 'link' && action.href && !action.external
        ? 'name matches destructive lexicon (same-origin link: a GET that deletes cannot be told apart from a navigation)'
        : 'name matches destructive lexicon',
    };
  }
  // Off-origin links are harmless to *record* but are never followed, so classifying
  // them as safe keeps the map honest without widening the crawl.
  if (action.kind === 'link' && action.external) {
    return { class: 'safe', classifiedBy: 'external-link', reason: 'external origin, not followed' };
  }
  if (action.kind === 'link' && action.href && !action.external) {
    return { class: 'safe', classifiedBy: 'same-origin-link', reason: 'same-origin navigation' };
  }
  if (action.kind === 'submit' || action.formMutating) {
    return { class: 'mutating', classifiedBy: 'form-submit', reason: 'submits a non-GET form' };
  }
  // Single-page apps navigate with buttons as often as with links. A control inside
  // a navigation landmark is a structural signal, not a guess about its wording —
  // and it is checked after the destructive lexicon, so a logout button in a nav
  // is still refused.
  if (action.inNav) {
    return { class: 'safe', classifiedBy: 'navigation-landmark', reason: 'control inside a navigation landmark' };
  }
  if (matchesAny(action.name, safe)) {
    return { class: 'safe', classifiedBy: 'lexicon', reason: 'name matches safe lexicon' };
  }
  if (action.role === 'tab') {
    return { class: 'safe', classifiedBy: 'role', reason: 'tab switch' };
  }
  return { class: unknownClass, classifiedBy: 'default', reason: 'not positively recognized as safe' };
}

// ---------- registry ----------

/**
 * The one place a screen or an action becomes a map entry.
 *
 * There is now more than one way to build a map — a crawl walks the app, a recording
 * watches somebody else walk it — and the two must agree on identity down to the byte.
 * A recorder that computed a route template or a signature even slightly differently
 * would file the screen the crawl already knows as a second node, and the graph would
 * quietly stop connecting.
 *
 * Identity and classification only. Sampling, budgets, the queue and the mutating gate
 * are *crawl policy* and deliberately stay with the crawl: a recorder that inherited the
 * crawl's frontier queue would be walking edges nobody asked it to walk.
 *
 * `seed` adopts an existing map — its arrays are extended in place and its id counters
 * continue — which is how a recording adds to what a crawl already found.
 */
function nextIdFrom(items, prefix) {
  let highest = -1;
  const shape = new RegExp('^' + prefix + '(\\d+)$');
  for (const item of items) {
    const match = shape.exec(String((item && item.id) || ''));
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  let next = highest + 1;
  return () => prefix + (next++);
}

export function createRegistry({ config = {}, seed = null, stamp = {} } = {}) {
  const states = (seed && seed.states) || [];
  const transitions = (seed && seed.transitions) || [];
  const entrypoints = (seed && seed.entrypoints) || [];

  const source = stamp.source || 'crawl';
  const commit = stamp.commit === undefined ? null : stamp.commit;
  const now = stamp.now || (() => new Date().toISOString());

  /**
   * Three times, three different questions: when this was first seen, when it was last
   * seen, when it was last proved. Collapsing them loses the one that matters — an entry
   * re-observed today under a recording would otherwise keep answering with the commit of
   * a crawl three weeks ago, and freshness built on that reads the wrong age.
   */
  const firstStamp = () => {
    const at = now();
    return { source, commit, recordedAt: at, lastObservedCommit: commit, lastObservedAt: at };
  };
  const restamp = item => {
    item.lastObservedCommit = commit;
    item.lastObservedAt = now();
    return item;
  };

  const byKey = new Map(states.map(state => [stateKey(state.route, state.signature), state]));
  const transitionKey = (fromId, actionKey) => JSON.stringify([fromId, actionKey]);
  const byTransitionKey = new Map(
    transitions.map(transition => [transitionKey(transition.from, transition.action && transition.action.key), transition]));

  const nextStateId = nextIdFrom(states, 's');
  const nextTransitionId = nextIdFrom(transitions, 't');

  function upsertState(observation) {
    const route = routeTemplate(observation.pathname, config, observation.search);
    const signature = fingerprintSignature(observation.fingerprint, config);
    const key = stateKey(route, signature);
    const existing = byKey.get(key);
    if (existing) return { state: restamp(existing), isNew: false };
    const state = {
      id: nextStateId(),
      ...firstStamp(),
      route, signature,
      kind: stateKind(observation.fingerprint),
      title: stateTitle({ ...observation, route }),
      // On a templated route the heading belongs to one record, not to the screen.
      titleIsSample: route.includes(':'),
      evidence: {
        urlSample: observation.pathname + (observation.search || ''),
        headings: observation.fingerprint.headings || [],
        landmarks: observation.fingerprint.landmarks || [],
        forms: observation.fingerprint.forms || [],
        fields: observation.fingerprint.fields || [],
        chrome: observation.fingerprint.chrome || [],
        overlay: observation.fingerprint.overlay || null,
      },
    };
    states.push(state);
    byKey.set(key, state);
    return { state, isNew: true };
  }

  /**
   * `verdict` comes back with the transition because the caller needs the *reason*, which
   * the stored record does not keep — only `classifiedBy`. The crawl writes that reason
   * into `blockedReason`, and reconstructing it at the call site would mean classifying
   * twice with two chances to disagree.
   */
  function upsertTransition(fromState, action) {
    const identity = transitionKey(fromState.id, action.key);
    const existing = byTransitionKey.get(identity);
    const verdict = classifyAction(action, config.actionPolicy);
    if (existing) return { transition: restamp(existing), isNew: false, verdict };
    const transition = {
      id: nextTransitionId(),
      ...firstStamp(),
      from: fromState.id,
      to: null,
      action: {
        kind: action.kind, role: action.role, name: action.name,
        href: action.href || null, hrefRaw: action.hrefRaw || null, external: !!action.external,
        cssFallback: action.cssFallback, key: action.key,
        ambiguous: !!action.ambiguous,
        fallbackUsed: false,
        // Harvested for classification (a logout in a nav is still a logout) and kept
        // because it is also half of what makes a control global rather than content.
        inNav: !!action.inNav,
      },
      class: verdict.class,
      classifiedBy: verdict.classifiedBy,
      status: 'unexplored',
      blockedReason: null,
      lastVerifiedAt: null,
      verifiedAtCommit: null,
      // Set only by a replay that tried this edge and could not reproduce it. An edge
      // carrying it is never handed back as a route again — see `shortestSafePath`.
      replayFailed: false,
    };
    transitions.push(transition);
    byTransitionKey.set(identity, transition);
    return { transition, isNew: true, verdict };
  }

  return {
    states, transitions, entrypoints,
    upsertState, upsertTransition, observeTarget,
    live: () => ({ states, transitions, entrypoints }),
    byId: id => states.find(state => state.id === id) || null,
    keyOf: observation =>
      stateKey(routeTemplate(observation.pathname, config, observation.search), fingerprintSignature(observation.fingerprint, config)),
  };
}

/**
 * Where an edge learns its destination. `to` is one field and a control is not always one
 * destination — a button that lands somewhere else the second time is still the same
 * control, so splitting it into two edges would hide the one fact worth keeping. The
 * disagreement is recorded on the edge instead, and routing stops treating it as proved.
 * Same shape as `replayFailed`: positive evidence that a step is not dependable.
 *
 * The newer observation becomes `to` — it is what a caller replaying now is most likely to
 * meet — and the one it displaced moves into `toAlternatives` rather than vanishing.
 *
 * With one exception, and it is the important one: **a watched observation never displaces
 * a proved one.** A recording that sees this control land somewhere else is real evidence
 * that it wobbles, and it is recorded as that; but letting it take `to` would delete the
 * crawl's proved destination from the graph, and a route to that screen would stop
 * existing on the strength of one thing somebody saw once. Recordings raise what is known
 * and never lower it — the same rule that keeps them from touching `status`.
 */
export function observeTarget(transition, stateId, { proved = false } = {}) {
  if (!stateId || transition.to === stateId) return transition;
  if (!transition.to) { transition.to = stateId; return transition; }
  const alternatives = transition.toAlternatives || (transition.toAlternatives = []);
  for (const id of [transition.to, stateId]) if (!alternatives.includes(id)) alternatives.push(id);
  transition.nondeterministic = true;
  if (proved || transition.status !== 'verified') transition.to = stateId;
  return transition;
}

/**
 * What a re-crawl keeps from the map it replaces. A crawl rebuilds the graph from what it
 * walks, so without this every edge a recording contributed — the screens behind a login
 * or a form submit the crawl refuses to press — vanished on the next crawl, along with
 * the `recordings` history that said they had ever been watched.
 *
 * Carried: every `observed` edge and every recording-found entry, plus the screens those
 * edges touch. Screens are matched by identity (route + signature), never by id, because
 * the crawl numbers its own states from zero. Where the crawl has an edge of its own for
 * the same control, the crawl's view stands and the recording only adds what it saw, by
 * the rule `record` itself follows: an edge the crawl did not prove becomes `observed`,
 * and one it proved keeps its proof — a different landing marks it nondeterministic. A
 * recorded control on a screen the crawl walked, observed or not, is dropped when the
 * crawl's list lacks it: the crawl has just listed that screen's controls, and one
 * missing from its list is gone. Back navigation is the exception.
 *
 * Pure: returns `{ map, carried }` with new arrays and copies of any edge it changes, so
 * it is safe to call on every checkpoint of a crawl that is still running.
 */
export function carryRecorded(map, previous) {
  if (!previous) return { map, carried: 0 };
  const carriedEdges = (previous.transitions || [])
    .filter(transition => transition.status === 'observed' || transition.source === 'record');
  const needed = new Set((previous.states || [])
    .filter(state => state.source === 'record').map(state => state.id));
  for (const transition of carriedEdges) {
    if (transition.status !== 'observed' && !needed.has(transition.from)) continue;
    needed.add(transition.from);
    if (transition.to) needed.add(transition.to);
    for (const id of transition.toAlternatives || []) needed.add(id);
  }

  const states = [...map.states];
  const idByKey = new Map(states.map(state => [stateKey(state.route, state.signature), state.id]));
  const crawled = new Set(states.map(state => state.id));
  const nextStateId = nextIdFrom(states, 's');
  const remap = new Map();
  for (const state of previous.states || []) {
    if (!needed.has(state.id)) continue;
    const key = stateKey(state.route, state.signature);
    if (!idByKey.has(key)) {
      const copy = { ...state, id: nextStateId() };
      states.push(copy);
      idByKey.set(key, copy.id);
    }
    remap.set(state.id, idByKey.get(key));
  }

  const transitions = [...map.transitions];
  const transitionKey = (from, key) => JSON.stringify([from, key]);
  const position = new Map(transitions.map((transition, index) =>
    [transitionKey(transition.from, transition.action && transition.action.key), index]));
  const nextTransitionId = nextIdFrom(transitions, 't');
  let carried = 0;
  for (const recorded of carriedEdges) {
    const from = remap.get(recorded.from);
    if (!from) continue;
    const to = recorded.to ? remap.get(recorded.to) || null : null;
    const alternatives = (recorded.toAlternatives || []).map(id => remap.get(id)).filter(Boolean);
    const key = transitionKey(from, recorded.action && recorded.action.key);
    if (position.has(key)) {
      if (recorded.status !== 'observed') continue;
      const index = position.get(key);
      const edge = { ...transitions[index] };
      if (edge.toAlternatives) edge.toAlternatives = [...edge.toAlternatives];
      if (edge.status !== 'verified') { edge.status = 'observed'; edge.blockedReason = null; }
      for (const id of [...alternatives.filter(id => id !== to), to]) observeTarget(edge, id);
      edge.lastObservedAt = recorded.lastObservedAt || edge.lastObservedAt;
      transitions[index] = edge;
      carried += 1;
      continue;
    }
    // The crawl just listed this screen's controls and this one is not among them, so
    // the app no longer has it. Back navigation is exempt: a crawl never lists the
    // browser's own back button.
    if (crawled.has(from) && !(recorded.action && recorded.action.kind === 'history')) continue;
    const edge = { ...recorded, id: nextTransitionId(), from, to };
    if (recorded.toAlternatives) edge.toAlternatives = alternatives;
    position.set(key, transitions.length);
    transitions.push(edge);
    carried += 1;
  }

  // A screen a recording reached by URL is somewhere a route can start; the crawl's
  // entrypoints come from config and would not know about it.
  const entrypoints = [...map.entrypoints];
  for (const id of previous.entrypoints || []) {
    const state = (previous.states || []).find(entry => entry.id === id);
    const mapped = remap.get(id);
    if (state && state.source === 'record' && mapped && !entrypoints.includes(mapped)) entrypoints.push(mapped);
  }

  return {
    map: {
      ...map, states, transitions, entrypoints,
      ...(previous.recordings && previous.recordings.length ? { recordings: previous.recordings } : {}),
    },
    carried,
  };
}

/**
 * The one meaning of "not executed", for every count and list that shows it. It excludes
 * `observed`: those edges *were* executed, just not by this tool, and filing them under
 * "never pressed" would understate what is known about the app by exactly the amount a
 * recording contributed.
 */
export const NOT_EXECUTED = new Set(['unexplored', 'sampled', 'blocked', 'failed']);

export const isNotExecuted = transition => NOT_EXECUTED.has(transition && transition.status);

export function statusCounts(transitions = []) {
  const counts = { verified: 0, observed: 0, unexplored: 0, sampled: 0, blocked: 0, failed: 0 };
  for (const transition of transitions) {
    if (counts[transition.status] === undefined) continue;
    counts[transition.status] += 1;
  }
  counts.notExecuted = [...NOT_EXECUTED].reduce((sum, status) => sum + counts[status], 0);
  return counts;
}

/** No landmark, no heading, no action: a render caught mid-flight, or an app that never drew. */
export function isEmptyObservation(observation) {
  const fingerprint = (observation && observation.fingerprint) || {};
  return !(fingerprint.landmarks || []).length && !(fingerprint.headings || []).length
    && !((observation && observation.actions) || []).length;
}

/** Why an entrypoint cannot start a crawl, or null. `status` is the document's HTTP status. */
export function entrypointProblem(status, observation) {
  if (typeof status === 'number' && status >= 400) return `answered HTTP ${status}`;
  if (isEmptyObservation(observation)) return 'rendered an empty screen (no landmark, heading or action)';
  return null;
}

// ---------- graph queries ----------

export function statesByRoute(map, route) {
  const wanted = canonicalRoute(route, (map.app && map.app.identityQuery) || []);
  return (map.states || []).filter(state => state.route === wanted);
}

export function stateById(map, id) {
  return (map.states || []).find(state => state.id === id) || null;
}

export function transitionsFrom(map, stateId) {
  return (map.transitions || []).filter(transition => transition.from === stateId);
}

/**
 * `actionPolicy.replayMutating` in the config the map was crawled with. An app whose
 * navigation is all plain buttons — no links, no URL change — has nothing the policy can
 * prove safe, so every screen past the first is reached through a `mutating` edge and a
 * safe-only search finds none of them. For a disposable environment whose state does not
 * survive a reload (an in-memory mock, a seeded throwaway backend) the user can let
 * proved mutating edges be replayed. Destructive edges are never executed, so they are
 * never verified and never on a path either way.
 *
 * Read from the map, not from a flag, so a map carries the decision it was built under:
 * a route handed out later has to be replayable on the same terms.
 */
export function replaysMutating(map) {
  return !!(map && map.run && map.run.replayMutating === true);
}

/** `safe`, or — under replayMutating — a `mutating` edge the crawl walked and proved. */
function replayableClass(transition, replayMutating) {
  if (transition.class === 'safe') return true;
  return replayMutating && transition.class === 'mutating' && transition.status === 'verified';
}

/**
 * Replay paths are safe-only by design: a path containing a mutating step is not
 * reproducible, and a route the map hands out must be walkable again. The one exception
 * is a map crawled under `actionPolicy.replayMutating` — see `replaysMutating`.
 *
 * `statuses` defaults to `verified` alone, so the ordinary answer is still built only
 * from edges that were walked and proved. A caller that explicitly asks for `observed`
 * too is taking a weaker route knowingly, and is expected to say so to its own reader.
 *
 * An edge whose replay was tried and failed is excluded from both — it is the one case
 * where the map has positive evidence that the step does not work, and handing it back
 * would be worse than having no route at all.
 */
export function shortestSafePath(
  map, fromStateId, toStateId,
  // `proofOnly` is the caller saying it wants a path it can promise, not merely one that
  // has been walked: an edge seen to land on two different screens was walked and proved
  // once each time, and is still not something to hand back as *the* way there.
  // `replayMutating` admits a `mutating` edge only once the crawl itself proved it
  // (`verified`) — never a destructive one, never one a recording merely watched.
  { safeOnly = true, replayMutating = replaysMutating(map), statuses = VERIFIED_ONLY, proofOnly = false } = {},
) {
  if (fromStateId === toStateId) return [];
  const outgoing = new Map();
  for (const transition of map.transitions || []) {
    if (!statuses.has(transition.status) || !transition.to) continue;
    if (transition.replayFailed) continue;
    if (proofOnly && transition.nondeterministic) continue;
    if (safeOnly && !replayableClass(transition, replayMutating)) continue;
    if (!outgoing.has(transition.from)) outgoing.set(transition.from, []);
    outgoing.get(transition.from).push(transition);
  }
  const previous = new Map([[fromStateId, null]]);
  const queue = [fromStateId];
  while (queue.length) {
    const current = queue.shift();
    for (const transition of outgoing.get(current) || []) {
      if (previous.has(transition.to)) continue;
      previous.set(transition.to, transition);
      if (transition.to === toStateId) {
        const path = [];
        let cursor = transition;
        while (cursor) { path.unshift(cursor); cursor = previous.get(cursor.from); }
        return path;
      }
      queue.push(transition.to);
    }
  }
  return null;
}

/** Shortest safe path from any entrypoint, preferring the shortest overall. */
export function pathFromEntrypoints(map, toStateId, fromStateId = null, options = {}) {
  const origins = fromStateId ? [fromStateId] : (map.entrypoints || []);
  let best = null;
  let bestOrigin = null;
  for (const origin of origins) {
    const path = shortestSafePath(map, origin, toStateId, options);
    if (path && (best === null || path.length < best.length)) { best = path; bestOrigin = origin; }
  }
  return best === null ? null : { origin: bestOrigin, path: best };
}

/**
 * Which screens can be reached, and which can be got back from. Two breadth-first passes
 * over the same edge set — one forward from the entrypoints, one along reversed edges —
 * answer both, and it is the pair that makes a one-way screen visible. A screen an agent
 * can reach and then cannot leave by any safe recorded click is a trap, and discovering
 * that after arriving is too late to be useful.
 *
 * Deliberately generous about evidence: `observed` counts. The question is whether a way
 * back exists at all, and warning about a screen somebody has demonstrably walked out of
 * would be a false alarm.
 *
 * Never stored in `map.json`. It is derived, and a derived field on disk is one more
 * thing that can quietly disagree with the graph it came from.
 */
export function reachability(map, { safeOnly = true, replayMutating = replaysMutating(map), statuses = VERIFIED_OR_OBSERVED } = {}) {
  const edges = (map.transitions || []).filter(transition =>
    statuses.has(transition.status) && transition.to && !transition.replayFailed
    && !(safeOnly && !replayableClass(transition, replayMutating)));

  const spread = reverse => {
    const next = new Map();
    for (const transition of edges) {
      const from = reverse ? transition.to : transition.from;
      const to = reverse ? transition.from : transition.to;
      if (!next.has(from)) next.set(from, []);
      next.get(from).push(to);
    }
    const seen = new Set(map.entrypoints || []);
    const queue = [...seen];
    while (queue.length) {
      for (const to of next.get(queue.shift()) || []) {
        if (seen.has(to)) continue;
        seen.add(to);
        queue.push(to);
      }
    }
    return seen;
  };

  const canReach = spread(false);
  const canReturn = spread(true);
  const entrypoints = new Set(map.entrypoints || []);
  const oneWay = [];
  const isolated = [];
  for (const state of map.states || []) {
    if (entrypoints.has(state.id)) continue;
    if (!canReach.has(state.id)) isolated.push(state.id);
    else if (!canReturn.has(state.id)) oneWay.push(state.id);
  }
  return { canReach, canReturn, oneWay, isolated };
}

/**
 * Why there was no route. "No safe path" is true of a screen nobody ever reached and of
 * one reached through a wizard's Save button, and the reader's next move is different:
 * the first needs a wider crawl, the second needs to accept a one-shot path. Refusing to
 * hand back a non-reproducible route is right; refusing to say it exists is not.
 */
export function mutatingDetour(map, toStateId, fromStateId = null) {
  // A recorded mutating step is exactly this payload's subject: somebody already walked
  // it by hand, which is the only way it was ever going to be walked.
  const resolved = pathFromEntrypoints(map, toStateId, fromStateId,
    { safeOnly: false, statuses: VERIFIED_OR_OBSERVED });
  if (!resolved) return null;
  const steps = resolved.path.filter(transition => transition.class !== 'safe');
  if (!steps.length) return null;
  return {
    length: resolved.path.length,
    via: steps.map(transition => ({
      from: stateById(map, transition.from)?.route || transition.from,
      action: transition.action?.name || transition.action?.key || '?',
      class: transition.class,
    })),
  };
}

// ---------- rendering ----------

/** Same rule as `identityName` in harvest.js: a token made only of digits and separators. */
const NUMERIC_TOKEN = /^[\d.,()[\]{}+\-–—/·:]*\d[\d.,()[\]{}+\-–—/·:]*$/;

/**
 * The name a locator matches, as the action key sees it. A name holding a count or a
 * time (`메일함 12`, `오후 9:18`) is matched with those tokens optional, or the snippet
 * stops finding the control the moment the badge moves or hides at zero — the same reason
 * the key drops them. A free token must still hold a digit, so `메일함 12` never also
 * matches `메일함 전체`. Gaps are `\s*`: Playwright joins an inline child's label to the
 * text around it without a space, where harvest.js pads it. The start is anchored; the end
 * only when the stored name is whole, since harvest.js cuts names at 80 characters.
 */
const HARVEST_NAME_LIMIT = 80;
function nameMatcher(name, quoted) {
  const tokens = name.split(/\s+/).filter(Boolean);
  if (!tokens.some(token => NUMERIC_TOKEN.test(token)) || tokens.every(token => NUMERIC_TOKEN.test(token))) {
    return quoted(name);
  }
  const source = tokens
    .map(token => (NUMERIC_TOKEN.test(token)
      ? '(?:\\s*\\S*\\d\\S*)?'
      : '\\s*' + token.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')))
    .join('');
  return `/^${source}${name.length < HARVEST_NAME_LIMIT ? '\\s*$' : ''}/`;
}

/**
 * Overlay roles a locator can be scoped to. The crawl harvests an open overlay's subtree
 * alone, so a name it saw once may still appear twice on the page — the chip behind a
 * "show all" sheet and the same chip inside it — and an unscoped `getByRole` then fails
 * Playwright's strict mode on a step the crawl walked without trouble.
 */
const SCOPABLE_OVERLAY_ROLES = new Set(['dialog', 'alertdialog', 'menu', 'listbox', 'menubar']);

/** A CSS string literal, serialized the way CSSOM does: `\n` in CSS is the letter n, not a newline. */
export function cssString(value) {
  return '"' + String(value).replace(/[\0-\x1f\x7f"\\]/g, char => {
    if (char === '\0') return '\uFFFD';
    if (char === '"' || char === '\\') return '\\' + char;
    return '\\' + char.charCodeAt(0).toString(16) + ' ';
  }) + '"';
}

export function playwrightExpr(action = {}, { within = null } = {}) {
  const name = action.name ? String(action.name) : '';
  const quoted = text => "'" + text.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  const root = within && SCOPABLE_OVERLAY_ROLES.has(within) ? `page.getByRole(${quoted(within)})` : 'page';
  if (action.ambiguous && action.cssFallback) {
    return `${root}.locator(${quoted(action.cssFallback)})`;
  }
  if (name && action.role) {
    const semantic = `${root}.getByRole(${quoted(action.role)}, { name: ${nameMatcher(name, quoted)} })`;
    if (action.kind === 'link' && action.hrefRaw) {
      const hrefSelector = `a[href=${cssString(action.hrefRaw)}]`;
      return `${semantic}.and(page.locator(${quoted(hrefSelector)}))`;
    }
    return semantic;
  }
  if (action.cssFallback) return `${root}.locator(${quoted(action.cssFallback)})`;
  return `${root}.locator(${quoted(action.selector || 'body')})`;
}

export function routeToSteps(map, resolved, baseUrl) {
  const steps = [];
  const originState = stateById(map, resolved.origin);
  steps.push({
    n: 1,
    kind: 'goto',
    url: (baseUrl || map.app?.baseUrl || '') + (originState ? originState.evidence?.urlSample || originState.route : '/'),
    playwright: `await page.goto(${JSON.stringify((baseUrl || map.app?.baseUrl || '') + (originState ? originState.evidence?.urlSample || originState.route : '/'))})`,
    state: originState ? originState.route : '/',
  });
  for (const transition of resolved.path) {
    const target = stateById(map, transition.to);
    const from = stateById(map, transition.from);
    const within = from && from.kind === 'overlay' ? from.evidence?.overlay?.role : null;
    // Nothing on the page to click: a history step is the browser going back, and the
    // driver has to be told to do that rather than to find a control.
    const history = transition.action.kind === 'history';
    steps.push({
      n: steps.length + 1,
      kind: transition.action.kind,
      role: transition.action.role,
      name: transition.action.name,
      class: transition.class,
      playwright: history ? 'await page.goBack()' : `await ${playwrightExpr(transition.action, { within })}.click()`,
      to: target ? target.route : null,
      toTitle: target ? target.title : null,
      transition: transition.id,
    });
  }
  return steps;
}

/**
 * The same route as a sequence of MCP browser tool calls.
 *
 * The one thing this must not do is invent a `ref`. Those tools address elements by an id
 * minted inside a single accessibility snapshot, so a ref written here would be a
 * plausible-looking value that never matches anything — the worst kind of wrong. Instead
 * every click is preceded by its own `browser_snapshot`, and `match` says what to look for
 * in the result: the caller resolves the ref, because the caller is the only one who can.
 */
export function routeToMcpSteps(map, resolved, baseUrl) {
  const originState = stateById(map, resolved.origin);
  const origin = (baseUrl || map.app?.baseUrl || '')
    + (originState ? originState.evidence?.urlSample || originState.route : '/');
  const steps = [{ tool: 'browser_navigate', args: { url: origin } }];

  for (const transition of resolved.path) {
    const action = transition.action || {};
    // A history step addresses no element, so it needs no snapshot and no ref.
    if (action.kind === 'history') { steps.push({ tool: 'browser_navigate_back', args: {} }); continue; }
    steps.push({ tool: 'browser_snapshot', args: {} });
    // `element` is the human-readable description those tools ask for; `match` is the
    // machine-readable half the caller uses to find the ref in the snapshot above.
    const described = action.name
      ? `${action.role || action.kind} "${action.name}"`
      : `${action.role || action.kind} at ${action.cssFallback || 'unknown position'}`;
    const step = { tool: 'browser_click', args: { element: described }, refFrom: 'browser_snapshot' };
    if (action.ambiguous && action.cssFallback) {
      // Position was the only thing that told it apart, and a snapshot does not carry
      // position. Say so rather than offering a name that matches several elements.
      step.match = { css: action.cssFallback };
      step.note = 'several controls share this name; only the CSS position tells them apart';
    } else if (action.name && action.role) {
      step.match = { role: action.role, name: action.name };
      if (action.kind === 'link' && action.hrefRaw) step.match.href = action.hrefRaw;
    } else if (action.cssFallback) {
      step.match = { css: action.cssFallback };
    }
    steps.push(step);
  }
  return steps;
}

function escapeCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function truncate(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

/** Mermaid reads `"`, `<`, `>` and `|` as syntax wherever they appear in a label. */
function mermaidText(text, limit = 28) {
  return truncate(String(text ?? '').replace(/["<>|{}[\]]/g, ' '), limit);
}

/**
 * Which controls are the site's furniture rather than a step in anybody's journey. A
 * global menu points at the same place from every screen, so drawn in full it turns the
 * graph into one blob where everything touches everything. The picture folds these away
 * and lists them once instead.
 *
 * Only the picture. Routing keeps every one of these edges, because a header link is
 * usually the shortest and sturdiest way an agent has to get anywhere — the projection
 * changes, the graph does not.
 *
 * Decided by counting rather than by asking a model: the control has to sit inside a nav
 * landmark *and* appear on most of the screens. Two runs over the same app give the same
 * answer, which is the only way a map stays comparable to itself.
 */
export function globalNavigationKeys(map, { minScreens = 3, share = 0.6 } = {}) {
  const screens = (map.states || []).length;
  if (screens < minScreens) return new Set();
  const seenOn = new Map();
  for (const transition of map.transitions || []) {
    const key = transition.action && transition.action.key;
    if (!key || !transition.action.inNav) continue;
    if (!seenOn.has(key)) seenOn.set(key, new Set());
    seenOn.get(key).add(transition.from);
  }
  const threshold = Math.max(minScreens, Math.ceil(screens * share));
  const global = new Set();
  for (const [key, on] of seenOn) if (on.size >= threshold) global.add(key);
  return global;
}

/**
 * The map as a picture. The tables below it are the record; this is the part a human
 * can actually check, which is the step the whole workflow rests on — a reviewer who
 * cannot see the shape of the app cannot tell a good crawl from a broken one.
 *
 * Only transitions somebody actually took are drawn — walked by the crawl, or watched
 * during a recording — and the two are drawn differently, because a reviewer checking
 * the shape of the app has to be able to see which edges are proved. What was *not*
 * taken is not hidden either: it rides on the node it belongs to as a count, so a screen
 * the crawl barely opened looks different from one it exhausted.
 */
export function renderMermaid(map) {
  const states = map.states || [];
  if (!states.length) return [];
  const entrypoints = new Set(map.entrypoints || []);
  const known = new Set(states.map(state => state.id));

  // An action that lands back on the screen it was pressed from says nothing about
  // navigation, and there are dozens of them on a real toolbar. Drawn, they bury the
  // graph in self-loops; counted on the node, they still show the screen was worked.
  const loops = new Map();
  const inert = new Map();
  const edges = new Map();
  const unexplored = new Map();
  const global = globalNavigationKeys(map);
  let folded = 0;
  for (const transition of map.transitions || []) {
    // Furniture, not a journey. Folded out of the picture and listed once below it.
    if (global.has(transition.action && transition.action.key)) { folded += 1; continue; }
    if (!VERIFIED_OR_OBSERVED.has(transition.status) || !transition.to) {
      unexplored.set(transition.from, (unexplored.get(transition.from) || 0) + 1);
      continue;
    }
    if (!known.has(transition.from) || !known.has(transition.to)) continue;
    if (transition.from === transition.to) {
      // A control that did nothing at all is not an action the screen has; counting it
      // beside refresh and retry would inflate every toolbar into a busy screen.
      if (transition.inert) { inert.set(transition.from, (inert.get(transition.from) || 0) + 1); continue; }
      loops.set(transition.from, (loops.get(transition.from) || 0) + 1);
      continue;
    }
    const key = transition.from + '>' + transition.to;
    if (!edges.has(key)) edges.set(key, { from: transition.from, to: transition.to, names: [], verified: false });
    const edge = edges.get(key);
    edge.names.push(transition.action?.name || transition.action?.kind || '?');
    // One verified transition is enough to make the edge a walked claim; an edge drawn
    // from recordings alone must not look like one.
    if (transition.status === 'verified') edge.verified = true;
  }

  const lines = ['```mermaid', 'flowchart LR'];
  for (const state of states) {
    const badges = [];
    if (loops.get(state.id)) badges.push(`↻${loops.get(state.id)}`);
    if (inert.get(state.id)) badges.push(`⊙${inert.get(state.id)}`);
    if (unexplored.get(state.id)) badges.push(`⊘${unexplored.get(state.id)}`);
    const label = [
      mermaidText(state.route, 34),
      mermaidText(state.title),
      badges.join(' '),
    ].filter(Boolean).join('<br/>');
    // Stadium marks a screen reachable by URL alone; a hexagon marks an overlay,
    // which exists only on top of whatever raised it.
    const shape = entrypoints.has(state.id) ? `(["${label}"])`
      : state.kind === 'overlay' ? `{{"${label}"}}`
      : `["${label}"]`;
    lines.push(`  ${state.id}${shape}`);
  }
  for (const edge of edges.values()) {
    const [first, ...rest] = edge.names;
    const label = mermaidText(first, 24) + (rest.length ? ` +${rest.length}` : '');
    const arrow = edge.verified ? '-->' : '-.->';
    lines.push(`  ${edge.from} ${arrow}|"${label}"| ${edge.to}`);
  }
  if (entrypoints.size) {
    lines.push(`  classDef entry stroke-width:3px`);
    lines.push(`  class ${[...entrypoints].filter(id => known.has(id)).join(',')} entry`);
  }
  lines.push('```');
  lines.push('');
  lines.push('Stadium = entrypoint · hexagon = overlay · ↻ actions that stay on the screen ·'
    + ' ⊙ actions that changed nothing at all · ⊘ actions recorded but never executed. A solid arrow was walked and proved;'
    + ' a dashed arrow was observed once during a recording and never replayed.');
  if (folded) {
    lines.push('');
    lines.push(`${folded} global navigation edges are folded out of this picture and listed under`
      + ' **Global navigation**. They are still in the map and `route` still uses them.');
  }
  return lines;
}

/**
 * Where the clock went, as a table. Budget exhaustion is this skill's ordinary failure,
 * and the fix depends entirely on which phase ate the time — narrowing entrypoints,
 * dropping a screen, or turning replay verification off are different answers to
 * different numbers. Reporting the total alone invites optimising by guess.
 */
export function renderTiming(timing) {
  if (!timing || !(timing.phases || []).length) return [];
  const seconds = ms => (ms / 1000).toFixed(1) + 's';
  const share = ms => timing.totalMs ? Math.round((ms / timing.totalMs) * 100) + '%' : '—';
  const lines = ['## Where the clock went', ''];
  lines.push(`Total ${seconds(timing.totalMs)}.`);
  lines.push('');
  lines.push('| Phase | Time | Share | Count |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const phase of timing.phases) {
    lines.push(`| \`${escapeCell(phase.label)}\` | ${seconds(phase.ms)} | ${share(phase.ms)} | ${phase.count} |`);
  }
  lines.push('');
  if ((timing.byScreen || []).length) {
    lines.push('| Screen | Time | Actions | Per action |');
    lines.push('| --- | ---: | ---: | ---: |');
    for (const row of timing.byScreen) {
      const each = row.actions ? seconds(row.ms / row.actions) : '—';
      lines.push(`| \`${escapeCell(row.route)}\` ${escapeCell(row.title)} | ${seconds(row.ms)} | ${row.actions} | ${each} |`);
    }
    lines.push('');
  }
  if ((timing.slowest || []).length) {
    lines.push('Slowest single actions — an average over a bimodal cost describes neither half:');
    lines.push('');
    lines.push('| Action | On | Outcome | Time |');
    lines.push('| --- | --- | --- | ---: |');
    for (const row of timing.slowest) {
      lines.push(`| ${escapeCell(row.action)} | \`${escapeCell(row.from)}\` | ${escapeCell(row.status)} | ${seconds(row.ms)} |`);
    }
    lines.push('');
  }
  return lines;
}

export function renderMarkdown(map, freshness = {}) {
  const lines = [];
  const byId = new Map((map.states || []).map(state => [state.id, state]));
  const short = text => {
    const value = String(text ?? '');
    return value.length > 40 ? value.slice(0, 39) + '…' : value;
  };
  const label = id => {
    const state = byId.get(id);
    if (!state) return `\`${id}\``;
    return `\`${state.route}\`${state.kind === 'overlay' ? ' ▸' : ''} ${short(state.title)}`;
  };

  lines.push('# Site map');
  lines.push('');
  lines.push('<!-- Generated by the screen-map skill. Do not edit by hand; run `screen-map report`. -->');
  lines.push('');
  lines.push(`- Base URL: \`${map.app?.baseUrl || ''}\``);
  lines.push(`- App commit: \`${map.app?.commit || 'unknown'}\`${map.app?.dirty ? ' (working tree dirty at crawl time)' : ''}`);
  lines.push(`- Crawled: ${map.run?.finishedAt || map.run?.startedAt || 'unknown'}`);
  if (freshness.status) lines.push(`- Freshness: **${freshness.status}**${freshness.detail ? ` — ${freshness.detail}` : ''}`);
  const coverage = map.coverage || {};
  // Maps crawled before `blocked` was split into its parts still carry the old field.
  const notExecutedCount = coverage.notExecuted ?? coverage.blocked ?? 0;
  const breakdown = ['unexplored', 'sampled', 'blocked', 'failed']
    .filter(key => coverage[key]).map(key => `${coverage[key]} ${key}`).join(', ');
  lines.push(`- Coverage: ${coverage.states ?? 0} states, ${coverage.actionsSeen ?? 0} actions seen, `
    + `${coverage.executed ?? 0} executed, ${notExecutedCount} not executed${breakdown ? ` (${breakdown})` : ''}`);
  if (coverage.observed) {
    lines.push(`- Recorded: ${coverage.observed} edges were watched during a session and never replayed`
      + ' — real, but unproved.');
  }
  for (const recording of map.recordings || []) {
    const unfinished = recording.stoppedBy === 'incomplete' || recording.stoppedBy === 'crashed';
    lines.push(`- Recording ${recording.finishedAt || recording.startedAt}: `
      + `${recording.edges ?? 0} edges, ${recording.states ?? 0} new screens`
      + (recording.droppedActions ? `, ${recording.droppedActions} actions dropped` : '')
      + (recording.commit ? ` (at \`${recording.commit}\`)` : '')
      + (unfinished ? ` — **${recording.stoppedBy}**: this recording never reported finishing,`
        + ' so these numbers are a checkpoint rather than a total' : ''));
  }
  // A crawl stops for two different kinds of reason, and conflating them misleads: a
  // budget is a ceiling the caller set and can raise, while the rest mean the run never
  // came back — the map on disk is whatever had been walked at that moment.
  const STOPPED_EARLY = {
    incomplete: 'this crawl was still running when the file was written; it never reported finishing',
    interrupted: 'the crawl was stopped by hand (Ctrl-C)',
    crashed: 'the crawl died with an error',
  };
  if (map.run?.budgetHit) {
    const early = STOPPED_EARLY[map.run.budgetHit];
    lines.push(early
      ? `- **Stopped early: ${map.run.budgetHit}** — ${early}. The map is partial.`
      : `- **Budget hit: ${map.run.budgetHit}** — the map is incomplete.`);
  }
  lines.push('');

  const diagram = renderMermaid(map);
  if (diagram.length) {
    lines.push('## Shape');
    lines.push('');
    lines.push(...diagram);
    lines.push('');
  }

  lines.push(...renderTiming(map.run?.timing));

  lines.push('## Screens');
  lines.push('');
  lines.push('| Route | Title | Kind | Reachable |');
  lines.push('| --- | --- | --- | --- |');
  for (const state of map.states || []) {
    const entry = (map.entrypoints || []).includes(state.id);
    const reachable = entry ? 'entrypoint' : (state.reachable || 'safe path');
    lines.push(`| \`${escapeCell(state.route)}\` | ${escapeCell(state.title)} | ${state.kind} | ${reachable} |`);
  }
  lines.push('');

  // Listed once, because that is exactly what they are: one control repeated on every
  // screen. The Transitions table below still carries every instance.
  const globalKeys = globalNavigationKeys(map);
  if (globalKeys.size) {
    const byKey = new Map();
    for (const transition of map.transitions || []) {
      const key = transition.action && transition.action.key;
      if (!globalKeys.has(key)) continue;
      if (!byKey.has(key)) byKey.set(key, { action: transition.action, screens: new Set(), targets: new Set() });
      const entry = byKey.get(key);
      entry.screens.add(transition.from);
      if (transition.to) entry.targets.add(transition.to);
    }
    lines.push('## Global navigation');
    lines.push('');
    lines.push('Controls inside a nav landmark that appear on most screens. They are folded out of the'
      + ' diagram so the shape of the app stays visible; they are still in the map, and `route` still'
      + ' uses them — a header link is often the shortest way somewhere.');
    lines.push('');
    lines.push('| Control | On screens | Leads to |');
    lines.push('| --- | ---: | --- |');
    for (const entry of byKey.values()) {
      const targets = [...entry.targets].map(label).join(', ') || '_never pressed_';
      lines.push(`| ${escapeCell(entry.action.name || entry.action.key)} | ${entry.screens.size} | ${escapeCell(targets)} |`);
    }
    lines.push('');
  }

  // Getting there is half the question. A screen with no way back is a screen an agent
  // should decide about before it walks in, not after.
  const { oneWay, isolated } = reachability(map);
  if (oneWay.length || isolated.length) {
    lines.push('## One-way and unreachable screens');
    lines.push('');
    if (oneWay.length) {
      lines.push('Reached by a safe recorded click, with no safe recorded click leading back to an'
        + ' entrypoint. Plan the exit before going in.');
      lines.push('');
      for (const id of oneWay) lines.push(`- ${label(id)}`);
      lines.push('');
    }
    if (isolated.length) {
      lines.push('No safe recorded click reaches these at all — they are in the map because a URL or a'
        + ' recording landed on them. Reaching them again means going there directly.');
      lines.push('');
      for (const id of isolated) lines.push(`- ${label(id)}`);
      lines.push('');
    }
  }

  lines.push('## Transitions');
  lines.push('');
  lines.push('| From | Action | To | Class | Status |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const transition of map.transitions || []) {
    const action = transition.action || {};
    let target = transition.to ? label(transition.to) : (transition.blockedReason ? `_${transition.blockedReason}_` : '_unknown_');
    // Two destinations for one control is the kind of thing a table hides unless it says so.
    if (transition.nondeterministic) {
      const others = (transition.toAlternatives || []).filter(id => id !== transition.to).map(label);
      target += ` ⚠ also ${others.join(', ') || 'elsewhere'}`;
    }
    lines.push(`| ${escapeCell(label(transition.from))} | ${action.kind} ${escapeCell(action.name || action.href || '')} | ${escapeCell(target)} | ${transition.class} | ${transition.status} |`);
  }
  lines.push('');

  const notExecuted = (map.transitions || []).filter(isNotExecuted);
  if (notExecuted.length) {
    lines.push('## Not executed');
    lines.push('');
    lines.push('These edges exist in the UI but were never performed. Their existence is still recorded.');
    lines.push('');
    for (const transition of notExecuted) {
      const action = transition.action || {};
      lines.push(`- ${label(transition.from)} → **${escapeCell(action.name || action.href || action.kind)}** (${transition.class}, ${transition.status}${transition.blockedReason ? `: ${transition.blockedReason}` : ''})`);
    }
    lines.push('');
  }

  const inertEdges = (map.transitions || []).filter(transition => transition.inert);
  if (inertEdges.length) {
    lines.push('## Controls that did nothing');
    lines.push('');
    lines.push('Pressed, and afterwards the screen, the URL and the network were all unchanged. Either'
      + ' the control is dead, or it needs state this crawl did not have. Not a way to anywhere —'
      + ' listed so that is a fact about the app rather than a gap in the map.');
    lines.push('');
    for (const transition of inertEdges) {
      const action = transition.action || {};
      lines.push(`- ${label(transition.from)} → **${escapeCell(action.name || action.href || action.kind)}**`);
    }
    lines.push('');
  }

  if ((coverage.frontier || []).length) {
    lines.push('## Unexplored frontier');
    lines.push('');
    lines.push('The crawl budget ran out before these were reached.');
    lines.push('');
    for (const item of coverage.frontier) lines.push(`- \`${escapeCell(item)}\``);
    lines.push('');
  }

  return lines.join('\n');
}
