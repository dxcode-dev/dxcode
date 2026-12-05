import { describe, expect, it } from "vitest";
import {
  admitCaller,
  admitScreenOperation,
  type CallerFacts,
  type DeclaredAccess,
  type PersonEntry,
  socketEntryFrom,
} from "./admission.js";

// The Release gate's check of who may enter an instance when a person
// causes the entry (wiki/plugin-objects-design.md, "Who may enter an
// instance"): every access value, an instance that exists or would be
// created, and View-only access, for a screen's call and a socket. Ways it
// could fail are listed in admission.ts.

const declared = (access: DeclaredAccess["access"]): DeclaredAccess => ({
  access,
  methods: [
    { name: "read", web: true, writes: false },
    { name: "kick", web: true, writes: true },
    { name: "sweep" },
  ],
});

const facts = (over: Partial<CallerFacts> = {}): CallerFacts => ({
  userId: "usr_ben",
  runsForViewer: true,
  runsInNamedThread: true,
  exists: true,
  ...over,
});

const read: PersonEntry = { kind: "call", method: "read" };
const kick: PersonEntry = { kind: "call", method: "kick" };
const socket: PersonEntry = { kind: "socket" };

/** The refusal code, or `ok` with what the admission says. */
const answer = (
  access: DeclaredAccess["access"],
  over: Partial<CallerFacts>,
  entry: PersonEntry,
  name = "thr_42",
) => {
  const admitted = admitCaller(
    declared(access),
    facts(over),
    "Room",
    name,
    entry,
  );
  return admitted.ok
    ? {
        ok: true,
        creates: admitted.admission.creates,
        thread: admitted.admission.thread,
      }
    : admitted.refused;
};

describe("a person entering a `server` object", () => {
  it("is refused not_granted, by call or socket, whatever their access", () => {
    for (const entry of [read, kick, socket])
      for (const exists of [true, false])
        expect(answer("server", { exists }, entry)).toBe("not_granted");
  });
});

describe("a person entering an `install` object", () => {
  it("reaches one that exists when the install runs for them", () => {
    expect(answer("install", {}, read, "inc_9")).toEqual({
      ok: true,
      creates: false,
      thread: null,
    });
    expect(answer("install", {}, socket, "inc_9")).toMatchObject({
      ok: true,
    });
  });

  it("creates none: a missing one is not_found, by call or socket", () => {
    // A member's devtools asking for Incident "x1" to "x10000".
    for (const entry of [read, kick, socket])
      expect(answer("install", { exists: false }, entry, "x1")).toBe(
        "not_found",
      );
  });

  it("is not_found to someone the install does not run for, even in a Thread they can open", () => {
    // Cara, with View on Ada's shared Thread, asks for Ada's personal Inbox.
    expect(
      answer(
        "install",
        { runsForViewer: false, route: { id: "thr_shared", access: "view" } },
        read,
        "main",
      ),
    ).toBe("not_found");
    expect(
      answer(
        "install",
        {
          runsForViewer: false,
          route: { id: "thr_shared", access: "contribute" },
        },
        socket,
        "main",
      ),
    ).toBe("not_found");
  });

  it("in a Thread they only view: reads, but neither writes nor holds a socket", () => {
    const route = { id: "thr_42", access: "view" } as const;
    expect(answer("install", { route }, read, "inc_9")).toEqual({
      ok: true,
      creates: false,
      thread: { id: "thr_42", readOnly: true },
    });
    expect(answer("install", { route }, kick, "inc_9")).toBe("read_only");
    expect(answer("install", { route }, socket, "inc_9")).toBe("read_only");
  });
});

describe("a person entering a `thread` object", () => {
  /** A panel in thr_42, opened with this access. */
  const panel = (access: "owner" | "contribute" | "view" = "contribute") => ({
    route: { id: "thr_42", access },
  });

  it("from a panel in its Thread, creates it where the install runs", () => {
    expect(answer("thread", { ...panel(), exists: false }, kick)).toEqual({
      ok: true,
      creates: true,
      thread: { id: "thr_42", readOnly: false },
    });
    expect(
      answer("thread", { ...panel("owner"), exists: false }, socket),
    ).toMatchObject({ ok: true, creates: true });
  });

  it("is thread_not_found from a page, or from another Thread's panel", () => {
    // Priya's screen asks for Room "thr_99" without opening thr_99.
    for (const exists of [true, false])
      for (const entry of [read, kick, socket]) {
        expect(answer("thread", { exists }, entry, "thr_99")).toBe(
          "thread_not_found",
        );
        expect(answer("thread", { ...panel(), exists }, entry, "thr_99")).toBe(
          "thread_not_found",
        );
      }
  });

  it("is thread_not_found where the install does not run, existing or not", () => {
    for (const exists of [true, false])
      for (const entry of [read, socket])
        expect(
          answer(
            "thread",
            { ...panel(), exists, runsInNamedThread: false },
            entry,
          ),
        ).toBe("thread_not_found");
  });

  it("does not need the install to run for the viewer, only in the Thread", () => {
    // Ben contributes to Ada's Thread, which runs Ada's personal install.
    expect(
      answer("thread", { ...panel(), runsForViewer: false }, kick),
    ).toMatchObject({ ok: true });
  });

  it("View only: reads and creates by reading, but neither writes nor holds a socket", () => {
    for (const exists of [true, false]) {
      expect(answer("thread", { ...panel("view"), exists }, read)).toEqual({
        ok: true,
        creates: !exists,
        thread: { id: "thr_42", readOnly: true },
      });
      expect(answer("thread", { ...panel("view"), exists }, kick)).toBe(
        "read_only",
      );
      expect(answer("thread", { ...panel("view"), exists }, socket)).toBe(
        "read_only",
      );
    }
  });
});

