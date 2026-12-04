import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { integrationCredentialReferenceFor } from "@dx/domain";
import { Effect, Redacted } from "effect";
import { Hono } from "hono";
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import manifest from "../../../migration-manifest.json" with { type: "json" };
import type { AppEnv } from "../../http/types.js";
import { ensureRepositoryOrbFilesImported } from "../../projects/orb-script-import.js";
import { loadConfigEncryptionKeyring } from "../../settings/config-encryption.js";
import {
  IntegrationCredentialVault,
  IntegrationCredentialVaultD1,
} from "../../settings/integrations/credential-vault.js";
import { activeSourceThread } from "../../threads/source-thread.js";
import { authorizeProjectSource, authorizeRunStart } from "../admission.js";
import { createSourceControlRegistry } from "../provider-registry.js";
import { SourceControl, sourceControlOf } from "../source-control.js";
import {
  createBitbucketControlPlane,
  disconnectBitbucket,
  readBitbucketConnection,
  readBitbucketThreadAuthority,
} from "./control-plane.js";
import { bitbucketGitGatewayRoutes } from "./git-gateway.js";
import { BitbucketProviderError } from "./provider-http.js";
import {
  bitbucketNativeGitCredential,
  bitbucketRuntimeBroker,
} from "./runtime.js";
import { sweepBitbucketRenewals } from "./token-renewer.js";

const userId = "user-one";
const workspaceId = "{11111111-1111-4111-8111-111111111111}";
const repositoryId = "{22222222-2222-4222-8222-222222222222}";
const threadId = "thr_11111111-1111-4111-8111-111111111111";
const projectId = "prj_11111111-1111-4111-8111-111111111111";
const bindings = {
  DX_RUNTIME_MODE: "deployed",
  DX_ENV: "test",
  DX_AUTH_URL: "https://dx.example",
  DX_CONFIG_ENCRYPTION_KEYS: JSON.stringify({
    activeVersion: 1,
    keys: { 1: btoa("01234567890123456789012345678901") },
  }),
  DX_INTEGRATION_BITBUCKET_OAUTH: JSON.stringify({
    version: 1,
    clientId: "client",
    clientSecret: "client-secret",
    callbackUrl: "https://dx.example/v1/integrations/bitbucket/oauth/callback",
  }),
};
const repository = {
  uuid: repositoryId,
  workspace: { uuid: workspaceId },
  full_name: "space/repo",
  scm: "git",
  is_private: true,
  mainbranch: { name: "main" },
  links: {
    html: { href: "https://bitbucket.org/space/repo" },
    clone: [
      { name: "https", href: "https://user@bitbucket.org/space/repo.git" },
    ],
  },
};
const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const db of databases.splice(0)) db.close();
});

/**
 * Every D1 migration, applied once for this file. Each test opens its own
 * copy: applying all of them took about 0.9 s per test, which a busy release
 * runner stretched past the 5 s test timeout. The copy is built before the
 * first test, under the hook timeout, so no test pays for it.
 */
const migratedDirectory = mkdtempSync(
  join(tmpdir(), "dx-bitbucket-lifecycle-"),
);
afterAll(() => rmSync(migratedDirectory, { recursive: true, force: true }));
let migrated: string | undefined;
beforeAll(() => {
  migratedDatabase();
}, 60_000);
const migratedDatabase = () => {
  if (migrated !== undefined) return migrated;
  const template = new DatabaseSync(":memory:");
  template.exec("PRAGMA foreign_keys = ON");
  for (const migration of manifest.d1)
    template.exec(
      readFileSync(
        new URL(`../../../migrations/${migration.filename}`, import.meta.url),
        "utf8",
      ),
    );
  const path = join(migratedDirectory, "migrated.sqlite");
  template.exec(`VACUUM INTO '${path}'`);
  template.close();
  migrated = path;
  return path;
};

