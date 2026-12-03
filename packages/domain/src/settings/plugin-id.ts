import { Schema } from "effect";

export const PluginId = Schema.String.check(
  Schema.isPattern(
    /^plg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  ),
).pipe(Schema.brand("@dx/PluginId"));

export type PluginId = typeof PluginId.Type;

/**
 * The longest id a plugin call is counted and audited under: the one place
 * this length is stated. The `plugin_id` columns of `plugin_audit` and
 * `plugin_rate_admission` allow exactly this many characters, and a worker
 * test counts and audits an id of this length.
 *
 * The tables in {@link PLUGIN_ID_COLUMNS_HELD_SHORTER} allow less, each
 * for the ids it holds. Every call id form is at most 116 characters today
 * (`repository:` + a Project id + `:` + a name of at most 64), so a call id
 * fits a column of 128; widen those before any id form can pass 128.
 */
export const PLUGIN_CALL_ID_MAX_CHARS = 256;

/**
 * Every table whose `plugin_id` column allows fewer than
 * {@link PLUGIN_CALL_ID_MAX_CHARS} characters, with its length and the ids
 * it holds. A migration test reads every `plugin_id` check in the
 * migrations and fails one that is neither the call id's length nor listed
 * here with its own, so a new table that cuts an id short is a choice made
 * here, not by accident.
 */
export const PLUGIN_ID_COLUMNS_HELD_SHORTER = {
  /** Settings of the plugins dx bundles, by their short ids (0061). */
  plugin_setting: { maxChars: 64, holds: "bundled plugin ids" },
  /** Usage of the plugins dx bundles (0063). */
  plugin_usage_event: { maxChars: 64, holds: "bundled plugin ids" },
  /** Call ids; every form fits 128 today (0192). */
  plugin_host_usage: { maxChars: 128, holds: "call ids" },
  /** A plugin Orb's install (0242). */
  plugin_orb: { maxChars: 128, holds: "install ids" },
  /** The install a person links an account through (0255, 0256). */
  account_link_request: { maxChars: 128, holds: "install ids" },
  linked_account: { maxChars: 128, holds: "install ids" },
  /**
   * The install a conversation arrives through (0261): only an install
   * receives, never a draft's or a repository's plugin.
   */
  channel_thread: { maxChars: 128, holds: "install ids" },
  channel_inbox: { maxChars: 128, holds: "install ids" },
  /** The install a reply goes back through (0266). */
  channel_reply: { maxChars: 128, holds: "install ids" },
} as const satisfies Readonly<
  Record<string, { readonly maxChars: number; readonly holds: string }>
>;

/**
 * The length of the id a plugin call runs under
 * (`PluginInstallRecord.pluginId`): an install's {@link PluginId}
 * (`plg_<uuid>`), a draft's (`plg_draft-<hash>`), or a repository's
 * plugin's (`repository:<project>:<name>`). It checks the length only, not
 * which form.
 */
export const PluginCallId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(PLUGIN_CALL_ID_MAX_CHARS),
);
