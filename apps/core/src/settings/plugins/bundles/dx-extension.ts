import {
  ACCOUNT_LINK_EVENT,
  ACCOUNT_UNLINKED_EVENT,
  ASK_SENDER_EVENTS,
  CHANNEL_DELIVER_EVENT,
  CHANNEL_WITHDRAW_EVENT,
  CONVERSATION_REPLY_EVENT,
  channelReceives,
  DIRECT_TRIGGER_EVENT,
  directTriggerHeaderRefusal,
  MAX_DIRECT_TRIGGER_HEADERS,
  MAX_PLUGIN_AGENT_MODES,
  MAX_PLUGIN_BINARIES,
  MAX_PLUGIN_CHANNELS,
  MAX_PLUGIN_CODE_MODELS,
  MAX_PLUGIN_CODE_MODULE_BYTES,
  MAX_PLUGIN_CODE_MODULES,
  MAX_PLUGIN_CODE_TOTAL_BYTES,
  MAX_PLUGIN_DIRECT_TRIGGERS,
  MAX_PLUGIN_MCP_PRESETS,
  MAX_PLUGIN_SERVICE_LISTENERS,
  MAX_PLUGIN_SERVICE_SCHEDULES,
  MAX_PLUGIN_SERVICE_TOOLS,
  PLUGIN_ARCHIVED_MODES,
  PLUGIN_CODE_EVENTS,
  PLUGIN_CODE_THREAD_GRANTS,
  PLUGIN_CODE_UI_GRANTS,
  PLUGIN_HOOKS_OLD_KEY,
  PLUGIN_HOST_KINDS,
  PLUGIN_SECRET_SOURCES,
  PLUGIN_SERVICE_APP_PATH,
  PLUGIN_SETTING_COLUMN_TYPE_NAMES,
  PLUGIN_SETTING_TYPES,
  PluginAgentMode,
  type PluginArchivedMode,
  type PluginChannel,
  PluginChannelKind,
  PluginCodeBinary,
  type PluginCodeHosts,
  PluginCodeModel,
  PluginCodePermissions,
  PluginCodeSetting,
  type PluginDataViewEntry,
  PluginDirectTrigger,
  type PluginEventDeclaration,
  type PluginObjectDeclaration,
  type PluginExport,
  type PluginHostKind,
  PluginMcpPreset,
  type PluginScreenEntry,
  type PluginSecretSource,
  PluginService,
  PluginServiceListener,
  type PluginServiceMcp,
  PluginServiceSchedule,
  pluginRebuildMessage,
  pluginSettingAccepts,
  pluginSettingTypeList,
  RESERVED_CHANNEL_KINDS,
  RETIRED_PLUGIN_UI_GRANT,
} from "@dx/domain";
import { DX_EVENT_EMITTER, PLUGIN_EVENT_NAMES } from "@dxcode/plugin-api";
import { Effect, Option, Schema } from "effect";
import {
  guard,
  guardHint,
  PluginGuardBindings,
} from "../../../plugins/guards.js";
import { lucideIconExists } from "../../../plugins/icons/icons.js";
import { everyMs, parseCron } from "../../../plugins/services/schedule-spec.js";
import {
  type BundleFolder,
  isRecord,
  manifestPath,
  reject,
  skipUnknownFields,
} from "./bundle-reader.js";
import { readDxDataViews } from "./dx-data-views.js";
import { readDxEvents, readDxSubscriptions } from "./dx-events.js";
import { readDxObjects } from "./dx-objects.js";
import {
  isScreenEntry,
  type PluginWebFile,
  readDxScreens,
} from "./dx-screens.js";
import { readDxCallTargets, readDxExports } from "./dx-views.js";
import {
  type PluginIconFile,
  readItemIcon,
  readItemIconAssets,
} from "./plugin-icon.js";

/**
 * Reads dx's namespace in an Agent Plugins manifest,
 * `extensions["dev.dxcode"]`: the code layer's entry module, the permissions
 * its code asks for, and the settings the installer fills. Nothing here runs.
 * A malformed block turns off only dx's layers: the reason is listed as
 * skipped and the portable layer (skills, MCP servers) still loads.
 */

export const DX_EXTENSION_NAMESPACE = "dev.dxcode";

/** Code lives in this folder at the plugin root. */
const CODE_FOLDER = DX_EXTENSION_NAMESPACE;

const blockFields = new Set([
  "apiVersion",
  "entry",
  "host",
  "permissions",
  "settings",
  "agentModes",
  "binaries",
  "icon",
  "archivedThreads",
  // Retired: `skipRetired` says what to use instead.
  "panes",
  "views",
  "exports",
  "events",
  "subscribes",
  "objects",
  "service",
  "schedules",
  "listeners",
  "triggers",
  "channels",
  // Bundled plugins' places; an installed plugin's are skipped.
  "contributes",
]);

/**
 * Why an installed plugin's `contributes` is skipped: these places are
 * drawn by dx's own code, from bundled plugins (`@dx/domain`
 * `BUNDLED_PLUGINS`), until installed plugins get them.
 */
export const CONTRIBUTES_BUNDLED_ONLY =
  "Dock links, top-level pages, Thread panels drawn by dx, link previews, and artifact kinds come only from plugins built into dx for now. Show a screen with views instead.";

const permissionFields = new Set([
  "hooks",
  // The hook list's name before 2026-12-03, read as `hooks`.
  PLUGIN_HOOKS_OLD_KEY,
  "network",
  "secrets",
  "tools",
  "ai",
  "ui",
  "threads",
  "models",
  "agents",
  "shell",
  "notifications",
  "files",
  "plugins",
]);

const isModule = (path: string) => /\.m?js$/.test(path);
const isTypeScript = (path: string) => /\.(?:ts|mts)$/.test(path);

/** What an author uses instead of plugin panes and code-drawn views. */
const USE_A_VIEW =
  "Describe the screen as a view: list it in views with a JSON file (see examples/plugins/log-watch).";

/**
 * Plugin panes, their `connect`, the `pane` UI grant, and the object form
 * of `views` (tabs, pages, and Thread types drawn by code) were removed on
 * 2026-11-25. Each is skipped, with what to use instead; the rest of the
 * plugin loads.
 */
const skipRetired = (
  block: Record<string, unknown>,
  label: string,
  skip: (path: string, reason: string) => void,
) => {
  if (block.panes !== undefined)
    skip(`${label}.panes`, `Plugin panes were removed. ${USE_A_VIEW}`);
  if (Array.isArray(block.panes))
    for (const [index, pane] of block.panes.entries())
      if (isRecord(pane) && pane.connect !== undefined)
        skip(
          `${label}.panes[${index}].connect`,
          `A pane's hosts, Portal ports, and WebRTC were removed with plugin panes. ${USE_A_VIEW}`,
        );
  if (isRecord(block.views))
    skip(
      `${label}.views`,
      'Views drawn by plugin code (tabs, pages, and Thread types) were removed. List each view in views as a list entry with a JSON file and where it shows, such as show: ["page"]; a view with show: ["app"] is a Thread type (see examples/plugins/log-watch).',
    );
  const permissions = block.permissions;
  if (
    isRecord(permissions) &&
    Array.isArray(permissions.ui) &&
    permissions.ui.includes(RETIRED_PLUGIN_UI_GRANT)
  )
    skip(
      `${label}.permissions.ui`,
      `The pane UI permission was removed with plugin panes; views need no permission. ${USE_A_VIEW}`,
    );
};

export interface PluginCodeModule {
  readonly path: string;
  readonly content: string;
}

