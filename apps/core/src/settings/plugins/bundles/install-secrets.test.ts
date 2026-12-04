import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  type PluginBundleCode,
  PluginBundleRepository,
  type StoredPluginBundle,
  Timestamp,
  type UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import manifest from "../../../../migration-manifest.json" with {
  type: "json",
};
import {
  deleteSecretsOfRemovedInstalls,
  putInstallSecret,
  readInstallSecret,
} from "../../../plugins/secrets/install-secrets.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../../testing/bindings.js";
import { loadConfigEncryptionKeyring } from "../../config-encryption.js";
import { encryptEnvironmentVariable } from "../../environment-variables/encryption.js";
import { readPluginBundle } from "./read-bundle.js";
import { PluginBundleRepositoryD1 } from "./repository-d1.js";
import {
  pendingSecretMoves,
  secretMoveReview,
  secretMoveStatements,
} from "./secret-move.js";
import {
  readPluginSecrets,
  removePluginSecret,
  writePluginSecret,
} from "./secrets.js";
import { readZipArchive } from "./zip.js";
import { buildZip } from "./zip-fixture.js";

/*
 * Secrets a plugin install holds itself (wiki/hosted-slack-one-click.md,
 * question 3), on the real migrations in SQLite, as the Release gate's
 * unit tests run them. Ways it could fail, each covered below:
 *
 * 1. A manifest's `{ name, from }` entry is lost, read as a plain name, or
 *    an unknown `from` (or `deployment`, which no reader serves yet) is
 *    accepted, so the code expects a value dx never gives it.
 * 2. An update that marks a name leaves the workspace secret in place, so
 *    every Thread's commands still receive it; or it deletes the original
 *    without copying it, so the plugin loses its credential; or it writes
 *    no audit row for the delete; or it overwrites a value the install
 *    already holds.
 * 3. A value read under the other source, another install, or another name
 *    decrypts.
 * 4. The card's warning misses a copy left in the workspace's, a Project's,
 *    or the viewer's own secrets, names another workspace's, or stays
 *    after the copy is removed.
 * 5. Removing an install leaves its secrets, or removes another install's.
 * 6. A personal install takes a person's secret though their workspace
 *    turns personal secrets off for plugins.
 * 7. The warning names another member's projectless Project.
 * 8. A value kept under a name a later version no longer marks is hidden
 *    and cannot be cleared.
 * 9. A secret someone changed between the move's read and its batch loses
 *    the change, or an install removed meanwhile keeps a copy while the
 *    original goes.
 * 10. The move deletes a workspace secret another plugin still reads from
 *    Secrets & Env Vars, so that plugin breaks.
 * 11. The move deletes a secret a trigger signs with or an MCP server sends,
 *    which point at it by id, so the trigger refuses every call or the
 *    server stops answering, also when one comes to point at it between
 *    the move's read and its batch.
 * 12. The move overwrites a value the code wrote meanwhile, or skips a value
 *    stored under the other source, which nothing reads.
 * 13. A person entering or deleting a secret leaves no audit row.
 * 14. Deleting a person leaves their personal installs' secrets behind.
 */

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

