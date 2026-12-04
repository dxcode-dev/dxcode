import { env } from "cloudflare:test";
import { withMessageAuthor } from "@dx/api";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import { recordChatAuthor } from "../../src/thread-sharing/pending-chat-authors.js";
import type { QueuedThreadMessage } from "../../src/threads/agent-routes.js";
import {
  dropQueued,
  dropQueuedOnStop,
  type QueueDropAgent,
  QueueUnread,
} from "../../src/threads/queue-drop.js";

/**
 * `dropQueued`, the one way a queued message leaves a Thread's queue unread,
 * against real D1 with a stand-in for Flue. A queued message carried the
 * chat authors waiting when it was admitted, and admission spent them.
 *
 * Ways it could fail, each covered below:
 * - Stop ends queued messages and their authors are lost, so the next
 *   message reads as the owner's alone;
 * - a withdraw Flue refused (the agent took the message first) gives the
 *   authors back anyway, so they are counted twice;
 * - authors that arrived after the dropped message are lost or reordered;
 * - a failed queue read keeps Stop from running, so a runaway turn keeps
 *   going (and archive removes the Orb under it), or the read's error is
 *   swallowed silently;
 * - a person's Stop answers with the read's error instead of the agent's.
 */

const THREAD = "thr_00000000-0000-4000-8000-00000000d001";
const owner = "usr_queue_drop_owner";
const teammate = "usr_queue_drop_teammate";
const other = "usr_queue_drop_other";
const bindings = { DB: env.DB } as unknown as Bindings;

/** A queued message as admission tagged it, carrying `chat_authors`. */
const queued = (
  submissionId: string,
  chatAuthors: ReadonlyArray<string>,
): QueuedThreadMessage => ({
  submissionId,
  acceptedAt: "2026-12-04T00:00:00.000Z",
  body: withMessageAuthor(
    {
      author: { role: "owner", userId: owner, name: "Owner" },
      ...(chatAuthors.length === 0 ? {} : { chatAuthors }),
    },
    "@dx go ahead",
  ),
});

const pending = () =>
  env.DB.prepare("SELECT pending_chat_authors FROM threads WHERE id = ?")
    .bind(THREAD)
    .first<string | null>("pending_chat_authors");

/** Flue's side: a queue, and what Stop and withdraw did. */
const standIn = (
  queue: QueuedThreadMessage[],
  withdrawn: boolean,
): QueueDropAgent & { stops: number } => {
  const agent = {
    stops: 0,
    queued: async () => [...queue],
    withdraw: async () =>
      withdrawn
        ? ({ withdrawn: true } as const)
        : ({
            withdrawn: false,
            status: "read",
            entryId: "entry_read",
          } as const),
    stop: async () => {
      agent.stops += 1;
      queue.length = 0;
    },
  };
  return agent;
};

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM threads WHERE id = ?").bind(THREAD).run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Owner', 'queue-drop-owner@example.test', 1, 1, 1)`,
  )
    .bind(owner)
    .run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES ('prj_queue_drop', ?, 'Queue', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
  )
    .bind(owner)
    .run();
  await env.DB.prepare(
    "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?, 'prj_queue_drop', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
  )
    .bind(THREAD, owner)
    .run();
});

describe("dropQueued", () => {
  it("gives back the chat authors of every message Stop ends, ahead of any that came since", async () => {
    // Since the messages were admitted, another person wrote chat.
    await recordChatAuthor(env.DB, THREAD, other);
    const agent = standIn(
      [queued("sub_a", [teammate]), queued("sub_b", [teammate, owner])],
      true,
    );
    await dropQueued(agent, bindings, THREAD, "all");
    expect(agent.stops).toBe(1);
    expect(await pending()).toBe(`${teammate} ${owner} ${other}`);
  });

  it("gives back a withdrawn message's authors only when Flue withdrew it", async () => {
    const message = queued("sub_c", [teammate]);
    // The agent took it first: it read the chat, so nothing comes back.
    const refused = await dropQueued(
      standIn([message], false),
      bindings,
      THREAD,
      {
        submissionId: "sub_c",
        expectBody: message.body,
      },
    );
    expect(refused.withdrawn).toBe(false);
    expect(await pending()).toBeNull();
    // Withdrawn while still queued: the teammate waits again.
    const done = await dropQueued(standIn([message], true), bindings, THREAD, {
      submissionId: "sub_c",
      expectBody: message.body,
    });
    expect(done.withdrawn).toBe(true);
    expect(await pending()).toBe(teammate);
  });

  it("always stops, even when it cannot read the queue, then reports the read's error", async () => {
    await recordChatAuthor(env.DB, THREAD, other);
    // The same stand-in, whose queue read fails; its Stop still counts.
    const agent = Object.assign(standIn([queued("sub_e", [teammate])], true), {
      queued: async (): Promise<never> => {
        throw new Error("The queue could not be read.");
      },
    });
    const dropped = dropQueued(agent, bindings, THREAD, "all");
    await expect(dropped).rejects.toBeInstanceOf(QueueUnread);
    await expect(dropped).rejects.toMatchObject({
      cause: { message: "The queue could not be read." },
    });
    // Stop reached the agent; the unread messages' authors are lost, and
    // those already waiting stay.
    expect(agent.stops).toBe(1);
    expect(await pending()).toBe(other);
  });

  it("lets a person's Stop reach the agent and answer as it did when the queue cannot be read", async () => {
    let reached = 0;
    const app = new Hono<AppEnv>();
    app.use(
      "/v1/agents/dx/:threadId/abort",
      dropQueuedOnStop(async () => {
        throw new Error("The queue could not be read.");
      }),
    );
    app.post("/v1/agents/dx/:threadId/abort", (context) => {
      reached += 1;
      return context.json({ aborted: true }, 200);
    });
    const response = await app.request(
      `/v1/agents/dx/${THREAD}/abort`,
      { method: "POST" },
      bindings,
    );
    expect(reached).toBe(1);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ aborted: true });
  });

  it("changes nothing for messages that carried no chat", async () => {
    await dropQueued(
      standIn([queued("sub_d", [])], true),
      bindings,
      THREAD,
      "all",
    );
    expect(await pending()).toBeNull();
  });
});
