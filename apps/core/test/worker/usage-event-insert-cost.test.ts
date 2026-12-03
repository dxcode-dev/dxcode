import { env } from "cloudflare:test";
import { ModelUsageEventInput, UsageRepository } from "@dx/domain";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { UsageRepositoryD1 } from "../../src/settings/usage/repository-d1.js";
import { type D1Call, countD1Calls } from "./d1-call-counter.js";

/**
 * What one model event costs to store, through the real record path
 * (`UsageRepositoryD1.record`, `INSERT OR IGNORE INTO usage_event`).
 *
 * The insert ran 366,279 times in 30 days on the larger production
 * installation, at 2.2 ms each, because every row is written to the table,
 * each of its indexes, and the rollups its triggers upsert. Migration 0263
 * drops the two workspace indexes no statement reads: by member
 * (usage_event_workspace_user_time_idx) and by Project
 * (usage_event_workspace_project_time_idx). Ways this could fail:
 *  1. The indexes are still there after migrating.
 *  2. The audit inspection's index by Thread is gone with them.
 *  3. The insert writes as many rows as before.
 *  4. The insert takes more statements than one.
 *
 * The test puts the two indexes back to measure the insert as it was, then
 * drops them and measures again, three rounds of 100 inserts each.
 * DX_RECORD_D1_CALLS=<name> (with -u) writes statements, rows written, and
 * time per insert to artifacts/usage-event-insert/<name>.json.
 */

declare const __DX_RECORD_D1_CALLS__: string;

const INSERTS = 100;
const ROUNDS = 3;
const owner = "insert-cost-owner";
const workspaceId = "insert-cost-workspace";
const projectId = "prj_00000000-0000-4000-8000-00000000c001";
const threadId = "thr_00000000-0000-4000-8000-00000000c001";
const dropped = {
  usage_event_workspace_user_time_idx:
    "CREATE INDEX usage_event_workspace_user_time_idx ON usage_event (workspace_id, owner_user_id, occurred_at DESC, id DESC)",
  usage_event_workspace_project_time_idx:
    "CREATE INDEX usage_event_workspace_project_time_idx ON usage_event (workspace_id, project_id, occurred_at DESC, id DESC)",
} as const;

const indexes = async () =>
  (
    await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_event' ORDER BY name",
    ).all<{ name: string }>()
  ).results.map(({ name }) => name);

const seed = () =>
  env.DB.batch([
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?1, ?2, 1, 1, 1)',
    ).bind(owner, `${owner}@example.com`),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, ?1, ?1, 1)",
    ).bind(workspaceId),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('insert-cost-member', ?, ?, 'owner', 1)",
    ).bind(workspaceId, owner),
    env.DB.prepare(
      "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, 'Insert cost', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')",
    ).bind(projectId, owner),
    env.DB.prepare(
      "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')",
    ).bind(threadId, projectId, owner),
  ]);

const modelEvent = (id: string, at: number) =>
  Schema.decodeUnknownSync(ModelUsageEventInput)({
    id,
    kind: "model",
    threadId,
    occurredAt: new Date(Date.UTC(2026, 10, 2) + at * 61_000).toISOString(),
    outcome: "success",
    durationMs: 900,
    submissionId: "sub-insert-cost",
    turnId: id,
    purpose: "agent",
    observedProviderId: "anthropic",
    observedProviderName: "Anthropic",
    observedModelId: "claude-sonnet-5-5",
    routeAttribution: {
      connectionId: "conn-insert-cost",
      providerId: "anthropic",
      modelId: "claude-sonnet-5-5",
    },
    inputTokens: 1_200,
    outputTokens: 300,
    cacheReadTokens: 40_000,
    cacheWriteTokens: 2_000,
    reasoningTokens: null,
    totalTokens: 43_500,
  });

/** Model events through the real record path, one batch each. */
const insert = async (label: string) => {
  const counter = countD1Calls(env.DB);
  const layer = UsageRepositoryD1(counter.db);
  for (let index = 0; index < INSERTS; index += 1)
    await Effect.runPromise(
      Effect.gen(function* () {
        const repository = yield* UsageRepository;
        yield* repository.record(
          modelEvent(`flue:model:${threadId}:${label}-${index}`, index),
        );
      }).pipe(Effect.provide(layer)),
    );
  return counter.calls;
};

const summary = (calls: ReadonlyArray<D1Call>) => {
  const written = calls.map((call) => call.rowsWritten ?? Number.NaN);
  const ms = calls.reduce(
    (sum, call) => sum + (call.endedAt - call.startedAt),
    0,
  );
  return {
    inserts: calls.length,
    statementsPerInsert:
      calls.reduce((sum, call) => sum + call.sql.length, 0) / calls.length,
    rowsWrittenPerInsert: Math.min(...written),
    rowsWrittenMax: Math.max(...written),
    meanMs: Math.round((ms / calls.length) * 1000) / 1000,
  };
};

describe("usage_event insert cost in workerd with real D1", () => {
  it("writes two fewer rows per model event without the unread workspace indexes", async () => {
    const migrated = await indexes();
    for (const name of Object.keys(dropped))
      expect(migrated).not.toContain(name);
    expect(migrated).toContain("usage_event_workspace_thread_time_idx");

    await seed();
    // Warm the statement cache and the rollup rows every round then updates.
    await insert("warm");

    // Rounds alternate, so a table that grows as the test runs weighs on
    // both sides alike.
    const with_: D1Call[] = [];
    const without: D1Call[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      await env.DB.batch(
        Object.values(dropped).map((sql) => env.DB.prepare(sql)),
      );
      with_.push(...(await insert(`before-${round}`)));
      await env.DB.batch(
        Object.keys(dropped).map((name) =>
          env.DB.prepare(`DROP INDEX ${name}`),
        ),
      );
      without.push(...(await insert(`after-${round}`)));
    }
    const before = summary(with_);
    const after = summary(without);

    expect(await indexes()).toEqual(migrated);
    const stored = await env.DB.prepare(
      "SELECT count(*) AS n FROM usage_event WHERE thread_id = ?",
    )
      .bind(threadId)
      .first<number>("n");
    expect(stored).toBe((1 + 2 * ROUNDS) * INSERTS);

    if (__DX_RECORD_D1_CALLS__ !== "")
      await expect(
        `${JSON.stringify(
          {
            source:
              "apps/core/test/worker/usage-event-insert-cost.test.ts (local workerd, real D1)",
            notes: [
              "before: the migrated schema with usage_event_workspace_user_time_idx and usage_event_workspace_project_time_idx put back; after: without them.",
              "Rows written are D1's meta.rows_written: the row, each index entry, and each rollup row the triggers write.",
              "Times are local workerd D1, not production; compare them with each other only.",
            ],
            before,
            after,
          },
          null,
          2,
        )}\n`,
      ).toMatchFileSnapshot(
        `../../../../artifacts/usage-event-insert/${__DX_RECORD_D1_CALLS__}.json`,
      );

    expect(before.statementsPerInsert).toBe(1);
    expect(after.statementsPerInsert).toBe(1);
    expect(before.rowsWrittenPerInsert).toBe(before.rowsWrittenMax);
    expect(after.rowsWrittenPerInsert).toBe(after.rowsWrittenMax);
    expect(after.rowsWrittenPerInsert).toBe(before.rowsWrittenPerInsert - 2);
    // 700 inserts in a row: seconds alone, longer beside a full suite.
  }, 120_000);
});
