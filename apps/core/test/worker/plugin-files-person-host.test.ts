import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import {
  personFilesPrefix,
  pluginFilesPrefix,
} from "../../src/plugins/files/store.js";
import {
  PluginHost,
  type PluginHostDependencies,
  type PluginInstallRecord,
} from "../../src/plugins/worker-host/host.js";

/*
 * Whose area a plugin's `files.*` call reaches, through the host a plugin's
 * code really calls (`PluginHost.call`), in workerd with real D1 and R2
 * (wiki/plugin-files-design.md, section 6). The unit tests in
 * src/plugins/files/person.test.ts hand the dispatcher an actor; this
 * proves the host builds that actor from its own dependencies. Ways it
 * could fail:
 *
 * 1. The host lends a person's area to a call whose caller never said a
 *    person asked (a schedule, a timer, a webhook, a hook, a command, a
 *    plugins.call callee): `personActed` set whatever its dependencies say.
 * 2. The host drops `personActed`, so a person's own ask is refused.
 * 3. The host puts the actor's file in an install that does not run for
 *    them: Ben's ask in Priya's Thread, Priya's personal app.
 */

const PRIYA = "usr_files_host_priya";
const BEN = "usr_files_host_ben";

const hex = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** Priya's personal app with `files`, installed in D1 as a bundle. */
const install = async (): Promise<PluginInstallRecord> => {
  const id = `plg_${crypto.randomUUID()}`;
  const name = `files-host-${id.slice(-8)}`;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO trusted_plugin (
       id, scope, target_id, name, enabled, active_version, health_status,
       kind, created_at, updated_at
     ) VALUES (?, 'personal', ?, ?, 1, '1.0.0', 'unchecked', 'bundle', ?, ?)`,
  )
    .bind(id, PRIYA, name, now, now)
    .run();
  return {
    pluginId: id,
    name,
    displayName: "Files host",
    scope: "personal",
    targetId: PRIYA,
    version: "1.0.0",
    integrity: "sha256-files-host",
    tier: "personal-dev",
    code: {
      apiVersion: 1,
      host: "worker",
      entry: "dev.dxcode/index.js",
      modules: [],
      permissions: {
        events: [],
        network: [],
        secrets: [],
        tools: [],
        hooks: [],
        files: {},
      },
      settings: [],
    } as unknown as PluginInstallRecord["code"],
  };
};

const hostFor = (
  record: PluginInstallRecord,
  overrides: Partial<PluginHostDependencies>,
) =>
  new PluginHost({
    db: env.DB,
    bindings: env as unknown as Bindings,
    install: record,
    threadId: "thr_files_host_priya",
    ownerUserId: PRIYA,
    tier: "personal-dev",
    shellGate: {} as never,
    ...overrides,
  });

/** `ctx.files.put({ key, scope: "person" })` as a Dynamic Worker sends it. */
const putPerson = async (host: PluginHost, key: string) => {
  const bytes = new TextEncoder().encode(`${key}'s queries`);
  return host.call("files.put", {
    key,
    name: `${key}.txt`,
    mediaType: "text/plain",
    content: new Blob([bytes]).stream(),
    bytes: bytes.byteLength,
    sha256: await hex(bytes),
    scope: "person",
  });
};

const keys = async (prefix: string) =>
  (await (env.DX_STORAGE as R2Bucket).list({ prefix })).objects.map(
    ({ key }) => key,
  );

describe("a person's area through PluginHost.call", () => {
  it("is reached when the host's caller says the person asked (2)", async () => {
    const record = await install();
    const answer = await putPerson(
      hostFor(record, { personActed: true }),
      "priya",
    );
    expect(answer).toMatchObject({
      value: { file: { scope: "person" }, repeated: false },
    });
    expect(await keys(personFilesPrefix(record.pluginId, PRIYA))).toHaveLength(
      1,
    );
  });

  it("is refused when the host's caller did not say so, in the owner's own Thread (1)", async () => {
    const record = await install();
    const answer = await putPerson(hostFor(record, {}), "schedule");
    expect(answer).toMatchObject({ refused: "wrong_context" });
    expect((answer as { message?: string }).message).toContain(
      "needs a call that person made",
    );
    expect(await keys(pluginFilesPrefix(record.pluginId))).toEqual([]);
  });

  it("is refused for Ben's own ask in an install that does not run for him (3)", async () => {
    const record = await install();
    const answer = await putPerson(
      hostFor(record, { personActed: true, actorUserId: BEN }),
      "ben",
    );
    expect(answer).toMatchObject({ refused: "wrong_context" });
    expect((answer as { message?: string }).message).toContain(
      "an app that runs for them",
    );
    expect(await keys(pluginFilesPrefix(record.pluginId))).toEqual([]);
  });
});
