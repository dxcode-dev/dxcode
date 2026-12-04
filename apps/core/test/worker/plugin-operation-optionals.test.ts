import { env } from "cloudflare:test";
import { type PluginBundleCode, PluginOperationRefusal } from "@dx/domain";
import {
  PLUGIN_LIMITS,
  PLUGIN_OPERATIONS,
  type PluginCallGrants,
  type PluginRuntime,
} from "@dxcode/plugin-api";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import type { PluginInstallRecord } from "../../src/plugins/worker-host/host.js";
import {
  dispatchPluginOperation,
  type OperationCall,
} from "../../src/plugins/worker-host/operations.js";
import { PluginRefused } from "../../src/plugins/worker-host/refusal.js";
import type { ThreadsLayer } from "../../src/threads/threads.js";

/**
 * Every operation in the table, dispatched through Core's dispatcher with
 * `null` in each optional field, reaches its binding with those fields left
 * out (wiki/plugin-api-design.md, "How an operation is defined"). Plugin
 * code writes `{ projectId: null }` for "no Project"; a binding that sees
 * the null decodes or compares it as a value and refuses what the table
 * allows.
 *
 * Ways it could fail: the dispatcher checks a cleaned copy of the input
 * but hands the binding the input as sent, for some runtimes; a nested
 * object's optional field keeps its null; a new operation's binding reads
 * the raw input; a sample the schema refuses never reaches its binding, so
 * its nulls go unchecked while the test still passes. Each binding is a
 * stub here that records what it got, so the check covers the whole table
 * without running any operation, and every sample must reach it.
 */

type Ast = {
  readonly _tag?: string;
  readonly propertySignatures?: ReadonlyArray<{
    readonly name: unknown;
    readonly type?: Ast & {
      readonly context?: { readonly isOptional?: boolean };
    };
  }>;
  readonly types?: ReadonlyArray<Ast>;
  readonly elements?: ReadonlyArray<Ast>;
  readonly rest?: ReadonlyArray<Ast>;
  readonly literal?: unknown;
};

/** The members of a union a value may take, null and undefined aside. */
const membersOf = (ast: Ast) =>
  (ast.types ?? []).filter(
    ({ _tag }) => _tag !== "Null" && _tag !== "Undefined",
  );

/**
 * A value the schema takes, with each optional field `null`, or, for an
 * optional object when `deep`, that object with its own optional fields
 * `null`. Every union takes its `member`th member (wrapping), so sampling
 * each `member` covers each member of every union; every array holds one
 * item.
 */
const withNulls = (
  ast: Ast | undefined,
  deep: boolean,
  member: number,
): unknown => {
  switch (ast?._tag) {
    case "Objects":
      return Object.fromEntries(
        (ast.propertySignatures ?? []).flatMap(({ name, type }) => {
          if (typeof name !== "string") return [];
          if (type?.context?.isOptional !== true)
            return [[name, withNulls(type, deep, member)]];
          const objects = objectsIn(type);
          const object = objects[member % Math.max(objects.length, 1)];
          return [
            [
              name,
              deep && object !== undefined
                ? withNulls(object, deep, member)
                : null,
            ],
          ];
        }),
      );
    case "Union": {
      const members = membersOf(ast);
      return withNulls(
        members[member % Math.max(members.length, 1)] ?? ast.types?.[0],
        deep,
        member,
      );
    }
    case "Literal":
      return ast.literal;
    case "String":
      return "x";
    case "Number":
      return 1;
    case "Boolean":
      return true;
    case "Arrays": {
      const item = ast.elements?.[0] ?? ast.rest?.[0];
      return item === undefined ? [] : [withNulls(item, deep, member)];
    }
    case "Unknown":
      return {};
    default:
      return undefined;
  }
};

/** Every object schema an optional field's type may be. */
const objectsIn = (ast: Ast | undefined): ReadonlyArray<Ast> =>
  ast?._tag === "Objects"
    ? [ast]
    : ast?._tag === "Union"
      ? (ast.types ?? []).flatMap(objectsIn)
      : [];

