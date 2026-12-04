import { env } from "cloudflare:test";
import {
  PluginBundleRepository,
  type PluginId,
  type PluginTarget,
  type ProjectId,
  ProjectRepository,
  StoredPluginBundle,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import app from "../../src/app.js";
import {
  ExecutionWorkspaces,
  executionWorkspacesOf,
} from "../../src/execution/execution-workspaces.js";
import type { Bindings } from "../../src/http/types.js";
import { resolveThreadCodePlugins } from "../../src/plugins/worker-host/resolve.js";
import { waitUntil } from "../../src/runtime/wait-until.js";
import { readPluginBundle } from "../../src/settings/plugins/bundles/read-bundle.js";
import { PluginBundleRepositoryD1 } from "../../src/settings/plugins/bundles/repository-d1.js";
import { readZipArchive } from "../../src/settings/plugins/bundles/zip.js";
import {
  buildZip,
  type FixtureEntry,
} from "../../src/settings/plugins/bundles/zip-fixture.js";
import {
  createTestBindings,
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
  TEST_WORKLOAD_IDENTITY_SIGNING_KEYS,
} from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * Plugins over real D1 and real Dynamic Workers, installed from ZIPs: what
 * plugin-durable-contract.test.ts and plugin-log-watch-example.test.ts
 * share. Each test file mocks Flue and the agent routes with
 * plugin-durable-mocks.ts first.
 */

/** The Thread workspaces a cron run builds where it starts. */
export const workspacesOf = (
  env: Parameters<typeof ExecutionWorkspaces.fromEnv>[0],
) => executionWorkspacesOf(ExecutionWorkspaces.fromEnv(env, { waitUntil }));

export const origin = "http://dx.test";
export const bindings = {
  DB: env.DB,
  LOADER: env.LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "plugin-durable-contract-secret-000000",
  // A blank Thread's model routing: Workers AI serves the default mode.
  AI: { run: async () => ({}) },
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  DX_WORKLOAD_IDENTITY_ISSUER: "https://dx.test/api/workload-identity",
  DX_WORKLOAD_IDENTITY_AUDIENCE_POLICIES: JSON.stringify({
    version: 1,
    policies: [],
  }),
  DX_WORKLOAD_IDENTITY_SIGNING_KEYS: TEST_WORKLOAD_IDENTITY_SIGNING_KEYS,
} as unknown as Bindings;
/** A deployed runtime with its own E2B account, for a service's plugin Orb. */
export const deployed: Bindings = { ...createTestBindings(), DB: env.DB };

export const plugin = (
  name: string,
  dxcode: Record<string, unknown>,
  code: string,
): ReadonlyArray<FixtureEntry> => [
  {
    name: "plugin.json",
    content: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name,
      displayName: name,
      version: "1.0.0",
      description: "Test plugin.",
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          ...dxcode,
        },
      },
    }),
  },
  { name: "dev.dxcode/index.js", content: code },
];

let installs = 0;
export const install = async (
  target: PluginTarget,
  userId: UserId,
  entries: ReadonlyArray<FixtureEntry>,
) => {
  installs += 1;
  const bundle = await Effect.runPromise(
    readZipArchive(await buildZip(entries), {
      maxArchiveBytes: 16 * 1024 * 1024,
      maxEntries: 1_000,
    }).pipe(
      Effect.flatMap((archive) =>
        readPluginBundle(archive, { root: "", fallbackName: "fixture" }),
      ),
    ),
  );
  expect(bundle.manifest.skipped).toEqual([]);
  const id =
    `plg_00000000-0000-4000-8000-${String(3_000 + installs).padStart(12, "0")}` as PluginId;
  const now = "2026-11-25T12:00:00.000Z";
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* PluginBundleRepository).insert(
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
          installedByUserId: userId,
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

let signups = 0;
/** A signed-in person with a Project and a Thread. */
export const person = async () => {
  signups += 1;
  const email = `plugin-contract-${signups}@example.test`;
  const signedUp = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `198.51.100.${signups + 120}`,
      },
      body: JSON.stringify({
        name: "Contract Owner",
        email,
        password: "plugin-contract-password-123",
      }),
    },
    bindings,
  );
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
  const suffix = String(3_000 + signups).padStart(12, "0");
  const ownProject = project(
    `prj_00000000-0000-4000-8000-${suffix}`,
    userId,
    "Contract",
  );
  const ownThread = thread(
    `thr_00000000-0000-4000-9000-${suffix}`,
    ownProject.id as ProjectId,
    userId,
  );
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(ownProject);
      yield* (yield* ThreadRepository).insert(ownThread);
    }),
  );
  return {
    userId,
    cookie,
    projectId: ownProject.id as string,
    threadId: ownThread.id as string,
    personal: { scope: "personal", id: userId } as PluginTarget,
  };
};

export const dependenciesOf = async (
  threadId: string,
  userId: UserId,
  name: string,
) => {
  const plugins = await resolveThreadCodePlugins(bindings, env.DB, threadId);
  const found = plugins.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`${name} did not resolve.`);
  return {
    db: env.DB,
    bindings,
    install: found,
    threadId,
    ownerUserId: userId,
  };
};

/** Runs a sweep and waits for the work it hands to `waitUntil`. */
export const sweep = async (
  run: (waitUntil: (promise: Promise<unknown>) => void) => Promise<void>,
) => {
  const pending: Array<Promise<unknown>> = [];
  await run((promise) => pending.push(promise));
  await Promise.all(pending);
};

export const stored = async (pluginId: string, key: string) => {
  const row = await env.DB.prepare(
    "SELECT value_json FROM plugin_install_storage WHERE plugin_id = ? AND key = ?",
  )
    .bind(pluginId, key)
    .first<{ value_json: string }>();
  return row === null ? undefined : (JSON.parse(row.value_json) as unknown);
};

export const digest = async (value: string) => {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};