// Applying every migration takes a second or more, so it runs once into a
// file, and each test opens its own copy.
const folder = mkdtempSync(join(tmpdir(), "dx-install-secrets-"));
const template = join(folder, "template.db");
beforeAll(() => {
  const sqlite = new DatabaseSync(template);
  for (const migration of manifest.d1)
    sqlite.exec(
      readFileSync(
        new URL(
          `../../../../migrations/${migration.filename}`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
  sqlite.close();
}, 120_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const migrated = () => {
  const copy = join(folder, `${crypto.randomUUID()}.db`);
  copyFileSync(template, copy);
  const sqlite = new DatabaseSync(copy);
  databases.push(sqlite);
  sqlite.exec("PRAGMA foreign_keys = ON");
  return sqlite;
};

/** The parts of D1 these modules use, over SQLite. */
const d1 = (sqlite: DatabaseSync) => {
  const statement = (sql: string, values: SQLInputValue[] = []) => ({
    bind: (...parameters: SQLInputValue[]) => statement(sql, parameters),
    run: async () => {
      const result = sqlite.prepare(sql).run(...values);
      return {
        success: true,
        results: [],
        meta: { changes: Number(result.changes) },
      };
    },
    all: async () => ({
      success: true,
      results: sqlite.prepare(sql).all(...values),
      meta: {},
    }),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
  });
  return {
    prepare: statement,
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const item of statements) results.push(await item.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (cause) {
        sqlite.exec("ROLLBACK");
        throw cause;
      }
    },
  } as unknown as D1Database;
};

const keyring = () =>
  Effect.runPromise(
    loadConfigEncryptionKeyring({
      DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
    }),
  );

const AT = "2026-12-04T10:00:00.000Z";
const ADA = "usr_ada" as UserId;
const AUDIT = { userId: ADA, requestId: "req_proof" };

/** Ada's workspace Acme, with a Project, and a second workspace, Globex. */
const seed = (sqlite: DatabaseSync) => {
  const user = sqlite.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, 1, 1)`,
  );
  user.run(ADA, "Ada", "ada@example.test");
  user.run("usr_ben", "Ben", "ben@example.test");
  const org = sqlite.prepare(
    "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
  );
  org.run("org_acme", "Acme", "acme");
  org.run("org_globex", "Globex", "globex");
  sqlite
    .prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem_1', 'org_acme', ?, 'owner', 1)",
    )
    .run(ADA);
  sqlite
    .prepare(
      `INSERT INTO projects (id, owner_user_id, name, created_at, updated_at, workspace_id)
       VALUES ('prj_api', ?, 'api-server', ?, ?, 'org_acme')`,
    )
    .run(ADA, AT, AT);
  const install = sqlite.prepare(
    `INSERT INTO trusted_plugin (id, scope, target_id, name, enabled, active_version,
       health_status, created_at, updated_at, kind)
     VALUES (?, 'workspace', ?, 'slack', 1, '0.2.0', 'unchecked', ?, ?, 'bundle')`,
  );
  install.run("plg_acme", "org_acme", AT, AT);
  install.run("plg_globex", "org_globex", AT, AT);
};

/** Stores a Secrets & Env Vars entry as Settings would, encrypted. */
const variable = async (
  db: D1Database,
  target: {
    readonly scope: "workspace" | "project" | "personal";
    readonly id: string;
  },
  name: string,
  value: string,
  enabled = true,
) => {
  const id = `env_${crypto.randomUUID()}`;
  const envelope = await Effect.runPromise(
    encryptEnvironmentVariable(
      await keyring(),
      { id, target, name, kind: "secret" } as never,
      value as never,
    ),
  );
  await db
    .prepare(
      `INSERT INTO environment_variable (id, scope, target_id, name, kind, enabled,
         policy_locked, envelope_version, key_version, value_nonce, ciphertext,
         wrapped_key_nonce, wrapped_key, created_at, updated_at, rotated_at)
       VALUES (?, ?, ?, ?, 'secret', ?, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      target.scope,
      target.id,
      name,
      enabled ? 1 : 0,
      envelope.keyVersion,
      envelope.valueNonce,
      envelope.ciphertext,
      envelope.wrappedKeyNonce,
      envelope.wrappedKey,
      AT,
      AT,
      AT,
    )
    .run();
  return id;
};

const SLACK_CODE = {
  permissions: {
    hooks: [],
    network: ["slack.com"],
    secrets: [
      "SLACK_BOT_TOKEN",
      "SLACK_SIGNING_SECRET",
      "SLACK_CLIENT_ID",
      "SLACK_CLIENT_SECRET",
    ],
    secretSources: {
      SLACK_BOT_TOKEN: "install",
      SLACK_SIGNING_SECRET: "admin",
      SLACK_CLIENT_ID: "admin",
      SLACK_CLIENT_SECRET: "admin",
    },
    tools: [],
    ai: false,
  },
} as unknown as PluginBundleCode;

const bundle = (id: string, workspace: string) =>
  ({
    id,
    target: { scope: "workspace", id: workspace },
    manifest: { name: "slack", code: SLACK_CODE },
  }) as unknown as StoredPluginBundle;

const manifestWith = async (secrets: unknown) => {
  const archive = await Effect.runPromise(
    readZipArchive(
      await buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name: "slack",
            version: "0.2.0",
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                permissions: { secrets },
              },
            },
          }),
        },
        { name: "dev.dxcode/index.js", content: "export default () => {};" },
        // A skill, so a manifest whose code is turned off still imports.
        {
          name: "skills/notes/SKILL.md",
          content: "---\nname: notes\ndescription: Notes.\n---\n\nNotes.\n",
        },
      ]),
      { maxArchiveBytes: 1_000_000, maxEntries: 100 },
    ),
  );
  return Effect.runPromise(
    readPluginBundle(archive, { root: "", fallbackName: "slack" }),
  );
};

