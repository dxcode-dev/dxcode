import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { installRunsInThread } from "../services/installs.js";
import { instanceCounts } from "./dropped.js";
import {
  sweepPluginObjects,
  INSTALL_PAGE_SQL,
  INSTALL_STATE_SQL,
  type InstallState,
  installChanged,
  type SweptRow,
  sweepAction,
  WALK_PAGE_SQL,
} from "./sweep.js";

// The Release gate's check of the statements that decide a plugin object's
// life (wiki/plugin-objects-design.md, "Who may enter an instance",
// "Storage and deletion"), on SQLite with every migration applied. Ways
// they could fail:
// - a `thread` object admitted for a Thread whose owner the install does
//   not run for (another person's Thread, a workspace the owner left, a
//   Thread that does not exist), or for an install that is off or removed;
// - the removal sweep missing an instance of a removed install, of an
//   install whose row is gone, or of a deleted Thread, or taking one whose
//   install and Thread are still there;
// - the refresh sweep writing into an instance the destroy sweep takes.

const migrations = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);

/** D1, as far as these statements and the sweep use it, over node:sqlite. */
const d1Over = (db: DatabaseSync) => {
  const statement = (query: string, values: Array<unknown> = []) => {
    const args = values as Array<string | number | null>;
    return {
      bind: (...next: Array<unknown>) => statement(query, next),
      first: async (column?: string) => {
        const row = (db.prepare(query).get(...args) ?? null) as Record<
          string,
          unknown
        > | null;
        return column === undefined ? row : (row?.[column] ?? null);
      },
      all: async () => ({ results: db.prepare(query).all(...args) }),
      run: async () => ({
        meta: { changes: Number(db.prepare(query).run(...args).changes) },
      }),
    };
  };
  return {
    prepare: (query: string) => statement(query),
    batch: async (
      statements: ReadonlyArray<{ run: () => Promise<unknown> }>,
    ) => {
      const results = [];
      for (const each of statements) results.push(await each.run());
      return results;
    },
  } as unknown as D1Database;
};

