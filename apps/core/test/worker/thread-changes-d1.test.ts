import { env } from "cloudflare:test";
import { ProjectRepository, type ThreadId, ThreadRepository } from "@dx/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { authorizeCommandWithChangesLease } from "../../src/execution/activation.js";
import type { Bindings } from "../../src/http/types.js";
import {
  makeThreadChangesRepository,
  sweepExpiredMutationLeases,
} from "../../src/thread-changes/repository-d1.js";
import {
  countD1Calls,
  type D1Call,
  summarizeD1Calls,
} from "./d1-call-counter.js";
import { project, thread } from "./fixtures.js";
import { growingTableScans } from "./query-plans.js";
import { runRepositories } from "./runtime.js";

/**
 * D1 statements Changes costs an agent, in workerd with real D1: a
 * write-capable sandbox call's start (its preflight takes the mutation lease
 * in the same batch) and settle, a change the Orb reports, and a capture.
 * On the larger production installation these were 41.7% of all D1 queries
 * in November 2026: every batch re-read the immutable source row, deleted
 * expired leases, and ran an INSERT OR IGNORE before its UPDATE.
 *
 * Ways the cheaper batches could fail:
 *  1. A count rises again (each operation's statements are pinned below).
 *  2. A statement scans a table that grows with use.
 *  3. A Thread that is not active gets a lease or a state row written.
 *  4. An expired lease counts as a running mutation.
 *  5. A scratch Thread's source is kept, so a project rename never shows.
 *
 * DX_RECORD_D1_CALLS=<name> writes the counts to
 * artifacts/thread-changes-d1/<name>.json.
 */

declare const __DX_RECORD_D1_CALLS__: string;

const owner = "changes-d1-owner";
const projectId = "prj_00000000-0000-4000-8000-000000000c01";
const scratchProjectId = "prj_00000000-0000-4000-8000-000000000c02";
const now = "2026-12-02T00:00:00.000Z";
const id = (n: number) =>
  `thr_00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as ThreadId;

/** Statements each operation may send, at most: lower them, never raise. */
const STATEMENTS = {
  "command start, first in the isolate": 6,
  "command settle, first in the isolate": 2,
  "command start, later": 5,
  "command settle, later": 2,
  "change report with capture hold": 4,
  capture: 4,
};

const seed = async () => {
  await env.DB.prepare(
    'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
  )
    .bind(owner, owner, `${owner}@example.test`)
    .run();
  await runRepositories(
    Effect.gen(function* () {
      const projects = yield* ProjectRepository;
      yield* projects.insert(project(projectId, owner as never, "Changes"));
      yield* projects.insert(
        project(scratchProjectId, owner as never, "Scratch"),
      );
      const threads = yield* ThreadRepository;
      for (const n of [1, 2, 3])
        yield* threads.insert(
          thread(id(n), projectId as never, owner as never),
        );
      yield* threads.insert(
        thread(id(4), scratchProjectId as never, owner as never),
      );
    }),
  );
  for (const n of [1, 2, 3])
    await env.DB.prepare(`
      INSERT INTO thread_source_snapshot (
        thread_id, project_id, binding_revision, provider,
        repository_full_name, clone_url, default_branch, initial_ref,
        initial_commit_sha, created_at
      ) VALUES (?, ?, 1, 'github', 'owner/repository',
        'https://github.com/owner/repository.git', 'main',
        'refs/heads/main', ?, ?)
    `)
      .bind(id(n), projectId, "a".repeat(40), now)
      .run();
};

const measured: Record<string, ReturnType<typeof summarizeD1Calls>> = {};
const statements: string[] = [];
const counter = countD1Calls(env.DB);
const bindings: Bindings = { DB: counter.db };

const count = async <A>(
  name: keyof typeof STATEMENTS,
  run: () => Promise<A>,
) => {
  counter.reset();
  const result = await run();
  const calls: ReadonlyArray<D1Call> = [...counter.calls];
  statements.push(...calls.flatMap((call) => call.source));
  measured[name] = {
    ...summarizeD1Calls(calls),
    rowsRead: calls.reduce((sum, call) => sum + (call.rowsRead ?? 0), 0),
  } as ReturnType<typeof summarizeD1Calls>;
  return result;
};

const command = (threadId: ThreadId) =>
  authorizeCommandWithChangesLease(counter.db, threadId)("exec");

describe("Changes D1 statements in workerd with real D1", () => {
  it("costs what is pinned per operation, scans no growing table, and keeps its guarantees", async () => {
    await seed();
    const repository = makeThreadChangesRepository(counter.db);

    const first = await count("command start, first in the isolate", () =>
      command(id(1)),
    );
    if (first === undefined || first === null)
      throw new Error("Expected a lease");
    expect(first.began.source?.repositoryName).toBe("owner/repository");
    const settled = await count("command settle, first in the isolate", () =>
      first.releaseAndRead(),
    );
    expect(settled.source?.repositoryName).toBe("owner/repository");
    expect(settled.state?.activeMutations).toBe(0);

    const later = await count("command start, later", () => command(id(1)));
    if (later === undefined || later === null)
      throw new Error("Expected a lease");
    expect(later.generation).toBe(first.generation + 1);
    await count("command settle, later", () => later.releaseAndRead());

    const marked = await count("change report with capture hold", () =>
      repository.markDirty(id(2), undefined, { holdCaptureMs: 60_000 }),
    );
    expect(marked.capture?.source?.repositoryName).toBe("owner/repository");
    await marked.capture?.release();
    const capture = await count("capture", () =>
      repository.acquireCapture(id(3), 60_000),
    );
    expect(capture?.source?.repositoryName).toBe("owner/repository");

    if (__DX_RECORD_D1_CALLS__ !== "")
      await expect(
        `${JSON.stringify(measured, null, 2)}\n`,
      ).toMatchFileSnapshot(
        `../../../../artifacts/thread-changes-d1/${__DX_RECORD_D1_CALLS__}.json`,
      );
    for (const [name, most] of Object.entries(STATEMENTS))
      expect(
        measured[name]?.statements,
        `${name}: lower STATEMENTS when it falls`,
      ).toBeLessThanOrEqual(most);
    expect(await growingTableScans(env.DB, statements)).toEqual([]);

    // An expired lease never counts as running, and the cron removes it.
    await env.DB.prepare(
      `INSERT INTO thread_changes_mutation_lease
         (thread_id, lease_token, generation, expires_at, created_at)
       VALUES (?, 'expired-lease', 1, ?, ?)`,
    )
      .bind(id(1), Date.now() - 1_000, now)
      .run();
    expect((await repository.read(id(1)))?.activeMutations).toBe(0);
    expect(await sweepExpiredMutationLeases(env.DB, Date.now())).toBe(1);

    // A Thread that is not active gets no lease and no state row.
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
    )
      .bind(id(3))
      .run();
    const generation = (await repository.read(id(3)))?.mutationGeneration;
    await expect(command(id(3))).rejects.toThrow();
    expect((await repository.read(id(3)))?.mutationGeneration).toBe(generation);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM thread_changes_mutation_lease WHERE thread_id = ?",
      )
        .bind(id(3))
        .first("n"),
    ).toBe(0);

    // A scratch Thread's source follows its project's name.
    expect((await repository.source(id(4)))?.repositoryName).toBe("Scratch");
    await env.DB.prepare("UPDATE projects SET name = 'Renamed' WHERE id = ?")
      .bind(scratchProjectId)
      .run();
    expect((await repository.source(id(4)))?.repositoryName).toBe("Renamed");
    expect(bindings.DB).toBe(counter.db);
  });
});