const database = () => {
  const path = join(migratedDirectory, `test-${crypto.randomUUID()}.sqlite`);
  copyFileSync(migratedDatabase(), path);
  const sqlite = new DatabaseSync(path);
  databases.push(sqlite);
  sqlite.exec(
    "PRAGMA foreign_keys = ON; PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF",
  );
  sqlite
    .prepare(
      'INSERT INTO "user" (id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,1,?,?)',
    )
    .run(
      userId,
      "User",
      "one@example.com",
      new Date().toISOString(),
      new Date().toISOString(),
    );
  const statement = (sql: string, values: SQLInputValue[] = []) => ({
    sql,
    bind: (...parameters: SQLInputValue[]) => statement(sql, parameters),
    first: async (column?: string) => {
      const value = sqlite.prepare(sql).get(...values);
      return column ? (value?.[column] ?? null) : (value ?? null);
    },
    all: async () => ({
      success: true,
      results: sqlite.prepare(sql).all(...values),
      meta: { changes: 0 },
    }),
    run: async () => {
      const result = sqlite.prepare(sql).run(...values);
      return {
        success: true,
        results: [],
        meta: {
          changes: Number(result.changes),
          last_row_id: Number(result.lastInsertRowid),
        },
      };
    },
  });
  const db = {
    prepare: statement,
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        // As D1: a batched read answers its rows.
        for (const item of statements)
          results.push(
            /^\s*select\b/i.test(item.sql)
              ? await item.all()
              : await item.run(),
          );
        sqlite.exec("COMMIT");
        return results;
      } catch (cause) {
        sqlite.exec("ROLLBACK");
        throw cause;
      }
    },
  } as unknown as D1Database;
  return { db, sqlite };
};
const fixture = async () => {
  const { db, sqlite } = database();
  let generation = 0;
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url).includes("/access_token"))
      return Response.json({
        access_token: `access-secret-${++generation}`,
        refresh_token: `refresh-secret-${generation}`,
        expires_in: 3600,
        scopes: "account repository:write pullrequest:write",
      });
    if (String(url).endsWith("/2.0/user"))
      return Response.json({ uuid: workspaceId, nickname: "person" });
    if (String(url).includes("/commits/"))
      return Response.json({ values: [{ hash: "a".repeat(40) }] });
    if (String(url).startsWith("https://api.bitbucket.org/2.0/repositories/"))
      return Response.json(repository);
    return new Response("unknown", { status: 404 });
  });
  const keyring = await Effect.runPromise(
    loadConfigEncryptionKeyring(bindings),
  );
  const vault = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* IntegrationCredentialVault;
    }).pipe(Effect.provide(IntegrationCredentialVaultD1(db))),
  );
  const service = createBitbucketControlPlane({
    db,
    config: {
      clientId: "client",
      clientSecret: Redacted.make("client-secret"),
      callbackUrl:
        "https://dx.example/v1/integrations/bitbucket/oauth/callback",
    },
    keyring,
    vault,
    fetcher,
  });
  const start = async () =>
    new URL(
      (await service.beginAuthorization(userId, "browser-one"))
        .authorizationUrl,
    ).searchParams.get("state") as string;
  const connect = async () => {
    await service.completeAuthorization(
      userId,
      "browser-one",
      await start(),
      "code",
    );
    const connection = await readBitbucketConnection(db, userId);
    assert.exists(connection);
    return connection;
  };
  return { db, sqlite, service, start, connect, fetcher, vault, keyring };
};
const seedThread = (sqlite: DatabaseSync, connectionId: string) => {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO projects (id,owner_user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)",
    )
    .run(projectId, userId, "project", now, now);
  sqlite
    .prepare(
      "INSERT INTO threads (id,project_id,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?)",
    )
    .run(threadId, projectId, userId, now, now);
  sqlite
    .prepare(
      "INSERT INTO project_repository (project_id,provider,binding_revision,full_name,web_url,clone_url,created_at,updated_at) VALUES (?,'bitbucket',1,'space/repo','https://bitbucket.org/space/repo','https://bitbucket.org/space/repo.git',?,?)",
    )
    .run(projectId, now, now);
  sqlite
    .prepare(
      "INSERT INTO project_source_authority (project_id,provider,owner_scope,owner_id,owner_grant_id,provider_workspace_id,provider_repository_id,binding_revision,provenance,default_branch,source_health,authorization_epoch,installation_epoch,policy_revision,created_at,updated_at) VALUES (?,'bitbucket','personal',?,?,?, ?,1,'live-grant','main','available',1,0,0,?,?)",
    )
    .run(projectId, userId, connectionId, workspaceId, repositoryId, now, now);
  sqlite
    .prepare(
      "INSERT INTO thread_source_snapshot (thread_id,project_id,binding_revision,provider,repository_full_name,clone_url,default_branch,initial_ref,initial_commit_sha,created_at) VALUES (?,?,1,'bitbucket','space/repo','https://bitbucket.org/space/repo.git','main','refs/heads/main',?,?)",
    )
    .run(threadId, projectId, "a".repeat(40), now);
  sqlite
    .prepare(
      "INSERT INTO thread_source_authority (thread_id,owner_grant_id,provider_workspace_id,provider_repository_id,authorization_epoch,installation_epoch,policy_revision) VALUES (?,?,?,?,1,0,0)",
    )
    .run(threadId, connectionId, workspaceId, repositoryId);
};

/**
 * The Thread as an agent command's preflight reads it in this request
 * (execution/command-preflight.ts): its owner, Project, and whether it is
 * active. Source control reads no `threads` row; the caller hands this in.
 */
const preflight = (sqlite: DatabaseSync) => {
  const row = sqlite
    .prepare(
      "SELECT lifecycle_state, owner_user_id, project_id FROM threads WHERE id = ?",
    )
    .get(threadId);
  return {
    thread: {
      threadId,
      ownerUserId: String(row?.owner_user_id ?? userId),
      projectId: String(row?.project_id ?? projectId),
    },
    active: row?.lifecycle_state === "active",
  };
};

/**
 * A run start as activation makes it: the Thread's owner and Project when it
 * is active, read beside source control's own read.
 */
const runStart = (db: D1Database) =>
  authorizeRunStart(db, threadId, activeSourceThread(db, threadId));

