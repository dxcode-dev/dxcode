/**
 * Writes the SDK's plain types from the operation table:
 * `packages/plugin/src/operations.generated.ts`. The SDK then needs no
 * `effect`, and an author who has only the SDK type-checks.
 *
 *   pnpm --filter @dxcode/plugin-api generate          # write the file
 *   pnpm --filter @dxcode/plugin-api generate --check  # fail when it differs
 *
 * It prints TypeScript from each schema's AST: a schema with an
 * `identifier` is one named type, each `description` a doc comment, and
 * each `derived` operation a method of its `ctx` namespace, with the
 * operation's summary, limits, and arguments in its doc comment. A schema
 * form it does not know stops it, so it never prints a wrong type.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import * as Hooks from "../src/hooks.js";
import { PLUGIN_HOOKS } from "../src/hooks.js";
import { PLUGIN_GUARDS, PLUGIN_LIMITS } from "../src/limits.js";
import {
  DISPATCHER_REFUSALS,
  PLUGIN_REFUSALS,
  type PluginOperationRate,
} from "../src/operation.js";
import { PLUGIN_OPERATIONS } from "../src/operations.js";
import * as Shapes from "../src/schemas.js";

// biome-ignore lint/suspicious/noExplicitAny: Effect's AST is walked by tag.
type Ast = any;

const target = resolve(
  import.meta.dirname,
  "../../plugin/src/operations.generated.ts",
);

/** Interface names for a `ctx` namespace the SDK extends by hand. */
const NAMESPACE_NAMES: Readonly<Record<string, string>> = {
  threads: "PluginThreadOperations",
  views: "PluginViewOperations",
};

const pascal = (name: string) =>
  name
    .split(/[.\-_]/)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join("");

const comment = (lines: ReadonlyArray<string>, indent: string) => {
  const text = lines.flatMap((line) => wrap(line, 76 - indent.length));
  if (text.length === 0) return "";
  if (text.length === 1 && !text[0]?.includes("*/"))
    return `${indent}/** ${text[0]} */\n`;
  return `${indent}/**\n${text.map((line) => `${indent} *${line === "" ? "" : ` ${line}`}`).join("\n")}\n${indent} */\n`;
};

const wrap = (line: string, width: number): ReadonlyArray<string> => {
  if (line.length <= width) return [line];
  const out: Array<string> = [];
  let current = "";
  for (const word of line.split(" ")) {
    if (current !== "" && current.length + 1 + word.length > width) {
      out.push(current);
      current = word;
    } else current = current === "" ? word : `${current} ${word}`;
  }
  if (current !== "") out.push(current);
  return out;
};

const annotations = (ast: Ast): Record<string, unknown> =>
  ast?.annotations ?? {};
const identifierOf = (ast: Ast) =>
  typeof annotations(ast).identifier === "string"
    ? (annotations(ast).identifier as string)
    : undefined;
const descriptionOf = (ast: Ast) =>
  typeof annotations(ast).description === "string"
    ? (annotations(ast).description as string)
    : undefined;

/** The named shapes, in the order schemas.ts declares them. */
const named = new Map<string, Ast>();
for (const value of [...Object.values(Shapes), ...Object.values(Hooks)]) {
  const ast = (value as { ast?: Ast }).ast;
  const identifier = identifierOf(ast);
  if (identifier !== undefined && !named.has(identifier))
    named.set(identifier, ast);
}

const isOptional = (ast: Ast) => ast?.context?.isOptional === true;
/** An optional field's type without the `undefined` optionality adds. */
const withoutOptionality = (ast: Ast): Ast => {
  if (!isOptional(ast) || ast._tag !== "Union") return ast;
  const rest = ast.types.filter((member: Ast) => member._tag !== "Undefined");
  return rest.length === 1
    ? rest[0]
    : { ...ast, types: rest, context: undefined };
};
/** A description of its own: not the one a named type already carries. */
const ownDescription = (ast: Ast) => {
  const description = descriptionOf(ast);
  const identifier = identifierOf(ast);
  return identifier !== undefined &&
    description === descriptionOf(named.get(identifier))
    ? undefined
    : description;
};
const fieldDescription = (ast: Ast) =>
  ast?.context?.annotations?.description ??
  ownDescription(ast) ??
  (isOptional(ast) ? ownDescription(withoutOptionality(ast)) : undefined);