export interface ReadPluginCode {
  readonly apiVersion: 1;
  readonly host: "worker";
  /** Absent for a plugin whose only code is its service. */
  readonly entry?: string;
  /** A program on a plugin Orb, with its schedules and listeners. */
  readonly service?: PluginService;
  readonly schedules?: ReadonlyArray<PluginServiceSchedule>;
  readonly listeners?: ReadonlyArray<PluginServiceListener>;
  /** Entry modules per host, when the manifest used the object form. */
  readonly hosts?: PluginCodeHosts;
  readonly permissions: PluginCodePermissions;
  readonly settings: ReadonlyArray<PluginCodeSetting>;
  readonly agentModes?: ReadonlyArray<PluginAgentMode>;
  /** Native tools for the Orb host. */
  readonly binaries?: ReadonlyArray<PluginCodeBinary>;
  /** Views described as data, from the array form of `views`. */
  readonly dataViews?: ReadonlyArray<PluginDataViewEntry>;
  /** Their files, stored with the version's files (not loaded as code). */
  readonly viewFiles?: ReadonlyArray<PluginCodeModule>;
  /** Screens: views whose module under `web/` the plugin's code draws. */
  readonly screens?: ReadonlyArray<PluginScreenEntry>;
  /** The sha256 of the sorted `web/` file list, for an install. */
  readonly webTree?: string;
  /** Every `web/` file with its bytes, which an install puts in R2. */
  readonly webFiles?: ReadonlyArray<PluginWebFile>;
  /** Functions other plugins may call. */
  readonly exports?: ReadonlyArray<PluginExport>;
  /** Events its code emits, and events of other plugins it hears. */
  readonly events?: ReadonlyArray<PluginEventDeclaration>;
  readonly subscribes?: ReadonlyArray<string>;
  /** Its own objects (wiki/plugin-objects-design.md). */
  readonly objects?: ReadonlyArray<PluginObjectDeclaration>;
  /** Direct triggers dx makes with the install. */
  readonly triggers?: ReadonlyArray<PluginDirectTrigger>;
  /** Channels it delivers dx's notifications on. */
  readonly channels?: ReadonlyArray<PluginChannel>;
  /** Every JavaScript module under `dev.dxcode/`, entry first. */
  readonly modules: ReadonlyArray<PluginCodeModule>;
  readonly archivedThreads?: PluginArchivedMode;
  readonly iconAssets?: Readonly<Record<string, string>>;
  /** Item icon files to store by hash. */
  readonly iconFiles?: ReadonlyArray<PluginIconFile>;
}

const isArchivedMode = (value: unknown): value is PluginArchivedMode =>
  (PLUGIN_ARCHIVED_MODES as ReadonlyArray<unknown>).includes(value);

const stringList = (value: unknown): ReadonlyArray<string> | undefined =>
  value === undefined
    ? []
    : Array.isArray(value) && value.every((item) => typeof item === "string")
      ? value
      : undefined;

interface SecretEntry {
  readonly name: string;
  readonly from?: PluginSecretSource;
}

/**
 * `permissions.secrets`: names from Secrets & Env Vars, or
 * `{ name, from }` for a secret the install holds itself.
 */
const secretList = (value: unknown): ReadonlyArray<SecretEntry> | undefined => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const entries: Array<SecretEntry> = [];
  for (const item of value) {
    if (typeof item === "string") entries.push({ name: item });
    else if (
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      typeof (item as { name?: unknown }).name === "string" &&
      (PLUGIN_SECRET_SOURCES as ReadonlyArray<unknown>).includes(
        (item as { from?: unknown }).from,
      ) &&
      Object.keys(item).every((key) => key === "name" || key === "from")
    )
      entries.push(item as SecretEntry);
    else return undefined;
  }
  return entries;
};

const secretSourcesOf = (entries: ReadonlyArray<SecretEntry>) => {
  const sources = Object.fromEntries(
    entries.flatMap((entry) =>
      entry.from === undefined ? [] : [[entry.name, entry.from] as const],
    ),
  );
  return Object.keys(sources).length === 0 ? {} : { secretSources: sources };
};

/**
 * Whether the plugin's own files must be kept for the Orb (and exported
 * again): a binary that names a file in the plugin needs it there.
 */
export const codeNeedsPluginFiles = (code: ReadPluginCode | undefined) =>
  // ─── The Orb host and a service run the plugin's files ───
  code?.hosts?.orb !== undefined ||
  code?.service !== undefined ||
  (code?.binaries ?? []).some(
    ({ url, path }) => url === undefined && path !== undefined,
  );

/**
 * Why a bundle is refused for its channels: a kind that brings
 * conversations in (`receive: true`) also takes the agent's replies
 * (`updates: ["reply"]`), or a message dx could not deliver would tell
 * nobody. A plugin that wants silence accepts the reply and posts nothing.
 * Refused whole, never by turning the code layer off, so an update that
 * drops replies is refused and the installed version keeps running.
 */
export const channelsRefusal = (block: unknown): string | undefined => {
  const channels = isRecord(block) ? block.channels : undefined;
  if (!Array.isArray(channels)) return undefined;
  const index = channels.findIndex(
    (channel: unknown) =>
      isRecord(channel) &&
      channel.receive === true &&
      !(Array.isArray(channel.updates) && channel.updates.includes("reply")),
  );
  return index < 0
    ? undefined
    : `plugin.json#extensions.${DX_EXTENSION_NAMESPACE}.channels[${index}]: a kind that receives also takes the agent's replies; add updates: ["reply"] and handle conversation.reply (answer accepted: true to post nothing).`;
};

