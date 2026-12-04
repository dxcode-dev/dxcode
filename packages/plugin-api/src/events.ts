import type { Schema } from "effect";
import type { PluginEventName } from "./event-names.js";
import type { PluginHookName } from "./hook-names.js";
import { ThreadArchiveEvent } from "./hooks.js";

export {
  DX_EVENT_EMITTER,
  PLUGIN_EVENT_NAME,
  PLUGIN_EVENT_NAMES,
  type PluginEventName,
  RESERVED_PLUGIN_NAMES,
} from "./event-names.js";

/**
 * dx's own events: facts installs may hear, with no answer, delivered at
 * least once through the same outbox as events between plugins and named
 * `dx:<name>` in a manifest's `subscribes` (wiki/plugin-events-design.md,
 * "dx's own events"). A hook is a call to one install, or one whose answer
 * dx uses; a name is one or the other, never both.
 */

/** Who hears one of dx's events: the installs that run in the Thread. */
export type PluginEventAudience = "thread";

export interface PluginEventSpec<Data extends Schema.Top = Schema.Top> {
  /** One sentence for the reference: when dx sends it. */
  readonly summary: string;
  readonly since: number;
  readonly stability: "experimental" | "stable";
  /** What each subscriber receives as `event.data`. */
  readonly data: Data;
  readonly audience: PluginEventAudience;
  /**
   * Where its handler runs: `thread`, in the Thread's context as the
   * Thread's owner, as the hook it replaced ran.
   */
  readonly context: "thread";
  /** The install review's sentence for a manifest that subscribes to it. */
  readonly review: string;
}

export const defineEvent = <const Data extends Schema.Top>(
  spec: PluginEventSpec<Data>,
): PluginEventSpec<Data> => spec;

export const PLUGIN_EVENTS = {
  "thread.archived": defineEvent({
    since: 2,
    stability: "experimental",
    summary:
      "A Thread the plugin runs in was archived: clean up, such as stopping a device. Delivered at least once, after the agent stopped and waiting prompts were cancelled, from dx's minute cron; the handler runs in the Thread as its owner, with no Orb.",
    data: ThreadArchiveEvent,
    audience: "thread",
    context: "thread",
    review: "Runs when a Thread is archived",
  }),
  "thread.unarchived": defineEvent({
    since: 2,
    stability: "experimental",
    summary:
      "A Thread the plugin runs in was restored from the archive. Delivered at least once, from dx's minute cron.",
    data: ThreadArchiveEvent,
    audience: "thread",
    context: "thread",
    review: "Runs when a Thread is restored",
  }),
} as const satisfies { readonly [Name in PluginEventName]: PluginEventSpec };

/**
 * Fails to compile when a name is both a hook and one of dx's events, so
 * one thing never exists twice (wiki/plugin-events-design.md, "The
 * operation table, limits, and checks").
 */
type NeverBoth<Both extends never> = Both;
export type PluginEventsAreNotHooks = NeverBoth<
  Extract<keyof typeof PLUGIN_EVENTS, PluginHookName>
>;
