import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { readPluginBundle } from "../../settings/plugins/bundles/read-bundle.js";
import { readZipArchive } from "../../settings/plugins/bundles/zip.js";
import { buildZip } from "../../settings/plugins/bundles/zip-fixture.js";
import { PluginGuardBindings } from "../guards.js";
import { readDxObjects } from "../../settings/plugins/bundles/dx-objects.js";
import {
  droppedObjects,
  noteDroppedInstances,
  objectGrant,
} from "../../settings/plugins/bundles/permission-diff.js";
import { remountDecision } from "./activation.js";
import { deploymentRunsObjects, type ObjectBindings } from "./capability.js";

// The Release gate's checks of a plugin's own objects
// (wiki/plugin-objects-design.md). Ways they could fail:
// - remounting: an older entry remounts and rolls code back over newer data;
//   the same activation remounts on every call; a first entry never mounts.
// - the capability: objects run on a deployment that cannot load the class
//   (OpenOrange, QuickJS, no Dynamic Worker loader, no host binding), or
//   not on one that can.
// - the manifest: a web-callable method without `writes` accepted; a server
//   method made to say `writes`; two objects or two methods with one name;
//   more objects or methods than the ceilings; a method schema dx cannot
//   check accepted; a name that is not an identifier.

describe("remounting a plugin object's facet", () => {
  it("mounts the first entry, keeps the same activation, remounts only forward", () => {
    expect(remountDecision(undefined, 0)).toBe("mount");
    expect(remountDecision(undefined, 7)).toBe("mount");
    expect(remountDecision(3, 3)).toBe("keep");
    expect(remountDecision(3, 4)).toBe("remount");
    expect(remountDecision(3, 9)).toBe("remount");
  });

  it("answers stale to an entry that loaded an older activation", () => {
    expect(remountDecision(4, 3)).toBe("stale");
    expect(remountDecision(4, 0)).toBe("stale");
  });
});

describe("which deployments run plugin objects", () => {
  const cloudflare: ObjectBindings = {
    LOADER: {} as WorkerLoader,
    PLUGIN_OBJECT_HOST: {} as ObjectBindings["PLUGIN_OBJECT_HOST"],
  };

  it("runs them on every Cloudflare deployment with the loader and the host, production included", () => {
    expect(deploymentRunsObjects(cloudflare)).toBe(true);
    expect(
      deploymentRunsObjects({ ...cloudflare, DX_PLATFORM: "cloudflare" }),
    ).toBe(true);
  });

  it("does not run them where the class cannot load or has no host", () => {
    expect(deploymentRunsObjects({ ...cloudflare, LOADER: undefined })).toBe(
      false,
    );
    expect(
      deploymentRunsObjects({
        ...cloudflare,
        LOADER: undefined,
        DX_PLUGIN_HOST: "quickjs",
      }),
    ).toBe(false);
    expect(
      deploymentRunsObjects({ ...cloudflare, PLUGIN_OBJECT_HOST: undefined }),
    ).toBe(false);
    expect(
      deploymentRunsObjects({ ...cloudflare, DX_PLATFORM: "openorange" }),
    ).toBe(false);
  });

  it("stops them with the operator's DX_PLUGIN_OBJECTS=off, and only with off", () => {
    expect(
      deploymentRunsObjects({ ...cloudflare, DX_PLUGIN_OBJECTS: "off" }),
    ).toBe(false);
    for (const value of [undefined, "", "on", "preview", "OFF "])
      expect(
        deploymentRunsObjects({ ...cloudflare, DX_PLUGIN_OBJECTS: value }),
      ).toBe(true);
  });
});

