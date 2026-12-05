import {
  PluginObjectDeclaration,
  PluginObjectDeclarations,
  pluginSchemaProblem,
} from "@dx/domain";
import { PLUGIN_LIMITS } from "@dxcode/plugin-api";
import { Result, Schema } from "effect";

/**
 * The manifest's `objects`, from `extensions["dev.dxcode"]`
 * (wiki/plugin-objects-design.md): each a class the entry module exports,
 * with who may enter it (`access`) and the methods dx may call, each with
 * the JSON Schemas its arguments and answer fit. A method a screen may call
 * (`web: true`) must say whether it `writes`. A wrong one turns the code
 * layer off with the reason.
 */

const LIMITS = PLUGIN_LIMITS["objects.call"];

type Read<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: string };

/**
 * Method names a Durable Object's runtime keeps for itself, which RPC
 * cannot call ("'alarm' is a reserved method and cannot be called over
 * RPC", measured on a branch preview), and dx's own `__dx` members.
 */
const RESERVED_METHODS = new Set([
  "alarm",
  "connect",
  "constructor",
  "fetch",
  // dx calls it for a due timer; a caller never does.
  "onTimer",
  "webSocketClose",
  "webSocketError",
  "webSocketMessage",
]);

const decode = Schema.decodeUnknownResult(PluginObjectDeclaration);
const decodeList = Schema.decodeUnknownResult(PluginObjectDeclarations);

export const readDxObjects = (
  raw: unknown,
): Read<ReadonlyArray<PluginObjectDeclaration>> => {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw))
    return { ok: false, reason: "objects must be a list." };
  // Each item is checked below, so a list that fails here with well-formed
  // items holds too many.
  if (
    Result.isFailure(decodeList(raw)) &&
    raw.every((item) => Result.isSuccess(decode(item)))
  )
    return {
      ok: false,
      reason: `A plugin declares at most ${LIMITS.declared} objects.`,
    };
  const value: Array<PluginObjectDeclaration> = [];
  for (const [index, item] of raw.entries()) {
    const decoded = decode(item);
    if (Result.isFailure(decoded))
      return {
        ok: false,
        reason: `objects[${index}] is malformed: each is { name, export, access: thread | install | server, methods: [{ name, input?, output?, web?, writes }] }, names are identifiers, and a method with web: true says whether it writes.`,
      };
    const object = decoded.success;
    if (value.some(({ name }) => name === object.name))
      return {
        ok: false,
        reason: `The object ${object.name} is declared twice.`,
      };
    const methods = new Set<string>();
    for (const method of object.methods) {
      if (RESERVED_METHODS.has(method.name) || method.name.startsWith("__"))
        return {
          ok: false,
          reason: `${object.name}'s method ${method.name} is a name the Durable Object runtime or dx keeps for itself; name it otherwise.`,
        };
      if (methods.has(method.name))
        return {
          ok: false,
          reason: `${object.name} lists the method ${method.name} twice.`,
        };
      methods.add(method.name);
      for (const [key, schema] of [
        ["input", method.input],
        ["output", method.output],
      ] as const) {
        if (schema === undefined) continue;
        const problem = pluginSchemaProblem(schema);
        if (problem !== undefined)
          return {
            ok: false,
            reason: `${object.name}.${method.name}'s ${key} is not a schema dx checks: ${problem}`,
          };
      }
    }
    value.push(object);
  }
  return { ok: true, value };
};
