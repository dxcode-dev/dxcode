import { declaresScreen, PluginBundleCode } from "@dx/domain";
import {
  MAX_WEB_PATH_CHARS,
  PLUGIN_GUARD_NAMES,
  PLUGIN_GUARDS,
} from "@dxcode/plugin-api/limits";
import { Effect, Result, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { PluginGuardBindings } from "../../../plugins/guards.js";
import {
  NODE_MODULES_REFUSAL,
  SHELL_MODE_REFUSAL,
  webTreeOf,
} from "./dx-screens.js";
import { pluginPermissionDiff } from "./permission-diff.js";
import { readPluginBundle } from "./read-bundle.js";
import { readZipArchive } from "./zip.js";
import { buildZip, type FixtureEntry } from "./zip-fixture.js";

/*
 * The manifest reader for screens (wiki/plugin-screens-design.md, step 8
 * build item 2), on the reader every install path runs. Ways it could
 * fail, each covered below:
 *
 * 1. A view with both `file` and `module` installs as one of them.
 * 2. A module outside web/ (dev.dxcode/, `..`, a non-.js file) is accepted,
 *    so Core would serve a file it never meant as a screen.
 * 3. A file type off the list (`.html`, `.mjs`) lands under web/ and is
 *    served from dx's origin.
 * 4. A permission off the closed list reaches the frame's `allow`.
 * 5. `node_modules/` under web/ installs, or is refused only for its size.
 * 6. A guard is not applied, applied from its default when the operator
 *    raised it, or refused without naming the guard; a setting above its
 *    ceiling (minWidth, connect hosts) installs.
 * 7. `mode: "shell"` installs, or is refused without the page's reason.
 * 8. A package without a screen has its web/ folder read, so a plugin that
 *    ships an unrelated web/ folder stops installing.
 * 9. The tree does not change with a file's bytes or name, so an old
 *    tree's URL would keep answering after an update.
 * 10. A stored version from before screens no longer decodes.
 * 11. An update that adds a host or a permission to a screen does not ask
 *    for a new review.
 */

const PLUGIN = "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";
const MIB = 1_048_576;

const manifest = (views: ReadonlyArray<unknown>, extra = {}) => ({
  name: "plugin.json",
  content: JSON.stringify({
    $schema: PLUGIN,
    name: "acme.oncall",
    version: "1.5.0",
    extensions: {
      "dev.dxcode": {
        apiVersion: 1,
        entry: "dev.dxcode/index.js",
        views,
        ...extra,
      },
    },
  }),
});

const entry = {
  name: "dev.dxcode/index.js",
  content: "export default () => {};\n",
};
const screenModule = { name: "web/oncall.js", content: "export default {};\n" };
const oncall = {
  id: "oncall",
  title: "On-call schedule",
  module: "web/oncall.js",
};

const read = (entries: ReadonlyArray<FixtureEntry>, guards?: string) =>
  Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const archive = yield* readZipArchive(
          yield* Effect.promise(() => buildZip(entries)),
          {
            maxArchiveBytes: 30 * MIB,
            maxEntries: 20_000,
          },
        );
        return yield* readPluginBundle(archive, {
          root: "",
          fallbackName: "oncall",
        });
      }).pipe(
        Effect.provideService(
          PluginGuardBindings,
          guards === undefined ? {} : { DX_PLUGIN_GUARDS: guards },
        ),
      ),
    ),
  );

const installs = async (
  entries: ReadonlyArray<FixtureEntry>,
  guards?: string,
) => {
  const result = await read(entries, guards);
  if (Result.isFailure(result))
    throw new Error(`refused: ${JSON.stringify(result.failure)}`);
  return result.success;
};

const refusal = async (
  entries: ReadonlyArray<FixtureEntry>,
  guards?: string,
) => {
  const result = await read(entries, guards);
  if (Result.isSuccess(result)) throw new Error("installed");
  return (
    (result.failure as { reason?: string }).reason ?? String(result.failure)
  );
};

