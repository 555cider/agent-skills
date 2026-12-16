export function pageFrameworkProbe(selector) {
  var el;
  try { el = document.querySelector(selector); } catch (_) { el = null; }
  var out = { react: [], vue: [], svelte: [] };
  if (!el) return out;
  var stackText = function (value) {
    var text = value && typeof value === "object" ? value.stack : value;
    return typeof text === "string" ? text.split("\n").slice(0, 16).join("\n").slice(0, 4000) : null;
  };
  var nameOf = function (type) {
    return typeof type === "string" ? type : (type && (type.displayName || type.name || type.__name)) || null;
  };
  var push = function (list, seen, hint) {
    var token = [hint.component, hint.fileName, hint.lineNumber, hint.stack].join("|");
    if ((hint.component || hint.fileName || hint.stack) && !seen[token] && list.length < 12) {
      seen[token] = 1;
      list.push(hint);
    }
  };
  var key = Object.keys(el).find(function (k) { return k.indexOf("__reactFiber$") === 0 || k.indexOf("__reactInternalInstance$") === 0; });
  var fiber = key && el[key], seen = {};
  for (var i = 0; fiber && i < 24; i++, fiber = fiber.return) {
    var source = fiber._debugSource || null;
    push(out.react, seen, {
      component: nameOf(fiber.type),
      fileName: source && source.fileName || null,
      lineNumber: source && source.lineNumber || null,
      columnNumber: source && source.columnNumber || null,
      stack: source ? null : stackText(fiber._debugStack),
    });
  }
  var node = el, depth = 0;
  while (node && depth < 24 && !node.__vueParentComponent) { node = node.parentElement; depth++; }
  var instance = node && node.__vueParentComponent;
  seen = {};
  for (i = 0; instance && i < 12; i++, instance = instance.parent) {
    var type = instance.type || {};
    if (type.__file) push(out.vue, seen, { component: nameOf(type), fileName: String(type.__file), lineNumber: null, columnNumber: null });
  }
  seen = {};
  for (node = el, depth = 0; node && depth < 24; node = node.parentElement, depth++) {
    var loc = node.__svelte_meta && node.__svelte_meta.loc;
    if (!loc || !loc.file) continue;
    var zeroBased = Object.prototype.hasOwnProperty.call(loc, "char");
    push(out.svelte, seen, {
      component: null,
      fileName: String(loc.file),
      lineNumber: typeof loc.line === "number" ? loc.line + (zeroBased ? 1 : 0) : null,
      columnNumber: typeof loc.column === "number" ? loc.column + 1 : null,
    });
  }
  return out;
}

export function frameworkProbeExpression(selector) {
  return `(${pageFrameworkProbe.toString()})(${JSON.stringify(selector)})`;
}

const V8_FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
const GECKO_FRAME = /^\s*([^@]*)@(.+?):(\d+):(\d+)\s*$/;

export function parseStackFrames(stack) {
  const frames = [];
  for (const line of String(stack || "").split("\n")) {
    const match = V8_FRAME.exec(line) || GECKO_FRAME.exec(line);
    if (!match) continue;
    const url = match[2];
    if (/eval at |<anonymous>/.test(url)) continue;
    const functionName = (match[1] || "").replace(/^async /, "").trim() || null;
    frames.push({ functionName, url, line: Number(match[3]), column: Number(match[4]) });
  }
  return frames;
}

const INTERNAL_FUNCTION = /(?:^|\.)(?:jsxDEV|jsxs?|jsxWithValidation\w*|createElement|cloneElement|react[_-]stack[_-](?:top|bottom)[_-]frame)$/;

