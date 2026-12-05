import { PLUGIN_EVENTS } from "@dxcode/plugin-api";
// The review lines alone: the hook and operation tables would bring their
// payload and input schemas, and the limits their descriptions state, to
// every screen that shows a review.
import { PLUGIN_HOOK_REVIEWS } from "@dxcode/plugin-api/hook-reviews";
import {
  CONVERSATIONS_RECEIVE_REVIEW,
  listInWords,
  PLUGIN_PERMISSION_REVIEW,
} from "@dxcode/plugin-api/permission-reviews";
import type {
  ScreenPermission,
  PluginBundleCode,
  PluginCodeEvent,
  PluginCodeThreadGrant,
  PluginCodeUiGrant,
  PluginPermission,
} from "./plugin-bundle.js";
import {
  isPluginRebuildMessage,
  pluginThreadGrants,
  RETIRED_PLUGIN_UI_GRANT,
  subscriptionParts,
} from "./plugin-bundle.js";
import {
  channelAddress,
  channelReceives,
  channelTakesReplies,
  channelTitle,
  type PluginChannel,
} from "./plugin-channel.js";
import { isCommandListener } from "./plugin-service.js";

/**
 * What a plugin can do, as sentences a person reads before installing or
 * updating it and on its Plugins page: "Calls api.linear.app", never
 * "Permission: network". Derived from the manifest alone, so the install
 * review, the update review, and the installed plugin say the same thing.
 */
export interface PluginCapability {
  /** Stable across versions, for lists and diffs. */
  readonly key: string;
  readonly text: string;
}

/** A plugin's contents as the manifest, a preview, or an install has them. */
export interface PluginCapabilityInput {
  readonly skills: ReadonlyArray<{ readonly name: string }>;
  /** Remote MCP servers by their URL. */
  readonly remoteServers: ReadonlyArray<{
    readonly name: string;
    readonly endpoint: string;
  }>;
  /** Local MCP servers by the command dxd runs in the Orb. */
  readonly localServers: ReadonlyArray<{
    readonly name: string;
    readonly command: string;
  }>;
  readonly code?: PluginBundleCode | undefined;
}

export { listInWords };

const hostOf = (endpoint: string) =>
  URL.canParse(endpoint) ? new URL(endpoint).host : endpoint;

// What each hook does, as the install review says it.
const EVENT_TEXT: Readonly<Record<PluginCodeEvent, string>> =
  Object.fromEntries(
    Object.entries(PLUGIN_HOOK_REVIEWS).map(([name, hook]) => [
      name,
      hook.review,
    ]),
  ) as Record<PluginCodeEvent, string>;

// Hooks another line of the review already covers: notifications, channels.
const SAID_ELSEWHERE: ReadonlySet<string> = new Set(
  Object.entries(PLUGIN_HOOK_REVIEWS)
    .filter(([, hook]) => "reviewedWith" in hook)
    .map(([name]) => name),
);

// What the operations under a permission do, from the operation table.
const review = PLUGIN_PERMISSION_REVIEW;
/** For a sentence that reads nothing of the manifest. */
const NO_MANIFEST = { permissions: { network: [], secrets: [], tools: [] } };
const UI_TEXT = {
  prompt: review["ui:prompt"].install(NO_MANIFEST),
  notify: review["ui:notify"].install(NO_MANIFEST),
  "quick-action": review["ui:quick-action"].install(NO_MANIFEST),
} as const satisfies Record<PluginCodeUiGrant, string>;

const THREAD_TEXT = {
  create: review["threads:create"].install(NO_MANIFEST),
  read: review["threads:read"].install(NO_MANIFEST),
  post: review["threads:post"].install(NO_MANIFEST),
} as const satisfies Record<PluginCodeThreadGrant, string>;

/** "every 15 minutes", "on a schedule", or "when it starts one". */
const schedule = (value: unknown) => {
  if (typeof value !== "object" || value === null) return "when it starts one";
  const every = (value as { readonly every?: unknown }).every;
  const cron = (value as { readonly cron?: unknown }).cron;
  const unit = { m: "minute", h: "hour", d: "day" } as const;
  if (typeof every === "string") {
    const count = Number(every.slice(0, -1));
    const name = unit[every.slice(-1) as keyof typeof unit] ?? "minute";
    return count === 1 ? `every ${name}` : `every ${count} ${name}s`;
  }
  return typeof cron === "string" ? "on a schedule" : "when it starts one";
};

