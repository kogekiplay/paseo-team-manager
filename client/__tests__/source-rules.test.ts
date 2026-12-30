// Deliberate limits: computed assertions (globalThis["document" as const]), fallback objects
// ((globalThis || {})["document"]), aliases assigned after declaration and imports named
// globalThis are outside this check. Browser-specific code belongs in web.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const client = dirname(dirname(fileURLToPath(import.meta.url)));
const browserNames = new Set([
  "document", "window", "localStorage", "sessionStorage", "navigator", "location", "history",
  "screen", "HTMLElement", "Element", "MutationObserver", "ResizeObserver", "IntersectionObserver",
  "getComputedStyle", "matchMedia", "indexedDB", "customElements",
]);
const elementFactories = new Set(["createElement", "jsx", "jsxs", "jsxDEV"]);
const webProps = new Set(["className", "onClick", "dangerouslySetInnerHTML"]);

type Rule = (node: ts.Node, checker: ts.TypeChecker) => string | undefined;

// A dynamic index such as obj[key] says nothing about the property named "key".
function staticName(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  if (ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)) return node.expression.text;
}

function globalObject(expr: ts.Expression, checker: ts.TypeChecker): boolean {
  while (ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) ||
      ts.isSatisfiesExpression(expr) || ts.isTypeAssertionExpression(expr)) {
    expr = expr.expression;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return globalObject(expr.left, checker) || globalObject(expr.right, checker);
  }
  if (!ts.isIdentifier(expr)) return false;
  const declaration = checker.getSymbolAtLocation(expr)?.valueDeclaration;
  if (expr.text === "globalThis") return !declaration;
  return !!declaration && (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration)) &&
    !!declaration.initializer && declaration.end <= expr.pos && globalObject(declaration.initializer, checker);
}

const queueWrites = new Set(["clear", "remove", "delete", "cancel", "hold", "resume", "pause", "edit", "reorder"]);

function modelRule(source: ts.SourceFile): Rule {
  const exports = new Set(source.statements.flatMap(statement =>
    ts.isFunctionDeclaration(statement) && statement.name &&
    statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
      ? [statement.name.text] : []));
  const graph = exports.has("layoutSwarmGraph") || exports.has("buildSwarmGraphTopology");
  const board = source.fileName === "swarm-board-model.ts";
  const pure = board || graph || exports.has("buildOfficialMembersModel") || exports.has("buildOtherAgentsModel");
  return node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (!specifier || !ts.isStringLiteralLike(specifier)) return;
      const name = specifier.text;
      if (name.endsWith(".css") || name === "react-native-svg" ||
          (pure && (name === "react" || name === "react-native"))) return name;
    }
    if (board && ts.isNewExpression(node) && staticName(node.expression) === "RegExp") {
      return "dynamic RegExp";
    }
    if (pure && ts.isCallExpression(node) && staticName(node.expression) === "setTimeout") return "setTimeout";
    if (graph && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        ts.isIdentifier(node.expression)) {
      const member = node.expression.text + "." + staticName(node);
      if (member === "Date.now" || member === "Math.random") return member;
    }
    if (graph && ts.isIdentifier(node) && (node.text === "HTMLCanvasElement" || node.text === "SVGElement")) {
      return node.text;
    }
  };
}

