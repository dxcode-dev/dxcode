import type { DatabaseSync } from "node:sqlite";
import type { PluginTarget } from "@dx/domain";
import { configure, reset } from "@logtape/logtape";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  screenPackage,
  seedPeople,
  sqliteD1,
} from "../../../testing/plugin-web-fixture.js";
import {
  claimWebLease,
  pluginWebPrefix,
  sweepInstallWebFiles,
  versionWebFiles,
  WebFilesChanged,
  WebFilesLost,
  WebFilesRemoved,
  WEB_LEASE_HELD,
  WEB_LEASE_LOST,
} from "./web-files.js";
import { buildZip } from "./zip-fixture.js";

/*
 * Freeing an install's web/ files (wiki/plugin-screens-design.md, "Freeing
 * storage"), on the real migrations and the real update service, with R2
 * in memory. Objects are keyed by install and sha256, so a file kept across
 * versions is one object. Ways it could fail, each covered below:
 *
 * 1. Old versions' objects stay, so each update adds up to web.totalBytes
 *    for good.
 * 2. An update deletes before its version switch commits, so a request in
 *    between gets a 404 for a file the active version names.
 * 3. An update deletes an object the now-active version still names (a
 *    file kept across versions, one object).
 * 4. Two updates at once: B read its `keep` from v1 and skipped the files
 *    v1 holds; A switches to v2 and deletes the files only v1 named; B
 *    switches to v3, which names one of them. Or C starts after A's switch,
 *    writes a file only v1 had, and A's delete then removes it.
 * 5. An update whose lease expired and was taken still switches.
 * 6. A re-upload of an earlier version switches back without its files.
 * 7. The sweep deletes a file the active version names, or the files of an
 *    update in flight.
 * 8. The sweep reads R2 when no install has web files.
 * 9. A sweep delete that fails is never retried, or is logged every hour.
 */

const template = migratedTemplate();
afterEach(() => template.close());
afterAll(() => template.remove());

const ACME: PluginTarget = { scope: "workspace", id: "org_acme" } as never;

const setup = () => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  return { sqlite, db, r2, plugins: pluginService(db, r2.bucket) };
};

const file = (name: string, content = name) => ({
  name: `web/${name}`,
  content: `/* ${content} */`,
});
const oncall = { name: "web/oncall.js", content: "export default {};\n" };

/** The objects the active version names, as keys, sorted. */
const activeKeys = (sqlite: DatabaseSync, id: string) =>
  (
    sqlite
      .prepare(
        `SELECT DISTINCT file.integrity AS integrity
           FROM trusted_plugin plugin
           JOIN trusted_plugin_web_file file
             ON file.plugin_id = plugin.id AND file.version = plugin.active_version
          WHERE plugin.id = ?`,
      )
      .all(id) as Array<{ integrity: string }>
  )
    .map(({ integrity }) => `${pluginWebPrefix(id)}${integrity}`)
    .sort();

const activeVersion = (sqlite: DatabaseSync, id: string) =>
  (
    sqlite
      .prepare("SELECT active_version FROM trusted_plugin WHERE id = ?")
      .get(id) as { active_version: string }
  ).active_version;

