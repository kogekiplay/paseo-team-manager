import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { URL } from "node:url";

const script = "scripts/set-version.mjs";
const docs = [
  ["OVERVIEW.md", 1],
  ["OVERVIEW.zh-CN.md", 1],
  ["README.md", 3],
  ["DESIGN.md", 7],
] as const;
const files = ["package.json", "package-lock.json", "paseo-plugin.json", ...docs.map(([file]) => file)];
const newVersion = "0.23.0";
const releaseModes = [0o640, 0o644, 0o640, 0o600, 0o664, 0o755, 0o644];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "paseo-set-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  for (const file of [...files, script]) copyFileSync(new URL("../../" + file, import.meta.url), join(root, file));
  files.forEach((file, index) => chmodSync(join(root, file), releaseModes[index]));
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const modes = () => files.map(file => statSync(join(root, file)).mode & 0o7777);
  return {
    read,
    modes,
    nextVersion: JSON.parse(read("package.json")).version === newVersion ? "0.24.0" : newVersion,
    entries: () => readdirSync(root).sort(),
    write: (file: string, content: string) => writeFileSync(join(root, file), content),
    snapshot: () => files.map(file => readFileSync(join(root, file))),
    run: (...args: string[]) => spawnSync(process.execPath, [join(root, script), ...args], { encoding: "utf8" }),
    runWithFault: (patch: string, version: string) => {
      const preload = [
        'import assert from "node:assert/strict";',
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        'import { basename } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'const nameOf = url => basename(fileURLToPath(url));',
        'const inject = () => { throw Object.assign(new Error("injected I/O failure"), { code: "EIO" }); };',
        patch,
        "syncBuiltinESMExports();",
      ].join("\n");
      return spawnSync(process.execPath, [
        "--import", "data:text/javascript," + encodeURIComponent(preload), join(root, script), version,
      ], { encoding: "utf8", cwd: root, env: { ...process.env, NODE_OPTIONS: "" } });
    },
  };
}

test("sets each release version and preserves the rest of the files", t => {
  const f = fixture(t);
  const pkg = JSON.parse(f.read("package.json"));
  const lock = JSON.parse(f.read("package-lock.json"));
  const plugin = JSON.parse(f.read("paseo-plugin.json"));
  const oldVersion = pkg.version;
  const { nextVersion } = f;
  f.write("README.md", f.read("README.md").replaceAll("\n", "\r\n"));
  const previousDocs = docs.map(([file]) => f.read(file));
  const previousEntries = f.entries();
  const previousModes = f.modes();

  const result = f.run(nextVersion);
  assert.equal(result.status, 0, result.stderr);
  pkg.version = plugin.version = lock.version = lock.packages[""].version = nextVersion;
  for (const [file, expected] of [["package.json", pkg], ["package-lock.json", lock], ["paseo-plugin.json", plugin]]) {
    assert.deepEqual(JSON.parse(f.read(file)), expected);
  }
  docs.forEach(([file, line], index) => {
    const lines = previousDocs[index].split("\n");
    lines[line - 1] = lines[line - 1].replace("v" + oldVersion, "v" + nextVersion);
    assert.equal(f.read(file), lines.join("\n"), file);
  });
  assert.deepEqual(f.modes(), previousModes);
  assert.deepEqual(f.entries(), previousEntries);
  const check = f.run("--check");
  assert.equal(check.status, 0, check.stderr);
});

test("check reports every mismatched file and line without writing", t => {
  const f = fixture(t);
  const differentVersion = "999.999.999";
  const lock = f.read("package-lock.json").replace(/"version": "[^"]+"/, '"version": "' + differentVersion + '"');
  f.write("package-lock.json", lock);
  const lines = f.read("DESIGN.md").split("\n");
  lines[6] = lines[6].replace(/^v\S+/, "v" + differentVersion);
  f.write("DESIGN.md", lines.join("\n"));
  const before = f.snapshot();

  const result = f.run("--check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /package-lock\.json:3: expected/);
  assert.match(result.stderr, /DESIGN\.md:7: expected/);
  assert.deepEqual(f.snapshot(), before);
});

test("rejects invalid requested versions without writing", t => {
  const f = fixture(t);
  const before = f.snapshot();
  for (const version of ["v0.23.0", "00.23.0", "0.23", "0.23.0-01", "0.23.0\n"]) {
    const result = f.run(version);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid semantic version/);
  }
  assert.deepEqual(f.snapshot(), before);
});

test("fails before writing when a document location is missing", t => {
  const f = fixture(t);
  f.write("DESIGN.md", "\n" + f.read("DESIGN.md"));
  const before = f.snapshot();

  const result = f.run(newVersion);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DESIGN\.md:7: expected one release version, found 0/);
  assert.deepEqual(f.snapshot(), before);
});

test("fails before writing when a version location is duplicated", t => {
  const f = fixture(t);
  const lock = f.read("package-lock.json").replace(/"version": "([^"]+)"/, (_, version) =>
    '"version": "' + version + '",\n\t"\\u0076ersion": "' + version + '"'
  );
  f.write("package-lock.json", lock);
  const [intro, ...tail] = f.read("OVERVIEW.md").split("\n");
  f.write("OVERVIEW.md", [intro + " " + intro, ...tail].join("\n"));
  const before = f.snapshot();

  const result = f.run(newVersion);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /package-lock\.json:1: expected one property.*lines 3, 4/);
  assert.match(result.stderr, /OVERVIEW\.md:1: expected one release version, found 2/);
  assert.deepEqual(f.snapshot(), before);
});

test("cleans up staged files when a temporary write fails", t => {
  const f = fixture(t);
  const before = f.snapshot();
  const entries = f.entries();
  const modes = f.modes();
  const result = f.runWithFault(
    [
      "const open = fs.openSync;",
      "const write = fs.writeFileSync;",
      "let failFd;",
      "fs.openSync = (url, ...args) => {",
      "  const fd = open(url, ...args);",
      "  if (nameOf(url).startsWith('.package-lock.json.') && nameOf(url).endsWith('.tmp')) failFd = fd;",
      "  return fd;",
      "};",
      "fs.writeFileSync = (fd, content) => {",
      "  if (fd !== failFd) return write(fd, content);",
      "  write(fd, content.slice(0, 5));",
      "  inject();",
      "};",
    ].join("\n"),
    f.nextVersion,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /package-lock\.json: could not stage release version \(EIO\)/);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.modes(), modes);
  assert.deepEqual(f.entries(), entries);
});

test("restores every preceding file when replacing the last file fails", t => {
  const f = fixture(t);
  const before = f.snapshot();
  const entries = f.entries();
  const modes = f.modes();
  const result = f.runWithFault(
    [
      "const rename = fs.renameSync;",
      "let replacements = 0;",
      "fs.renameSync = (from, to) => {",
      "  if (nameOf(from).endsWith('.tmp')) {",
      "    if (replacements === 0) {",
      "      const staged = fs.readdirSync(new URL('.', from)).filter(name => name.endsWith('.tmp'));",
      "      assert.equal(staged.length, " + files.length + ");",
      "    }",
      "    if (nameOf(to) === 'DESIGN.md') {",
      "      assert.equal(replacements, " + (files.length - 1) + ");",
      "      inject();",
      "    }",
      "    replacements++;",
      "  }",
      "  return rename(from, to);",
      "};",
    ].join("\n"),
    f.nextVersion,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DESIGN\.md: could not replace release version \(EIO\)/);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.modes(), modes);
  assert.deepEqual(f.entries(), entries);
});