/** How many members the largest union in a schema has. */
const widest = (ast: Ast | undefined): number =>
  Math.max(
    ast?._tag === "Union" ? membersOf(ast).length : 1,
    ...(ast?.propertySignatures ?? []).map(({ type }) => widest(type)),
    ...(ast?.types ?? []).map(widest),
    ...(ast?.elements ?? []).map(widest),
    ...(ast?.rest ?? []).map(widest),
  );

/** The paths of every null in a value, inside arrays too. */
const nullsIn = (value: unknown, at = ""): ReadonlyArray<string> =>
  value === null
    ? [at || "(input)"]
    : Array.isArray(value)
      ? value.flatMap((item, index) => nullsIn(item, `${at}[${index}]`))
      : typeof value !== "object"
        ? []
        : Object.entries(value as Record<string, unknown>).flatMap(
            ([key, inner]) => nullsIn(inner, `${at}.${key}`),
          );

/** Every grant the table names, given: the stub binding is the gate here. */
const grants = Object.fromEntries(
  Object.values(PLUGIN_OPERATIONS).flatMap((operation) =>
    "grant" in operation ? [[operation.grant, true]] : [],
  ),
) as unknown as PluginCallGrants;

const install: PluginInstallRecord = {
  pluginId: `plg_${crypto.randomUUID()}`,
  name: "com.example.optionals",
  displayName: "Optionals",
  scope: "personal",
  targetId: "usr_optionals",
  version: "1.0.0",
  integrity: "sha256-test",
  code: { permissions: {} } as unknown as PluginBundleCode,
};

const callIn = (runtime: PluginRuntime): OperationCall => ({
  runtime,
  install,
  grants,
  db: env.DB,
  bindings: { DB: env.DB } as Bindings,
  // The stub bindings read neither.
  store: undefined as unknown as OperationCall["store"],
  threads: undefined as unknown as ThreadsLayer,
  actor: { ownerUserId: "usr_optionals", threadId: "thr_optionals" },
  // A program's JSON is checked strictly; code inside dx is checked too.
  ...(runtime === "program" ? { input: "strict" as const } : {}),
});