// Generous: a full suite run loads the machine, and these only wait on
// work that is already under way.
const until = async (ready: () => boolean) => {
  for (let tries = 0; !ready(); tries += 1) {
    if (tries === 4_000) throw new Error("never got there");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("an update frees what only the version it replaced named", {
  timeout: 60_000,
}, () => {
  it("keeps R2 at the active version's objects across three updates; a shared file survives", async () => {
    const { sqlite, r2, plugins } = setup();
    const installed = await plugins.install(
      ACME,
      await screenPackage([oncall, file("a.css"), file("b.css")]),
      "usr_ada",
    );
    const id = installed.id;
    const counts = [r2.keys(pluginWebPrefix(id)).length];
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
    // Each delete lands after the switch: the active version then names
    // none of the keys it deletes.
    r2.onDelete((keys) => {
      const named = new Set(activeKeys(sqlite, id));
      for (const key of keys) expect(named.has(key), key).toBe(false);
    });
    const versions = [
      // a.css is kept (one object); b.css goes; c.css arrives.
      [oncall, file("a.css"), file("c.css")],
      // Two paths, one content: one object.
      [oncall, file("a.css"), file("d.css", "same"), file("e.css", "same")],
      // Back to b.css's bytes under a new name: written again.
      [oncall, file("f.css", "b.css")],
    ];
    for (const [index, web] of versions.entries()) {
      await plugins.update(
        ACME,
        id,
        await screenPackage(web, { version: `1.${index + 6}.0` }),
        "usr_ada",
      );
      expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
      counts.push(r2.keys(pluginWebPrefix(id)).length);
    }
    expect(counts).toEqual([3, 3, 3, 2]);
    expect(activeVersion(sqlite, id)).toMatch(/^1\.8\.0\+/);
  });
});

describe("two updates of one install at once", { timeout: 60_000 }, () => {
  it("refuses the second while the first holds the lease, so every file of the active version stays", async () => {
    const { sqlite, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall, file("x.css")]),
      "usr_ada",
    );
    // A drops x.css; B keeps it, so B would skip writing it (v1 has it).
    const puts = r2.hold("put");
    const first = plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
      "usr_ada",
    );
    await until(puts.waiting);
    let settled = false;
    const second = Promise.allSettled([
      plugins.update(
        ACME,
        id,
        await screenPackage([oncall, file("x.css"), file("z.css")], {
          version: "1.7.0",
        }),
        "usr_ada",
      ),
    ]).finally(() => {
      settled = true;
    });
    // A's writes go on only once B is refused, or (without the lease) has
    // reached its own writes beside A's.
    await until(() => settled || puts.count() >= 2);
    puts.release();
    const [outcomes] = await Promise.all([second, first]);
    // Whichever version is active, every file it names is in R2.
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
    expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
    expect(outcomes[0]).toMatchObject({
      status: "rejected",
      reason: { reason: WEB_LEASE_HELD },
    });
    // Asked again once the first finished, it writes x.css back itself.
    await plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("x.css"), file("z.css")], {
        version: "1.7.0",
      }),
      "usr_ada",
    );
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
    expect(activeKeys(sqlite, id)).toHaveLength(3);
  });

  it("refuses an update that starts between another's switch and its delete", async () => {
    const { sqlite, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall, file("x.css")]),
      "usr_ada",
    );
    const deletes = r2.hold("delete");
    // A switches to v2 (without x.css) and waits to delete x.css.
    const first = plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
      "usr_ada",
    );
    await until(deletes.waiting);
    expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
    // C would write x.css again and switch to v4, then A's delete would
    // remove it. Without the lease, C gets as far as its own delete.
    let settled = false;
    const third = plugins
      .update(
        ACME,
        id,
        await screenPackage([oncall, file("x.css")], { version: "1.7.0" }),
        "usr_ada",
      )
      .then(
        () => ({ status: "switched" }),
        (reason: unknown) => ({ status: "rejected", reason }),
      )
      .finally(() => {
        settled = true;
      });
    await until(() => settled || deletes.count() >= 2);
    deletes.release();
    const [outcome] = await Promise.all([third, first]);
    // Whichever version is active, every file it names is in R2.
    for (const key of activeKeys(sqlite, id))
      expect(r2.objects.has(key), key).toBe(true);
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
    expect(outcome).toMatchObject({
      status: "rejected",
      reason: { reason: WEB_LEASE_HELD },
    });
  });

  it("never switches an update whose lease expired and was taken", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall, file("x.css")]),
      "usr_ada",
    );
    const before = activeVersion(sqlite, id);
    const puts = r2.hold("put");
    const slow = plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
      "usr_ada",
    );
    await until(puts.waiting);
    // Its lease runs out (a Worker that seems dead), and the sweep takes it.
    sqlite
      .prepare(
        "UPDATE trusted_plugin SET web_lease_until = '2000-01-01T00:00:00.000Z' WHERE id = ?",
      )
      .run(id);
    const sweep = sweepInstallWebFiles(db, r2.bucket, { limit: 10 });
    puts.release();
    await sweep;
    await expect(slow).rejects.toThrow();
    expect(activeVersion(sqlite, id)).toBe(before);
    await sweepInstallWebFiles(db, r2.bucket, { limit: 10 });
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
  });
});