describe("a manifest's secrets", () => {
  it("reads { name, from } entries beside plain names (1)", async () => {
    const read = await manifestWith([
      "LEGACY_TOKEN",
      { name: "SLACK_BOT_TOKEN", from: "install" },
      { name: "SLACK_SIGNING_SECRET", from: "admin" },
    ]);
    expect(read.manifest.code?.permissions.secrets).toEqual([
      "LEGACY_TOKEN",
      "SLACK_BOT_TOKEN",
      "SLACK_SIGNING_SECRET",
    ]);
    expect(read.manifest.code?.permissions.secretSources).toEqual({
      SLACK_BOT_TOKEN: "install",
      SLACK_SIGNING_SECRET: "admin",
    });
  });

  it("turns the code off for an unknown from, deployment, or a name from two places (1)", async () => {
    for (const secrets of [
      [{ name: "X", from: "elsewhere" }],
      [{ name: "X", from: "deployment" }],
      [{ name: "X", from: "install", extra: true }],
      ["X", { name: "X", from: "admin" }],
    ]) {
      const read = await manifestWith(secrets);
      expect(read.manifest.code).toBeUndefined();
    }
  });
});

describe("moving marked secrets into the install", () => {
  it("copies each, deletes the original with an audit row, and keeps what the install holds (2)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const keys = await keyring();
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_BOT_TOKEN",
      "xoxb-acme",
    );
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_SIGNING_SECRET",
      "sign-acme",
    );
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_CLIENT_ID",
      "client-acme",
    );
    // A disabled secret reaches no Thread; it stays where it is.
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_CLIENT_SECRET",
      "off",
      false,
    );
    // Another workspace's secret of the same name is not Acme's.
    await variable(
      db,
      { scope: "workspace", id: "org_globex" },
      "SLACK_BOT_TOKEN",
      "xoxb-globex",
    );
    // The install already holds its client id: that value stays.
    await putInstallSecret(
      db,
      keys,
      { pluginId: "plg_acme", name: "SLACK_CLIENT_ID", source: "admin" },
      "client-held",
      { now: AT },
    );

    const statements = await Effect.runPromise(
      secretMoveStatements(
        db,
        TEST_CONFIG_ENCRYPTION_KEYS,
        {
          id: "plg_acme",
          target: { scope: "workspace", id: "org_acme" } as never,
          code: SLACK_CODE,
        },
        { actorUserId: ADA, at: AT },
      ),
    );
    await db.batch(statements.statements as never);

    const read = (name: string, source: "install" | "admin") =>
      readInstallSecret(db, keys, { pluginId: "plg_acme", name, source });
    expect(await read("SLACK_BOT_TOKEN", "install")).toBe("xoxb-acme");
    expect(await read("SLACK_SIGNING_SECRET", "admin")).toBe("sign-acme");
    expect(await read("SLACK_CLIENT_ID", "admin")).toBe("client-held");
    expect(await read("SLACK_CLIENT_SECRET", "admin")).toBeUndefined();
    const left = sqlite
      .prepare(
        "SELECT target_id, name FROM environment_variable ORDER BY target_id, name",
      )
      .all();
    expect(left).toEqual([
      { target_id: "org_acme", name: "SLACK_CLIENT_ID" },
      { target_id: "org_acme", name: "SLACK_CLIENT_SECRET" },
      { target_id: "org_globex", name: "SLACK_BOT_TOKEN" },
    ]);
    const audit = sqlite
      .prepare(
        "SELECT name, action, actor_user_id FROM environment_variable_audit ORDER BY name",
      )
      .all();
    expect(audit).toEqual([
      { name: "SLACK_BOT_TOKEN", action: "delete", actor_user_id: ADA },
      { name: "SLACK_SIGNING_SECRET", action: "delete", actor_user_id: ADA },
    ]);
  });

  it("moves nothing without the encryption keys (2)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_BOT_TOKEN",
      "xoxb-acme",
    );
    const statements = await Effect.runPromise(
      secretMoveStatements(
        db,
        undefined,
        {
          id: "plg_acme",
          target: { scope: "workspace", id: "org_acme" } as never,
          code: SLACK_CODE,
        },
        { actorUserId: ADA, at: AT },
      ),
    );
    expect(statements.statements).toEqual([]);
  });
});