describe("what any person's entry needs", () => {
  it("calls only a method marked web: true, refused not_granted otherwise", () => {
    for (const access of ["thread", "install"] as const) {
      expect(answer(access, {}, { kind: "call", method: "sweep" })).toBe(
        "not_granted",
      );
      expect(answer(access, {}, { kind: "call", method: "nope" })).toBe(
        "not_granted",
      );
    }
  });

  it("opens the route's Thread first, before saying anything of the object", () => {
    for (const access of ["thread", "install", "server"] as const)
      expect(
        answer(access, { route: { id: "thr_42", access: undefined } }, read),
      ).toBe("thread_not_found");
  });

  it("answers a socket and a call alike for the same viewer and instance", () => {
    const cases: ReadonlyArray<
      [DeclaredAccess["access"], Partial<CallerFacts>, string]
    > = [
      ["server", {}, "thr_42"],
      ["install", { exists: false }, "x1"],
      ["install", { runsForViewer: false }, "main"],
      ["thread", {}, "thr_42"],
      ["thread", { route: { id: "thr_42", access: "view" } }, "thr_42"],
      [
        "thread",
        {
          route: { id: "thr_42", access: "contribute" },
          runsInNamedThread: false,
        },
        "thr_42",
      ],
      ["thread", { route: { id: "thr_7", access: "contribute" } }, "thr_42"],
      ["thread", { route: { id: "thr_42", access: "contribute" } }, "thr_42"],
    ];
    for (const [access, over, name] of cases)
      expect(answer(access, over, socket, name)).toEqual(
        answer(access, over, kick, name),
      );
  });
});

describe("a screen's other operations, once its install is found", () => {
  // Ways it could fail: a person a Thread is shared with reaches the
  // owner's personal install's exports or views through the Thread form;
  // a View-only viewer runs a plugin function, which may write; an install
  // that does run for the viewer is refused; objects.call is decided here
  // instead of per object.
  const code = (
    operation: Parameters<typeof admitScreenOperation>[1],
    viewer: Parameters<typeof admitScreenOperation>[0],
  ) => {
    const admitted = admitScreenOperation(viewer, operation);
    return admitted.ok ? "ok" : admitted.refused;
  };
  const panel = (access: "owner" | "contribute" | "view") => ({
    id: "thr_42",
    access,
  });

  it("answers not_found for an install that does not run for the viewer, in the Thread form", () => {
    // Cara, given the Thread, asks for Ada's personal install's exports.
    for (const access of ["view", "contribute"] as const) {
      expect(
        code("exports.call", { runsForViewer: false, route: panel(access) }),
      ).toBe("not_found");
      expect(
        code("views.get", { runsForViewer: false, route: panel(access) }),
      ).toBe("not_found");
    }
  });

  it("lets a viewer the install runs for read its views, and run its functions unless they only view the Thread", () => {
    expect(code("views.get", { runsForViewer: true })).toBe("ok");
    expect(code("exports.call", { runsForViewer: true })).toBe("ok");
    expect(
      code("exports.call", { runsForViewer: true, route: panel("contribute") }),
    ).toBe("ok");
    expect(
      code("views.get", { runsForViewer: true, route: panel("view") }),
    ).toBe("ok");
    expect(
      code("exports.call", { runsForViewer: true, route: panel("view") }),
    ).toBe("read_only");
  });

  it("leaves objects.call to admitCaller, per object", () => {
    for (const runsForViewer of [true, false])
      expect(
        code("objects.call", { runsForViewer, route: panel("view") }),
      ).toBe("ok");
  });
});

describe("a socket entry as the host reads it from its header", () => {
  // Ways it could fail: a malformed header taken as an entry; a field of
  // the wrong type passed to the host; a field the route did not write
  // carried through to the class.
  const entry = {
    installId: "plg_1",
    integrity: "a".repeat(64),
    activation: 3,
    object: "Room",
    name: "thr_42",
    createdAt: "2026-12-05T00:00:00.000Z",
    caller: { ref: "usr_ben", name: "Ben", handle: "ben" },
    thread: "thr_42",
  };
  const header = (value: unknown) => encodeURIComponent(JSON.stringify(value));

  it("reads what the socket route wrote, and only that", () => {
    expect(socketEntryFrom(header(entry))).toEqual(entry);
    expect(
      socketEntryFrom(
        header({
          ...entry,
          thread: null,
          caller: { ref: "usr_ben", name: "Ben", role: "admin" },
          extra: true,
        }),
      ),
    ).toEqual({
      ...entry,
      thread: null,
      caller: { ref: "usr_ben", name: "Ben" },
    });
  });

  it("answers undefined for anything malformed", () => {
    for (const bad of [
      "%E0%A4%A",
      encodeURIComponent("{not json"),
      header(null),
      header([entry]),
      header({ ...entry, activation: -1 }),
      header({ ...entry, activation: 1.5 }),
      header({ ...entry, activation: "3" }),
      header({ ...entry, installId: 7 }),
      header({ ...entry, thread: 42 }),
      header({ ...entry, caller: null }),
      header({ ...entry, caller: { ref: "usr_ben" } }),
      header({ ...entry, caller: { ref: "usr_ben", name: "Ben", handle: 1 } }),
      header({ ...entry, createdAt: undefined }),
    ])
      expect(socketEntryFrom(bad), bad).toBeUndefined();
  });
});