describe("a refused version switch", { timeout: 60_000 }, () => {
  /** A plugin with code and no web files, so an update takes no lease. */
  const codePlugin = (version: string) =>
    buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "acme.notes",
          version,
          extensions: {
            "dev.dxcode": { apiVersion: 1, entry: "dev.dxcode/index.js" },
          },
        }),
      },
      {
        name: "dev.dxcode/index.js",
        content: `export default () => "${version}";\n`,
      },
    ]);

  it.each([
    ["writes straight out (approving a proposal)", false],
    ["held-back writes", true],
  ])(
    "writes nothing when another update switched first (%s), and the same package then updates",
    async (_label, deferWrites) => {
      const { sqlite, db, r2 } = setup();
      const ben = pluginService(db, r2.bucket);
      const { id } = await ben.install(
        ACME,
        await codePlugin("1.0.0"),
        "usr_ben",
      );
      // Ben's update commits after Ada read the active version and before
      // her batch: her switch is refused.
      let benFirst: Promise<unknown> | undefined;
      const racing = new Proxy(db, {
        get(target, property, receiver) {
          if (property !== "batch")
            return Reflect.get(target, property, receiver);
          return async (statements: Array<{ sql: string }>) => {
            if (
              benFirst === undefined &&
              statements.some(({ sql }) =>
                sql.includes("INSERT INTO trusted_plugin_version"),
              )
            ) {
              benFirst = ben.update(
                ACME,
                id,
                await codePlugin("2.0.0"),
                "usr_ben",
              );
              await benFirst;
            }
            return target.batch(statements as never);
          };
        },
      });
      const ada = pluginService(racing, r2.bucket, {}, deferWrites);
      const adas = await codePlugin("3.0.0");
      const [refused] = await Promise.allSettled([
        ada.update(ACME, id, adas, "usr_ada"),
      ]);
      expect(benFirst).toBeDefined();
      const versions = () =>
        (
          sqlite
            .prepare(
              "SELECT version FROM trusted_plugin_version WHERE plugin_id = ? ORDER BY version",
            )
            .all(id) as Array<{ version: string }>
        ).map(({ version }) => version.split("+")[0]);
      // Ben's version is active; Ada's left no row behind.
      expect(activeVersion(sqlite, id)).toMatch(/^2\.0\.0\+/);
      expect(versions()).toEqual(["1.0.0", "2.0.0"]);
      // The same package then updates, from Ben's version.
      await pluginService(db, r2.bucket, {}, deferWrites).update(
        ACME,
        id,
        adas,
        "usr_ada",
      );
      expect(refused).toMatchObject({
        status: "rejected",
        reason: { _tag: "PluginIntegrityConflict" },
      });
      expect(activeVersion(sqlite, id)).toMatch(/^3\.0\.0\+/);
      expect(versions()).toEqual(["1.0.0", "2.0.0", "3.0.0"]);
    },
  );
});

describe("the lease before the first write", { timeout: 60_000 }, () => {
  it("refuses an update that removes a skill while another holds the lease, and changes nothing", async () => {
    const { sqlite, plugins } = setup();
    const notes = {
      name: "skills/notes/SKILL.md",
      content:
        "---\nname: notes\ndescription: Use notes.\n---\n\n# notes\n\nTake notes.\n",
    };
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall, notes]),
      "usr_ada",
    );
    const skills = () =>
      sqlite
        .prepare(
          "SELECT name FROM skill WHERE plugin_id = ? AND removed_at IS NULL ORDER BY name",
        )
        .all(id);
    expect(skills()).toEqual([{ name: "notes" }]);
    const before = activeVersion(sqlite, id);
    // Another update (or the sweep) holds the lease.
    sqlite
      .prepare(
        "UPDATE trusted_plugin SET web_lease_token = 'update_other', web_lease_until = '2999-01-01T00:00:00.000Z' WHERE id = ?",
      )
      .run(id);
    // This update removes the skill, which commits before its files.
    await expect(
      plugins.update(
        ACME,
        id,
        await screenPackage([oncall], { version: "1.6.0" }),
        "usr_ada",
      ),
    ).rejects.toMatchObject({ reason: WEB_LEASE_HELD });
    expect(skills()).toEqual([{ name: "notes" }]);
    expect(activeVersion(sqlite, id)).toBe(before);
  });
});

