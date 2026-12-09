import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const LOCATOR = fileURLToPath(new URL("../scripts/locate-source.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "dom-picker-locate-test-"));
const denied = [];

function repo(name, files) {
  const directory = join(root, name);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  const init = spawnSync("git", ["init", "-q"], { cwd: directory, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  return directory;
}

function locate(directory, input) {
  const inputPath = join(root, `${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(inputPath, JSON.stringify(input));
  const out = spawnSync(process.execPath, [LOCATOR, `--repo=${directory}`, `--input=${inputPath}`], { encoding: "utf8" });
  return { status: out.status, json: out.status === 0 ? JSON.parse(out.stdout) : null, stderr: out.stderr };
}

// Windows ignores chmod for reads; deny read to Everyone (S-1-1-0) instead.
function denyRead(path) {
  if (process.platform === "win32") {
    const result = spawnSync("icacls", [path, "/deny", "*S-1-1-0:(R)"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout);
  } else {
    chmodSync(path, 0o000);
  }
  denied.push(path);
}

function restoreRead(path) {
  if (process.platform === "win32") spawnSync("icacls", [path, "/reset"], { encoding: "utf8" });
  else chmodSync(path, 0o644);
}

const pick = { attributes: { dataTestId: "save-action", class: "toolbar-action primary" }, text: "Save", accessibleName: "Save" };
const toolbar = `export const Toolbar=()=> <button className="toolbar-action primary" data-testid="save-action">Save</button>;\n`;

try {
  const plain = repo("plain", { "src/Toolbar.tsx": toolbar });

  const fromRequest = locate(plain, { payload: { picks: [pick] } });
  assert.equal(fromRequest.status, 0, fromRequest.stderr);
  assert.equal(fromRequest.json.candidates[0].path, "src/Toolbar.tsx");

  const fromSnapshot = locate(plain, { event: "snapshot", payload: { pick } });
  assert.equal(fromSnapshot.status, 0, `a snapshot event is a supported input: ${fromSnapshot.stderr}`);
  assert.equal(fromSnapshot.json.candidates[0].path, "src/Toolbar.tsx");

  const unreadablePossible = process.platform === "win32" || process.getuid?.() !== 0;
  if (unreadablePossible) {
    const partial = repo("partial", { "src/Toolbar.tsx": toolbar, "src/Locked.tsx": toolbar });
    denyRead(join(partial, "src", "Locked.tsx"));
    const withError = locate(partial, { payload: { picks: [pick] } });
    assert.equal(withError.status, 0, `matches found beside an unreadable file are kept: ${withError.stderr}`);
    assert.equal(withError.json.candidates[0].path, "src/Toolbar.tsx");
    assert.ok(withError.json.warnings.some((warning) => warning.includes("Locked.tsx")), `the unreadable file is reported: ${JSON.stringify(withError.json.warnings)}`);

    const onlyLocked = repo("only-locked", { "src/Locked.tsx": toolbar });
    denyRead(join(onlyLocked, "src", "Locked.tsx"));
    const failed = locate(onlyLocked, { payload: { picks: [pick] } });
    assert.equal(failed.status, 2, "a search that only failed is an error, not an empty result");
    assert.match(failed.stderr, /Locked\.tsx/);
    assert.doesNotMatch(failed.stderr, /no source file matched/);
  } else {
    process.stdout.write("locate-source: unreadable-file cases skipped (running as root)\n");
  }
  process.stdout.write("locate-source: ok\n");
} finally {
  for (const path of denied) restoreRead(path);
  rmSync(root, { recursive: true, force: true });
}