describe("reading an install secret", () => {
  it("answers only its own install, name, and source (3)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const keys = await keyring();
    await putInstallSecret(
      db,
      keys,
      { pluginId: "plg_acme", name: "SLACK_BOT_TOKEN", source: "install" },
      "xoxb-acme",
      { now: AT },
    );
    expect(
      await readInstallSecret(db, keys, {
        pluginId: "plg_globex",
        name: "SLACK_BOT_TOKEN",
        source: "install",
      }),
    ).toBeUndefined();
    expect(
      await readInstallSecret(db, keys, {
        pluginId: "plg_acme",
        name: "SLACK_BOT_TOKEN",
        source: "admin",
      }),
    ).toBeUndefined();
    // A row moved under another name fails to decrypt: dx fails closed.
    sqlite
      .prepare(
        "UPDATE plugin_install_secret SET name = 'OTHER' WHERE plugin_id = 'plg_acme'",
      )
      .run();
    await expect(
      readInstallSecret(db, keys, {
        pluginId: "plg_acme",
        name: "OTHER",
        source: "install",
      }),
    ).rejects.toThrow();
  });
});

describe("the card's warning", () => {
  it("names each other place a marked name is set, and clears when they go (4)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const viewer = {
      scope: "workspace",
      targetId: "org_acme",
      userId: ADA,
    } as const;
    const workspaceCopy = await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_SIGNING_SECRET",
      "a",
    );
    const projectCopy = await variable(
      db,
      { scope: "project", id: "prj_api" },
      "SLACK_SIGNING_SECRET",
      "b",
    );
    const personalCopy = await variable(
      db,
      { scope: "personal", id: ADA },
      "SLACK_BOT_TOKEN",
      "c",
    );
    // Not Acme's, not the viewer's, or not reaching Threads: no warning.
    await variable(
      db,
      { scope: "workspace", id: "org_globex" },
      "SLACK_BOT_TOKEN",
      "d",
    );
    await variable(
      db,
      { scope: "personal", id: "usr_ben" },
      "SLACK_BOT_TOKEN",
      "e",
    );
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_CLIENT_ID",
      "f",
      false,
    );

    const warned = async () =>
      Object.fromEntries(
        (
          await readPluginSecrets(db, bundle("plg_acme", "org_acme"), viewer)
        ).map((secret) => [secret.name, secret.alsoSet]),
      );
    expect(await warned()).toEqual({
      SLACK_BOT_TOKEN: [{ scope: "personal" }],
      SLACK_SIGNING_SECRET: [
        { scope: "workspace", name: "Acme" },
        { scope: "project", name: "api-server", projectId: "prj_api" },
      ],
      SLACK_CLIENT_ID: [],
      SLACK_CLIENT_SECRET: [],
    });

    for (const id of [workspaceCopy, projectCopy, personalCopy])
      sqlite.prepare("DELETE FROM environment_variable WHERE id = ?").run(id);
    expect(Object.values(await warned()).flat()).toEqual([]);
  });
});

describe("removing an install", () => {
  it("deletes its secrets in the removal's batch and no other install's (5)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const keys = await keyring();
    for (const pluginId of ["plg_acme", "plg_globex"])
      await putInstallSecret(
        db,
        keys,
        { pluginId, name: "SLACK_BOT_TOKEN", source: "install" },
        "xoxb",
        { now: AT },
      );
    const removedAt = "2026-12-04T11:00:00.000Z";
    await db.batch([
      db
        .prepare(
          "UPDATE trusted_plugin SET removed_at = ? WHERE id = 'plg_acme'",
        )
        .bind(removedAt),
      deleteSecretsOfRemovedInstalls(db, { pluginId: "plg_acme" }, removedAt),
      // A workspace deletion's statement for Globex removed nothing there.
      deleteSecretsOfRemovedInstalls(
        db,
        { workspaceId: "org_globex" },
        removedAt,
      ),
    ] as never);
    expect(
      sqlite.prepare("SELECT plugin_id FROM plugin_install_secret").all(),
    ).toEqual([{ plugin_id: "plg_globex" }]);
  });
});

