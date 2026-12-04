import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseMessageAuthor } from "@dx/api";
import { newThreadId, ProjectNameInput } from "@dx/domain";
import { createFlueClient } from "@flue/sdk";
import { Redacted, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { runReferenceLifecycle } from "../../src/dev/reference-lifecycle/workflow.js";
import {
  POISON_FAILURE,
  POISONED_IMAGE_BASE64,
} from "./src/attachment-poison.js";
import { HEAVY_TURNS } from "./src/heavy-history.js";
import { ORPHAN_RESULT } from "./src/sandbox.js";

const fixtureUrl = process.env.DX_LIFECYCLE_FIXTURE_URL;
if (fixtureUrl === undefined)
  throw new Error("Lifecycle fixture URL is missing.");
const BASE_URL = new URL(fixtureUrl);
const TOKEN = "dxu_fixture-token-0000000000000000000";
const authorization = { authorization: `Bearer ${TOKEN}` };
const PERSONAL_INSTRUCTION = "PRIVATE-LIFECYCLE-PERSONAL-INSTRUCTION";
const fetchFixture: typeof fetch = fetch.bind(globalThis);
const HISTORY_PAGE_BYTES = 1_048_576;
// Flue 2.2 added a server `timestamp` to assistant messages and settlements
// (+156 bytes on this two-prompt page).
const UNBOUNDED_FIRST_PAGE_BYTES = 2_768_553;

const fixtureRequest = (path: string, init?: RequestInit) =>
  fetch(new Request(new URL(path, BASE_URL), init));

const threadClient = (threadId: string) =>
  createFlueClient({
    url: new URL(`/v1/agents/dx/${threadId}`, BASE_URL).toString(),
    fetch: fetchFixture,
    headers: authorization,
  });

/** Creates a Thread whose first message starts the given fixture scenario. */
const startScenarioThread = async (scenario: string, firstMessage: string) => {
  expect(
    (
      await fixtureRequest(
        `/__fixture/scenario/${scenario}${process.env.DX_LIFECYCLE_ALONE === "1" ? "?force=1" : ""}`,
        {
          method: "POST",
        },
      )
    ).status,
  ).toBe(204);
  const projectResponse = await fixtureRequest("/v1/projects", {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ name: `${scenario}-lifecycle` }),
  });
  expect(projectResponse.status).toBe(201);
  const project = await projectResponse.json<{ data: { id: string } }>();
  const threadId = newThreadId();
  const created = await fixtureRequest("/v1/threads", {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({
      projectId: project.data.id,
      title: scenario,
      threadId,
      initialMessage: { body: firstMessage, attachments: [] },
    }),
  });
  expect(created.status).toBe(201);
  return threadId;
};

const waitUntil = async (
  condition: () => Promise<boolean>,
  what: string,
  timeoutMs = 10_000,
) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

type FlueHistory = Awaited<
  ReturnType<ReturnType<typeof createFlueClient>["history"]>
>;
const textsOf = (history: FlueHistory, role: "user" | "assistant") =>
  history.messages.flatMap((message) =>
    message.role === role
      ? message.parts.flatMap((part) =>
          part.type === "text"
            ? [role === "user" ? parseMessageAuthor(part.text).text : part.text]
            : [],
        )
      : [],
  );

const writeProof = (name: string, proof: unknown) => {
  const directory = process.env.DX_FLUE_STOP_QUEUE_ARTIFACTS;
  if (directory === undefined) return;
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, `${name}.json`),
    `${JSON.stringify(proof, null, 2)}\n`,
  );
};

