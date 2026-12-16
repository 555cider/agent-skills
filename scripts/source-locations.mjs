import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const exact = (...names) => new RegExp(`^(?:${names.join('|')})$`);
const BOX_SIDES = '(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?';

const TEXT_COLOR = { property: 'color', names: exact('color'), inherited: true };
const PAINT = { property: 'background-color', names: exact('background', 'background-color', 'background-image'), paint: true };
const OWN_BACKGROUND = { property: 'background-color', names: exact('background', 'background-color', 'background-image') };
const BORDER_COLOR = { property: 'border-color', names: new RegExp(`^border${BOX_SIDES}(?:-color)?$`) };
const WIDTH = { property: 'width', names: exact('width', 'inline-size') };
const MIN_WIDTH = { property: 'min-width', names: exact('min-width', 'min-inline-size') };
const MAX_WIDTH = { property: 'max-width', names: exact('max-width', 'max-inline-size') };
const HEIGHT = { property: 'height', names: exact('height', 'block-size') };
const MIN_HEIGHT = { property: 'min-height', names: exact('min-height', 'min-block-size') };
const MAX_HEIGHT = { property: 'max-height', names: exact('max-height', 'max-block-size') };
const OVERFLOW = { property: 'overflow', names: exact('overflow', 'overflow-x', 'overflow-y', 'overflow-inline', 'overflow-block') };
const FLEX = { property: 'flex', names: exact('flex', 'flex-basis', 'flex-grow', 'flex-shrink') };
const PADDING = { property: 'padding', names: new RegExp(`^padding${BOX_SIDES}$`) };
const FOCUS = ['focus', 'focus-visible'];

export const RULE_PROPERTIES = {
  effectiveContrast: { properties: [TEXT_COLOR, PAINT] },
  placeholderContrast: { properties: [{ ...TEXT_COLOR, pseudo: 'placeholder' }, PAINT] },
  nonTextContrast: { properties: [BORDER_COLOR, OWN_BACKGROUND, TEXT_COLOR] },
  inlineLinkAffordance: { properties: [TEXT_COLOR, { property: 'text-decoration-line', names: exact('text-decoration', 'text-decoration-line') }] },
  horizontalOverflow: { node: finding => finding.measured?.topOffenders?.[0]?.selector, properties: [WIDTH, MIN_WIDTH, { property: 'white-space', names: exact('white-space', 'text-wrap-mode') }] },
  ancestorCollapse: { node: finding => finding.measured?.breakAt, properties: [HEIGHT, MAX_HEIGHT, FLEX, OVERFLOW] },
  textClip: { properties: [WIDTH, MAX_WIDTH, HEIGHT, MAX_HEIGHT, OVERFLOW, { property: 'white-space', names: exact('white-space', 'text-wrap-mode') }] },
  targetSizeMinimum: { properties: [WIDTH, HEIGHT, MIN_WIDTH, MIN_HEIGHT, PADDING] },
  brokenOrDistortedMedia: { properties: [WIDTH, HEIGHT, { property: 'object-fit', names: exact('object-fit') }, { property: 'aspect-ratio', names: exact('aspect-ratio') }] },
  focusIndicatorMissing: { states: FOCUS, properties: [{ property: 'outline', names: exact('outline', 'outline-style', 'outline-width') }, { property: 'box-shadow', names: exact('box-shadow') }] },
  focusIndicatorContrast: { states: FOCUS, properties: [{ property: 'outline-color', names: exact('outline', 'outline-color') }, BORDER_COLOR, { property: 'box-shadow', names: exact('box-shadow') }] },
  hoverStateContrast: { states: ['hover'], stateNode: finding => finding.measured?.target, properties: [TEXT_COLOR, PAINT] },
  reducedMotionIgnored: { properties: [{ property: 'animation', names: exact('animation', 'animation-name', 'animation-duration', 'animation-iteration-count') }] },
};

export function sourceProbeSettings(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('sourceProbe must be an object');
  const maxPerRule = Number(config.maxPerRule ?? 10);
  if (!Number.isInteger(maxPerRule) || maxPerRule < 0 || maxPerRule > 1000) throw new Error('sourceProbe.maxPerRule must be an integer between 0 and 1000');
  if (config.root != null && (typeof config.root !== 'string' || !config.root.trim())) throw new Error('sourceProbe.root must be a non-empty path');
  const root = resolve(config.root ?? '.');
  if (!existsSync(root)) throw new Error(`sourceProbe.root not found: ${root}`);
  return { maxPerRule, root };
}

const SOURCE_EXTENSIONS = ['js', 'jsx', 'ts', 'tsx', 'cjs', 'cjsx', 'cts', 'ctsx', 'mjs', 'mjsx', 'mts', 'mtsx',
  'css', 'scss', 'sass', 'less', 'vue', 'svelte', 'htm', 'html', 'mdx'];