/** Bytes that do not compress, so a size is the archive's too. */
const noise = (bytes: number) => {
  const content = new Uint8Array(bytes);
  for (let start = 0; start < bytes; start += 65_536)
    crypto.getRandomValues(
      content.subarray(start, Math.min(bytes, start + 65_536)),
    );
  return content;
};

describe("a screen in the manifest", () => {
  it("installs with every default filled, its web/ files hashed, and a tree", async () => {
    const bundle = await installs([
      manifest([
        { id: "dashboard", title: "Log Watch", file: "views/dashboard.json" },
        {
          ...oncall,
          minWidth: 720,
          connect: ["wss://*.realtime.example.com"],
          allow: ["camera"],
        },
      ]),
      entry,
      {
        name: "views/dashboard.json",
        content: JSON.stringify({
          title: "Watch",
          parts: [{ type: "text", bind: "note" }],
        }),
      },
      screenModule,
      { name: "web/grid.css", content: "body{}" },
      { name: "web/img/logo.png", content: new Uint8Array([137, 80, 78, 71]) },
    ]);
    const code = bundle.manifest.code;
    expect(declaresScreen(code)).toBe(true);
    expect(code?.screens).toEqual([
      {
        id: "oncall",
        title: "On-call schedule",
        show: ["page"],
        module: "web/oncall.js",
        mode: "frame",
        minWidth: 720,
        places: ["tab"],
        connect: ["wss://*.realtime.example.com"],
        allow: ["camera"],
      },
    ]);
    expect(
      bundle.webFiles?.map(({ path, mediaType, bytes }) => ({
        path,
        mediaType,
        bytes,
      })),
    ).toEqual([
      { path: "web/grid.css", mediaType: "text/css; charset=utf-8", bytes: 6 },
      { path: "web/img/logo.png", mediaType: "image/png", bytes: 4 },
      {
        path: "web/oncall.js",
        mediaType: "text/javascript; charset=utf-8",
        bytes: 19,
      },
    ]);
    expect(code?.webTree).toBe(await webTreeOf(bundle.webFiles ?? []));
    // The tree is part of what the install reviewed.
    expect(code?.webTree).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps places, dock, and allow in a fixed order, each once", async () => {
    const bundle = await installs([
      manifest([
        {
          ...oncall,
          places: ["popout", "dock", "tab", "dock"],
          dock: { width: 340, height: 260 },
          allow: ["fullscreen", "camera", "camera"],
        },
      ]),
      entry,
      screenModule,
    ]);
    const [screen] = bundle.manifest.code?.screens ?? [];
    expect(screen?.places).toEqual(["tab", "dock", "popout"]);
    expect(screen?.dock).toEqual({ width: 340, height: 260 });
    expect(screen?.allow).toEqual(["camera", "fullscreen"]);
  });

  it("changes the tree when a file's bytes or name change", async () => {
    const tree = async (files: ReadonlyArray<FixtureEntry>) =>
      (await installs([manifest([oncall]), entry, ...files])).manifest.code
        ?.webTree;
    const first = await tree([
      screenModule,
      { name: "web/a.css", content: "a{}" },
    ]);
    expect(
      await tree([screenModule, { name: "web/a.css", content: "b{}" }]),
    ).not.toBe(first);
    expect(
      await tree([screenModule, { name: "web/b.css", content: "a{}" }]),
    ).not.toBe(first);
    expect(
      await tree([screenModule, { name: "web/a.css", content: "a{}" }]),
    ).toBe(first);
  });

  it.each([
    [
      "both file and module",
      [{ ...oncall, file: "views/dashboard.json" }],
      "never both",
    ],
    [
      "a module in dev.dxcode/",
      [{ ...oncall, module: "dev.dxcode/index.js" }],
      "under web/",
    ],
    [
      "a module outside the plugin",
      [{ ...oncall, module: "../web/oncall.js" }],
      "under web/",
    ],
    [
      "a module that is not .js",
      [{ ...oncall, module: "web/grid.css" }],
      "under web/",
    ],
    [
      "a missing module",
      [{ ...oncall, module: "web/missing.js" }],
      "web/missing.js is missing",
    ],
    [
      "a permission off the closed list",
      [{ ...oncall, allow: ["geolocation"] }],
      "camera, microphone, display-capture",
    ],
    ["a show other than page", [{ ...oncall, show: ["card"] }], '["page"]'],
    [
      "places without tab",
      [{ ...oncall, places: ["dock"], dock: { width: 1, height: 1 } }],
      "always holds tab",
    ],
    [
      "dock without its size",
      [{ ...oncall, places: ["tab", "dock"] }],
      "dock must give its size",
    ],
    [
      "a connect host with a path",
      [{ ...oncall, connect: ["https://a.example.com/x"] }],
      "connect is",
    ],
    [
      "a connect host that is a CSP keyword",
      [{ ...oncall, connect: ["'unsafe-eval'"] }],
      "connect is",
    ],
    [
      "a plain http connect host",
      [{ ...oncall, connect: ["http://a.example.com"] }],
      "connect is",
    ],
    ["the reserved id app", [{ ...oncall, id: "app" }], "The id app is taken"],
  ])("refuses %s", async (_name, views, reason) => {
    expect(
      await refusal([
        manifest(views),
        entry,
        screenModule,
        { name: "web/grid.css", content: "a{}" },
        {
          name: "views/dashboard.json",
          content: JSON.stringify({ parts: [] }),
        },
      ]),
    ).toContain(reason);
  });

  it("refuses a screen whose id a data view took", async () => {
    expect(
      await refusal([
        manifest([
          { id: "oncall", title: "Data", file: "views/dashboard.json" },
          oncall,
        ]),
        entry,
        screenModule,
        {
          name: "views/dashboard.json",
          content: JSON.stringify({
            title: "Watch",
            parts: [{ type: "text", bind: "note" }],
          }),
        },
      ]),
    ).toContain("Another view already has the id oncall");
  });

  it('refuses mode "shell" with the reason, and any mode but frame', async () => {
    expect(
      await refusal([
        manifest([{ ...oncall, mode: "shell" }]),
        entry,
        screenModule,
      ]),
    ).toContain(SHELL_MODE_REFUSAL);
    expect(
      await refusal([
        manifest([{ ...oncall, mode: "inline" }]),
        entry,
        screenModule,
      ]),
    ).toContain("a screen's mode is frame");
    const bundle = await installs([
      manifest([{ ...oncall, mode: "frame" }]),
      entry,
      screenModule,
    ]);
    expect(bundle.manifest.code?.screens?.[0]?.mode).toBe("frame");
  });

  it.each([
    ["web/index.html"],
    ["web/app.mjs"],
    ["web/README"],
    ["web/data.json"],
  ])("refuses %s, a file type off the list", async (path) => {
    expect(
      await refusal([
        manifest([oncall]),
        entry,
        screenModule,
        { name: path, content: "x" },
      ]),
    ).toContain(`${path}: web/ holds .js, .css, .wasm`);
  });

  it("refuses node_modules under web/ by name, whatever its size", async () => {
    expect(
      await refusal([
        manifest([oncall]),
        entry,
        screenModule,
        { name: "web/node_modules/preact/index.js", content: "x" },
      ]),
    ).toBe(NODE_MODULES_REFUSAL);
    // Before the file count: 6,000 files is over web.files, but the name
    // is what it is refused for.
    expect(
      await refusal([
        manifest([oncall]),
        entry,
        screenModule,
        ...Array.from({ length: 6_000 }, (_, index) => ({
          name: `web/node_modules/dep/f${index}.js`,
          content: "",
        })),
      ]),
    ).toBe(NODE_MODULES_REFUSAL);
  });

  it("leaves a package without a screen's web/ folder unread, as before", async () => {
    const bundle = await installs([
      manifest([
        { id: "dashboard", title: "Log Watch", file: "views/dashboard.json" },
      ]),
      entry,
      {
        name: "views/dashboard.json",
        content: JSON.stringify({
          title: "Watch",
          parts: [{ type: "text", bind: "note" }],
        }),
      },
      { name: "web/index.html", content: "<p>a program's page</p>" },
      { name: "web/node_modules/x/index.js", content: "x" },
    ]);
    expect(bundle.manifest.code?.screens).toBeUndefined();
    expect(bundle.manifest.code?.webTree).toBeUndefined();
    expect(bundle.webFiles).toBeUndefined();
  });
});

