import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { UserConsoleLog } from "vitest";
import { defineConfig } from "vitest/config";
import type { Reporter, TestCase, TestModule, Vitest } from "vitest/node";
import { WeightedShardSequencer } from "./scripts/test-shard-sequencer.js";

// Workerd imports `.wasm` files as compiled modules; Node would treat them as
// ES module integrations instead, so compile them the same way under test.
const compiledWasmQuery = "?dx-compiled-wasm";

// The web app ships compiled by the React Compiler and has no manual
// memoization, so its tests compile the same sources with the same transform
// as `react({ compiler: true })`. Test files stay plain, like production.
const { transformSync: compileReact } = createRequire(
  new URL("./apps/web/package.json", import.meta.url),
)("oxc-transform-react") as typeof import("oxc-transform-react");
const productionPackageTest = "scripts/production-package.test.mjs";
const compiledWebSource = /\/apps\/web\/src\/(?!.*\.test\.tsx?$).*\.tsx?$/;

/**
 * Records a test file that has run far longer than any file should, while
 * the run still goes on: the file, the tests that started and never finished,
 * and the file's last console lines. A file that hangs past every test and
 * hook timeout (its page's event loop blocked, or its frame gone) never
 * reports anything itself, and the run only ends at its time limit; this is
 * what is left to say where it stopped.
 *
 * It writes `<file>.json` to DX_STUCK_TEST_DIR (Release's gate parts set it
 * outside the tree they check is unchanged, and upload it when they fail), or
 * to the system's temporary folder. It only observes: it never changes a
 * result, and it keeps no reference that holds the process open.
 */
class StuckTestRecorder implements Reporter {
  /** A file still running after this long is stuck: the slowest take ~1 min. */
  static readonly stuckAfterMs =
    Number(process.env.DX_STUCK_TEST_AFTER_SECONDS ?? 240) * 1000;
  /** How many of a file's latest console lines to keep, and how long each. */
  static readonly keepLines = 40;
  static readonly maxLine = 2_000;

  #root = process.cwd();
  #modules = new Map<
    string,
    {
      since: number;
      tests: Map<string, number>;
      lines: string[];
      recorded: boolean;
    }
  >();
  /** A task id to its file. */
  #taskFiles = new Map<string, string>();
  #timer: ReturnType<typeof setInterval> | undefined;