/** What a screen's permission lets it use, in the review's words. */
const SCREEN_USES = {
  camera: "camera",
  microphone: "microphone",
  "display-capture": "screen sharing",
  "clipboard-read": "clipboard (read)",
  "clipboard-write": "clipboard (write)",
  fullscreen: "full screen",
} as const satisfies Record<ScreenPermission, string>;

/**
 * What the install review says of a plugin with a screen
 * (wiki/plugin-screens-design.md, "How a screen calls dx"): a screen runs
 * the plugin's code on dx's own origin with the person's session, so it can
 * do what they can, everywhere they can. The frame stops accidents, not a
 * plugin that means harm. Example: admin Mallory installs a screen in
 * workspace A; when Bob opens it, it can read Bob's Threads in workspace B.
 */
/**
 * The same, for a list that does not know the install's scope: the
 * capability list, an update's changes, and an agent's install card.
 */
const SCREEN_RUNS_AS_VIEWER =
  "Its screens run in the browser as whoever opens them, and can reach anything that person can in dx, including their personal Threads and other workspaces";

export const screenTrustSentence = (scope: "personal" | "workspace") =>
  scope === "workspace"
    ? "Its screens run in your members' browsers as them, and can reach anything they can in dx, including their personal Threads and other workspaces."
    : "Its screens run in your browser as you, and can reach anything you can in dx, including your other workspaces.";

