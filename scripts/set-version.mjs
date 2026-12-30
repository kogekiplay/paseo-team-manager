import { randomUUID } from "node:crypto";
import {
  closeSync, fchmodSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

const jsonFiles = [
  { file: "package.json", paths: [["version"]] },
  { file: "package-lock.json", paths: [["version"], ["packages", "", "version"]] },
  { file: "paseo-plugin.json", paths: [["version"]] },
];

const markdownFiles = [
  { file: "OVERVIEW.md", line: 1, pattern: /Paseo Team Manager \(v([^\s()]*)\)/dg },
  { file: "OVERVIEW.zh-CN.md", line: 1, pattern: /Paseo 团队管理（Paseo Team Manager v([^\s（）]*)）/dg },
  { file: "README.md", line: 3, pattern: /Paseo Team Manager v(\S*) (?=gives )/dg },
  { file: "DESIGN.md", line: 7, pattern: /(?<!\S)v(\S*) (?=使用开发 SDK)/dg },
];

const numeric = "(?:0|[1-9][0-9]*)";
const prerelease = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
const build = "[0-9A-Za-z-]+";
const semver = new RegExp(
  "^" + [numeric, numeric, numeric].join("\\.") +
  "(?:-" + prerelease + "(?:\\." + prerelease + ")*)?" +
  "(?:\\+" + build + "(?:\\." + build + ")*)?(?![\\s\\S])"
);

function lineAt(source, offset) {
  return source.slice(0, offset).split("\n").length;
}

// Locate properties in valid JSON while retaining original formatting and
// duplicate keys. Version paths never refer to keys inside arrays.
function jsonLocations(source, paths) {
  JSON.parse(source);
  const tokens = [...source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)];
  const matches = new Map();
  for (const path of paths) {
    for (let depth = 1; depth <= path.length; depth += 1) {
      matches.set(JSON.stringify(path.slice(0, depth)), []);
    }
  }

  const scopes = [];
  for (const [index, token] of tokens.entries()) {
    const scope = scopes.at(-1);
    if (token[0] === "{") {
      if (index === 0) {
        scopes.push([]);
      } else if (scope && tokens[index - 1]?.[0] === ":") {
        scopes.push([...scope, JSON.parse(tokens[index - 2][0])]);
      } else {
        scopes.push(null);
      }
    } else if (token[0] === "[") {
      scopes.push(null);
    } else if (token[0] === "}" || token[0] === "]") {
      scopes.pop();
    } else if (scope && token[0].startsWith('"') && tokens[index + 1]?.[0] === ":") {
      const propertyPath = JSON.stringify([...scope, JSON.parse(token[0])]);
      matches.get(propertyPath)?.push({ key: token, value: tokens[index + 2] });
    }
  }

  return paths.map(path => {
    let line = 1;
    let valueToken;
    for (let depth = 1; depth <= path.length; depth += 1) {
      const propertyPath = JSON.stringify(path.slice(0, depth));
      const occurrences = matches.get(propertyPath);
      if (occurrences.length !== 1) {
        const lines = occurrences.map(({ key }) => lineAt(source, key.index)).join(", ");
        const detail = lines ? "found on lines " + lines : "missing";
        throw new Error(line + ": expected one property at " + propertyPath + " (" + detail + ")");
      }
      const occurrence = occurrences[0];
      line = lineAt(source, occurrence.key.index);
      valueToken = occurrence.value;
    }
    const quoted = valueToken[0].startsWith('"');
    return {
      line,
      value: quoted ? JSON.parse(valueToken[0]) : null,
      start: valueToken.index + 1,
      end: valueToken.index + valueToken[0].length - 1,
    };
  });
}

function markdownLocations(source, { line, pattern }) {
  const lines = source.split("\n");
  const matches = [...(lines[line - 1] ?? "").matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(line + ": expected one release version, found " + matches.length);
  }
  const offset = lines.slice(0, line - 1).reduce((sum, text) => sum + text.length + 1, 0);
  const [start, end] = matches[0].indices[1];
  return [{ line, value: matches[0][1], start: offset + start, end: offset + end }];
}

