import { describe, expect, it } from "vitest";
import type { PluginInstallRecord } from "../worker-host/host.js";
import {
  cancelObjectTimer,
  listObjectTimers,
  setObjectTimer,
} from "./client.js";

// The Release gate's check that an object's timers need a deployment that
// runs objects (wiki/plugin-objects-design.md, "Timers"). Ways it could
// fail: timers.set with `object` stores a timer no class will ever hear;
// timers.cancel or timers.list with `object` answers "none" as if the
// instance had no timers, hiding that objects do not run here; any of them
// reaches the database or a host before refusing.

const install = {
  pluginId: "plg_rooms",
  name: "rooms",
  version: "1.0.0",
  scope: "workspace",
  targetId: "org_acme",
  integrity: "sha256-x",
  code: {
    entry: "dev.dxcode/index.js",
    permissions: { hooks: [] },
    objects: [
      {
        name: "Room",
        export: "Room",
        access: "server",
        methods: [{ name: "count" }],
      },
    ],
  },
} as unknown as PluginInstallRecord;

/** Any read of the database fails the test: the refusal comes first. */
const db = new Proxy(
  {},
  {
    get: () => {
      throw new Error("The database was read.");
    },
  },
) as D1Database;

const refusalOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return "answered";
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe("an object's timers where objects do not run", () => {
  // OpenOrange, the QuickJS host, or a Cloudflare deployment without the
  // Dynamic Worker loader or the object host.
  const deployments = [
    {},
    { LOADER: {} as WorkerLoader },
    { PLUGIN_OBJECT_HOST: {} as never },
    {
      LOADER: {} as WorkerLoader,
      PLUGIN_OBJECT_HOST: {} as never,
      DX_PLATFORM: "openorange",
    },
  ];

  it("refuses timers.set, timers.cancel, and timers.list with object, unavailable, before any read", async () => {
    for (const bindings of deployments) {
      expect(
        await refusalOf(() =>
          setObjectTimer(bindings, db, install, {
            object: "Room",
            name: "standup",
            timer: "close",
            at: Date.now() + 60_000,
            data: null,
          }),
        ),
      ).toBe("unavailable");
      expect(
        await refusalOf(() =>
          cancelObjectTimer(bindings, db, install, {
            object: "Room",
            name: "standup",
            timer: "close",
          }),
        ),
      ).toBe("unavailable");
      expect(
        await refusalOf(() =>
          listObjectTimers(bindings, db, install, {
            object: "Room",
            name: "standup",
            state: undefined,
          }),
        ),
      ).toBe("unavailable");
    }
  });
});
