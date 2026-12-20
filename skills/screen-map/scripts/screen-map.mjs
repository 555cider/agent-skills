#!/usr/bin/env node
/**
 * screen-map — build and query an agent-readable map of a web app.
 *
 *   crawl      explore the app and write a snapshot map
 *   record     watch a session somebody else drives and add what it reaches
 *   route      shortest executable path to a screen        (the agent's payload)
 *   state      screens matching a route
 *   actions    actions available on a screen, with class and status
 *   status     is the map still fresh for this commit?
 *   verify     replay a stored route in a browser and report what was reached
 *   report     regenerate the human-readable map.md
 *   invalidate downgrade a transition that no longer works
 *
 * Exit codes: 0 success · 1 no answer · 2 error · 3 refused by a safety gate.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { connectBrowser, launchBrowser, Page, SandboxRefused, sleep } from './browser.mjs';
import { newRecordStats, recordSession } from './record.mjs';
import {
  SCHEMA_VERSION, VERIFIED_OR_OBSERVED, authTarget, canonicalRoute, carryRecorded, createRegistry, entrypointProblem,
  fingerprintSignature, gitignoreWith, isNotExecuted, migrateMap, mutatingDetour, normalizePath, observeTarget, pathFromEntrypoints, playwrightExpr,
  reachability, renderMarkdown, replayPathKey, routeTemplate, routeToMcpSteps, routeToSteps,
  shortestSafePath, stateById, stateKey, statesByRoute, statusCounts, transitionsFrom,
} from './model.mjs';
import { requireWebSocket } from './chrome-cdp.mjs';

requireWebSocket('screen-map');

const EXIT_OK = 0, EXIT_NO_ANSWER = 1, EXIT_ERROR = 2, EXIT_REFUSED = 3;

// ---------- argv ----------

function parseArgs(argv) {
  const options = { _: [] };
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith('--')) { options._.push(token); continue; }
    const [flag, inline] = token.slice(2).split(/=(.*)/s);
    const key = flag.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (inline !== undefined) { options[key] = inline; continue; }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) { options[key] = true; continue; }
    options[key] = next;
    index += 1;
  }
  return options;
}

function out(payload) { process.stdout.write(JSON.stringify(payload, null, 2) + '\n'); }

/**
 * Git Bash rewrites a lone `/settings` argument into `C:/Program Files/Git/settings`
 * before Node ever sees it. A route never starts with a drive letter, so under MSYS
 * (`MSYSTEM` set) a route flag that starts with the Git install directory is turned back
 * into the route it was. The install directory comes from `EXEPATH` (the launcher's
 * `…\Git\bin`, or `…\Git` itself), with a `…/Git/` pattern for shells that do not set it.
 */
const ROUTE_FLAGS = ['to', 'from', 'route'];

function msysRoots(env = process.env) {
  const roots = [];
  if (env.EXEPATH) {
    const exe = String(env.EXEPATH).replace(/\\/g, '/').replace(/\/+$/, '');
    roots.push(exe.replace(/\/(?:usr\/bin|mingw(?:32|64)\/bin|bin)$/i, ''), exe);
  }
  return roots;
}

function undoMsysPathConversion(value, env = process.env) {
  if (!env.MSYSTEM || typeof value !== 'string' || !/^[A-Za-z]:[\\/]/.test(value)) return value;
  const slashed = value.replace(/\\/g, '/');
  for (const root of msysRoots(env)) {
    if (!root) continue;
    const lower = slashed.toLowerCase();
    const prefix = root.toLowerCase();
    if (lower === prefix || lower === prefix + '/') return '/';
    if (lower.startsWith(prefix + '/')) return slashed.slice(root.length);
  }
  const match = /^[A-Za-z]:\/(?:.*?\/)?Git(\/.*)?$/i.exec(slashed);
  return match ? (match[1] || '/') : value;
}

function normalizeRouteFlags(options) {
  for (const key of ROUTE_FLAGS) {
    if (typeof options[key] === 'string') options[key] = undoMsysPathConversion(options[key]);
  }
  return options;
}

/**
 * Whatever `undoMsysPathConversion` could not recognise still arrives as a Windows path;
 * silently reporting "unknown route" would send the reader hunting in the wrong place.
 */
function pathConversionHint(value) {
  return /^[A-Za-z]:[\\/]/.test(String(value || ''))
    ? 'This value arrived as a Windows path, which means the shell rewrote it. Pass the route without a leading slash (--to announcements) or set MSYS_NO_PATHCONV=1.'
    : null;
}
function fail(code, message, extra = {}) {
  process.stdout.write(JSON.stringify({ ok: false, error: message, ...extra }, null, 2) + '\n');
  process.exit(code);
}

// ---------- config ----------

const DEFAULT_BUDGET = { maxStates: 60, maxActions: 300, maxMillis: 600000, listSamples: 3, checkpointEvery: 10 };

function interpolate(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{([A-Z0-9_]+)\}/g, (match, name) => {
    const found = process.env[name];
    if (found === undefined) throw new Error(`config references ${match} but that environment variable is not set`);
    return found;
  });
}

function interpolateDeep(value) {
  if (Array.isArray(value)) return value.map(interpolateDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolateDeep(item)]));
  }
  return interpolate(value);
}

function hrefSearch(href) {
  try { return href ? new URL(href).search : ''; } catch { return ''; }
}

/** Stored on the map so a lookup (`--to '/?empty=1&x=2'`) keeps the same parameters the crawl did. */
function identityQueryField(config) {
  const names = config.routeTemplates && config.routeTemplates.identityQuery;
  return Array.isArray(names) && names.length ? { identityQuery: [...names] } : {};
}