describe("generated Flue Worker lifecycle", () => {
  it("proves the native lifecycle, authorization boundary, and product-state separation", async () => {
    // The fixture's one owner is every lifecycle file's: another file's
    // agent may have set these instructions already (response-actor's
    // manage_dx), so the update names the revision it read.
    const current = await fixtureRequest(
      "/v1/settings/personal/agent-instructions",
      { headers: authorization },
    );
    expect(current.status).toBe(200);
    const { revision } = (await current.json<{ data: { revision: number } }>())
      .data;
    const settingsResponse = await fixtureRequest(
      "/v1/settings/personal/agent-instructions",
      {
        method: "PATCH",
        headers: {
          ...authorization,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          instructions: PERSONAL_INSTRUCTION,
          expectedRevision: revision,
        }),
      },
    );
    expect(settingsResponse.status).toBe(200);

    const evidence = await runReferenceLifecycle(
      {
        baseUrl: BASE_URL,
        apiToken: Redacted.make(TOKEN),
        project: {
          kind: "create",
          name: Schema.decodeUnknownSync(ProjectNameInput)("lifecycle-fixture"),
        },
      },
      { fetch: fetchFixture },
    );

    expect(evidence.abortReceipt).toBe(true);
    expect(evidence.initialSubmission.submissionId).toMatch(/^sub_/);
    expect(evidence.continuationUid).not.toBe("");
    expect(evidence.initialSubmission.streamUrl).toBe(
      new URL(`/v1/agents/dx/${evidence.threadId}`, BASE_URL).toString(),
    );
    expect(new URL(evidence.initialSubmission.streamUrl).search).toBe("");
    expect(evidence.initialSubmission.streamUrl).not.toContain(TOKEN);
    expect(evidence.activeAbort.outcome).toBe("aborted");
    expect(evidence.queuedAbort.outcome).toBe("aborted");
    expect(evidence.activeAbort.submissionId).not.toBe(
      evidence.queuedAbort.submissionId,
    );
    expect(evidence.headerResolutionCount).toBeGreaterThan(8);

    const agentPath = `/v1/agents/dx/${evidence.threadId}`;
    const client = createFlueClient({
      url: new URL(agentPath, BASE_URL).toString(),
      fetch: fetchFixture,
      headers: authorization,
    });
    const nativeHistory = await fixtureRequest(agentPath, {
      headers: authorization,
    });
    expect(nativeHistory.status).toBe(200);
    expect(nativeHistory.headers.get("cache-control")).toBe("no-store");
    expect(nativeHistory.headers.get("stream-next-offset")).toContain("_");
    expect(nativeHistory.headers.get("stream-up-to-date")).toBe("true");
    expect(await nativeHistory.clone().json()).toMatchObject({
      conversationId: expect.stringMatching(/^conv_/),
    });
    const history = await client.history();
    const encodedHistory = JSON.stringify(history);
    expect(encodedHistory).toContain("reference-lifecycle");
    expect(encodedHistory).toContain(evidence.threadId);
    expect(encodedHistory).toContain("settled");
    expect(encodedHistory).not.toContain(PERSONAL_INSTRUCTION);
    expect(encodedHistory).toContain(
      '"path":"/.dx/initialization-count"},"output":"1"',
    );
    expect(encodedHistory).not.toContain(ORPHAN_RESULT);
    expect(history.settlements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          submissionId: evidence.activeAbort.submissionId,
          outcome: "aborted",
        }),
        expect.objectContaining({
          submissionId: evidence.queuedAbort.submissionId,
          outcome: "aborted",
        }),
      ]),
    );

    const headerDiagnostics = await (
      await fixtureRequest("/__fixture/reference-headers")
    ).json<{
      sequences: string[];
      updateOffsets: string[];
      nativeAdmissionStatuses: number[];
      injectedUpdatesFailure: boolean;
    }>();
    expect(headerDiagnostics.injectedUpdatesFailure).toBe(true);
    expect(headerDiagnostics.nativeAdmissionStatuses.length).toBeGreaterThan(0);
    expect(new Set(headerDiagnostics.nativeAdmissionStatuses)).toEqual(
      new Set([202]),
    );
    expect(new Set(headerDiagnostics.sequences).size).toBe(
      headerDiagnostics.sequences.length,
    );
    expect(headerDiagnostics.updateOffsets.length).toBeGreaterThan(1);
    expect(new Set(headerDiagnostics.updateOffsets).size).toBeGreaterThan(1);
    for (const offset of headerDiagnostics.updateOffsets) {
      // `read(submissionId)` explicitly reattaches from Flue's `-1` origin.
      // Subsequent observation updates use durable stream offsets.
      expect(offset === "-1" || offset.includes("_")).toBe(true);
    }

    const attachment = history.messages
      .flatMap(({ parts }) => parts)
      .find((part) => part.type === "file");
    expect(attachment?.type).toBe("file");
    if (attachment?.type !== "file" || attachment.url === undefined) {
      throw new Error("Attachment is missing.");
    }
    const attachmentResponse = await fetch(attachment.url, {
      headers: authorization,
    });
    expect(attachmentResponse.status).toBe(200);
    expect(attachmentResponse.headers.get("content-type")).toBe("image/png");
    expect(attachmentResponse.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(attachmentResponse.headers.get("content-security-policy")).toBe(
      "sandbox",
    );
    expect((await attachmentResponse.arrayBuffer()).byteLength).toBeGreaterThan(
      0,
    );

    const unauthenticatedHeaders: HeadersInit[] = [
      new Headers(),
      new Headers({ authorization: "Bearer invalid-token" }),
    ];
    for (const request of [
      { method: "POST", path: agentPath },
      { method: "GET", path: agentPath },
      { method: "HEAD", path: agentPath },
      { method: "POST", path: `${agentPath}/abort` },
      { method: "GET", path: `${agentPath}/attachments/not-present` },
      { method: "PATCH", path: agentPath },
    ]) {
      for (const headers of unauthenticatedHeaders) {
        const response = await fixtureRequest(request.path, {
          method: request.method,
          headers,
        });
        expect(response.status, `${request.method} ${request.path}`).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe("Bearer");
      }
    }

    const head = await fixtureRequest(agentPath, {
      method: "HEAD",
      headers: authorization,
    });
    expect(head.status).toBe(200);
    const unsupported = await fixtureRequest(agentPath, {
      method: "PATCH",
      headers: authorization,
    });
    expect(unsupported.status).toBe(405);
    expect(unsupported.headers.get("allow")).toBeTruthy();
    expect(await unsupported.json()).toMatchObject({
      error: { type: "method_not_allowed" },
    });
    const missingAttachment = await fixtureRequest(
      `${agentPath}/attachments/not-present`,
      { headers: authorization },
    );
    expect(missingAttachment.status).toBe(404);

    const crossOwner = await (
      await fixtureRequest("/__fixture/seed-cross-owner", { method: "POST" })
    ).json<{ threadId: string }>();
    for (const threadId of [
      "thr_00000000-0000-4000-8000-000000000099",
      crossOwner.threadId,
    ]) {
      const response = await fixtureRequest(`/v1/agents/dx/${threadId}`, {
        headers: authorization,
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        status: "error",
        data: { code: "THREAD_NOT_FOUND" },
      });
    }

    const state = await (
      await fixtureRequest(`/__fixture/state/${evidence.threadId}`)
    ).json<{
      initialThreadRow: {
        created_at: string;
        updated_at: string;
        last_activity_at: string;
        activity_status: string;
      };
      currentThreadRow: {
        created_at: string;
        updated_at: string;
        last_activity_at: string;
        activity_status: string;
      };
      activities: Array<{ kind: string; occurred_at: string }>;
      submissionStates: string[];
      tables: string[];
    }>();
    expect(state.initialThreadRow).toBeDefined();
    // The successful creation response is returned only after the server has
    // durably admitted the initial prompt, so its activity is already working.
    expect(state.initialThreadRow.activity_status).toBe("working");
    expect(state.initialThreadRow.last_activity_at).not.toBe(
      state.initialThreadRow.created_at,
    );
    expect(state.currentThreadRow.updated_at).toBe(
      state.initialThreadRow.updated_at,
    );
    expect(state.currentThreadRow.last_activity_at).not.toBe(
      state.initialThreadRow.last_activity_at,
    );
    expect(state.currentThreadRow.activity_status).toBe("idle");
    expect(state.activities.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["created", "submitted", "settled"]),
    );
    expect(new Set(state.submissionStates)).toEqual(new Set(["settled"]));
    const applicationTables = state.tables.filter(
      (name) => name !== "d1_migrations" && name !== "_cf_METADATA",
    );
    expect(applicationTables).toEqual(
      expect.arrayContaining(["projects", "threads", "user", "apikey"]),
    );
    expect(applicationTables.join(" ")).not.toMatch(
      /conversation|message|offset|provider/i,
    );
  });

  it("delivers initial and follow-up images through Flue", async () => {
    const projectResponse = await fixtureRequest("/v1/projects", {
      method: "POST",
      headers: { ...authorization, "content-type": "application/json" },
      body: JSON.stringify({ name: "retry-admission-lifecycle" }),
    });
    expect(projectResponse.status).toBe(201);
    const project = await projectResponse.json<{ data: { id: string } }>();
    const threadId = newThreadId();
    const prompt = "Preserve this prompt through an admission retry.";
    const attachment = {
      type: "image" as const,
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    };
    const body = JSON.stringify({
      projectId: project.data.id,
      title: "Initial admission retry",
      threadId,
      initialMessage: {
        body: prompt,
        attachments: [{ ...attachment, filename: "initial.png" }],
      },
    });

    expect(
      (
        await fixtureRequest("/__fixture/reject-next-initial-admission", {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    const rejected = await fixtureRequest("/v1/threads", {
      method: "POST",
      headers: { ...authorization, "content-type": "application/json" },
      body,
    });
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toMatchObject({
      data: { code: "INITIAL_ADMISSION_UNAVAILABLE" },
    });

    const retried = await fixtureRequest("/v1/threads", {
      method: "POST",
      headers: { ...authorization, "content-type": "application/json" },
      body,
    });
    expect(retried.status).toBe(201);
    expect(await retried.json()).toMatchObject({ data: { id: threadId } });

    const client = createFlueClient({
      url: new URL(`/v1/agents/dx/${threadId}`, BASE_URL).toString(),
      fetch: fetchFixture,
      headers: authorization,
    });
    const history = await client.history();
    const initialMessages = history.messages.filter(
      (message) =>
        message.role === "user" &&
        message.parts.some(
          (part) =>
            part.type === "text" &&
            parseMessageAuthor(part.text).text === prompt,
        ),
    );
    expect(initialMessages).toHaveLength(1);
    const initialMessage = initialMessages[0];
    expect(initialMessage?.parts).toContainEqual(
      expect.objectContaining({ type: "file", filename: "initial.png" }),
    );

    const followUp = "Continue using this image.";
    const continuation = await client.send({
      message: {
        kind: "user",
        body: followUp,
        attachments: [{ ...attachment, filename: "follow-up.png" }],
      },
      idempotencyKey: "follow-up-image",
    });
    await client.wait(continuation);
    const continuedHistory = await client.history();
    const followUpMessage = continuedHistory.messages.find(
      (message) =>
        message.role === "user" &&
        message.parts.some(
          (part) =>
            part.type === "text" &&
            parseMessageAuthor(part.text).text === followUp,
        ),
    );
    expect(followUpMessage?.parts).toContainEqual(
      expect.objectContaining({ type: "file", filename: "follow-up.png" }),
    );

    const state = await (
      await fixtureRequest(`/__fixture/state/${threadId}`)
    ).json<{
      matchingThreadCount: number;
      startupPhases: Array<{
        journey: string;
        phase: string;
        submission_id: string;
      }>;
    }>();
    expect(state.matchingThreadCount).toBe(1);
    expect(state.startupPhases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          journey: "submission",
          phase: "submission_accepted",
          submission_id: expect.stringMatching(/^sub_/),
        }),
      ]),
    );
  });

  it("keeps a follow-up whose workspace activation fails, and Retry answers it once", async () => {
    const projectResponse = await fixtureRequest("/v1/projects", {
      method: "POST",
      headers: { ...authorization, "content-type": "application/json" },
      body: JSON.stringify({ name: "activation-lifecycle" }),
    });
    expect(projectResponse.status).toBe(201);
    const project = await projectResponse.json<{ data: { id: string } }>();
    const threadId = newThreadId();
    const created = await fixtureRequest("/v1/threads", {
      method: "POST",
      headers: { ...authorization, "content-type": "application/json" },
      body: JSON.stringify({
        projectId: project.data.id,
        title: "Activation failure",
        threadId,
        initialMessage: {
          body: "Start the activation journey.",
          attachments: [],
        },
      }),
    });
    expect(created.status).toBe(201);
    const client = createFlueClient({
      url: new URL(`/v1/agents/dx/${threadId}`, BASE_URL).toString(),
      fetch: fetchFixture,
      headers: authorization,
    });
    // The follow-up must claim an idle Thread, not join the first turn.
    for (let attempt = 0; ; attempt += 1) {
      if ((await client.history()).settlements.length > 0) break;
      if (attempt === 100) throw new Error("The first turn never settled.");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const followUp = "Keep this follow-up when activation fails.";
    const userTexts = async () =>
      (await client.history()).messages.flatMap((message) =>
        message.role === "user"
          ? message.parts.flatMap((part) =>
              part.type === "text" ? [parseMessageAuthor(part.text).text] : [],
            )
          : [],
      );
    expect(
      (
        await fixtureRequest(`/__fixture/fail-next-activation/${threadId}`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    const failed = await client.send({
      message: { kind: "user", body: followUp },
      idempotencyKey: "activation-failure-follow-up",
    });
    await expect(client.wait(failed)).rejects.toThrow();
    // Before the fix the message vanished here, and Retry re-ran the first turn.
    expect(await userTexts()).toEqual([
      "Start the activation journey.",
      followUp,
    ]);

    const retry = { idempotencyKey: "activation-failure-retry" };
    const resumed = await client.resume(retry);
    // A lost acknowledgement resends the same key and admits nothing new.
    expect((await client.resume(retry)).submissionId).toBe(
      resumed.submissionId,
    );
    await client.wait(resumed);
    const history = await client.history();
    expect(await userTexts()).toEqual([
      "Start the activation journey.",
      followUp,
    ]);
    const answers = history.messages.flatMap((message) =>
      message.role === "assistant"
        ? message.parts.flatMap((part) =>
            part.type === "text" ? [part.text] : [],
          )
        : [],
    );
    expect(answers).toEqual([
      "activation-first-complete",
      "activation-resume-complete",
    ]);
  });

  // Byte budget for opening a long, tool-heavy Thread (src/heavy-history.ts):
  // 40 turns, two 50 KB tool outputs each, and eight outputs of 240 KB to
  // 2 MB. Measures raw JSON bodies only: not compressed size, not browser
  // memory or parse time, which a browser measurement covers separately.
  it("keeps the first history page of a tool-heavy Thread within its byte budget", async () => {
    const projectResponse = await fixtureRequest("/v1/projects", {
      method: "POST",
      headers: { ...authorization, "content-type": "application/json" },
      body: JSON.stringify({ name: "heavy-history" }),
    });
    expect(projectResponse.status).toBe(201);
    const project = await projectResponse.json<{ data: { id: string } }>();
    const queueTurn = async (turn: number) =>
      expect(
        (
          await fixtureRequest(`/__fixture/heavy-turn/${turn}`, {
            method: "POST",
          })
        ).status,
      ).toBe(204);
    const threadId = newThreadId();
    await queueTurn(0);
    const created = await fixtureRequest("/v1/threads", {
      method: "POST",
      headers: { ...authorization, "content-type": "application/json" },
      body: JSON.stringify({
        projectId: project.data.id,
        title: "Heavy history",
        threadId,
        initialMessage: { body: "Heavy turn 0", attachments: [] },
      }),
    });
    expect(created.status).toBe(201);
    const agentPath = `/v1/agents/dx/${threadId}`;
    const client = createFlueClient({
      url: new URL(agentPath, BASE_URL).toString(),
      fetch: fetchFixture,
      headers: authorization,
    });
    for (let attempt = 0; ; attempt += 1) {
      if ((await client.history({ promptLimit: 1 })).settlements.length > 0)
        break;
      if (attempt === 200) throw new Error("The first turn never settled.");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    for (let turn = 1; turn < HEAVY_TURNS; turn += 1) {
      await queueTurn(turn);
      const sent = await client.send({
        message: { kind: "user", body: `Heavy turn ${turn}` },
        idempotencyKey: `heavy-turn-${turn}`,
      });
      await client.wait(sent);
    }

    const read = async (query: string) => {
      const response = await fixtureRequest(`${agentPath}?${query}`, {
        headers: authorization,
      });
      expect(response.status).toBe(200);
      return Buffer.from(await response.arrayBuffer());
    };
    const prompts = (page: Buffer) =>
      (
        JSON.parse(page.toString()) as {
          messages: Array<{
            role: string;
            parts: Array<{ type: string; text?: string }>;
          }>;
        }
      ).messages.flatMap((message) =>
        message.role === "user"
          ? message.parts.flatMap((part) =>
              part.type === "text" && part.text !== undefined
                ? [parseMessageAuthor(part.text).text]
                : [],
            )
          : [],
      );
    // Every page from the newest, following `before` cursors.
    const walk = async (query: string) => {
      const pages: Buffer[] = [];
      let before = "";
      for (;;) {
        const page = await read(`${query}${before}`);
        pages.push(page);
        const cursor = (
          JSON.parse(page.toString()) as { olderCursor: string | null }
        ).olderCursor;
        if (cursor === null) return pages;
        before = `&before=${encodeURIComponent(cursor)}`;
      }
    };
    const all = Array.from(
      { length: HEAVY_TURNS },
      (_, turn) => `Heavy turn ${turn}`,
    );
    const unbounded = await walk("view=history&promptLimit=2");
    // The web client's page: five prompts within 1 MiB (THREAD_HISTORY_PAGE).
    const bounded = await walk(
      `view=history&promptLimit=5&maxBytes=${HISTORY_PAGE_BYTES}`,
    );
    for (const pages of [unbounded, bounded])
      expect(pages.toReversed().flatMap(prompts)).toEqual(all);
    for (const page of bounded)
      expect(
        page.byteLength <= HISTORY_PAGE_BYTES || prompts(page).length === 1,
      ).toBe(true);
    const first = unbounded[0].byteLength;
    const firstBounded = bounded[0].byteLength;
    const artifacts = process.env.DX_HISTORY_BUDGET_ARTIFACTS;
    if (artifacts !== undefined)
      for (const [name, pages] of [
        ["unbounded", unbounded],
        ["bounded", bounded],
      ] as const) {
        mkdirSync(path.join(artifacts, name), { recursive: true });
        for (const [index, page] of pages.entries())
          writeFileSync(path.join(artifacts, name, `page-${index}.json`), page);
      }

    // Pinned: the two-prompt page before the byte budget. Only each tool
    // part's `durationMs` varies between runs, by a digit or two.
    expect(Math.abs(first - UNBOUNDED_FIRST_PAGE_BYTES)).toBeLessThanOrEqual(
      64,
    );
    // The newest two turns exceed the budget, so the page holds the newest
    // turn alone and whole, with its 900 KB tool output.
    expect(prompts(bounded[0])).toEqual(["Heavy turn 39"]);
    // Ceiling: the newest turn of this Thread, 1.0 MiB today.
    expect(firstBounded).toBeLessThanOrEqual(1.1 * 1024 * 1024);
    // Ratio against the unbounded page (0.38 today).
    expect(firstBounded / first).toBeLessThanOrEqual(0.4);
  }, 600_000);

  it("keeps the messages queued behind a running turn when Stop ends it", async () => {
    const first = "Hold this turn open.";
    const threadId = await startScenarioThread("stop-queue", first);
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${threadId}`)
          ).json<{ holding: boolean }>()
        ).holding,
      "the first turn to hold",
    );
    const client = threadClient(threadId);
    const queued = ["First queued message.", "Second queued message."];
    const receipts = [];
    for (const [index, body] of queued.entries())
      receipts.push(
        await client.send({
          message: { kind: "user", body },
          idempotencyKey: `stop-queue-${index}`,
        }),
      );

    await client.abort();
    for (const receipt of receipts)
      await expect(client.wait(receipt)).rejects.toThrow(/abort/i);
    await waitUntil(
      async () =>
        !(
          await (
            await fixtureRequest(`/__fixture/holding/${threadId}`)
          ).json<{ holding: boolean }>()
        ).holding,
      "Stop to release the held turn",
    );

    // Reload: a fresh client reads history from the Durable Object.
    const reloaded = await threadClient(threadId).history();
    // Before the fix only the first message was left.
    expect(textsOf(reloaded, "user")).toEqual([first, ...queued]);
    const outcomes = new Map(
      reloaded.settlements.map(({ submissionId, outcome }) => [
        submissionId,
        outcome,
      ]),
    );
    for (const receipt of receipts)
      expect(outcomes.get(receipt.submissionId)).toBe("aborted");
    expect(textsOf(reloaded, "assistant")).toEqual([]);

    // Stop does not stick: the next message runs.
    const after = await client.send({
      message: { kind: "user", body: "Continue after Stop." },
      idempotencyKey: "stop-queue-after",
    });
    await client.wait(after);
    const continued = await threadClient(threadId).history();
    expect(textsOf(continued, "user")).toEqual([
      first,
      ...queued,
      "Continue after Stop.",
    ]);
    expect(textsOf(continued, "assistant")).toEqual(["after-stop-complete"]);
    writeProof("stop-queue", {
      threadId,
      queuedSubmissionIds: receipts.map(({ submissionId }) => submissionId),
      reloadedAfterStop: {
        userMessages: textsOf(reloaded, "user"),
        settlements: reloaded.settlements,
      },
      afterNextMessage: {
        userMessages: textsOf(continued, "user"),
        assistantMessages: textsOf(continued, "assistant"),
      },
    });
  });

  // Editing an earlier message (dx Thread edit and rewind). Ways it could
  // fail: the removed turns stay in the transcript or the model's context;
  // someone else, or a stale copy of the message, edits it; a running turn
  // keeps running or blocks the edit; the edited message reaches the agent
  // without its edit mark; the edit undoes side effects it must keep.
  it("edits an earlier message: the later turns leave the transcript and the model, side effects stay", async () => {
    const threadId = await startScenarioThread("edit-rewind", "one");
    const settled = async (count: number) =>
      waitUntil(
        async () =>
          (
            await (
              await fixtureRequest(`/__fixture/settlements/${threadId}`)
            ).json<unknown[]>()
          ).length >= count,
        `${count} settled turns`,
        20_000,
      );
    await settled(1);
    // Messages through dx's admission carry their author tag, as in Core.
    const sendAttributed = async (body: string, key: string) => {
      const response = await fixtureRequest(
        `/v1/agents/dx-attributed/${threadId}`,
        {
          method: "POST",
          headers: { ...authorization, "content-type": "application/json" },
          body: JSON.stringify({ kind: "user", body, idempotencyKey: key }),
        },
      );
      expect(response.status).toBe(202);
    };
    await sendAttributed("two", "edit-two");
    await settled(2);
    await sendAttributed("three", "edit-three");
    await settled(3);
    const before = await threadClient(threadId).history();
    expect(textsOf(before, "user")).toEqual(["one", "two", "three"]);
    expect(textsOf(before, "assistant")).toEqual([
      "seen: one",
      "seen: one | two",
      "seen: one | two | three",
    ]);
    const message = (history: FlueHistory, text: string) => {
      const found = history.messages.find(
        (candidate) =>
          candidate.role === "user" &&
          candidate.parts.some(
            (part) =>
              part.type === "text" &&
              parseMessageAuthor(part.text).text === text,
          ),
      );
      const raw = found?.parts.find((part) => part.type === "text");
      if (found === undefined || raw?.type !== "text")
        throw new Error(`No message "${text}".`);
      return { id: found.id, original: raw.text };
    };
    const two = message(before, "two");
    const edit = (
      id: string,
      body: { original: string; body: string; idempotencyKey: string },
    ) =>
      fixtureRequest(`/v1/threads/${threadId}/messages/${id}/edit`, {
        method: "POST",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // A message another person sent is not theirs to edit.
    const notYours = await edit(two.id, {
      original: two.original.replace(
        /user_id="[^"]*"/,
        'user_id="usr_someone-else"',
      ),
      body: "two, edited",
      idempotencyKey: "edit-not-yours",
    });
    expect(notYours.status).toBe(403);
    // A copy that no longer matches the message changes nothing.
    const stale = await edit(two.id, {
      original: two.original.replace(/two$/, "2"),
      body: "two, edited",
      idempotencyKey: "edit-stale",
    });
    expect(stale.status).toBe(409);
    expect(textsOf(await threadClient(threadId).history(), "user")).toEqual([
      "one",
      "two",
      "three",
    ]);

    const edited = await edit(two.id, {
      original: two.original,
      body: "two, edited",
      idempotencyKey: "edit-two-once",
    });
    expect(edited.status).toBe(200);
    await settled(4);
    const after = await threadClient(threadId).history();
    expect(textsOf(after, "user")).toEqual(["one", "two, edited"]);
    expect(textsOf(after, "assistant")).toEqual([
      "seen: one",
      "seen: one | two, edited",
    ]);
    // The agent is told this message replaces an earlier one.
    expect(
      parseMessageAuthor(message(after, "two, edited").original),
    ).toMatchObject({
      edited: true,
    });
    // The removed turn's command ran, and stays run.
    const runs = await (
      await fixtureRequest(`/__fixture/command-runs/${threadId}`)
    ).json<Record<string, number>>();
    expect(runs["edit-side-effect"]).toBe(1);
    // Retrying the same edit converges on it.
    const retried = await edit(two.id, {
      original: two.original,
      body: "two, edited",
      idempotencyKey: "edit-two-once",
    });
    expect(retried.status).toBe(200);
    expect(textsOf(await threadClient(threadId).history(), "user")).toEqual([
      "one",
      "two, edited",
    ]);
    // The old message is gone: editing it again changes nothing.
    const gone = await edit(two.id, {
      original: two.original,
      body: "two, again",
      idempotencyKey: "edit-two-gone",
    });
    expect(gone.status).toBe(409);

    // An edit while a turn runs stops it first.
    await sendAttributed("hold", "edit-hold");
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${threadId}`)
          ).json<{ holding: boolean }>()
        ).holding,
      "the held turn",
    );
    const running = await threadClient(threadId).history();
    const editedTwo = message(running, "two, edited");
    const whileRunning = await edit(editedTwo.id, {
      original: editedTwo.original,
      body: "two, edited again",
      idempotencyKey: "edit-while-running",
    });
    expect(whileRunning.status).toBe(200);
    await settled(6);
    const final = await threadClient(threadId).history();
    expect(textsOf(final, "user")).toEqual(["one", "two, edited again"]);
    expect(textsOf(final, "assistant")).toEqual([
      "seen: one",
      "seen: one | two, edited again",
    ]);
    writeProof("edit-rewind", {
      threadId,
      before: {
        user: textsOf(before, "user"),
        assistant: textsOf(before, "assistant"),
      },
      afterEdit: {
        user: textsOf(after, "user"),
        assistant: textsOf(after, "assistant"),
      },
      afterEditWhileRunning: {
        user: textsOf(final, "user"),
        assistant: textsOf(final, "assistant"),
      },
      commandRuns: runs,
      refused: {
        notYours: notYours.status,
        stale: stale.status,
        gone: gone.status,
      },
    });
  });

  // Deleting a message the agent read (dx Thread delete and rewind). Ways it
  // could fail: the deleted message or the turns after it stay in the
  // transcript or the model's context; something is sent in its place;
  // another person deletes it; the next message reaches the agent without
  // the rewound mark, or every later message keeps it; the delete undoes
  // side effects it must keep.
  // Editing and deleting messages the agent has not read, through dx's queue
  // routes and the real Flue runtime. Ways it could go wrong: an edit moves
  // the message to the back of the queue or stops the turn; a withdrawn
  // message still reaches the model; someone else's message, or one whose
  // text changed, is touched; a retry changes anything twice; the history
  // keeps the old text or the withdrawn message.
  it("edits a waiting message in place and withdraws another; the turn reads only what is left, in order", async () => {
    const threadId = await startScenarioThread(
      "queue-edit",
      "Hold this turn open.",
    );
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${threadId}`)
          ).json<{ holding: boolean }>()
        ).holding,
      "the first turn to hold",
    );
    const call = (path: string, body?: unknown) =>
      fixtureRequest(`/v1/threads/${threadId}/messages${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...authorization, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    for (const [index, body] of ["first", "second", "third"].entries()) {
      const sent = await fixtureRequest(
        `/v1/agents/dx-attributed/${threadId}`,
        {
          method: "POST",
          headers: { ...authorization, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "user",
            body,
            idempotencyKey: `queue-edit-${index}`,
          }),
        },
      );
      expect(sent.status).toBe(202);
    }
    type Queued = { submissionId: string; text: string };
    const queued = async () =>
      (await (await call("/queued")).json<{ data: { messages: Queued[] } }>())
        .data.messages;
    const waiting = await queued();
    expect(waiting.map(({ text }) => text)).toEqual([
      "first",
      "second",
      "third",
    ]);
    const [first, second] = waiting as [Queued, Queued, Queued];

    const edit = { body: "first, edited", idempotencyKey: "queue-edit-k1" };
    const edited = await call(`/queued/${first.submissionId}/edit`, edit);
    expect(edited.status).toBe(200);
    expect((await edited.json<{ data: unknown }>()).data).toEqual({
      outcome: "replaced",
      submissionId: first.submissionId,
    });
    // A retry converges on the same text and the same place.
    expect(
      (await call(`/queued/${first.submissionId}/edit`, edit)).status,
    ).toBe(200);
    const removed = await call(`/queued/${second.submissionId}/delete`, {
      idempotencyKey: "queue-edit-d1",
    });
    expect(removed.status).toBe(200);
    expect((await removed.json<{ data: unknown }>()).data).toEqual({
      outcome: "withdrawn",
    });
    expect(
      (
        await call(`/queued/${second.submissionId}/delete`, {
          idempotencyKey: "queue-edit-d1",
        })
      ).status,
    ).toBe(200);
    const left = await queued();
    expect(left.map(({ text }) => text)).toEqual(["first, edited", "third"]);
    expect(left[0]?.submissionId).toBe(first.submissionId);
    // The turn held through all of it: nothing stopped it.
    expect(
      (
        await (
          await fixtureRequest(`/__fixture/holding/${threadId}`)
        ).json<{ holding: boolean }>()
      ).holding,
    ).toBe(true);

    expect(
      (
        await fixtureRequest(`/__fixture/release/${threadId}`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    await waitUntil(
      async () =>
        (await queued()).length === 0 &&
        textsOf(await threadClient(threadId).history(), "assistant").length > 0,
      "the turn to read what was left",
      20_000,
    );
    const history = await threadClient(threadId).history();
    expect(textsOf(history, "user")).toEqual([
      "Hold this turn open.",
      "first, edited",
      "third",
    ]);
    expect(textsOf(history, "assistant").join(" ")).not.toMatch(/second/);
    expect(
      history.settlements.find(
        ({ submissionId }) => submissionId === second.submissionId,
      )?.outcome,
    ).toBe("aborted");
    writeProof("queue-edit", {
      threadId,
      queuedBefore: waiting.map(({ text }) => text),
      queuedAfter: left.map(({ text }) => text),
      userMessages: textsOf(history, "user"),
      assistantMessages: textsOf(history, "assistant"),
      settlements: history.settlements,
    });
  });

  it("deletes a read message: it and the later turns leave the transcript and the model, the next message is marked", async () => {
    const threadId = await startScenarioThread("delete-rewind", "one");
    const settled = async (count: number) =>
      waitUntil(
        async () =>
          (
            await (
              await fixtureRequest(`/__fixture/settlements/${threadId}`)
            ).json<unknown[]>()
          ).length >= count,
        `${count} settled turns`,
        20_000,
      );
    await settled(1);
    const sendAttributed = async (body: string, key: string) => {
      const response = await fixtureRequest(
        `/v1/agents/dx-attributed/${threadId}`,
        {
          method: "POST",
          headers: { ...authorization, "content-type": "application/json" },
          body: JSON.stringify({ kind: "user", body, idempotencyKey: key }),
        },
      );
      expect(response.status).toBe(202);
    };
    await sendAttributed("two", "delete-two");
    await settled(2);
    await sendAttributed("three", "delete-three");
    await settled(3);
    const before = await threadClient(threadId).history();
    const two = before.messages.find(
      (candidate) =>
        candidate.role === "user" &&
        candidate.parts.some(
          (part) =>
            part.type === "text" &&
            parseMessageAuthor(part.text).text === "two",
        ),
    );
    const original = two?.parts.find((part) => part.type === "text");
    if (two === undefined || original?.type !== "text")
      throw new Error('No message "two".');
    const remove = (body: { original: string; idempotencyKey: string }) =>
      fixtureRequest(`/v1/threads/${threadId}/messages/${two.id}/delete`, {
        method: "POST",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const notYours = await remove({
      original: original.text.replace(
        /user_id="[^"]*"/,
        'user_id="usr_someone-else"',
      ),
      idempotencyKey: "delete-not-yours",
    });
    expect(notYours.status).toBe(403);
    const deleted = await remove({
      original: original.text,
      idempotencyKey: "delete-two-once",
    });
    expect(deleted.status).toBe(200);
    const after = await threadClient(threadId).history();
    expect(textsOf(after, "user")).toEqual(["one"]);
    expect(textsOf(after, "assistant")).toEqual(["seen: one"]);
    // The removed turn's command ran, and stays run.
    const runs = await (
      await fixtureRequest(`/__fixture/command-runs/${threadId}`)
    ).json<Record<string, number>>();
    expect(runs["delete-side-effect"]).toBe(1);
    // Retrying converges: nothing more leaves.
    const retried = await remove({
      original: original.text,
      idempotencyKey: "delete-two-once",
    });
    expect(retried.status).toBe(200);
    expect(textsOf(await threadClient(threadId).history(), "user")).toEqual([
      "one",
    ]);

    // The next message follows "one", marked; the one after is not.
    await sendAttributed("four", "delete-four");
    await settled(4);
    await sendAttributed("five", "delete-five");
    await settled(5);
    const final = await threadClient(threadId).history();
    expect(textsOf(final, "user")).toEqual(["one", "four", "five"]);
    expect(textsOf(final, "assistant")).toEqual([
      "seen: one",
      "seen: one | four",
      "seen: one | four | five",
    ]);
    const tags = final.messages.flatMap((message) =>
      message.role !== "user"
        ? []
        : message.parts.flatMap((part) =>
            part.type === "text" ? [parseMessageAuthor(part.text)] : [],
          ),
    );
    expect(tags.find((tag) => tag.text === "four")).toMatchObject({
      rewound: true,
    });
    expect(tags.find((tag) => tag.text === "five")?.rewound).toBeUndefined();
    writeProof("delete-rewind", {
      threadId,
      before: textsOf(before, "user"),
      afterDelete: textsOf(after, "user"),
      final: {
        user: textsOf(final, "user"),
        assistant: textsOf(final, "assistant"),
      },
      commandRuns: runs,
      refused: { notYours: notYours.status },
    });
  });

  // An edit's first model call must repeat what the replaced turn sent up to
  // the edited message, byte for byte, so the provider's prompt cache still
  // holds the conversation the edit keeps. Ways it could fail: the rewind
  // leaves a marker in the history; the system prompt is composed again with
  // the workspace the removed turn changed (here, a file it wrote at the
  // root); tools come back in another order; the kept messages are rendered
  // again with new metadata. A normal next turn has the same constraint.
  it("sends the model the same request up to an edited message, after a turn that changed the workspace", async () => {
    const threadId = await startScenarioThread("edit-cache", "one");
    const settled = async (count: number) =>
      waitUntil(
        async () =>
          (
            await (
              await fixtureRequest(`/__fixture/settlements/${threadId}`)
            ).json<unknown[]>()
          ).length >= count,
        `${count} settled turns`,
        20_000,
      );
    await settled(1);
    const send = async (body: string, key: string) => {
      const response = await fixtureRequest(
        `/v1/agents/dx-attributed/${threadId}`,
        {
          method: "POST",
          headers: { ...authorization, "content-type": "application/json" },
          body: JSON.stringify({ kind: "user", body, idempotencyKey: key }),
        },
      );
      expect(response.status).toBe(202);
    };
    await send("two", "cache-two");
    await settled(2);
    await send("three", "cache-three");
    await settled(3);
    const before = await threadClient(threadId).history();
    const two = before.messages.find(
      (candidate) =>
        candidate.role === "user" &&
        candidate.parts.some(
          (part) =>
            part.type === "text" &&
            parseMessageAuthor(part.text).text === "two",
        ),
    );
    const original = two?.parts.find((part) => part.type === "text");
    if (two === undefined || original?.type !== "text")
      throw new Error("No second message.");
    const edited = await fixtureRequest(
      `/v1/threads/${threadId}/messages/${two.id}/edit`,
      {
        method: "POST",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify({
          original: original.text,
          body: "two, edited",
          idempotencyKey: "cache-edit",
        }),
      },
    );
    expect(edited.status).toBe(200);
    await settled(4);
    const calls = await (
      await fixtureRequest("/__fixture/model-requests")
    ).json<
      Array<{ systemPrompt: string; tools: string; messages: string[] }>
    >();
    // One, two (a write, then its answer), three, and the edited two.
    expect(calls).toHaveLength(5);
    const [, replaced, afterWrite, nextTurn, edit] = calls as [
      (typeof calls)[number],
      (typeof calls)[number],
      (typeof calls)[number],
      (typeof calls)[number],
      (typeof calls)[number],
    ];
    // The edit's call: the replaced call's system prompt and tools, and its
    // messages up to the edited one, then the edited message. pi carries the
    // system prompt as the leading system message; the workspace it lists is
    // the one the conversation started in, without the file the removed
    // turn wrote.
    const leading = JSON.parse(edit.messages[0] ?? "{}") as {
      role?: string;
      content?: string;
    };
    expect(leading.role).toBe("system");
    expect(leading.content).toContain("Working directory: /home/user");
    expect(leading.content).not.toContain("edit-cache-kept.txt");
    expect(edit.systemPrompt).toBe(replaced.systemPrompt);
    expect(edit.tools).toBe(replaced.tools);
    const kept = replaced.messages.length - 1;
    expect(edit.messages.slice(0, kept)).toEqual(
      replaced.messages.slice(0, kept),
    );
    expect(edit.messages).toHaveLength(kept + 1);
    const last = JSON.parse(edit.messages[kept] ?? "{}") as {
      content: string | Array<{ type: string; text?: string }>;
    };
    expect(
      parseMessageAuthor(
        typeof last.content === "string"
          ? last.content
          : (last.content[0]?.text ?? ""),
      ).text,
    ).toBe("two, edited");
    // A normal next turn after the write keeps its prefix the same way.
    expect(nextTurn.systemPrompt).toBe(afterWrite.systemPrompt);
    expect(nextTurn.messages.slice(0, afterWrite.messages.length)).toEqual(
      afterWrite.messages,
    );
    writeProof("edit-cache", {
      threadId,
      systemMessageBytes: leading.content?.length,
      keptMessages: kept,
      sameKeptPrefix:
        edit.messages.slice(0, kept).join("\n") ===
        replaced.messages.slice(0, kept).join("\n"),
      sameTools: edit.tools === replaced.tools,
    });
  });

  // #1668: archiving a Thread mid-turn stopped its Orb but not its agent.
  // The running turn failed once the Orb was gone, and every message queued
  // behind it failed with it, each saying the Thread's plan was removed.
  it("ends the running turn and the messages queued behind it as stopped when the Thread is archived, and runs the next message once restored", async () => {
    const first = "Hold this turn open until archived.";
    const threadId = await startScenarioThread("archive-queue", first);
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${threadId}`)
          ).json<{ holding: boolean }>()
        ).holding,
      "the first turn to hold",
    );
    const client = threadClient(threadId);
    const queued = ["First message queued before archive.", "Second one."];
    const receipts = [];
    for (const [index, body] of queued.entries())
      receipts.push(
        await client.send({
          message: { kind: "user", body },
          idempotencyKey: `archive-queue-${index}`,
        }),
      );

    const archive = (archived: boolean) =>
      fixtureRequest(`/v1/threads/${threadId}/archive`, {
        method: "PATCH",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify({ archived }),
      });
    // The fixture has no Orb provider to stop (503); the archive commits.
    await archive(true);
    for (const receipt of receipts)
      await expect(client.wait(receipt)).rejects.toThrow(/abort/i);
    await waitUntil(
      async () =>
        !(
          await (
            await fixtureRequest(`/__fixture/holding/${threadId}`)
          ).json<{ holding: boolean }>()
        ).holding,
      "archive to release the held turn",
    );
    const archivedHistory = await threadClient(threadId).history();
    const outcomes = new Map(
      archivedHistory.settlements.map(({ submissionId, outcome }) => [
        submissionId,
        outcome,
      ]),
    );
    // Before the fix nothing was settled here: the turn kept holding.
    for (const receipt of receipts)
      expect(outcomes.get(receipt.submissionId)).toBe("aborted");
    expect(
      archivedHistory.settlements.filter(({ outcome }) => outcome === "failed"),
    ).toEqual([]);
    expect(textsOf(archivedHistory, "user")).toEqual([first, ...queued]);

    // Restored, nothing stale is left queued: the next message runs alone.
    expect((await archive(false)).status).toBe(200);
    const after = await client.send({
      message: { kind: "user", body: "Continue after restore." },
      idempotencyKey: "archive-queue-after",
    });
    await client.wait(after);
    const continued = await threadClient(threadId).history();
    expect(textsOf(continued, "user")).toEqual([
      first,
      ...queued,
      "Continue after restore.",
    ]);
    expect(textsOf(continued, "assistant")).toEqual(["after-restore-complete"]);
    writeProof("archive-queue", {
      threadId,
      queuedSubmissionIds: receipts.map(({ submissionId }) => submissionId),
      afterArchive: {
        userMessages: textsOf(archivedHistory, "user"),
        settlements: archivedHistory.settlements,
      },
      afterRestore: {
        userMessages: textsOf(continued, "user"),
        assistantMessages: textsOf(continued, "assistant"),
      },
    });
  });

  // #1584: thr_6352fb61 looked stuck after a Stop that a running turn did not
  // honor. Flue settles such a Stop after its grace period; this keeps it so
  // for a tool that ignores Stop and for an activation that hangs, as one did
  // against a wedged Orb, which Flue terminates as `abort_unhonored`.
  it("settles a Stop that a hung tool or a hung activation never honors, so the next message runs", async () => {
    const first = "Run the command that ignores Stop.";
    const threadId = await startScenarioThread("stop-deaf", first);
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${threadId}`)
          ).json<{ holding: boolean }>()
        ).holding,
      "the command that ignores Stop to start",
      30_000,
    );
    const client = threadClient(threadId);
    const within = <A>(promise: Promise<A>, what: string) =>
      Promise.race([
        promise,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error(`${what} took over 150 s.`)),
            150_000,
          ),
        ),
      ]);

    const firstStoppedAt = Date.now();
    await client.abort();
    await within(
      waitUntil(
        async () => (await client.history()).settlements.length > 0,
        "the stopped turn to settle",
        150_000,
      ),
      "Settling the hung tool's turn",
    );
    const toolStopSettledMs = Date.now() - firstStoppedAt;

    expect(
      (
        await fixtureRequest(`/__fixture/hang-next-activation/${threadId}`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    const hung = await client.send({
      message: { kind: "user", body: "Hang in activation." },
      idempotencyKey: "stop-deaf-hung",
    });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const secondStoppedAt = Date.now();
    await client.abort();
    await within(
      expect(client.wait(hung)).rejects.toThrow(/abort/i),
      "Settling the hung activation",
    );
    const activationStopSettledMs = Date.now() - secondStoppedAt;

    const after = await client.send({
      message: { kind: "user", body: "Continue after the unhonored Stop." },
      idempotencyKey: "stop-deaf-after",
    });
    await within(client.wait(after), "The next message");
    const history = await threadClient(threadId).history();
    expect(textsOf(history, "user")).toEqual([
      first,
      "Hang in activation.",
      "Continue after the unhonored Stop.",
    ]);
    expect(textsOf(history, "assistant")).toEqual(["after-deaf-stop-complete"]);
    const outcomes = history.settlements.map(({ outcome }) => outcome);
    expect(outcomes.slice(0, 2)).toEqual(["aborted", "aborted"]);
    writeProof("stop-unhonored", {
      threadId,
      toolStopSettledMs,
      activationStopSettledMs,
      settlements: history.settlements,
      userMessages: textsOf(history, "user"),
      assistantMessages: textsOf(history, "assistant"),
    });
  }, 480_000);

  // Waits out the real two-minute unready deadline; nothing is faked but
  // the storage failure.
  it("fails a message that never becomes ready within minutes, so the next message runs", async () => {
    const first = "Start the unready journey.";
    const threadId = await startScenarioThread("unready", first);
    const client = threadClient(threadId);
    await waitUntil(
      async () => (await client.history()).settlements.length > 0,
      "the first turn to settle",
    );
    expect(
      (
        await fixtureRequest("/__fixture/poison-attachments", {
          method: "POST",
        })
      ).status,
    ).toBe(204);

    const poisonedAt = Date.now();
    await expect(
      client.send({
        message: {
          kind: "user",
          body: "This message can never be prepared.",
          attachments: [
            {
              type: "image",
              mimeType: "image/png",
              data: POISONED_IMAGE_BASE64,
              filename: "poisoned.png",
            },
          ],
        },
        idempotencyKey: "unready-poisoned",
      }),
    ).rejects.toThrow();
    const followUpText = "Run once the poisoned message fails.";
    const followUp = await client.send({
      message: { kind: "user", body: followUpText },
      idempotencyKey: "unready-follow-up",
    });

    // Control: the follow-up waits behind the unready message at first.
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    expect(
      (await client.history()).settlements.map(
        ({ submissionId }) => submissionId,
      ),
    ).not.toContain(followUp.submissionId);

    // Before the fix the deadline was the seven-day run limit.
    await Promise.race([
      client.wait(followUp),
      new Promise((_resolve, reject) =>
        setTimeout(
          () => reject(new Error("The follow-up did not run within 200 s.")),
          200_000,
        ),
      ),
    ]);
    const ranAfterMs = Date.now() - poisonedAt;
    // Two minutes, plus up to one 30 s heartbeat.
    expect(ranAfterMs).toBeGreaterThanOrEqual(120_000);
    expect(ranAfterMs).toBeLessThan(165_000);

    const settled = await (
      await fixtureRequest(`/__fixture/settlements/${threadId}`)
    ).json<
      Array<{
        submissionId: string;
        outcome: string;
        error?: string;
        at: number;
      }>
    >();
    const poisoned = settled.find(
      ({ outcome, submissionId }) =>
        outcome === "failed" && submissionId !== followUp.submissionId,
    );
    expect(poisoned?.error).toBe(
      `Submission could not be prepared to run within 2 minutes: ${POISON_FAILURE}`,
    );
    const history = await threadClient(threadId).history();
    expect(textsOf(history, "user")).toEqual([first, followUpText]);
    expect(textsOf(history, "assistant")).toEqual([
      "unready-first-complete",
      "unready-follow-up-complete",
    ]);
    writeProof("unready-deadline", {
      threadId,
      followUpSubmissionId: followUp.submissionId,
      followUpRanAfterMs: ranAfterMs,
      settlements: settled.map(({ at, ...rest }) => ({
        ...rest,
        msAfterPoisonedSend: at - poisonedAt,
      })),
      userMessages: textsOf(history, "user"),
      assistantMessages: textsOf(history, "assistant"),
    });
  }, 240_000);
  // #1770: a reply whose tool calls shared one ID ran both calls, the
  // conversation stream rejected the batch, and every later message failed.
  it("retries a reply whose tool calls share an ID without running them, and takes the next message", async () => {
    const threadId = await startScenarioThread(
      "duplicate-tool-calls",
      "Run the duplicate tool-call scenario.",
    );
    const client = threadClient(threadId);
    const commandRuns = async () =>
      (await fixtureRequest(`/__fixture/command-runs/${threadId}`)).json<
        Record<string, number>
      >();
    await waitUntil(
      async () => (await client.history()).settlements.length > 0,
      "the first turn to settle",
      30_000,
    );
    const first = await threadClient(threadId).history();
    // Before the fix this turn failed with the conversation stream contract.
    expect(first.settlements.map(({ outcome }) => outcome)).toEqual([
      "completed",
    ]);
    expect(textsOf(first, "assistant")).toEqual(["duplicate-retry-complete"]);
    // Neither duplicate call ran; the retried reply's one call ran once.
    expect(await commandRuns()).toEqual({ retried: 1 });

    const after = await client.send({
      message: { kind: "user", body: "Continue after the retry." },
      idempotencyKey: "duplicate-tool-calls-after",
    });
    await client.wait(after);
    const continued = await threadClient(threadId).history();
    expect(textsOf(continued, "assistant")).toEqual([
      "duplicate-retry-complete",
      "after-duplicate-complete",
    ]);
    expect(await commandRuns()).toEqual({ retried: 1 });
    writeProof("duplicate-tool-calls", {
      threadId,
      firstTurn: {
        settlements: first.settlements,
        assistantMessages: textsOf(first, "assistant"),
      },
      nextMessage: {
        userMessages: textsOf(continued, "user"),
        assistantMessages: textsOf(continued, "assistant"),
      },
      commandRuns: await commandRuns(),
    });
  });

  // #1770 (11-27 and 12-02): a reply asked for four
  // and five images at once, and the Durable Object reset while one was
  // stored. Pi answered the error with a failure reply, Flue wrote it on the
  // open batch, and the reducer refused it ("Cannot advance the conversation
  // while a tool batch is uncommitted"), hiding the error that stopped the run.
  it("fails a run whose tool batch breaks mid-way with that error, writes nothing on the open batch, and takes the next message", async () => {
    expect(
      (
        await fixtureRequest("/__fixture/poison-attachments", {
          method: "POST",
        })
      ).status,
    ).toBe(204);
    const threadId = await startScenarioThread(
      "interrupted-tool-batch",
      "View four images.",
    );
    const client = threadClient(threadId);
    await waitUntil(
      async () => (await client.history()).settlements.length > 0,
      "the interrupted turn to settle",
      60_000,
    );
    const next = await client.send({
      message: { kind: "user", body: "Go on." },
      idempotencyKey: "interrupted-tool-batch-next",
    });
    await client.wait(next);
    const history = await client.history();
    const requests = await (
      await fixtureRequest("/__fixture/model-requests")
    ).json<Array<{ messages: string[] }>>();
    const lastRequest = requests.at(-1);
    const proof = {
      threadId,
      settlements: await (
        await fixtureRequest(`/__fixture/settlements/${threadId}`)
      ).json<Array<{ outcome: string; error?: string }>>(),
      flueLogs: await (
        await fixtureRequest(`/__fixture/flue-logs/${threadId}`)
      ).json<Array<{ level: string; message: string; attributes?: unknown }>>(),
      assistantMessages: textsOf(history, "assistant"),
      toolRuns: await (
        await fixtureRequest(`/__fixture/command-runs/${threadId}`)
      ).json<Record<string, number>>(),
      toolResultsSent: (lastRequest?.messages ?? [])
        .map(
          (message) =>
            JSON.parse(message) as {
              role: string;
              toolCallId?: string;
              isError?: boolean;
            },
        )
        .filter(({ role }) => role === "toolResult")
        .map(({ toolCallId, isError }) => ({ toolCallId, isError })),
    };
    writeProof("interrupted-tool-batch", proof);
    // Before the fix: the failure reply was written on the open batch and
    // refused, and that refusal replaced the storage error.
    expect(
      proof.flueLogs.filter(({ message }) =>
        message.includes("canonical conversation record was rejected"),
      ),
    ).toEqual([]);
    expect(proof.settlements.map(({ outcome }) => outcome)).toEqual([
      "failed",
      "completed",
    ]);
    // Every call ran once; the next message sent the batch whole, the one
    // whose image never stored as an error.
    expect(proof.toolRuns).toEqual({
      "image one": 1,
      "image two": 1,
      "image poisoned": 1,
      "image four": 1,
    });
    expect(proof.toolResultsSent.map(({ toolCallId }) => toolCallId)).toEqual([
      "call_image_one",
      "call_image_two",
      "call_image_poisoned",
      "call_image_four",
    ]);
    expect(
      proof.toolResultsSent.find(
        ({ toolCallId }) => toolCallId === "call_image_poisoned",
      )?.isError,
    ).toBe(true);
    expect(proof.assistantMessages).toEqual(["after-interrupted-batch"]);
  }, 90_000);

  // thr_71d32d94: GitHub Copilot serving Gemini answered a 262,123-token
  // request mid-loop with an empty reply that reported usage. Only zero-usage
  // replies counted as empty, so the turn settled on it: the agent stopped
  // mid-task, said nothing, and waited until the person woke it.
  it("asks again after an empty reply that reports usage, and finishes the turn's work", async () => {
    const threadId = await startScenarioThread(
      "empty-reply-with-usage",
      "Run the empty-reply scenario.",
    );
    const client = threadClient(threadId);
    const commandRuns = async () =>
      (await fixtureRequest(`/__fixture/command-runs/${threadId}`)).json<
        Record<string, number>
      >();
    await waitUntil(
      async () => (await client.history()).settlements.length > 0,
      "the turn to settle",
      60_000,
    );
    const history = await client.history();
    const requests = await (
      await fixtureRequest("/__fixture/model-requests")
    ).json<unknown[]>();
    const proof = {
      threadId,
      settlements: history.settlements,
      assistantMessages: textsOf(history, "assistant"),
      commandRuns: await commandRuns(),
      modelRequests: requests.length,
      modelTurns: await (
        await fixtureRequest(`/__fixture/model-turns/${threadId}`)
      ).json<
        Array<{
          isError: boolean;
          outputBlocks: number;
          usage?: { input: number; output: number };
          error?: string;
        }>
      >(),
    };
    writeProof("empty-reply-with-usage", proof);
    // The second call answered with nothing yet reported usage, the
    // production reply's shape.
    expect(proof.modelTurns[1]).toMatchObject({ outputBlocks: 0 });
    expect(proof.modelTurns[1]?.usage?.input).toBeGreaterThan(0);
    // Before the fix: settled "completed" with no assistant text, and the
    // command after the empty reply never ran.
    expect(proof.settlements.map(({ outcome }) => outcome)).toEqual([
      "completed",
    ]);
    expect(proof.assistantMessages).toEqual(["empty-reply-recovered"]);
    expect(proof.commandRuns).toEqual({ "before-empty": 1, "after-empty": 1 });
    expect(proof.modelRequests).toBe(4);
  }, 90_000);

  // #1934: after a storage reset, a turn whose attempts were used up kept
  // failing to write its ending, and every wake opened a full agent session
  // to retry it: about 35 wakes a minute for 3.5 hours, each reading the
  // long Thread again, until someone pressed Stop.
  it("gives up on a recovery that keeps failing on a long Thread, says so, and takes the next message", async () => {
    const threadId = await startScenarioThread(
      "recovery-loop",
      "Build a long history.",
    );
    const client = threadClient(threadId);
    await waitUntil(
      async () => (await client.history()).settlements.length > 0,
      "the long first turn to settle",
      240_000,
    );
    const shape = await (
      await fixtureRequest(`/__fixture/recovery/shape/${threadId}`)
    ).json<{
      batches: number;
      historyEntries: number;
      checkpointOffset: string | null;
    }>();
    expect(shape.historyEntries).toBeGreaterThan(5_000);

    const wedged = await client.send({
      message: { kind: "user", body: "Hold this turn open." },
      idempotencyKey: "recovery-loop-wedged",
    });
    await waitUntil(
      async () =>
        (
          await (
            await fixtureRequest(`/__fixture/holding/${threadId}`)
          ).json<{ holding: boolean }>()
        ).holding,
      "the second turn to hold",
    );
    const wedge = await (
      await fixtureRequest(`/__fixture/recovery/wedge/${threadId}`, {
        method: "POST",
      })
    ).json<{ submissionId: string } | null>();
    expect(wedge?.submissionId).toBe(wedged.submissionId);
    const wedgedAt = Date.now();

    type Wake = {
      instance: number;
      at: number;
      durationMs: number;
      rowsRead: number;
      rowsWritten: number;
      failedAppends: number;
    };
    const wakes = async () =>
      (
        await (
          await fixtureRequest(`/__fixture/recovery/wakes/${threadId}`)
        ).json<{ instances: number; wakes: Wake[] }>()
      ).wakes.filter(({ at }) => at >= wedgedAt);
    const row = async () =>
      (
        await fixtureRequest(
          `/__fixture/recovery/submission/${threadId}/${wedged.submissionId}`,
        )
      ).json<{ status: string; error: string | null } | null>();
    const RECOVERY_WINDOW_MS = 60_000;
    let ending = await row();
    while (
      ending?.status !== "settled" &&
      Date.now() < wedgedAt + RECOVERY_WINDOW_MS
    ) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      ending = await row();
    }
    const settledAt = Date.now();
    // Recovery that gave up wakes no more: nothing retries the dead turn.
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    const observed = await wakes();
    const retries = observed.filter(({ failedAppends }) => failedAppends > 0);
    // What dx heard: Flue's live settlement, which drives the Thread's
    // activity and notifications.
    const settlements = await (
      await fixtureRequest(`/__fixture/settlements/${threadId}`)
    ).json<Array<{ submissionId: string; outcome: string; error?: string }>>();
    const proof = {
      threadId,
      shape,
      wedgedSubmissionId: wedged.submissionId,
      ending,
      settledAfterMs: settledAt - wedgedAt,
      reported: settlements.filter(
        ({ submissionId }) => submissionId === wedged.submissionId,
      ),
      retries: retries.map(({ at, rowsRead, rowsWritten, durationMs }) => ({
        afterMs: at - wedgedAt,
        rowsRead,
        rowsWritten,
        durationMs,
      })),
      totals: {
        wakes: observed.length,
        rowsRead: observed.reduce((sum, wake) => sum + wake.rowsRead, 0),
        rowsWritten: observed.reduce((sum, wake) => sum + wake.rowsWritten, 0),
      },
      wakes: observed.map((wake) => ({ ...wake, at: wake.at - wedgedAt })),
    };
    writeProof("recovery-loop", proof);

    // Before the fix the turn never ended: a fresh object every second ran
    // the same failing recovery, 70 times in this window.
    expect(ending).toMatchObject({
      status: "settled",
      error: expect.stringMatching(/could not be recovered after 4 tries/),
    });
    expect(proof.reported).toEqual([
      expect.objectContaining({
        outcome: "failed",
        error: expect.stringMatching(/could not be recovered/),
      }),
    ]);
    // Four tries, then one last attempt to write the ending, then nothing.
    expect(retries.length).toBeLessThanOrEqual(5);
    expect(
      observed
        .filter(({ at }) => at > settledAt)
        .every(({ failedAppends }) => failedAppends === 0),
    ).toBe(true);
    // Tries back off: 1, 2 and 4 s apart (the fixture's policy).
    const tries = retries.slice(0, 4).map(({ at }) => at);
    const gaps = tries.flatMap((at, index) =>
      index === 0 ? [] : [at - (tries[index - 1] ?? at)],
    );
    expect(gaps).toHaveLength(3);
    for (const [index, gap] of gaps.entries())
      expect(gap).toBeGreaterThanOrEqual(1_000 * 2 ** index - 250);

    await (
      await fixtureRequest(`/__fixture/recovery/heal/${threadId}`, {
        method: "POST",
      })
    ).body?.cancel();
    const after = await client.send({
      message: { kind: "user", body: "Continue after recovery gave up." },
      idempotencyKey: "recovery-loop-after",
    });
    await client.wait(after);
    const continued = await threadClient(threadId).history();
    expect(textsOf(continued, "assistant").at(-1)).toBe(
      "after-recovery-complete",
    );
  }, 420_000);
});
