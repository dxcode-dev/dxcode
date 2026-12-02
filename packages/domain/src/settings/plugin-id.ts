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
 * One table that stores call ids still allows less: `plugin_host_usage`
 * (0192) holds 128. Every id form below is at most 116 characters today
 * (`repository:` + a Project id + `:` + a name of at most 64), so it fits;
 * widen that column before any id form can pass 128.
 */
export const PLUGIN_CALL_ID_MAX_CHARS = 256;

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