// Every limit is written once, in limits.ts, and each operation's `limits`
// is that entry: a number written in the table instead fails here.
for (const [name, operation] of Object.entries(PLUGIN_OPERATIONS)) {
  const written = (PLUGIN_LIMITS as Record<string, unknown>)[name];
  const limits = (operation as { readonly limits?: unknown }).limits;
  if (limits !== written)
    throw new Error(
      `${name}'s limits are not PLUGIN_LIMITS["${name}"] in limits.ts.`,
    );
}
// `manifest` is read at install, not by a call (limits.ts).
for (const name of Object.keys(PLUGIN_LIMITS))
  if (
    name !== "manifest" &&
    !(name in PLUGIN_OPERATIONS) &&
    !(name in PLUGIN_HOOKS)
  )
    throw new Error(`limits.ts names ${name}, which is no operation or hook.`);

// Every count over time is counted by Core's dispatcher: each `perMinute`
// or `perHour` limit is the `max` of one of its operation's own rates that
// may refuse, over that window, and an operation a rate may refuse lists
// `rate_limited`. A rate of one call counts the operation's `perCall`
// limit. A rate per input field names a field the operation takes, so a
// plugin cannot move its count to a value the operation ignores. A rate
// that only counts shares a budget another operation's rate refuses. A
// limit over time is named `perMinute` or `perHour`, or ends in either,
// such as `startsPerHour` for an operation with several rates.
const WINDOWS = { perMinute: 60_000, perHour: 3_600_000 } as const;
const windowOf = (limit: string) =>
  Object.entries(WINDOWS).find(
    ([window]) =>
      limit === window ||
      limit.endsWith(`${window.charAt(0).toUpperCase()}${window.slice(1)}`),
  )?.[1];
interface RateSpec {
  readonly input: { readonly fields?: Readonly<Record<string, unknown>> };
  readonly limits?: Readonly<Record<string, number>>;
  readonly rates?: ReadonlyArray<PluginOperationRate>;
  readonly refusals: ReadonlyArray<string>;
  readonly runtimes: ReadonlyArray<string>;
}
const specs = Object.entries(PLUGIN_OPERATIONS) as unknown as ReadonlyArray<
  readonly [string, RateSpec]