const rules: Rule[] = [
  node => {
    if (ts.isAsExpression(node) && node.type.kind === ts.SyntaxKind.AnyKeyword) return "as any";
    if (ts.isIdentifier(node) && node.text === "SidebarFooterIcon") return node.text;
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) &&
        node.text.includes("\u2014")) return "em dash in UI text";
    if (!ts.isCallExpression(node)) return;
    const file = node.getSourceFile().fileName;
    const target = node.expression;
    const name = staticName(target);
    if (name === "loadBoardDetail" && file === "swarm-panel-section.tsx" &&
        ts.findAncestor(node, parent => ts.isCallExpression(parent) &&
          staticName(parent.expression) === "setDetailsExpanded")) {
      return "detail fetch inside expansion updater";
    }
    if (name === "setInterval") return name;
    if (name === "reload" && (file === "team-panel.tsx" || file === "composer-team-pill.tsx")) return name;
    if (file === "team-panel.tsx" && name && queueWrites.has(name) &&
        (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
        staticName(target.expression) === "queue") return "queue." + name;
  },
  (node, checker) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = staticName(node);
      if (!name) return;
      if (name === "getBoundingClientRect" || webProps.has(name) ||
          (browserNames.has(name) && globalObject(node.expression, checker))) return name;
      return;
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const source = node.parent.parent;
      const name = staticName(node.propertyName ?? node.name);
      if ((ts.isVariableDeclaration(source) || ts.isParameter(source)) && source.initializer && globalObject(source.initializer, checker) &&
          name && browserNames.has(name)) return name;
    }
    if (!ts.isIdentifier(node) || !browserNames.has(node.text)) return;
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
    if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isJsxAttribute(parent)) &&
        parent.name === node) return;
    if (ts.isBindingElement(parent) && parent.propertyName === node) return;
    const symbol = ts.isShorthandPropertyAssignment(parent)
      ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
    if (!symbol?.declarations?.length) return node.text;
  },
  node => {
    if (ts.isCallExpression(node)) {
      const name = staticName(node.expression);
      const [tag] = node.arguments;
      if (name && elementFactories.has(name) && tag &&
          ts.isStringLiteralLike(tag) && /^[a-z]/.test(tag.text)) return "<" + tag.text + ">";
      return;
    }
    if (!(ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))) return;
    if (ts.isIdentifier(node.tagName) && /^[a-z]/.test(node.tagName.text)) return "<" + node.tagName.text + ">";
  },
  node => {
    if (ts.isJsxAttribute(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) ||
        ts.isPropertySignature(node) || ts.isMethodDeclaration(node)) {
      const name = staticName(node.name);
      if (name && webProps.has(name)) return name;
    }
  },
];

// Temporary while visibility handling and its target types move into client/web.ts.
function visibilityException(file: string, node: ts.Node, violation: string) {
  if (file !== "settings-layout-model.ts" || !["window", "document"].includes(violation)) return false;
  if (!(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) ||
      !ts.isIdentifier(node.expression) || node.expression.text !== "env") {
    return false;
  }
  const fn = ts.findAncestor(node, ts.isFunctionDeclaration);
  return fn?.name?.text === "subscribeSwarmVisibilityRefresh" ||
    (fn?.name?.text === "createSwarmExpiryWakeupController" && violation === "document");
}