export const readDxExtension = Effect.fn("readDxExtension")(function* (
  folder: BundleFolder,
  block: unknown,
  /** The plugin's own name, which `permissions.plugins` may not list. */
  pluginName = "",
  /**
   * A draft (`dxd plugin load`) runs all of its code from its folder in
   * the Thread's Orb under Node: any entry may be TypeScript, and no module
   * is read or kept.
   */
  options: { readonly draft?: boolean } = {},
) {
  const draft = options.draft === true;
  const label = `plugin.json#extensions.${DX_EXTENSION_NAMESPACE}`;
  const off = (reason: string) => {
    folder.skip(label, `${reason} dx's code layer is off for this plugin.`);
    return undefined;
  };
  if (block === undefined) {
    if (folder.under(CODE_FOLDER).length > 0)
      folder.skip(
        `${CODE_FOLDER}/`,
        `plugin.json has no extensions.${DX_EXTENSION_NAMESPACE} block naming an entry module.`,
      );
    return undefined;
  }
  if (!isRecord(block)) return off("The block is not an object.");
  if (block.contributes !== undefined)
    folder.skip(`${label}.contributes`, CONTRIBUTES_BUNDLED_ONLY);
  // A block with only an icon, or a bundled plugin's places, describes a
  // plugin that has no code.
  const fields = Object.keys(block);
  if (
    fields.every((field) => field === "icon") ||
    (block.contributes !== undefined &&
      fields.every((field) =>
        ["icon", "apiVersion", "contributes"].includes(field),
      ))
  )
    return undefined;
  // Features dx removed: the plugin must be rebuilt, not run half.
  const rebuild = pluginRebuildMessage({
    ...block,
    hosts: isRecord(block.host) ? block.host : undefined,
  });
  if (rebuild !== undefined) return off(rebuild);
  const skipField = (path: string, reason: string) => folder.skip(path, reason);
  skipUnknownFields(skipField, block, [...blockFields], label);
  skipRetired(block, label, skipField);
  if (block.apiVersion !== 1)
    return off("apiVersion must be 1, the plugin API version dx supports.");
  // ─── Hosts ───
  // `host` is "worker" or an object of entry modules per host; the object
  // form is normalized into `entry` (the Worker's module) plus `hosts`.
  const checkEntry = (field: string, value: unknown) => {
    if (typeof value !== "string")
      return { error: `${field} must name an entry module.` } as const;
    const path = manifestPath(value);
    if (path === "outside" || path === "")
      return { error: `${field} must be a file inside the plugin.` } as const;
    if (!path.startsWith(`${CODE_FOLDER}/`))
      return {
        error: `${field} must be inside the ${CODE_FOLDER}/ folder.`,
      } as const;
    // Code that runs in an Orb runs under Node, which loads TypeScript;
    // a function inside dx runs JavaScript only.
    const typeScript = isTypeScript(path);
    if (typeScript && !draft && field !== "host.orb")
      return {
        error: `dx runs JavaScript for ${field}, a function inside dx. Build the TypeScript to a .js module and point ${field} at it, or run the code in the Thread's Orb as host.orb, which may be TypeScript.`,
      } as const;
    if (/\.tsx$/.test(path))
      return {
        error: `${field} is a .tsx file; use .ts, .mts, .js, or .mjs.`,
      } as const;
    if (!isModule(path) && !typeScript)
      return {
        error: `${field} must be a .js or .mjs module${draft ? ", or .ts or .mts" : ""}.`,
      } as const;
    if (!folder.files.has(path))
      return { error: `${path} is missing.` } as const;
    return { path } as const;
  };
  // ─── Service ───
  // A service is a program in any language; with one, the Worker entry is
  // optional and a plugin may have no JavaScript for dx to run.
  const service = readService(block, label, skipField);
  if (service !== undefined && !service.ok) return off(service.reason);
  const serviceOnly =
    service?.value.service !== undefined &&
    block.entry === undefined &&
    block.host === undefined;
  const rawHost = block.host ?? "worker";
  let entry: string | undefined;
  let hosts: PluginCodeHosts | undefined;
  if (serviceOnly) {
    entry = undefined;
  } else if (typeof rawHost === "string") {
    if (rawHost !== "worker")
      return off(
        `host must be worker, or an object naming an entry module per host: ${PLUGIN_HOST_KINDS.join(", ")}.`,
      );
    if (typeof block.entry !== "string")
      return off("entry must name the code's entry module.");
    const checked = checkEntry("entry", block.entry);
    if ("error" in checked) return off(checked.error ?? "");
    entry = checked.path;
  } else {
    if (!isRecord(rawHost))
      return off(
        `host must be worker, or an object naming an entry module per host: ${PLUGIN_HOST_KINDS.join(", ")}.`,
      );
    const unknownHosts = Object.keys(rawHost).filter(
      (kind) => !(PLUGIN_HOST_KINDS as ReadonlyArray<string>).includes(kind),
    );
    if (unknownHosts.length > 0)
      return off(
        `dx has no host named ${unknownHosts.join(", ")}. Hosts: ${PLUGIN_HOST_KINDS.join(", ")}.`,
      );
    if (
      block.entry !== undefined &&
      rawHost.worker !== undefined &&
      block.entry !== rawHost.worker
    )
      return off(
        "entry and host.worker name different modules; name the Worker's module once.",
      );
    const paths: Partial<Record<PluginHostKind, string>> = {};
    // `worker` defaults to `entry`.
    const named = {
      ...(block.entry === undefined ? {} : { worker: block.entry }),
      ...rawHost,
    } as Record<string, unknown>;
    for (const kind of PLUGIN_HOST_KINDS) {
      if (named[kind] === undefined) continue;
      const checked = checkEntry(`host.${kind}`, named[kind]);
      if ("error" in checked) return off(checked.error ?? "");
      paths[kind] = checked.path;
    }
    const first = PLUGIN_HOST_KINDS.map((kind) => paths[kind]).find(
      (path) => path !== undefined,
    );
    if (first === undefined)
      return off("host names no entry module for any host.");
    entry = paths.worker ?? first;
    if (!draft && isTypeScript(entry))
      return off(
        `The function that registers ${pluginName || "the plugin"}'s tools runs inside dx and must be JavaScript. Add a JavaScript host.worker entry; Orb code (host.orb) may stay TypeScript.`,
      );
    hosts = paths;
  }

  // Permissions: every list is checked whole; a bad one turns the layer off,
  // since a narrower grant than the author meant would run code half-blind.
  const rawPermissions = block.permissions ?? {};
  if (!isRecord(rawPermissions)) return off("permissions is not an object.");
  for (const field of Object.keys(rawPermissions))
    if (!permissionFields.has(field))
      folder.skip(
        `${label}.permissions.${field}`,
        "dx does not grant this permission yet; ignored.",
      );
  if (
    rawPermissions.hooks !== undefined &&
    rawPermissions[PLUGIN_HOOKS_OLD_KEY] !== undefined
  )
    return off(
      `permissions lists hooks twice: keep hooks and remove ${PLUGIN_HOOKS_OLD_KEY}, its name before 2026-12-03.`,
    );
  // A manifest written before the rename names the list `events`. A hook
  // that became one of dx's events is heard as its subscription.
  const listed = stringList(
    rawPermissions.hooks ?? rawPermissions[PLUGIN_HOOKS_OLD_KEY],
  );
  const movedHooks = (listed ?? []).filter((hook) =>
    (PLUGIN_EVENT_NAMES as ReadonlyArray<string>).includes(hook),
  );
  const hooks = listed?.filter((hook) => !movedHooks.includes(hook));
  for (const hook of movedHooks)
    folder.skip(
      `${label}.permissions.hooks`,
      `${hook} is one of dx's events now; dx reads it as subscribes: ["${DX_EVENT_EMITTER}:${hook}"]. Write that instead.`,
    );
  const network = stringList(rawPermissions.network);
  if (
    Array.isArray(rawPermissions.secrets) &&
    rawPermissions.secrets.some(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        (item as { from?: unknown }).from === "deployment",
    )
  )
    return off(
      'This dx does not provide deployment secrets yet: permissions.secrets may mark a name { name, from: "install" } or { name, from: "admin" }.',
    );
  const secretEntries = secretList(rawPermissions.secrets);
  const secrets = secretEntries?.map((entry) => entry.name);
  const tools = stringList(rawPermissions.tools);
  // The retired `pane` grant is skipped (skipRetired says why), not refused.
  const ui = stringList(rawPermissions.ui)?.filter(
    (grant) => grant !== RETIRED_PLUGIN_UI_GRANT,
  );
  const models = stringList(rawPermissions.models);
  if (
    models === undefined ||
    hooks === undefined ||
    network === undefined ||
    secrets === undefined ||
    tools === undefined ||
    ui === undefined
  )
    return off(
      'Each permission list must be a list of text; a secret may also be { name, from: "install" | "admin" }.',
    );
  const twice = secretEntries?.find(
    (entry, index) =>
      secretEntries.findIndex((other) => other.name === entry.name) !== index &&
      secretEntries.some(
        (other) => other.name === entry.name && other.from !== entry.from,
      ),
  );
  if (twice !== undefined)
    return off(
      `permissions.secrets lists ${twice.name} twice, from different places.`,
    );
  const unknownHooks = hooks.filter(
    (hook) => !(PLUGIN_CODE_EVENTS as ReadonlyArray<string>).includes(hook),
  );
  if (unknownHooks.length > 0)
    return off(
      `dx has no hook named ${unknownHooks.join(", ")}. Hooks: ${PLUGIN_CODE_EVENTS.join(", ")}.`,
    );
  const unknownUi = ui.filter(
    (grant) =>
      !(PLUGIN_CODE_UI_GRANTS as ReadonlyArray<string>).includes(grant),
  );
  if (unknownUi.length > 0)
    return off(
      `dx has no UI permission named ${unknownUi.join(", ")}. UI permissions: ${PLUGIN_CODE_UI_GRANTS.join(", ")}.`,
    );
  if (rawPermissions.ai !== undefined && typeof rawPermissions.ai !== "boolean")
    return off("permissions.ai must be true or false.");
  // `true` is the original form and means ["create"]; a list names grants.
  const threadGrants =
    typeof rawPermissions.threads === "boolean" ||
    rawPermissions.threads === undefined
      ? undefined
      : stringList(rawPermissions.threads);
  if (
    rawPermissions.threads !== undefined &&
    typeof rawPermissions.threads !== "boolean" &&
    threadGrants === undefined
  )
    return off(
      `permissions.threads must be true or a list of ${PLUGIN_CODE_THREAD_GRANTS.join(", ")}.`,
    );
  const unknownThreads = (threadGrants ?? []).filter(
    (grant) =>
      !(PLUGIN_CODE_THREAD_GRANTS as ReadonlyArray<string>).includes(grant),
  );
  if (unknownThreads.length > 0)
    return off(
      `dx has no Thread permission named ${unknownThreads.join(", ")}. Thread permissions: ${PLUGIN_CODE_THREAD_GRANTS.join(", ")}.`,
    );
  if (
    rawPermissions.agents !== undefined &&
    typeof rawPermissions.agents !== "boolean"
  )
    return off("permissions.agents must be true or false.");
  const badModels = models.filter(
    (model) => !Schema.is(PluginCodeModel)(model),
  );
  if (badModels.length > 0)
    return off(
      `permissions.models lists ${badModels.join(", ")}: name each as provider/model, such as anthropic/claude-sonnet-5-5, or as a dx mode: low, medium, high, or ultra.`,
    );
  if (new Set(models).size > MAX_PLUGIN_CODE_MODELS)
    return off(
      `permissions.models lists more than ${MAX_PLUGIN_CODE_MODELS} models.`,
    );
  if (
    rawPermissions.shell !== undefined &&
    typeof rawPermissions.shell !== "boolean"
  )
    return off("permissions.shell must be true or false.");
  if (
    rawPermissions.notifications !== undefined &&
    typeof rawPermissions.notifications !== "boolean"
  )
    return off("permissions.notifications must be true or false.");
  // Files in its own folder: true, or { uploads: true } to take uploads.
  const rawFiles = rawPermissions.files;
  if (
    rawFiles !== undefined &&
    typeof rawFiles !== "boolean" &&
    !(
      typeof rawFiles === "object" &&
      rawFiles !== null &&
      !Array.isArray(rawFiles) &&
      Object.keys(rawFiles).every((key) => key === "uploads") &&
      ((rawFiles as { uploads?: unknown }).uploads === undefined ||
        typeof (rawFiles as { uploads?: unknown }).uploads === "boolean")
    )
  )
    return off(
      'permissions.files must be true, or { "uploads": true } to let people upload files to it.',
    );
  const files =
    rawFiles === true
      ? {}
      : typeof rawFiles === "object" && rawFiles !== null
        ? (rawFiles as { uploads?: boolean }).uploads === true
          ? { uploads: true }
          : {}
        : undefined;
  // The plugins ctx.plugins.call may reach.
  const callTargets = readDxCallTargets(rawPermissions.plugins, pluginName);
  if (!callTargets.ok) return off(callTargets.reason);
  // A schedule without a service, and a URL listener, are events for the
  // function code: declaring them grants the event.
  const implied = [
    ...(service?.ok === true &&
    service.value.service === undefined &&
    (service.value.schedules?.length ?? 0) > 0
      ? ["job.run"]
      : []),
    ...(service?.ok === true &&
    (service.value.listeners ?? []).some((listener) => "url" in listener)
      ? ["listener.event"]
      : []),
    // A direct trigger's requests reach the code as this event.
    ...(Array.isArray(block.triggers) && block.triggers.length > 0
      ? [DIRECT_TRIGGER_EVENT]
      : []),
    // So do the deliveries on a channel it provides, and their withdrawal,
    // and for a kind on `account`, people linking and removing accounts.
    ...(Array.isArray(block.channels) && block.channels.length > 0
      ? [CHANNEL_DELIVER_EVENT, CHANNEL_WITHDRAW_EVENT]
      : []),
    ...(Array.isArray(block.channels) &&
    block.channels.some(
      (channel: unknown) => isRecord(channel) && channel.address === "account",
    )
      ? [ACCOUNT_LINK_EVENT, ACCOUNT_UNLINKED_EVENT]
      : []),
    // And for a kind whose conversations take replies, the agent's replies.
    ...(Array.isArray(block.channels) &&
    block.channels.some(
      (channel: unknown) =>
        isRecord(channel) &&
        channel.receive === true &&
        Array.isArray(channel.updates) &&
        channel.updates.includes("reply"),
    )
      ? [CONVERSATION_REPLY_EVENT]
      : []),
    // And for a list setting, Settings asking for the kind's places.
    ...(Array.isArray(block.settings) &&
    block.settings.some(
      (setting: unknown) =>
        isRecord(setting) && setting.type === "list" && "places" in setting,
    )
      ? ["conversation.places"]
      : []),
    // A plugin that notifies people hears about the asks it opens.
    ...(rawPermissions.notifications === true ? ASK_SENDER_EVENTS : []),
  ];
  const permissions = Schema.decodeUnknownOption(PluginCodePermissions)({
    hooks: [...new Set([...hooks, ...implied])],
    network: [...new Set(network.map((host) => host.toLowerCase()))],
    secrets: [...new Set(secrets)],
    ...secretSourcesOf(secretEntries ?? []),
    tools: [...new Set(tools)],
    ai: rawPermissions.ai === true,
    ...(ui.length === 0 ? {} : { ui: [...new Set(ui)] }),
    ...(rawPermissions.threads === true
      ? { threads: true }
      : threadGrants !== undefined && threadGrants.length > 0
        ? {
            threads: PLUGIN_CODE_THREAD_GRANTS.filter((grant) =>
              threadGrants.includes(grant),
            ),
          }
        : {}),
    ...(models.length === 0 ? {} : { models: [...new Set(models)] }),
    ...(rawPermissions.agents === true ? { agents: true } : {}),
    ...(rawPermissions.shell === true ? { shell: true } : {}),
    ...(rawPermissions.notifications === true ? { notifications: true } : {}),
    ...(files === undefined ? {} : { files }),
    ...(callTargets.value === undefined ? {} : { plugins: callTargets.value }),
  });
  if (Option.isNone(permissions))
    return off(
      "A permission is malformed: network lists host names, secrets and tools list names.",
    );

  // Events, `tool.call` gates among them, run in function code or the
  // Thread's Orb; a service may sleep, so it never answers one. A due timer
  // waits in the install's Durable Object while the Orb wakes, so a program
  // may list `timer.fired` (`POST /timers/<timer>`).
  const programHooks = permissions.value.hooks.filter(
    (hook) => hook !== "timer.fired",
  );
  if (serviceOnly && programHooks.length > 0)
    return off(
      `A program on a plugin Orb does not handle hooks (${programHooks.join(", ")}): its Orb may be asleep when one fires. Handle them in function code (entry) and call the program from there.`,
    );

  const rawSettings = block.settings ?? [];
  if (!Array.isArray(rawSettings)) return off("settings must be a list.");
  const settings: Array<PluginCodeSetting> = [];
  for (const [index, raw] of rawSettings.entries()) {
    skipUnknownFields(
      skipField,
      raw,
      Object.keys(PluginCodeSetting.fields),
      `${label}.settings[${index}]`,
    );
    const setting = Schema.decodeUnknownOption(PluginCodeSetting)(
      isRecord(raw) ? { required: false, type: "string", ...raw } : raw,
    );
    if (Option.isNone(setting))
      return off(
        `Each setting needs a key, a label, and a type of ${pluginSettingTypeList()}.`,
      );
    if (settings.some(({ key }) => key === setting.value.key))
      return off(`Two settings share the key ${setting.value.key}.`);
    if (setting.value.default !== undefined) {
      if (!PLUGIN_SETTING_TYPES[setting.value.type].takesDefault)
        return off(
          `A ${setting.value.type} setting takes no default (${setting.value.key}).`,
        );
      if (!pluginSettingAccepts(setting.value, setting.value.default))
        return off(`The default for ${setting.value.key} is not its type.`);
    }
    const listed = setting.value.type === "list";
    const columns = setting.value.columns ?? [];
    if (
      !listed &&
      (setting.value.places ?? setting.value.columns) !== undefined
    )
      return off(
        `Only a list setting has places and columns (${setting.value.key}).`,
      );
    if (listed && setting.value.required)
      return off(
        `A list setting cannot be required: it has a row per place (${setting.value.key}).`,
      );
    if (listed && (setting.value.places === undefined || columns.length === 0))
      return off(
        `A list setting names the channel kind whose places are its rows (places) and at least one column (${setting.value.key}). A column's type is ${pluginSettingTypeList(PLUGIN_SETTING_COLUMN_TYPE_NAMES)}.`,
      );
    if (new Set(columns.map(({ key }) => key)).size !== columns.length)
      return off(`Two columns of ${setting.value.key} share a key.`);
    settings.push(setting.value);
  }

  // Agent modes: declared here so dx lists and reviews them without running
  // the code; the code registers each with dx.registerAgentMode.
  const rawModes = block.agentModes ?? [];
  if (!Array.isArray(rawModes)) return off("agentModes must be a list.");
  if (rawModes.length > MAX_PLUGIN_AGENT_MODES)
    return off(
      `A plugin declares at most ${MAX_PLUGIN_AGENT_MODES} agent modes.`,
    );
  const agentModes: Array<PluginAgentMode> = [];
  for (const [index, raw] of rawModes.entries()) {
    skipUnknownFields(
      skipField,
      raw,
      Object.keys(PluginAgentMode.fields),
      `${label}.agentModes[${index}]`,
    );
    const mode = Schema.decodeUnknownOption(PluginAgentMode)(raw);
    if (Option.isNone(mode))
      return off(
        "Each agent mode needs a key (1 to 24 lowercase letters, digits, and hyphens), a label of at most 24 characters, and optionally a description and a #rrggbb color.",
      );
    if (agentModes.some(({ key }) => key === mode.value.key))
      return off(`Two agent modes share the key ${mode.value.key}.`);
    agentModes.push(mode.value);
  }
  // ─── The Orb host ───
  // An Orb process runs with the Thread's files, environment, and secrets,
  // as its commands do, so it is reviewed as one: it needs shell.
  if (hosts?.orb !== undefined && permissions.value.shell !== true)
    return off(
      "host.orb runs in each Thread's Orb with its files, environment, and secrets, so it needs permissions.shell set to true.",
    );
  if (agentModes.length > 0 && permissions.value.agents !== true)
    return off("agentModes needs permissions.agents set to true.");

  // ─── Schedules and listeners for the function code ───
  if (service?.ok === true) {
    const functionSchedules =
      service.value.service === undefined &&
      (service.value.schedules?.length ?? 0) > 0;
    if (functionSchedules && entry === undefined)
      return off("schedules without a service run the code's entry module.");
    for (const listener of service.value.listeners ?? []) {
      if (!("url" in listener)) continue;
      if (entry === undefined)
        return off(
          `The listener ${listener.name} watches a URL for the code's entry module; name one.`,
        );
      const host = new URL(listener.url).hostname.toLowerCase();
      if (!hostGranted(permissions.value.network, host))
        return off(
          `The listener ${listener.name} watches ${host}, which permissions.network does not list.`,
        );
    }
  }
  // A preset fills variables only from secrets the plugin may read.
  for (const preset of (service?.ok === true
    ? service.value.service?.mcp?.presets
    : undefined) ?? [])
    for (const [variable, secret] of Object.entries(preset.secrets))
      if (!permissions.value.secrets.includes(secret))
        return off(
          `The MCP preset ${preset.id} fills ${variable} from the secret ${secret}, which permissions.secrets does not list.`,
        );
  // ─── Binaries ───
  // Host-neutral checks only; each host applies its own rules when it runs.
  const rawBinaries = block.binaries ?? [];
  if (!Array.isArray(rawBinaries)) return off("binaries must be a list.");
  if (rawBinaries.length > MAX_PLUGIN_BINARIES)
    return off(`A plugin declares at most ${MAX_PLUGIN_BINARIES} binaries.`);
  const binaries: Array<PluginCodeBinary> = [];
  for (const [index, raw] of rawBinaries.entries()) {
    skipUnknownFields(
      skipField,
      raw,
      Object.keys(PluginCodeBinary.fields),
      `${label}.binaries[${index}]`,
    );
    const decoded = Schema.decodeUnknownOption(PluginCodeBinary)(raw);
    if (Option.isNone(decoded))
      return off(
        "Each binary needs a name (a file name of letters, digits, dots, hyphens, underscores, or pluses) and one of apt (a Debian package name), url (https, with a sha256 of 64 lowercase hex digits), or path (a file in the plugin).",
      );
    const binary = decoded.value;
    const binaryLabel = `binaries ${binary.name}`;
    if (binaries.some(({ name }) => name === binary.name))
      return off(`Two binaries are named ${binary.name}.`);
    if (
      binary.apt === undefined &&
      binary.url === undefined &&
      binary.path === undefined
    )
      return off(`${binaryLabel} needs apt, url, or path.`);
    if (
      binary.apt !== undefined &&
      (binary.url !== undefined || binary.path !== undefined)
    )
      return off(`${binaryLabel} names an apt package and a file; choose one.`);
    if (binary.url !== undefined && !URL.canParse(binary.url))
      return off(`${binaryLabel}: url is not a valid https URL.`);
    if (binary.url !== undefined && binary.sha256 === undefined)
      return off(
        `${binaryLabel} downloads a url, so it needs the file\u2019s sha256.`,
      );
    if (
      binary.url === undefined &&
      binary.sha256 !== undefined &&
      binary.path === undefined
    )
      return off(
        `${binaryLabel} has a sha256 but no url or path to check it against.`,
      );
    let stored =
      binary.url === undefined
        ? binary
        : { ...binary, url: new URL(binary.url).href };
    if (binary.path !== undefined) {
      const path = manifestPath(binary.path);
      if (path === "outside" || path === "")
        return off(
          `${binaryLabel}: path must stay inside the ${binary.url === undefined ? "plugin" : "download"}.`,
        );
      if (binary.url === undefined && !folder.files.has(path))
        return off(`${binaryLabel}: ${path} is missing.`);
      stored = { ...stored, path };
    }
    binaries.push(stored);
  }
  // A Lucide name dx doesn't have would draw nothing: skip it.
  const knownIcon = Effect.fn("knownIcon")(function* (
    icon: string | undefined,
    path: string,
  ) {
    if (icon?.startsWith("lucide:") !== true) return icon;
    const name = icon.slice("lucide:".length);
    if (yield* Effect.promise(() => lucideIconExists(name))) return icon;
    folder.skip(path, `dx has no Lucide icon named ${name}.`);
    return undefined;
  });
  const withKnownIcon = Effect.fn("withKnownIcon")(function* <
    T extends { readonly icon?: string },
  >(item: T, path: string) {
    if (item.icon === undefined) return item;
    const icon = yield* knownIcon(item.icon, `${label}.${path}`);
    if (icon !== undefined) return item;
    const { icon: _dropped, ...rest } = item;
    return rest as T;
  });
  if (
    block.archivedThreads !== undefined &&
    !isArchivedMode(block.archivedThreads)
  )
    return off(`archivedThreads must be ${PLUGIN_ARCHIVED_MODES.join(", ")}.`);
  const archivedThreads = block.archivedThreads as
    | PluginArchivedMode
    | undefined;
  const iconAssets = yield* readItemIconAssets(folder);
  // Data views and screens together count toward views.perPlugin. With a
  // screen, more refuses the install; a manifest of data views only keeps
  // today's rule, the ones past the limit left out (dx-data-views.ts), so
  // an installed plugin's next update is not refused.
  const mostViews = guard(yield* PluginGuardBindings, "views.perPlugin");
  if (
    Array.isArray(block.views) &&
    block.views.length > mostViews &&
    block.views.some(isScreenEntry)
  )
    return yield* reject(
      `${label}.views lists ${block.views.length} views; a plugin declares at most ${mostViews.toLocaleString("en-US")} views and screens together ${guardHint("views.perPlugin")}`,
    );
  // Views described as data: the list form of `views` (dx-data-views.ts).
  const dataViewsRead = Array.isArray(block.views)
    ? yield* readDxDataViews(
        folder,
        block.views,
        label,
        (raw, path) =>
          readItemIcon(folder, raw, `${label}.${path}`, iconAssets.byPath),
        // Read in full below; a manifest whose channels fail is refused.
        Array.isArray(block.channels)
          ? block.channels.flatMap((channel) =>
              isRecord(channel) && typeof channel.kind === "string"
                ? [channel.kind]
                : [],
            )
          : [],
      )
    : undefined;
  const dataViews =
    dataViewsRead === undefined
      ? []
      : yield* Effect.forEach(dataViewsRead.entries, (entry, index) =>
          withKnownIcon(entry, `views[${index}].icon`),
        );
  // Screens: entries of `views` with a module under web/ (dx-screens.ts).
  // A malformed one refuses the install, since its hosts and permissions
  // are what the review shows.
  const screensRead = Array.isArray(block.views)
    ? yield* readDxScreens(
        folder,
        block.views,
        label,
        (raw, path) =>
          readItemIcon(folder, raw, `${label}.${path}`, iconAssets.byPath),
        dataViews.map(({ id }) => id),
      )
    : undefined;
  const screens =
    screensRead === undefined
      ? []
      : yield* Effect.forEach(screensRead.screens, (entry, index) =>
          withKnownIcon(entry, `views[${index}].icon`),
        );
  // Each entry stored when the reader is done: a draft keeps none of its
  // files, an install keeps them all in R2 under the install.
  const screenFields =
    screens.length === 0 || screensRead === undefined
      ? {}
      : draft || screensRead.tree === undefined
        ? { screens }
        : {
            screens,
            webTree: screensRead.tree,
            webFiles: screensRead.files,
          };
  const exported = readDxExports(block.exports, (path, reason) =>
    folder.skip(`${label}.${path}`, reason),
  );
  if (!exported.ok) return off(exported.reason);
  // ─── Events between plugins ───
  const events = readDxEvents(block.events);
  if (!events.ok) return off(events.reason);
  const read = readDxSubscriptions(block.subscribes);
  if (!read.ok) return off(read.reason);
  const subscribes = {
    value: [
      ...new Set([
        ...read.value,
        ...movedHooks.map((hook) => `${DX_EVENT_EMITTER}:${hook}`),
      ]),
    ],
  };
  if (
    subscribes.value.length > 0 &&
    entry === undefined &&
    !(service?.ok === true && service.value.service !== undefined)
  )
    return off(
      "subscribes needs code that hears the events: an entry module, or a program.",
    );
  // ─── Its own objects ───
  const objects = readDxObjects(block.objects);
  if (!objects.ok) return off(objects.reason);
  if (objects.value.length > 0 && entry === undefined)
    return off(
      "objects are classes the code's entry module exports; name one.",
    );
  // A draft keeps its function code: only its objects are left out, since
  // a draft is installed for no workspace or person.
  const declaredObjects = draft ? [] : objects.value;
  if (draft && objects.value.length > 0)
    folder.skip(
      label,
      "A draft does not run objects: a draft is installed for no workspace or person. Install the plugin to run them; its function code runs as a draft.",
    );
  // ─── Direct triggers ───
  const triggers = readDirectTriggers(
    block.triggers,
    `${label}.triggers`,
    skipField,
  );
  if (!triggers.ok) return off(triggers.reason);
  if (triggers.value.length > 0 && entry === undefined)
    return off("triggers are answered by the code's entry module; name one.");
  if (draft && triggers.value.length > 0)
    folder.skip(
      `${label}.triggers`,
      "A draft has no trigger URL: dx makes one when the plugin is kept.",
    );
  // ─── Channels ───
  const channels = readChannels(block.channels, `${label}.channels`, skipField);
  if (!channels.ok) return off(channels.reason);
  // A list's rows are the places of a kind the plugin receives, which it
  // names when Settings asks (`conversation.places`, granted above).
  for (const setting of settings) {
    if (setting.places === undefined) continue;
    if (
      !channels.value.some(
        (channel) =>
          channel.kind === setting.places && channelReceives(channel),
      )
    )
      return off(
        `${setting.key} lists the places of ${setting.places}, which the plugin does not declare in channels with receive: true.`,
      );
  }
  if (channels.value.length > 0 && entry === undefined)
    return off("channels are delivered by the code's entry module; name one.");

  // A draft's code runs from its folder: nothing is read or kept here.
  if (draft && binaries.length > 0)
    folder.skip(
      `${label}.binaries`,
      "A draft runs with what this Orb already has; install these here yourself. dx installs them when the plugin is kept.",
    );
  const draftEntry = entry;
  if (draft && draftEntry === undefined)
    return off(
      "A draft runs its entry module in this Thread's Orb, and this plugin has none. A draft's service does not run yet: keep the plugin to run its service.",
    );
  if (draft && draftEntry !== undefined)
    return {
      apiVersion: 1,
      host: "worker",
      entry,
      ...(hosts === undefined ? {} : { hosts }),
      permissions: permissions.value,
      settings,
      ...(agentModes.length === 0 ? {} : { agentModes }),
      ...(exported.value === undefined ? {} : { exports: exported.value }),
      ...(events.value.length === 0 ? {} : { events: events.value }),
      ...(subscribes.value.length === 0
        ? {}
        : { subscribes: subscribes.value }),
      // A draft's views draw in its Thread's panel; their files stay with
      // the draft in the Thread's own object.
      ...(dataViews.length === 0
        ? {}
        : { dataViews, viewFiles: dataViewsRead?.files ?? [] }),
      ...screenFields,
      modules: [{ path: draftEntry, content: "" }],
      ...(archivedThreads === undefined ? {} : { archivedThreads }),
      ...(iconAssets.files.length === 0
        ? {}
        : { iconAssets: iconAssets.byPath, iconFiles: iconAssets.files }),
    } satisfies ReadPluginCode;
  // Modules: every JavaScript file under dev.dxcode/, so relative imports
  // resolve; other files there (views) are for later milestones.
  const modulePaths = [
    ...(entry === undefined ? [] : [entry]),
    ...folder
      .under(CODE_FOLDER)
      .filter((path) => path !== entry && isModule(path))
      .sort(),
  ];
  for (const path of folder.under(CODE_FOLDER))
    if (
      !isModule(path) &&
      !(isTypeScript(path) && hosts?.orb !== undefined) &&
      !dataViews.some(({ file }) => file === path)
    )
      folder.skip(path, "Only JavaScript modules in dev.dxcode/ load today.");
  if (modulePaths.length > MAX_PLUGIN_CODE_MODULES)
    return off(
      `The code has more than ${MAX_PLUGIN_CODE_MODULES} modules; bundle it into fewer files.`,
    );
  const modules: Array<PluginCodeModule> = [];
  let total = 0;
  for (const path of modulePaths) {
    const text = yield* folder.read(path, MAX_PLUGIN_CODE_MODULE_BYTES);
    if (!text.ok) return off(`${path}: ${text.reason}`);
    total += new TextEncoder().encode(text.text).byteLength;
    if (total > MAX_PLUGIN_CODE_TOTAL_BYTES)
      return off(
        `The code is larger than ${MAX_PLUGIN_CODE_TOTAL_BYTES.toLocaleString("en-US")} bytes.`,
      );
    modules.push({ path, content: text.text });
  }
  return {
    apiVersion: 1,
    host: "worker",
    ...(entry === undefined ? {} : { entry }),
    ...(hosts === undefined ? {} : { hosts }),
    ...(service === undefined ? {} : service.value),
    permissions: permissions.value,
    settings,
    ...(agentModes.length === 0 ? {} : { agentModes }),
    ...(binaries.length === 0 ? {} : { binaries }),
    ...(dataViews.length === 0
      ? {}
      : { dataViews, viewFiles: dataViewsRead?.files ?? [] }),
    ...screenFields,
    ...(exported.value === undefined ? {} : { exports: exported.value }),
    ...(events.value.length === 0 ? {} : { events: events.value }),
    ...(subscribes.value.length === 0 ? {} : { subscribes: subscribes.value }),
    ...(declaredObjects.length === 0 ? {} : { objects: declaredObjects }),
    ...(triggers.value.length === 0 ? {} : { triggers: triggers.value }),
    ...(channels.value.length === 0 ? {} : { channels: channels.value }),
    modules,
    ...(archivedThreads === undefined ? {} : { archivedThreads }),
    ...(iconAssets.files.length === 0
      ? {}
      : { iconAssets: iconAssets.byPath, iconFiles: iconAssets.files }),
  } satisfies ReadPluginCode;
});