>;
for (const [name, spec] of specs) {
  const rates = spec.rates ?? [];
  for (const [limit, max] of Object.entries(spec.limits ?? {})) {
    const windowMs = windowOf(limit);
    if (
      windowMs !== undefined &&
      !rates.some(
        (rate) =>
          rate.countOnly !== true &&
          rate.max === max &&
          rate.windowMs === windowMs,
      )
    )
      throw new Error(
        `${name}'s ${limit} limit is counted by no rate: add it to the operation's rates, so Core's dispatcher counts it.`,
      );
  }
  for (const rate of rates) {
    if (
      typeof rate.by === "object" &&
      !Object.hasOwn(spec.input.fields ?? {}, rate.by.field)
    )
      throw new Error(
        `${name}'s rate ${rate.rate} is per ${rate.by.field}, which its input does not take.`,
      );
    const unserved = (rate.runtimes ?? []).filter(
      (runtime) => !spec.runtimes.includes(runtime),
    );
    if (unserved.length > 0)
      throw new Error(
        `${name}'s rate ${rate.rate} counts calls from ${unserved.join(", ")}, which ${name} does not serve.`,
      );
    if (rate.guard !== undefined) {
      // Operations that share a guard's budget by name count it alike, so
      // one person's calls fill one window whichever operation they make.
      for (const [other, otherSpec] of specs)
        for (const shared of otherSpec.rates ?? [])
          if (
            shared.rate === rate.rate &&
            (shared.guard !== rate.guard ||
              shared.windowMs !== rate.windowMs ||
              shared.by !== rate.by ||
              shared.spentOnFailure !== rate.spentOnFailure)
          )
            throw new Error(
              `${name} and ${other} share the rate ${rate.rate}, but count it differently: give both the same guard, window, subject, and failure rule.`,
            );
      // A guard's number is the operator's: it is no limit of limits.ts,
      // so only its window and its refusal are checked here.
      if (!Object.hasOwn(PLUGIN_GUARDS, rate.guard))
        throw new Error(
          `${name}'s rate ${rate.rate} names ${rate.guard}, which is not a guard in limits.ts.`,
        );
      if (rate.by === "call" || rate.countOnly === true)
        throw new Error(
          `${name}'s rate ${rate.rate} reads a guard: it counts over a window and may refuse.`,
        );
      if (
        !(Object.values(WINDOWS) as ReadonlyArray<number>).includes(
          rate.windowMs ?? -1,
        )
      )
        throw new Error(
          `${name}'s rate ${rate.rate} counts over neither a minute nor an hour.`,
        );
      if (!spec.refusals.includes("rate_limited"))
        throw new Error(
          `${name}'s rate ${rate.rate} may refuse it, but its refusals lack rate_limited.`,
        );
      continue;
    }
    if (rate.by === "call") {
      if (rate.windowMs !== undefined || spec.limits?.perCall !== rate.max)
        throw new Error(
          `${name}'s rate ${rate.rate} counts one call: its max is the operation's perCall limit, with no window.`,
        );
      if (!spec.refusals.includes("limit_reached"))
        throw new Error(
          `${name}'s rate ${rate.rate} may refuse it, but its refusals lack limit_reached.`,
        );
      continue;
    }
    const limit = Object.entries(WINDOWS).find(
      ([, windowMs]) => windowMs === rate.windowMs,
    )?.[0];
    if (limit === undefined)
      throw new Error(
        `${name}'s rate ${rate.rate} counts over neither a minute nor an hour.`,
      );
    if (rate.countOnly === true) {
      if (
        !specs.some(
          ([other, otherSpec]) =>
            other !== name &&
            (otherSpec.rates ?? []).some(
              (shared) =>
                shared.rate === rate.rate &&
                shared.countOnly !== true &&
                shared.max === rate.max &&
                shared.windowMs === rate.windowMs,
            ),
        )
      )
        throw new Error(
          `${name}'s rate ${rate.rate} only counts, but no other operation's rate of that name refuses.`,
        );
      continue;
    }
    if (
      !Object.entries(spec.limits ?? {}).some(
        ([own, max]) => max === rate.max && windowOf(own) === rate.windowMs,
      )
    )
      throw new Error(
        `${name}'s rate ${rate.rate} is not its own ${limit} limit, or a limit ending in ${limit}, in limits.ts.`,
      );
    if (!spec.refusals.includes("rate_limited"))
      throw new Error(
        `${name}'s rate ${rate.rate} may refuse it, but its refusals lack rate_limited.`,
      );
  }
}

// A storage-only hook's handler is refused, with wrong_context, every
// operation not marked storageOnly: each such operation lists the refusal.
const storageOnlyHooks = Object.entries(PLUGIN_HOOKS)
  .filter(([, hook]) => (hook as { storageOnly?: true }).storageOnly === true)
  .map(([name]) => name);
if (storageOnlyHooks.length > 0) {
  const marked = specs.filter(
    ([, spec]) => (spec as { storageOnly?: true }).storageOnly === true,
  );
  if (marked.length === 0)
    throw new Error(
      `${storageOnlyHooks.join(", ")} run storage-only, but no operation is marked storageOnly.`,
    );
  for (const [name, spec] of specs)
    if (
      (spec as { storageOnly?: true }).storageOnly !== true &&
      !spec.refusals.includes("wrong_context")
    )
      throw new Error(
        `${name} is refused to ${storageOnlyHooks.join(", ")}'s storage-only handlers, but its refusals lack wrong_context.`,
      );
}