const seeded = () => {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(`${migrations}/${file}`, "utf8"));
  // Rows only these statements read: no Project behind a Thread.
  db.exec("PRAGMA foreign_keys = OFF");
  const now = "2026-12-04T00:00:00.000Z";
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('usr_ada', 'Ada', 'ada@example.test', 1, 1, 1),
      ('usr_ben', 'Ben', 'ben@example.test', 1, 1, 1),
      ('usr_cara', 'Cara', 'cara@example.test', 1, 1, 1);
    INSERT INTO organization (id, name, slug, createdAt) VALUES
      ('org_acme', 'Acme', 'acme', 1);
    INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES
      ('mem_1', 'org_acme', 'usr_ada', 'owner', 1),
      ('mem_2', 'org_acme', 'usr_ben', 'member', 1);
  `);
  const plugin = (
    id: string,
    scope: string,
    target: string,
    extra = "",
    name = "rooms",
  ) =>
    db.exec(`
      INSERT INTO trusted_plugin (id, scope, target_id, name, enabled, active_version,
        created_at, updated_at, kind)
      VALUES ('${id}', '${scope}', '${target}', '${name}', ${extra === "off" ? 0 : 1},
        '1.0.0', '${now}', '${now}', 'bundle');
      INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json, grants_json,
        source_json, integrity, trusted, trusted_at, trusted_by_user_id)
      VALUES ('${id}', '1.0.0', '{}', '{}', '{}', '${createHash("sha256").update(id).digest("hex")}', 1, '${now}', 'usr_ada');
    `);
  plugin("plg_acme", "workspace", "org_acme");
  plugin("plg_ada", "personal", "usr_ada");
  // Off; a name of its own, since one target holds one install of a name.
  plugin("plg_off", "workspace", "org_acme", "off", "rooms-old");
  const thread = (id: string, owner: string) =>
    db.exec(`
      INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at)
      VALUES ('${id}', 'prj_x', '${owner}', '${now}', '${now}');
    `);
  thread("thr_ada", "usr_ada");
  thread("thr_ben", "usr_ben");
  thread("thr_cara", "usr_cara");
  return db;
};

describe("which Threads a thread object may be named for", () => {
  it("admits a Thread whose owner the install runs for, and no other", async () => {
    const db = d1Over(seeded());
    // Acme's workspace install runs for its members' Threads.
    expect(await installRunsInThread(db, "plg_acme", "thr_ada")).toBe(true);
    expect(await installRunsInThread(db, "plg_acme", "thr_ben")).toBe(true);
    // Cara does not belong to Acme; a Thread that does not exist.
    expect(await installRunsInThread(db, "plg_acme", "thr_cara")).toBe(false);
    expect(await installRunsInThread(db, "plg_acme", "thr_none")).toBe(false);
    // Ada's personal install runs only in Ada's Threads.
    expect(await installRunsInThread(db, "plg_ada", "thr_ben")).toBe(false);
    // An install that is off runs nowhere.
    expect(await installRunsInThread(db, "plg_off", "thr_ada")).toBe(false);
  });

  it("stops admitting a member's Thread once they leave the workspace", async () => {
    const sqlite = seeded();
    sqlite.exec("DELETE FROM member WHERE userId = 'usr_ben'");
    expect(
      await installRunsInThread(d1Over(sqlite), "plg_acme", "thr_ben"),
    ).toBe(false);
  });
});

describe("the minute sweep's statements", () => {
  const instances = (db: DatabaseSync) => {
    const now = "2026-12-04T00:00:00.000Z";
    db.exec(`
      INSERT INTO plugin_object (plugin_id, object, name, thread_id, created_at, activation) VALUES
        ('plg_acme', 'Room', 'standup', NULL, '${now}', 0),
        ('plg_acme', 'Room', 'thr_ada', 'thr_ada', '${now}', 0),
        ('plg_acme', 'Room', 'thr_gone', 'thr_gone', '${now}', 0),
        ('plg_off', 'Room', 'old', NULL, '${now}', 0),
        ('plg_vanished', 'Room', 'lost', NULL, '${now}', 0);
      UPDATE trusted_plugin SET removed_at = '${now}' WHERE id = 'plg_off';
    `);
  };
  /** Every instance, page by page as the walk reads them, with its action. */
  const walked = (db: DatabaseSync, running: ReadonlySet<string>, page = 2) => {
    const out: Array<string> = [];
    let after = ["", "", ""];
    for (let pages = 0; pages < 10; pages += 1) {
      const rows = db
        .prepare(WALK_PAGE_SQL)
        .all(
          after[0],
          after[1],
          after[2],
          page,
        ) as unknown as ReadonlyArray<SweptRow>;
      for (const row of rows)
        out.push(
          `${row.plugin_id}/${row.name}/${sweepAction(row, running) ?? "-"}`,
        );
      const last = rows.at(-1);
      if (rows.length < page || last === undefined) break;
      after = [last.plugin_id, last.object, last.name];
    }
    return out;
  };

  it("walks every instance a page at a time and destroys those of a removed install, a vanished install, and a deleted Thread", () => {
    const db = seeded();
    instances(db);
    expect(walked(db, new Set(["plg_acme"]))).toEqual([
      "plg_acme/standup/-",
      "plg_acme/thr_ada/-",
      "plg_acme/thr_gone/destroy",
      "plg_off/old/destroy",
      "plg_vanished/lost/destroy",
    ]);
  });

  it("reads an install's instances a page at a time after its cursor, and says what each needs", () => {
    const db = seeded();
    instances(db);
    const page = (after: [string, string], size: number, running: boolean) =>
      (
        db
          .prepare(INSTALL_PAGE_SQL)
          .all(
            "plg_acme",
            after[0],
            after[1],
            size,
          ) as unknown as ReadonlyArray<SweptRow>
      ).map(
        (row) =>
          `${row.name}/${sweepAction(row, new Set(running ? ["plg_acme"] : [])) ?? "-"}`,
      );
    // Off: every open instance is closed (a gone Thread's destroyed), two
    // a page, the next page after the last row of the one before.
    expect(page(["", ""], 2, false)).toEqual([
      "standup/close",
      "thr_ada/close",
    ]);
    expect(page(["Room", "thr_ada"], 2, false)).toEqual(["thr_gone/destroy"]);
    expect(page(["Room", "thr_gone"], 2, false)).toEqual([]);
    db.exec(
      "UPDATE plugin_object SET closed_at = '2026-12-04T00:01:00.000Z' WHERE plugin_id = 'plg_acme'",
    );
    // Closed already: nothing more to do while off.
    expect(page(["", ""], 100, false)).toEqual([
      "standup/-",
      "thr_ada/-",
      "thr_gone/destroy",
    ]);
    // On again: each closed one is reopened.
    expect(page(["", ""], 100, true)).toEqual([
      "standup/reopen",
      "thr_ada/reopen",
      "thr_gone/destroy",
    ]);
    db.exec(
      "UPDATE plugin_object SET closed_at = NULL WHERE plugin_id = 'plg_acme'",
    );
    // Updated: only instances behind the activation are refreshed.
    db.exec("UPDATE trusted_plugin SET activation = 3 WHERE id = 'plg_acme'");
    db.exec(
      "UPDATE plugin_object SET activation = 3 WHERE plugin_id = 'plg_acme' AND name = 'standup'",
    );
    expect(page(["", ""], 100, true)).toEqual([
      "standup/-",
      "thr_ada/refresh",
      "thr_gone/destroy",
    ]);
  });

  it("compares each install with what its instances were brought to, one row an install", () => {
    const db = seeded();
    instances(db);
    db.exec(`INSERT INTO plugin_object_install (plugin_id, activation, running) VALUES
      ('plg_acme', 0, 1), ('plg_off', 0, 1), ('plg_vanished', 0, 1)`);
    const states = () =>
      db
        .prepare(INSTALL_STATE_SQL)
        .all() as unknown as ReadonlyArray<InstallState>;
    const changed = (running: ReadonlySet<string>) =>
      states()
        .filter((state) => installChanged(state, running.has(state.plugin_id)))
        .map(({ plugin_id }) => plugin_id)
        .sort();
    // Running and current: only the removed and the vanished installs.
    expect(changed(new Set(["plg_acme"]))).toEqual(["plg_off", "plg_vanished"]);
    // Off now: acme too.
    expect(changed(new Set())).toEqual(["plg_acme", "plg_off", "plg_vanished"]);
    // Updated: acme, though it runs.
    db.exec("UPDATE trusted_plugin SET activation = 2 WHERE id = 'plg_acme'");
    expect(changed(new Set(["plg_acme"]))).toEqual([
      "plg_acme",
      "plg_off",
      "plg_vanished",
    ]);
    db.exec("UPDATE trusted_plugin SET activation = 0 WHERE id = 'plg_acme'");
    // Its timers waited: changed while it runs, not while it is off.
    db.exec(
      "UPDATE plugin_object_install SET parked_at = '2026-12-05T00:00:00.000Z' WHERE plugin_id = 'plg_acme'",
    );
    expect(changed(new Set(["plg_acme"]))).toContain("plg_acme");
    db.exec(
      "UPDATE plugin_object_install SET running = 0 WHERE plugin_id = 'plg_acme'",
    );
    expect(changed(new Set())).not.toContain("plg_acme");
    db.exec(
      "UPDATE plugin_object_install SET running = 1, parked_at = NULL WHERE plugin_id = 'plg_acme'",
    );
    // A pass under way goes on, though nothing else changed.
    db.exec(
      "UPDATE plugin_object_install SET after_object = 'Room', after_name = 'standup' WHERE plugin_id = 'plg_acme'",
    );
    expect(changed(new Set(["plg_acme"]))).toContain("plg_acme");
    // Tried most recently goes last.
    db.exec(
      "UPDATE plugin_object_install SET tried_at = '2026-12-05T00:00:00.000Z' WHERE plugin_id = 'plg_off'",
    );
    expect(states().at(-1)?.plugin_id).toBe("plg_off");
  });

  it("counts each dropped object's instances for the update review, only of that install", async () => {
    const db = seeded();
    instances(db);
    db.exec(`INSERT INTO plugin_object (plugin_id, object, name, thread_id, created_at, activation)
      VALUES ('plg_acme', 'Board', 'b1', NULL, '2026-12-04T00:00:00.000Z', 0)`);
    const counts = await instanceCounts(d1Over(db), "plg_acme", [
      "Room",
      "Board",
      "Gone",
    ]);
    expect([...counts].sort()).toEqual([
      ["Board", 1],
      ["Room", 3],
    ]);
    expect((await instanceCounts(d1Over(db), "plg_acme", [])).size).toBe(0);
  });

  it("records what a swept install's instances run only when its page is done, and sends one that failed to the back", async () => {
    const db = seeded();
    instances(db);
    db.exec(`INSERT INTO plugin_object_install (plugin_id, activation, running) VALUES
      ('plg_acme', 0, 1), ('plg_off', 0, 1), ('plg_vanished', 0, 1)`);
    // The host: plg_vanished's instance fails to be destroyed.
    const done: Array<string> = [];
    const host = (name: string) => {
      const act = (what: string) => async () => {
        if (name.startsWith("plg_vanished:")) throw new Error("host down");
        done.push(`${what} ${name}`);
      };
      return {
        destroy: act("destroy"),
        close: act("close"),
        refresh: act("refresh"),
        resumeTimers: act("reopen"),
      };
    };
    const sweep = async (at: string) => {
      const work: Array<Promise<unknown>> = [];
      await sweepPluginObjects(
        {
          DB: d1Over(db),
          LOADER: {} as WorkerLoader,
          PLUGIN_OBJECT_HOST: {
            idFromName: (name: string) => name,
            get: host,
          } as never,
        },
        new Date(at),
        (promise) => work.push(promise),
      );
      await Promise.all(work);
    };
    const bookkeeping = () =>
      db
        .prepare(
          "SELECT plugin_id, activation, running, tried_at FROM plugin_object_install ORDER BY plugin_id",
        )
        .all();
    const left = () =>
      db
        .prepare(
          "SELECT plugin_id || '/' || name AS id, closed_at IS NOT NULL AS closed FROM plugin_object ORDER BY plugin_id, name",
        )
        .all();

    await sweep("2026-12-05T00:00:00.000Z");
    // The removed install's instance is gone, and with it its row; the
    // vanished install failed, so it went to the back, nothing recorded;
    // acme had not changed, and the walk took its deleted Thread's room.
    expect(bookkeeping()).toEqual([
      { plugin_id: "plg_acme", activation: 0, running: 1, tried_at: null },
      {
        plugin_id: "plg_vanished",
        activation: 0,
        running: 1,
        tried_at: "2026-12-05T00:00:00.000Z",
      },
    ]);
    expect(left()).toEqual([
      { id: "plg_acme/standup", closed: 0 },
      { id: "plg_acme/thr_ada", closed: 0 },
      { id: "plg_vanished/lost", closed: 0 },
    ]);
    expect(done.sort()).toEqual([
      "destroy plg_acme:Room:thr_gone",
      "destroy plg_off:Room:old",
    ]);

    // Acme is turned off: it changed, comes first (never tried), its page
    // closes both instances and is done, so it records running 0.
    db.exec("UPDATE trusted_plugin SET enabled = 0 WHERE id = 'plg_acme'");
    done.length = 0;
    await sweep("2026-12-05T00:01:00.000Z");
    expect(done.sort()).toEqual([
      "close plg_acme:Room:standup",
      "close plg_acme:Room:thr_ada",
    ]);
    expect(bookkeeping()).toEqual([
      {
        plugin_id: "plg_acme",
        activation: 0,
        running: 0,
        tried_at: "2026-12-05T00:01:00.000Z",
      },
      {
        plugin_id: "plg_vanished",
        activation: 0,
        running: 1,
        tried_at: "2026-12-05T00:01:00.000Z",
      },
    ]);
    // Recorded: off and closed is no change, so the next minute reads no
    // page of acme's.
    done.length = 0;
    await sweep("2026-12-05T00:02:00.000Z");
    expect(done).toEqual([]);
  });

  /** Runs one minute's sweep over `db` with a fake host namespace. */
  const sweepWith = async (
    db: DatabaseSync,
    at: string,
    host: (name: string) => Record<string, () => Promise<void>>,
  ) => {
    const work: Array<Promise<unknown>> = [];
    await sweepPluginObjects(
      {
        DB: d1Over(db),
        LOADER: {} as WorkerLoader,
        PLUGIN_OBJECT_HOST: {
          idFromName: (name: string) => name,
          get: host,
        } as never,
      },
      new Date(at),
      (promise) => work.push(promise),
    );
    await Promise.all(work);
  };

  it("refreshes every instance of an install with thousands, though the first hundred keep failing", async () => {
    const db = seeded();
    const now = "2026-12-04T00:00:00.000Z";
    const names = Array.from(
      { length: 250 },
      (_, index) => `r${String(index).padStart(3, "0")}`,
    );
    for (const name of names)
      db.exec(`INSERT INTO plugin_object (plugin_id, object, name, thread_id, created_at, activation)
        VALUES ('plg_acme', 'Room', '${name}', NULL, '${now}', 0)`);
    db.exec(`INSERT INTO plugin_object_install (plugin_id, activation, running)
      VALUES ('plg_acme', 0, 1)`);
    // An update: every instance is behind the install's activation.
    db.exec("UPDATE trusted_plugin SET activation = 1 WHERE id = 'plg_acme'");
    const refreshed = new Set<string>();
    const host = (id: string) => {
      const name = id.split(":").at(-1) ?? "";
      const act = async () => {
        if (name < "r100") throw new Error("host down");
        refreshed.add(name);
      };
      return { destroy: act, close: act, refresh: act, resumeTimers: act };
    };
    for (const minute of ["00:01", "00:02", "00:03"])
      await sweepWith(db, `2026-12-05T${minute}:00.000Z`, host);
    expect([...refreshed].sort()).toEqual(names.slice(100));
    // A pass with failures records nothing: the install is swept again.
    expect(
      db
        .prepare(
          "SELECT activation FROM plugin_object_install WHERE plugin_id = 'plg_acme'",
        )
        .get(),
    ).toEqual({ activation: 0 });
  });

  it("wakes the timers of an install that waited, turned off and on with no change the sweep saw", async () => {
    const db = seeded();
    instances(db);
    db.exec(`INSERT INTO plugin_object_install (plugin_id, activation, running)
      VALUES ('plg_acme', 0, 1)`);
    // A host's timers waited while acme was off: it noted the park.
    db.exec(
      "UPDATE plugin_object_install SET parked_at = '2026-12-05T00:00:30.000Z' WHERE plugin_id = 'plg_acme'",
    );
    const woken: Array<string> = [];
    const host = (id: string) => {
      const act = (what: string) => async () => {
        woken.push(`${what} ${id}`);
      };
      return {
        destroy: act("destroy"),
        close: act("close"),
        refresh: act("refresh"),
        resumeTimers: act("wake"),
      };
    };
    const parkedAt = () =>
      (
        db
          .prepare(
            "SELECT parked_at FROM plugin_object_install WHERE plugin_id = 'plg_acme'",
          )
          .get() as { parked_at: string | null }
      ).parked_at;
    await sweepWith(db, "2026-12-05T00:01:00.000Z", host);
    expect(woken.filter((line) => line.startsWith("wake")).sort()).toEqual([
      "wake plg_acme:Room:standup",
      "wake plg_acme:Room:thr_ada",
    ]);
    expect(parkedAt()).toBeNull();
    // Nothing waits: the next minute wakes nobody.
    woken.length = 0;
    await sweepWith(db, "2026-12-05T00:02:00.000Z", host);
    expect(woken).toEqual([]);
    // A park noted while the wake ran stays for the next minute.
    const parkDuring = (id: string) => ({
      ...host(id),
      resumeTimers: async () => {
        db.exec(
          "UPDATE plugin_object_install SET parked_at = '2026-12-05T00:03:30.000Z' WHERE plugin_id = 'plg_acme'",
        );
      },
    });
    db.exec(
      "UPDATE plugin_object_install SET parked_at = '2026-12-05T00:02:30.000Z' WHERE plugin_id = 'plg_acme'",
    );
    await sweepWith(db, "2026-12-05T00:03:00.000Z", parkDuring);
    expect(parkedAt()).toBe("2026-12-05T00:03:30.000Z");
  });

  it("writes nothing to D1 on a deployment with no object installs, over three sweeps", async () => {
    // The architecture verdict on #3191: the idle sweep runs every minute on
    // every deployment, so it must not write when nothing moved.
    const db = seeded();
    const base = d1Over(db);
    const writes: Array<string> = [];
    const counted = {
      prepare: (query: string) => {
        const statement = base.prepare(query);
        const wrap = (bound: ReturnType<typeof base.prepare>) =>
          new Proxy(bound, {
            get: (target, key) =>
              key === "run"
                ? async () => {
                    writes.push(query);
                    return target.run();
                  }
                : key === "bind"
                  ? (...values: Array<unknown>) =>
                      wrap(target.bind(...values) as typeof bound)
                  : Reflect.get(target, key),
          });
        return wrap(statement);
      },
      batch: async (statements: ReadonlyArray<unknown>) => {
        writes.push(`batch of ${statements.length}`);
        return base.batch(statements as never);
      },
    } as unknown as D1Database;
    for (const minute of ["00", "01", "02"]) {
      const work: Array<Promise<unknown>> = [];
      await sweepPluginObjects(
        {
          DB: counted,
          LOADER: {} as WorkerLoader,
          PLUGIN_OBJECT_HOST: {
            idFromName: (name: string) => name,
            get: () => ({}),
          } as never,
        },
        new Date(`2026-12-05T00:${minute}:00.000Z`),
        (promise) => work.push(promise),
      );
      await Promise.all(work);
    }
    expect(writes).toEqual([]);
  });

  it("reads and writes nothing where objects do not run: no loader, no host, or switched off", async () => {
    // Build-order condition 1: the sweep returns before any statement.
    const touched: Array<string> = [];
    const db = {
      prepare: (query: string) => {
        touched.push(query);
        return d1Over(seeded()).prepare(query);
      },
    } as unknown as D1Database;
    const host = {
      idFromName: (name: string) => name,
      get: () => ({}),
    } as never;
    for (const bindings of [
      { DB: db, PLUGIN_OBJECT_HOST: host },
      { DB: db, LOADER: {} as WorkerLoader },
      {
        DB: db,
        LOADER: {} as WorkerLoader,
        PLUGIN_OBJECT_HOST: host,
        DX_PLUGIN_OBJECTS: "off",
      },
      {
        DB: db,
        LOADER: {} as WorkerLoader,
        PLUGIN_OBJECT_HOST: host,
        DX_PLATFORM: "openorange",
      },
    ]) {
      const work: Array<Promise<unknown>> = [];
      await sweepPluginObjects(bindings as never, new Date(), (promise) =>
        work.push(promise),
      );
      expect(work).toEqual([]);
    }
    expect(touched).toEqual([]);
  });
});