describe("hidden files and many data views", () => {
  it("leaves hidden files under web/ out, with a note", async () => {
    const bundle = await installs([
      manifest([oncall]),
      entry,
      screenModule,
      { name: "web/.gitkeep", content: "" },
      { name: "web/.vite/manifest.json", content: "{}" },
    ]);
    expect(bundle.webFiles?.map(({ path }) => path)).toEqual(["web/oncall.js"]);
    expect(bundle.manifest.skipped.map(({ path }) => path)).toEqual(
      expect.arrayContaining(["web/.gitkeep", "web/.vite/manifest.json"]),
    );
  });

  it("leaves data views past views.perPlugin out, as before, when there is no screen", async () => {
    const views = Array.from({ length: 9 }, (_, index) => ({
      id: `view-${index}`,
      title: `View ${index}`,
      file: "views/dashboard.json",
    }));
    const bundle = await installs([
      manifest(views),
      entry,
      {
        name: "views/dashboard.json",
        content: JSON.stringify({
          title: "Watch",
          parts: [{ type: "text", bind: "note" }],
        }),
      },
    ]);
    expect(bundle.manifest.code?.dataViews?.length).toBe(8);
    expect(
      bundle.manifest.skipped.some(({ reason }) =>
        reason.includes("views.perPlugin"),
      ),
    ).toBe(true);
  });

  it("says one byte over a limit is over it", async () => {
    const reason = await refusal(
      [
        manifest([oncall]),
        entry,
        screenModule,
        { name: "web/big.wasm", content: noise(MIB + 1), method: 0 },
      ],
      JSON.stringify({ "web.fileBytes": MIB }),
    );
    expect(reason).toContain(
      "web/big.wasm holds 1.000001 MiB; a file under web/ holds at most 1 MiB",
    );
  });
});

