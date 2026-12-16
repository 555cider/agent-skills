import assert from "node:assert/strict";

import {
  createSourceMapResolver,
  decodeMappings,
  decodeVlq,
  internalFrame,
  originalPosition,
  pageFrameworkProbe,
  parseStackFrames,
  resolveFrameworkHints,
  sourceMappingUrl,
} from "../scripts/source-hints.mjs";

const ORIGIN = "http://127.0.0.1:5173";
const REACT19_STACK = [
  "Error: react-stack-top-frame",
  `    at exports.jsxDEV (${ORIGIN}/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=164aa365:196:25)`,
  `    at Counter (${ORIGIN}/src/Counter.tsx:8:25)`,
  `    at Object.react_stack_bottom_frame (${ORIGIN}/node_modules/.vite/deps/react-dom_client.js?v=c0bb2c9c:14132:12)`,
  `    at renderWithHooks (${ORIGIN}/node_modules/.vite/deps/react-dom_client.js?v=c0bb2c9c:4403:17)`,
].join("\n");
const ROOT_STACK = `Error: react-stack-top-frame\n    at exports.jsxDEV (${ORIGIN}/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:196:25)\n    at ${ORIGIN}/src/main.tsx:7:116`;

// The inline map @vitejs/plugin-react 6 serves for a 10-line Counter.tsx; generated line 8 column 25
// is the `_jsxDEV("button"` call for the `<button` on source line 6, column 5.
const VITE_MAP = {
  version: 3,
  sources: ["Counter.tsx"],
  names: [],
  mappings: "AAAA,SAAS,gBAAgB;;;;AAEzB,OAAO,SAAS,QAAQ,EAAE,SAA4B;;CACpD,MAAM,CAAC,OAAO,YAAY,SAAS,CAAC;CACpC,OACE,wBAAC,UAAD;EAAQ,MAAK;EAAS,WAAU;EAAU,eAAe,UAAU,MAAM,IAAI,CAAC;YAA9E;GACG;GAAM;GAAE;EACH;;;;;;AAEZ;AAPO,0CAOP",
};
const inlineMap = (map) => `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}\n`;

function fakeFetch(routes, log = []) {
  return async (url) => {
    log.push(url);
    if (!(url in routes)) return { ok: false, status: 404, text: async () => "" };
    return { ok: true, status: 200, text: async () => routes[url] };
  };
}

{
  const frames = parseStackFrames(REACT19_STACK);
  assert.equal(frames.length, 4);
  assert.deepEqual(frames[1], { functionName: "Counter", url: `${ORIGIN}/src/Counter.tsx`, line: 8, column: 25 });
  assert.deepEqual(frames.map(internalFrame), [true, false, true, true]);
  const anonymous = parseStackFrames(ROOT_STACK);
  assert.deepEqual(anonymous[1], { functionName: null, url: `${ORIGIN}/src/main.tsx`, line: 7, column: 116 });
  assert.deepEqual(parseStackFrames("Counter@http://x.test/src/Counter.tsx:3:9")[0],
    { functionName: "Counter", url: "http://x.test/src/Counter.tsx", line: 3, column: 9 });
  assert.equal(parseStackFrames("    at eval (eval at <anonymous> (http://x.test/a.js:1:2), <anonymous>:3:4)").length, 0);
  assert.equal(internalFrame({ functionName: "jsx", url: "http://x.test/static/js/bundle.js", line: 1, column: 1 }), true);
  assert.equal(internalFrame({ functionName: null, url: `${ORIGIN}/@react-refresh`, line: 1, column: 1 }), true);
}