const print = (ast: Ast, indent: string, top = false): string => {
  const identifier = identifierOf(ast);
  if (identifier !== undefined && !top) {
    if (!named.has(identifier))
      throw new Error(
        `${identifier} is named but not exported from schemas.ts.`,
      );
    return identifier;
  }
  switch (ast._tag) {
    case "String":
      return "string";
    case "Number":
      return "number";
    case "Boolean":
      return "boolean";
    case "Unknown":
      return "unknown";
    case "Undefined":
      return "undefined";
    case "Null":
      return "null";
    case "Void":
      return "void";
    case "Literal":
      return JSON.stringify(ast.literal);
    case "TemplateLiteral":
      return `\`${ast.parts
        .map((part: Ast) =>
          part._tag === "Literal"
            ? String(part.literal)
            : `\${${print(part, indent)}}`,
        )
        .join("")}\``;
    case "Union":
      return [
        ...new Set(ast.types.map((member: Ast) => print(member, indent))),
      ].join(" | ");
    case "Arrays": {
      if (ast.elements.length > 0)
        throw new Error("Tuples are not printed; use an array.");
      const [item] = ast.rest;
      const text = print(item, indent);
      return `ReadonlyArray<${text}>`;
    }
    case "Objects":
      return printObject(ast, indent);
    default:
      throw new Error(`The generator does not print ${ast._tag} schemas.`);
  }
};

const printObject = (ast: Ast, indent: string): string => {
  const inner = `${indent}  `;
  const props: Array<string> = ast.propertySignatures.map((property: Ast) => {
    const optional = isOptional(property.type);
    const doc = fieldDescription(property.type);
    return `${doc === undefined ? "" : comment([doc], inner)}${inner}readonly ${property.name}${optional ? "?" : ""}: ${print(withoutOptionality(property.type), inner)};\n`;
  });
  const indexes: Array<string> = ast.indexSignatures.map(
    (index: Ast) =>
      `${inner}readonly [key: ${print(index.parameter, inner)}]: ${print(index.type, inner)};\n`,
  );
  if (props.length === 0 && indexes.length === 0)
    return "Record<string, never>";
  if (props.length === 0 && ast.indexSignatures.length === 1) {
    const [index] = ast.indexSignatures;
    return `Readonly<Record<${print(index.parameter, indent)}, ${print(index.type, indent)}>>`;
  }
  return `{\n${[...props, ...indexes].join("")}${indent}}`;
};

/** A named shape or an operation's input, as a declaration. */
const declare = (name: string, ast: Ast, doc: ReadonlyArray<string>) => {
  const body = print(ast, "", true);
  return ast._tag === "Objects" && body.startsWith("{")
    ? `${comment(doc, "")}export interface ${name} ${body}\n`
    : `${comment(doc, "")}export type ${name} = ${body};\n`;
};

const number = (value: number) => value.toLocaleString("en-US");
const limitsLine = (limits: Readonly<Record<string, number>> | undefined) =>
  limits === undefined
    ? []
    : [
        "",
        `Limits: ${Object.entries(limits)
          .map(([key, value]) => `${key} ${number(value)}`)
          .join(", ")}.`,
      ];

type Operation = (typeof PLUGIN_OPERATIONS)[keyof typeof PLUGIN_OPERATIONS];
const entries = Object.entries(PLUGIN_OPERATIONS) as Array<[string, Operation]>;

/** A manifest to render each operation's review sentence for the reference. */
const SAMPLE_MANIFEST = {
  permissions: {
    network: ["api.example.com"],
    secrets: ["API_TOKEN"],
    tools: ["web_search"],
    plugins: ["com.example.other"],
  },
};

// The operations under one permission share one sentence, so the install
// review shows one line for it.
const reviewOf = new Map<string, unknown>();
for (const [name, operation] of entries) {
  const permission = (operation as { readonly permission?: string }).permission;
  if (permission === undefined) continue;
  const known = reviewOf.get(permission);
  if (known !== undefined && known !== operation.review)
    throw new Error(
      `${name}'s review sentence differs from the others under the permission ${permission}.`,
    );
  reviewOf.set(permission, operation.review);
}