describe("the guards on web/ and views", () => {
  it("installs 11 MiB of web/ and refuses 13 MiB, naming web.totalBytes", async () => {
    const files = (mebibytes: number) =>
      Array.from({ length: mebibytes }, (_, index) => ({
        name: `web/chunk-${index}.wasm`,
        content: noise(MIB),
        method: 0 as const,
      }));
    const bundle = await installs([
      manifest([oncall]),
      entry,
      screenModule,
      ...files(11),
    ]);
    expect(bundle.webFiles?.length).toBe(12);
    const reason = await refusal([
      manifest([oncall]),
      entry,
      screenModule,
      ...files(13),
    ]);
    expect(reason).toBe(
      "web/ holds 13 MiB; a plugin's web/ holds at most 12 MiB (the deployment's web.totalBytes). Your operator can raise it in DX_PLUGIN_GUARDS.",
    );
    // The operator's number applies: raised, the same 13 MiB installs.
    const raised = await installs(
      [manifest([oncall]), entry, screenModule, ...files(13)],
      JSON.stringify({ "web.totalBytes": 16 * MIB }),
    );
    expect(raised.webFiles?.length).toBe(14);
  });

  it("refuses one file over web.fileBytes, naming it", async () => {
    const reason = await refusal(
      [
        manifest([oncall]),
        entry,
        screenModule,
        { name: "web/big.wasm", content: noise(2 * MIB), method: 0 },
      ],
      JSON.stringify({ "web.fileBytes": MIB }),
    );
    expect(reason).toContain(
      "web/big.wasm holds 2 MiB; a file under web/ holds at most 1 MiB (the deployment's web.fileBytes)",
    );
  });

  it("refuses more files than web.files, naming it", async () => {
    const reason = await refusal(
      [
        manifest([oncall]),
        entry,
        screenModule,
        ...Array.from({ length: 10 }, (_, index) => ({
          name: `web/f${index}.js`,
          content: "",
        })),
      ],
      JSON.stringify({ "web.files": 10 }),
    );
    expect(reason).toContain(
      "web/ holds 11 files; a plugin's web/ holds at most 10 (the deployment's web.files)",
    );
  });

  it("refuses more views than views.perPlugin, screens and data views together", async () => {
    const views = Array.from({ length: 9 }, (_, index) => ({
      ...oncall,
      id: `screen-${index}`,
    }));
    expect(await refusal([manifest(views), entry, screenModule])).toContain(
      "lists 9 views; a plugin declares at most 8 views and screens together (the deployment's views.perPlugin)",
    );
    const raised = await installs(
      [manifest(views), entry, screenModule],
      JSON.stringify({ "views.perPlugin": 9 }),
    );
    expect(raised.manifest.code?.screens?.length).toBe(9);
  });

  it("refuses a minWidth or dock size above web.minWidthMax, and too many hosts", async () => {
    expect(
      await refusal([
        manifest([{ ...oncall, minWidth: 1_601 }]),
        entry,
        screenModule,
      ]),
    ).toContain(
      "minWidth is 1601; it must be a whole number of pixels from 1 to 1,600 (the deployment's web.minWidthMax)",
    );
    expect(
      await refusal([
        manifest([
          {
            ...oncall,
            places: ["tab", "dock"],
            dock: { width: 340, height: 5_000 },
          },
        ]),
        entry,
        screenModule,
      ]),
    ).toContain("dock.height is 5000");
    expect(
      await refusal([
        manifest([
          {
            ...oncall,
            connect: Array.from(
              { length: 17 },
              (_, index) => `https://h${index}.example.com`,
            ),
          },
        ]),
        entry,
        screenModule,
      ]),
    ).toContain(
      "connect lists 17 hosts; a screen lists at most 16 (the deployment's web.connectHosts)",
    );
  });
});