describe("what the security review found", () => {
  it("moves no personal secret when the workspace turns personal secrets off (6)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    await variable(
      db,
      { scope: "personal", id: ADA },
      "GITHUB_TOKEN",
      "ghp-ada",
    );
    const code = {
      permissions: {
        hooks: [],
        network: [],
        secrets: ["GITHUB_TOKEN"],
        secretSources: { GITHUB_TOKEN: "install" },
        tools: [],
        ai: false,
      },
    } as unknown as PluginBundleCode;
    const install = {
      id: "plg_personal",
      target: { scope: "personal", id: ADA } as never,
      code,
    };
    const moves = () =>
      Effect.runPromise(
        secretMoveStatements(db, TEST_CONFIG_ENCRYPTION_KEYS, install, {
          actorUserId: ADA,
          at: AT,
        }),
      );
    sqlite
      .prepare(
        "UPDATE workspace_policy SET allow_personal_secret_overrides = 0 WHERE workspace_id = 'org_acme'",
      )
      .run();
    expect((await moves()).statements).toEqual([]);
    // With the policy on, the same install takes it.
    sqlite
      .prepare(
        "UPDATE workspace_policy SET allow_personal_secret_overrides = 1",
      )
      .run();
    expect((await moves()).statements.length).toBeGreaterThan(0);
  });

  it("names a projectless Project only to its owner (7)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    sqlite
      .prepare(
        `INSERT INTO projects (id, owner_user_id, name, created_at, updated_at, workspace_id)
         VALUES ('prj_none_ada', ?, 'No Project', ?, ?, 'org_acme')`,
      )
      .run(ADA, AT, AT);
    await variable(
      db,
      { scope: "project", id: "prj_none_ada" },
      "SLACK_BOT_TOKEN",
      "x",
    );
    const seen = async (userId: string) =>
      (
        await readPluginSecrets(db, bundle("plg_acme", "org_acme"), {
          scope: "workspace",
          targetId: "org_acme",
          userId,
        })
      ).find(({ name }) => name === "SLACK_BOT_TOKEN")?.alsoSet;
    expect(await seen(ADA)).toEqual([
      { scope: "project", name: "No Project", projectId: "prj_none_ada" },
    ]);
    expect(await seen("usr_ben")).toEqual([]);
  });

  it("lists a value kept under a name no longer marked, and clears it (8)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    await putInstallSecret(
      db,
      await keyring(),
      { pluginId: "plg_acme", name: "OLD_TOKEN", source: "install" },
      "old",
      { now: AT },
    );
    const viewer = {
      scope: "workspace",
      targetId: "org_acme",
      userId: ADA,
    } as const;
    const listed = await readPluginSecrets(
      db,
      bundle("plg_acme", "org_acme"),
      viewer,
    );
    expect(listed.find(({ name }) => name === "OLD_TOKEN")).toMatchObject({
      set: true,
      unused: true,
    });
    await removePluginSecret(
      db,
      bundle("plg_acme", "org_acme"),
      "OLD_TOKEN",
      AUDIT,
    );
    expect(
      (await readPluginSecrets(db, bundle("plg_acme", "org_acme"), viewer)).map(
        ({ name }) => name,
      ),
    ).not.toContain("OLD_TOKEN");
    // A name neither marked nor stored is refused.
    await expect(
      removePluginSecret(db, bundle("plg_acme", "org_acme"), "NEVER", AUDIT),
    ).rejects.toThrow();
  });

  it("fails the batch when the secret changed after the move read it (9)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const id = await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_BOT_TOKEN",
      "first",
    );
    const statements = await Effect.runPromise(
      secretMoveStatements(
        db,
        TEST_CONFIG_ENCRYPTION_KEYS,
        {
          id: "plg_acme",
          target: { scope: "workspace", id: "org_acme" } as never,
          code: SLACK_CODE,
        },
        { actorUserId: ADA, at: AT },
      ),
    );
    // An admin saves a new value meanwhile.
    sqlite
      .prepare("UPDATE environment_variable SET updated_at = ? WHERE id = ?")
      .run("2026-12-04T10:05:00.000Z", id);
    await expect(db.batch(statements.statements as never)).rejects.toThrow();
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM plugin_install_secret").get(),
    ).toEqual({ n: 0 });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM environment_variable").get(),
    ).toEqual({ n: 1 });
  });
});