const SOURCE_PATTERN = new RegExp(`\\.(?:${SOURCE_EXTENSIONS.join('|')})$`);
const fileLists = new Map();

function repoFiles(root) {
  if (!fileLists.has(root)) {
    const git = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    let listing = null;
    if (git.status === 0) {
      const files = git.stdout.split('\0').filter(Boolean).map(path => path.replace(/\\/g, '/'))
        .filter(path => SOURCE_PATTERN.test(path) && !/^(?:node_modules|\.git|dist|build|\.next|out|coverage)\//.test(path));
      let real = root;
      try { real = realpathSync(root); } catch {}
      listing = { root: real, files, fileSet: new Set(files) };
    }
    fileLists.set(root, listing);
  }
  return fileLists.get(root);
}

function normalizePath(repoRoot, path) {
  const absolute = isAbsolute(path) ? path : resolve(repoRoot, path);
  const rel = relative(repoRoot, absolute).split(sep).join('/');
  if (!rel || rel === '.' || rel.startsWith('../') || rel === '..') return null;
  return rel;
}

export function suffixHint(value, { root, files, fileSet }) {
  if (!value) return null;
  let decoded = String(value);
  try { decoded = decodeURIComponent(decoded); } catch { /* keep original */ }
  decoded = decoded.replace(/^webpack(?:-internal)?:\/\/[^/]*/, '/').replace(/^file:\/\//, '').replace(/^https?:\/\/[^/]+/, '')
    .replace(/^\/@fs\//, '/');
  decoded = decoded.split(/[?#]/)[0].replace(/\\/g, '/').replace(/\/(?:\.\/)+/g, '/').replace(/\/{2,}/g, '/');
  const native = decoded.replace(/^\/(?=[A-Za-z]:\/)/, '');
  if (isAbsolute(native)) {
    const exact = normalizePath(root, native);
    if (exact && fileSet.has(exact)) return exact;
  }
  const tail = decoded.startsWith('/') ? decoded : `/${decoded}`;
  const matches = files.filter(file => tail.endsWith(`/${file}`) || `/${file}`.endsWith(tail));
  if (matches.length > 1) {
    const rooted = matches.find(file => `/${file}` === tail);
    if (rooted) return rooted;
  }
  if (matches.length) return matches.length === 1 ? matches[0] : null;
  const base = decoded.split('/').pop();
  const basenameMatches = files.filter(file => file.split('/').pop() === base);
  return basenameMatches.length === 1 ? basenameMatches[0] : null;
}

const OBJECT_GROUP = 'ui-audit-source';
const PAINT_OWNER = 'function(el){for(var o=el;o;o=o.parentElement){var s=getComputedStyle(o);if(s.backgroundImage&&s.backgroundImage!=="none")return o;var c=s.backgroundColor||"";if(c&&c!=="transparent"&&!/,\\s*0\\)$/.test(c)&&!/\\/\\s*0\\)$/.test(c))return o;}return null;}';

function styleEntries(inlineStyle, rules) {
  const entries = (rules || []).map(match => ({ style: match.rule.style, rule: match.rule }));
  if (inlineStyle) entries.push({ style: inlineStyle, rule: null });
  return entries;
}

function winningDeclaration(entries, names) {
  let best = null;
  for (const entry of entries) {
    const properties = entry.style?.cssProperties || [];
    const written = properties.some(property => property.range);
    for (const property of properties) {
      if (!names.test(property.name) || property.disabled || property.parsedOk === false) continue;
      if (written && !property.range) continue;
      if (best && best.property.important && !property.important) continue;
      best = { property, entry };
    }
  }
  return best;
}

function cascade(matched, names, inherited) {
  const own = winningDeclaration(styleEntries(matched.inlineStyle, matched.matchedCSSRules), names);
  if (own && !/^(?:inherit|unset)$/i.test(own.property.value.trim())) return { ...own, element: 'self' };
  if (!inherited) return null;
  for (const ancestor of matched.inherited || []) {
    const found = winningDeclaration(styleEntries(ancestor.inlineStyle, ancestor.matchedCSSRules), names);
    if (found && !/^(?:inherit|unset)$/i.test(found.property.value.trim())) return { ...found, element: 'ancestor' };
  }
  return null;
}

class SourceSession {
  constructor(cdp, sessionId, settings) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.settings = settings;
    this.sheets = new Map();
    this.owners = new Map();
    this.nodes = new Map();
    this.matched = new Map();
    this.documentUrl = null;
    this.calls = 0;
  }

  send(method, params = {}) {
    this.calls++;
    return this.cdp.send(method, params, this.sessionId);
  }

  async start() {
    this.stopSheets = this.cdp.listen('CSS.styleSheetAdded', this.sessionId, ({ header }) => this.sheets.set(header.styleSheetId, header));
    await this.send('DOM.enable');
    await this.send('CSS.enable');
    const documentNode = await this.send('DOM.getDocument', { depth: 0 });
    this.documentUrl = documentNode.root?.documentURL || null;
  }

  async stop() {
    if (this.stopSheets) this.stopSheets();
    try { await this.send('Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }); } catch {}
    try { await this.send('CSS.disable'); } catch {}
  }

  async nodeId(selector, mode = 'self') {
    const key = `${mode}|${selector}`;
    if (this.nodes.has(key)) return this.nodes.get(key);
    let nodeId = null;
    const expression = `(()=>{let el=null;try{el=document.querySelector(${JSON.stringify(selector)});}catch(e){return null;}return ${mode === 'paint' ? `el&&(${PAINT_OWNER})(el)` : 'el'};})()`;
    const evaluated = await this.send('Runtime.evaluate', { expression, objectGroup: OBJECT_GROUP });
    if (evaluated.result?.subtype === 'node' && evaluated.result.objectId) {
      nodeId = (await this.send('DOM.requestNode', { objectId: evaluated.result.objectId })).nodeId || null;
    }
    this.nodes.set(key, nodeId);
    return nodeId;
  }

  async placeholderNodeId(nodeId) {
    const described = await this.send('DOM.describeNode', { nodeId, depth: 1, pierce: true });
    for (const root of described.node?.shadowRoots || []) {
      const child = (root.children || []).find(node => {
        const attributes = node.attributes || [];
        for (let index = 0; index < attributes.length; index += 2) {
          if (attributes[index] === 'pseudo' && /placeholder/.test(attributes[index + 1])) return true;
        }
        return false;
      });
      if (child) return (await this.send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [child.backendNodeId] })).nodeIds?.[0] || null;
    }
    return null;
  }

  async matchedStyles(nodeId) {
    if (!this.matched.has(nodeId)) this.matched.set(nodeId, this.send('CSS.getMatchedStylesForNode', { nodeId }));
    return this.matched.get(nodeId);
  }

  async owner(backendNodeId) {
    if (!this.owners.has(backendNodeId)) {
      this.owners.set(backendNodeId, this.send('DOM.describeNode', { backendNodeId }).then(result => {
        const attributes = result.node?.attributes || [];
        const named = {};
        for (let index = 0; index < attributes.length; index += 2) named[attributes[index]] = attributes[index + 1];
        return { tag: result.node?.nodeName || '', viteId: named['data-vite-dev-id'] || null };
      }).catch(() => ({ tag: '', viteId: null })));
    }
    return this.owners.get(backendNodeId);
  }

  repoPath(value) {
    const listing = repoFiles(this.settings.root);
    return listing && value ? suffixHint(value, listing) : null;
  }

  async location(found) {
    const { property, entry } = found;
    const out = { property: property.name, value: property.value.replace(/\s*!\s*important\s*$/i, '') };
    if (property.important) out.important = true;
    if (!entry.rule) {
      out.origin = 'inline-style';
      if (this.documentUrl) out.url = this.documentUrl;
      const path = this.repoPath(this.documentUrl);
      if (path) out.path = path;
      return out;
    }
    out.ruleSelector = entry.rule.selectorList?.text || '';
    const header = this.sheets.get(entry.rule.styleSheetId) || {};
    const range = property.range;
    if (header.isConstructed) {
      out.origin = 'constructed';
      return out;
    }
    const owner = header.ownerNode != null ? await this.owner(header.ownerNode) : { tag: '', viteId: null };
    let url = header.sourceURL || null;
    let line = range ? range.startLine + 1 : null;
    let column = range ? range.startColumn + 1 : null;
    if (owner.tag === 'STYLE') {
      out.origin = 'style-element';
      if (header.isInline && range) {
        line = header.startLine + range.startLine + 1;
        column = (range.startLine === 0 ? header.startColumn : 0) + range.startColumn + 1;
      } else if (owner.viteId) {
        url = owner.viteId;
      } else {
        url = null;
        line = null;
        column = null;
      }
    } else {
      out.origin = 'stylesheet';
    }
    if (url) out.url = url;
    const path = this.repoPath(url);
    if (path) out.path = path;
    if (line != null) { out.line = line; out.column = column; }
    if (header.sourceMapURL) out.sourceMapURL = header.sourceMapURL;
    return out;
  }

  async describe(found, matched) {
    const out = await this.location(found);
    if (found.element === 'ancestor') out.element = 'ancestor';
    const token = /var\(\s*(--[\w-]+)/.exec(found.property.value);
    if (token) {
      const definition = cascade(matched, exact(token[1].replace(/[-]/g, '\\-')), true);
      if (definition && definition.entry.rule?.origin !== 'user-agent') out.token = await this.location(definition);
    }
    return out;
  }

  async lookup(finding, spec) {
    const source = [];
    const target = spec.node ? spec.node(finding) : finding.selector;
    if (!target) return source;
    const selfId = await this.nodeId(target);
    if (!selfId) return source;
    for (const entry of spec.properties) {
      let nodeId = selfId;
      if (entry.paint) nodeId = await this.nodeId(target, 'paint');
      else if (entry.pseudo === 'placeholder') nodeId = await this.placeholderNodeId(selfId);
      if (!nodeId) continue;
      const matched = await this.matchedStyles(nodeId);
      const found = cascade(matched, entry.names, !!entry.inherited);
      if (!found || found.entry.rule?.origin === 'user-agent') continue;
      const described = await this.describe(found, matched);
      if (entry.paint && nodeId !== selfId) described.element = 'ancestor';
      if (target !== finding.selector) described.node = target;
      source.push(described);
    }
    return source;
  }

  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || 'page evaluation failed');
    return response.result?.value;
  }

  async forced(selector, states, run) {
    const nodeId = await this.nodeId(selector);
    if (!nodeId) return;
    await this.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: states });
    try { await run(); }
    finally { try { await this.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }); } catch {} }
  }

  async hovered(selector, run) {
    const point = await this.evaluate(`(()=>{let el=null;try{el=document.querySelector(${JSON.stringify(selector)});}catch(e){return null;}if(!el)return null;const scroll={x:window.scrollX,y:window.scrollY};el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});const r=el.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);return hit&&(hit===el||el.contains(hit))?{x,y,scroll}:{scroll,covered:true};})()`);
    if (!point) return;
    try {
      if (point.covered) return;
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await this.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
      await run();
    } finally {
      try {
        const neutral = await this.evaluate('window.__uiAuditPointerProbe&&window.__uiAuditPointerProbe.neutralPoint()||{x:0,y:0}');
        await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: neutral.x, y: neutral.y });
        await this.send('Runtime.evaluate', { expression: `window.scrollTo(${point.scroll.x},${point.scroll.y})` });
      } catch {}
    }
  }

  resetCaches() {
    this.nodes.clear();
    this.matched.clear();
  }
}