/** A derived operation's `ctx` method, with its doc comment. */
const method = (
  name: string,
  operation: Operation,
  optionalMember: boolean,
) => {
  const input = operation.input.ast as Ast;
  const fields = new Map<string, Ast>(
    input.propertySignatures.map((property: Ast) => [
      property.name,
      property.type,
    ]),
  );
  const positional = new Set(
    operation.args.filter((arg) => arg.as !== "fields").map((arg) => arg.name),
  );
  const params = operation.args.map((arg) => {
    if (arg.as === "fields") {
      const rest = input.propertySignatures.filter(
        (property: Ast) => !positional.has(property.name),
      );
      const type =
        positional.size === 0 && identifierOf(input) !== undefined
          ? (identifierOf(input) as string)
          : printObject(
              { ...input, propertySignatures: rest, indexSignatures: [] },
              "  ",
            );
      return {
        name: arg.name,
        type,
        optional: rest.every((property: Ast) => isOptional(property.type)),
        doc: undefined,
      };
    }
    const field = fields.get(arg.name);
    return {
      name: arg.name,
      type: print(withoutOptionality(field), "  "),
      optional: isOptional(field) || "default" in arg,
      doc: fieldDescription(field),
    };
  });
  // Only trailing parameters may be optional.
  for (let index = params.length - 2; index >= 0; index -= 1)
    if (!params[index + 1]?.optional)
      params[index] = {
        ...params[index],
        optional: false,
      } as (typeof params)[number];
  const output = operation.output.ast as Ast;
  const unknownOutput = output._tag === "Unknown";
  const unknownOrUndefined =
    output._tag === "Union" &&
    output.types.length === 2 &&
    output.types.some((member: Ast) => member._tag === "Unknown") &&
    output.types.some((member: Ast) => member._tag === "Undefined");
  const generic = unknownOutput || unknownOrUndefined ? "<T = unknown>" : "";
  const returns = unknownOutput
    ? "T"
    : unknownOrUndefined
      ? "T | undefined"
      : print(output, "  ");
  const doc = [
    `\`${name}\`: ${operation.summary}`,
    ...limitsLine(
      operation.limits as Readonly<Record<string, number>> | undefined,
    ),
    "permission" in operation
      ? `Install review, when the manifest grants \`${operation.permission}\`: "${operation.review(SAMPLE_MANIFEST)}".`
      : `Every install may do this, so the install review does not list it: "${operation.review(SAMPLE_MANIFEST)}".`,
    `Refusals: ${[...new Set([...(operation.refusals as ReadonlyArray<string>), ...DISPATCHER_REFUSALS])].map((code) => `\`${code}\``).join(", ")}.`,
    ...(params.some((param) => param.doc !== undefined) ? [""] : []),
    ...params.flatMap((param) =>
      param.doc === undefined ? [] : [`@param ${param.name} ${param.doc}`],
    ),
  ];
  const member = name.slice(name.indexOf(".") + 1);
  return `${comment(doc, "  ")}  ${member}${optionalMember ? "?" : ""}${generic}(${params
    .map((param) => `${param.name}${param.optional ? "?" : ""}: ${param.type}`)
    .join(", ")}): Promise<${returns}>;\n`;
};

const generate = () => {
  let out = `// Generated from @dxcode/plugin-api (packages/plugin-api/src) by
// \`pnpm --filter @dxcode/plugin-api generate\`. Do not edit: change the
// operation table and run it again. \`pnpm lint\` fails when this file and the
// table differ.
// biome-ignore-all lint/suspicious/noConfusingVoidType: an operation that returns nothing returns void, as Effect's Schema.Void says.

// ─── Shapes operations share ───