describe("the architecture Thread's read", () => {
  /** A second plugin at Acme that reads SLACK_BOT_TOKEN from the workspace. */
  const digest = (sqlite: DatabaseSync) => {
    sqlite
      .prepare(
        `INSERT INTO trusted_plugin (id, scope, target_id, name, enabled, active_version,
           health_status, created_at, updated_at, kind)
         VALUES ('plg_digest', 'workspace', 'org_acme', 'slack-digest', 1, '1.0.0', 'unchecked', ?, ?, 'bundle')`,
      )
      .run(AT, AT);
    sqlite
      .prepare(
        `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json, grants_json,
           source_json, integrity, trusted, trusted_at, trusted_by_user_id)
         VALUES ('plg_digest', '1.0.0', ?, '{}', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, ?, ?)`,
      )
      .run(
        JSON.stringify({
          name: "slack-digest",
          displayName: "Slack digest",
          code: { permissions: { secrets: ["SLACK_BOT_TOKEN"] } },
        }),
        AT,
        ADA,
      );
  };

  it("copies a secret another plugin still reads, and leaves the original (10)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    digest(sqlite);
    const db = d1(sqlite);
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_BOT_TOKEN",
      "xoxb-acme",
    );
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_SIGNING_SECRET",
      "sign-acme",
    );
    const install = {
      id: "plg_acme",
      target: { scope: "workspace", id: "org_acme" } as never,
      code: SLACK_CODE,
    };
    expect(secretMoveReview(await pendingSecretMoves(db, install))).toEqual({
      movingSecrets: ["SLACK_SIGNING_SECRET"],
      keptSecrets: [{ name: "SLACK_BOT_TOKEN", readBy: ["Slack digest"] }],
    });
    const statements = await Effect.runPromise(
      secretMoveStatements(db, TEST_CONFIG_ENCRYPTION_KEYS, install, {
        actorUserId: ADA,
        at: AT,
      }),
    );
    await db.batch(statements.statements as never);
    expect(
      await readInstallSecret(db, await keyring(), {
        pluginId: "plg_acme",
        name: "SLACK_BOT_TOKEN",
        source: "install",
      }),
    ).toBe("xoxb-acme");
    expect(
      sqlite.prepare("SELECT name FROM environment_variable").all(),
    ).toEqual([{ name: "SLACK_BOT_TOKEN" }]);
    // The card says who still reads the workspace copy.
    const listed = await readPluginSecrets(db, bundle("plg_acme", "org_acme"), {
      scope: "workspace",
      targetId: "org_acme",
      userId: ADA,
    });
    expect(
      listed.find(({ name }) => name === "SLACK_BOT_TOKEN")?.alsoSet,
    ).toEqual([{ scope: "workspace", name: "Acme", readBy: ["Slack digest"] }]);
  });

  it("writes nothing when the install is removed between the read and the batch (9)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_BOT_TOKEN",
      "xoxb-acme",
    );
    const statements = await Effect.runPromise(
      secretMoveStatements(
        db,
        TEST_CONFIG_ENCRYPTION_KEYS,
        {
          id: "plg_acme",
          target: { scope: "workspace", id: "org_acme" } as never,
          code: SLACK_CODE,
        },
        { actorUserId: ADA, at: AT },
      ),
    );
    sqlite
      .prepare("UPDATE trusted_plugin SET removed_at = ? WHERE id = 'plg_acme'")
      .run("2026-12-04T10:01:00.000Z");
    await expect(db.batch(statements.statements as never)).rejects.toThrow();
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM plugin_install_secret").get(),
    ).toEqual({ n: 0 });
    expect(
      sqlite.prepare("SELECT name FROM environment_variable").all(),
    ).toEqual([{ name: "SLACK_BOT_TOKEN" }]);
  });
});

