import { Schema } from "effect";

/**
 * A direct trigger (`extensions["dev.dxcode"].triggers`): a URL on the
 * internet whose requests reach the plugin's code as they arrived, and
 * whose reply is the plugin's answer. dx creates one per declared trigger
 * when the plugin is installed, owned by the installer, and the code reads
 * its URL with `ctx.triggers.url(name)`. A queued trigger, which a person
 * creates in Settings → Triggers, takes dx's envelope and answers 202; a
 * direct one suits a sender that dictates its own format or needs the answer
 * in the response. See wiki/plugin-platform-direction.md ("Triggers").
 */

export const DIRECT_TRIGGER_EVENT = "trigger.request";
export const MAX_PLUGIN_DIRECT_TRIGGERS = 4;
export const MAX_DIRECT_TRIGGER_HEADERS = 8;

/** A request header name a direct trigger may read: lowercase, at most 64. */
export const DIRECT_TRIGGER_HEADER = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Headers a plugin never reads, whatever its manifest says: credentials
 * (the person's session, Cloudflare Access, dx's own `x-dx-*` headers) and
 * hop-by-hop headers dx sets itself.
 */
const REFUSED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "cf-authorization",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
]);

/** Why a declared header is refused, or undefined when it may be read. */
export const directTriggerHeaderRefusal = (
  name: string,
): string | undefined => {
  if (!DIRECT_TRIGGER_HEADER.test(name))
    return `${JSON.stringify(name)} is not a lowercase header name.`;
  if (
    REFUSED_HEADERS.has(name) ||
    name.startsWith("cf-access-") ||
    name.startsWith("x-dx-")
  )
    return `${name} is a credential or a header dx sets itself; a plugin never reads it.`;
  return undefined;
};

export const PluginDirectTrigger = Schema.Struct({
  /** The trigger's capability name; its URL names it. */
  name: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(48),
    Schema.isPattern(/^[a-z][a-z0-9-]*$/),
  ),
  delivery: Schema.Literal("direct"),
  /** Request headers beyond dx's built-in list that the code reads. */
  headers: Schema.Array(
    Schema.String.check(Schema.isPattern(DIRECT_TRIGGER_HEADER)),
  ).check(Schema.isMaxLength(MAX_DIRECT_TRIGGER_HEADERS)),
});

export type PluginDirectTrigger = typeof PluginDirectTrigger.Type;

/** How a trigger delivers: dx's queue (today's), or straight to the code. */
export const PluginTriggerDeliveryMode = Schema.Literals(["queued", "direct"]);

export type PluginTriggerDeliveryMode = typeof PluginTriggerDeliveryMode.Type;

/** The direct triggers a plugin's code declares. */
export const pluginDirectTriggers = (
  code: { readonly triggers?: ReadonlyArray<PluginDirectTrigger> } | undefined,
): ReadonlyArray<PluginDirectTrigger> => code?.triggers ?? [];
