/**
 * The dx plugin API, version 1.
 *
 * A dx plugin is an Agent Plugins package (https://agent-plugins.org) whose
 * `plugin.json` names a JavaScript entry module under
 * `extensions["dev.dxcode"]`:
 *
 * ```json
 * {
 *   "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
 *   "name": "com.acme.guard",
 *   "version": "1.0.0",
 *   "extensions": {
 *     "dev.dxcode": {
 *       "apiVersion": 1,
 *       "entry": "dev.dxcode/index.js",
 *       "permissions": { "events": ["tool.call"], "network": ["api.acme.com"] }
 *     }
 *   }
 * }
 * ```
 *
 * The entry module's default export receives a {@link PluginAPI} once per
 * worker start and registers handlers and tools on it:
 *
 * ```js
 * export default function (dx) {
 *   dx.on("tool.call", (event) => {
 *     if (event.tool === "shell_command" && /push\s+--force/.test(String(event.input.command)))
 *       return { action: "reject-and-continue", message: "Force pushes are blocked." };
 *   });
 * }
 * ```
 *
 * Code can also ask a person something above the Thread's composer:
 *
 * ```js
 * dx.on("tool.call", async (event, ctx) => {
 *   if (event.tool !== "shell_command" || !/push\s+--force/.test(String(event.input.command))) return;
 *   const ok = await ctx.ui.confirm({ title: "Force push?", message: String(event.input.command) });
 *   return ok ? { action: "allow" } : { action: "reject-and-continue", message: "The person declined the force push." };
 * });
 * ```
 *
 * With `permissions.shell`, code runs commands in the Thread's Orb, in its
 * checkout:
 *
 * ```js
 * dx.registerTool({
 *   name: "last_commit",
 *   description: "The checkout's last commit subject.",
 *   execute: async (_input, ctx) => (await ctx.$`git log -1 --format=%s`).stdout,
 * });
 * ```
 *
 * With `permissions.threads` `["read", "post"]`, code reads Threads and
 * posts into them as the call's owner, marked as the plugin's:
 *
 * ```js
 * dx.registerCommand({
 *   id: "recap",
 *   title: "Post a recap",
 *   run: async (ctx) => {
 *     const recent = await ctx.thread.messages({ limit: 20, roles: ["assistant"] });
 *     await ctx.thread.note(`Recap: ${recent.length} replies so far.`);
 *   },
 * });
 * ```
 *
 * dx runs the code in an isolated Cloudflare Dynamic Worker with no network,
 * secrets, or storage of its own (and, with `host.orb`, as a process in the
 * Thread's Orb). Everything it may reach comes through the
 * {@link PluginContext} each call receives, and only what `permissions`
 * grants: a capability the plugin did not ask for has no object.
 */
import { PLUGIN_OPERATION_LIMITS } from "./operations.generated.js";
export { PLUGIN_OPERATION_LIMITS } from "./operations.generated.js";
/** The plugin API version this package describes. */
export const PLUGIN_API_VERSION = 1;
/** At most this many `agent.end` continuations in a row. */
export const MAX_AGENT_END_CONTINUATIONS = 5;
/** At most this many plugin quick actions show in one Thread. */
export const MAX_QUICK_ACTIONS_PER_THREAD =
  PLUGIN_OPERATION_LIMITS["thread.createQuickAction"].perThread;
// ─── Thread access ──────────────────────────────────────────────────────────
/** At most this many messages come back from one `messages()` call. */
export const MAX_THREAD_MESSAGES =
  PLUGIN_OPERATION_LIMITS["threads.messages"].messages;
/** Messages a plugin posts in one call, at most. */
export const MAX_THREAD_POSTS_PER_CALL =
  PLUGIN_OPERATION_LIMITS["threads.append"].perCall;
/** Posts a plugin makes into one Thread a minute, at most. */
export const MAX_THREAD_POSTS_PER_MINUTE =
  PLUGIN_OPERATION_LIMITS["threads.append"].perMinute;
// ─── Commands ───────────────────────────────────────────────────────────────
/** How long a command runs unless `timeoutMs` says otherwise. */
export const SHELL_DEFAULT_TIMEOUT_MS =
  PLUGIN_OPERATION_LIMITS.exec.defaultTimeoutMs;
/** The longest `timeoutMs`; the call's own time limit still applies. */
export const SHELL_MAX_TIMEOUT_MS = PLUGIN_OPERATION_LIMITS.exec.maxTimeoutMs;
/** stdout and stderr each keep at most their first this many bytes. */
export const SHELL_OUTPUT_BYTES = PLUGIN_OPERATION_LIMITS.exec.outputBytes;
// ─── Views and plugin calls ────────────────────────────────────────────
/** A chain of plugin calls (A calls B calls C) is at most this deep. */
export const MAX_PLUGIN_CALL_DEPTH =
  PLUGIN_OPERATION_LIMITS["plugins.call"].depth;
/** Types a plugin's default export: `export default definePlugin((dx) => …)`. */
export const definePlugin = (entry) => entry;
//# sourceMappingURL=index.js.map
