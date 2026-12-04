import {
  PluginEventDeclaration,
  PluginEventName,
  PluginEventSubscription,
  pluginSchemaProblem,
  subscriptionParts,
} from "@dx/domain";
import { PLUGIN_EVENTS, PLUGIN_LIMITS } from "@dxcode/plugin-api";
import { Schema } from "effect";

/**
 * The manifest's `events` (what its code emits) and `subscribes` (what its
 * code hears), from `extensions["dev.dxcode"]` (wiki/plugin-events-
 * design.md). A wrong one turns the code layer off with the reason, as a
 * wrong permission does: an emit of an undeclared name, or a schema dx
 * cannot check, would otherwise fail only when the plugin runs.
 */

const LIMITS = PLUGIN_LIMITS["events.emit"];

/** At most `most` items, checked by the schema that reads the limit. */
const atMost = (most: number) =>
  Schema.is(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(most)));
const declaredFit = atMost(LIMITS.declared);
const subscriptionsFit = atMost(LIMITS.subscriptions);
const isDescription = Schema.is(PluginEventDeclaration.fields.description);

type Read<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: string };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `events: [{ name, description, schema }]`, each name once. */
export const readDxEvents = (
  raw: unknown,
): Read<ReadonlyArray<PluginEventDeclaration>> => {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw))
    return { ok: false, reason: "events must be a list." };
  if (!declaredFit(raw))
    return {
      ok: false,
      reason: `A plugin declares at most ${LIMITS.declared} events.`,
    };
  const value: Array<PluginEventDeclaration> = [];
  for (const [index, item] of raw.entries()) {
    const label = `events[${index}]`;
    if (!isRecord(item))
      return { ok: false, reason: `${label} must be an object.` };
    const { name, description, schema } = item;
    if (!Schema.is(PluginEventName)(name))
      return {
        ok: false,
        reason: `${label}.name must be lowercase words joined by dots, such as alert.raised, at most ${LIMITS.nameChars} characters.`,
      };
    if (!isDescription(description) || description.trim() === "")
      return {
        ok: false,
        reason: `${label}.description is the install review's sentence: 1 to 300 characters.`,
      };
    const problem = pluginSchemaProblem(schema, `${label}.schema`);
    if (problem !== undefined) return { ok: false, reason: problem };
    if (value.some((event) => event.name === name))
      return { ok: false, reason: `Two events share the name ${name}.` };
    value.push({
      name,
      description: description.trim(),
      schema: schema as Readonly<Record<string, unknown>>,
    });
  }
  return { ok: true, value };
};

/**
 * `subscribes: ["log-watch:alert.raised"]`, each once. An emitter that is
 * not installed is not an error: the subscription waits for it. One of
 * dx's own events (`dx:<name>`) must be one dx sends.
 */
export const readDxSubscriptions = (
  raw: unknown,
): Read<ReadonlyArray<string>> => {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw))
    return { ok: false, reason: "subscribes must be a list." };
  if (!subscriptionsFit(raw))
    return {
      ok: false,
      reason: `A plugin subscribes to at most ${LIMITS.subscriptions} events.`,
    };
  const value: Array<string> = [];
  for (const [index, item] of raw.entries()) {
    if (!Schema.is(PluginEventSubscription)(item))
      return {
        ok: false,
        reason: `subscribes[${index}] must name a plugin and one of its events, such as log-watch:alert.raised.`,
      };
    const { name, dx } = subscriptionParts(item);
    if (dx && !Object.hasOwn(PLUGIN_EVENTS, name))
      return {
        ok: false,
        reason: `dx sends no event named ${name}.${
          Object.keys(PLUGIN_EVENTS).length === 0
            ? " dx sends none of its own yet."
            : ` dx's events: ${Object.keys(PLUGIN_EVENTS).join(", ")}.`
        }`,
      };
    if (value.includes(item))
      return { ok: false, reason: `subscribes lists ${item} twice.` };
    value.push(item);
  }
  return { ok: true, value };
};
