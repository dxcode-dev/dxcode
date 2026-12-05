import type { DatabaseSync } from "node:sqlite";
import type { PluginTarget, UserId } from "@dx/domain";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildZip } from "../../settings/plugins/bundles/zip-fixture.js";
import { responseAuthorsOf } from "../../spaces/agent/response-authors.js";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  seedPeople,
  sqliteD1,
} from "../../testing/plugin-web-fixture.js";
import { pluginRuntimeForTurn } from "../worker-host/agent.js";
import {
  type CallActor,
  dispatchPluginOperation,
  programGrants,
} from "../worker-host/operations.js";
import { listOwnerCodePluginInstalls } from "../worker-host/resolve.js";
import { filesBindings } from "./bindings.js";
import {
  personFilesPrefix,
  pluginFilesPrefix,
  purgeDepartedPersonFiles,
  servableFile,
} from "./store.js";

/*
 * One person's own area of files inside an install
 * (wiki/plugin-files-design.md, section 6, "The second pull request"), on
 * the real migrations, install service, dispatcher, bindings, and store.
 * Whose area a call reaches is decided by the agent's own rule for who
 * asked (`pluginRuntimeForTurn` over the response's authors), never by the
 * plugin. Ways it could fail:
 *
 * 1. A turn whose words were not one person's alone ([priya, ben],
 *    [priya, nobody]) reaches someone's area.
 * 2. A schedule's turn in Priya's Thread reaches her area, because the
 *    Thread's owner is taken for the person who asked.
 * 3. A timer, a webhook, a program, or an object reaches a person's area.
 * 4. The person is the Thread's owner when another member asked: Ben's
 *    message in Priya's shared Thread writes into Priya's area.
 * 5. Two people's areas collide on one key, or one lists, reads, or is
 *    served the other's file.
 * 6. A person who leaves or is removed keeps their files in the
 *    workspace's apps, or their leaving takes others' files or the
 *    install's own; a failed purge is never retried.
 * 7. Leaving a workspace touches a personal install's files.
 * 8. An area is made in an install that does not run for its person, where
 *    their browser cannot open it and their leaving never deletes it: Ben
 *    asks alone in Priya's shared Thread and Priya's personal app, or
 *    Globex's app (Priya in Globex, Ben only in Acme), stores a file in
 *    person/usr_ben/.
 * 9. A message another Thread relayed for Ben (on_behalf_of) lends Ben's
 *    area, though Ben did not write the words the turn read.
 * 10. Ben reads or deletes Priya's file by its id.
 * 11. A view's button Ben pressed in Priya's Thread stores in Priya's area,
 *     the Thread's owner, rather than Ben's.
 *
 * The host's own part (that `PluginHost.call` passes `personActed` only
 * when its caller set it) runs in workerd:
 * test/worker/plugin-files-person-host.test.ts.
 */

const template = migratedTemplate();
afterEach(() => template.close());
afterAll(() => template.remove());

const ACME: PluginTarget = { scope: "workspace", id: "org_acme" } as never;
const PRIYA = "usr_priya" as UserId;
const BEN = "usr_ben" as UserId;

const filesPackage = (name: string) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        version: "1.0.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            permissions: { files: true },
          },
        },
      }),
    },
    { name: "dev.dxcode/index.js", content: "export default () => {};\n" },
  ]);

const hex = async (bytes: Uint8Array) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** Priya joins Acme beside Ada (owner) and Ben. */
const addPriya = (sqlite: DatabaseSync) => {
  sqlite
    .prepare(
      `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, 'Priya', 'priya@example.test', 1, 1, 1)`,
    )
    .run(PRIYA);
  sqlite
    .prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem_priya', 'org_acme', ?, 'member', 1)",
    )
    .run(PRIYA);
};