describe("an export during an update", { timeout: 60_000 }, () => {
  it("fails instead of leaving out a file the update freed, and reads the new version whole", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall, file("x.css")]),
      "usr_ada",
    );
    // The export read the active version, v1; then an update switched to
    // v2 and freed x.css, which only v1 named.
    const read = activeVersion(sqlite, id);
    await plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
      "usr_ada",
    );
    await expect(
      versionWebFiles(db, r2.bucket, id, read),
    ).rejects.toBeInstanceOf(WebFilesChanged);
    // Asked again, it reads the active version with every file.
    const again = await versionWebFiles(
      db,
      r2.bucket,
      id,
      activeVersion(sqlite, id),
    );
    expect(again.map(({ path }) => path)).toEqual([
      "web/oncall.js",
      "web/y.css",
    ]);
  });

  it("fails as lost, logged once as an error, when a file of the active version is gone", async () => {
    const records: Array<{
      level: string;
      properties: Record<string, unknown>;
    }> = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => records.push(record as never) },
      loggers: [
        { category: ["dx"], sinks: ["memory"], lowestLevel: "debug" },
        { category: ["logtape", "meta"], sinks: [], lowestLevel: "error" },
      ],
    });
    try {
      const { sqlite, db, r2, plugins } = setup();
      const { id } = await plugins.install(
        ACME,
        await screenPackage([oncall, file("x.css")]),
        "usr_ada",
      );
      const active = activeVersion(sqlite, id);
      const [lost] = activeKeys(sqlite, id);
      r2.objects.delete(lost as string);
      await expect(
        versionWebFiles(db, r2.bucket, id, active),
      ).rejects.toBeInstanceOf(WebFilesLost);
      const errors = records.filter(
        ({ properties }) => properties.event === "plugin_web_file_lost",
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]?.level).toBe("error");
      expect(errors[0]?.properties).toMatchObject({
        pluginId: id,
        version: active,
      });
    } finally {
      await reset();
    }
  });

  it("answers removed, not lost, when the install is removed between its reads", async () => {
    const records: Array<{ properties: Record<string, unknown> }> = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => records.push(record as never) },
      loggers: [
        { category: ["dx"], sinks: ["memory"], lowestLevel: "debug" },
        { category: ["logtape", "meta"], sinks: [], lowestLevel: "error" },
      ],
    });
    try {
      const { sqlite, db, r2, plugins } = setup();
      const { id } = await plugins.install(
        ACME,
        await screenPackage([oncall, file("x.css")]),
        "usr_ada",
      );
      const read = activeVersion(sqlite, id);
      // The read listed the version's files; the install is removed (its
      // objects purged) before it reads the first one.
      let removed = false;
      r2.onGet(async () => {
        if (removed) return;
        removed = true;
        await plugins.remove(ACME, id, "usr_ada");
      });
      await expect(
        versionWebFiles(db, r2.bucket, id, read),
      ).rejects.toBeInstanceOf(WebFilesRemoved);
      r2.onGet(undefined);
      expect(r2.keys(pluginWebPrefix(id))).toEqual([]);
      expect(
        records.filter(
          ({ properties }) => properties.event === "plugin_web_file_lost",
        ),
      ).toEqual([]);
    } finally {
      await reset();
    }
  });
});