describe("paths under web/", () => {
  // "web/" and the extension count: a path of exactly this many characters.
  const pathOf = (chars: number) =>
    `web/${"a".repeat(chars - "web/".length - ".js".length)}.js`;

  it("keeps a path of MAX_WEB_PATH_CHARS and refuses one character more", async () => {
    expect(pathOf(MAX_WEB_PATH_CHARS)).toHaveLength(512);
    const kept = await installs([
      manifest([oncall]),
      entry,
      screenModule,
      { name: pathOf(MAX_WEB_PATH_CHARS), content: "a" },
    ]);
    expect(kept.webFiles?.map(({ path }) => path)).toContain(
      pathOf(MAX_WEB_PATH_CHARS),
    );
    expect(
      await refusal([
        manifest([oncall]),
        entry,
        screenModule,
        { name: pathOf(MAX_WEB_PATH_CHARS + 1), content: "a" },
      ]),
    ).toMatch(/a path under web\/ is at most 512 characters/);
  });

  it("refuses a web/ entry whose name holds a backslash or a NUL", async () => {
    // The archive reader refuses either in any entry's name, before the
    // screen reader sees it.
    for (const name of ["web\\evil.js", "web/a\\b.js", "web/a\u0000.js"])
      expect(
        await refusal([
          manifest([oncall]),
          entry,
          screenModule,
          { name, content: "a" },
        ]),
        JSON.stringify(name),
      ).toBe(`The archive contains an unsafe path: ${JSON.stringify(name)}.`);
  });
});