const setup = async () => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  addPriya(sqlite);
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  const plugins = pluginService(db, r2.bucket);
  const installed = await plugins.install(
    ACME,
    await filesPackage("acme.logwatch"),
    "usr_ada",
  );
  const install = (await listOwnerCodePluginInstalls(db, "usr_ada")).find(
    ({ pluginId }) => pluginId === installed.id,
  );
  if (install === undefined) throw new Error("not installed");
  /** One operation in function code, as `actor`'s call to `target`. */
  const call = (
    actor: CallActor,
    name: "files.get" | "files.delete" | "files.deleteMany" | "files.list",
    input: Record<string, unknown>,
    target: typeof install = install,
  ) =>
    dispatchPluginOperation(
      {
        runtime: "worker",
        install: target,
        grants: programGrants(target),
        input: "checked",
        db,
        bindings: { DX_STORAGE: r2.bucket } as never,
        threads: undefined as never,
        actor,
      },
      name,
      input,
    );
  /** A put of `text` in function code, as `actor`'s call. */
  const put = async (
    actor: CallActor,
    key: string,
    text: string,
    scope: "install" | "person" = "person",
    runtime: "worker" | "object" = "worker",
    target: typeof install = install,
  ) => {
    const bytes = new TextEncoder().encode(text);
    return dispatchPluginOperation(
      {
        runtime,
        install: target,
        grants: programGrants(target),
        input: "checked",
        db,
        bindings: { DX_STORAGE: r2.bucket } as never,
        threads: undefined as never,
        actor,
      },
      "files.put",
      {
        key,
        name: `${key}.txt`,
        mediaType: "text/plain",
        content: new Blob([bytes]).stream(),
        bytes: bytes.byteLength,
        sha256: await hex(bytes),
        scope,
      },
    );
  };
  const list = (actor: CallActor, scope: "install" | "person") =>
    dispatchPluginOperation(
      {
        runtime: "worker",
        install,
        grants: programGrants(install),
        input: "checked",
        db,
        bindings: { DX_STORAGE: r2.bucket } as never,
        threads: undefined as never,
        actor,
      },
      "files.list",
      { scope },
    );
  return { sqlite, db, r2, plugins, install, put, list, call };
};

/**
 * The actor of an agent's turn in Priya's Thread whose response read these
 * authors' words, as the agent computes it (`pluginRuntimeForTurn`).
 */
const turn = (
  authors: ReadonlyArray<UserId | undefined>,
  options: { readonly byAutomation?: boolean; readonly relayed?: boolean } = {},
): CallActor => {
  const runtime = pluginRuntimeForTurn(
    { ownerUserId: PRIYA } as never,
    responseAuthorsOf(authors, options),
  ) as { actorUserId?: string; personActed?: true };
  return {
    ownerUserId: PRIYA,
    threadId: "thr_priya",
    ...(runtime.actorUserId === undefined
      ? {}
      : { actorUserId: runtime.actorUserId }),
    ...(runtime.personActed === true ? { personActed: true } : {}),
  };
};

const keysOf = (r2: ReturnType<typeof memoryBucket>, prefix: string) =>
  r2.keys(prefix);

