import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const client = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cache = new Map<string, { source: string; run: Function }>();
type Load = (specifier: string) => unknown;
type Options = {
  source?: string;
  classic?: boolean;
  react?: unknown;
  module?: { exports: object };
  globals?: Record<string, unknown>;
};

// Cache the compiled factory only. Each test still gets its own imports and module state.
export function evaluateTsx<T = Record<string, unknown>>(name: string, load: Load, options: Options = {}): T {
  const file = resolve(client, name);
  const source = options.source ?? readFileSync(file, "utf8");
  const globals = options.globals ?? {};
  const key = JSON.stringify([file, !!options.classic, Object.keys(globals)]);
  let entry = cache.get(key);
  if (entry?.source !== source) {
    const { outputText } = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
        jsx: options.classic ? ts.JsxEmit.React : ts.JsxEmit.ReactJSX,
      },
    });
    const run = new Function("require", "module", "exports", "React", "__filename", "__dirname",
      ...Object.keys(globals), outputText + "\n//# sourceURL=" + file);
    entry = { source, run };
    cache.set(key, entry);
  }
  const mod = options.module ?? { exports: {} };
  entry.run(load, mod, mod.exports, options.react, file, dirname(file), ...Object.values(globals));
  return mod.exports as T;
}

export function createLoader(stubs: Record<string, unknown>, globals?: Record<string, unknown>) {
  const modules = new Map<string, { exports: object }>();
  function load<T>(name: string): T {
    const file = resolve(client, name);
    const existing = modules.get(file);
    if (existing) return existing.exports as T;
    const mod = { exports: {} };
    modules.set(file, mod);
    const native = createRequire(file);
    try {
      return evaluateTsx<T>(file, specifier => {
        if (Object.hasOwn(stubs, specifier)) return stubs[specifier];
        if ((globals && specifier.startsWith("./") && specifier.endsWith(".ts")) ||
            specifier.endsWith(".tsx") || /(?:^|\/)(messages|swarm-translations|session-action-lock|settings-store)\.ts$/.test(specifier)) {
          return load(resolve(dirname(file), specifier));
        }
        return native(specifier);
      }, { module: mod, globals });
    } catch (error) {
      modules.delete(file);
      throw error;
    }
  }
  return load;
}