/**
 * `channels`: the kinds it delivers dx's notifications on, each once. A
 * kind names its title and its kind of address:
 * `{ "kind": "slack", "title": "Slack", "address": "account" }`. `phone`
 * is the one kind on a phone number, so it needs neither.
 */
const readChannels = (
  raw: unknown,
  label: string,
  skipField: (path: string, reason: string) => void,
):
  | { readonly ok: true; readonly value: ReadonlyArray<PluginChannel> }
  | { readonly ok: false; readonly reason: string } => {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw))
    return { ok: false, reason: "channels must be a list." };
  if (raw.length > MAX_PLUGIN_CHANNELS)
    return {
      ok: false,
      reason: `A plugin provides at most ${MAX_PLUGIN_CHANNELS} channels.`,
    };
  const value: Array<PluginChannel> = [];
  for (const [index, item] of raw.entries()) {
    const at = `channels[${index}]`;
    skipUnknownFields(
      skipField,
      item,
      ["kind", "title", "address", "receive", "updates"],
      `${label}[${index}]`,
    );
    if (!isRecord(item))
      return { ok: false, reason: `${at} must be an object.` };
    const kind = Schema.decodeUnknownOption(PluginChannelKind)(item.kind);
    if (Option.isNone(kind))
      return {
        ok: false,
        reason: `${at}.kind must be 2 to 32 lowercase letters, digits, or hyphens, starting with a letter, such as "slack".`,
      };
    if (RESERVED_CHANNEL_KINDS.has(kind.value))
      return {
        ok: false,
        reason: `${at}.kind "${kind.value}" is dx's own; name another.`,
      };
    if (value.some((channel) => channel.kind === kind.value))
      return {
        ok: false,
        reason: `${at}.kind "${kind.value}" is listed twice.`,
      };
    const address =
      item.address === undefined && kind.value === "phone"
        ? "phone"
        : item.address;
    if (address !== "phone" && address !== "account")
      return {
        ok: false,
        reason: `${at}.address must be "account" (an identity on an outside service that people link) or "phone".`,
      };
    if ((address === "phone") !== (kind.value === "phone"))
      return {
        ok: false,
        reason:
          address === "phone"
            ? `${at}: only the kind "phone" uses a phone number; a person keeps one.`
            : `${at}: the kind "phone" uses a phone number; set address to "phone".`,
      };
    const title =
      item.title === undefined && kind.value === "phone"
        ? "Phone"
        : typeof item.title === "string"
          ? item.title.trim()
          : "";
    if (title.length === 0 || title.length > 48)
      return {
        ok: false,
        reason: `${at}.title is required: up to 48 characters, as Settings names the kind, such as "Slack".`,
      };
    // Messages come in only on a kind with linked accounts, which tell dx
    // who sent them.
    if (item.receive !== undefined && typeof item.receive !== "boolean")
      return {
        ok: false,
        reason: `${at}.receive must be true or false.`,
      };
    if (item.receive === true && address !== "account")
      return {
        ok: false,
        reason: `${at}: only a kind on "account" receives messages; dx finds each sender by the account they linked.`,
      };
    // The agent's replies go back only to a conversation the kind brings in.
    const updates = item.updates;
    if (
      updates !== undefined &&
      (!Array.isArray(updates) ||
        updates.some((update: unknown) => update !== "reply"))
    )
      return {
        ok: false,
        reason: `${at}.updates is a list of "reply".`,
      };
    const replies = Array.isArray(updates) && updates.length > 0;
    if (replies && item.receive !== true)
      return {
        ok: false,
        reason: `${at}: updates go back to the conversations a kind brings in; set receive: true.`,
      };
    value.push({
      kind: kind.value,
      title,
      address,
      ...(item.receive === true ? { receive: true as const } : {}),
      ...(replies ? { updates: ["reply" as const] } : {}),
    });
  }
  return { ok: true, value };
};