function loadConfig(configPath) {
  const absolute = isAbsolute(configPath) ? configPath : resolve(process.cwd(), configPath);
  if (isDefaultDir(dirname(absolute))) settleDefaultDir();
  if (!existsSync(absolute)) throw new Error(`config not found: ${absolute}`);
  const parsed = JSON.parse(readFileSync(absolute, 'utf8'));
  const config = interpolateDeep(parsed);
  if (!config.baseUrl) throw new Error('config.baseUrl is required');
  config.allowHosts = config.allowHosts || ['localhost', '127.0.0.1'];
  // A navigation target, not an identity: `/?empty=1` has to reach the browser with its
  // query, or every fixture entrypoint loads the default screen and maps it again.
  config.entrypoints = (config.entrypoints || ['/']).map(entry => authTarget(String(entry).replace(/#.*$/, '')));
  config.budget = { ...DEFAULT_BUDGET, ...(config.budget || {}) };
  config.actionPolicy = config.actionPolicy || {};
  config.viewport = config.viewport || { width: 1280, height: 900 };
  config.storageSeed = config.storageSeed || null;
  config.__dir = dirname(absolute);
  config.__path = absolute;
  return config;
}

/**
 * The gate runs before a browser exists. Crawling writes to whatever it points at,
 * so an unlisted host is refused rather than confirmed.
 */
function assertHostAllowed(baseUrl, allowHosts) {
  let url;
  try { url = new URL(baseUrl); }
  catch { fail(EXIT_REFUSED, `baseUrl is not a valid URL: ${baseUrl}`); }
  if (!allowHosts.includes(url.hostname)) {
    fail(EXIT_REFUSED,
      `refusing to crawl ${url.hostname}: not in allowHosts (${allowHosts.join(', ')})`,
      { hint: 'screen-map crawls with a real browser and can change data. Add the host to config.allowHosts only for a disposable environment.' });
  }
  return url;
}

/** Where a map lives when no flag names one, relative to the working directory. */
const DEFAULT_DIR = '.agents/screen-map';
/** Where it lived before. Moved once by `settleDefaultDir`, never read. */
const LEGACY_DIR = '.screen-map';

const gitLines = output => String(output || '').split('\n').map(line => line.trim()).filter(Boolean);
const gitPath = (root, path) => relative(root, path).split('\\').join('/');

function runGit(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/**
 * The directory a map sat in before `.agents/screen-map/`, when `mapDir` is that default
 * shape; null for a directory the user named. Moving it is not an app change.
 */
function legacyDirOf(mapDir) {
  return /[\\/]\.agents[\\/]screen-map$/.test(mapDir) ? join(mapDir, '..', '..', LEGACY_DIR) : null;
}

/**
 * Changed paths from `git diff --name-status -M`, minus what this tool writes. A file moved
 * unchanged from the old map directory to the new one (`git mv .screen-map …`) is the same
 * config at a new address, so it does not make the app look changed.
 */
function appChanges(info, args) {
  return gitLines(runGit(info.root, ['diff', '--name-status', '-M', ...args])).flatMap(line => {
    const [status, ...paths] = line.split('\t');
    if (paths.every(path => info.generated.has(path))) return [];
    if (status === 'R100' && info.moved && paths[0].startsWith(info.moved.from + '/')
      && paths[1] === info.moved.to + paths[0].slice(info.moved.from.length)) return [];
    return [paths[paths.length - 1]];
  });
}

/**
 * `dirty` means *the app* changed, not that generated map artifacts changed.
 * Config remains part of the app snapshot; only files written by this tool are
 * excluded from freshness.
 */
function gitInfo(mapPath) {
  try {
    const start = dirname(mapPath);
    const root = runGit(start, ['rev-parse', '--show-toplevel']);
    const commit = runGit(root, ['rev-parse', '--short', 'HEAD']);
    const legacy = legacyDirOf(start);
    const generated = new Set([
      mapPath,
      ...['map.md', 'storage-state.json', '.gitignore'].map(name => join(start, name)),
      ...(legacy ? ['map.json', 'map.md', 'storage-state.json', '.gitignore'].map(name => join(legacy, name)) : []),
    ].map(path => gitPath(root, path)));
    const moved = legacy ? { from: gitPath(root, legacy), to: gitPath(root, start) } : null;
    const info = { root, commit, generated, moved };
    const changed = [
      ...appChanges(info, []),
      ...appChanges(info, ['--cached']),
      ...gitLines(runGit(root, ['ls-files', '--others', '--exclude-standard'])).filter(path => !generated.has(path)),
    ];
    return { ...info, dirty: changed.length > 0, changed };
  } catch {
    return { root: null, commit: null, dirty: false, changed: [], generated: new Set(), moved: null };
  }
}

function gitCommitExists(root, commit) {
  try { runGit(root, ['cat-file', '-e', `${commit}^{commit}`]); return true; }
  catch { return false; }
}

function committedAppChanges(info, fromCommit, toCommit) {
  return appChanges(info, [fromCommit, toCommit]);
}

// ---------- map file ----------

let settled = false;

/**
 * Whether `dir` is the default map directory of the working directory. A `--config` given as
 * an absolute path arrives in whatever spelling the shell used (`C:/…` from Git Bash, another
 * drive-letter case, a path through a link), so the comparison is on resolved real paths.
 */
function isDefaultDir(dir) {
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const absolute = resolve(dir);
  if (same(absolute, resolve(process.cwd(), DEFAULT_DIR))) return true;
  if (!legacyDirOf(absolute)) return false;
  try { return same(realpathSync(resolve(absolute, '..', '..')), realpathSync(process.cwd())); }
  catch { return false; }
}

/**
 * The live session must stay out of a commit at the new place too. An early version told
 * users to ignore `.screen-map/storage-state.json` in the repository's own `.gitignore`,
 * which no longer matches once the directory moves.
 */
function ignoreStorageState(dir) {
  const ignore = join(dir, '.gitignore');
  const ignoreText = gitignoreWith(existsSync(ignore) ? readFileSync(ignore, 'utf8') : null, 'storage-state.json');
  if (ignoreText !== null) writeFileSync(ignore, ignoreText);
  return ignoreText !== null;
}

/**
 * Maps used to live in `.screen-map/`. The first command that reaches for the default
 * directory moves that one into `.agents/screen-map/` — with `git mv` when git tracks it, so
 * the map's history follows — and nothing ever reads the old place. When both exist the new
 * one wins and the leftover is named, never merged.
 */
function settleDefaultDir() {
  if (settled) return;
  settled = true;
  const cwd = process.cwd();
  const legacy = resolve(cwd, LEGACY_DIR);
  const target = resolve(cwd, DEFAULT_DIR);
  if (!existsSync(legacy)) return;
  if (existsSync(target)) {
    process.stderr.write(`screen-map: using ${DEFAULT_DIR}/; ${LEGACY_DIR}/ is left over and no longer read, delete it\n`);
    return;
  }
  let tracked = false;
  try { tracked = runGit(cwd, ['ls-files', '--', LEGACY_DIR]) !== ''; } catch { /* not a git work tree */ }
  // A repository that ignores the whole directory would see the new one as untracked, and
  // an untracked config reads as an app change: the map would go stale on the spot.
  let ignored = false;
  try { runGit(cwd, ['check-ignore', LEGACY_DIR, `${LEGACY_DIR}/map.json`]); ignored = true; } catch { /* not ignored */ }
  try {
    mkdirSync(dirname(target), { recursive: true });
    if (tracked) runGit(cwd, ['mv', LEGACY_DIR, DEFAULT_DIR]);
    else renameSync(legacy, target);
  } catch (error) {
    fail(EXIT_ERROR, `could not move ${LEGACY_DIR}/ to ${DEFAULT_DIR}/: ${error.message}`,
      { hint: `move it yourself (${tracked ? 'git mv' : 'mv'} ${LEGACY_DIR} ${DEFAULT_DIR}) and re-run` });
  }
  const session = existsSync(join(target, 'storage-state.json')) && ignoreStorageState(target);
  process.stderr.write(`screen-map: moved ${LEGACY_DIR}/ to ${DEFAULT_DIR}/${tracked ? ' with git mv (staged, commit it)' : ''}`
    + `${session ? `; storage-state.json added to ${DEFAULT_DIR}/.gitignore` : ''}\n`);
  if (ignored) {
    process.stderr.write(`screen-map: the repository .gitignore ignores ${LEGACY_DIR}; change that rule to ${DEFAULT_DIR}, or the map reads stale\n`);
  }
}

function mapPathFrom(options) {
  if (options.map) return isAbsolute(options.map) ? options.map : resolve(process.cwd(), options.map);
  if (options.dir) return join(resolve(process.cwd(), options.dir), 'map.json');
  settleDefaultDir();
  return join(resolve(process.cwd(), DEFAULT_DIR), 'map.json');
}

function loadMap(options) {
  const path = mapPathFrom(options);
  if (!existsSync(path)) {
    fail(EXIT_NO_ANSWER, `no map at ${path}`, { hint: `run: screen-map crawl --config ${DEFAULT_DIR}/config.json` });
  }
  const map = migrateMap(JSON.parse(readFileSync(path, 'utf8')));
  if (map.schema !== SCHEMA_VERSION) {
    fail(EXIT_ERROR, `map schema ${map.schema} is not supported by this build (expected ${SCHEMA_VERSION})`);
  }
  return { map, path };
}

function freshnessOf(map, mapPath) {
  const info = gitInfo(mapPath);
  if (!info.commit || !map.app?.commit) {
    return { status: 'unknown', detail: 'no git commit recorded for the app', appCommit: info.commit, mapCommit: map.app?.commit || null };
  }
  if (!gitCommitExists(info.root, map.app.commit)) {
    return {
      status: 'unknown', detail: `recorded app commit ${map.app.commit} is not available locally`,
      appCommit: info.commit, mapCommit: map.app.commit,
    };
  }
  const committed = info.commit === map.app.commit
    ? []
    : committedAppChanges(info, map.app.commit, info.commit);
  if (!info.dirty && !committed.length) {
    return {
      status: 'fresh',
      detail: info.commit === map.app.commit
        ? 'app commit matches the crawl'
        : 'only generated map artifacts changed since the crawl',
      appCommit: info.commit, mapCommit: map.app.commit,
    };
  }
  return {
    status: 'stale',
    detail: info.dirty
      ? 'working tree has app or config changes since the crawl'
      : `app moved from ${map.app.commit} to ${info.commit}`,
    appCommit: info.commit, mapCommit: map.app.commit,
  };
}

// ---------- crawl ----------

/** What `Page.click` needs to let a CSS position stand in for a missed key, and no more. */
function fallbackOf(transition, config) {
  const action = transition.action;
  if (!action.cssFallback) return null;
  return { css: action.cssFallback, name: action.name, href: action.href, class: transition.class, policy: config.actionPolicy };
}

function missReason(clicked) {
  if (!clicked.found) return clicked.reason;
  return `${clicked.reason}: its position now holds "${clicked.found.name}"`
    + (clicked.found.class ? ` (${clicked.found.class})` : '');
}

async function commandCrawl(options) {
  if (!options.config) fail(EXIT_ERROR, 'crawl requires --config <path>');
  let config;
  try { config = loadConfig(options.config); }
  catch (error) { fail(EXIT_ERROR, error.message); }

  const baseUrl = assertHostAllowed(config.baseUrl, config.allowHosts);
  const baseOrigin = baseUrl.origin;
  const allowMutating = options.allowMutating === true || options.allowMutating === 'true';
  const replayVerify = !(options.noReplayVerify === true || options.noReplayVerify === 'true');
  // Only meaningful with --allow-mutating: without it no mutating edge is ever proved, so
  // there is nothing to replay. Recorded on the map so `route` hands out the same paths.
  const replayMutating = allowMutating && config.actionPolicy.replayMutating === true;
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + config.budget.maxMillis;

  const mapFile = join(config.__dir, 'map.json');
  // The commit the crawl actually ran against, read before the first click rather than
  // after the last one: a map is a statement about one revision of the app. `gitInfo`
  // wants the map path, not its directory — it excludes exactly the files it names.
  // It is read before the registry exists because every entry the registry stamps
  // carries this commit.
  const appInfo = gitInfo(mapFile);

  // The map this crawl replaces. Its recorded edges and `recordings` history are carried
  // into every snapshot (see `carryRecorded`); everything the crawl itself finds is
  // rebuilt from the walk, so a re-crawl still drops what the app no longer has.
  let previous = null;
  if (existsSync(mapFile)) {
    try { previous = migrateMap(JSON.parse(readFileSync(mapFile, 'utf8'))); }
    catch (error) {
      // Unreadable is already lost; refusing to crawl would not bring it back.
      process.stderr.write(`the existing map at ${mapFile} is unreadable (${error.message}); crawling from scratch\n`);
      previous = null;
    }
    if (previous && previous.schema !== SCHEMA_VERSION) {
      fail(EXIT_ERROR, `map schema ${previous.schema} is not supported by this build (expected ${SCHEMA_VERSION})`);
    }
  }

  const registry = createRegistry({ config, stamp: { source: 'crawl', commit: appInfo.commit } });
  const { states, transitions, entrypoints } = registry;
  const queue = [];
  let executed = 0;
  let budgetHit = null;
  let page = null;
  /** Set by SIGINT so the loop stops between actions instead of mid-CDP-call. */
  let interrupted = false;

  const live = registry.live;
  const byId = registry.byId;
  const registerState = registry.upsertState;

  /** Same-destination links on one screen: `/announcements` has one per record. */
  const destinationBucket = action =>
    action.kind === 'link' && action.hrefPath && !action.external
      ? routeTemplate(action.hrefPath, config, hrefSearch(action.href))
      : null;

  function registerActions(state, observation) {
    const actions = observation.actions || [];

    // Twenty links to the same templated screen teach the map nothing the first
    // three did not, and on a real list they exhaust the clock instead. Sample
    // them — and record the cap on every skipped edge, so it is never silent.
    const perDestination = new Map();
    for (const action of actions) {
      const bucket = destinationBucket(action);
      if (bucket) perDestination.set(bucket, (perDestination.get(bucket) || 0) + 1);
    }
    const takenPerDestination = new Map();
    const cap = Math.max(1, Number(config.budget.listSamples) || 1);

    for (const action of actions) {
      // Identity and classification come from the shared registry; everything below —
      // the gates, the sampling cap, the queue — is crawl policy and stays here.
      const { transition, isNew, verdict } = registry.upsertTransition(state, action);
      if (!isNew) continue;

      if (action.external) {
        transition.status = 'blocked';
        transition.blockedReason = 'external-origin';
        continue;
      }
      if (verdict.class === 'destructive') {
        transition.blockedReason = 'destructive: ' + verdict.reason;
        continue;
      }
      if (verdict.class === 'mutating' && !allowMutating) {
        transition.blockedReason = 'mutating: needs --allow-mutating';
        continue;
      }

      const bucket = destinationBucket(action);
      if (bucket) {
        const total = perDestination.get(bucket) || 1;
        const taken = takenPerDestination.get(bucket) || 0;
        if (total > cap && taken >= cap) {
          transition.status = 'sampled';
          transition.blockedReason = `list sample: ${cap} of ${total} links to ${bucket} on this screen are walked`;
          continue;
        }
        takenPerDestination.set(bucket, taken + 1);
      }

      queue.push({ stateId: state.id, actionKey: action.key, transitionId: transition.id });
    }
  }

  const keyOf = registry.keyOf;

  /**
   * Where the clock went. Running out of `maxMillis` is the ordinary way this skill
   * fails, and without a record the only available answer to "why" is a guess — which is
   * how the wrong thing gets optimised while the real cost sits untouched. Every number
   * below is wall time actually spent, attributed to the phase that spent it.
   */
  const clock = { ms: new Map(), n: new Map(), byState: new Map() };
  function spend(label, ms) {
    clock.ms.set(label, (clock.ms.get(label) || 0) + ms);
    clock.n.set(label, (clock.n.get(label) || 0) + 1);
  }
  async function timed(label, fn) {
    const started = Date.now();
    try { return await fn(); } finally { spend(label, Date.now() - started); }
  }
  function chargeState(stateId, ms) {
    const row = clock.byState.get(stateId) || { ms: 0, actions: 0 };
    row.ms += ms;
    row.actions += 1;
    clock.byState.set(stateId, row);
  }

  /**
   * The map as it stands right now. Callable mid-crawl, because a crawl that dies at
   * minute nine of a ten-minute budget used to lose every screen it had walked. `hit`
   * carries the reason the run stopped — `incomplete` means it has not stopped yet, and
   * a file left saying that is a file whose crawl never came back.
   */
  /** Recorded edges the last snapshot carried over from the previous map. */
  let lastCarried = 0;
  function snapshot(hit) {
    const finishedAt = new Date().toISOString();
    const timing = {
      totalMs: Date.parse(finishedAt) - Date.parse(startedAt),
      phases: [...clock.ms.entries()]
        .map(([label, ms]) => ({ label, ms, count: clock.n.get(label) || 0 }))
        .sort((a, b) => b.ms - a.ms || b.count - a.count),
      // Which screen the clock was spent on, not which screen it produced: a screen whose
      // every action costs a walk from an entrypoint is the thing to narrow or drop.
      byScreen: [...clock.byState.entries()]
        .map(([id, row]) => {
          const state = byId(id);
          return { route: state?.route || id, title: state?.title || '', ...row };
        })
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 8),
      // An average hides a bimodal cost. Two actions that each open a 3D editor and
      // thirty that toggle a panel average out to a number describing neither, and the
      // fix for one is not the fix for the other.
      slowest: transitions
        .filter(transition => transition.ms > 0)
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 10)
        .map(transition => ({
          from: byId(transition.from)?.route || transition.from,
          action: transition.action?.name || transition.action?.kind || '?',
          status: transition.status,
          ms: transition.ms,
        })),
    };

    const { map: merged, carried } = carryRecorded({
      schema: SCHEMA_VERSION,
      app: { baseUrl: config.baseUrl, commit: appInfo.commit, dirty: appInfo.dirty, ...identityQueryField(config) },
      run: {
        id: 'run-' + startedAt.replace(/[-:.]/g, '').slice(0, 15),
        startedAt, finishedAt,
        replayVerify, allowMutating,
        ...(replayMutating ? { replayMutating: true } : {}),
        budgetHit: hit, timing,
        dialogs: page ? page.dialogs : [],
      },
      states, transitions, entrypoints,
    }, previous);
    lastCarried = carried;
    // `notExecuted` leaves out `observed`, as `statusCounts` defines it: a carried
    // recorded edge was executed, just not by this tool.
    const counts = statusCounts(merged.transitions);
    return {
      ...merged,
      coverage: {
        states: merged.states.length,
        actionsSeen: merged.transitions.length,
        executed,
        notExecuted: counts.notExecuted,
        verified: counts.verified, observed: counts.observed,
        blocked: counts.blocked, unexplored: counts.unexplored,
        sampled: counts.sampled, failed: counts.failed,
        frontier: queue.map(item => {
          const state = byId(item.stateId);
          return `${state ? state.route : item.stateId} :: ${item.actionKey}`;
        }),
      },
    };
  }

  function persist(map) {
    mkdirSync(config.__dir, { recursive: true });
    writeFileSync(mapFile, JSON.stringify(map, null, 2));
    writeFileSync(join(config.__dir, 'map.md'), renderMarkdown(map, freshnessOf(map, mapFile)));
    return mapFile;
  }

  // A ten-minute budget is a long time to hold everything in memory and nothing on
  // disk. Checkpoint often enough that a crash costs seconds of walking, not minutes.
  const checkpointEvery = Math.max(1, Number(config.budget.checkpointEvery) || 10);
  let sinceCheckpoint = 0;

  /**
   * Progress on stderr, never stdout — stdout is the JSON contract. Ten silent minutes
   * are indistinguishable from a hang, and the cure an agent reaches for is a second
   * crawl on top of the first.
   */
  const quiet = options.quiet === true || options.quiet === 'true';
  function progress(line) { if (!quiet) process.stderr.write(line + '\n'); }

  let step = 0;
  /** One line per action, with the outcome and what is still queued behind it. */
  function trace(state, actionKey, transition) {
    const reason = transition.blockedReason
      ? ' — ' + (transition.blockedReason.length > 120
        ? transition.blockedReason.slice(0, 117) + '…' : transition.blockedReason)
      : '';
    progress(`[${step}] ${state.route} :: ${actionKey} → ${transition.status}`
      + (transition.ms ? ` ${transition.ms}ms` : '') + ` (queue ${queue.length})` + reason);
  }

  async function walk(page, path) {
    let observation = null;
    for (const transition of path) {
      const blockedBefore = page.blockedNavigations.length;
      const clicked = await page.click(transition.action.key, fallbackOf(transition, config));
      if (!clicked.ok) {
        // Where the walk actually stood matters more than which step failed: the
        // usual cause is landing somewhere other than the step's `from` screen.
        const at = await page.observe().catch(() => null);
        const expected = byId(transition.from);
        const actual = at ? keyOf(at) : null;
        const drifted = at && expected && actual !== stateKey(expected.route, expected.signature);
        return {
          ok: false,
          reason: `replay failed at ${transition.id} (${transition.action.name || transition.action.kind}): ${missReason(clicked)}`
            + (at ? `; stood on ${at.pathname}${at.scope === 'overlay' ? ' with an overlay open' : ''}` : '')
            + (drifted ? `, expected ${expected.route}` : ''),
        };
      }
      if (clicked.via === 'css') transition.action.fallbackUsed = true;
      observation = await page.settle();
      const blocked = page.blockedNavigations[blockedBefore];
      if (blocked) {
        return { ok: false, reason: `replay blocked navigation to ${blocked.url}: ${blocked.reason}` };
      }
    }
    return { ok: true, observation };
  }

  /** state id -> the replay path that failed, and why. See `reachState`. */
  const replayFailures = new Map();

  /** Walk to `state` the way the map claims it can be walked, then prove we arrived. */
  async function reachState(page, state, { fresh = false } = {}) {
    const wanted = stateKey(state.route, state.signature);
    const current = fresh ? null : await timed('reach.observe', () => page.observe().catch(() => null));
    if (current && keyOf(current) === wanted) {
      spend('reach.already-here', 0);
      return { ok: true, observation: current, via: 'already-here' };
    }

    if (replayVerify) {
      // Walking from wherever we are is still a verified click path, and it avoids
      // re-walking the whole prefix for every action of every screen — the
      // difference between a crawl that finishes and one that runs out of clock.
      if (current) {
        const here = states.find(entry => stateKey(entry.route, entry.signature) === keyOf(current));
        const local = here && shortestSafePath(live(), here.id, state.id, { replayMutating });
        if (local && local.length) {
          const walked = await timed('reach.local-walk', () => walk(page, local));
          if (walked.ok && keyOf(walked.observation) === wanted) {
            return { ok: true, observation: walked.observation, via: 'local-walk' };
          }
          spend('reach.local-walk-wasted', 0);
        }
      }

      const resolved = pathFromEntrypoints(live(), state.id, null, { replayMutating });
      if (resolved) {
        // A screen the crawl cannot re-enter fails the same way for every action it
        // owns, and each attempt costs a full navigate + settle. On a stateful app —
        // an editor whose own saves change what the entrypoint renders — that is where
        // the entire clock goes: one dead screen with two hundred buttons spends the
        // budget proving the same verdict two hundred times. Remember the verdict per
        // resolved path, so a path the map has since grown a better route to is still
        // retried, and an unchanged one is answered without touching the browser.
        const pathKey = replayPathKey(resolved);
        const remembered = replayFailures.get(state.id);
        if (remembered && remembered.pathKey === pathKey) {
          spend('reach.replay-skipped', 0);
          return { ok: false, reason: remembered.reason };
        }

        const origin = byId(resolved.origin);
        const landed = await timed('reach.replay-load', async () => {
          await page.navigate(baseOrigin + (origin?.evidence.urlSample || '/'));
          // `navigate` returns at load; a client-rendered app has not drawn its
          // navigation yet. Clicking here finds nothing and reads as a broken map.
          return page.settle();
        });
        const rememberFailure = reason => {
          replayFailures.set(state.id, { pathKey, reason });
          return { ok: false, reason };
        };
        if (!resolved.path.length) {
          return keyOf(landed) === wanted
            ? { ok: true, observation: landed }
            : rememberFailure('entrypoint did not reproduce the mapped screen');
        }
        const walked = await timed('reach.replay-walk', () => walk(page, resolved.path));
        // A click that would not resolve can be a control that simply had not drawn
        // yet; that is not a structural verdict, so it is not remembered.
        if (!walked.ok) return walked;
        if (keyOf(walked.observation) === wanted) return { ok: true, observation: walked.observation };
        return rememberFailure('replay landed on a different screen');
      }
    }

    // No safe click path (only possible with --allow-mutating). A page-kind state may
    // still be URL-addressable; anything else is honestly unreachable.
    if (state.kind === 'page') {
      const observation = await timed('reach.direct-url', async () => {
        await page.navigate(baseOrigin + state.evidence.urlSample);
        return page.settle();
      });
      const arrived = stateKey(routeTemplate(observation.pathname, config, observation.search), fingerprintSignature(observation.fingerprint, config));
      if (arrived === stateKey(state.route, state.signature)) {
        state.reachable = 'direct-url';
        return { ok: true, observation };
      }
    }
    return { ok: false, reason: 'no safe path and not URL-addressable' };
  }

  // Ctrl-C on a crawl in progress used to throw the whole walk away. Write what is
  // known, mark it `interrupted` so nobody mistakes it for a finished map, then let the
  // loop stop between actions so the browser is closed properly. A second Ctrl-C means
  // the caller is not willing to wait for that.
  process.on('SIGINT', () => {
    if (interrupted) { process.stderr.write('interrupted twice — exiting now\n'); process.exit(130); }
    interrupted = true;
    budgetHit = 'interrupted';
    try {
      persist(snapshot('interrupted'));
      process.stderr.write(`interrupted — partial map written to ${mapFile}; press Ctrl-C again to exit now\n`);
    } catch (error) {
      process.stderr.write(`interrupted — could not write the partial map: ${error.message}\n`);
    }
  });

  const browser = await launchBrowser({ headless: options.headed !== true, noSandbox: options.noSandbox === true });
  /** The action in hand when a fatal error lands — an error nobody can locate costs more than the bug. */
  let lastAttempt = null;
  try {
    page = await Page.open(browser.cdp, {
      viewport: config.viewport, storageSeed: config.storageSeed, allowedOrigin: baseOrigin,
    });

    if (config.auth) {
      await timed('setup.auth', () => runAuth(page, config, baseOrigin));
      const state = await page.storageState();
      writeStorageState(config.__dir, state);
    }

    for (const entry of config.entrypoints) {
      let response = null;
      const observation = await timed('setup.entrypoint', async () => {
        response = await page.navigate(baseOrigin + entry);
        return page.settle();
      });
      // A wrong baseUrl, a 404 or an app that never drew must not come back as a one-screen map.
      const problem = entrypointProblem(response?.status, observation);
      if (problem) {
        try { await page.close(); } catch { /* closing anyway */ }
        await browser.close();
        fail(EXIT_ERROR, `entrypoint ${entry} ${problem}`, {
          entrypoint: baseOrigin + entry, status: response?.status ?? null,
          hint: 'check config.baseUrl and config.entrypoints, and that the app is running; the existing map was left as it was',
        });
      }
      const { state, isNew } = registerState(observation);
      if (!entrypoints.includes(state.id)) entrypoints.push(state.id);
      if (isNew) registerActions(state, observation);
    }

    while (queue.length) {
      if (interrupted) { budgetHit = 'interrupted'; break; }
      if (Date.now() > deadline) { budgetHit = 'maxMillis'; break; }
      if (executed >= config.budget.maxActions) { budgetHit = 'maxActions'; break; }
      if (states.length >= config.budget.maxStates) { budgetHit = 'maxStates'; break; }

      if (sinceCheckpoint >= checkpointEvery) { persist(snapshot('incomplete')); sinceCheckpoint = 0; }
      sinceCheckpoint += 1;

      const item = queue.shift();
      const state = byId(item.stateId);
      const transition = transitions.find(entry => entry.id === item.transitionId);

      step += 1;
      lastAttempt = { screen: state.route, title: state.title, action: item.actionKey, transition: transition.id };
      const actionStartedAt = Date.now();
      const reached = await reachState(page, state);
      if (!reached.ok) {
        transition.status = 'blocked';
        transition.blockedReason = reached.reason;
        transition.ms = Date.now() - actionStartedAt;
        chargeState(state.id, transition.ms);
        trace(state, item.actionKey, transition);
        continue;
      }

      const blockedBefore = page.blockedNavigations.length;
      // Kept to tell a dead control from a live one that happens to stay put — see below.
      // Re-read after a fresh retry: its reload is network traffic the action did not cause.
      let completionsBefore = page.completions;
      let urlBefore = reached.observation && reached.observation.url;
      // Matching the screen's signature is not the same as standing on the screen the
      // action was harvested from. Two screens can share one signature, and an earlier
      // action that changed app state in place (a "lock all" that renames every row)
      // leaves the signature intact and the controls gone. Walking back without a reload
      // then fails every queued action on that screen — or worse, the CSS fallback finds
      // whatever now sits at the old position and files its destination under this
      // action. So an arrival without a reload resolves by name alone first; a miss buys
      // one fresh entry (reload and replay), and only then may the fallback answer. When
      // the screen cannot be re-entered fresh, the old walk and the fallback still run, so
      // an app that used to be served by CSS position is not made worse.
      const stale = !!reached.via;
      let clicked = await timed('act.click', () => page.click(item.actionKey, stale ? null : fallbackOf(transition, config)));
      if (!clicked.ok && clicked.reason === 'not-found' && stale) {
        let again = await timed('reach.fresh-retry', () => reachState(page, state, { fresh: true }));
        if (!again.ok) again = await reachState(page, state);
        if (again.ok) {
          completionsBefore = page.completions;
          urlBefore = again.observation && again.observation.url;
          clicked = await timed('act.click', () => page.click(item.actionKey, fallbackOf(transition, config)));
        }
      }
      if (clicked.via === 'css') transition.action.fallbackUsed = true;
      if (!clicked.ok) {
        transition.status = 'failed';
        transition.blockedReason = 'could not resolve the element: ' + missReason(clicked);
        transition.ms = Date.now() - actionStartedAt;
        chargeState(state.id, transition.ms);
        trace(state, item.actionKey, transition);
        continue;
      }
      executed += 1;

      const after = await timed('act.settle', () => page.settle());
      transition.ms = Date.now() - actionStartedAt;
      chargeState(state.id, transition.ms);
      const blockedNavigation = page.blockedNavigations[blockedBefore];
      if (blockedNavigation) {
        transition.status = 'blocked';
        transition.blockedReason = blockedNavigation.reason;
        await page.navigate(baseOrigin + (state.evidence.urlSample || '/'));
        await page.settle();
        continue;
      }
      let afterOrigin = null;
      try { afterOrigin = new URL(after.url).origin; } catch { afterOrigin = null; }
      if (afterOrigin && afterOrigin !== baseOrigin) {
        transition.status = 'blocked';
        transition.blockedReason = 'left-origin';
        trace(state, item.actionKey, transition);
        await page.navigate(baseOrigin + (byId(entrypoints[0])?.evidence.urlSample || '/'));
        continue;
      }

      const { state: target, isNew } = registerState(after);
      observeTarget(transition, target.id, { proved: true });
      transition.status = 'verified';
      // Same screen, same URL, and not one request went out: nothing happened. A refresh
      // or a retry also lands back on its own screen, but it reaches the server, and that
      // is the difference between an action worth knowing about and a dead control.
      if (target.id === state.id && after.url === urlBefore && page.completions === completionsBefore) {
        transition.inert = true;
      }
      transition.lastVerifiedAt = new Date().toISOString();
      transition.verifiedAtCommit = appInfo.commit;
      if (isNew) registerActions(target, after);
      trace(state, item.actionKey, transition);
    }
  } catch (error) {
    // Where it died is most of the diagnosis. `harvest script never became ready` is
    // true of a crashed tab, a download, a PDF and a page that simply loaded slowly,
    // and the message alone cannot tell them apart.
    let at = null;
    try { at = page ? await page.evaluateJson('({url:location.href,title:document.title,ready:!!(window.__screenMap&&window.__screenMap.ready)})') : null; }
    catch (probeFailure) { at = { unreachable: probeFailure.message }; }
    // The walk up to here is real work and still true. Keep it, labelled `crashed` so
    // nobody reads a half-map as a whole one, and say where it went.
    let partial = null;
    try { partial = persist(snapshot('crashed')); } catch { /* the error below matters more */ }
    try { if (page) await page.close(); } catch { /* closing anyway */ }
    await browser.close();
    fail(EXIT_ERROR, error.message, {
      lastAttempt,
      at,
      partialMap: partial,
      progress: { states: states.length, executed, queued: queue.length },
    });
  }

  const map = snapshot(budgetHit);

  try { if (page) await page.close(); } catch { /* closing anyway */ }
  await browser.close();
  persist(map);

  progress(`done: ${map.coverage.states} screens, ${executed} actions executed`
    + `, ${map.coverage.notExecuted} not executed${budgetHit ? ` (stopped on ${budgetHit})` : ''}`);

  out({
    ok: true, map: mapFile, report: join(config.__dir, 'map.md'),
    coverage: map.coverage, budgetHit, timing: map.run.timing,
    notExecuted: map.transitions.filter(isNotExecuted)
      .map(transition => ({ from: stateById(map, transition.from)?.route, action: transition.action.name, class: transition.class, reason: transition.blockedReason })),
    // Recorded edges are not re-walked; they are kept so a re-crawl does not erase them.
    ...(previous ? { carriedFromRecordings: lastCarried } : {}),
  });
}

// ---------- record ----------

async function commandRecord(options) {
  if (!options.config) fail(EXIT_ERROR, 'record requires --config <path>');
  let config;
  try { config = loadConfig(options.config); }
  catch (error) { fail(EXIT_ERROR, error.message); }
  assertHostAllowed(config.baseUrl, config.allowHosts);

  const launch = options.launch === true || options.launch === 'true';
  // `0` is a real request — "let the OS pick" — so it cannot fall through to the default.
  let port = 9222;
  if (options.port !== undefined && options.port !== true) {
    port = Number(options.port);
    if (String(options.port).trim() === '' || !Number.isInteger(port) || port < 0 || port > 65535) {
      fail(EXIT_ERROR, `invalid --port ${JSON.stringify(options.port)}; expected 0..65535`);
    }
  }
  if (port === 0 && !launch) fail(EXIT_ERROR, '--port 0 picks a free port for a browser this command opens; add --launch, or name the port of the running browser');
  let forMs = null;
  if (options.for !== undefined) {
    forMs = Number(options.for);
    if (options.for === true || String(options.for).trim() === '' || !Number.isFinite(forMs) || forMs <= 0) {
      fail(EXIT_ERROR, `invalid --for ${JSON.stringify(options.for)}; expected a positive number of milliseconds`);
    }
  }
  const quiet = options.quiet === true || options.quiet === 'true';
  const progress = line => { if (!quiet) process.stderr.write(line + '\n'); };

  const mapFile = join(config.__dir, 'map.json');
  const appInfo = gitInfo(mapFile);

  let seed = null;
  if (existsSync(mapFile)) {
    seed = migrateMap(JSON.parse(readFileSync(mapFile, 'utf8')));
    if (seed.schema !== SCHEMA_VERSION) {
      fail(EXIT_ERROR, `map schema ${seed.schema} is not supported by this build (expected ${SCHEMA_VERSION})`);
    }
    progress(`extending the map at ${mapFile} (${seed.states.length} screens)`);
  }

  const startedAt = new Date().toISOString();
  const registry = createRegistry({ config, seed, stamp: { source: 'record', commit: appInfo.commit } });

  let browser;
  try {
    // A launched browser is visible by default — somebody is meant to drive it. `--headless`
    // is for a driver that needs no window: a Playwright run in CI, or this skill's own
    // suite, where a real window's paint timing makes a scripted click land before layout.
    browser = launch
      ? await launchBrowser({
        headless: options.headless === true || options.headless === 'true',
        noSandbox: options.noSandbox === true, port,
      })
      : await connectBrowser({ port });
  } catch (error) {
    if (error instanceof SandboxRefused) fail(EXIT_REFUSED, error.message);
    fail(EXIT_ERROR, error.message);
  }

  // `--port 0` lets the OS pick, which is the only way to open a browser without risking
  // a port another worktree or session is already using — so the port that matters is the
  // one Chrome actually took, not the one that was asked for.
  const actualPort = launch ? browser.port : port;
  const endpoint = `http://127.0.0.1:${actualPort}`;
  if (options.endpointFile) {
    writeFileSync(resolve(process.cwd(), String(options.endpointFile)), endpoint + '\n');
  }

  if (launch) {
    progress(`opened a browser at ${endpoint}. Drive it from anywhere:`);
    progress(`  playwright:  chromium.connectOverCDP('${endpoint}')`);
    progress(`  dom-picker:  --port=${actualPort}`);
    progress(`  or just click. Stop with Ctrl-C, or --for <ms> where signals are unreliable.`);
  } else {
    progress(`attached to the browser at ${endpoint} (${browser.browser}). It will not be closed.`);
  }

  let interrupted = false;
  const onSigint = () => {
    if (interrupted) { process.stderr.write('interrupted twice — exiting now\n'); process.exit(130); }
    interrupted = true;
    progress('stopping — the map is being written');
  };
  process.on('SIGINT', onSigint);

  /**
   * The commit the map is judged against is deliberately *not* advanced by a recording.
   *
   * Freshness is still whole-map in this version, so writing today's commit here would
   * relabel every screen a crawl found weeks ago as current — laundering a stale map into
   * a fresh-looking one on the strength of having watched two clicks. The per-entry stamps
   * hold the real answer until freshness is computed from them.
   */
  const basisCommit = seed && seed.app ? seed.app.commit : appInfo.commit;

  const snapshot = stats => {
    const counts = statusCounts(registry.transitions);
    const finishedAt = new Date().toISOString();
    return {
      schema: SCHEMA_VERSION,
      app: { baseUrl: config.baseUrl, commit: basisCommit, dirty: appInfo.dirty, ...identityQueryField(config) },
      run: (seed && seed.run) || {
        id: 'run-' + startedAt.replace(/[-:.]/g, '').slice(0, 15),
        startedAt, finishedAt, kind: 'record', budgetHit: null, dialogs: [],
      },
      recordings: [
        ...((seed && seed.recordings) || []),
        { startedAt, finishedAt, commit: appInfo.commit, ...stats },
      ],
      states: registry.states,
      transitions: registry.transitions,
      entrypoints: registry.entrypoints,
      coverage: {
        states: registry.states.length,
        actionsSeen: registry.transitions.length,
        executed: (seed && seed.coverage && seed.coverage.executed) || 0,
        notExecuted: counts.notExecuted,
        verified: counts.verified, observed: counts.observed,
        unexplored: counts.unexplored, sampled: counts.sampled,
        blocked: counts.blocked, failed: counts.failed,
        frontier: (seed && seed.coverage && seed.coverage.frontier) || [],
      },
    };
  };

  const persist = map => {
    mkdirSync(config.__dir, { recursive: true });
    writeFileSync(mapFile, JSON.stringify(map, null, 2));
    writeFileSync(join(config.__dir, 'map.md'), renderMarkdown(map, freshnessOf(map, mapFile)));
    return mapFile;
  };

  const stats = newRecordStats();
  try {
    await recordSession({
      stats,
      cdp: browser.cdp,
      config, registry,
      allowHosts: config.allowHosts,
      forMs,
      targetId: typeof options.target === 'string' ? options.target : null,
      progress,
      // A recording is open-ended by nature: it ends when a person presses Ctrl-C, and
      // everything watched before that has to survive it.
      checkpoint: () => { try { persist(snapshot(stats)); } catch { /* the next one will do */ } },
      shouldStop: () => interrupted,
    });
  } catch (error) {
    stats.stoppedBy = 'crashed';
    try { persist(snapshot(stats)); } catch { /* the error below matters more */ }
    await browser.close();
    process.off('SIGINT', onSigint);
    fail(EXIT_ERROR, error.message, { partialMap: mapFile });
  }

  const map = snapshot(stats);
  // `close` is what encodes the ownership rule: a launched browser is shut down, an
  // attached one only has its socket dropped.
  await browser.close();
  process.off('SIGINT', onSigint);
  persist(map);

  progress(`done: ${stats.edges} edges observed, ${stats.states} new screens`
    + (stats.droppedActions ? `, ${stats.droppedActions} actions dropped` : ''));

  // The map is still written: what the other tabs showed is real.
  const uninstrumented = stats.uninstrumentedTabs > 0;
  out({
    ok: !uninstrumented, map: mapFile, report: join(config.__dir, 'map.md'),
    ...(uninstrumented ? { error: `${stats.uninstrumentedTabs} tab(s) opened during the session could not be recorded; their clicks are not in the map` } : {}),
    stoppedBy: stats.stoppedBy,
    observed: { edges: stats.edges, newStates: stats.states, observations: stats.observations, tabs: stats.sessions },
    // Never a footnote: an action that was dropped is a click the user made and the map
    // does not contain, and a host that was skipped is a page deliberately not recorded.
    droppedActions: stats.droppedActions,
    dropReasons: stats.dropReasons,
    skippedHosts: stats.skippedHosts,
    coverage: map.coverage,
    notes: [
      'Recorded edges are `observed`, not `verified`: each happened once and was never replayed.',
      'Freshness still reflects the commit the map was based on; a recording does not advance it.',
    ],
  });
  if (uninstrumented) process.exit(EXIT_ERROR);
}

/**
 * storage-state.json holds live session cookies. It is written next to the map, which is
 * meant to be committed, so the directory's `.gitignore` has to name it: created when
 * absent, and given the line when a user-written one lacks it.
 */
function writeStorageState(dir, state) {
  mkdirSync(dir, { recursive: true });
  ignoreStorageState(dir);
  writeFileSync(join(dir, 'storage-state.json'), JSON.stringify(state, null, 2));
}

async function runAuth(page, config, baseOrigin) {
  for (const step of config.auth.steps || []) {
    switch (step.kind) {
      case 'goto':
        await page.navigate(baseOrigin + authTarget(step.path || '/'));
        await page.settle();
        break;
      case 'fill':
        await page.fill(step.selector, String(step.value ?? ''));
        break;
      case 'click': {
        if (step.selector) {
          const clicked = await page.evaluateJson(
            `(()=>{const el=document.querySelector(${JSON.stringify(step.selector)});if(!el)return{ok:false};el.click();return{ok:true};})()`);
          if (!clicked?.ok) throw new Error(`auth step: no element matched ${step.selector}`);
        } else {
          // A login form's button is a `submit`, not a `click`, so the obvious step —
          // and the one this skill's own example writes — used to fail `not-found` on
          // the single most common auth flow there is. `actionKind` still pins it when
          // a screen holds both; without one, try the kinds a control can have.
          const kinds = step.actionKind ? [step.actionKind] : ['click', 'submit'];
          const keys = kinds.map(kind => `${kind}:${step.role || 'button'}:${step.name || ''}`);
          let clicked = { ok: false, reason: 'no keys tried' };
          for (const key of keys) {
            clicked = await page.click(key);
            if (clicked.ok) break;
          }
          if (!clicked.ok) throw new Error(`auth step: could not click ${keys.join(' or ')} (${clicked.reason})`);
        }
        await page.settle();
        break;
      }
      case 'wait':
        await sleep(Number(step.ms) || 500);
        break;
      case 'waitForPath': {
        const wanted = normalizePath(step.path);
        const deadline = Date.now() + (Number(step.timeoutMs) || 10000);
        let ok = false;
        while (Date.now() < deadline) {
          const observation = await page.observe().catch(() => null);
          if (observation && normalizePath(observation.pathname) === wanted) { ok = true; break; }
          await sleep(150);
        }
        if (!ok) throw new Error(`auth step: never reached ${wanted}`);
        break;
      }
      default:
        throw new Error(`unsupported auth step: ${JSON.stringify(step.kind)}`);
    }
  }
}

// ---------- queries ----------

/**
 * The one path `route` hands out and `verify` replays. Two copies of this search had
 * drifted: verify ignored `--from` and took an edge seen to land in two places, so it
 * could prove a path route would never have offered.
 *
 * `--from` starts at the route's page screen. An overlay at the same route (a menu left
 * open) is a different screen; starting there would hand back a path whose first step
 * assumes a dropdown the caller does not have open. Overlays are used only when the route
 * has no page screen at all.
 */
/**
 * `--to` takes a route or a state id. An app whose URL never moves has every screen at
 * `/`, so a route names nothing there; the id from `state`, `report` or `route --all`
 * is the only handle that picks one screen out.
 */
function screensNamed(map, value) {
  const byId = /^s\d+$/.test(String(value)) ? stateById(map, String(value)) : null;
  return byId ? [byId] : statesByRoute(map, value);
}

function noScreen(map, value) {
  const routes = map.states.map(state => state.route);
  const pageRoutes = map.states.filter(state => state.kind === 'page').map(state => state.route);
  const shared = new Set(pageRoutes).size < pageRoutes.length;
  fail(EXIT_NO_ANSWER, `no screen with route ${canonicalRoute(value, map.app?.identityQuery || [])}`, {
    known: [...new Set(routes)].sort(),
    hint: pathConversionHint(value)
      || (shared ? 'several screens share a route here; a state id (s3) from `state` or `route --all` names one' : undefined),
  });
}

/**
 * Whether `goto(urlSample)` opens this screen. Not for an overlay, and not when an
 * entrypoint has the same URL — on an app whose URL never moves, that goto lands on the
 * entrypoint instead.
 */
function openedByUrl(map, state) {
  if (!state || state.kind !== 'page') return false;
  if (map.entrypoints.includes(state.id)) return true;
  return !map.entrypoints.some(id => stateById(map, id)?.evidence?.urlSample === state.evidence?.urlSample);
}

function resolveRoute(map, options) {
  const targets = screensNamed(map, options.to);
  if (!targets.length) noScreen(map, options.to);

  let origins = map.entrypoints;
  if (options.from) {
    const fromStates = screensNamed(map, options.from);
    if (!fromStates.length) noScreen(map, options.from);
    const pages = fromStates.filter(state => state.kind === 'page');
    origins = (pages.length ? pages : fromStates).map(state => state.id);
  }

  const { best, evidence } = bestPath(map, targets, origins);
  // A path from a screen that is not an entrypoint starts with `goto` to that screen's URL,
  // which on a URL-less app — or for an overlay anywhere — is not that screen. Walk to the
  // origin first, so route and verify hand out something that runs from a fresh page.
  let unopenedOrigin = null;
  if (best && !openedByUrl(map, stateById(map, best.resolved.origin))) {
    const origin = stateById(map, best.resolved.origin);
    const lead = bestPath(map, [origin], map.entrypoints);
    if (lead.best) {
      best.resolved = { origin: lead.best.resolved.origin, path: [...lead.best.resolved.path, ...best.resolved.path] };
    } else {
      unopenedOrigin = { id: origin.id, route: origin.route, kind: origin.kind };
    }
  }
  if (!best) {
    // A path that exists but runs through a mutating step is still worth naming. The
    // caller cannot replay it, but they can decide to walk it once by hand — and
    // without this they would go looking for a screen the crawl already reached.
    let detour = null;
    for (const target of targets) {
      for (const origin of origins) {
        detour = detour || mutatingDetour(map, target.id, options.from ? origin : null);
      }
    }
    fail(EXIT_NO_ANSWER, `no safe path to ${targets.length === 1 && targets[0].id === options.to ? options.to : canonicalRoute(options.to)}`, {
      hint: detour
        ? 'the screen was reached during the crawl, but only through a step that is not reproducible; walk it by hand or re-crawl with a policy that makes that step safe'
        : 'the screen exists in the map but no verified transition chain reaches it',
      mutatingPath: detour || undefined,
    });
  }
  return { best, evidence, unopenedOrigin };
}

/** Said wherever a path is handed out whose first `goto` does not open the screen it starts from. */
function unopenedOriginNote(origin) {
  return `Step 1 opens a URL that does not show \`${origin.route}\` (${origin.id}, ${origin.kind}), and no safe path`
    + ' from an entrypoint reaches it. Bring the page to that screen yourself before step 2.';
}

/**
 * A proved route first, always. Only when there is none does a route built from a
 * recording become the answer — and then it is labelled, never quietly substituted.
 * `proofOnly` holds an edge seen to lead two different places out of that first pass:
 * it was verified, and it still cannot be promised.
 */
function bestPath(map, targets, origins) {
  const search = (statuses, extra = {}) => {
    let found = null;
    for (const target of targets) {
      for (const origin of origins) {
        const resolved = pathFromEntrypoints(map, target.id, origin,
          { ...(statuses ? { statuses } : {}), ...extra });
        if (resolved && (!found || resolved.path.length < found.resolved.path.length)) found = { target, resolved };
      }
    }
    return found;
  };
  const proved = search(null, { proofOnly: true });
  if (proved) return { best: proved, evidence: 'verified' };
  const observed = search(VERIFIED_OR_OBSERVED);
  if (observed) return { best: observed, evidence: 'observed' };
  return { best: null, evidence: null };
}

const mutatingStepCount = path => path.filter(transition => transition.class !== 'safe').length;

const MUTATING_REPLAY_NOTE = 'This map was crawled with actionPolicy.replayMutating, and a path here presses'
  + ' controls the policy could not prove safe. Replay it only against the disposable environment it was'
  + ' built for; against real data each replay repeats whatever those controls change.';

/**
 * Every screen with the path that reaches it — the input a caller needs to visit each
 * screen once (a screenshot per screen, a smoke pass) without asking screen by screen.
 * Unreachable screens stay in the list with the reason, so a visit loop cannot quietly
 * cover less than the map holds.
 */
function routeAll(map, freshness) {
  const reach = reachability(map);
  const screens = map.states.map(state => {
    const { best, evidence } = bestPath(map, [state], map.entrypoints);
    const base = {
      id: state.id, route: state.route, title: state.title, kind: state.kind,
      ...(state.titleIsSample ? { titleIsSample: true } : {}),
    };
    if (!best) {
      return { ...base, reachable: false,
        reason: mutatingDetour(map, state.id, null)
          ? 'reached only through a step that is not reproducible'
          : 'no verified transition chain reaches it' };
    }
    const steps = routeToSteps(map, best.resolved, map.app.baseUrl);
    return {
      ...base, reachable: true, evidence,
      ...(best.resolved.path.some(transition => transition.nondeterministic) ? { unstable: true } : {}),
      ...(reach.oneWay.includes(state.id) ? { oneWay: true } : {}),
      ...(mutatingStepCount(best.resolved.path) ? { mutatingSteps: mutatingStepCount(best.resolved.path) } : {}),
      steps,
      playwright: steps.map(step => step.playwright).join('\n'),
    };
  });
  return {
    ok: true,
    confidence: freshness.status, freshness,
    counts: {
      screens: screens.length,
      reachable: screens.filter(screen => screen.reachable).length,
      observedOnly: screens.filter(screen => screen.evidence === 'observed').length,
    },
    screens,
    notes: [
      'Run each entry in a fresh page: every path starts from an entrypoint, so state left by the previous screen is not assumed.',
      ...(screens.some(screen => screen.mutatingSteps) ? [MUTATING_REPLAY_NOTE] : []),
      ...(freshness.status === 'stale'
        ? ['The app has changed since this map was crawled. A path that fails is stale, not proof the screen is gone.']
        : []),
    ],
  };
}

function commandRoute(options) {
  if (options.all) {
    const { map, path } = loadMap(options);
    out(routeAll(map, freshnessOf(map, path)));
    return;
  }
  if (!options.to) fail(EXIT_ERROR, 'route requires --to <route|state id> or --all');
  const { map, path } = loadMap(options);
  const { best, evidence, unopenedOrigin } = resolveRoute(map, options);
  const originNote = unopenedOrigin ? [unopenedOriginNote(unopenedOrigin)] : [];

  const freshness = freshnessOf(map, path);
  const steps = routeToSteps(map, best.resolved, map.app.baseUrl);
  const mcp = routeToMcpSteps(map, best.resolved, map.app.baseUrl);
  // Handing back a way in without saying there is no way out answers half the question.
  const oneWayNote = reachability(map).oneWay.includes(best.target.id)
    ? [`\`${best.target.route}\` is one-way: the map holds no safe click path back to an entrypoint.`
      + ' Plan the exit — a direct navigation, or a step the crawl was not allowed to press — before walking in.']
    : [];
  // A step that has landed on more than one screen is in the answer only because nothing
  // steadier exists. Naming it is the difference between a route the caller watches and
  // one that fails three steps in with no idea which step was the weak one.
  const unstableNote = best.resolved.path
    .map((transition, index) => ({ transition, index }))
    .filter(entry => entry.transition.nondeterministic)
    .map(entry => `Step ${entry.index + 1} (${entry.transition.action?.name || entry.transition.action?.key || entry.transition.id})`
      + ' has been seen to land on more than one screen. Check where you actually are after it'
      + ' rather than assuming the rest of the path still applies.');
  const mutatingNote = mutatingStepCount(best.resolved.path) ? [MUTATING_REPLAY_NOTE] : [];
  if (options.format === 'mcp') {
    out({
      ok: true,
      to: best.target.route, title: best.target.title,
      confidence: freshness.status, evidence,
      mcp,
      ...(unopenedOrigin ? { unopenedOrigin } : {}),
      notes: [
        '`ref` cannot be precomputed: it is minted per snapshot. Take each `browser_snapshot`, find the element matching `match`, and pass that ref to `browser_click`.',
        ...originNote,
        ...unstableNote,
        ...mutatingNote,
        ...oneWayNote,
      ],
    });
    return;
  }
  out({
    ok: true,
    to: best.target.route, title: best.target.title, kind: best.target.kind,
    // Two independent axes, kept apart on purpose. `confidence` is about the app moving
    // underneath the map; `evidence` is about how the map learned this path in the first
    // place. A fresh map can still hand back a route nobody ever replayed.
    confidence: freshness.status, freshness, evidence,
    steps,
    playwright: steps.map(step => step.playwright).join('\n'),
    mcp,
    ...(unopenedOrigin ? { unopenedOrigin } : {}),
    notes: [
      ...originNote,
      ...(freshness.status === 'stale'
        ? ['The app has changed since this map was crawled. If any step fails, discard this route and re-crawl or explore directly.']
        : []),
      ...(evidence === 'observed'
        ? ['No proved route exists. This path was observed once during a recorded session and never replayed, so it is a report of what happened, not a guarantee that it repeats. Say so when passing it on, and invalidate the step that fails.']
        : []),
      ...unstableNote,
      ...mutatingNote,
      ...oneWayNote,
    ],
  });
}

function commandState(options) {
  if (!options.route) fail(EXIT_ERROR, 'state requires --route <route>');
  const { map } = loadMap(options);
  const found = statesByRoute(map, options.route);
  if (!found.length) {
    fail(EXIT_NO_ANSWER, `no screen with route ${canonicalRoute(options.route)}`, {
      known: [...new Set(map.states.map(state => state.route))].sort(),
      hint: pathConversionHint(options.route) || undefined,
    });
  }
  out({
    ok: true,
    states: found.map(state => ({
      ...state,
      entrypoint: map.entrypoints.includes(state.id),
      outgoing: transitionsFrom(map, state.id).length,
    })),
  });
}

function commandActions(options) {
  if (!options.route) fail(EXIT_ERROR, 'actions requires --route <route>');
  const { map } = loadMap(options);
  const found = statesByRoute(map, options.route);
  if (!found.length) {
    fail(EXIT_NO_ANSWER, `no screen with route ${canonicalRoute(options.route)}`,
      { hint: pathConversionHint(options.route) || undefined });
  }
  out({
    ok: true,
    screens: found.map(state => ({
      id: state.id, route: state.route, title: state.title, kind: state.kind,
      actions: transitionsFrom(map, state.id).map(transition => ({
        transition: transition.id,
        kind: transition.action.kind,
        role: transition.action.role,
        name: transition.action.name,
        class: transition.class,
        classifiedBy: transition.classifiedBy,
        status: transition.status,
        blockedReason: transition.blockedReason,
        to: transition.to ? stateById(map, transition.to)?.route : null,
        nondeterministic: transition.nondeterministic || undefined,
        alsoSeenAt: transition.nondeterministic
          ? (transition.toAlternatives || []).map(id => stateById(map, id)?.route || id)
          : undefined,
        playwright: transition.action.kind === 'history'
          ? 'await page.goBack()'
          : playwrightExpr(transition.action),
      })),
    })),
  });
}

function commandStatus(options) {
  const { map, path } = loadMap(options);
  const freshness = freshnessOf(map, path);
  const notExecuted = map.transitions.filter(isNotExecuted);
  // Derived on read, never stored: a reachability field on disk is one more thing that can
  // disagree with the transitions it was computed from.
  const { oneWay, isolated } = reachability(map);
  out({
    ok: true,
    status: freshness.status,
    detail: freshness.detail,
    mapCommit: freshness.mapCommit,
    appCommit: freshness.appCommit,
    crawledAt: map.run?.finishedAt || null,
    states: map.states.length,
    transitions: map.transitions.length,
    notExecuted: notExecuted.length,
    oneWay: oneWay.length,
    isolated: isolated.length,
    budgetHit: map.run?.budgetHit || null,
    map: path,
  });
}

function commandReport(options) {
  const { map, path } = loadMap(options);
  const target = options.out ? resolve(process.cwd(), options.out) : join(dirname(path), 'map.md');
  writeFileSync(target, renderMarkdown(map, freshnessOf(map, path)));
  out({ ok: true, report: target });
}

function commandInvalidate(options) {
  if (!options.transition) fail(EXIT_ERROR, 'invalidate requires --transition <id>');
  const { map, path } = loadMap(options);
  const transition = map.transitions.find(entry => entry.id === options.transition);
  if (!transition) fail(EXIT_NO_ANSWER, `no transition ${options.transition}`);

  const before = { states: map.states.length, transitions: map.transitions.length };
  transition.status = 'failed';
  transition.blockedReason = options.reason ? String(options.reason) : 'invalidated during use';
  transition.invalidatedAt = new Date().toISOString();
  writeFileSync(path, JSON.stringify(map, null, 2));
  // map.md is the human copy of the same graph; left alone it would keep offering the
  // step just invalidated.
  const report = join(dirname(path), 'map.md');
  writeFileSync(report, renderMarkdown(map, freshnessOf(map, path)));

  // Only `crawl` may add to the map; live use downgrades and nothing else.
  out({ ok: true, transition: transition.id, status: transition.status, unchanged: before, report });
}

// ---------- verify ----------

async function commandVerify(options) {
  if (!options.to) fail(EXIT_ERROR, 'verify requires --to <route|state id>');
  const { map, path } = loadMap(options);
  // A recorded path is the one most worth replaying: it is the only kind the map holds
  // that has never been proved. `resolveRoute` falls back to it the way `route` does, so
  // verify replays exactly the path route would hand out.
  const { best, evidence, unopenedOrigin } = resolveRoute(map, options);
  // A replayMutating map hands out paths that press mutating controls. Pressing them is a
  // decision about the environment verify points at now, which may not be the disposable
  // one the map was built against — so it takes the same flag the crawl did.
  const mutatingSteps = mutatingStepCount(best.resolved.path);
  if (mutatingSteps && !(options.allowMutating === true || options.allowMutating === 'true')) {
    fail(EXIT_REFUSED, `this path presses ${mutatingSteps} mutating control(s); re-run with --allow-mutating against a disposable environment`, {
      steps: best.resolved.path.filter(transition => transition.class !== 'safe')
        .map(transition => transition.action?.name || transition.action?.key),
      note: MUTATING_REPLAY_NOTE,
    });
  }

  const configPath = options.config ? options.config : join(dirname(path), 'config.json');
  let config;
  try { config = loadConfig(configPath); }
  catch (error) { fail(EXIT_ERROR, error.message); }
  const baseUrl = assertHostAllowed(config.baseUrl, config.allowHosts);

  const browser = await launchBrowser({ headless: options.headed !== true, noSandbox: options.noSandbox === true });
  let page;
  try {
    page = await Page.open(browser.cdp, {
      viewport: config.viewport, storageSeed: config.storageSeed, allowedOrigin: baseUrl.origin,
    });
    const storagePath = join(dirname(path), 'storage-state.json');
    const origin = stateById(map, best.resolved.origin);
    let loaded = await page.navigate(baseUrl.origin + (origin?.evidence.urlSample || '/'));
    if (existsSync(storagePath)) {
      await page.applyStorageState(JSON.parse(readFileSync(storagePath, 'utf8')));
      loaded = await page.navigate(baseUrl.origin + (origin?.evidence.urlSample || '/'));
    }
    if (loaded.status >= 400) {
      out({ ok: false, reached: false, failedAt: 'goto', reason: `the start page answered HTTP ${loaded.status}`, walked: [] });
      await page.close(); await browser.close();
      process.exit(EXIT_NO_ANSWER);
    }

    let observation = await page.settle();
    const walked = [];
    for (const transition of best.resolved.path) {
      const blockedBefore = page.blockedNavigations.length;
      const clicked = await page.click(transition.action.key, fallbackOf(transition, config));
      if (!clicked.ok) {
        out({ ok: false, reached: false, failedAt: transition.id, reason: missReason(clicked), walked });
        await page.close(); await browser.close();
        process.exit(EXIT_NO_ANSWER);
      }
      observation = await page.settle();
      const blocked = page.blockedNavigations[blockedBefore];
      if (blocked) {
        out({ ok: false, reached: false, failedAt: transition.id, reason: blocked.reason, walked });
        await page.close(); await browser.close();
        process.exit(EXIT_NO_ANSWER);
      }
      walked.push({ transition: transition.id, action: transition.action.name, at: observation.pathname });
    }

    const arrived = stateKey(routeTemplate(observation.pathname, config, observation.search), fingerprintSignature(observation.fingerprint, config));
    const expected = stateKey(best.target.route, best.target.signature);
    const reached = arrived === expected;
    out({
      ok: reached, reached, to: best.target.route, evidence,
      ...(unopenedOrigin ? { unopenedOrigin, originNote: unopenedOriginNote(unopenedOrigin) } : {}),
      landedOn: observation.pathname, steps: walked.length, walked,
      detail: reached ? 'the stored route still works' : 'the route no longer lands on the mapped screen',
      // Replaying does not write. Saying what a successful replay would have earned is the
      // honest half of that: the map still calls these edges `observed`.
      note: evidence === 'observed'
        ? (reached
          ? 'This path was only ever watched, and it has now been replayed once by hand. The map still records it as observed — nothing here writes to it.'
          : 'This path was only ever watched, and it did not reproduce. Run invalidate on the failing transition so the map stops offering it.')
        : undefined,
    });
    await page.close();
    await browser.close();
    process.exit(reached ? EXIT_OK : EXIT_NO_ANSWER);
  } catch (error) {
    try { if (page) await page.close(); } catch { /* closing anyway */ }
    await browser.close();
    fail(EXIT_ERROR, error.message);
  }
}

// ---------- entry ----------

const options = normalizeRouteFlags(parseArgs(process.argv.slice(2)));
const command = options._[0];

try {
  switch (command) {
    case 'crawl': await commandCrawl(options); break;
    case 'record': await commandRecord(options); break;
    case 'route': commandRoute(options); break;
    case 'state': commandState(options); break;
    case 'actions': commandActions(options); break;
    case 'status': commandStatus(options); break;
    case 'report': commandReport(options); break;
    case 'invalidate': commandInvalidate(options); break;
    case 'verify': await commandVerify(options); break;
    default:
      fail(EXIT_ERROR, `unknown command: ${command || '(none)'}`,
        { commands: ['crawl', 'record', 'route', 'state', 'actions', 'status', 'verify', 'report', 'invalidate'] });
  }
} catch (error) {
  fail(EXIT_ERROR, error && error.message ? error.message : String(error));
}