{
  assert.deepEqual(decodeVlq("AAAA"), [0, 0, 0, 0]);
  assert.deepEqual(decodeVlq("CDgB"), [1, -1, 16]);
  assert.deepEqual(decodeVlq("2H3H"), [123, -123]);
  assert.throws(() => decodeVlq("g"), /truncated/);
  assert.throws(() => decodeVlq("A!"), /invalid VLQ/);
  const lines = decodeMappings("AAAA,EAAE;;ACCA");
  assert.deepEqual(lines, [[[0, 0, 0, 0], [2, 0, 0, 2]], [], [[0, 1, 1, 2]]]);
  assert.deepEqual(originalPosition(VITE_MAP, 8, 25), { source: "Counter.tsx", line: 6, column: 5 });
  assert.equal(originalPosition({ ...VITE_MAP, sourceRoot: "src" }, 8, 25).source, "src/Counter.tsx");
  assert.equal(originalPosition({ version: 3, sources: [], mappings: "" }, 1, 1), null);
  assert.equal(originalPosition({ sections: [] }, 1, 1), null);
  assert.equal(sourceMappingUrl("a\n//# sourceMappingURL=old.map\nb\n//# sourceMappingURL=main.js.map\n"), "main.js.map");
}

{
  const log = [];
  const fetcher = fakeFetch({
    [`${ORIGIN}/src/Counter.tsx`]: `code${inlineMap(VITE_MAP)}`,
    [`${ORIGIN}/assets/app.js`]: "bundle\n//# sourceMappingURL=app.js.map",
    [`${ORIGIN}/assets/app.js.map`]: JSON.stringify({ ...VITE_MAP, sources: ["../src/Counter.tsx"] }),
    [`${ORIGIN}/assets/leak.js`]: "x\n//# sourceMappingURL=http://evil.test/leak.map",
    [`${ORIGIN}/src/plain.tsx`]: "no map here",
  }, log);
  const resolve = createSourceMapResolver({ allowedOrigin: ORIGIN, fetcher });
  assert.deepEqual(await resolve({ url: `${ORIGIN}/src/Counter.tsx`, line: 8, column: 25 }),
    { fileName: "/src/Counter.tsx", lineNumber: 6, columnNumber: 5 });
  assert.deepEqual(await resolve({ url: `${ORIGIN}/assets/app.js`, line: 8, column: 25 }),
    { fileName: "/src/Counter.tsx", lineNumber: 6, columnNumber: 5 });
  assert.deepEqual(await resolve({ url: `${ORIGIN}/src/plain.tsx`, line: 3, column: 1 }),
    { fileName: "/src/plain.tsx", lineNumber: null, columnNumber: null }, "no map falls back to the module path without a line");
  assert.deepEqual(await resolve({ url: `${ORIGIN}/assets/leak.js`, line: 1, column: 1 }),
    { fileName: "/assets/leak.js", lineNumber: null, columnNumber: null });
  assert.equal(await resolve({ url: "http://evil.test/src/App.tsx", line: 1, column: 1 }), null);
  assert.deepEqual(await resolve({ url: "webpack-internal:///./src/App.tsx", line: 4, column: 2 }),
    { fileName: "webpack-internal:///./src/App.tsx", lineNumber: null, columnNumber: null });
  await resolve({ url: `${ORIGIN}/src/Counter.tsx`, line: 6, column: 1 });
  assert.ok(log.every((url) => url.startsWith(`${ORIGIN}/`)), `only the pinned origin is fetched: ${log}`);
  assert.equal(log.filter((url) => url === `${ORIGIN}/src/Counter.tsx`).length, 1, "a module is fetched once per resolver");
  const spent = createSourceMapResolver({ allowedOrigin: ORIGIN, fetcher, budgetMs: 0 });
  assert.deepEqual(await spent({ url: `${ORIGIN}/src/Counter.tsx`, line: 8, column: 25 }),
    { fileName: "/src/Counter.tsx", lineNumber: null, columnNumber: null }, "a spent budget keeps the module path without fetching");
}