/** Each thing the plugin can do, in the order a person checks them. */
export const pluginCapabilities = (
  input: PluginCapabilityInput,
): ReadonlyArray<PluginCapability> => {
  const out: Array<PluginCapability> = [];
  const add = (key: string, text: string) => out.push({ key, text });
  if (input.skills.length > 0)
    add(
      "skills",
      `Teaches dx ${input.skills.length === 1 ? "a skill" : `${input.skills.length} skills`}: ${listInWords(input.skills.map(({ name }) => name))}`,
    );
  for (const server of input.remoteServers)
    add(
      `mcp:${server.name}`,
      `Adds tools from ${hostOf(server.endpoint)} (${server.name})`,
    );
  for (const server of input.localServers)
    add(
      `command:${server.name}`,
      `Runs ${server.command} in each Thread's Orb to add tools (${server.name})`,
    );
  const code = input.code;
  if (code === undefined) return out;
  const { permissions } = code;
  if (permissions.network.length > 0)
    add("network", review.network.install(code));
  if (permissions.secrets.length > 0)
    add("secrets", review.secrets.install(code));
  if (permissions.tools.length > 0) add("tools", review.tools.install(code));
  if (permissions.ai) add("ai", review.ai.install(code));
  if (permissions.agents === true) add("agents", review.agents.install(code));
  for (const grant of pluginThreadGrants(permissions.threads))
    add(`threads:${grant}`, THREAD_TEXT[grant]);
  if (permissions.shell === true)
    add("shell", review.shell.install(NO_MANIFEST));
  if (code.hosts?.orb !== undefined)
    add(
      "orb",
      "Runs in each Thread's Orb, with its files, environment, and secrets",
    );
  // A program of its own on a plugin Orb: it costs Orb time while awake.
  if (code.service !== undefined) {
    add(
      "service",
      `Runs a program on a plugin Orb: ${code.service.run}${
        code.service.orb === "own" ? ", on an Orb of its own" : ""
      }${code.service.keepRunning ? ", kept running" : ", asleep when idle"}`,
    );
    if (code.service.http === true)
      add(
        "service-http",
        "Has a URL reachable from the internet; requests need a token this plugin issues",
      );
    if (code.service.mcp !== undefined)
      add(
        "service-mcp",
        "Runs MCP servers that people add in Settings → Integrations & MCP, with the commands, environment, and secrets they choose",
      );
    for (const tool of code.service.tools ?? [])
      add(`service-tool:${tool.name}`, `Gives the agent the ${tool.name} tool`);
  }
  // Direct triggers: a URL on dx's origin that anyone holding it may call,
  // answered by the plugin's code.
  for (const trigger of code.triggers ?? [])
    add(
      `trigger:${trigger.name}`,
      `Has a URL on the internet that answers callers (${trigger.name})${
        trigger.headers.length === 0
          ? ""
          : `, and reads the request ${trigger.headers.length === 1 ? "header" : "headers"} ${listInWords(trigger.headers)}`
      }`,
    );
  // Channels: dx hands it people's addresses, one delivery at a time.
  // A kind with `receive` also brings people's messages in, as them.
  for (const channel of code.channels ?? []) {
    add(`channel:${channel.kind}`, channelText(channel));
    if (channelReceives(channel))
      add(`receive:${channel.kind}`, receiveText(channel.kind));
    if (channelTakesReplies(channel))
      add(`reply:${channel.kind}`, replyText(channel.kind));
  }
  if (permissions.notifications === true)
    add("notifications", review.notifications.install(NO_MANIFEST));
  if (permissions.files !== undefined) {
    add("files", review.files.install(NO_MANIFEST));
    if (permissions.files.uploads === true)
      add("files:uploads", review["files:uploads"].install(NO_MANIFEST));
  }
  // Schedules and listeners: on the program when there is one, else inside
  // dx with no Orb, so no Orb cost.
  const where = code.service === undefined ? " inside dx, with no Orb" : "";
  for (const run of code.schedules ?? [])
    add(
      `schedule:${run.name}`,
      `Runs ${run.name} ${schedule("every" in run ? { every: run.every } : { cron: run.cron })}${where}, with no model`,
    );
  for (const listener of code.listeners ?? [])
    add(
      `listener:${listener.name}`,
      isCommandListener(listener)
        ? `Reads each line ${listener.run} prints`
        : `Listens to ${hostOf(listener.url)} inside dx, with no Orb`,
    );
  for (const grant of permissions.ui ?? [])
    if (grant !== RETIRED_PLUGIN_UI_GRANT) add(`ui:${grant}`, UI_TEXT[grant]);
  // The notifications and channel lines above already say what a plugin
  // hears about its asks and deliveries.
  for (const hook of permissions.hooks)
    if (!SAID_ELSEWHERE.has(hook)) add(`hook:${hook}`, EVENT_TEXT[hook]);
  if ((permissions.plugins ?? []).length > 0)
    add("plugins", review.plugins.install(code));
  // Events between plugins: what it tells the owner's other plugins, and
  // what it hears from them (wiki/plugin-events-design.md).
  if ((code.events ?? []).length > 0)
    add("events", review.events.install(code));
  for (const subscription of code.subscribes ?? [])
    add(`subscribes:${subscription}`, subscriptionText(subscription));
  // Each screen runs the plugin's code in the person's browser; what it
  // reaches from there, and what it may use, is its own line.
  for (const screen of code.screens ?? []) {
    const uses = screen.allow.map((permission) => SCREEN_USES[permission]);
    add(
      `screen:${screen.id}`,
      `Shows its ${screen.title} screen, which runs its own code in your browser${
        screen.connect.length === 0
          ? ""
          : `, connects to ${listInWords(screen.connect)}`
      }${uses.length === 0 ? "" : `, and uses your ${listInWords(uses)}`}`,
    );
  }
  if ((code.screens ?? []).length > 0)
    add("screens-trust", SCREEN_RUNS_AS_VIEWER);
  if ((code.exports ?? []).length > 0)
    add(
      "exports",
      `Lets other plugins call ${listInWords((code.exports ?? []).map(({ name }) => name))}`,
    );
  for (const binary of code.binaries ?? [])
    add(`binary:${binary.name}`, `Installs ${binary.name} before it runs`);
  if (code.archivedThreads === "live")
    add("archived", "Keeps working in archived Threads");
  const required = code.settings.filter(({ required }) => required);
  if (required.length > 0)
    add(
      "settings",
      `Needs you to set ${listInWords(required.map(({ label }) => label))}`,
    );
  return out;
};

/** An event the plugin hears, as the install review says it. */
const subscriptionText = (subscription: string) => {
  const { emitter, name, dx } = subscriptionParts(subscription);
  if (!dx)
    return `Acts when the ${emitter} plugin says ${name}, as this plugin`;
  // One of dx's events says it as the hook it replaced did.
  return Object.hasOwn(PLUGIN_EVENTS, name)
    ? PLUGIN_EVENTS[name as keyof typeof PLUGIN_EVENTS].review
    : `Acts when dx says ${name}, as this plugin`;
};

/**
 * One value of the `events` row the update review compares: an event it
 * emits, the shape of one's data, or an event it hears.
 */
const eventChangeText = (value: string) => {
  if (value.startsWith("emits:"))
    return review.events.change(value.slice("emits:".length));
  if (value.startsWith("data:"))
    return `The shape of ${value.slice("data:".length).split("#", 1)[0]}'s data`;
  if (value.startsWith("hears:"))
    return subscriptionText(value.slice("hears:".length));
  return value;
};

