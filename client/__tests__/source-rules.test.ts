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
const webProps = new Set(["className", "onClick"]);

type Rule = (node: ts.Node, checker: ts.TypeChecker) => string | undefined;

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

const countdownFiles = new Set(["settings-screen.tsx", "team-panel.tsx", "swarm-mode-card.tsx", "roster-timeline.tsx"]);
const queueWrites = new Set(["clear", "remove", "delete", "cancel", "hold", "resume", "pause", "edit", "reorder"]);

const rules: Rule[] = [
  node => {
    if (ts.isIdentifier(node) && node.text === "SidebarFooterIcon") return node.text;
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) &&
        node.text.includes("\u2014")) return "em dash in UI text";
    if (!ts.isCallExpression(node)) return;
    const file = node.getSourceFile().fileName;
    const target = node.expression;
    const name = ts.isIdentifier(target) ? target.text :
      ts.isPropertyAccessExpression(target) ? target.name.text : undefined;
    if (name === "setInterval" && countdownFiles.has(file)) return name;
    if (name === "reload" && (file === "team-panel.tsx" || file === "composer-team-pill.tsx")) return name;
    if (file === "team-panel.tsx" && ts.isPropertyAccessExpression(target) && queueWrites.has(target.name.text)) {
      const receiver = target.expression;
      if ((ts.isIdentifier(receiver) && receiver.text === "queue") ||
          (ts.isPropertyAccessExpression(receiver) && receiver.name.text === "queue")) return "queue." + target.name.text;
    }
  },
  (node, checker) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
      if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(key)) return;
      const name = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : "";
      if (webProps.has(name) || (browserNames.has(name) && globalObject(node.expression, checker))) return name;
      return;
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const source = node.parent.parent;
      const name = node.propertyName ?? node.name;
      if ((ts.isVariableDeclaration(source) || ts.isParameter(source)) && source.initializer && globalObject(source.initializer, checker) &&
          (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && browserNames.has(name.text)) return name.text;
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
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      const [tag] = node.arguments;
      if (ts.isIdentifier(name) && elementFactories.has(name.text) && tag &&
          ts.isStringLiteralLike(tag) && /^[a-z]/.test(tag.text)) return "<" + tag.text + ">";
      return;
    }
    if (!(ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))) return;
    if (ts.isIdentifier(node.tagName) && /^[a-z]/.test(node.tagName.text)) return "<" + node.tagName.text + ">";
  },
  node => {
    if (ts.isJsxAttribute(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) ||
        ts.isPropertySignature(node) || ts.isMethodDeclaration(node)) {
      const name = node.name;
      if ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && webProps.has(name.text)) return name.text;
    }
  },
];

// Temporary while visibility handling and its target types move into client/web.ts.
function visibilityException(file: string, node: ts.Node, violation: string) {
  if (file !== "settings-layout-model.ts" || !["window", "document"].includes(violation)) return false;
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "env") {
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
    if (file === "web.ts") continue;
    // A script's top-level declarations must not shadow browser globals in a sibling file.
    const host = ts.createCompilerHost(options);
    const source = ts.createSourceFile(file, text, options.target, true);
    host.getSourceFile = name => name === file ? source : undefined;
    const program = ts.createProgram([file], options, host);
    assert.equal(program.getSourceFile(file), source);
    const checker = program.getTypeChecker();
    function visit(node: ts.Node) {
      for (const rule of rules) {
        const violation = rule(node, checker);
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

test("client surfaces keep browser APIs and HTML inside web.ts", () => {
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
  assert.ok(files.has("swarm-dashboard.tsx"));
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
    "indirect.ts:1:1 window", "indirect.ts:2:1 document", "indirect.ts:3:9 navigator",
    "indirect.ts:4:9 localStorage", "indirect.ts:5:44 sessionStorage",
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