export function internalFrame(frame) {
  const path = String(frame.url).split(/[?#]/)[0];
  if (/\/node_modules\/|\/@(?:vite|react-refresh|id\/)|^node:|^native$/.test(path)) return true;
  return !!frame.functionName && INTERNAL_FUNCTION.test(frame.functionName);
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUE = new Map([...BASE64].map((char, index) => [char, index]));

export function decodeVlq(segment) {
  const values = [];
  let value = 0;
  let shift = 0;
  for (const char of segment) {
    const digit = BASE64_VALUE.get(char);
    if (digit === undefined) throw new Error(`invalid VLQ character ${JSON.stringify(char)}`);
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    values.push(value % 2 === 1 ? -(value - 1) / 2 : value / 2);
    value = 0;
    shift = 0;
  }
  if (shift) throw new Error("truncated VLQ segment");
  return values;
}

export function decodeMappings(mappings) {
  const lines = [];
  let source = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  let name = 0;
  for (const lineText of String(mappings || "").split(";")) {
    const segments = [];
    let column = 0;
    for (const text of lineText.split(",")) {
      if (!text) continue;
      const fields = decodeVlq(text);
      column += fields[0];
      if (fields.length >= 4) {
        source += fields[1];
        sourceLine += fields[2];
        sourceColumn += fields[3];
        if (fields.length >= 5) name += fields[4];
        segments.push([column, source, sourceLine, sourceColumn]);
      } else {
        segments.push([column]);
      }
    }
    segments.sort((a, b) => a[0] - b[0]);
    lines.push(segments);
  }
  return lines;
}

export function originalPosition(map, line, column) {
  if (!map || map.version !== 3 || !Array.isArray(map.sources) || typeof map.mappings !== "string") return null;
  const decoded = map.__decoded || (map.__decoded = decodeMappings(map.mappings));
  const segments = decoded[line - 1] || [];
  let best = null;
  for (const segment of segments) {
    if (segment[0] > column - 1) break;
    if (segment.length >= 4) best = segment;
  }
  if (!best) best = segments.find((segment) => segment.length >= 4) || null;
  if (!best || best[1] < 0 || best[1] >= map.sources.length) return null;
  const source = map.sources[best[1]];
  if (typeof source !== "string" || !source) return null;
  const root = map.sourceRoot ? map.sourceRoot.replace(/\/?$/, "/") : "";
  return { source: `${root}${source}`, line: best[2] + 1, column: best[3] + 1 };
}

export function sourceMappingUrl(code) {
  const matches = [...String(code).matchAll(/[#@]\s*sourceMappingURL=([^\s'"*]+)/g)];
  return matches.length ? matches[matches.length - 1][1] : null;
}

function sameOrigin(url, allowedOrigin) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) && parsed.origin === allowedOrigin;
  } catch {
    return false;
  }
}

function decodeDataUrl(url) {
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const meta = url.slice(5, comma);
  const body = url.slice(comma + 1);
  return /;base64$/i.test(meta) ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body);
}

const MAX_BYTES = 12 * 1024 * 1024;

async function fetchText(url, fetcher, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("source map budget spent");
  const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(remaining) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (Number(response.headers?.get?.("content-length")) > MAX_BYTES) throw new Error("response too large");
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new Error("response too large");
  return text;
}

export function sourceFromMap(rawSource, mapUrl) {
  if (/^[A-Za-z]:[\\/]/.test(rawSource) || /^[a-z][\w+.-]*:\/\//i.test(rawSource) && !/^https?:/i.test(rawSource)) return rawSource;
  try {
    const resolved = new URL(rawSource, mapUrl);
    if (/^https?:$/.test(resolved.protocol)) return decodeURIComponent(resolved.pathname);
    return resolved.href;
  } catch {
    return rawSource;
  }
}

export function createSourceMapResolver({ allowedOrigin, fetcher = globalThis.fetch, budgetMs = 4000 } = {}) {
  const maps = new Map();
  const deadline = Date.now() + budgetMs;
  async function load(scriptUrl) {
    const key = scriptUrl;
    if (!maps.has(key)) {
      maps.set(key, (async () => {
        if (!sameOrigin(scriptUrl, allowedOrigin)) return null;
        try {
          const code = await fetchText(scriptUrl, fetcher, deadline);
          const reference = sourceMappingUrl(code);
          if (!reference) return null;
          if (/^data:/i.test(reference)) {
            const text = decodeDataUrl(reference);
            return text && text.length <= MAX_BYTES ? { map: JSON.parse(text), mapUrl: scriptUrl } : null;
          }
          const mapUrl = new URL(reference, scriptUrl).href;
          if (!sameOrigin(mapUrl, allowedOrigin)) return null;
          return { map: JSON.parse(await fetchText(mapUrl, fetcher, deadline)), mapUrl };
        } catch {
          return null;
        }
      })());
    }
    return maps.get(key);
  }
  return async function resolveFrame(frame) {
    const loaded = await load(frame.url);
    const position = loaded ? originalPosition(loaded.map, frame.line, frame.column) : null;
    if (position) {
      return { fileName: sourceFromMap(position.source, loaded.mapUrl), lineNumber: position.line, columnNumber: position.column };
    }
    if (sameOrigin(frame.url, allowedOrigin)) {
      return { fileName: decodeURIComponent(new URL(frame.url).pathname), lineNumber: null, columnNumber: null };
    }
    return /^(?:webpack(?:-internal)?|file):\/\//.test(frame.url) ? { fileName: frame.url, lineNumber: null, columnNumber: null } : null;
  };
}

export async function resolveStackHint(stack, resolveFrame, maxFrames = 3) {
  let tried = 0;
  for (const frame of parseStackFrames(stack)) {
    if (internalFrame(frame)) continue;
    if (++tried > maxFrames) break;
    const resolved = await resolveFrame(frame);
    if (resolved && !/(?:^|\/)node_modules\//.test(resolved.fileName)) return resolved;
  }
  return null;
}

export async function resolveFrameworkHints(raw, options) {
  const hints = { react: [], vue: [], svelte: [], ...(raw && typeof raw === "object" ? raw : {}) };
  const resolveFrame = createSourceMapResolver(options);
  const react = [];
  const seen = new Set();
  for (const hint of Array.isArray(hints.react) ? hints.react : []) {
    const { stack, ...rest } = hint || {};
    const entry = { component: rest.component ?? null, fileName: rest.fileName ?? null, lineNumber: rest.lineNumber ?? null, columnNumber: rest.columnNumber ?? null };
    if (!entry.fileName && stack) Object.assign(entry, (await resolveStackHint(stack, resolveFrame)) || {});
    const token = `${entry.component}|${entry.fileName}|${entry.lineNumber}`;
    if (seen.has(token)) continue;
    seen.add(token);
    react.push(entry);
  }
  return { react, vue: Array.isArray(hints.vue) ? hints.vue : [], svelte: Array.isArray(hints.svelte) ? hints.svelte : [] };
}