function inspect(files: Map<string, string>) {
  const options = { noLib: true, noResolve: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest };
  const errors: string[] = [];
  for (const [file, text] of files) {
    // A script's top-level declarations must not shadow browser globals in a sibling file.
    const host = ts.createCompilerHost(options);
    const source = ts.createSourceFile(file, text, options.target, true);
    host.getSourceFile = name => name === file ? source : undefined;
    const program = ts.createProgram([file], options, host);
    assert.equal(program.getSourceFile(file), source);
    const checker = program.getTypeChecker();
    const checks = [...rules, modelRule(source)];
    function visit(node: ts.Node) {
      for (const rule of checks) {
        const violation = rule(node, checker);
        if (file === "web.ts" && violation !== "setInterval") continue;
        if (violation && !visibilityException(source.fileName, node, violation)) {
          const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
          errors.push(source.fileName + ":" + (line + 1) + ":" + (character + 1) + " " + violation);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return errors;
}

test("client surfaces follow native UI, timer and model rules", () => {
  const files = new Map<string, string>();
  function scan(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "__tests__") scan(path);
      } else if (/\.tsx?$/.test(entry.name)) {
        files.set(relative(client, path), readFileSync(path, "utf8"));
      }
    }
  }
  scan(client);
  files.set("index.client.tsx", readFileSync(join(client, "..", "index.client.tsx"), "utf8"));
  assert.ok(files.size > 1);
  assert.deepEqual(inspect(files), []);
});

test("client rules identify the source location without scanning comments, strings or local bindings", () => {
  const source = [
    "// <div onClick={window}>", 'const note = "globalThis.document";',
    "function scoped(window: number) { return window; }",
    "<div />;", "window.alert();", "globalThis.document;", 'globalThis["navigator"];',
    "const { localStorage: store } = globalThis;", '<View className="a" onClick={fn} />;',
  ].join("\n");
  assert.deepEqual(inspect(new Map([["probe.tsx", source], ["web.ts", "document.title;"]])), [
    "probe.tsx:4:1 <div>", "probe.tsx:5:1 window", "probe.tsx:6:1 document", "probe.tsx:7:1 navigator",
    "probe.tsx:8:9 localStorage", "probe.tsx:9:7 className", "probe.tsx:9:21 onClick",
  ]);
  const probes = new Map([
    ["factory.ts", [
      'createElement("div");', 'React.createElement("button");', 'jsx("input");',
      'jsxs("span");', 'React.createElement("View");', 'jsx(Text, {});', 'const note = "jsx(123)";',
    ].join("\n")],
    ["local.ts", "const window = 1; const document = 2; function scoped(globalThis: any) { return globalThis.document; }"],
    ["indirect.ts", [
      "window.alert();",
      "(globalThis as any).document;",
      "const { navigator: agent } = ((globalThis) satisfies object);",
      "const { localStorage } = (globalThis as any);",
      "const env = (globalThis satisfies object); env.sessionStorage;",
    ].join("\n")],
    ["settings-layout-model.ts", [
      "function subscribeSwarmVisibilityRefresh(env = globalThis) {",
      "  env.document; env.window;",
      "  globalThis.document;",
      "  env.navigator;",
      "  window.alert();",
      "}",
    ].join("\n")],
  ]);
  assert.deepEqual(inspect(probes), [
    "factory.ts:1:1 <div>", "factory.ts:2:1 <button>", "factory.ts:3:1 <input>", "factory.ts:4:1 <span>",
    "indirect.ts:1:1 window", "indirect.ts:2:1 document", "indirect.ts:2:2 as any", "indirect.ts:3:9 navigator",
    "indirect.ts:4:9 localStorage", "indirect.ts:4:27 as any", "indirect.ts:5:44 sessionStorage",
    "settings-layout-model.ts:3:3 document", "settings-layout-model.ts:4:3 navigator",
    "settings-layout-model.ts:5:3 window",
  ]);
});

test("settings and panel rules reject forbidden calls and visible punctuation", () => {
  const files = new Map([
    ["team-panel.tsx", "agent.queue.clear();\nagent.reload();\nqueue.list();"],
    ["settings-screen.tsx", "setInterval(tick, 10);\nsettings.reload();"],
    ["index.client.tsx", 'const label = "a—b";\n<SidebarFooterIcon />;'],
  ]);
  assert.deepEqual(inspect(files), [
    "team-panel.tsx:1:1 queue.clear", "team-panel.tsx:2:1 reload",
    "settings-screen.tsx:1:1 setInterval", "index.client.tsx:1:15 em dash in UI text",
    "index.client.tsx:2:2 SidebarFooterIcon",
  ]);
});

test("graph and member rules follow exported models when files move", () => {
  const graph = [
    "export function layoutSwarmGraph() {}",
    'import React from "react";',
    "Date.now(); Math.random();",
    "type Canvas = HTMLCanvasElement;",
    "type Shape = SVGElement;",
  ];
  const members = [
    "export function buildOfficialMembersModel() {}",
    'import { View } from "react-native";',
    "setTimeout(run, 10);",
  ];
  assert.deepEqual(inspect(new Map([
    ["layout/graph.ts", graph.join("\n")],
    ["directory/model.ts", members.join("\n")],
    ["views/card.tsx", 'import "./card.css";\nimport Svg from "react-native-svg";\n<View dangerouslySetInnerHTML={{}} />;'],
  ])), [
    "layout/graph.ts:2:1 react", "layout/graph.ts:3:1 Date.now", "layout/graph.ts:3:13 Math.random",
    "layout/graph.ts:4:15 HTMLCanvasElement", "layout/graph.ts:5:14 SVGElement",
    "directory/model.ts:2:1 react-native", "directory/model.ts:3:1 setTimeout",
    "views/card.tsx:1:1 ./card.css", "views/card.tsx:2:1 react-native-svg",
    "views/card.tsx:3:7 dangerouslySetInnerHTML",
  ]);
});

test("client rules cover direct and string-keyed calls and properties", () => {
  function check(file: string, source: string, expected: string) {
    const errors = inspect(new Map([[file, source]]));
    assert.deepEqual(errors.map(error => error.slice(error.indexOf(" ") + 1)), [expected], source);
  }
  const graph = "export function buildSwarmGraphTopology() {}\n";
  const members = "export function buildOtherAgentsModel() {}\n";
  for (const access of [
    (name: string) => "." + name,
    (name: string) => '["' + name + '"]',
  ]) {
    check("web.ts", "globalThis" + access("setInterval") + "(tick, 1)", "setInterval");
    for (const global of [
      "document", "window", "localStorage", "sessionStorage", "navigator", "location", "history",
      "screen", "HTMLElement", "Element", "MutationObserver", "ResizeObserver", "IntersectionObserver",
      "getComputedStyle", "matchMedia", "indexedDB", "customElements",
    ]) {
      check("probe.ts", "globalThis" + access(global), global);
    }
    check("probe.ts", "view" + access("getBoundingClientRect") + "()", "getBoundingClientRect");
    for (const prop of ["className", "onClick", "dangerouslySetInnerHTML"]) {
      check("probe.ts", "view" + access(prop), prop);
    }
    for (const factory of ["createElement", "jsx", "jsxs", "jsxDEV"]) {
      check("probe.ts", "React" + access(factory) + '("div")', "<div>");
    }
    for (const file of ["team-panel.tsx", "composer-team-pill.tsx"]) {
      check(file, "agent" + access("reload") + "()", "reload");
    }
    for (const op of ["clear", "remove", "delete", "cancel", "hold", "resume", "pause", "edit", "reorder"]) {
      check("team-panel.tsx", "queue" + access(op) + "()", "queue." + op);
      check("team-panel.tsx", "agent" + access("queue") + access(op) + "()", "queue." + op);
    }
    const updater = "panel" + access("setDetailsExpanded") + "(() => panel" + access("loadBoardDetail") + "())";
    check("swarm-panel-section.tsx", updater, "detail fetch inside expansion updater");
    const timer = "globalThis" + access("setTimeout") + "(tick, 1)";
    check("swarm-board-model.ts", timer, "setTimeout");
    check("members.ts", members + timer, "setTimeout");
    check("graph.ts", graph + timer, "setTimeout");
    check("graph.ts", graph + "Date" + access("now") + "()", "Date.now");
    check("graph.ts", graph + "Math" + access("random") + "()", "Math.random");
    check("swarm-board-model.ts", "new globalThis" + access("RegExp") + "(pattern)", "dynamic RegExp");
  }
  check("swarm-board-model.ts", 'import React from "react"', "react");
  check("swarm-board-model.ts", 'export { View } from "react-native"', "react-native");
  check("swarm-board-model.ts", "new RegExp(pattern)", "dynamic RegExp");
  check("swarm-panel-section.tsx", "setDetailsExpanded(prev => { loadBoardDetail(); return !prev; })",
    "detail fetch inside expansion updater");
  check("team-panel.tsx", 'agent["queue"].clear()', "queue.clear");
  check("team-panel.tsx", 'agent.queue["remove"]()', "queue.remove");
  check("probe.ts", 'const props = { ["onClick"]: fn }', "onClick");
  check("probe.ts", 'const { ["document"]: doc } = globalThis', "document");
  assert.deepEqual(inspect(new Map([
    ["probe.ts", 'const setInterval = "tick"; host[setInterval](); settings["reload"]();'],
    ["team-panel.tsx", 'agent["queue"]["list"](); cache["clear"]();'],
    ["swarm-panel-section.tsx", 'setDetailsExpanded(true); panel["loadBoardDetail"]();'],
    ["settings-layout-model.ts", 'function subscribeSwarmVisibilityRefresh(env = globalThis) { env["window"]; }'],
  ])), []);
});

function messageBoardKeys(text: string) {
  const source = ts.createSourceFile("swarm-message-board.tsx", text, ts.ScriptTarget.Latest);
  const keys = new Set<string>();
  const keyPattern = /^(board|dashboard|collaboration|events|members|overview|panel|pool)(\.\w+)+$/;
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && keyPattern.test(node.text)) {
      keys.add(node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return keys;
}

test("message board rules collect literal keys from translations and filter maps", () => {
  const sample = [
    '// translate("board.comment")',
    'translate("board.title");',
    'const labels = { all: "panel.all", none: "other" };',
  ].join("\n");
  assert.deepEqual([...messageBoardKeys(sample)], ["board.title", "panel.all"]);
});

test("message board translation literals resolve in both languages", () => {
  const keys = messageBoardKeys(readFileSync(join(client, "swarm-message-board.tsx"), "utf8"));
  assert.ok(keys.size > 0);
  for (const locale of ["en", "zh-CN"]) {
    const resource = JSON.parse(readFileSync(join(client, "locales", "swarm." + locale + ".json"), "utf8"));
    for (const key of keys) {
      const value = key.split(".").reduce((object, part) => object?.[part], resource);
      assert.equal(typeof value, "string", locale + " " + key);
    }
  }
});