`;
  for (const [name, ast] of named)
    out += `${declare(name, ast, descriptionOf(ast) === undefined ? [] : [descriptionOf(ast) as string])}\n`;

  out += "// ─── Each operation's input and output ───\n\n";
  for (const [name, operation] of entries) {
    const base = pascal(name);
    const input = operation.input.ast as Ast;
    out +=
      identifierOf(input) === undefined
        ? declare(`${base}Input`, input, [`What \`${name}\` takes.`])
        : `/** What \`${name}\` takes. */\nexport type ${base}Input = ${identifierOf(input)};\n`;
    out += `/** What \`${name}\` returns. */\nexport type ${base}Output = ${print(operation.output.ast, "")};\n\n`;
  }

  out += `/**
 * Why dx refused an operation. A refused call rejects with an \`Error\`
 * whose \`name\` is \`PluginRefused\` and whose \`code\` is one of these;
 * each operation lists the ones it may answer with. A program gets the same
 * code in \`{ error: { code, message } }\`.
 */
export type PluginRefusal =
${Object.entries(PLUGIN_REFUSALS)
  .map(([code, meaning]) => `  /** ${meaning} */\n  | ${JSON.stringify(code)}`)
  .join("\n")};

/** Every operation, by its name: what it takes, returns, and may refuse. */
export interface PluginOperationTypes {
${entries.map(([name, operation]) => `  readonly ${JSON.stringify(name)}: { readonly input: ${pascal(name)}Input; readonly output: ${pascal(name)}Output; readonly refusals: ${[...new Set([...(operation.refusals as ReadonlyArray<string>), ...DISPATCHER_REFUSALS])].map((code) => JSON.stringify(code)).join(" | ")} };`).join("\n")}
}

/**
 * The operations a program on a plugin Orb calls, as \`POST $DX_API/<name>\`
 * with the operation's input.
 */
export type PluginProgramOperation = ${entries
    .filter(([, operation]) =>
      (operation.runtimes as ReadonlyArray<string>).includes("program"),
    )
    .map(([name]) => JSON.stringify(name))
    .join(" | ")};

/**
 * Every hook dx calls in a plugin's code, by its name: what the handler
 * receives, what it may answer, and where it runs (its \`ctx\`).
 */
export interface PluginHookTypes {
${Object.entries(PLUGIN_HOOKS)
  .map(
    ([name, hook]) =>
      `${comment([hook.summary], "  ")}  readonly ${JSON.stringify(name)}: { readonly event: ${print(hook.payload.ast, "")}; readonly result: ${print(hook.result.ast, "")}; readonly context: ${JSON.stringify(hook.context)} };`,
  )
  .join("\n")}
}

/** Every operation's limits, by its name. */
export const PLUGIN_OPERATION_LIMITS = {
${entries
  .filter(([, operation]) => operation.limits !== undefined)
  .map(
    ([name, operation]) =>
      `  ${JSON.stringify(name)}: { ${Object.entries(
        operation.limits as Record<string, number>,
      )
        .map(([key, value]) => `${key}: ${value}`)
        .join(", ")} },`,
  )
  .join("\n")}
} as const;

// ─── ctx, from each derived operation ───

`;
  const namespaces = new Map<string, Array<[string, Operation]>>();
  for (const [name, operation] of entries) {
    if (operation.form !== "derived") continue;
    const space = name.slice(0, name.indexOf("."));
    namespaces.set(space, [
      ...(namespaces.get(space) ?? []),
      [name, operation],
    ]);
  }
  for (const [space, operations] of namespaces) {
    const grants = new Set(
      operations.map(([, operation]) =>
        "grant" in operation ? operation.grant : undefined,
      ),
    );
    // A member whose grant differs from its namespace's others is there
    // only when the call has that grant.
    const optionalMembers = grants.size > 1;
    const interfaceName = NAMESPACE_NAMES[space] ?? `Plugin${pascal(space)}`;
    out += `/** \`ctx.${space}\`. */\nexport interface ${interfaceName} {\n${operations
      .map(([name, operation]) => method(name, operation, optionalMembers))
      .join("")}}\n\n`;
  }
  return out;
};

/** The file as Biome formats it, so `--check` compares like with like. */
const formatted = (source: string) =>
  execFileSync(
    resolve(import.meta.dirname, "../../../node_modules/.bin/biome"),
    ["format", `--stdin-file-path=${target}`],
    { input: source, encoding: "utf8" },
  );

const text = formatted(generate());
if (process.argv.includes("--check")) {
  const current = readFileSync(target, "utf8");
  if (current !== text) {
    console.error(
      "packages/plugin/src/operations.generated.ts differs from the operation table. Run `pnpm --filter @dxcode/plugin-api generate`.",
    );
    process.exit(1);
  }
  console.log("The SDK's generated types match the operation table.");
} else {
  writeFileSync(target, text);
  console.log(`Wrote ${target}.`);
}
