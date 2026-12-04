import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { describe, expect, it } from "vitest";
import { readDxObjects } from "../../settings/plugins/bundles/dx-objects.js";
import { remountDecision } from "./activation.js";
import {
  deploymentRunsObjects,
  type ObjectBindings,
  pluginObjectsTurnedOn,
} from "./capability.js";

// The Release gate's checks of a plugin's own objects
// (wiki/plugin-objects-design.md). Ways they could fail:
// - remounting: an older entry remounts and rolls code back over newer data;
//   the same activation remounts on every call; a first entry never mounts.
// - the gate: objects run on a deployment that did not set
//   DX_PLUGIN_OBJECTS=preview, or on one that cannot load the class
//   (OpenOrange, QuickJS, no Dynamic Worker loader, no host binding).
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
    DX_PLUGIN_OBJECTS: "preview",
    DX_DEPLOYMENT_TARGET: "branch",
    LOADER: {} as WorkerLoader,
    PLUGIN_OBJECT_HOST: {} as ObjectBindings["PLUGIN_OBJECT_HOST"],
  };

  it("runs them only on a branch deployment where DX_PLUGIN_OBJECTS is preview", () => {
    const branch = { DX_DEPLOYMENT_TARGET: "branch" };
    expect(
      pluginObjectsTurnedOn({ ...branch, DX_PLUGIN_OBJECTS: "preview" }),
    ).toBe(true);
    // Production, staging, a self-host, or an unset target: off, whatever
    // the setting says.
    for (const target of [undefined, "", "production", "staging", "selfhost"])
      expect(
        pluginObjectsTurnedOn({
          DX_DEPLOYMENT_TARGET: target,
          DX_PLUGIN_OBJECTS: "preview",
        }),
      ).toBe(false);
    expect(
      deploymentRunsObjects({
        ...cloudflare,
        DX_DEPLOYMENT_TARGET: "production",
      }),
    ).toBe(false);
    for (const value of [undefined, "", "on", "true", "PREVIEW"])
      expect(
        pluginObjectsTurnedOn({ ...branch, DX_PLUGIN_OBJECTS: value }),
      ).toBe(false);
    expect(deploymentRunsObjects(cloudflare)).toBe(true);
    expect(
      deploymentRunsObjects({ ...cloudflare, DX_PLUGIN_OBJECTS: undefined }),
    ).toBe(false);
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
