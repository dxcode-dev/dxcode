import { env } from "cloudflare:test";
import type { PluginTarget } from "@dx/domain";
import { describe, expect, it } from "vitest";
import { install, recordOf, runJob, stored } from "./plugin-code-fixture.js";

/**
 * Checked exports (wiki/plugin-events-design.md, "Typed exports"), end to
 * end through the manifest reader, real Dynamic Workers, and
 * `ctx.plugins.call`. Ways it could fail, each checked below:
 *
 * - arguments outside the export's `input` reach its code;
 * - an export installed with the old `inputSchema` stops answering, or is
 *   not checked;
 * - an answer outside `output` is lost to the caller, so a caller that
 *   retries makes the export act twice;
 * - an `input` dx cannot check is installed as if it were checked, or an
 *   old `inputSchema` dx cannot check stops the export.
 */

const person = "exports-person";
const WORD = {
  type: "object",
  required: ["word"],
  properties: { word: { type: "string" } },
};

const callee = (
  name: string,
  exportsList: ReadonlyArray<Readonly<Record<string, unknown>>>,
) => ({
  name,
  block: { exports: exportsList },
  code: `export default (dx) => {
  dx.expose({
    echo: async (args, ctx) => {
      await ctx.storage.set("ran:" + JSON.stringify(args), true);
      return { echoed: args?.word };
    },
    wrong: async () => ({ echoed: 42 }),
  });
};`,
});

/** Calls what its `job.run` payload's plan lists, and keeps each answer. */
const caller = {
  name: "exports-caller",
  block: {
    schedules: [{ name: "tick", every: "1h" }],
    permissions: {
      plugins: ["exports-old", "exports-typed", "exports-unchecked"],
    },
  },
  code: `export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    const out = [];
    for (const [plugin, fn, args] of event.plan ?? []) {
      try { out.push({ value: await ctx.plugins.call(plugin, fn, args) }); }
      catch (error) { out.push({ refused: String(error.code ?? error.message) }); }
    }
    await ctx.storage.set("answers", out);
  });
};`,
};

describe("checked exports", () => {
  it("refuses arguments outside input, keeps old inputSchema exports, and returns answers outside output", async () => {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    )
      .bind(person, person, `${person}@example.test`)
      .run();
    const mine = { scope: "personal", id: person } as PluginTarget;
    const ids = {
      old: await install(
        callee("exports-old", [
          { name: "echo", description: "Echoes.", inputSchema: WORD },
        ]),
        mine,
        person,
      ),
      typed: await install(
        callee("exports-typed", [
          {
            name: "echo",
            description: "Echoes.",
            input: WORD,
            output: {
              type: "object",
              properties: { echoed: { type: "string" } },
            },
          },
          {
            name: "wrong",
            description: "Answers outside its output.",
            output: {
              type: "object",
              properties: { echoed: { type: "string" } },
            },
          },
        ]),
        mine,
        person,
      ),
      unchecked: await install(
        callee("exports-unchecked", [
          {
            name: "echo",
            description: "Echoes.",
            inputSchema: {
              type: "object",
              properties: { word: { type: "string", pattern: "^a" } },
            },
          },
        ]),
        mine,
        person,
      ),
      caller: await install(caller, mine, person),
    };
    const principal = { scope: "personal", targetId: person } as const;

    // The old key reads as input, and a stored version written before the
    // rename decodes the same way.
    const old = await recordOf(principal, "exports-old");
    expect(old.code.exports?.[0]?.input).toEqual(WORD);

    await runJob(await recordOf(principal, "exports-caller"), person, [
      ["exports-old", "echo", { word: "hi" }],
      ["exports-old", "echo", {}],
      ["exports-typed", "echo", { word: "yo" }],
      ["exports-typed", "echo", { word: 7 }],
      ["exports-typed", "wrong", {}],
      ["exports-unchecked", "echo", { word: "b" }],
    ]);
    const answers = await stored(ids.caller, "answers");
    expect(answers).toEqual([
      { value: { echoed: "hi" } },
      { refused: "bad-input" },
      { value: { echoed: "yo" } },
      { refused: "bad-input" },
      { value: { echoed: 42 } },
      { value: { echoed: "b" } },
    ]);
    // A refused call never ran the export.
    expect(await stored(ids.old, "ran:{}")).toBeUndefined();
    expect(await stored(ids.typed, 'ran:{"word":7}')).toBeUndefined();
    // The answer outside output was audited.
    const mismatch = await env.DB.prepare(
      `SELECT detail_json FROM plugin_audit
        WHERE plugin_id = ?1 AND action = 'plugin.call'
          AND detail_json LIKE '%outputMismatch%'`,
    )
      .bind(ids.caller)
      .first<{ detail_json: string }>();
    expect(mismatch?.detail_json).toMatch(/Expected string/);
  });

  it("refuses at install an input dx cannot check", async () => {
    await expect(
      install(
        callee("exports-pattern", [
          {
            name: "echo",
            description: "Echoes.",
            input: { type: "string", pattern: "^a" },
          },
        ]),
        { scope: "personal", id: person } as PluginTarget,
        person,
      ),
    ).rejects.toThrow();
  });
});