describe("Bitbucket OAuth and source lifecycle with migrated SQLite", () => {
  it.each([false, true])(
    "batches discovered identities without reviving revoked connections: %s",
    async (revoke) => {
      const f = await fixture();
      const connection = await f.connect();
      const batch = vi.spyOn(f.db, "batch");
      f.fetcher
        .mockResolvedValueOnce(
          Response.json({ values: [{ workspace: { uuid: workspaceId } }] }),
        )
        .mockResolvedValueOnce(
          Response.json({
            values: [
              {
                permission: "read",
                repository: { ...repository, type: "repository" },
              },
            ],
          }),
        )
        .mockImplementationOnce(async () => {
          if (revoke)
            f.sqlite
              .prepare(
                "UPDATE bitbucket_connection SET status = 'disconnected', authorization_epoch = authorization_epoch + 1 WHERE id = ?",
              )
              .run(connection.id);
          return Response.json(repository);
        });
      if (revoke)
        await expect(f.service.repositories(userId)).rejects.toThrow();
      else
        expect(
          (await f.service.repositories(userId)).repositories,
        ).toHaveLength(1);
      expect(batch).toHaveBeenCalledTimes(1);
      expect(
        f.sqlite
          .prepare("SELECT count(*) AS count FROM bitbucket_repository")
          .get()?.count,
      ).toBe(revoke ? 0 : 1);
    },
  );

  it("binds one-use state to browser and user, persists encrypted credentials", async () => {
    const f = await fixture();
    const state = await f.start();
    await expect(
      f.service.completeAuthorization(userId, "other-browser", state, "code"),
    ).rejects.toThrow();
    await f.service.completeAuthorization(userId, "browser-one", state, "code");
    await expect(
      f.service.completeAuthorization(userId, "browser-one", state, "code"),
    ).rejects.toThrow();
    expect(await f.service.status(userId)).toMatchObject({
      connection: { status: "active", accountName: "person" },
    });
    expect(
      JSON.stringify(
        f.sqlite.prepare("SELECT * FROM integration_credential").all(),
      ),
    ).not.toContain("access-secret");
    expect(f.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
  it("does not reconnect when disconnect races the OAuth callback", async () => {
    const f = await fixture();
    const state = await f.start();
    f.fetcher.mockImplementationOnce(async () => {
      await disconnectBitbucket(f.db, userId);
      return Response.json({
        access_token: "late-access",
        refresh_token: "late-refresh",
        expires_in: 3600,
      });
    });
    await expect(
      f.service.completeAuthorization(userId, "browser-one", state, "code"),
    ).rejects.toThrow();
    expect(await readBitbucketConnection(f.db, userId)).toBeNull();
    expect(
      f.sqlite.prepare("SELECT * FROM integration_credential").all(),
    ).toEqual([]);
  });
  it("rotates tokens once and lets a simultaneous request wait for the rotation", async () => {
    const f = await fixture();
    const connection = await f.connect();
    f.sqlite
      .prepare("UPDATE bitbucket_connection SET expires_at = ?")
      .run("2000-01-01T00:00:00.000Z");
    let release!: (response: Response) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.fetcher.mockClear();
    f.fetcher.mockImplementationOnce(() => {
      entered();
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    const first = f.service.withConnection(
      userId,
      connection.id,
      async () => "done",
    );
    await started;
    // The second request arrives mid-rotation. It must neither replay the
    // refresh token nor fail: it waits and uses the rotated access token.
    const second = f.service.withConnection(
      userId,
      connection.id,
      async (token) => token,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    release(
      Response.json({
        access_token: "rotated-access",
        refresh_token: "rotated-refresh",
        expires_in: 3600,
      }),
    );
    expect(await first).toBe("done");
    expect(await second).toBe("rotated-access");
    expect(
      f.fetcher.mock.calls.filter(([url]) =>
        String(url).includes("/access_token"),
      ),
    ).toHaveLength(1);
    expect(
      f.sqlite.prepare("SELECT count(*) AS n FROM integration_credential").get()
        ?.n,
    ).toBe(2);
    expect(
      (await readBitbucketConnection(f.db, userId))?.authorization_epoch,
    ).toBe(1);
  });
  it("commits a rotation with its credentials and removes the ones it replaces, in one step", async () => {
    // The superseded pair is deleted in the batch that commits the new one,
    // so no separate cleanup can fail and strand either pair.
    const f = await fixture();
    const connection = await f.connect();
    const oldAccessId = connection.access_credential_id as string;
    const oldRefreshId = connection.refresh_credential_id as string;
    f.sqlite
      .prepare("UPDATE bitbucket_connection SET expires_at = ?")
      .run("2000-01-01T00:00:00.000Z");

    await expect(
      f.service.withConnection(
        userId,
        connection.id,
        async (accessToken) => accessToken,
      ),
    ).resolves.toBe("access-secret-2");
    const row = await readBitbucketConnection(f.db, userId);
    expect(row).toMatchObject({ status: "active", authorization_epoch: 1 });
    expect(row?.access_credential_id).not.toBe(oldAccessId);
    expect(row?.refresh_credential_id).not.toBe(oldRefreshId);
    const ids = new Set(
      (
        f.sqlite
          .prepare("SELECT id FROM integration_credential")
          .all() as Array<{ id: string }>
      ).map(({ id }) => id),
    );
    expect(ids).toEqual(
      new Set([row?.access_credential_id, row?.refresh_credential_id]),
    );
    await expect(
      Effect.runPromise(
        f.vault.read(
          f.keyring,
          { scope: "personal", id: userId as never },
          "refresh-token",
          integrationCredentialReferenceFor(
            row?.refresh_credential_id as never,
          ),
        ),
      ),
    ).resolves.toBe("refresh-secret-2");
  });
  it("reclaims superseded secrets without invalidating a committed rotation when its re-read fails", async () => {
    const f = await fixture();
    const connection = await f.connect();
    const oldAccessId = connection.access_credential_id as string;
    const oldRefreshId = connection.refresh_credential_id as string;
    f.sqlite
      .prepare("UPDATE bitbucket_connection SET expires_at = ?")
      .run("2000-01-01T00:00:00.000Z");
    const prepare = f.db.prepare.bind(f.db);
    let rotationCommitted = false;
    vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (
        sql.startsWith("UPDATE bitbucket_connection SET access_credential_id =")
      ) {
        return {
          bind: (...parameters: unknown[]) => {
            const bound = statement.bind(...parameters);
            return {
              run: async () => {
                const result = await bound.run();
                rotationCommitted = result.meta.changes === 1;
                return result;
              },
            };
          },
        } as unknown as D1PreparedStatement;
      }
      if (
        rotationCommitted &&
        sql.startsWith(
          "SELECT * FROM bitbucket_connection WHERE user_id = ?",
        ) &&
        sql.includes("AND id = ?")
      ) {
        rotationCommitted = false;
        return {
          bind: () => ({
            first: async () => {
              throw new Error("transient post-commit D1 read failure");
            },
          }),
        } as unknown as D1PreparedStatement;
      }
      return statement;
    });

    await expect(
      f.service.withConnection(
        userId,
        connection.id,
        async () => "unreachable",
      ),
    ).rejects.toEqual(new BitbucketProviderError({ category: "unavailable" }));

    const row = await readBitbucketConnection(f.db, userId);
    expect(row).toMatchObject({
      status: "active",
      authorization_epoch: connection.authorization_epoch,
      refresh_lock_id: null,
      refresh_lock_until: null,
    });
    expect(row?.access_credential_id).not.toBe(oldAccessId);
    expect(row?.refresh_credential_id).not.toBe(oldRefreshId);
    expect(
      f.sqlite.prepare("SELECT count(*) AS n FROM integration_credential").get()
        ?.n,
    ).toBe(2);
    for (const [purpose, id] of [
      ["access-token", oldAccessId],
      ["refresh-token", oldRefreshId],
    ] as const) {
      await expect(
        Effect.runPromise(
          f.vault.read(
            f.keyring,
            { scope: "personal", id: userId as never },
            purpose,
            integrationCredentialReferenceFor(id as never),
          ),
        ),
      ).rejects.toThrow();
    }
  });
  it.each(["zero-row", "lost-ack"] as const)(
    "settles a replacement commit with a %s result from what D1 holds",
    async (failure) => {
      const f = await fixture();
      const connection = await f.connect();
      f.sqlite
        .prepare("UPDATE bitbucket_connection SET expires_at = ?")
        .run("2000-01-01T00:00:00.000Z");
      if (failure === "zero-row") {
        f.fetcher.mockImplementationOnce(async () => {
          f.sqlite
            .prepare(
              "UPDATE bitbucket_connection SET status = 'reauthorization-required', authorization_epoch = authorization_epoch + 1, refresh_lock_id = NULL, refresh_lock_until = NULL",
            )
            .run();
          return Response.json({
            access_token: "stored-access",
            refresh_token: "stored-refresh",
            expires_in: 3600,
          });
        });
      } else {
        // The commit batch lands; only its acknowledgement is lost.
        const batch = f.db.batch.bind(f.db);
        let lost = false;
        vi.spyOn(f.db, "batch").mockImplementation(async (statements) => {
          const results = await batch(statements);
          if (!lost && statements.length === 5) {
            lost = true;
            throw new Error("lost D1 commit acknowledgement");
          }
          return results;
        });
      }

      const result = f.service.withConnection(
        userId,
        connection.id,
        async (token) => token,
      );
      if (failure === "zero-row") {
        // Something else ended the authorization mid-rotation.
        await expect(result).rejects.toThrow();
        expect(await readBitbucketConnection(f.db, userId)).toMatchObject({
          status: "reauthorization-required",
          authorization_epoch: connection.authorization_epoch + 1,
          refresh_lock_id: null,
          refresh_lock_until: null,
        });
        return;
      }
      // The commit landed; only its acknowledgement was lost. The rotated
      // credentials are the connection's, so it stays connected on them.
      await expect(result).resolves.toBe("access-secret-2");
      const row = await readBitbucketConnection(f.db, userId);
      expect(row).toMatchObject({
        status: "active",
        authorization_epoch: connection.authorization_epoch,
        refresh_lock_id: null,
        refresh_lock_until: null,
      });
      expect(row?.access_credential_id).not.toBe(
        connection.access_credential_id,
      );
    },
  );
  it.each([
    "refresh-read-rpc",
    "provider-refresh-rpc",
    "provider-5xx",
    "provider-rate-limit",
    "commit-rpc",
  ] as const)(
    "keeps the connection after a transient pre-commit %s failure, and the next use refreshes",
    async (failure) => {
      const f = await fixture();
      const connection = await f.connect();
      f.sqlite
        .prepare("UPDATE bitbucket_connection SET expires_at = ?")
        .run("2000-01-01T00:00:00.000Z");
      if (failure === "refresh-read-rpc") {
        const read = f.vault.read;
        vi.spyOn(f.vault, "read").mockImplementation(
          (keyring, owner, purpose, reference) =>
            purpose === "refresh-token"
              ? Effect.fail(new Error("transient credential read failure"))
              : read(keyring, owner, purpose, reference),
        );
      } else if (failure === "provider-refresh-rpc") {
        f.fetcher.mockRejectedValueOnce(
          new Error("transient provider RPC failure"),
        );
      } else if (failure === "provider-5xx") {
        f.fetcher.mockResolvedValueOnce(
          new Response("upstream error", { status: 502 }),
        );
      } else if (failure === "provider-rate-limit") {
        f.fetcher.mockResolvedValueOnce(
          new Response("slow down", {
            status: 429,
            headers: { "retry-after": "1" },
          }),
        );
      } else {
        const prepare = f.db.prepare.bind(f.db);
        vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
          const statement = prepare(sql);
          if (
            !sql.startsWith(
              "UPDATE bitbucket_connection SET access_credential_id =",
            )
          )
            return statement;
          let failed = false;
          return {
            bind: (...parameters: unknown[]) => ({
              run: async () => {
                if (failed) return statement.bind(...parameters).run();
                failed = true;
                throw new Error("transient replacement commit RPC failure");
              },
            }),
          } as unknown as D1PreparedStatement;
        });
      }
      const callback = vi.fn();

      await expect(
        f.service.withConnection(userId, connection.id, callback),
      ).rejects.toThrow();

      expect(callback).not.toHaveBeenCalled();
      expect(await readBitbucketConnection(f.db, userId)).toMatchObject({
        status: "active",
        authorization_epoch: connection.authorization_epoch,
        access_credential_id: connection.access_credential_id,
        refresh_credential_id: connection.refresh_credential_id,
        refresh_lock_id: null,
        refresh_lock_until: null,
      });
      // Nothing half-stored is left behind: the two original secrets remain.
      expect(
        f.sqlite
          .prepare("SELECT count(*) AS n FROM integration_credential")
          .get()?.n,
      ).toBe(2);
      vi.restoreAllMocks();
      await expect(
        f.service.withConnection(userId, connection.id, async (token) => token),
      ).resolves.toMatch(/^access-secret-/);
      expect((await readBitbucketConnection(f.db, userId))?.status).toBe(
        "active",
      );
    },
  );
  it("marks revoked consent for reconnect but leaves outages retryable", async () => {
    const f = await fixture();
    await f.connect();
    f.fetcher.mockResolvedValueOnce(
      new Response("provider down", { status: 503 }),
    );
    await expect(f.service.status(userId)).rejects.toThrow();
    expect((await readBitbucketConnection(f.db, userId))?.status).toBe(
      "active",
    );
    // Revoked consent: Bitbucket refuses the access token, and then the
    // refresh token with invalid_grant.
    f.fetcher.mockResolvedValueOnce(new Response("revoked", { status: 401 }));
    f.fetcher.mockResolvedValueOnce(
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    );
    expect(await f.service.status(userId)).toMatchObject({
      connection: { status: "reauthorization-required" },
    });
    expect(
      (await readBitbucketConnection(f.db, userId))?.authorization_epoch,
    ).toBe(2);
  });
  it("refreshes instead of disconnecting when Bitbucket refuses an access token it rotated away", async () => {
    const f = await fixture();
    await f.connect();
    f.fetcher.mockResolvedValueOnce(new Response("expired", { status: 401 }));
    expect(await f.service.status(userId)).toMatchObject({
      connection: { status: "active" },
    });
    const row = await readBitbucketConnection(f.db, userId);
    expect(row).toMatchObject({ status: "active", authorization_epoch: 1 });
    await expect(
      f.service.withConnection(userId, row?.id, async (token) => token),
    ).resolves.toBe("access-secret-2");
  });
  it("finishes a renewal whose request gave up, and the next request uses its rotated token", async () => {
    const f = await fixture();
    const row = await f.connect();
    f.sqlite
      .prepare("UPDATE bitbucket_connection SET expires_at = ?")
      .run("2000-01-01T00:00:00.000Z");
    // The first request starts a renewal, then goes away (the browser left
    // the page) while Bitbucket, having rotated, is still answering.
    let answer!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.fetcher.mockImplementationOnce(() => {
      entered();
      return new Promise<Response>((resolve) => {
        answer = () =>
          resolve(
            Response.json({
              access_token: "rotated-access",
              refresh_token: "rotated-refresh",
              expires_in: 7200,
            }),
          );
      });
    });
    void f.service
      .withConnection(userId, row.id, async () => "abandoned")
      .catch(() => undefined);
    await started;
    f.fetcher.mockClear();
    const next = f.service.withConnection(
      userId,
      row.id,
      async (token) => token,
    );
    answer();

    // The rotation is kept and used: Bitbucket is asked once, not again with
    // the refresh token it already rotated away.
    await expect(next).resolves.toBe("rotated-access");
    expect(
      f.fetcher.mock.calls.filter(([url]) =>
        String(url).includes("/access_token"),
      ),
    ).toHaveLength(0);
    expect(await readBitbucketConnection(f.db, userId)).toMatchObject({
      status: "active",
      authorization_epoch: 1,
    });
  });
  it("requires reauthorization once Bitbucket refuses the refresh token", async () => {
    const f = await fixture();
    const row = await f.connect();
    f.sqlite
      .prepare(
        "UPDATE bitbucket_connection SET expires_at = ?, refresh_lock_id = 'abandoned', refresh_lock_until = ?",
      )
      .run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
    f.fetcher.mockResolvedValueOnce(
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    );
    const callback = vi.fn();
    await expect(
      f.service.withConnection(userId, row.id, callback),
    ).rejects.toThrow();
    expect(callback).not.toHaveBeenCalled();
    expect(await readBitbucketConnection(f.db, userId)).toMatchObject({
      status: "reauthorization-required",
      authorization_epoch: 2,
    });
  });
  it("requires reauthorization when Atlassian answers a spent refresh token with 403 unauthorized_client", async () => {
    // Nov 23 2026: after Atlassian's OAuth incident, eight connections got
    // this answer for 30 hours and stayed "active", so Git said "try again".
    const f = await fixture();
    const row = await f.connect();
    f.sqlite
      .prepare("UPDATE bitbucket_connection SET expires_at = ?")
      .run("2000-01-01T00:00:00.000Z");
    f.fetcher.mockResolvedValueOnce(
      Response.json(
        {
          error: "unauthorized_client",
          error_description: "refresh_token is invalid",
        },
        { status: 403 },
      ),
    );
    const callback = vi.fn();
    await expect(
      f.service.withConnection(userId, row.id, callback),
    ).rejects.toMatchObject({ action: "reconnect" });
    expect(callback).not.toHaveBeenCalled();
    expect(await readBitbucketConnection(f.db, userId)).toMatchObject({
      status: "reauthorization-required",
      authorization_epoch: 2,
      last_renewal_error: "invalid_grant",
    });
  });
  it("the cron waits out its backoff while Bitbucket's token endpoint fails, even after the access token expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await fixture();
    await f.connect();
    f.sqlite
      .prepare("UPDATE bitbucket_connection SET expires_at = ?")
      .run("2000-01-01T00:00:00.000Z");
    // The cron's renewer uses the global fetch; Bitbucket's token endpoint
    // times out or fails for the whole quarter hour.
    const tokenCalls = vi.fn<typeof fetch>(
      async () => new Response("oauth-server degraded", { status: 503 }),
    );
    vi.stubGlobal("fetch", tokenCalls);
    const start = Date.now();
    for (let minute = 0; minute <= 15; minute += 1) {
      vi.setSystemTime(start + minute * 60_000);
      await sweepBitbucketRenewals(
        { ...bindings, DB: f.db } as never,
        Date.now(),
      );
    }
    // Backoff 1, 2, 5, 10 minutes: asked at minutes 0, 1, 3 and 8, not 16 times.
    expect(tokenCalls).toHaveBeenCalledTimes(4);
    expect(await readBitbucketConnection(f.db, userId)).toMatchObject({
      status: "active",
      renewal_failures: 4,
    });
  });
  it("scopes guest leases to a live immutable Thread and stops them on disconnect", async () => {
    const f = await fixture();
    const row = await f.connect();
    seedThread(f.sqlite, row.id);
    vi.stubGlobal("fetch", f.fetcher);
    expect(
      await readBitbucketThreadAuthority(f.db, preflight(f.sqlite)),
    ).toMatchObject({ grantId: row.id });
    const app = new Hono<AppEnv>();
    app.route("/api/source/bitbucket/git", bitbucketGitGatewayRoutes);
    await Effect.runPromise(
      bitbucketRuntimeBroker(f.db, {
        ...bindings,
      }).withCommandEnvironment(
        preflight(f.sqlite),
        { operation: "fetch", invocationSource: "checkout" },
        (environment) =>
          Effect.promise(async () => {
            expect(JSON.stringify(environment)).not.toContain("access-secret");
            const auth = {
              authorization: `Basic ${btoa(`dx:${environment.DX_BITBUCKET_GIT_TOKEN}`)}`,
            };
            expect(
              (
                await app.request(
                  "https://dx.example/api/source/bitbucket/git/other/repo.git/info/refs?service=git-upload-pack",
                  { headers: auth },
                  { ...bindings, DB: f.db },
                )
              ).status,
            ).toBe(403);
            expect(
              (
                await app.request(
                  "https://dx.example/api/source/bitbucket/git/space/repo.git/info/refs?service=git-receive-pack",
                  { headers: auth },
                  { ...bindings, DB: f.db },
                )
              ).status,
            ).toBe(403);
            await disconnectBitbucket(f.db, userId);
            expect(
              (
                await app.request(
                  "https://dx.example/api/source/bitbucket/git/space/repo.git/info/refs?service=git-upload-pack",
                  { headers: auth },
                  { ...bindings, DB: f.db },
                )
              ).status,
            ).toBe(403);
          }),
      ),
    );
    expect(f.sqlite.prepare("SELECT * FROM bitbucket_git_lease").all()).toEqual(
      [],
    );
    expect(
      f.sqlite.prepare("SELECT * FROM integration_credential").all(),
    ).toEqual([]);
    expect(
      f.sqlite.prepare("SELECT count(*) n FROM thread_source_snapshot").get()
        ?.n,
    ).toBe(1);
  });
  it("keeps a Project and its Threads working across disconnect, reconnect, and another account", async () => {
    const f = await fixture();
    const original = await f.connect();
    seedThread(f.sqlite, original.id);
    vi.stubGlobal("fetch", f.fetcher);
    const grants = () => ({
      thread: f.sqlite
        .prepare("SELECT owner_grant_id FROM thread_source_authority")
        .get()?.owner_grant_id,
      project: f.sqlite
        .prepare("SELECT owner_grant_id FROM project_source_authority")
        .get()?.owner_grant_id,
    });
    const createThread = () =>
      authorizeProjectSource(
        {
          db: f.db,
          registry: createSourceControlRegistry({
            db: f.db,
            env: bindings,
            fetcher: f.fetcher,
          }),
        },
        {
          projectId,
          ownerUserId: userId,
        },
      );
    const runCommand = () =>
      Effect.runPromise(
        bitbucketRuntimeBroker(f.db, {
          ...bindings,
        }).withCommandEnvironment(
          preflight(f.sqlite),
          { operation: "fetch", invocationSource: "checkout" },
          () => Effect.void,
        ),
      );

    // Disconnected with nothing to fall back on: still refused.
    await disconnectBitbucket(f.db, userId);
    await expect(runStart(f.db)).rejects.toMatchObject({
      reason: "stale-snapshot",
    });
    await expect(createThread()).rejects.toBeDefined();

    // The same account again: a new connection row, and everything follows it.
    const same = await f.connect();
    expect(same.id).not.toBe(original.id);
    await expect(runStart(f.db)).resolves.toBeUndefined();
    expect(grants()).toEqual({ thread: same.id, project: same.id });
    await expect(createThread()).resolves.toMatchObject({ grantId: same.id });
    await expect(runCommand()).resolves.toBeUndefined();

    // Another Bitbucket account that reaches the same repository, picked up
    // mid-run by the next source command.
    f.fetcher.mockImplementation(async (url) => {
      if (String(url).includes("/access_token"))
        return Response.json({
          access_token: "other-access",
          refresh_token: "other-refresh",
          expires_in: 3600,
          scopes: "account repository:write pullrequest:write",
        });
      if (String(url).endsWith("/2.0/user"))
        return Response.json({
          uuid: "{33333333-3333-4333-8333-333333333333}",
          nickname: "other",
        });
      if (String(url).includes("/commits/"))
        return Response.json({ values: [{ hash: "b".repeat(40) }] });
      if (String(url).startsWith("https://api.bitbucket.org/2.0/repositories/"))
        return Response.json(repository);
      return new Response("unknown", { status: 404 });
    });
    const other = await f.connect();
    expect(other.provider_account_id).not.toBe(same.provider_account_id);
    await expect(runCommand()).resolves.toBeUndefined();
    expect(grants()).toEqual({ thread: other.id, project: other.id });
    await expect(runStart(f.db)).resolves.toBeUndefined();
    await expect(createThread()).resolves.toMatchObject({ grantId: other.id });

    // The repository itself never changes.
    expect(() =>
      f.sqlite
        .prepare(
          "UPDATE thread_source_authority SET provider_repository_id = '{44444444-4444-4444-8444-444444444444}'",
        )
        .run(),
    ).toThrow("immutable");
  });

  // Ways moving the active check to the callers could go wrong: a refused
  // run start or source command on an archived or deleted Thread still heals
  // its captured authority (and its Project's) onto the owner's new
  // connection, or a command still gets a lease.
  it.each(["archived", "deleted"])(
    "never heals a %s Thread's source at run start or on a source command",
    async (state) => {
      const f = await fixture();
      const original = await f.connect();
      seedThread(f.sqlite, original.id);
      vi.stubGlobal("fetch", f.fetcher);
      const grants = () => ({
        thread: f.sqlite
          .prepare("SELECT owner_grant_id FROM thread_source_authority")
          .get()?.owner_grant_id,
        project: f.sqlite
          .prepare("SELECT owner_grant_id FROM project_source_authority")
          .get()?.owner_grant_id,
      });
      const runCommand = () =>
        Effect.runPromise(
          bitbucketRuntimeBroker(f.db, { ...bindings }).withCommandEnvironment(
            preflight(f.sqlite),
            { operation: "fetch", invocationSource: "checkout" },
            () => Effect.void,
          ),
        );
      const leases = () =>
        f.sqlite
          .prepare("SELECT count(*) AS count FROM bitbucket_git_lease")
          .get()?.count;
      // With its source still healthy, an inactive Thread's command gets no
      // lease: the Thread's own read refuses it, not a stale source.
      f.sqlite
        .prepare("UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?")
        .run(threadId);
      await expect(runCommand()).rejects.toMatchObject({
        reason: "stale-snapshot",
      });
      expect(leases()).toBe(0);
      f.sqlite
        .prepare("UPDATE threads SET lifecycle_state = 'active' WHERE id = ?")
        .run(threadId);
      // Control: active, the same healthy source admits the command.
      await expect(runCommand()).resolves.toBeUndefined();
      // The owner reconnects: an active Thread's refused check would heal
      // onto the new connection.
      await disconnectBitbucket(f.db, userId);
      const reconnected = await f.connect();
      expect(reconnected.id).not.toBe(original.id);
      f.sqlite
        .prepare("UPDATE threads SET lifecycle_state = ? WHERE id = ?")
        .run(state, threadId);

      await expect(runStart(f.db)).rejects.toThrow("Thread is not active.");
      await expect(runCommand()).rejects.toMatchObject({
        reason: "stale-snapshot",
      });
      expect(grants()).toEqual({ thread: original.id, project: original.id });
      expect(leases()).toBe(0);

      // Control: an archived Thread, restored, heals on its next command (a
      // deleted Thread stays deleted).
      if (state === "deleted") return;
      f.sqlite
        .prepare("UPDATE threads SET lifecycle_state = 'active' WHERE id = ?")
        .run(threadId);
      await expect(runCommand()).resolves.toBeUndefined();
      expect(grants()).toEqual({
        thread: reconnected.id,
        project: reconnected.id,
      });
    },
  );
  it.each([
    [
      {
        ".agents/setup": "#!/bin/bash\nnpm ci\n",
        ".agents/resume": "echo up\n",
      },
    ],
    [{}],
  ])(
    "imports a private repository's Orb files %j through the connection's lease",
    async (files: Record<string, string>) => {
      const f = await fixture();
      const connection = await f.connect();
      seedThread(f.sqlite, connection.id);
      const fake = f.fetcher.getMockImplementation();
      assert.exists(fake);
      const reads: Array<{ url: string; auth: string | null }> = [];
      f.fetcher.mockImplementation(async (input, init) => {
        const url = String(input);
        const src = `/2.0/repositories/${encodeURIComponent(workspaceId)}/${encodeURIComponent(repositoryId)}/src/${"a".repeat(40)}/`;
        const at = url.indexOf(src);
        if (at === -1) return fake(input, init);
        reads.push({
          url,
          auth: new Headers(init?.headers).get("authorization"),
        });
        const [path, query] = url.slice(at + src.length).split("?");
        const body = files[decodeURIComponent(path ?? "")];
        if (body === undefined)
          return Response.json({ type: "error" }, { status: 404 });
        return query === "format=meta"
          ? Response.json({
              type: "commit_file",
              path,
              size: new TextEncoder().encode(body).length,
              attributes: [],
            })
          : new Response(body);
      });

      const result = await ensureRepositoryOrbFilesImported({
        db: f.db,
        sourceControl: sourceControlOf(
          SourceControl.fromEnv(
            { ...bindings, DB: f.db },
            { fetcher: f.fetcher },
          ),
        ),
        projectId,
        userId,
        fetcher: f.fetcher,
      });

      const kinds = { ".agents/setup": "setup", ".agents/resume": "resume" };
      expect(result).toEqual({
        state: "imported",
        kinds: Object.keys(files).map(
          (path) => kinds[path as keyof typeof kinds],
        ),
      });
      expect(
        f.sqlite
          .prepare(
            "SELECT kind, body FROM project_orb_script WHERE project_id = ? ORDER BY kind",
          )
          .all(projectId),
      ).toEqual(
        Object.entries(files)
          .map(([path, body]) => ({
            kind: kinds[path as keyof typeof kinds],
            body,
          }))
          .sort((a, b) => a.kind.localeCompare(b.kind)),
      );
      expect(
        f.sqlite
          .prepare("SELECT 1 FROM project_orb_import WHERE project_id = ?")
          .all(projectId),
      ).toHaveLength(1);
      // Each of the three files' metadata, then each present file's text.
      expect(reads).toHaveLength(3 + Object.keys(files).length);
      for (const read of reads)
        expect(read.auth).toMatch(/^Bearer access-secret-/);
    },
  );

  it("returns 401 with a Basic challenge for malformed base64 credentials", async () => {
    const app = new Hono<AppEnv>();
    app.route("/api/source/bitbucket/git", bitbucketGitGatewayRoutes);
    const response = await app.request(
      "https://dx.example/api/source/bitbucket/git/space/repo.git/info/refs?service=git-upload-pack",
      { headers: { authorization: "Basic !!!not-base64!!!" } },
      bindings,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Basic realm="dx source"',
    );
  });
  it("preserves a successful command when lease cleanup fails and expiry still denies the lease", async () => {
    const f = await fixture();
    const row = await f.connect();
    seedThread(f.sqlite, row.id);
    vi.stubGlobal("fetch", f.fetcher);
    const prepare = f.db.prepare.bind(f.db);
    let failCleanup = false;
    vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (
        !failCleanup ||
        sql !== "DELETE FROM bitbucket_git_lease WHERE id_hash = ?"
      )
        return statement;
      return {
        bind: () => ({
          run: async () => {
            throw new Error("lease cleanup failed");
          },
        }),
      } as unknown as D1PreparedStatement;
    });
    let leaseToken = "";
    await expect(
      Effect.runPromise(
        bitbucketRuntimeBroker(f.db, {
          ...bindings,
        }).withCommandEnvironment(
          preflight(f.sqlite),
          { operation: "fetch", invocationSource: "checkout" },
          (environment) => {
            leaseToken = environment.DX_BITBUCKET_GIT_TOKEN;
            failCleanup = true;
            return Effect.succeed("command-result");
          },
        ),
      ),
    ).resolves.toBe("command-result");
    expect(
      f.sqlite.prepare("SELECT count(*) AS n FROM bitbucket_git_lease").get()
        ?.n,
    ).toBe(1);
    f.sqlite
      .prepare(
        "UPDATE bitbucket_git_lease SET expires_at = '2000-01-01T00:00:00.000Z'",
      )
      .run();
    const app = new Hono<AppEnv>();
    app.route("/api/source/bitbucket/git", bitbucketGitGatewayRoutes);
    const response = await app.request(
      "https://dx.example/api/source/bitbucket/git/space/repo.git/info/refs?service=git-upload-pack",
      { headers: { authorization: `Basic ${btoa(`dx:${leaseToken}`)}` } },
      { ...bindings, DB: f.db },
    );
    expect(response.status).toBe(403);
  });
  it("proxies bounded Git reads and writes and leaves repository access to Bitbucket", async () => {
    const f = await fixture();
    const row = await f.connect();
    seedThread(f.sqlite, row.id);
    const original = f.fetcher.getMockImplementation();
    assert.exists(original);
    let allowed = true;
    const upstream: Array<{ url: string; body: string; headers: Headers }> = [];
    f.fetcher.mockImplementation(async (url, init) => {
      if (String(url).startsWith("https://bitbucket.org/")) {
        if (!allowed) return new Response("removed", { status: 404 });
        upstream.push({
          url: String(url),
          body: init?.body ? await new Response(init.body).text() : "",
          headers: new Headers(init?.headers),
        });
        return new Response("git-response", {
          headers: {
            "content-type": "application/x-git-upload-pack-result",
            "set-cookie": "do-not-forward",
          },
        });
      }
      return original(url, init);
    });
    vi.stubGlobal("fetch", f.fetcher);
    const app = new Hono<AppEnv>();
    app.route("/api/source/bitbucket/git", bitbucketGitGatewayRoutes);
    await Effect.runPromise(
      bitbucketRuntimeBroker(f.db, {
        ...bindings,
      }).withCommandEnvironment(
        preflight(f.sqlite),
        {
          operation: "contents-push",
          targetBranch: "feature",
          invocationSource: "agent-command",
        },
        (environment) =>
          Effect.promise(async () => {
            const headers = {
              authorization: `Basic ${btoa(`dx:${environment.DX_BITBUCKET_GIT_TOKEN}`)}`,
              cookie: "guest-cookie",
            };
            const request = (path: string, init: RequestInit = {}) =>
              app.request(
                `https://dx.example/api/source/bitbucket/git/space/repo.git/${path}`,
                { ...init, headers },
                { ...bindings, DB: f.db },
              );
            const response = await request("info/refs?service=git-upload-pack");
            expect(response.status).toBe(200);
            expect(await response.text()).toBe("git-response");
            expect(response.headers.has("set-cookie")).toBe(false);
            expect(upstream[0]?.headers.get("cookie")).toBeNull();
            expect(upstream[0]?.headers.get("authorization")).toBe(
              `Basic ${btoa("x-token-auth:access-secret-1")}`,
            );
            const line = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/feature\0report-status\n`;
            const body =
              (line.length + 4).toString(16).padStart(4, "0") +
              line +
              "0000PACK";
            expect(
              (await request("git-receive-pack", { method: "POST", body }))
                .status,
            ).toBe(200);
            expect(upstream[1]?.body).toBe(body);
            // Git gzips upload-pack bodies over 1 KiB; Bitbucket gets them decoded.
            const wants = `0032want ${"c".repeat(40)}\n`.repeat(40);
            const gzipped = new Response(
              new Blob([wants])
                .stream()
                .pipeThrough(new CompressionStream("gzip")),
            ).body;
            const decoded = await app.request(
              "https://dx.example/api/source/bitbucket/git/space/repo.git/git-upload-pack",
              {
                method: "POST",
                body: gzipped,
                headers: { ...headers, "content-encoding": "gzip" },
                duplex: "half",
              } as RequestInit,
              { ...bindings, DB: f.db },
            );
            expect(decoded.status).toBe(200);
            expect(upstream[2]?.body).toBe(wants);
            expect(upstream[2]?.headers.get("content-encoding")).toBeNull();
            expect(
              (
                await app.request(
                  "https://dx.example/api/source/bitbucket/git/space/repo.git/git-upload-pack",
                  {
                    method: "POST",
                    body: wants,
                    headers: { ...headers, "content-encoding": "br" },
                  },
                  { ...bindings, DB: f.db },
                )
              ).status,
            ).toBe(403);
            allowed = false;
            expect(
              (await request("info/refs?service=git-upload-pack")).status,
            ).toBe(403);
            expect(upstream).toHaveLength(3);
            expect((await readBitbucketConnection(f.db, userId))?.status).toBe(
              "active",
            );
            allowed = true;
            f.sqlite
              .prepare(
                "UPDATE bitbucket_git_lease SET expires_at = '2000-01-01T00:00:00.000Z'",
              )
              .run();
            expect(
              (await request("info/refs?service=git-upload-pack")).status,
            ).toBe(403);
          }),
      ),
    );
    // A native Git lease follows the owner's connection to any repository.
    // Only the native credential path mints one, for a caller that holds the
    // Thread and checked it is active first; the broker refuses it elsewhere.
    await expect(
      Effect.runPromise(
        bitbucketRuntimeBroker(f.db, { ...bindings }).withCommandEnvironment(
          preflight(f.sqlite),
          { operation: "contents-push", invocationSource: "git-helper" },
          (environment) => Effect.succeed(environment),
        ),
      ),
    ).rejects.toMatchObject({ reason: "unsupported-capability" });
    const credential = await bitbucketNativeGitCredential(f.db, {
      ...bindings,
    })({
      thread: { threadId, ownerUserId: userId, projectId },
      host: new URL(bindings.DX_AUTH_URL as string).host,
      path: "api/source/bitbucket/git/elsewhere/other/info/refs",
    });
    const response = await app.request(
      "https://dx.example/api/source/bitbucket/git/elsewhere/other/info/refs?service=git-receive-pack",
      {
        headers: {
          authorization: `Basic ${btoa(`dx:${credential?.password}`)}`,
        },
      },
      { ...bindings, DB: f.db },
    );
    expect(response.status).toBe(200);
    expect(upstream.at(-1)?.url).toBe(
      "https://bitbucket.org/elsewhere/other.git/info/refs?service=git-receive-pack",
    );
  });
});
