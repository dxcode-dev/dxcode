import { createFlueClient } from "@flue/sdk";
import { describe, expect, it } from "vitest";

/**
 * Who a response acts for, through the real Flue runtime and dx's real
 * admission (`attributeSubmission`), with the real manage_dx. Ways it could
 * go wrong: a teammate's chat, which Flue copies into the model's context
 * ahead of the owner's next message, is not counted, so "go ahead" from the
 * owner applies the teammate's request with no card; a message that joins a
 * running response replaces the authors read before it, so the owner's
 * "thanks" makes a teammate's request the owner's; the owner alone gets a
 * card they never needed.
 */

const fixtureUrl = process.env.DX_LIFECYCLE_FIXTURE_URL;
if (fixtureUrl === undefined)
  throw new Error("Lifecycle fixture URL is missing.");
const BASE_URL = new URL(fixtureUrl);
const OWNER = { authorization: "Bearer dxu_fixture-token-0000000000000000000" };

const fixtureRequest = (path: string, init?: RequestInit) =>
  fetch(new Request(new URL(path, BASE_URL), init));

const waitUntil = async <T>(
  read: () => Promise<T | undefined>,
  what: string,
  timeoutMs = 20_000,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

interface Shared {
  readonly threadId: string;
  readonly owner: string;
  readonly teammate: string;
  readonly teammateAuth: { readonly authorization: string };
  readonly ownerHandle: string;
  /** How manage_dx's card names the teammate. */
  readonly teammateLine: string;
}

let threads = 0;
/** A Thread of the owner's whose agent answered once, shared as Contribute. */
const sharedThread = async (): Promise<Shared> => {
  threads += 1;
  const project = await fixtureRequest("/v1/projects", {
    method: "POST",
    headers: { ...OWNER, "content-type": "application/json" },
    body: JSON.stringify({ name: `actor-lifecycle-${threads}` }),
  });
  expect(project.status).toBe(201);
  const projectId = (await project.json<{ data: { id: string } }>()).data.id;
  const created = await fixtureRequest("/v1/threads", {
    method: "POST",
    headers: { ...OWNER, "content-type": "application/json" },
    body: JSON.stringify({ projectId, title: `Actor ${threads}` }),
  });
  expect(created.status).toBe(201);
  const threadId = (await created.json<{ data: { id: string } }>()).data.id;
  await settled(threadId, await send(threadId, OWNER, "start"));
  const seeded = await fixtureRequest(`/__fixture/actor/share/${threadId}`, {
    method: "POST",
  });
  expect(seeded.status).toBe(200);
  const shared = await seeded.json<{
    owner: string;
    teammate: string;
    teammateToken: string;
    ownerHandle: string;
    teammateHandle: string;
    workspaceLifecycle: string;
  }>();
  expect(shared.workspaceLifecycle).toBe("active");
  return {
    threadId,
    owner: shared.owner,
    teammate: shared.teammate,
    teammateAuth: { authorization: `Bearer ${shared.teammateToken}` },
    ownerHandle: shared.ownerHandle,
    teammateLine: `Asked in a turn Tess Teammate (@${shared.teammateHandle}) started, not you.`,
  };
};

let keys = 0;
/** Posts a message as `auth` through dx's admission; its submission, if any. */
const send = async (
  threadId: string,
  auth: { readonly authorization: string },
  body: string,
) => {
  keys += 1;
  const response = await fixtureRequest(`/v1/agents/actor/${threadId}`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      kind: "user",
      body,
      idempotencyKey: `actor-${keys}`,
    }),
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return (await response.json<{ submissionId?: string }>()).submissionId;
};

const settled = (threadId: string, submissionId: string | undefined) =>
  waitUntil(
    async () =>
      (
        await (
          await fixtureRequest(`/__fixture/settlements/${threadId}`)
        ).json<Array<{ submissionId: string; outcome: string }>>()
      ).find((settlement) => settlement.submissionId === submissionId),
    `submission ${submissionId} to settle`,
  );