describe("a manifest's objects", () => {
  const room = (methods: ReadonlyArray<unknown>, extra = {}) => ({
    name: "Room",
    export: "Room",
    access: "thread",
    methods,
    ...extra,
  });
  const reason = (raw: unknown) => {
    const read = readDxObjects(raw);
    return read.ok ? undefined : read.reason;
  };

  it("accepts a web method that says whether it writes, and a server method", () => {
    const read = readDxObjects([
      room([
        { name: "state", web: true, writes: false },
        { name: "join", web: true, writes: true, input: { type: "object" } },
        { name: "sweep" },
      ]),
    ]);
    expect(read.ok).toBe(true);
    expect(readDxObjects(undefined)).toEqual({ ok: true, value: [] });
  });

  it("refuses a web method without writes", () => {
    expect(reason([room([{ name: "join", web: true }])])).toContain(
      "says whether it writes",
    );
  });

  it("refuses a method name the Durable Object runtime or dx keeps", () => {
    for (const name of ["alarm", "fetch", "webSocketMessage"])
      expect(reason([room([{ name }])])).toContain("keeps for itself");
  });

  it("refuses names twice, a bad access or name, and a schema dx does not check", () => {
    expect(reason([room([{ name: "a" }]), room([{ name: "b" }])])).toBe(
      "The object Room is declared twice.",
    );
    expect(reason([room([{ name: "a" }, { name: "a" }])])).toBe(
      "Room lists the method a twice.",
    );
    expect(reason([room([{ name: "a" }], { access: "anyone" })])).toContain(
      "malformed",
    );
    expect(reason([room([{ name: "a" }], { name: "my room" })])).toContain(
      "malformed",
    );
    expect(
      reason([room([{ name: "a", input: { type: "object", $ref: "#/x" } }])]),
    ).toContain("is not a schema dx checks");
    expect(reason({ Room: {} })).toBe("objects must be a list.");
  });

  it("refuses more objects or methods than the ceilings", () => {
    const limits = PLUGIN_LIMITS["objects.call"];
    const many = Array.from({ length: limits.declared + 1 }, (_, index) =>
      room([{ name: "a" }], { name: `Room${index}` }),
    );
    expect(reason(many)).toBe(
      `A plugin declares at most ${limits.declared} objects.`,
    );
    expect(reason(many.slice(0, limits.declared))).toBeUndefined();
    const methods = Array.from(
      { length: limits.methodsPerObject + 1 },
      (_, index) => ({ name: `m${index}` }),
    );
    expect(reason([room(methods)])).toContain("malformed");
    expect(reason([room([])])).toContain("malformed");
  });
});

describe("a draft that declares objects", () => {
  // A draft (`dxd plugin load`) is installed for no workspace or person, so
  // it runs no objects; its function code must still run (the condition on
  // the PR that turns objects on, wiki/plugin-objects-design.md).
  it("keeps its function code and leaves only its objects out, saying why", async () => {
    const files = [
      {
        name: "plugin.json",
        content: JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "rooms",
          version: "1.0.0",
          extensions: {
            "dev.dxcode": {
              apiVersion: 1,
              entry: "dev.dxcode/index.js",
              permissions: { hooks: ["agent.end"] },
              objects: [
                {
                  name: "Room",
                  export: "Room",
                  access: "install",
                  methods: [{ name: "count" }],
                },
              ],
            },
          },
        }),
      },
      { name: "dev.dxcode/index.js", content: "export default () => {};\n" },
    ];
    const read = (draft: boolean) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const archive = yield* readZipArchive(
            yield* Effect.promise(() => buildZip(files)),
            { maxArchiveBytes: 1024 * 1024, maxEntries: 100 },
          );
          return yield* readPluginBundle(archive, {
            root: "",
            fallbackName: "rooms",
            draft,
          });
        }).pipe(Effect.provideService(PluginGuardBindings, {})),
      );
    const draft = await read(true);
    expect(draft.manifest.code?.entry).toBe("dev.dxcode/index.js");
    expect(draft.manifest.code?.permissions.hooks).toEqual(["agent.end"]);
    expect(draft.manifest.code?.objects).toBeUndefined();
    expect(JSON.stringify(draft.manifest.skipped)).toContain(
      "A draft does not run objects",
    );
    const installed = await read(false);
    expect(installed.manifest.code?.objects?.map(({ name }) => name)).toEqual([
      "Room",
    ]);
  });
});

describe("the update review of an object an update drops", () => {
  // Ways it could fail: a dropped object with instances shown as if it
  // kept nothing; one with none given a count; another removed line
  // rewritten; the count's wording wrong for one instance.
  const diff = {
    changes: [
      {
        removed: [objectGrant("Room"), objectGrant("Board"), "reads Threads"],
      },
    ],
  } as unknown as Parameters<typeof noteDroppedInstances>[0];

  it("names the dropped objects and says how many instances keep their data", () => {
    expect(droppedObjects(diff)).toEqual(["Room", "Board"]);
    const noted = noteDroppedInstances(diff, new Map([["Room", 3]]));
    expect(noted.changes[0]?.removed).toEqual([
      `${objectGrant("Room")} (3 instances keep their data until the plugin is removed or objects.delete runs)`,
      objectGrant("Board"),
      "reads Threads",
    ]);
    expect(
      noteDroppedInstances(diff, new Map([["Board", 1]])).changes[0]
        ?.removed[1],
    ).toBe(
      `${objectGrant("Board")} (1 instance keeps its data until the plugin is removed or objects.delete runs)`,
    );
  });
});
