import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createFlueClient } from "@flue/sdk";
import { describe, expect, it } from "vitest";
import {
  type ClaudeCodeCall,
  OUTPUT_CHARS,
} from "./src/claude-code-history.js";

const fixtureUrl = process.env.DX_LIFECYCLE_FIXTURE_URL;
if (fixtureUrl === undefined)
  throw new Error("Lifecycle fixture URL is missing.");
const BASE_URL = new URL(fixtureUrl);
const authorization = {
  authorization: "Bearer dxu_fixture-token-0000000000000000000",
};
const fixtureRequest = (path: string, init?: RequestInit) =>
  fetch(new Request(new URL(path, BASE_URL), init));
const json = (body: unknown) => ({
  method: "POST",
  headers: { ...authorization, "content-type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * #3039: a Claude Code Thread is never compacted, so Flue's model context was
 * its whole history, and every message and command output it ever recorded
 * stayed in the Durable Object's memory until a long run crossed its 128 MB
 * limit. Claude Code reads only the turn before the latest one and the
 * earlier conversation a new session is told (60,000 characters). Each turn
 * here sends a long message and runs a command with a long output.
 */
describe("a long Claude Code Thread of commands with long output", () => {
  const LONG_TURNS = 14;
  /** About 10,000 characters a message, so the budget holds about six turns. */
  const filler = "context ".repeat(1_250);

  it("gives Claude Code only the turns it reads, and keeps the latest command outputs whole", async () => {
    const project = await fixtureRequest(
      "/v1/projects",
      json({ name: "claude-code-long-output-lifecycle" }),
    );
    expect(project.status).toBe(201);
    const projectId = (await project.json<{ data: { id: string } }>()).data.id;
    const created = await fixtureRequest(
      "/v1/threads",
      json({ projectId, title: "Long test runs" }),
    );
    expect(created.status).toBe(201);
    const threadId = (await created.json<{ data: { id: string } }>()).data.id;
    const client = createFlueClient({
      url: new URL(`/v1/agents/claude-code/${threadId}`, BASE_URL).toString(),
      fetch: fetch.bind(globalThis),
      headers: authorization,
    });
    for (let turn = 1; turn <= LONG_TURNS; turn += 1)
      await client.wait(
        await client.send({
          message: {
            kind: "user",
            body: `Run the command of turn ${turn}\n${filler}`,
          },
          idempotencyKey: `claude-code-long-output-${turn}`,
        }),
      );
    const calls = (
      await (
        await fixtureRequest("/__fixture/claude-code-calls")
      ).json<ClaudeCodeCall[]>()
    )
      // Only this Thread's calls: other Claude Code cases run beside it.
      .filter(({ lastUser }) => lastUser.startsWith("Run the command"));
    // Two calls a turn: run the command, then answer.
    expect(calls).toHaveLength(LONG_TURNS * 2);
    const directory = process.env.DX_CLAUDE_CODE_HISTORY_ARTIFACTS;
    if (directory !== undefined) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        path.join(directory, "long-output-calls.json"),
        `${JSON.stringify(
          {
            turns: LONG_TURNS,
            outputChars: OUTPUT_CHARS,
            calls: calls.map(({ messages, outputs }) => ({
              messages,
              outputs,
            })),
          },
          null,
          2,
        )}\n`,
      );
    }
    const last = calls.at(-1);
    if (last === undefined) throw new Error("Claude Code was never called.");
    // Before the fix the last call held all fourteen outputs. Now it holds
    // the latest ones only, its own turn's and the turn before it among them.
    expect(last.outputs.length).toBeLessThan(LONG_TURNS / 2 + 2);
    expect(last.outputs).toContain(LONG_TURNS);
    expect(last.outputs).toContain(LONG_TURNS - 1);
    expect(last.outputs).not.toContain(1);
    // The window moves with the Thread: no call holds more than the last call.
    for (const call of calls)
      expect(call.outputs.length).toBeLessThanOrEqual(last.outputs.length + 1);
  }, 180_000);
});