  onInit(vitest: Vitest) {
    this.#root = vitest.config.root;
    this.#timer = setInterval(
      () => this.#check(),
      Math.min(30_000, StuckTestRecorder.stuckAfterMs / 4),
    );
    this.#timer.unref();
  }

  onTestRunEnd() {
    clearInterval(this.#timer);
  }

  #file(testModule: TestModule) {
    return relative(this.#root, testModule.moduleId);
  }

  onTestModuleQueued(testModule: TestModule) {
    this.#modules.set(this.#file(testModule), {
      since: Date.now(),
      tests: new Map(),
      lines: [],
      recorded: false,
    });
    this.#taskFiles.set(testModule.id, this.#file(testModule));
  }

  onTestModuleStart(testModule: TestModule) {
    const module = this.#modules.get(this.#file(testModule));
    if (module !== undefined) module.since = Date.now();
  }

  onTestCaseReady(testCase: TestCase) {
    const file = this.#file(testCase.module);
    this.#taskFiles.set(testCase.id, file);
    this.#modules.get(file)?.tests.set(testCase.fullName, Date.now());
  }

  onTestCaseResult(testCase: TestCase) {
    this.#modules
      .get(this.#file(testCase.module))
      ?.tests.delete(testCase.fullName);
  }

  onTestModuleEnd(testModule: TestModule) {
    this.#modules.delete(this.#file(testModule));
  }

  onUserConsoleLog(log: UserConsoleLog) {
    const file =
      log.taskId === undefined ? undefined : this.#taskFiles.get(log.taskId);
    const module = file === undefined ? undefined : this.#modules.get(file);
    if (module === undefined) return;
    const content = String(log.content).slice(0, StuckTestRecorder.maxLine);
    module.lines.push(
      `${new Date(log.time).toISOString()} ${log.type} ${content}`,
    );
    if (module.lines.length > StuckTestRecorder.keepLines) module.lines.shift();
  }

  #check() {
    const now = Date.now();
    for (const [file, module] of this.#modules) {
      if (
        module.recorded ||
        now - module.since < StuckTestRecorder.stuckAfterMs
      )
        continue;
      module.recorded = true;
      const directory =
        process.env.DX_STUCK_TEST_DIR ?? join(tmpdir(), "dx-stuck-tests");
      mkdirSync(directory, { recursive: true });
      // Vitest holds a passing run's console output back until a test ends,
      // so a test that never ends never shows it here; a browser page sends
      // its own tail instead (the `dxConsoleTail` command in
      // apps/web/vitest.browser.config.ts), by the file's absolute path.
      const pageTail = consoleTails().get(join(this.#root, file)) ?? [];
      const record = {
        file,
        runningForSeconds: Math.round((now - module.since) / 1000),
        unfinishedTests: [...module.tests].map(([name, since]) => ({
          name,
          runningForSeconds: Math.round((now - since) / 1000),
        })),
        lastConsoleLines: (module.lines.length > 0 ? module.lines : pageTail)
          .slice(-StuckTestRecorder.keepLines)
          .map((line) => line.slice(0, StuckTestRecorder.maxLine)),
      };
      writeFileSync(
        join(directory, `${file.replaceAll(/[^\w.-]+/g, "_")}.json`),
        `${JSON.stringify(record, null, 1)}\n`,
      );
      console.error(
        `stuck-test-recorder: ${file} has run ${record.runningForSeconds} s; recorded in ${directory}.`,
      );
    }
  }
}

/** Each browser test file's latest console lines, kept on the global object. */
const consoleTails = (): Map<string, string[]> =>
  ((
    globalThis as { __dxConsoleTails?: Map<string, string[]> }
  ).__dxConsoleTails ??= new Map());

export default defineConfig({
  plugins: [
    {
      name: "dx-react-compiler",
      enforce: "pre",
      transform(code, id) {
        const [path] = id.split("?");
        if (path === undefined || !compiledWebSource.test(path)) return null;
        const result = compileReact(path, code, {
          jsx: { runtime: "automatic", development: false, refresh: false },
          reactCompiler: true,
          sourcemap: true,
        });
        if (result.fatal)
          throw new Error(result.errors.map((e) => e.message).join("\n"));
        return { code: result.code, map: result.map };
      },
    },
    {
      name: "dx-compiled-wasm",
      enforce: "pre",
      async resolveId(source, importer) {
        if (!source.endsWith(".wasm")) return null;
        const resolved = await this.resolve(source, importer, {
          skipSelf: true,
        });
        return resolved && `${resolved.id}${compiledWasmQuery}`;
      },
      load(id) {
        if (!id.endsWith(compiledWasmQuery)) return null;
        const bytes = readFileSync(id.slice(0, -compiledWasmQuery.length));
        return `export default new WebAssembly.Module(Uint8Array.from(atob(${JSON.stringify(bytes.toString("base64"))}), (c) => c.charCodeAt(0)));`;
      },
    },
  ],
  test: {
    sequence: { sequencer: WeightedShardSequencer },
    // Console output from passing tests buried CI failures in thousands of lines.
    silent: "passed-only",
    // A file stuck past every timeout says where it stopped.
    reporters: ["default", new StuckTestRecorder()],
    projects: [
      {
        extends: true,
        test: {
          name: "node-unit-contract",
          // Worker threads start faster than forked processes: about a fifth
          // less CPU for the same files.
          pool: "threads",
          server: { deps: { inline: [/\.wasm\?dx-compiled-wasm$/] } },
          setupFiles: [
            fileURLToPath(
              new URL("./scripts/test-network-setup.ts", import.meta.url),
            ),
          ],
          exclude: [
            "internal/**",
            "apps/core/test/worker/**/*.test.ts",
            "apps/core/test/lifecycle-fixture/**/*.test.ts",
            "**/*.eval.test.ts",
            "**/*.browser.test.{ts,tsx}",
            "**/dist/**",
            "**/node_modules/**",
            productionPackageTest,
          ],
        },
      },
      // Builds every app into its dist, so the verifier runs it beside the
      // package builds instead of with the other node tests.
      {
        extends: true,
        test: {
          name: "production-package",
          include: [productionPackageTest],
          setupFiles: [
            fileURLToPath(
              new URL("./scripts/test-network-setup.ts", import.meta.url),
            ),
          ],
        },
      },
      // React rendering tests run compiled, in headless Chromium.
      "apps/web/vitest.browser.config.ts",
      // Phone touch-screen tests, in a browser of their own.
      "apps/web/vitest.browser-touch.config.ts",
    ],
  },
});