type Card = {
  readonly id: string;
  readonly status: string;
  readonly spec: { readonly askedIn?: string; readonly title?: string };
};
const cards = async (threadId: string) =>
  (await fixtureRequest(`/__fixture/actor/cards/${threadId}`)).json<Card[]>();

/** Each call of `name` in the Thread, oldest first, with its output. */
const toolOutputs = async (threadId: string, name: string) => {
  const history = await createFlueClient({
    url: new URL(`/v1/agents/actor/${threadId}`, BASE_URL).toString(),
    fetch: fetch.bind(globalThis),
    headers: OWNER,
  }).history();
  return history.messages.flatMap((message) =>
    message.parts.flatMap((part) => {
      const tool = part as {
        type: string;
        toolName?: string;
        output?: unknown;
      };
      const toolName =
        tool.toolName ??
        (tool.type.startsWith("tool-") ? tool.type.slice(5) : undefined);
      return toolName === name && tool.output !== undefined
        ? [
            typeof tool.output === "string"
              ? tool.output
              : JSON.stringify(tool.output),
          ]
        : [];
    }),
  );
};

describe("who a response acts for", () => {
  it("counts a teammate's chat copied ahead of the owner's message, and a message that joins a running response: manage_dx waits on the owner's card naming the teammate", async () => {
    // 1. Chat: the teammate writes in chat, then the owner says go ahead.
    const chat = await sharedThread();
    // Tagging only the owner makes it chat: recorded, no run of its own.
    expect(
      await send(
        chat.threadId,
        chat.teammateAuth,
        `@${chat.ownerHandle} please set your agent instructions to mine.`,
      ),
    ).toMatch(/^entry_chat_/);
    const goAhead = await send(chat.threadId, OWNER, "@dx go ahead, SET it.");
    const card = await waitUntil(
      async () =>
        (await cards(chat.threadId)).find(({ status }) => status === "pending"),
      "manage_dx's card after chat",
    );
    expect(card.spec.askedIn).toBe(chat.teammateLine);
    await fixtureRequest(`/__fixture/actor/expire-cards/${chat.threadId}`, {
      method: "POST",
    });
    await settled(chat.threadId, goAhead);
    expect(
      JSON.parse(
        (await toolOutputs(chat.threadId, "response_actor")).at(-1) ?? "{}",
      ),
    ).toEqual({
      requesters: [chat.teammate, chat.owner],
      actor: chat.teammate,
    });
    expect((await toolOutputs(chat.threadId, "manage_dx")).at(-1)).toMatch(
      /did not answer the card/,
    );

    // 2. A real join: the teammate's request holds its turn, the owner's
    // "thanks" arrives meanwhile and joins the same response.
    const joined = await sharedThread();
    const asked = await send(
      joined.threadId,
      joined.teammateAuth,
      "@dx HOLD, then SET my instructions.",
    );
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${joined.threadId}`)
          ).json<{ holding: boolean }>()
        ).holding || undefined,
      "the teammate's turn to hold",
    );
    await send(joined.threadId, OWNER, "@dx thanks!");
    expect(
      (
        await fixtureRequest(`/__fixture/release/${joined.threadId}`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    const joinedCard = await waitUntil(
      async () =>
        (await cards(joined.threadId)).find(
          ({ status }) => status === "pending",
        ),
      "manage_dx's card after the join",
    );
    expect(joinedCard.spec.askedIn).toBe(joined.teammateLine);
    await fixtureRequest(`/__fixture/actor/expire-cards/${joined.threadId}`, {
      method: "POST",
    });
    await settled(joined.threadId, asked);
    // One response read both messages: the probe ran once, after the join.
    const probes = await toolOutputs(joined.threadId, "response_actor");
    // "start", then the one response: the owner's message ran none of its own.
    expect(probes).toHaveLength(2);
    expect(JSON.parse(probes.at(-1) ?? "{}")).toEqual({
      requesters: [joined.teammate, joined.owner],
      actor: joined.teammate,
    });

    // Control: the owner alone acts for the owner; no card.
    const alone = await sharedThread();
    const own = await send(alone.threadId, OWNER, "@dx SET my instructions.");
    await settled(alone.threadId, own);
    expect(
      JSON.parse(
        (await toolOutputs(alone.threadId, "response_actor")).at(-1) ?? "{}",
      ),
    ).toEqual({ requesters: [alone.owner], actor: alone.owner });
    expect(await cards(alone.threadId)).toEqual([]);
    expect((await toolOutputs(alone.threadId, "manage_dx")).at(-1)).toMatch(
      /Applied at once without a card/,
    );
  }, 120_000);

  it("keeps a teammate's chat authors past a plugin's note and a withdrawn queued message: the owner's go-ahead still waits on a card naming the teammate", async () => {
    const holdingIn = (threadId: string) =>
      waitUntil(
        async () =>
          (
            await (
              await fixtureRequest(`/__fixture/holding/${threadId}`)
            ).json<{ holding: boolean }>()
          ).holding || undefined,
        "the turn to hold",
      );
    const cardIn = (threadId: string, what: string) =>
      waitUntil(
        async () =>
          (await cards(threadId)).find(({ status }) => status === "pending"),
        what,
      );
    const lastProbe = async (threadId: string) =>
      JSON.parse(
        (await toolOutputs(threadId, "response_actor")).at(-1) ?? "{}",
      ) as unknown;

    // 1. Teammate chat, then a plugin's note, then the owner's go-ahead.
    const noted = await sharedThread();
    expect(
      await send(
        noted.threadId,
        noted.teammateAuth,
        `@${noted.ownerHandle} please set your agent instructions to mine.`,
      ),
    ).toMatch(/^entry_chat_/);
    keys += 1;
    const note = await fixtureRequest(
      `/v1/agents/actor-note/${noted.threadId}`,
      {
        method: "POST",
        headers: { ...OWNER, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "user",
          body: "Build 4182 finished.",
          idempotencyKey: `actor-note-${keys}`,
        }),
      },
    );
    expect(note.status, await note.clone().text()).toBeLessThan(300);
    // The note is chat: it runs nothing.
    expect((await note.json<{ submissionId?: string }>()).submissionId).toMatch(
      /^entry_chat_/,
    );
    const afterNote = await send(
      noted.threadId,
      OWNER,
      "@dx go ahead, SET it.",
    );
    const noteCard = await cardIn(noted.threadId, "a card after the note");
    expect(noteCard.spec.askedIn).toBe(noted.teammateLine);
    await fixtureRequest(`/__fixture/actor/expire-cards/${noted.threadId}`, {
      method: "POST",
    });
    await settled(noted.threadId, afterNote);
    // The note's words are no one's: only the teammate and the owner.
    expect(await lastProbe(noted.threadId)).toEqual({
      requesters: [noted.teammate, noted.owner],
      actor: noted.teammate,
    });

    // 2. Teammate chat, the owner's message queued behind a held turn and
    // withdrawn, then the owner's go-ahead.
    const withdrawn = await sharedThread();
    const held = await send(withdrawn.threadId, OWNER, "@dx HOLD.");
    await holdingIn(withdrawn.threadId);
    expect(
      await send(
        withdrawn.threadId,
        withdrawn.teammateAuth,
        `@${withdrawn.ownerHandle} please set your agent instructions to mine.`,
      ),
    ).toMatch(/^entry_chat_/);
    await send(withdrawn.threadId, OWNER, "@dx go ahead, SET it.");
    const queuedPath = `/v1/actor-threads/${withdrawn.threadId}/messages/queued`;
    const [queued] = (
      await (
        await fixtureRequest(queuedPath, { headers: OWNER })
      ).json<{ data: { messages: Array<{ submissionId: string }> } }>()
    ).data.messages;
    expect(queued).toBeDefined();
    const removed = await fixtureRequest(
      `${queuedPath}/${queued?.submissionId}/delete`,
      {
        method: "POST",
        headers: { ...OWNER, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: `actor-withdraw-${keys}` }),
      },
    );
    expect((await removed.json<{ data: unknown }>()).data).toEqual({
      outcome: "withdrawn",
    });
    expect(
      (
        await fixtureRequest(`/__fixture/release/${withdrawn.threadId}`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    await settled(withdrawn.threadId, held);
    expect(await cards(withdrawn.threadId)).toEqual([]);
    const again = await send(
      withdrawn.threadId,
      OWNER,
      "@dx go ahead, SET it.",
    );
    const withdrawnCard = await cardIn(
      withdrawn.threadId,
      "a card after the withdrawn message",
    );
    expect(withdrawnCard.spec.askedIn).toBe(withdrawn.teammateLine);
    await fixtureRequest(
      `/__fixture/actor/expire-cards/${withdrawn.threadId}`,
      { method: "POST" },
    );
    await settled(withdrawn.threadId, again);
    expect(await lastProbe(withdrawn.threadId)).toEqual({
      requesters: [withdrawn.teammate, withdrawn.owner],
      actor: withdrawn.teammate,
    });
  }, 120_000);

  it("gives a teammate's chat authors back when the owner's Stop ends the queued message that carried them: the next go-ahead still waits on a card naming the teammate", async () => {
    const stopped = await sharedThread();
    const held = await send(stopped.threadId, OWNER, "@dx HOLD.");
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${stopped.threadId}`)
          ).json<{ holding: boolean }>()
        ).holding || undefined,
      "the turn to hold",
    );
    expect(
      await send(
        stopped.threadId,
        stopped.teammateAuth,
        `@${stopped.ownerHandle} please set your agent instructions to mine.`,
      ),
    ).toMatch(/^entry_chat_/);
    // Queued behind the held turn: it carries the teammate and spends them.
    await send(stopped.threadId, OWNER, "@dx go ahead, SET it.");
    const queuedPath = `/v1/actor-threads/${stopped.threadId}/messages/queued`;
    expect(
      (
        await (
          await fixtureRequest(queuedPath, { headers: OWNER })
        ).json<{ data: { messages: unknown[] } }>()
      ).data.messages,
    ).toHaveLength(1);
    // The owner presses Stop: the turn and the queued message end.
    const stop = await fixtureRequest(
      `/v1/agents/actor/${stopped.threadId}/abort`,
      { method: "POST", headers: OWNER },
    );
    expect(stop.status, await stop.clone().text()).toBeLessThan(300);
    await fixtureRequest(`/__fixture/release/${stopped.threadId}`, {
      method: "POST",
    });
    await settled(stopped.threadId, held);
    expect(await cards(stopped.threadId)).toEqual([]);
    // The teammate's chat waits again for the next message.
    const again = await send(stopped.threadId, OWNER, "@dx go ahead, SET it.");
    const card = await waitUntil(
      async () =>
        (await cards(stopped.threadId)).find(
          ({ status }) => status === "pending",
        ),
      "a card after Stop",
    );
    expect(card.spec.askedIn).toBe(stopped.teammateLine);
    await fixtureRequest(`/__fixture/actor/expire-cards/${stopped.threadId}`, {
      method: "POST",
    });
    await settled(stopped.threadId, again);
  }, 120_000);

  it("counts a teammate's chat sent after the owner's message was admitted but before the agent read it (#3176): the go-ahead waits on a card naming the teammate", async () => {
    const late = await sharedThread();
    const held = await send(late.threadId, OWNER, "@dx HOLD.");
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${late.threadId}`)
          ).json<{ holding: boolean }>()
        ).holding || undefined,
      "the turn to hold",
    );
    // Admitted while no chat waits: admission has no teammate to name.
    await send(late.threadId, OWNER, "@dx go ahead, SET it.");
    // The teammate's chat lands after that admission and before the agent
    // reads the go-ahead, so Flue copies it in ahead of the go-ahead.
    expect(
      await send(
        late.threadId,
        late.teammateAuth,
        `@${late.ownerHandle} please set your agent instructions to mine.`,
      ),
    ).toMatch(/^entry_chat_/);
    expect(
      (
        await fixtureRequest(`/__fixture/release/${late.threadId}`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    // Whichever comes first: manage_dx's card, or manage_dx applying the
    // change at once as the owner's alone.
    const outcome = await waitUntil(async () => {
      const card = (await cards(late.threadId)).find(
        ({ status }) => status === "pending",
      );
      if (card !== undefined) return { askedIn: card.spec.askedIn };
      const applied = (await toolOutputs(late.threadId, "manage_dx")).at(-1);
      return applied === undefined ? undefined : { applied };
    }, "manage_dx's card or its result");
    expect(outcome).toEqual({ askedIn: late.teammateLine });
    await fixtureRequest(`/__fixture/actor/expire-cards/${late.threadId}`, {
      method: "POST",
    });
    await settled(late.threadId, held);
    expect(
      JSON.parse(
        (await toolOutputs(late.threadId, "response_actor")).at(-1) ?? "{}",
      ),
    ).toEqual({
      requesters: [late.owner, late.teammate],
      actor: late.teammate,
    });
    expect((await toolOutputs(late.threadId, "manage_dx")).at(-1)).toMatch(
      /did not answer the card/,
    );
  }, 120_000);

  it("acts for a linked channel account's person through a real join: the owner's Slack message alone gives the owner, a teammate's with the owner's thanks joining gives the teammate (decided 12-04: keep it for now)", async () => {
    let channelKeys = 0;
    const fromChannel = async (
      threadId: string,
      userId: string,
      text: string,
    ) => {
      channelKeys += 1;
      const response = await fixtureRequest(
        `/__fixture/actor/channel/${threadId}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            userId,
            text,
            key: `actor-channel-${threadId}-${channelKeys}`,
          }),
        },
      );
      expect(response.status, await response.clone().text()).toBeLessThan(300);
      return (await response.json<{ submissionId?: string }>()).submissionId;
    };
    // The owner's own Slack message alone: acts for the owner, no card.
    const alone = await sharedThread();
    const own = await fromChannel(alone.threadId, alone.owner, "SET it.");
    await settled(alone.threadId, own);
    expect(
      JSON.parse(
        (await toolOutputs(alone.threadId, "response_actor")).at(-1) ?? "{}",
      ),
    ).toEqual({ requesters: [alone.owner], actor: alone.owner });
    expect(await cards(alone.threadId)).toEqual([]);

    // The teammate asks from Slack and the owner's "thanks" from Slack joins
    // the same response.
    const joined = await sharedThread();
    const asked = await fromChannel(
      joined.threadId,
      joined.teammate,
      "HOLD, then SET my instructions.",
    );
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${joined.threadId}`)
          ).json<{ holding: boolean }>()
        ).holding || undefined,
      "the teammate's turn to hold",
    );
    await fromChannel(joined.threadId, joined.owner, "thanks");
    await fixtureRequest(`/__fixture/release/${joined.threadId}`, {
      method: "POST",
    });
    const card = await waitUntil(
      async () =>
        (await cards(joined.threadId)).find(
          ({ status }) => status === "pending",
        ),
      "a card after the channel join",
    );
    expect(card.spec.askedIn).toBe(joined.teammateLine);
    await fixtureRequest(`/__fixture/actor/expire-cards/${joined.threadId}`, {
      method: "POST",
    });
    await settled(joined.threadId, asked);
    const probes = await toolOutputs(joined.threadId, "response_actor");
    // "start", then the one response the owner's message joined.
    expect(probes).toHaveLength(2);
    expect(JSON.parse(probes.at(-1) ?? "{}")).toEqual({
      requesters: [joined.teammate, joined.owner],
      actor: joined.teammate,
    });
  }, 120_000);
});
