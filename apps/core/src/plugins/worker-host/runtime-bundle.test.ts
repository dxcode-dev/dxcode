import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
import { describe, expect, it } from "vitest";
import { orbRuntimeFiles } from "../hosts/orb/runtime-files.js";
import { QUICKJS_SHIMS, quickjsDxModules } from "./quickjs-host.js";
import {
  API_MODULE,
  apiModuleSource,
  RUNTIME_MODULE,
  runtimeModuleSource,
} from "./runtime.js";

/**
 * The code dx writes into a plugin's runtimes (its Dynamic Worker, QuickJS,
 * and an Orb process) reads the operation table only as a JSON copy, so
 * `effect` and `@dxcode/plugin-api` never reach plugin code. Ways that could
 * fail, each checked below:
 *
 * 1. Someone imports a package into the runtime module, the API module, the
 *    QuickJS modules, or an Orb file: every import must be `node:*`,
 *    `cloudflare:workers`, the plugin's entry, or another dx-written module.
 * 2. The JSON copy of the table picks up more of it, such as a schema
 *    turned into JSON Schema: the copy must be exactly each operation's
 *    name, `form`, `grant`, and `args`, and survive a JSON round trip.
 * 3. A schema leaks into any dx-written module some other way: none of them
 *    holds Effect's markers (`~effect/Schema`, `~standard`, an AST `_tag`).
 */

const ENTRY = "index.js";
const DX_MODULES = new Set([
  RUNTIME_MODULE,
  API_MODULE,
  "dx-quickjs-driver.js",
  "main.mjs",
  "loader.mjs",
  "workers.mjs",
  "api.mjs",
  "runtime.mjs",
]);

const modules = async (): Promise<Record<string, string>> => {
  const orb = await orbRuntimeFiles(ENTRY);
  return {
    [`worker/${RUNTIME_MODULE}`]: runtimeModuleSource(ENTRY),
    [`worker/${API_MODULE}`]: apiModuleSource,
    ...Object.fromEntries(
      Object.entries(quickjsDxModules()).map(([name, source]) => [
        `quickjs/${name}`,
        source,
      ]),
    ),
    "quickjs/shims": QUICKJS_SHIMS,
    ...Object.fromEntries(
      orb.files.map(({ path, content }) => [`orb/${path}`, content]),
    ),
  };
};

/** Every module specifier a source imports or re-exports. */
const specifiers = (source: string) =>
  [
    ...source.matchAll(
      /\b(?:import|export)\s*(?:[\w*{}\s,$]+?\s*from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    ),
  ].map((match) => match[1] ?? match[2] ?? "");

const allowed = (specifier: string) =>
  specifier.startsWith("node:") ||
  specifier === "cloudflare:workers" ||
  specifier === "dx:plugin-entry" ||
  specifier === `./${ENTRY}` ||
  (specifier.startsWith("./") && DX_MODULES.has(specifier.slice(2)));

describe("the plugin runtimes dx writes", () => {
  it("import only Workers and Node built-ins, the plugin's entry, and each other", async () => {
    // 1.
    const found = Object.entries(await modules()).flatMap(([name, source]) =>
      specifiers(source).map((specifier) => ({ name, specifier })),
    );
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter(({ specifier }) => !allowed(specifier))).toEqual([]);
  });

  it("carry the operation table as plain JSON: names, forms, grants, and arguments", () => {
    // 2.
    const source = runtimeModuleSource(ENTRY);
    const literal = /const OPERATIONS = new Map\((\[.*?\])\);\n/s.exec(
      source,
    )?.[1];
    expect(literal).toBeDefined();
    const table = JSON.parse(literal ?? "[]") as Array<
      [string, Record<string, unknown>]
    >;
    expect(JSON.stringify(table)).toBe(literal);
    // Exactly each operation's name, form, grant, and arguments: nothing
    // else of the table, so a field added to the copy fails here.
    expect(table).toEqual(
      Object.entries(PLUGIN_OPERATIONS).map(([name, operation]) => [
        name,
        {
          form: operation.form,
          ...("grant" in operation ? { grant: operation.grant } : {}),
          args: operation.args,
        },
      ]),
    );
  });

  it("hold no schema", async () => {
    // 3.
    for (const [name, source] of Object.entries(await modules()))
      expect({
        name,
        leak: /~effect\/Schema|~standard|"_tag"/.exec(source)?.[0],
      }).toEqual({ name, leak: undefined });
  });
});
