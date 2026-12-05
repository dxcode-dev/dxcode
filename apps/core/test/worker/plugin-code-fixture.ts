import { env } from "cloudflare:test";
import {
  PluginBundleRepository,
  type PluginId,
  type PluginTarget,
  StoredPluginBundle,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import type { PluginInstallRecord } from "../../src/plugins/worker-host/host.js";
import { listPrincipalCodePluginInstalls } from "../../src/plugins/worker-host/resolve.js";
import { dispatchPluginEvent } from "../../src/plugins/worker-host/worker.js";
import { readPluginBundle } from "../../src/settings/plugins/bundles/read-bundle.js";
import { PluginBundleRepositoryD1 } from "../../src/settings/plugins/bundles/repository-d1.js";
import { readZipArchive } from "../../src/settings/plugins/bundles/zip.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";

/**
 * Plugins with code, installed through the manifest reader and the bundle
 * repository as an upload is, and run in real Dynamic Workers: what the
 * events and exports tests share.
 */

const origin = "http://dx.test";
export const bindings = {
  DB: env.DB,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "plugin-events-secret-0000000000000000",
} as unknown as Bindings;

let installs = 0;
type FixturePlugin = {
  readonly name: string;
  readonly block: Readonly<Record<string, unknown>>;
  readonly code: string;
  /** What people read as the plugin's name; its name when absent. */
  readonly displayName?: string;
  /** More files in the ZIP, such as a screen's module. */
  readonly files?: ReadonlyArray<{
    readonly name: string;
    readonly content: string;
  }>;
};

const bundleOf = async (plugin: FixturePlugin, version: string) => {
  const { permissions, ...block } = plugin.block as {
    readonly permissions?: Readonly<Record<string, unknown>>;
  };
  const bundle = await Effect.runPromise(
    readZipArchive(
      await buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name: plugin.name,
            displayName: plugin.displayName ?? plugin.name,
            version,
            description: "Events test plugin.",
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                permissions: { ...permissions },
                ...block,
              },
            },
          }),
        },
        { name: "dev.dxcode/index.js", content: plugin.code },
        ...(plugin.files ?? []),
      ]),
      { maxArchiveBytes: 16 * 1024 * 1024, maxEntries: 1_000 },
    ).pipe(
      Effect.flatMap((archive) =>
        readPluginBundle(archive, { root: "", fallbackName: plugin.name }),
      ),
    ),
  );
  expect(
    bundle.manifest.code,
    `${plugin.name}'s code layer is on: ${JSON.stringify(bundle.manifest.skipped)}`,
  ).toBeDefined();
  return bundle;
};

const fixtureRepository = PluginBundleRepositoryD1(env.DB, {
  triggerSecret: undefined,
  configKeys: undefined,
  browserSession: true,
});

/**
 * Moves an install to a new version of the plugin, as an update does
 * (`insertVersion`, which raises its activation).
 */
export const updateTo = async (
  pluginId: string,
  plugin: FixturePlugin,
  target: PluginTarget,
  installedBy: string,
  version: string,
) => {
  const bundle = await bundleOf(plugin, version);
  const now = new Date().toISOString();
  // The version an update would have read: the switch is from it only.
  const from = (await env.DB.prepare(
    "SELECT active_version FROM trusted_plugin WHERE id = ?",
  )
    .bind(pluginId)
    .first<string>("active_version")) as string;
  await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* PluginBundleRepository;
      yield* repository.insertVersion(
        Schema.decodeUnknownSync(StoredPluginBundle)({
          id: pluginId,
          target,
          name: bundle.manifest.name,
          enabled: true,
          version: bundle.version,
          manifest: bundle.manifest,
          source: { type: "zip", label: "fixture.zip" },
          integrity: bundle.integrity,
          installedAt: now,
          installedByUserId: installedBy,
          updatedAt: now,
        }),
        { version: from, webLease: null },
        bundle.codeModules,
      );
    }).pipe(Effect.provide(fixtureRepository)),
  );
};

export const install = async (
  plugin: FixturePlugin,
  target: PluginTarget,
  installedBy: string,
) => {
  installs += 1;
  const bundle = await bundleOf(plugin, "1.0.0");
  const id =
    `plg_00000000-0000-4000-8000-${String(700 + installs).padStart(12, "0")}` as PluginId;
  const now = "2026-12-03T12:00:00.000Z";
  await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* PluginBundleRepository;
      yield* repository.insert(
        Schema.decodeUnknownSync(StoredPluginBundle)({
          id,
          target,
          name: bundle.manifest.name,
          enabled: true,
          version: bundle.version,
          manifest: bundle.manifest,
          source: { type: "zip", label: "fixture.zip" },
          integrity: bundle.integrity,
          installedAt: now,
          installedByUserId: installedBy,
          updatedAt: now,
        }),
        bundle.codeModules,
      );
    }).pipe(
      Effect.provide(
        PluginBundleRepositoryD1(env.DB, {
          triggerSecret: undefined,
          configKeys: undefined,
          browserSession: true,
        }),
      ),
    ),
  );
  return id;
};

export const stored = async (pluginId: string, key: string) => {
  const row = await env.DB.prepare(
    "SELECT value_json FROM plugin_install_storage WHERE plugin_id = ?1 AND key = ?2",
  )
    .bind(pluginId, key)
    .first<{ value_json: string }>();
  return row === null ? undefined : (JSON.parse(row.value_json) as unknown);
};

export const recordOf = async (
  principal: { readonly scope: "workspace" | "personal"; targetId: string },
  name: string,
): Promise<PluginInstallRecord> => {
  const found = (await listPrincipalCodePluginInstalls(env.DB, principal)).find(
    (install) => install.name === name,
  );
  if (found === undefined) throw new Error(`${name} is not installed.`);
  return found;
};

/** Runs an emitter's `job.run`, as a schedule does, with a plan to emit. */
export const runJob = async (
  record: PluginInstallRecord,
  owner: string,
  plan: ReadonlyArray<unknown>,
  /** More fields for the payload, which the plugin's handler reads. */
  extra: Readonly<Record<string, unknown>> = {},
) =>
  dispatchPluginEvent(
    {
      db: env.DB,
      bindings,
      install: record,
      ownerUserId: owner,
      requestId: `job_${crypto.randomUUID()}`,
      ...(record.scope === "workspace" ? { workspaceId: record.targetId } : {}),
    },
    "job.run",
    { name: "tick", scheduledAt: new Date().toISOString(), plan, ...extra },
    30_000,
  );