describe("what points at a secret by id", () => {
  it("keeps a secret a trigger signs with or an MCP server sends (11)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const signing = await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_SIGNING_SECRET",
      "sign-acme",
    );
    const token = await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_BOT_TOKEN",
      "xoxb-acme",
    );
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_CLIENT_ID",
      "client-acme",
    );
    // A trigger names its install's version.
    sqlite
      .prepare(
        `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json, grants_json,
           source_json, integrity, trusted, trusted_at, trusted_by_user_id)
         VALUES ('plg_globex', '0.2.0', '{}', '{}', '{}', ?, 1, ?, ?)`,
      )
      .run("b".repeat(64), AT, ADA);
    sqlite
      .prepare(
        `INSERT INTO plugin_trigger (id, owner_user_id, plugin_id, plugin_version, capability_name,
           source, event_type, action_name, idempotent, status, capability_hash,
           hmac_reference_json, created_at, updated_at, rotated_at)
         VALUES ('trg_00000000-0000-4000-8000-0000000000a1', ?, 'plg_globex', '0.2.0', 'hooks', 'webhook', 'push', 'run', 1,
           'active', ?, ?, ?, ?, ?)`,
      )
      .run(
        ADA,
        "a".repeat(64),
        JSON.stringify({
          version: 1,
          kind: "environment-variable",
          id: signing,
        }),
        AT,
        AT,
        AT,
      );
    sqlite
      .prepare(
        `INSERT INTO mcp_server (id, scope, target_id, name, endpoint,
           auth_environment_variable_id, created_at, updated_at)
         VALUES ('mcp_slack', 'workspace', 'org_acme', 'slack-tools', 'https://mcp.example.test/mcp', ?, ?, ?)`,
      )
      .run(token, AT, AT);
    const install = {
      id: "plg_acme",
      target: { scope: "workspace", id: "org_acme" } as never,
      code: SLACK_CODE,
    };
    expect(secretMoveReview(await pendingSecretMoves(db, install))).toEqual({
      movingSecrets: ["SLACK_CLIENT_ID"],
      keptSecrets: [
        { name: "SLACK_BOT_TOKEN", readBy: ["the MCP server slack-tools"] },
        { name: "SLACK_SIGNING_SECRET", readBy: ["the trigger hooks"] },
      ],
    });
    // A revoked trigger points at nothing.
    sqlite.prepare("UPDATE plugin_trigger SET status = 'revoked'").run();
    expect(
      secretMoveReview(await pendingSecretMoves(db, install)).keptSecrets,
    ).toEqual([
      { name: "SLACK_BOT_TOKEN", readBy: ["the MCP server slack-tools"] },
    ]);
    sqlite.prepare("UPDATE plugin_trigger SET status = 'active'").run();
    const statements = await Effect.runPromise(
      secretMoveStatements(db, TEST_CONFIG_ENCRYPTION_KEYS, install, {
        actorUserId: ADA,
        at: AT,
      }),
    );
    await db.batch(statements.statements as never);
    expect(
      sqlite
        .prepare("SELECT name FROM environment_variable ORDER BY name")
        .all(),
    ).toEqual([{ name: "SLACK_BOT_TOKEN" }, { name: "SLACK_SIGNING_SECRET" }]);
  });
});

