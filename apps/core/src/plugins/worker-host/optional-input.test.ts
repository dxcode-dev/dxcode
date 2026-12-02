import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
import { Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { withAbsentOptionals } from "./operations.js";

/**
 * Plugin code passes `null` (or leaves `undefined`) for "nothing". The rule
 * (wiki/plugin-api-design.md): in an operation's input, an optional field
 * set to `null` or `undefined` is absent, at any depth, done once in the
 * dispatcher's decode. A required field set to `null` is still refused.
 * Ways it could fail, each checked for every operation in the table:
 * 1. An optional field set to `null` decodes differently from leaving it
 *    out (refused, or a different value).
 * 2. A required field set to `null` is let through.
 */

interface Property {
  readonly name: string;
  readonly optional: boolean;
  readonly type: unknown;
}

const objectsOf = (ast: unknown): ReadonlyArray<Property> | undefined => {
  const node = ast as {
    readonly _tag?: string;
    readonly types?: ReadonlyArray<unknown>;
    readonly propertySignatures?: ReadonlyArray<{
      readonly name: unknown;
      readonly type: { readonly context?: { readonly isOptional?: boolean } };
    }>;
  } | null;
  if (node?._tag === "Objects")
    return (node.propertySignatures ?? []).flatMap((property) =>
      typeof property.name === "string"
        ? [
            {
              name: property.name,
              optional: property.type.context?.isOptional === true,
              type: property.type,
            },
          ]
        : [],
    );
  if (node?._tag === "Union")
    for (const member of node.types ?? []) {
      const found = objectsOf(member);
      if (found !== undefined) return found;
    }
  return undefined;
};

/** Every optional field, as a path from the input's top. */
const optionalPaths = (
  ast: unknown,
  at: ReadonlyArray<string> = [],
): Array<ReadonlyArray<string>> =>
  (objectsOf(ast) ?? []).flatMap((property) => [
    ...(property.optional ? [[...at, property.name]] : []),
    ...optionalPaths(property.type, [...at, property.name]),
  ]);

/** `value` with `null` set at `path`, making the objects on the way. */
const withNullAt = (
  value: Record<string, unknown>,
  path: ReadonlyArray<string>,
): Record<string, unknown> => {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  if (rest.length === 0) return { ...value, [head]: null };
  const inner = value[head];
  return {
    ...value,
    [head]: withNullAt(
      inner !== null && typeof inner === "object"
        ? (inner as Record<string, unknown>)
        : {},
      rest,
    ),
  };
};

/** `value` with an empty object at each object on `path`, as `withNullAt` makes. */
const withObjectsTo = (
  value: Record<string, unknown>,
  path: ReadonlyArray<string>,
): Record<string, unknown> => {
  const [head, ...rest] = path;
  if (head === undefined || rest.length === 0) return value;
  const inner = value[head];
  return {
    ...value,
    [head]: withObjectsTo(
      inner !== null && typeof inner === "object"
        ? (inner as Record<string, unknown>)
        : {},
      rest,
    ),
  };
};

/**
 * A value of an AST's type: the smallest valid input for each required
 * field, so a null optional is compared against an input that decodes.
 */
const sample = (ast: unknown): unknown => {
  const node = ast as {
    readonly _tag?: string;
    readonly literal?: unknown;
    readonly types?: ReadonlyArray<unknown>;
  };
  switch (node?._tag) {
    case "String":
      return "x";
    case "Number":
      return 1;
    case "Boolean":
      return true;
    case "Literal":
      return node.literal;
    case "Arrays":
      return [];
    case "Null":
      return null;
    case "Objects":
      return Object.fromEntries(
        (objectsOf(ast) ?? [])
          .filter(({ optional }) => !optional)
          .map(({ name, type }) => [name, sample(type)]),
      );
    case "Union": {
      const members = (node.types ?? []).filter(
        (member) => (member as { _tag?: string })._tag !== "Undefined",
      );
      return sample(members[0]);
    }
    default:
      return 1;
  }
};

const decodeOf = (schema: Schema.Top, input: unknown) => {
  const exit = Schema.decodeUnknownExit(schema as Schema.Codec<unknown>, {
    onExcessProperty: "ignore",
  })(withAbsentOptionals(schema.ast, input));
  return Exit.isSuccess(exit)
    ? { ok: exit.value }
    : { refused: String(exit.cause).replace(/\s+/g, " ") };
};

const operations = Object.entries(PLUGIN_OPERATIONS).map(
  ([name, operation]) => ({ name, input: operation.input as Schema.Top }),
);

describe("an operation's input, with null for nothing", () => {
  it.each(operations)(
    "$name: an optional field set to null decodes as if left out",
    ({ input }) => {
      // 1.
      const base = sample(input.ast) as Record<string, unknown>;
      // The sample decodes, so a difference below is the null's alone.
      expect(decodeOf(input, base)).toHaveProperty("ok");
      for (const path of optionalPaths(input.ast)) {
        const without = withObjectsTo(base, path);
        expect(decodeOf(input, withNullAt(base, path)), path.join(".")).toEqual(
          decodeOf(input, without),
        );
      }
    },
  );

  it("still refuses a required field set to null", () => {
    // 2: storage.set's key is required.
    const input = PLUGIN_OPERATIONS["storage.set"].input as Schema.Top;
    expect(decodeOf(input, { key: null, value: 1 })).toHaveProperty("refused");
    expect(decodeOf(input, { key: "k", value: 1 })).toEqual({
      ok: { key: "k", value: 1 },
    });
  });

  it("takes a required field of any value that arrived as undefined", () => {
    // views.set(view, path, undefined): the undefined does not survive RPC.
    const input = PLUGIN_OPERATIONS["views.set"].input as Schema.Top;
    expect(decodeOf(input, { viewId: "status", path: "a" })).toHaveProperty(
      "ok",
    );
  });
});