describe("whose area a call reaches", () => {
  it.each([
    ["[priya]: Priya's own message", turn([PRIYA]), PRIYA],
    [
      "[ben] in Priya's shared Thread: Ben's, not the owner's (4)",
      turn([BEN]),
      BEN,
    ],
    [
      "a view's button Ben pressed in Priya's Thread: Ben's (11)",
      {
        ownerUserId: PRIYA,
        threadId: "thr_priya",
        actorUserId: BEN,
        personActed: true,
      } satisfies CallActor,
      BEN,
    ],
  ] as const)(
    "%s stores in that person's area",
    async (_case, actor, person) => {
      const { r2, install, put } = await setup();
      const answer = await put(actor, "queries", "mine");
      expect(answer).toMatchObject({
        value: { file: { scope: "person" }, repeated: false },
      });
      expect(
        keysOf(r2, personFilesPrefix(install.pluginId, person)),
      ).toHaveLength(1);
      expect(
        keysOf(r2, `${pluginFilesPrefix(install.pluginId)}install/`),
      ).toEqual([]);
    },
  );

  it.each([
    ["[priya, ben]: two people's words (1)", turn([PRIYA, BEN])],
    ["[priya, nobody]: words no person wrote (1)", turn([PRIYA, undefined])],
    [
      "a schedule's turn in Priya's Thread (2)",
      turn([PRIYA], { byAutomation: true }),
    ],
    [
      "a message another Thread relayed for Ben (on_behalf_of) (9)",
      turn([BEN], { relayed: true }),
    ],
    [
      "a timer, a webhook, or an event: the install's person, no ask (3)",
      { ownerUserId: PRIYA } satisfies CallActor,
    ],
  ] as const)(
    "%s is refused wrong_context, storing nothing",
    async (_case, actor) => {
      const { r2, install, put } = await setup();
      const answer = await put(actor, "queries", "whose?");
      expect(answer).toMatchObject({ refused: "wrong_context" });
      expect("message" in answer && answer.message).toContain(
        "needs a call that person made",
      );
      expect(keysOf(r2, pluginFilesPrefix(install.pluginId))).toEqual([]);
      // The install's own files are still the plugin's in that call.
      expect(await put(actor, "shared", "everyone's", "install")).toMatchObject(
        {
          value: { file: { scope: "install" } },
        },
      );
    },
  );

  it("refuses an object's call: files.* run in no object, and person scope never would (3)", async () => {
    const { db, r2, install, put } = await setup();
    // Through the dispatcher: objects serve no files.* in this version.
    expect(
      await put(
        { ownerUserId: PRIYA, personActed: true },
        "q",
        "x",
        "person",
        "object",
      ),
    ).toMatchObject({ refused: "not_found" });
    // The binding itself, as it will run once objects serve files.*.
    await expect(
      filesBindings["files.put"](
        {
          runtime: "object",
          install,
          grants: programGrants(install),
          input: "checked",
          db,
          bindings: { DX_STORAGE: r2.bucket } as never,
          threads: undefined as never,
          actor: { ownerUserId: PRIYA, personActed: true },
        },
        { key: "q", name: "q.txt", mediaType: "text/plain", scope: "person" },
      ),
    ).rejects.toMatchObject({ code: "wrong_context" });
  });
});

describe("two people's areas", () => {
  it("keep one key apart, and list and serve each only its own (5)", async () => {
    const { db, r2, install, put, list } = await setup();
    const priyas = await put(turn([PRIYA]), "queries", "priya's");
    const bens = await put(turn([BEN]), "queries", "ben's");
    expect(priyas).toMatchObject({ value: { repeated: false } });
    expect(bens).toMatchObject({ value: { repeated: false } });
    const listed = await list(turn([PRIYA]), "person");
    expect(
      "value" in listed &&
        (listed.value as { files: Array<{ key: string; sha256: string }> })
          .files,
    ).toHaveLength(1);
    expect(await list(turn([PRIYA]), "install")).toMatchObject({
      value: { files: [] },
    });
    const priyaId =
      "value" in priyas
        ? (priyas.value as { file: { id: string } }).file.id
        : "";
    // Served to Priya; Ben and Ada, who run the same install, get nothing.
    expect(
      await servableFile(db, {
        installId: install.pluginId,
        fileId: priyaId,
        userId: PRIYA,
      }),
    ).toMatchObject({ personId: PRIYA });
    for (const other of [BEN, "usr_ada"])
      expect(
        await servableFile(db, {
          installId: install.pluginId,
          fileId: priyaId,
          userId: other,
        }),
      ).toBeUndefined();
    expect(keysOf(r2, personFilesPrefix(install.pluginId, PRIYA))).toHaveLength(
      1,
    );
    expect(keysOf(r2, personFilesPrefix(install.pluginId, BEN))).toHaveLength(
      1,
    );
  });
});