export async function attachSourceLocations(cdp, sessionId, findings, settings) {
  const proof = { status: 'not-applicable', looked: 0, located: 0, overCap: 0, maxPerRule: settings.maxPerRule };
  if (!settings.maxPerRule) return { ...proof, reason: 'sourceProbe.maxPerRule is 0' };
  const groups = new Map();
  const perRule = new Map();
  for (const finding of findings) {
    const spec = RULE_PROPERTIES[finding.rule];
    if (!spec || !finding.selector) continue;
    const key = `${finding.rule}|${finding.selector}`;
    if (!groups.has(key)) {
      const count = perRule.get(finding.rule) || 0;
      if (count >= settings.maxPerRule) { proof.overCap++; groups.set(key, null); continue; }
      perRule.set(finding.rule, count + 1);
      groups.set(key, { finding, spec, members: [] });
    }
    const group = groups.get(key);
    if (group) group.members.push(finding);
  }
  const work = [...groups.values()].filter(Boolean);
  if (!work.length) return proof;
  const session = new SourceSession(cdp, sessionId, settings);
  const errors = [];
  try {
    await session.start();
  } catch (error) {
    await session.stop();
    return { ...proof, status: 'error', reason: String(error && error.message || error) };
  }
  try {
    const plain = work.filter(group => !group.spec.states);
    const forced = work.filter(group => group.spec.states);
    for (const group of plain) await resolveGroup(session, group, errors);
    for (const group of forced) {
      session.resetCaches();
      const stateTarget = (group.spec.stateNode && group.spec.stateNode(group.finding)) || group.finding.selector;
      try {
        if (group.spec.states.includes('hover')) await session.hovered(stateTarget, () => resolveGroup(session, group, errors));
        else await session.forced(stateTarget, group.spec.states, () => resolveGroup(session, group, errors));
      } catch (error) {
        errors.push(String(error && error.message || error));
      }
    }
  } finally {
    await session.stop();
  }
  for (const group of work) {
    proof.looked++;
    if (group.source?.length) proof.located++;
  }
  proof.status = 'checked';
  proof.calls = session.calls;
  proof.pathRoot = repoFiles(settings.root) ? settings.root : null;
  if (errors.length) { proof.errors = errors.length; proof.firstError = errors[0]; }
  return proof;
}

async function resolveGroup(session, group, errors) {
  try {
    group.source = await session.lookup(group.finding, group.spec);
  } catch (error) {
    errors.push(String(error && error.message || error));
    return;
  }
  for (const member of group.members) member.source = structuredClone(group.source);
}
