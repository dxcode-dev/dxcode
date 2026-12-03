import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The packages Core's worker tests pre-bundle: every third-party package Core
 * and its tests import, every subpath included (a subpath left out would load
 * beside its bundle as a second copy of the package).
 *
 * A package of this workspace is never pre-bundled, whatever its scope
 * (`@dx/*`, `@dxcode/*`, or a later one): Vite keys its pre-bundle cache on the
 * lockfile and the config, not on a linked package's source, so a bundle of a
 * workspace package goes stale when its source changes and the tests run the
 * old code without a warning. A workspace package is one whose entry resolves
 * outside `node_modules`.
 */
export const prebundledPackageImports = (coreRoot: string) => {
  const roots = [
    "src",
    "test/worker",
    "../../packages/domain/src",
    "../../packages/api/src",
  ];
  // QuickJS ships WebAssembly that the root config compiles as Workerd does.
  const unbundled = /^(vitest|@jitl\/quickjs-|quickjs-emscripten)/;
  const imports = new Set<string>();
  const scan = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) scan(entryPath);
      else if (/\.tsx?$/.test(entry.name))
        for (const [, specifier] of readFileSync(entryPath, "utf8").matchAll(
          /(?:\bfrom|\bimport\(?)\s*["']([^"'./][^"']*)["']/g,
        ))
          if (
            specifier !== undefined &&
            !/^(node|cloudflare|workerd):/.test(specifier) &&
            !builtinModules.includes(specifier) &&
            !unbundled.test(specifier)
          )
            imports.add(specifier);
    }
  };
  for (const root of roots) scan(path.join(coreRoot, root));
  return [...imports]
    .filter((specifier) => {
      const resolved = resolvedPath(specifier);
      return resolved !== undefined && !isWorkspaceSource(resolved);
    })
    .sort();
};

/** Where a specifier resolves from Core, following links; undefined if not. */
export const resolvedPath = (specifier: string) => {
  try {
    const url = import.meta.resolve(specifier);
    return url.startsWith("file:") ? realpathSync(fileURLToPath(url)) : url;
  } catch {
    return undefined;
  }
};

/** A file of this workspace's own packages, not an installed dependency. */
export const isWorkspaceSource = (file: string) =>
  !file.split(path.sep).includes("node_modules");