describe("an install that does not run for the person who asked (8)", () => {
  const refusedNothingStored = async (
    r2: ReturnType<typeof memoryBucket>,
    installId: string,
    answer: unknown,
  ) => {
    expect(answer).toMatchObject({ refused: "wrong_context" });
    expect((answer as { message?: string }).message ?? "").toContain(
      "an app that runs for them",
    );
    expect(keysOf(r2, personFilesPrefix(installId, BEN))).toEqual([]);
  };

  it("Ben alone in Priya's shared Thread: Priya's personal app keeps no area of his", async () => {
    const { db, r2, plugins, put } = await setup();
    const own = await plugins.install(
      { scope: "personal", id: PRIYA } as never,
      await filesPackage("priya.notes"),
      PRIYA,
    );
    const notes = (await listOwnerCodePluginInstalls(db, PRIYA)).find(
      ({ pluginId }) => pluginId === own.id,
    );
    if (notes === undefined) throw new Error("not installed");
    await refusedNothingStored(
      r2,
      own.id,
      await put(turn([BEN]), "queries", "ben's", "person", "worker", notes),
    );
    // Priya's own ask in the same app reaches her area.
    expect(
      await put(turn([PRIYA]), "queries", "priya's", "person", "worker", notes),
    ).toMatchObject({ value: { file: { scope: "person" } } });
    expect(keysOf(r2, personFilesPrefix(own.id, PRIYA))).toHaveLength(1);
  });

  it("Ben in Acme only: Globex's app in Priya's Thread keeps no area of his", async () => {
    const { sqlite, db, r2, plugins, put } = await setup();
    // A person is in one workspace at a time (member_userId_uidx), so
    // Priya's Globex app is one she runs as Globex's member.
    sqlite
      .prepare(
        "UPDATE member SET organizationId = 'org_globex' WHERE userId = ?",
      )
      .run(PRIYA);
    const installed = await plugins.install(
      { scope: "workspace", id: "org_globex" } as never,
      await filesPackage("globex.logwatch"),
      "usr_cy",
    );
    const globex = (await listOwnerCodePluginInstalls(db, PRIYA)).find(
      ({ pluginId }) => pluginId === installed.id,
    );
    if (globex === undefined) throw new Error("not installed");
    await refusedNothingStored(
      r2,
      installed.id,
      await put(turn([BEN]), "queries", "ben's", "person", "worker", globex),
    );
    expect(
      await put(
        turn([PRIYA]),
        "queries",
        "priya's",
        "person",
        "worker",
        globex,
      ),
    ).toMatchObject({ value: { file: { scope: "person" } } });
    // Nothing of Ben's is there for the departed-person pass to find.
    expect(
      sqlite
        .prepare("SELECT person_id FROM plugin_file WHERE plugin_id = ?")
        .all(installed.id),
    ).toEqual([{ person_id: PRIYA }]);
  });
});

describe("one person's file, named by its id by another (10)", () => {
  it("is not found for Ben by files.get, files.delete, or files.deleteMany, and stays Priya's", async () => {
    const { sqlite, r2, install, put, call } = await setup();
    const priyas = await put(turn([PRIYA]), "queries", "priya's");
    const id =
      "value" in priyas
        ? (priyas.value as { file: { id: string } }).file.id
        : "";
    expect(id).toMatch(/^pf_/);
    for (const scope of ["person", undefined])
      expect(await call(turn([BEN]), "files.get", { id, scope })).toMatchObject(
        { refused: "not_found" },
      );
    expect(
      await call(turn([BEN]), "files.delete", { id, scope: "person" }),
    ).toMatchObject({ value: { deleted: false } });
    expect(
      await call(turn([BEN]), "files.deleteMany", {
        ids: [id],
        scope: "person",
      }),
    ).toMatchObject({ value: { deleted: [], missing: [id] } });
    expect(
      await call(turn([BEN]), "files.deleteMany", { ids: [id] }),
    ).toMatchObject({ value: { deleted: [], missing: [id] } });
    expect(keysOf(r2, personFilesPrefix(install.pluginId, PRIYA))).toHaveLength(
      1,
    );
    expect(
      sqlite.prepare("SELECT person_id FROM plugin_file WHERE id = ?").get(id),
    ).toEqual({ person_id: PRIYA });
    expect(
      await call(turn([PRIYA]), "files.get", { id, scope: "person" }),
    ).toMatchObject({ value: { file: { id, scope: "person" } } });
  });
});