{
  const fetcher = fakeFetch({
    [`${ORIGIN}/src/Counter.tsx`]: `code${inlineMap(VITE_MAP)}`,
    [`${ORIGIN}/src/vendor.tsx`]: `code${inlineMap({ ...VITE_MAP, sources: ["../node_modules/ui/Button.tsx"] })}`,
  });
  const vendorFirst = REACT19_STACK.replace("    at Counter", `    at Button (${ORIGIN}/src/vendor.tsx:8:25)\n    at Counter`);
  const hints = await resolveFrameworkHints({
    react: [
      { component: "button", fileName: null, lineNumber: null, columnNumber: null, stack: vendorFirst },
      { component: "Legacy", fileName: "/src/Legacy.jsx", lineNumber: 3, columnNumber: 7, stack: null },
      { component: "Counter", fileName: null, lineNumber: null, columnNumber: null, stack: null },
    ],
    vue: [{ component: "Card", fileName: "src/Card.vue", lineNumber: null, columnNumber: null }],
  }, { allowedOrigin: ORIGIN, fetcher });
  assert.deepEqual(hints.react, [
    { component: "button", fileName: "/src/Counter.tsx", lineNumber: 6, columnNumber: 5 },
    { component: "Legacy", fileName: "/src/Legacy.jsx", lineNumber: 3, columnNumber: 7 },
    { component: "Counter", fileName: null, lineNumber: null, columnNumber: null },
  ], "node_modules sources are skipped, _debugSource wins, and the raw stack is dropped");
  assert.deepEqual(hints.svelte, []);
  assert.deepEqual(await resolveFrameworkHints(null, { allowedOrigin: ORIGIN, fetcher }), { react: [], vue: [], svelte: [] });
}

function probe(element) {
  const previous = globalThis.document;
  globalThis.document = { querySelector: () => element };
  try {
    return pageFrameworkProbe("#target");
  } finally {
    globalThis.document = previous;
  }
}

{
  const debugStack = new Error("react-stack-top-frame");
  debugStack.stack = REACT19_STACK;
  const appFiber = { type: { name: "App" }, _debugStack: ROOT_STACK, return: null };
  const counterFiber = { type: function Counter() {}, _debugStack: debugStack, return: appFiber };
  const react19 = probe({ "__reactFiber$abc": { type: "button", _debugStack: debugStack, return: counterFiber } });
  assert.equal(react19.react.length, 3);
  assert.equal(react19.react[0].component, "button");
  assert.equal(react19.react[0].fileName, null);
  assert.equal(react19.react[0].stack, REACT19_STACK);
  assert.equal(react19.react[1].component, "Counter");

  const react18 = probe({ "__reactFiber$x": { type: "div", _debugSource: { fileName: "/repo/src/A.jsx", lineNumber: 4, columnNumber: 9 }, return: null } });
  assert.deepEqual(react18.react, [{ component: "div", fileName: "/repo/src/A.jsx", lineNumber: 4, columnNumber: 9, stack: null }]);

  const root = { type: { __name: "App", __file: "/repo/src/App.vue" }, parent: null };
  const card = { type: { name: "Card", __file: "/repo/src/components/Card.vue" }, parent: root };
  const vueParent = { __vueParentComponent: card, parentElement: null };
  const vue = probe({ parentElement: vueParent });
  assert.deepEqual(vue.vue, [
    { component: "Card", fileName: "/repo/src/components/Card.vue", lineNumber: null, columnNumber: null },
    { component: "App", fileName: "/repo/src/App.vue", lineNumber: null, columnNumber: null },
  ]);
  assert.deepEqual(vue.react, []);

  const svelte5 = { __svelte_meta: { parent: null, loc: { file: "src/routes/+page.svelte", line: 12, column: 4 } }, parentElement: null };
  const svelte4 = { __svelte_meta: { loc: { file: "src/Nav.svelte", line: 2, column: 0, char: 31 } }, parentElement: svelte5 };
  assert.deepEqual(probe(svelte4).svelte, [
    { component: null, fileName: "src/Nav.svelte", lineNumber: 3, columnNumber: 1 },
    { component: null, fileName: "src/routes/+page.svelte", lineNumber: 12, columnNumber: 5 },
  ]);

  assert.deepEqual(probe(null), { react: [], vue: [], svelte: [] });
}

process.stdout.write("source-hints: ok\n");
