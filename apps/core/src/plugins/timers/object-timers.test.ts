import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServiceInstall } from "../services/installs.js";

// The Release gate's check that an install's timers survive turning it off
// and on (wiki/plugin-objects-design.md, "Timers without an object"), on a
// real SQLite standing in for the Durable Object's. Ways this could fail:
// an alarm of an off install firing the timer, or deleting it; the alarm
// not set again while the install is off, so the timer never fires after it
// is turned on; a timer fired twice on one alarm; a failing timer deleted;
// a timer given up on deleted instead of kept as failed.

const running = vi.hoisted(() => ({
  install: undefined as ServiceInstall | undefined,
}));
vi.mock("../services/installs.js", () => ({
  loadRunningInstall: async () => running.install,
  loadInstallState: async () => undefined,
  actingUserOf: () => "usr_owner",
}));
const audits = vi.hoisted(() => [] as Array<unknown>);
vi.mock("../audit/audit.js", () => ({
  insertPluginAudit: async (_db: unknown, row: unknown) => {
    audits.push(row);
  },
}));

const { InstallTimers } = await import("./object-timers.js");

const MINUTE = 60_000;
const start = 1_800_000_000_000;

/** A Durable Object's state: its SQLite, its key-value pairs, its alarm. */
const objectState = () => {
  const db = new DatabaseSync(":memory:");
  const values = new Map<string, unknown>();
  const state = {
    alarm: undefined as number | undefined,
    storage: {
      sql: {
        exec(query: string, ...binds: Array<unknown>) {
          const statement = db.prepare(query);
          const args = binds.map((value) => value ?? null) as Array<
            string | number | null
          >;
          if (/^\s*select/i.test(query)) {
            const rows = statement.all(...args);
            return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 };
          }
          const { changes } = statement.run(...args);
          return {
            toArray: () => [],
            one: () => undefined,
            rowsWritten: Number(changes),
          };
        },
      },
      put: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      get: async (key: string) => values.get(key),
      deleteAll: async () => {
        values.clear();
        db.exec("DROP TABLE IF EXISTS install_timer");
      },
      setAlarm: async (at: number) => {
        state.alarm = at;
      },
      deleteAlarm: async () => {
        state.alarm = undefined;
      },
    },
  };
  return state;
};

const install = {
  pluginId: "plg_oncall",
  name: "on-call",
  code: { permissions: { hooks: ["timer.fired"] } },
} as unknown as ServiceInstall;