describe("an update that writes for longer than its lease", {
  timeout: 60_000,
}, () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Twenty files: three batches of eight writes. Each batch starts 6
   * minutes after the last: past the 5 between renewals, inside the
   * 10-minute lease, so only a renewed lease outlasts the update.
   */
  const slowVersion = () =>
    screenPackage(
      [
        oncall,
        ...Array.from({ length: 20 }, (_, index) => file(`s${index}.css`)),
      ],
      { version: "1.6.0" },
    );
  const STEP = 6 * 60_000;

  /** Fails the lease renewal's D1 write while `failing()` says so. */
  const failingRenewals = (db: D1Database, failing: () => boolean) =>
    new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "prepare")
          return Reflect.get(target, property, receiver);
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (
            !/SET web_lease_until = \?3\s+WHERE id = \?1 AND web_lease_token = \?2/.test(
              sql,
            )
          )
            return statement;
          return {
            ...statement,
            bind: (...values: Array<unknown>) => {
              const bound = statement.bind(...values);
              return {
                ...bound,
                run: async () => {
                  if (failing()) throw new Error("D1_ERROR: network lost");
                  return bound.run();
                },
              };
            },
          };
        };
      },
    }) as D1Database;

  it("renews its lease while it writes, so a sweep cannot take it and the switch commits", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    const bytes = await slowVersion();
    vi.useFakeTimers({ toFake: ["Date"] });
    const sweeps: Array<string | undefined> = [];
    let puts = 0;
    r2.onPut(async () => {
      puts += 1;
      // Each batch starts a step later, and a sweep then tries the lease.
      if (puts % 8 === 1) {
        vi.setSystemTime(Date.now() + STEP);
        sweeps.push(await claimWebLease(db, id, "sweep"));
      }
    });
    await plugins.update(ACME, id, bytes, "usr_ada");
    r2.onPut(undefined);
    expect(sweeps).toHaveLength(3);
    expect(sweeps.every((token) => token === undefined)).toBe(true);
    expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
  });

  it("stops writing when its lease was taken meanwhile, and never switches", async () => {
    const { sqlite, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    const before = activeVersion(sqlite, id);
    const bytes = await slowVersion();
    vi.useFakeTimers({ toFake: ["Date"] });
    let puts = 0;
    r2.onPut(() => {
      puts += 1;
      if (puts === 1) {
        // Another holder took the lease (it ran out while this Worker
        // seemed dead), and time moves on.
        sqlite
          .prepare(
            "UPDATE trusted_plugin SET web_lease_token = 'update_other' WHERE id = ?",
          )
          .run(id);
        vi.setSystemTime(Date.now() + STEP);
      }
    });
    await expect(
      plugins.update(ACME, id, bytes, "usr_ada"),
    ).rejects.toMatchObject({
      _tag: "PluginBundleRejected",
      reason: WEB_LEASE_LOST,
    });
    r2.onPut(undefined);
    // It stopped at the renewal after its first batch.
    expect(puts).toBe(8);
    expect(activeVersion(sqlite, id)).toBe(before);
    // The active version keeps every file; the taker keeps its lease.
    for (const key of activeKeys(sqlite, id))
      expect(r2.objects.has(key), key).toBe(true);
    expect(
      sqlite
        .prepare("SELECT web_lease_token FROM trusted_plugin WHERE id = ?")
        .get(id),
    ).toEqual({ web_lease_token: "update_other" });
  });

  it("keeps writing through a D1 error while its lease has time left, and switches", async () => {
    const { sqlite, db, r2 } = setup();
    const { id } = await pluginService(db, r2.bucket).install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    const bytes = await slowVersion();
    let renewals = 0;
    // The first renewal (6 minutes in) fails; the lease has 4 left.
    const flaky = failingRenewals(db, () => {
      renewals += 1;
      return renewals === 1;
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    let puts = 0;
    r2.onPut(() => {
      puts += 1;
      if (puts % 8 === 1) vi.setSystemTime(Date.now() + STEP);
    });
    await pluginService(flaky, r2.bucket).update(ACME, id, bytes, "usr_ada");
    r2.onPut(undefined);
    expect(renewals).toBe(2);
    expect(puts).toBe(20);
    expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
  });

  it("stops once its lease ran out while every renewal failed, and never switches", async () => {
    const { sqlite, db, r2 } = setup();
    const { id } = await pluginService(db, r2.bucket).install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    const before = activeVersion(sqlite, id);
    const bytes = await slowVersion();
    const down = failingRenewals(db, () => true);
    vi.useFakeTimers({ toFake: ["Date"] });
    let puts = 0;
    r2.onPut(() => {
      puts += 1;
      if (puts % 8 === 1) vi.setSystemTime(Date.now() + STEP);
    });
    await expect(
      pluginService(down, r2.bucket).update(ACME, id, bytes, "usr_ada"),
    ).rejects.toMatchObject({ reason: WEB_LEASE_LOST });
    r2.onPut(undefined);
    // 6 minutes: renewal fails, 4 left, it writes on; 12 minutes: run out.
    expect(puts).toBe(16);
    expect(activeVersion(sqlite, id)).toBe(before);
    for (const key of activeKeys(sqlite, id))
      expect(r2.objects.has(key), key).toBe(true);
  });
});

describe("an update retried after it stopped partway", {
  timeout: 60_000,
}, () => {
  it("writes only the files still missing, then switches", async () => {
    const { sqlite, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    const before = activeVersion(sqlite, id);
    const bytes = await screenPackage(
      [
        oncall,
        ...Array.from({ length: 40 }, (_, index) => file(`r${index}.css`)),
      ],
      { version: "1.6.0" },
    );
    // The first try stops after 24 writes, as one whose client went (and
    // whose Worker stopped with it) would; nothing switched.
    r2.failPutsAfter(24);
    await expect(
      plugins.update(ACME, id, bytes, "usr_ada"),
    ).rejects.toMatchObject({ _tag: "PluginBundleRejected" });
    r2.failPutsAfter(undefined);
    expect(activeVersion(sqlite, id)).toBe(before);
    const stored = r2.keys(pluginWebPrefix(id)).length;
    expect(stored).toBe(1 + 24);
    // The retry writes the 16 files the first try did not, and switches.
    const putsBefore = r2.calls.put;
    await plugins.update(ACME, id, bytes, "usr_ada");
    expect(r2.calls.put - putsBefore).toBe(40 - 24);
    expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
    expect(activeKeys(sqlite, id)).toHaveLength(41);
  });

  describe("when its Worker died and the hourly sweep ran", () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    const MINUTE = 60_000;

    /**
     * An update that wrote 24 of its 40 new files and died: its Worker
     * never gave the lease back, so its `update_` token stays, with the 10
     * minutes it last had.
     */
    const diedPartway = async () => {
      const { sqlite, db, r2, plugins } = setup();
      const { id } = await plugins.install(
        ACME,
        await screenPackage([oncall]),
        "usr_ada",
      );
      const bytes = await screenPackage(
        [
          oncall,
          ...Array.from({ length: 40 }, (_, index) => file(`r${index}.css`)),
        ],
        { version: "1.6.0" },
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      r2.failPutsAfter(24);
      await expect(
        plugins.update(ACME, id, bytes, "usr_ada"),
      ).rejects.toMatchObject({ _tag: "PluginBundleRejected" });
      r2.failPutsAfter(undefined);
      const died = Date.now();
      sqlite
        .prepare(
          "UPDATE trusted_plugin SET web_lease_token = 'update_dead', web_lease_until = ? WHERE id = ?",
        )
        .run(new Date(died + 10 * MINUTE).toISOString(), id);
      expect(r2.keys(pluginWebPrefix(id))).toHaveLength(1 + 24);
      return { sqlite, db, r2, plugins, id, bytes, died };
    };

    it("leaves a dead update's files for an hour after its lease, so a retry 11 minutes on writes only the rest", async () => {
      const { sqlite, db, r2, plugins, id, bytes, died } = await diedPartway();
      vi.setSystemTime(died + 11 * MINUTE);
      expect(
        await sweepInstallWebFiles(db, r2.bucket, {
          limit: 10,
          now: Date.now(),
        }),
      ).toBe(0);
      expect(r2.keys(pluginWebPrefix(id))).toHaveLength(1 + 24);
      const putsBefore = r2.calls.put;
      await plugins.update(ACME, id, bytes, "usr_ada");
      expect(r2.calls.put - putsBefore).toBe(40 - 24);
      expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
      expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
    });

    it("sweeps a dead update's files an hour after its lease ran out, and the retry then writes them all", async () => {
      const { sqlite, db, r2, plugins, id, bytes, died } = await diedPartway();
      // 61 minutes after the lease ran out (10 minutes after it died).
      vi.setSystemTime(died + 10 * MINUTE + 61 * MINUTE);
      expect(
        await sweepInstallWebFiles(db, r2.bucket, {
          limit: 10,
          now: Date.now(),
        }),
      ).toBe(24);
      expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
      const putsBefore = r2.calls.put;
      await plugins.update(ACME, id, bytes, "usr_ada");
      expect(r2.calls.put - putsBefore).toBe(40);
      expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
      expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
    });
  });
});

describe("an earlier version again", { timeout: 60_000 }, () => {
  it("refuses a re-upload of a version the install had, and keeps the active version's files", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const first = await screenPackage([oncall, file("x.css")]);
    const { id } = await plugins.install(ACME, first, "usr_ada");
    await plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
      "usr_ada",
    );
    const active = activeVersion(sqlite, id);
    await expect(
      plugins.update(ACME, id, first, "usr_ada"),
    ).rejects.toMatchObject({ _tag: "PluginIntegrityConflict" });
    expect(activeVersion(sqlite, id)).toBe(active);
    for (const key of activeKeys(sqlite, id))
      expect(r2.objects.has(key)).toBe(true);
    // What the refused update wrote goes with the next sweep.
    await sweepInstallWebFiles(db, r2.bucket, { limit: 10 });
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
  });
});