describe("stored versions and updates", () => {
  it("decodes a version stored before screens as before", async () => {
    // A code layer as a version without screens stores it, as JSON.
    const stored = JSON.parse(
      JSON.stringify(
        (
          await installs([
            manifest([
              {
                id: "dashboard",
                title: "Log Watch",
                file: "views/dashboard.json",
              },
            ]),
            entry,
            {
              name: "views/dashboard.json",
              content: JSON.stringify({
                title: "Watch",
                parts: [{ type: "text", bind: "note" }],
              }),
            },
          ])
        ).manifest.code,
      ),
    ) as Record<string, unknown>;
    expect(Object.keys(stored)).not.toContain("screens");
    expect(Object.keys(stored)).not.toContain("webTree");
    const decoded = Schema.decodeUnknownSync(PluginBundleCode)(stored);
    expect(decoded.dataViews?.map(({ id }) => id)).toEqual(["dashboard"]);
    expect(decoded.screens).toBeUndefined();
    expect(declaresScreen(decoded)).toBe(false);
  });

  it("decodes a stored version at each guard's ceiling and refuses one above it", async () => {
    // A stored code layer with one screen, as JSON.
    const stored = JSON.parse(
      JSON.stringify(
        (await installs([manifest([oncall]), entry, screenModule])).manifest
          .code,
      ),
    ) as { screens: Array<Record<string, unknown>> };
    const [screen] = stored.screens;
    // How a stored version reaches `count` of what each guard bounds.
    const at: Record<string, (count: number) => unknown> = {
      "views.perPlugin": (count) => ({
        ...stored,
        screens: Array.from({ length: count }, (_, index) => ({
          ...screen,
          id: `screen-${index}`,
        })),
      }),
      "web.minWidthMax": (count) => ({
        ...stored,
        screens: [{ ...screen, minWidth: count }],
      }),
      "web.connectHosts": (count) => ({
        ...stored,
        screens: [
          {
            ...screen,
            connect: Array.from(
              { length: count },
              (_, index) => `https://h${index}.example.com`,
            ),
          },
        ],
      }),
    };
    const ceiled = PLUGIN_GUARD_NAMES.filter(
      (name) => PLUGIN_GUARDS[name].ceiling !== undefined,
    );
    // A new guard with a ceiling needs its case here.
    expect(Object.keys(at).sort()).toEqual([...ceiled].sort());
    const decodes = (value: unknown) =>
      Result.isSuccess(Schema.decodeUnknownResult(PluginBundleCode)(value));
    for (const name of ceiled) {
      const ceiling = PLUGIN_GUARDS[name].ceiling as number;
      expect(decodes(at[name]?.(ceiling)), `${name} at ${ceiling}`).toBe(true);
      expect(decodes(at[name]?.(ceiling + 1)), `${name} above`).toBe(false);
    }
  });

  it("asks for a new review when an update adds a host or a permission to a screen", async () => {
    const version = async (screen: object) =>
      (
        await installs([
          manifest([{ ...oncall, ...screen }]),
          entry,
          screenModule,
        ])
      ).manifest;
    const before = await version({});
    expect(pluginPermissionDiff(before, await version({})).widens).toBe(false);
    const hosts = pluginPermissionDiff(
      before,
      await version({ connect: ["https://api.example.com"] }),
    );
    expect(hosts.widens).toBe(true);
    expect(hosts.changes).toContainEqual({
      permission: "views",
      added: ["Screen On-call schedule connects to https://api.example.com"],
      removed: [],
    });
    const camera = pluginPermissionDiff(
      before,
      await version({ allow: ["camera"] }),
    );
    expect(camera.changes[0]?.added).toEqual([
      "Screen On-call schedule uses your camera",
    ]);
    // Dropping one updates with one click.
    expect(
      pluginPermissionDiff(await version({ allow: ["camera"] }), before).widens,
    ).toBe(false);
  });
});