describe("a person who leaves", () => {
  const usage = (sqlite: DatabaseSync, installId: string) =>
    sqlite
      .prepare("SELECT bytes, files FROM plugin_file_usage WHERE plugin_id = ?")
      .get(installId);

  it("loses their area in the workspace's apps, and no one else's files go (6)", async () => {
    const { sqlite, db, r2, install, put } = await setup();
    await put(turn([PRIYA]), "queries", "priya");
    await put(turn([BEN]), "queries", "ben");
    await put({ ownerUserId: PRIYA }, "shared", "install", "install");
    // Ben leaves Acme (or is removed): his member row goes, then the purge.
    sqlite
      .prepare(
        "DELETE FROM member WHERE organizationId = 'org_acme' AND userId = ?",
      )
      .run(BEN);
    expect(
      await purgeDepartedPersonFiles(db, r2.bucket, {
        workspaceId: "org_acme",
        userId: BEN,
      }),
    ).toBe(1);
    expect(keysOf(r2, personFilesPrefix(install.pluginId, BEN))).toEqual([]);
    expect(keysOf(r2, personFilesPrefix(install.pluginId, PRIYA))).toHaveLength(
      1,
    );
    expect(
      keysOf(r2, `${pluginFilesPrefix(install.pluginId)}install/`),
    ).toHaveLength(1);
    expect(
      sqlite
        .prepare(
          "SELECT person_id FROM plugin_file WHERE plugin_id = ? ORDER BY person_id",
        )
        .all(install.pluginId),
    ).toEqual([{ person_id: "" }, { person_id: PRIYA }]);
    expect(usage(sqlite, install.pluginId)).toEqual({ bytes: 5 + 7, files: 2 });
  });

  it("is purged by the hourly retry when the first purge failed (6)", async () => {
    const { sqlite, db, r2, install, put } = await setup();
    await put(turn([BEN]), "queries", "ben");
    sqlite
      .prepare(
        "DELETE FROM member WHERE organizationId = 'org_acme' AND userId = ?",
      )
      .run(BEN);
    r2.failNextDeletes(1);
    expect(
      await purgeDepartedPersonFiles(db, r2.bucket, {
        workspaceId: "org_acme",
        userId: BEN,
      }),
    ).toBe(0);
    expect(keysOf(r2, personFilesPrefix(install.pluginId, BEN))).toHaveLength(
      1,
    );
    expect(await purgeDepartedPersonFiles(db, r2.bucket, { limit: 20 })).toBe(
      1,
    );
    expect(keysOf(r2, personFilesPrefix(install.pluginId, BEN))).toEqual([]);
    // A member who stayed is never a departed person.
    expect(await purgeDepartedPersonFiles(db, r2.bucket, { limit: 20 })).toBe(
      0,
    );
  });

  it("keeps a personal install's files when its person leaves a workspace (7)", async () => {
    const { sqlite, db, r2, plugins } = await setup();
    const own = await plugins.install(
      { scope: "personal", id: PRIYA } as never,
      await filesPackage("priya.notes"),
      PRIYA,
    );
    const personal = (await listOwnerCodePluginInstalls(db, PRIYA)).find(
      ({ pluginId }) => pluginId === own.id,
    );
    if (personal === undefined) throw new Error("not installed");
    const bytes = new TextEncoder().encode("note");
    expect(
      await dispatchPluginOperation(
        {
          runtime: "worker",
          install: personal,
          grants: programGrants(personal),
          input: "checked",
          db,
          bindings: { DX_STORAGE: r2.bucket } as never,
          threads: undefined as never,
          actor: { ownerUserId: PRIYA, personActed: true },
        },
        "files.put",
        {
          key: "note",
          name: "note.txt",
          mediaType: "text/plain",
          content: new Blob([bytes]).stream(),
          bytes: bytes.byteLength,
          sha256: await hex(bytes),
          scope: "person",
        },
      ),
    ).toMatchObject({ value: { repeated: false } });
    sqlite
      .prepare(
        "DELETE FROM member WHERE organizationId = 'org_acme' AND userId = ?",
      )
      .run(PRIYA);
    expect(
      await purgeDepartedPersonFiles(db, r2.bucket, {
        workspaceId: "org_acme",
        userId: PRIYA,
      }),
    ).toBe(0);
    expect(await purgeDepartedPersonFiles(db, r2.bucket, { limit: 20 })).toBe(
      0,
    );
    expect(keysOf(r2, personFilesPrefix(own.id, PRIYA))).toHaveLength(1);
  });
});
