/**
 * The install gate for a plugin's own objects (wiki/plugin-objects-design.md,
 * "Build order"), through PluginBundleService as the bundle routes, the
 * catalog routes, and agent proposals build it: until the pull request
 * that turns objects on, a deployment that does not run them refuses an
 * install or an update that declares `objects`. Ways it could fail:
 * - the reader accepts `objects` and nothing refuses the install;
 * - the preview names the conflict but the install goes ahead anyway;
 * - an update that adds `objects` to an installed plugin slips past;
 * - a deployment that runs objects refuses them too.
 */
import { env } from "cloudflare:test";
import type { PluginTarget, UserId } from "@dx/domain";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { pluginBundleLayers } from "../../src/settings/plugins/bundles/layers.js";
import {
  type PluginBundleInput,
  PluginBundleService,
} from "../../src/settings/plugins/bundles/service.js";
import {
  buildZip,
  type FixtureEntry,
} from "../../src/settings/plugins/bundles/zip-fixture.js";

const REFUSAL =
  "This plugin declares objects (its own Durable Objects), which dx does not run yet.";

const entries = (version: string, objects: boolean): Array<FixtureEntry> => [
  {
    name: "plugin.json",
    content: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: "rooms",
      displayName: "Rooms",
      version,
      description: "Rooms.",
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          permissions: {},
          ...(objects
            ? {
                objects: [
                  {
                    name: "Room",
                    export: "Room",
                    access: "install",
                    methods: [{ name: "count" }],
                  },
                ],
              }
            : {}),
        },
      },
    }),
  },
  {
    name: "dev.dxcode/index.js",
    content: `import { PluginObject } from "@dxcode/plugin";
export class Room extends PluginObject { count() { return 0; } }
export default () => {};
`,
  },
];

const person = async (): Promise<UserId> => {
  const id = `usr_objects_gate_${crypto.randomUUID().slice(0, 8)}`;
  await env.DB.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, 'Gate', ?, 1, ?, ?)`,
  )
    .bind(id, `${id}@example.com`, Date.now(), Date.now())
    .run();
  return id as UserId;
};

const zip = async (
  files: ReadonlyArray<FixtureEntry>,
): Promise<PluginBundleInput> => ({
  type: "zip",
  label: "rooms.zip",
  bytes: await buildZip(files),
});

const run = <A>(
  objects: boolean,
  effect: Effect.Effect<A, unknown, PluginBundleService>,
) =>
  Effect.runPromiseExit(
    effect.pipe(
      Effect.provide(
        pluginBundleLayers(env.DB, env.DX_STORAGE, {
          triggerSecret: undefined,
          configKeys: undefined,
          browserSession: true,
          installsChanged: async () => {},
          objects,
          guards: env,
        }),
      ),
    ),
  );

const install = (
  objects: boolean,
  target: PluginTarget,
  files: ReadonlyArray<FixtureEntry>,
) =>
  run(
    objects,
    Effect.gen(function* () {
      const input = yield* Effect.promise(() => zip(files));
      const service = yield* PluginBundleService;
      const preview = yield* service.preview(target, input);
      const installed = yield* service.install(
        target,
        input,
        preview.bundle.integrity,
        { userId: target.id as UserId, requestId: "req_objects_gate" },
      );
      return { conflicts: preview.conflicts, id: installed.id };
    }),
  );

const previewOf = (
  objects: boolean,
  target: PluginTarget,
  files: ReadonlyArray<FixtureEntry>,
) =>
  run(
    objects,
    Effect.gen(function* () {
      const service = yield* PluginBundleService;
      return yield* service.preview(
        target,
        yield* Effect.promise(() => zip(files)),
      );
    }),
  );

describe("the install gate for plugin objects", () => {
  it("refuses an install that declares objects where dx does not run them, and installs it where it does", async () => {
    const off: PluginTarget = {
      scope: "personal",
      id: (await person()) as never,
    };
    const preview = await previewOf(false, off, entries("1.0.0", true));
    expect(Exit.isSuccess(preview) && preview.value.conflicts).toContain(
      REFUSAL,
    );
    const refused = await install(false, off, entries("1.0.0", true));
    expect(Exit.isFailure(refused)).toBe(true);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM trusted_plugin WHERE target_id = ?1 AND removed_at IS NULL",
      )
        .bind(off.id)
        .first("n"),
    ).toBe(0);

    const on: PluginTarget = {
      scope: "personal",
      id: (await person()) as never,
    };
    const installed = await install(true, on, entries("1.0.0", true));
    expect(Exit.isSuccess(installed)).toBe(true);
    if (Exit.isSuccess(installed))
      expect(installed.value.conflicts).not.toContain(REFUSAL);
  });

  it("refuses an update that adds objects where dx does not run them", async () => {
    const target: PluginTarget = {
      scope: "personal",
      id: (await person()) as never,
    };
    const first = await install(false, target, entries("1.0.0", false));
    expect(Exit.isSuccess(first)).toBe(true);
    if (!Exit.isSuccess(first)) return;
    const reviewed = await run(
      false,
      Effect.gen(function* () {
        const input = yield* Effect.promise(() => zip(entries("1.1.0", true)));
        const service = yield* PluginBundleService;
        return yield* service.previewUpdate(target, first.value.id, input);
      }),
    );
    expect(Exit.isSuccess(reviewed) && reviewed.value.conflicts).toContain(
      REFUSAL,
    );
    if (!Exit.isSuccess(reviewed)) return;
    const updated = await run(
      false,
      Effect.gen(function* () {
        const input = yield* Effect.promise(() => zip(entries("1.1.0", true)));
        const service = yield* PluginBundleService;
        return yield* service.update(
          target,
          first.value.id,
          input,
          reviewed.value.bundle.integrity,
          { userId: target.id as UserId, requestId: "req_objects_gate" },
          true,
        );
      }),
    );
    expect(Exit.isFailure(updated)).toBe(true);
    expect(
      await env.DB.prepare(
        "SELECT active_version FROM trusted_plugin WHERE id = ?1",
      )
        .bind(first.value.id)
        .first("active_version"),
    ).toMatch(/^1\.0\.0\+/);
  });
});