/** A channel a plugin provides, as the install review says it. */
const channelText = (channel: PluginChannel) =>
  channelAddress(channel) === "phone"
    ? "Places dx's urgent calls: it receives the phone numbers people confirmed"
    : `Delivers dx's notifications on ${channelTitle(channel)}: it receives the ${channelTitle(channel)} account each person linked`;

/** A kind that brings messages in, as the install review says it. */
const receiveText = (kind: string) =>
  `${CONVERSATIONS_RECEIVE_REVIEW(NO_MANIFEST)} (${kind})`;

/** A kind that takes the agent's replies, as the install review says it. */
const replyText = (kind: string) =>
  `${PLUGIN_HOOK_REVIEWS["conversation.reply"].review} (${kind})`;

/** The internal names of where plugin code runs, as a person reads them. */
const HOST_CHANGE_TEXT: Readonly<Record<string, string>> = {
  orb: "Runs in each Thread's Orb, with its files, environment, and secrets",
  worker: "Runs its own code",
};

/**
 * One grant an update adds or drops, as a sentence: the update review's
 * line for `{ permission, value }` from the permission diff.
 */
export const pluginPermissionChangeText = (
  permission: PluginPermission,
  value: string,
): string => {
  switch (permission) {
    case "code":
      return value === "runs code"
        ? "Runs its own code"
        : `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`;
    case "hooks":
      return value in EVENT_TEXT
        ? EVENT_TEXT[value as PluginCodeEvent]
        : `Runs on ${value}`;
    case "network":
      return review.network.change(value);
    case "secrets":
      return review.secrets.change(value);
    case "tools":
      return review.tools.change(value);
    case "ui":
      return value in UI_TEXT ? UI_TEXT[value as PluginCodeUiGrant] : value;
    case "ai":
      return review.ai.change(value);
    case "threads":
      return `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`;
    case "models":
      return `Asks ${value} questions`;
    case "agents":
      return review.agents.change(value);
    case "shell":
      return review.shell.change(value);
    case "settings":
      return `Needs you to set ${value}`;
    case "mcp":
      return `Adds tools from ${value}`;
    case "commands":
      return `Runs ${value} in each Thread's Orb`;
    case "binaries":
      return `Installs ${value}`;
    case "plugins":
      return review.plugins.change(value);
    case "views":
      // A new screen runs as whoever opens it: the update says so too.
      return value.startsWith("Screen: ")
        ? `${value}. ${SCREEN_RUNS_AS_VIEWER}`
        : value;
    case "exports":
      return `Lets other plugins call ${value}`;
    case "events":
      return eventChangeText(value);
    case "hosts":
      return HOST_CHANGE_TEXT[value] ?? "Runs in a new place";
    case "service":
      return value.charAt(0).toUpperCase() + value.slice(1);
    case "files":
      return value === "take people's uploads"
        ? review["files:uploads"].install(NO_MANIFEST)
        : review.files.install(NO_MANIFEST);
    case "notifications":
      if (value.startsWith("receive:"))
        return receiveText(value.slice("receive:".length));
      if (value.startsWith("reply:"))
        return replyText(value.slice("reply:".length));
      return value === "send"
        ? "Notifies people about Threads"
        : channelText(
            value === "phone"
              ? { kind: value }
              : { kind: value, address: "account" },
          );
  }
};

/**
 * Why an installed plugin must be rebuilt, or undefined when it loads.
 * Two cases:
 * - The stored version uses a feature dx removed and no longer runs (its
 *   own container, the Durable Object's jobs, the manifest's `tier`): Core
 *   lists `pluginRebuildMessage` under what it skipped, and the plugin does
 *   not load.
 * - It asks for plugin panes or views its own code drew (`panes`,
 *   `paneConnect`, the object form of `views`, the `pane` UI grant), which
 *   dx removed: those decode unread and the rest of the plugin works.
 */
export const pluginRebuildReason = (bundle: {
  readonly skipped: ReadonlyArray<{
    readonly path: string;
    readonly reason: string;
  }>;
  readonly code?: PluginBundleCode | undefined;
}): string | undefined => {
  const removed = bundle.skipped.find(({ reason }) =>
    isPluginRebuildMessage(reason),
  )?.reason;
  if (removed !== undefined) return removed;
  const code = bundle.code;
  if (code === undefined) return undefined;
  return code.panes !== undefined ||
    code.views !== undefined ||
    code.paneConnect !== undefined ||
    code.permissions.ui?.includes(RETIRED_PLUGIN_UI_GRANT) === true
    ? "It asks for panels or pages drawn by its own code, which dx removed."
    : undefined;
};