describe("the hourly sweep", { timeout: 60_000 }, () => {
  const records: Array<{ properties: Record<string, unknown> }> = [];
  beforeEach(async () => {
    records.length = 0;
    await configure({
      reset: true,
      sinks: {
        memory: (record) => records.push(record as never),
      },
      loggers: [
        { category: ["dx"], sinks: ["memory"], lowestLevel: "debug" },
        { category: ["logtape", "meta"], sinks: [], lowestLevel: "error" },
      ],
    });
  });
  afterEach(async () => {
    await reset();
  });
  const events = (name: string) =>
    records.filter(({ properties }) => properties.event === name);

  it("deletes an object no row of the active version names, and keeps the rest", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall, file("x.css")]),
      "usr_ada",
    );
    const kept = activeKeys(sqlite, id);
    const orphan = `${pluginWebPrefix(id)}${"f".repeat(64)}`;
    await r2.bucket.put(orphan, new Uint8Array([1]));
    expect(await sweepInstallWebFiles(db, r2.bucket, { limit: 10 })).toBe(1);
    expect(r2.objects.has(orphan)).toBe(false);
    expect(r2.keys(pluginWebPrefix(id))).toEqual(kept);
  });

  it("pages through more objects than one listing holds", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    for (let index = 0; index < 2_500; index += 1)
      await r2.bucket.put(
        `${pluginWebPrefix(id)}${index.toString(16).padStart(64, "0")}`,
        new Uint8Array([1]),
      );
    expect(await sweepInstallWebFiles(db, r2.bucket, { limit: 10 })).toBe(
      2_500,
    );
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
  });

  it("skips an install with an update in flight", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    const orphan = `${pluginWebPrefix(id)}${"f".repeat(64)}`;
    await r2.bucket.put(orphan, new Uint8Array([1]));
    // The update holds the lease while it writes files no row names yet.
    const puts = r2.hold("put");
    const update = plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
      "usr_ada",
    );
    await until(puts.waiting);
    const listsBefore = r2.calls.list;
    expect(await sweepInstallWebFiles(db, r2.bucket, { limit: 10 })).toBe(0);
    expect(r2.calls.list).toBe(listsBefore);
    expect(r2.objects.has(orphan)).toBe(true);
    puts.release();
    await update;
    expect(await sweepInstallWebFiles(db, r2.bucket, { limit: 10 })).toBe(1);
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
    expect(activeKeys(sqlite, id)).toHaveLength(2);
  });

  it("leaves an update's old files to the sweep when its delete fails, and the update stands", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall, file("x.css")]),
      "usr_ada",
    );
    const old = activeKeys(sqlite, id);
    // The update's delete of x.css (only v1 names it) fails.
    r2.failNextDeletes(1);
    await plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
      "usr_ada",
    );
    expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
    for (const key of activeKeys(sqlite, id))
      expect(r2.objects.has(key), key).toBe(true);
    const left = old.filter((key) => !activeKeys(sqlite, id).includes(key));
    expect(left).toHaveLength(1);
    expect(r2.objects.has(left[0] as string)).toBe(true);
    expect(events("plugin_web_prune_failed")).toHaveLength(1);
    expect(
      sqlite
        .prepare("SELECT web_lease_token FROM trusted_plugin WHERE id = ?")
        .get(id),
    ).toEqual({ web_lease_token: null });
    // The next sweep frees it.
    expect(await sweepInstallWebFiles(db, r2.bucket, { limit: 10 })).toBe(1);
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
  });

  it("holds the sweep's lease for two minutes, so a sweep that died blocks an update no longer", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    const minute = 60_000;
    // A sweep took the lease a minute ago and died: still held.
    expect(
      await claimWebLease(db, id, "sweep", Date.now() - minute),
    ).toBeDefined();
    await expect(
      plugins.update(
        ACME,
        id,
        await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
        "usr_ada",
      ),
    ).rejects.toMatchObject({ reason: WEB_LEASE_HELD });
    // Three minutes ago instead: expired, and the update goes through.
    sqlite
      .prepare(
        "UPDATE trusted_plugin SET web_lease_token = NULL, web_lease_until = NULL WHERE id = ?",
      )
      .run(id);
    expect(
      await claimWebLease(db, id, "sweep", Date.now() - 3 * minute),
    ).toBeDefined();
    await plugins.update(
      ACME,
      id,
      await screenPackage([oncall, file("y.css")], { version: "1.6.0" }),
      "usr_ada",
    );
    expect(activeVersion(sqlite, id)).toMatch(/^1\.6\.0\+/);
    expect(r2.keys(pluginWebPrefix(id))).toEqual(activeKeys(sqlite, id));
  });

  it("reads nothing from R2 when no install has web files", async () => {
    const { db, r2 } = setup();
    expect(await sweepInstallWebFiles(db, r2.bucket, { limit: 10 })).toBe(0);
    expect(r2.calls).toEqual({ put: 0, delete: 0, list: 0, get: 0 });
  });

  it("retries a failed delete each run and logs it once, until it succeeds", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const { id } = await plugins.install(
      ACME,
      await screenPackage([oncall]),
      "usr_ada",
    );
    const orphan = `${pluginWebPrefix(id)}${"e".repeat(64)}`;
    await r2.bucket.put(orphan, new Uint8Array([1]));
    for (let run = 0; run < 3; run += 1) {
      r2.failNextDeletes(1);
      await sweepInstallWebFiles(db, r2.bucket, { limit: 10 });
      expect(r2.objects.has(orphan)).toBe(true);
    }
    expect(events("plugin_web_sweep_failed")).toHaveLength(1);
    await sweepInstallWebFiles(db, r2.bucket, { limit: 10 });
    expect(r2.objects.has(orphan)).toBe(false);
    expect(events("plugin_web_sweep_failed")).toHaveLength(1);
    expect(events("plugin_web_sweep_recovered")).toHaveLength(1);
    expect(
      sqlite
        .prepare(
          "SELECT web_sweep_failed_at, web_lease_token FROM trusted_plugin WHERE id = ?",
        )
        .get(id),
    ).toEqual({ web_sweep_failed_at: null, web_lease_token: null });
  });
});