function replaceFiles(changes) {
  const transaction = randomUUID();
  const pending = changes.map(({ file, url, updated }) => ({
    file, url, updated,
    staged: new URL("." + file + "." + transaction + ".tmp", url),
    backup: new URL("." + file + "." + transaction + ".bak", url),
  }));
  const temporary = new Map();
  const replaced = [];
  const errors = [];
  let failedFile;
  let operation = "stage";
  try {
    for (const { file, url, updated, staged, backup } of pending) {
      failedFile = file;
      const original = lstatSync(url);
      if (!original.isFile()) throw new Error("expected a regular file");

      const fd = openSync(staged, "wx", 0o600);
      temporary.set(staged, file);
      try {
        writeFileSync(fd, updated);
        fchmodSync(fd, original.mode & 0o7777);
      } finally {
        closeSync(fd);
      }
      // Keep the original inode until every replacement succeeds. Rollback
      // can rename it back without writing file data.
      linkSync(url, backup);
      temporary.set(backup, file);
    }

    operation = "replace";
    for (const change of pending) {
      failedFile = change.file;
      renameSync(change.staged, change.url);
      temporary.delete(change.staged);
      replaced.push(change);
    }
  } catch (error) {
    errors.push(failedFile + ": could not " + operation + " release version (" + (error.code ?? error.message) + ")");
    for (const { file, url, backup } of replaced.reverse()) {
      temporary.delete(backup);
      try {
        renameSync(backup, url);
      } catch (restoreError) {
        errors.push(file + ": rollback failed (" + (restoreError.code ?? restoreError.message) +
          "); original retained at " + fileURLToPath(backup));
      }
    }
  }

  for (const [url, file] of temporary) {
    try {
      unlinkSync(url);
    } catch (error) {
      errors.push(file + ": could not remove " + fileURLToPath(url) + " (" + (error.code ?? error.message) + ")");
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));
}

function updateVersions(check, requestedVersion) {
  const errors = [];
  const files = [];
  for (const spec of [...jsonFiles, ...markdownFiles]) {
    const url = new URL("../" + spec.file, import.meta.url);
    let source;
    try {
      source = readFileSync(url, "utf8");
    } catch (error) {
      errors.push(spec.file + ":" + (spec.line ?? 1) + ": " + (error.code ?? error.message));
      continue;
    }
    try {
      const locations = spec.paths ? jsonLocations(source, spec.paths) : markdownLocations(source, spec);
      for (const { line, value } of locations) {
        if (typeof value !== "string" || !semver.test(value)) {
          errors.push(spec.file + ":" + line + ": invalid semantic version " + JSON.stringify(value));
        }
      }
      files.push({ file: spec.file, url, source, locations });
    } catch (error) {
      const detail = error instanceof SyntaxError ? "1: " + error.message : error.message;
      errors.push(spec.file + ":" + detail);
    }
  }

  const version = requestedVersion ?? files.find(({ file }) => file === "package.json")?.locations[0].value;
  if (check && typeof version === "string" && semver.test(version)) {
    for (const { file, locations } of files) {
      for (const { line, value } of locations) {
        if (value !== version) errors.push(file + ":" + line + ": expected " + version + ", found " + JSON.stringify(value));
      }
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));

  if (!check) {
    const changes = [];
    for (const { file, url, source, locations } of files) {
      let updated = source;
      for (const { start, end } of locations.toSorted((left, right) => right.start - left.start)) {
        updated = updated.slice(0, start) + version + updated.slice(end);
      }
      if (updated !== source) changes.push({ file, url, updated });
    }
    replaceFiles(changes);
  }
  return version;
}

function main(args) {
  const check = args.includes("--check");
  const versions = args.filter(arg => arg !== "--check");
  const [requestedVersion] = versions;
  if (args.length !== versions.length + Number(check) || versions.length > 1 || (!check && !requestedVersion)) {
    throw new Error("Usage: node scripts/set-version.mjs <version> | [<version>] --check");
  }
  if (requestedVersion !== undefined && !semver.test(requestedVersion)) {
    throw new Error("Invalid semantic version: " + JSON.stringify(requestedVersion));
  }

  let version;
  if (check) {
    version = updateVersions(true, requestedVersion);
  } else {
    // Serialize setters so a rollback cannot undo another invocation's writes.
    const lock = new URL("../.set-version.lock", import.meta.url);
    try {
      mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      throw new Error(".set-version.lock: could not lock release version update (" + (error.code ?? error.message) + ")");
    }
    let failure;
    try {
      version = updateVersions(false, requestedVersion);
    } catch (error) {
      failure = error;
    }
    try {
      rmdirSync(lock);
    } catch (error) {
      const cleanup = ".set-version.lock: could not remove update lock (" + (error.code ?? error.message) + ")";
      throw new Error(failure ? failure.message + "\n" + cleanup : cleanup);
    }
    if (failure) throw failure;
  }
  console.log(check ? "Release version is " + version + " in all tracked locations." : "Set release version to " + version + ".");
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