/**
 * `triggers`: the direct triggers dx makes with the install. Each names
 * itself and the request headers its code reads; credentials and dx's own
 * headers are refused.
 */
const readDirectTriggers = (
  raw: unknown,
  label: string,
  skipField: (path: string, reason: string) => void,
):
  | { readonly ok: true; readonly value: ReadonlyArray<PluginDirectTrigger> }
  | { readonly ok: false; readonly reason: string } => {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw))
    return { ok: false, reason: "triggers must be a list." };
  if (raw.length > MAX_PLUGIN_DIRECT_TRIGGERS)
    return {
      ok: false,
      reason: `A plugin declares at most ${MAX_PLUGIN_DIRECT_TRIGGERS} triggers.`,
    };
  const value: Array<PluginDirectTrigger> = [];
  for (const [index, item] of raw.entries()) {
    skipUnknownFields(
      skipField,
      item,
      ["name", "delivery", "headers"],
      `${label}[${index}]`,
    );
    if (!isRecord(item))
      return { ok: false, reason: `triggers[${index}] is not an object.` };
    if (item.delivery !== "direct")
      return {
        ok: false,
        reason: `triggers[${index}].delivery must be "direct": a queued trigger is one a person makes in Settings → Triggers for code that handles trigger.received.`,
      };
    const headers = item.headers ?? [];
    if (
      !Array.isArray(headers) ||
      headers.some((name) => typeof name !== "string")
    )
      return {
        ok: false,
        reason: `triggers[${index}].headers must be a list of header names.`,
      };
    for (const name of headers as ReadonlyArray<string>) {
      const refused = directTriggerHeaderRefusal(name);
      if (refused !== undefined)
        return { ok: false, reason: `triggers[${index}].headers: ${refused}` };
    }
    const decoded = Schema.decodeUnknownOption(PluginDirectTrigger)({
      name: item.name,
      delivery: "direct",
      headers: [...new Set(headers as ReadonlyArray<string>)],
    });
    if (Option.isNone(decoded))
      return {
        ok: false,
        reason: `triggers[${index}] needs a name of lowercase letters, digits, and hyphens (at most 48), and at most ${MAX_DIRECT_TRIGGER_HEADERS} headers.`,
      };
    // "webhook" is the queued trigger a person makes for trigger.received.
    if (decoded.value.name === "webhook")
      return { ok: false, reason: "A trigger may not be named webhook." };
    if (value.some(({ name }) => name === decoded.value.name))
      return {
        ok: false,
        reason: `Two triggers share the name ${decoded.value.name}.`,
      };
    value.push(decoded.value);
  }
  return { ok: true, value };
};

