import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";

/**
 * How long a person has to finish a link, confirming it included, from
 * Connect: `PLUGIN_LIMITS["accounts.complete"].linkMinutes`, which the
 * operation's description and every UI's refusal text also read.
 */
export const LINK_TTL_MS =
  PLUGIN_LIMITS["accounts.complete"].linkMinutes * 60_000;