describe("an install's timers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
    running.install = undefined;
    audits.length = 0;
    parked.length = 0;
  });
  afterEach(() => vi.useRealTimers());

  /** D1, as far as the timers write it: the parked mark. */
  const parked: Array<ReadonlyArray<unknown>> = [];
  const db = {
    prepare: (query: string) => ({
      bind: (...values: Array<unknown>) => ({
        run: async () => {
          if (query.includes("parked_at")) parked.push(values);
          return { meta: { changes: 1 } };
        },
      }),
    }),
  } as unknown as D1Database;

  const timersWith = (
    run: (fired: {
      timer: string;
      attempt: number;
      late: boolean;
    }) => Promise<string | undefined>,
    guards = "",
  ) => {
    const state = objectState();
    const timers = new InstallTimers(state as never, {
      db,
      guards: { DX_PLUGIN_GUARDS: guards },
      run: (_install, fired) => run(fired),
    });
    return { state, timers };
  };

  it("keeps a timer through off and on, and fires it once, late, after the install runs again", async () => {
    const fired: Array<{ timer: string; attempt: number; late: boolean }> = [];
    const { state, timers } = timersWith(async (timer) => {
      fired.push(timer);
      return undefined;
    });
    await timers.set(
      install.pluginId,
      { timer: "handoff", at: start + 10 * MINUTE, dataJson: '{"week":49}' },
      { perInstall: 256, failedKept: 64 },
    );
    expect(state.alarm).toBe(start + 10 * MINUTE);

    // Turned off: the alarm comes, runs nothing, keeps the timer, and looks
    // again within the hour.
    vi.setSystemTime(start + 10 * MINUTE);
    await timers.alarm();
    expect(fired).toEqual([]);
    expect(state.alarm).toBe(start + 70 * MINUTE);
    // Noted as parked, so the minute sweep wakes it once the install runs.
    expect(parked).toEqual([
      [new Date(start + 10 * MINUTE).toISOString(), install.pluginId],
    ]);
    // What the sweep's closeListeners reads: the object keeps its storage.
    expect(timers.hasTimers()).toBe(true);

    // Turned on again: the next alarm fires it once, late, and it is gone.
    running.install = install;
    expect((await timers.list(undefined)).timers).toMatchObject([
      { timer: "handoff", state: "pending", data: { week: 49 } },
    ]);
    vi.setSystemTime(start + 70 * MINUTE);
    await timers.alarm();
    expect(fired).toEqual([
      expect.objectContaining({ timer: "handoff", attempt: 1, late: true }),
    ]);
    expect((await timers.list(undefined)).timers).toEqual([]);
    expect(state.alarm).toBeUndefined();
  });

  it("holds a timer, as for an install that does not run, after an update drops timer.fired", async () => {
    const fired: Array<unknown> = [];
    const { timers } = timersWith(async (timer) => {
      fired.push(timer);
      return undefined;
    });
    await timers.set(
      install.pluginId,
      { timer: "handoff", at: start, dataJson: "null" },
      { perInstall: 256, failedKept: 64 },
    );
    running.install = {
      ...install,
      code: { permissions: { hooks: [] } },
    } as unknown as ServiceInstall;
    await timers.alarm();
    expect(fired).toEqual([]);
    expect((await timers.list("pending")).timers).toMatchObject([
      { timer: "handoff", attempts: 0 },
    ]);
    expect(parked).toEqual([[new Date(start).toISOString(), install.pluginId]]);
  });

  it("empties on close only an object holding no timer and no objects' usage", async () => {
    const { state, timers } = timersWith(async () => undefined);
    await timers.set(
      install.pluginId,
      { timer: "a", at: start + MINUTE, dataJson: "1" },
      { perInstall: 256, failedKept: 64 },
    );
    expect(await timers.emptyIfNoTimers()).toBe(false);
    await timers.cancel("a");
    await state.storage.put("objects:usage", { bytes: { Room: 4096 } });
    expect(await timers.emptyIfNoTimers()).toBe(false);
    expect(await state.storage.get("objects:usage")).toEqual({
      bytes: { Room: 4096 },
    });
    // A key left from before listeners, with no timer and no usage, goes.
    const old = timersWith(async () => undefined);
    await old.state.storage.put("jobs:next", 1);
    expect(await old.timers.emptyIfNoTimers()).toBe(true);
    expect(await old.state.storage.get("jobs:next")).toBeUndefined();
  });

  it("tries a failing timer again, then keeps it as failed with its error and an audit row", async () => {
    running.install = install;
    const { timers } = timersWith(
      async () => "503 from pager",
      '{ "timers.giveUpMinutes": 2 }',
    );
    await timers.set(
      install.pluginId,
      { timer: "escalate", at: start, dataJson: "null" },
      { perInstall: 256, failedKept: 64 },
    );
    await timers.alarm();
    expect((await timers.list("pending")).timers).toMatchObject([
      { timer: "escalate", attempts: 1, lastError: "503 from pager" },
    ]);
    vi.setSystemTime(start + MINUTE);
    await timers.alarm();
    vi.setSystemTime(start + 3 * MINUTE);
    await timers.alarm();
    expect((await timers.list("failed")).timers).toMatchObject([
      {
        timer: "escalate",
        state: "failed",
        attempts: 3,
        lastError: "503 from pager",
        failedAt: start + 3 * MINUTE,
      },
    ]);
    expect(audits).toMatchObject([{ action: "timer.fire", outcome: "failed" }]);
  });

  it("refuses a new timer when the failed list is full, without dropping a failed one", async () => {
    running.install = install;
    const { timers } = timersWith(
      async () => "down",
      '{ "timers.giveUpMinutes": 1 }',
    );
    const guards = { perInstall: 256, failedKept: 1 };
    await timers.set(
      install.pluginId,
      { timer: "a", at: start, dataJson: "1" },
      guards,
    );
    await timers.alarm();
    vi.setSystemTime(start + 2 * MINUTE);
    await timers.alarm();
    expect((await timers.list("failed")).timers).toHaveLength(1);
    expect(
      await timers.set(
        install.pluginId,
        { timer: "b", at: start, dataJson: "1" },
        guards,
      ),
    ).toEqual({ ok: false, guard: "timers.failedKept" });
    expect((await timers.list("failed")).timers).toMatchObject([
      { timer: "a" },
    ]);
    expect(await timers.cancel("a")).toEqual({ cancelled: true });
    expect(
      await timers.set(
        install.pluginId,
        { timer: "b", at: start, dataJson: "1" },
        guards,
      ),
    ).toMatchObject({ ok: true });
  });
});