const serviceFields = [
  "run",
  "setup",
  "orb",
  "keepRunning",
  "tools",
  "app",
  "http",
  "mcp",
];
const serviceMcpFields = ["presets"];
const serviceMcpPresetFields = [
  "id",
  "name",
  "description",
  "command",
  "args",
  "env",
  "secrets",
  "install",
];
const serviceToolFields = ["name", "description", "input"];
const scheduleFields = ["name", "every", "cron"];
const listenerFields = ["name", "run", "url"];

/** Whether `host` is one `network` lists: exactly, or under a `*.` entry. */
const hostGranted = (network: ReadonlyArray<string>, host: string) =>
  network.some((granted) =>
    granted.startsWith("*.")
      ? host.endsWith(granted.slice(1)) && host.length > granted.length - 1
      : granted === host,
  );

/**
 * `service`, `schedules`, and `listeners` from the block, or undefined when
 * it declares none. Schedules go to the service when there is one, else to
 * the function code; a listener with `run` needs the service, one with `url`
 * the function code.
 */
const readService = (
  block: Record<string, unknown>,
  label: string,
  skipField: (path: string, reason: string) => void,
):
  | undefined
  | { readonly ok: false; readonly reason: string }
  | {
      readonly ok: true;
      readonly value: {
        readonly service?: PluginService;
        readonly schedules?: ReadonlyArray<PluginServiceSchedule>;
        readonly listeners?: ReadonlyArray<PluginServiceListener>;
      };
    } => {
  const failed = (reason: string) => ({ ok: false, reason }) as const;
  if (
    block.service === undefined &&
    block.schedules === undefined &&
    block.listeners === undefined
  )
    return undefined;
  const service =
    block.service === undefined
      ? undefined
      : readServiceProgram(block, label, skipField);
  if (service !== undefined && !service.ok) return service;
  const rawSchedules = block.schedules ?? [];
  if (!Array.isArray(rawSchedules)) return failed("schedules must be a list.");
  if (rawSchedules.length > MAX_PLUGIN_SERVICE_SCHEDULES)
    return failed(
      `A plugin declares at most ${MAX_PLUGIN_SERVICE_SCHEDULES} schedules.`,
    );
  const schedules: Array<PluginServiceSchedule> = [];
  for (const [index, raw] of rawSchedules.entries()) {
    skipUnknownFields(
      skipField,
      raw,
      scheduleFields,
      `${label}.schedules[${index}]`,
    );
    const schedule = Schema.decodeUnknownOption(PluginServiceSchedule)(raw);
    if (Option.isNone(schedule))
      return failed(
        'Each schedule needs a name (1 to 48 lowercase letters, digits, and hyphens) and either every ("15m", 1m to 30d) or cron ("0 * * * *", five fields, UTC).',
      );
    const value = schedule.value;
    if (schedules.some(({ name }) => name === value.name))
      return failed(`Two schedules share the name ${value.name}.`);
    if ("every" in value && everyMs(value.every) === undefined)
      return failed(
        `The schedule ${value.name}'s every is ${value.every}; use 1m to 30d, such as 15m, 2h, or 1d.`,
      );
    if ("cron" in value && parseCron(value.cron) === undefined)
      return failed(
        `The schedule ${value.name}'s cron is not five fields (minute hour day month weekday, UTC) dx can read.`,
      );
    schedules.push(value);
  }
  const rawListeners = block.listeners ?? [];
  if (!Array.isArray(rawListeners)) return failed("listeners must be a list.");
  if (rawListeners.length > MAX_PLUGIN_SERVICE_LISTENERS)
    return failed(
      `A plugin declares at most ${MAX_PLUGIN_SERVICE_LISTENERS} listeners.`,
    );
  const listeners: Array<PluginServiceListener> = [];
  for (const [index, raw] of rawListeners.entries()) {
    skipUnknownFields(
      skipField,
      raw,
      listenerFields,
      `${label}.listeners[${index}]`,
    );
    const listener = Schema.decodeUnknownOption(PluginServiceListener)(raw);
    if (Option.isNone(listener))
      return failed(
        'Each listener needs a name (1 to 48 lowercase letters, digits, and hyphens) and either run, a command such as "tail -F app.log", or url, a wss:// or https:// address.',
      );
    if ("run" in listener.value && service === undefined)
      return failed(
        `The listener ${listener.value.name} runs a command on the plugin's service; declare a service, or watch a url instead.`,
      );
    if (listeners.some(({ name }) => name === listener.value.name))
      return failed(`Two listeners share the name ${listener.value.name}.`);
    listeners.push(listener.value);
  }
  return {
    ok: true,
    value: {
      ...(service === undefined ? {} : { service: service.value }),
      ...(schedules.length === 0 ? {} : { schedules }),
      ...(listeners.length === 0 ? {} : { listeners }),
    },
  };
};