describe("the security re-review", () => {
  const install = {
    id: "plg_acme",
    target: { scope: "workspace", id: "org_acme" } as never,
    code: SLACK_CODE,
  };
  const statementsFor = (db: D1Database) =>
    Effect.runPromise(
      secretMoveStatements(db, TEST_CONFIG_ENCRYPTION_KEYS, install, {
        actorUserId: ADA,
        at: AT,
      }),
    );

  it("fails the batch when an MCP server comes to send the secret meanwhile (11)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const token = await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_BOT_TOKEN",
      "xoxb-acme",
    );
    const statements = await statementsFor(db);
    sqlite
      .prepare(
        `INSERT INTO mcp_server (id, scope, target_id, name, endpoint,
           auth_environment_variable_id, created_at, updated_at)
         VALUES ('mcp_late', 'workspace', 'org_acme', 'late', 'https://mcp.example.test/mcp', ?, ?, ?)`,
      )
      .run(token, AT, AT);
    await expect(db.batch(statements.statements as never)).rejects.toThrow();
    expect(
      sqlite.prepare("SELECT name FROM environment_variable").all(),
    ).toEqual([{ name: "SLACK_BOT_TOKEN" }]);
  });

  it("keeps a value the code wrote meanwhile, and replaces one under the other source (12)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const keys = await keyring();
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_BOT_TOKEN",
      "xoxb-old",
    );
    await variable(
      db,
      { scope: "workspace", id: "org_acme" },
      "SLACK_SIGNING_SECRET",
      "sign-acme",
    );
    // Stored as `install` before this version marked it `admin`.
    await putInstallSecret(
      db,
      keys,
      { pluginId: "plg_acme", name: "SLACK_SIGNING_SECRET", source: "install" },
      "stale",
      { now: AT },
    );
    const statements = await statementsFor(db);
    // The code stores a fresh token after the move read the workspace's.
    await putInstallSecret(
      db,
      keys,
      { pluginId: "plg_acme", name: "SLACK_BOT_TOKEN", source: "install" },
      "xoxb-fresh",
      { now: AT },
    );
    await db.batch(statements.statements as never);
    const read = (name: string, source: "install" | "admin") =>
      readInstallSecret(db, keys, { pluginId: "plg_acme", name, source });
    expect(await read("SLACK_BOT_TOKEN", "install")).toBe("xoxb-fresh");
    expect(await read("SLACK_SIGNING_SECRET", "admin")).toBe("sign-acme");
  });

  it("writes an audit row, with the name and never the value, when a person changes a secret (13)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    const stored = {
      ...bundle("plg_acme", "org_acme"),
      name: "slack",
      version: "0.2.0",
    } as never;
    await writePluginSecret(
      db,
      await keyring(),
      stored,
      "SLACK_SIGNING_SECRET",
      "sign-typed",
      AUDIT,
    );
    await removePluginSecret(db, stored, "SLACK_SIGNING_SECRET", AUDIT);
    const rows = sqlite
      .prepare(
        "SELECT * FROM plugin_audit WHERE plugin_id = 'plg_acme' ORDER BY action DESC",
      )
      .all() as ReadonlyArray<Record<string, unknown>>;
    expect(rows.map((row) => [row.action, row.target])).toEqual([
      ["secrets.set", "SLACK_SIGNING_SECRET"],
      ["secrets.delete", "SLACK_SIGNING_SECRET"],
    ]);
    expect(JSON.stringify(rows)).not.toContain("sign-typed");
  });
});

describe("deleting a person", () => {
  it("cannot leave a personal install's secrets behind (14)", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const db = d1(sqlite);
    // Ada's personal install, the version she installed, and its secret.
    sqlite
      .prepare(
        `INSERT INTO trusted_plugin (id, scope, target_id, name, enabled, active_version,
           health_status, created_at, updated_at, kind)
         VALUES ('plg_ada', 'personal', ?, 'slack', 1, '0.2.2', 'unchecked', ?, ?, 'bundle')`,
      )
      .run(ADA, AT, AT);
    sqlite
      .prepare(
        `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json, grants_json,
           source_json, integrity, trusted, trusted_at, trusted_by_user_id)
         VALUES ('plg_ada', '0.2.2', '{}', '{}', '{}', ?, 1, ?, ?)`,
      )
      .run("c".repeat(64), AT, ADA);
    await putInstallSecret(
      db,
      await keyring(),
      { pluginId: "plg_ada", name: "SLACK_BOT_TOKEN", source: "install" },
      "xoxb-ada",
      { now: AT },
    );
    const held = () =>
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM plugin_install_secret WHERE plugin_id = 'plg_ada'",
        )
        .get();
    // Core has no account deletion. Deleting the person's row outright is
    // refused while a version she installed names her, so the secret cannot
    // outlive her install unnoticed.
    expect(() =>
      sqlite.prepare('DELETE FROM "user" WHERE id = ?').run(ADA),
    ).toThrow(/FOREIGN KEY/);
    expect(held()).toEqual({ n: 1 });
    // A version is never deleted either, so an install is only ever marked
    // removed. Removing her personal install, as an account deletion would
    // have to first, deletes its secrets in the same batch.
    await Effect.runPromise(
      Effect.gen(function* () {
        const bundles = yield* PluginBundleRepository;
        yield* bundles.remove(
          { scope: "personal", id: ADA } as never,
          "plg_ada" as never,
          Schema.decodeSync(Timestamp)("2026-12-04T12:00:00.000Z"),
        );
      }).pipe(
        Effect.provide(
          PluginBundleRepositoryD1(db, {
            triggerSecret: undefined,
            configKeys: undefined,
            browserSession: true,
          }),
        ),
      ),
    );
    expect(held()).toEqual({ n: 0 });
    expect(
      sqlite
        .prepare("SELECT removed_at FROM trusted_plugin WHERE id = 'plg_ada'")
        .get(),
    ).toEqual({ removed_at: "2026-12-04T12:00:00.000Z" });
  });
});
