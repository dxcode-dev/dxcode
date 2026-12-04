import { ConversationPlace, PLUGIN_LIMITS } from "@dxcode/plugin-api";
import { Option, Schema } from "effect";
import { pluginSettingsLogger } from "../../../logging.js";
import type { PluginInstallRecord } from "../../../plugins/worker-host/host.js";

/**
 * The places of a channel kind an install names when Settings lists a
 * `list` setting's rows: its `conversation.places` handler, run as the
 * install's person with no Thread. Example: the Slack plugin answers the
 * channels its bot is in, `[{ id: "C0123", name: "#infra" }]`.
 */
export interface ListedPlace {
  readonly id: string;
  readonly name: string;
  readonly private: boolean;
}

const LIMITS = PLUGIN_LIMITS["conversation.places"];

/** How long Settings waits for the plugin before it shows saved rows only. */
export const PLACES_TIMEOUT_MS: number = LIMITS.timeoutMs;

/**
 * Runs the install's `conversation.places` handler, built where the request
 * holds the Worker's bindings (`routes.ts`).
 */
export type RunPlacesHook = (
  install: PluginInstallRecord,
  ownerUserId: string,
  kind: string,
) => Promise<unknown>;

const decodePlace = Schema.decodeUnknownOption(ConversationPlace);

/** The places an answer lists: at most the limit, each id once. */
export const placesOf = (
  answer: unknown,
): ReadonlyArray<ListedPlace> | undefined => {
  const places = (answer as { readonly places?: unknown } | null | undefined)
    ?.places;
  if (!Array.isArray(places)) return undefined;
  const listed = new Map<string, ListedPlace>();
  for (const raw of places.slice(0, LIMITS.places)) {
    const place = decodePlace(raw);
    if (Option.isNone(place) || listed.has(place.value.id)) continue;
    const name = place.value.name.trim();
    listed.set(place.value.id, {
      id: place.value.id,
      name: name === "" ? place.value.id : name.slice(0, LIMITS.nameChars),
      private: place.value.private === true,
    });
  }
  return [...listed.values()];
};

/**
 * Asks the install for the kind's places. Undefined when the install does
 * not run, does not handle the hook, or failed to answer: Settings then
 * shows the rows already saved.
 */
export const conversationPlaces = async (
  db: D1Database,
  pluginId: string,
  kind: string,
  run: RunPlacesHook,
): Promise<ReadonlyArray<ListedPlace> | undefined> => {
  const [{ loadRunningInstall, actingUserOf }, { installRecord }] =
    await Promise.all([
      import("../../../plugins/services/installs.js"),
      import("../../../plugins/services/requests.js"),
    ]);
  const install = await loadRunningInstall(db, pluginId);
  if (
    install === undefined ||
    !install.code.permissions.hooks.includes("conversation.places")
  )
    return undefined;
  const owner = actingUserOf(install);
  if (owner === undefined) return undefined;
  try {
    return placesOf(await run(installRecord(install), owner, kind));
  } catch (cause) {
    pluginSettingsLogger.warn("A plugin did not list its places.", {
      event: "conversation_places_failed",
      pluginId,
      kind,
      reason: (cause instanceof Error ? cause.message : String(cause)).slice(
        0,
        300,
      ),
    });
    return undefined;
  }
};