/** The `service` object: its program, setup, Orb, and tools. */
const readServiceProgram = (
  block: Record<string, unknown>,
  label: string,
  skipField: (path: string, reason: string) => void,
):
  | { readonly ok: false; readonly reason: string }
  | { readonly ok: true; readonly value: PluginService } => {
  const failed = (reason: string) => ({ ok: false, reason }) as const;
  if (!isRecord(block.service))
    return failed(
      'service must be an object such as { "run": "node service.js" }.',
    );
  skipUnknownFields(
    skipField,
    block.service,
    serviceFields,
    `${label}.service`,
  );
  const rawTools = block.service.tools ?? [];
  if (!Array.isArray(rawTools)) return failed("service.tools must be a list.");
  if (rawTools.length > MAX_PLUGIN_SERVICE_TOOLS)
    return failed(
      `A service answers at most ${MAX_PLUGIN_SERVICE_TOOLS} tools.`,
    );
  for (const [index, raw] of rawTools.entries())
    skipUnknownFields(
      skipField,
      raw,
      serviceToolFields,
      `${label}.service.tools[${index}]`,
    );
  const mcp = readServiceMcp(block.service.mcp, label, skipField);
  if (mcp !== undefined && !mcp.ok) return mcp;
  const service = Schema.decodeUnknownOption(PluginService)({
    orb: "shared",
    keepRunning: false,
    ...block.service,
    ...(rawTools.length === 0 ? { tools: undefined } : {}),
    mcp: mcp?.value,
  });
  if (Option.isNone(service))
    return failed(
      'service needs run, a command of at most 1,024 characters such as "node service.js"; setup is an optional command; orb is shared or own; keepRunning and http are true or false; each tool has a name (lowercase letters, digits, and _), a description, and an optional input JSON Schema.',
    );
  const appPath = service.value.app?.path;
  if (appPath !== undefined && !PLUGIN_SERVICE_APP_PATH.test(appPath))
    return failed(
      'service.app.path must be an absolute path of letters, digits, and . _ ~ - /, such as "/app/".',
    );
  if (service.value.mcp !== undefined && service.value.http !== true)
    return failed(
      "service.mcp needs service.http set to true: dx reaches each MCP server at the program's address.",
    );
  const names = new Set<string>();
  for (const tool of service.value.tools ?? []) {
    if (names.has(tool.name))
      return failed(`Two service tools share the name ${tool.name}.`);
    names.add(tool.name);
  }
  return { ok: true, value: service.value };
};