describe("the dispatcher", () => {
  it("hands every operation's binding its input with null optional fields left out, in every runtime", async () => {
    const seen: Array<{
      readonly operation: string;
      readonly runtime: PluginRuntime;
      readonly nulls: ReadonlyArray<string>;
    }> = [];
    const reached = new Set<string>();
    const sampled: Array<string> = [];
    const refusals: Array<string> = [];
    for (const [name, operation] of Object.entries(PLUGIN_OPERATIONS)) {
      for (const runtime of operation.runtimes as ReadonlyArray<PluginRuntime>)
        for (
          let member = 0;
          member < widest(operation.input.ast as Ast);
          member += 1
        )
          for (const deep of [false, true]) {
            const input = withNulls(operation.input.ast as Ast, deep, member);
            const sample = `${name} ${runtime} member ${member}${deep ? " deep" : ""}`;
            const answer = await dispatchPluginOperation(
              callIn(runtime),
              name,
              input,
              () => async (bound, given) => {
                reached.add(sample);
                // As a binding whose rates say `admittedBy: "binding"`
                // admits them where it starts using them.
                bound.admitInCall?.();
                await bound.admitRates?.();
                seen.push({
                  operation: name,
                  runtime,
                  nulls: nullsIn(given),
                });
                return undefined;
              },
            ).catch((error: unknown) => ({
              refused: error instanceof PluginRefused ? error.code : "threw",
              message: error instanceof Error ? error.message : String(error),
            }));
            // The dispatcher answers a refusal (`bad_input` for input its
            // schema refuses) as a value; a throw is recorded the same.
            if ("refused" in answer)
              refusals.push(`${sample}: ${answer.refused} ${answer.message}`);
            sampled.push(sample);
          }
    }
    // Every sample reached its binding, in every runtime that serves the
    // operation, so each union member's input passed the schema there: a
    // sample refused (`bad_input`) would check nothing about its nulls.
    expect(refusals).toEqual([]);
    expect(sampled.filter((sample) => !reached.has(sample))).toEqual([]);
    expect(seen.filter(({ nulls }) => nulls.length > 0)).toEqual([]);
  });

  // #2422: plugin code may hold its own trigger URLs. The table marks the
  // operations whose input dx shows to the agent or people (`shown`); the
  // dispatcher masks capabilities in exactly those.
  it("masks trigger capabilities in the input of every operation the table marks shown, and only those", async () => {
    const capability = `dxt_${"A".repeat(43)}`;
    const reachedWith = new Map<string, Array<string>>();
    for (const [name, operation] of Object.entries(PLUGIN_OPERATIONS)) {
      const input = JSON.parse(
        JSON.stringify(
          withNulls(operation.input.ast as Ast, false, 0) ?? {},
        ).replaceAll('"x"', JSON.stringify(`see ${capability}`)),
      ) as unknown;
      const runtime = (operation.runtimes as ReadonlyArray<PluginRuntime>)[0];
      if (runtime === undefined) continue;
      await dispatchPluginOperation(
        callIn(runtime),
        name,
        input,
        () => async (bound, given) => {
          bound.admitInCall?.();
          await bound.admitRates?.();
          const text = JSON.stringify(given);
          if (text.includes("dxt_"))
            reachedWith.set(name, [
              ...(reachedWith.get(name) ?? []),
              text.includes(capability) ? "raw" : "masked",
            ]);
          return undefined;
        },
      ).catch(() => undefined);
    }
    const shown = Object.entries(PLUGIN_OPERATIONS)
      .filter(([, operation]) => (operation as { shown?: true }).shown)
      .map(([name]) => name);
    expect(shown.length).toBeGreaterThan(0);
    for (const [name, seen] of reachedWith)
      expect({ name, seen }).toEqual({
        name,
        seen: seen.map(() => (shown.includes(name) ? "masked" : "raw")),
      });
    // Most shown operations take free text, so the check reached them.
    expect(
      shown.filter((name) => reachedWith.has(name)).length,
    ).toBeGreaterThanOrEqual(Math.ceil(shown.length / 2));
  });

  it("answers a refusal only from dx's refusal classes, never from any thrown object's refusal field", async () => {
    const thrown = async (error: unknown) =>
      dispatchPluginOperation(
        callIn("worker"),
        "storage.get",
        { key: "k" },
        () => async () => {
          throw error;
        },
      ).then(
        (answer) => answer,
        (failure: unknown) => ({ threw: String(failure) }),
      );
    // A library's error, or a plain object, that happens to carry a
    // `refusal` field is a bug, passed on as it is.
    expect(
      await thrown(Object.assign(new Error("boom"), { refusal: "not_found" })),
    ).toEqual({ threw: "Error: boom" });
    expect(await thrown({ refusal: "not_found", message: "boom" })).toEqual({
      threw: "[object Object]",
    });
    // A dx module's refusal is answered.
    class Missing extends PluginOperationRefusal {
      readonly refusal = "not_found";
    }
    expect(await thrown(new Missing("No such key."))).toMatchObject({
      refused: "not_found",
      message: "No such key.",
    });
  });

  it("answers a text over its length with the limit's refusal from the table", async () => {
    const answer = await dispatchPluginOperation(
      callIn("worker"),
      "threads.post",
      {
        threadId: "thr_1",
        text: "a".repeat(PLUGIN_LIMITS["threads.post"].textChars + 1),
      },
      () => async () => {
        throw new Error("The binding must not run.");
      },
    );
    expect(answer).toMatchObject({
      refused: "too_large",
      field: "text",
      limit: {
        refusal: "too_large",
        limit: PLUGIN_LIMITS["threads.post"].textChars,
        message: "At most 30,000 characters.",
      },
    });
    expect("refused" in answer && answer.message).toBe(
      "threads.post takes other input: text is too long. At most 30,000 characters.",
    );
  });

  it("keeps null in a required field that takes null, such as an ask's cleared deadline", async () => {
    // asks.update({ id, deadline: null }) clears the deadline: the binding
    // must see the null, not an absent field.
    const operation = PLUGIN_OPERATIONS["asks.update"];
    for (const runtime of operation.runtimes as ReadonlyArray<PluginRuntime>) {
      let given: unknown;
      await dispatchPluginOperation(
        callIn(runtime),
        "asks.update",
        { id: "ask_1", deadline: null },
        () => async (_call, input) => {
          given = input;
          return null;
        },
      );
      expect(given).toEqual({ id: "ask_1", deadline: null });
    }
  });
});
