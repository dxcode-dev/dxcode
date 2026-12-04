#!/usr/bin/env node
// Type-checks plugin code as an author outside this repository has it: the
// SDK alone under node_modules/@dxcode/plugin, and nothing else installed
// (no effect, no @dxcode/plugin-api, no @types/node). It compiles:
//
// - a small TypeScript plugin that calls derived operations
//   (`ctx.storage`, `ctx.threads.open`, `ctx.notifications`) and custom
//   ones (`ctx.fetch`, the Thread handle, `ctx.$`), with `strict`;
// - every example plugin under examples/plugins, JavaScript checked with
//   `checkJs`, which must report exactly the errors they reported before
//   the table generated the SDK's types, and no new one. The public export
//   leaves examples/ out, so there only the plugin above is checked.
//
//   node packages/plugin-api/scripts/check-sdk-alone.mjs
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../../..");
const tsc = join(repo, "node_modules/.bin/tsc");
const scratch = mkdtempSync(join(tmpdir(), "dx-sdk-alone-"));

/**
 * What the examples' own code gets wrong under checkJs (file: error code ×
 * count), recorded against the hand-written SDK before the table generated
 * it. A change that adds or alters an error here fails the check.
 */
const EXAMPLE_ERRORS = {
  "examples/log-watch-alerts/dev.dxcode/classify.js: TS2362": 1,
  "examples/log-watch-alerts/dev.dxcode/classify.js: TS2363": 1,
  "examples/log-watch-alerts/dev.dxcode/index.js: TS2339": 24,
  "examples/log-watch-alerts/dev.dxcode/index.js: TS2739": 4,
  "examples/log-watch-alerts/dev.dxcode/store.js: TS2339": 1,
  "examples/phone-calls/dev.dxcode/vobiz.js: TS2339": 1,
  // The same error as before: `dx.on` gained an overload for events of
  // other plugins (step 5), so TypeScript reports "no overload matches"
  // (TS2769) where it reported the argument (TS2345).
  "examples/thread-scribe/dev.dxcode/index.js: TS2769": 1,
};

const sample = `import { definePlugin, type ShellResult, type ThreadInfo } from "@dxcode/plugin";

export default definePlugin((dx) => {
  dx.registerTool({
    name: "probe",
    description: "Calls a derived and a custom operation of each kind.",
    execute: async (_input, ctx) => {
      // Derived from the table.
      const count = (await ctx.storage.get<number>("count")) ?? 0;
      await ctx.storage.set("count", count + 1);
      const keys: ReadonlyArray<string> = await ctx.storage.list();
      const region = (await ctx.settings.get()).region;
      const opened = await ctx.threads?.open?.({ prompt: "Look.", key: "probe" });
      if (opened !== undefined) await ctx.threads?.post?.(opened.threadId, "A note.", { wake: false });
      const sent = await ctx.notifications?.send?.({ threadId: "thr_1", subject: "Hi", message: "Hello", ask: { id: "a" } });
      const state = sent?.ask?.state;
      const token = await ctx.identity?.token("https://cloud.example", 600);
      // Written by hand, tied to the table.
      const page = await ctx.fetch?.("https://example.com/", { method: "GET" });
      const status: number | undefined = page?.status;
      const info: ThreadInfo = await ctx.thread.info!();
      await ctx.thread.note?.("Seen.");
      const shell: ShellResult | undefined = ctx.$ === undefined ? undefined : await ctx.$\`git status\`;
      return { count, keys, region, state, token: token?.expiresAt, status, title: info.title, exit: shell?.exitCode };
    },
  });
});
`;

const run = (project) => {
  try {
    execFileSync(tsc, ["-p", project, "--pretty", "false"], {
      cwd: scratch,
      encoding: "utf8",
    });
    return "";
  } catch (error) {
    return String(error.stdout ?? "");
  }
};

let failed = false;
try {
  // The SDK as installed: its package.json and sources, nothing more.
  const sdk = join(scratch, "node_modules/@dxcode/plugin");
  mkdirSync(sdk, { recursive: true });
  cpSync(join(repo, "packages/plugin/package.json"), join(sdk, "package.json"));
  cpSync(join(repo, "packages/plugin/src"), join(sdk, "src"), {
    recursive: true,
  });
  const compilerOptions = {
    target: "ES2023",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    lib: ["ES2023", "DOM"],
    types: [],
    noEmit: true,
    skipLibCheck: false,
  };

  // 1. A TypeScript plugin, strict.
  mkdirSync(join(scratch, "sample"));
  writeFileSync(join(scratch, "sample/index.ts"), sample);
  writeFileSync(
    join(scratch, "sample/package.json"),
    JSON.stringify({ type: "module" }),
  );
  writeFileSync(
    join(scratch, "sample/tsconfig.json"),
    JSON.stringify({
      compilerOptions: { ...compilerOptions, strict: true },
      include: ["index.ts"],
    }),
  );
  const sampleErrors = run("sample/tsconfig.json");
  if (sampleErrors !== "") {
    failed = true;
    console.error(
      `A TypeScript plugin with only the SDK installed does not compile:\n${sampleErrors}`,
    );
  }

  // 2. The example plugins, as they are, where the tree has them.
  const examples = join(repo, "examples/plugins");
  if (existsSync(examples)) {
    cpSync(examples, join(scratch, "examples"), {
      recursive: true,
    });
    writeFileSync(
      join(scratch, "examples/package.json"),
      JSON.stringify({ type: "module" }),
    );
    writeFileSync(
      join(scratch, "tsconfig.examples.json"),
      JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          strict: false,
          allowJs: true,
          checkJs: true,
        },
        include: readdirSync(join(scratch, "examples")).flatMap((name) => [
          `examples/${name}/dev.dxcode/**/*.js`,
          `examples/${name}/*.js`,
        ]),
      }),
    );
    const counts = {};
    for (const line of run("tsconfig.examples.json").split("\n")) {
      const match = /^(.+?)\(\d+,\d+\): error (TS\d+)/.exec(line);
      if (match === null) continue;
      const key = `${match[1]}: ${match[2]}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    if (process.argv.includes("--print"))
      console.log(JSON.stringify(counts, Object.keys(counts).sort(), 2));
    const keys = new Set([
      ...Object.keys(counts),
      ...Object.keys(EXAMPLE_ERRORS),
    ]);
    const changed = [...keys].filter(
      (key) => (counts[key] ?? 0) !== (EXAMPLE_ERRORS[key] ?? 0),
    );
    if (changed.length > 0) {
      failed = true;
      console.error(
        `The example plugins type-check differently against the SDK:\n${changed
          .map(
            (key) =>
              `  ${key}: ${EXAMPLE_ERRORS[key] ?? 0} before, ${counts[key] ?? 0} now`,
          )
          .join("\n")}`,
      );
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
console.log(
  existsSync(join(repo, "examples/plugins"))
    ? "A plugin with only the SDK installed type-checks, and the example plugins report only the errors they had."
    : "A plugin with only the SDK installed type-checks (this tree has no example plugins).",
);