/**
 * `service.mcp`: the program runs MCP servers people add in dx's MCP
 * servers settings. Its presets are servers the settings page offers to add
 * with these values filled in.
 */
const readServiceMcp = (
  raw: unknown,
  label: string,
  skipField: (path: string, reason: string) => void,
):
  | undefined
  | { readonly ok: false; readonly reason: string }
  | { readonly ok: true; readonly value: PluginServiceMcp } => {
  const failed = (reason: string) => ({ ok: false, reason }) as const;
  if (raw === undefined) return undefined;
  if (!isRecord(raw))
    return failed(
      'service.mcp must be an object, such as { "presets": [] } or {}.',
    );
  skipUnknownFields(skipField, raw, serviceMcpFields, `${label}.service.mcp`);
  const rawPresets = raw.presets ?? [];
  if (!Array.isArray(rawPresets))
    return failed("service.mcp.presets must be a list.");
  if (rawPresets.length > MAX_PLUGIN_MCP_PRESETS)
    return failed(
      `service.mcp lists at most ${MAX_PLUGIN_MCP_PRESETS} presets.`,
    );
  const presets: Array<PluginMcpPreset> = [];
  for (const [index, item] of rawPresets.entries()) {
    skipUnknownFields(
      skipField,
      item,
      serviceMcpPresetFields,
      `${label}.service.mcp.presets[${index}]`,
    );
    const preset = Schema.decodeUnknownOption(PluginMcpPreset)({
      args: [],
      env: {},
      secrets: {},
      ...(isRecord(item) ? item : {}),
    });
    if (Option.isNone(preset))
      return failed(
        `service.mcp.presets[${index}] needs an id (lowercase letters, digits, and hyphens), a name of at most 80 characters, and a command; args is a list of strings, env an object of variable names to values, secrets an object of variable names to secret names, and install an optional command.`,
      );
    if (presets.some(({ id }) => id === preset.value.id))
      return failed(`Two MCP presets share the id ${preset.value.id}.`);
    presets.push(preset.value);
  }
  return {
    ok: true,
    value: presets.length === 0 ? {} : { presets },
  };
};
