import {
  channelReceives,
  channelTakesReplies,
  isStdioMcpServer,
  PLUGIN_PERMISSIONS,
  PLUGIN_SETTING_TYPES,
  type PluginBundleCode,
  type PluginBundleManifest,
  type PluginCodePermissions,
  type PluginCodeThreadGrant,
  type PluginPermission,
  type PluginSecretSource,
  pluginSecretSource,
  pluginHostKinds,
  pluginServiceGrants,
  pluginThreadGrants,
  RETIRED_PLUGIN_UI_GRANT,
  type ScreenPermission,
} from "@dx/domain";

/**
 * What an update changes in the grants a person reviewed at install (plugin
 * plan §7): the code layer's permissions, the settings it asks for, and the
 * hosts its MCP servers reach. A version whose code asks for more needs a
 * new review; one that only keeps or drops grants updates with one click.
 */

export type { PluginPermission } from "@dx/domain";

export interface PluginPermissionChange {
  readonly permission: PluginPermission;
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

export interface PluginPermissionDiff {
  /** Whether the new version asks for anything the current one does not. */
  readonly widens: boolean;
  readonly changes: ReadonlyArray<PluginPermissionChange>;
}

type Grants = Pick<PluginBundleManifest, "code" | "mcpServers">;

const SECRET_SOURCE_LABELS = {
  install: "kept by the plugin",
  admin: "entered on its card",
} as const satisfies Record<PluginSecretSource, string>;

const SCREEN_PERMISSION_WORDS = {
  camera: "camera",
  microphone: "microphone",
  "display-capture": "screen sharing",
  "clipboard-read": "clipboard (read)",
  "clipboard-write": "clipboard (write)",
  fullscreen: "full screen",
} as const satisfies Record<ScreenPermission, string>;

const THREAD_GRANT_LABELS = {
  create: "start Threads",
  read: "read Threads",
  post: "post into Threads",
} as const satisfies Record<PluginCodeThreadGrant, string>;

/**
 * The row that compares each field a manifest's code layer grants: each key
 * of `permissions`, and each field of the code layer, with `null` for a field
 * that grants nothing. A key or field added to the schema fails the build here
 * until it is sorted, so an update cannot gain it without a new review.
 */
export const pluginGrantRows = {
  permissions: {
    hooks: "hooks",
    network: "network",
    secrets: "secrets",
    // Where each secret comes from shows on its name in the secrets list.
    secretSources: "secrets",
    tools: "tools",
    ai: "ai",
    ui: "ui",
    threads: "threads",
    models: "models",
    agents: "agents",
    shell: "shell",
    notifications: "notifications",
    files: "files",
    plugins: "plugins",
  } as const satisfies {
    readonly [Key in keyof PluginCodePermissions]-?: PluginPermission;
  },
  code: {
    apiVersion: null,
    host: null,
    entry: "code",
    // The modules' contents change with every version; what they may reach
    // is in `permissions`.
    modules: null,
    permissions: "code",
    settings: "settings",
    agentModes: "agents",
    hosts: "hosts",
    binaries: "binaries",
    archivedThreads: null,
    iconAssets: null,
    dataViews: "views",
    // A screen, the hosts it connects to, and what it uses in the browser.
    screens: "views",
    // Its files change with every version; what they may reach is in
    // `screens`.
    webTree: null,
    exports: "exports",
    // Its own objects: classes of its code dx runs with their own storage.
    objects: "service",
    // Events it tells the owner's other plugins, and events it hears.
    events: "events",
    subscribes: "events",
    // Retired fields an old stored version may hold; they grant nothing.
    panes: null,
    views: null,
    paneConnect: null,
    // Schedules, listeners, and a program on a plugin Orb.
    service: "service",
    schedules: "service",
    listeners: "service",
    // Direct triggers: a URL on the internet the code answers.
    triggers: "service",
    // A channel receives people's addresses.
    channels: "notifications",
  } as const satisfies {
    readonly [Key in keyof PluginBundleCode]-?: PluginPermission | null;
  },
};

/** How the review names one of the plugin's objects. */
export const objectGrant = (name: string) =>
  `keeps its own data in object ${name}`;

/** The objects an update drops, by name, as the review lists them. */
export const droppedObjects = (permissions: PluginPermissionDiff) => {
  const prefix = objectGrant("");
  return permissions.changes.flatMap(({ removed }) =>
    removed
      .filter((entry) => entry.startsWith(prefix))
      .map((entry) => entry.slice(prefix.length)),
  );
};

/**
 * The review's line for each dropped object that keeps instances, saying
 * how many keep their data and until when; an object with none is left as
 * it was.
 */
export const noteDroppedInstances = (
  permissions: PluginPermissionDiff,
  counts: ReadonlyMap<string, number>,
): PluginPermissionDiff => {
  const prefix = objectGrant("");
  return {
    ...permissions,
    changes: permissions.changes.map((change) => ({
      ...change,
      removed: change.removed.map((entry) => {
        if (!entry.startsWith(prefix)) return entry;
        const n = counts.get(entry.slice(prefix.length)) ?? 0;
        return n === 0
          ? entry
          : `${entry} (${n} ${n === 1 ? "instance keeps its" : "instances keep their"} data until the plugin is removed or objects.delete runs)`;
      }),
    })),
  };
};

/** A short, stable hash of a schema's JSON (FNV-1a), for the diff. */
const shapeHash = (schema: unknown) => {
  let hash = 2_166_136_261;
  for (const char of JSON.stringify(schema)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

const lists = (manifest: Grants) => {
  const code = manifest.code;
  const permissions = code?.permissions;
  return {
    code:
      code === undefined
        ? []
        : [
            "runs code",
            // ─── The Orb host is a new way to run ───
            ...(code.hosts?.orb === undefined
              ? []
              : [
                  "runs in each Thread's Orb with its files, environment, and secrets",
                ]),
          ],
    hooks: permissions?.hooks ?? [],
    // An event's data shape is compared by a short hash of its schema, so
    // an update that changes it shows, though its name stays.
    events: [
      ...(code?.events ?? []).flatMap(({ name, schema }) => [
        `emits:${name}`,
        `data:${name}#${shapeHash(schema)}`,
      ]),
      ...(code?.subscribes ?? []).map(
        (subscription) => `hears:${subscription}`,
      ),
    ],
    network: permissions?.network ?? [],
    // A name the install holds itself reads differently, so moving one
    // between Secrets & Env Vars and the install shows in the review.
    secrets: (permissions?.secrets ?? []).map((name) => {
      const source =
        permissions === undefined
          ? undefined
          : pluginSecretSource(permissions, name);
      return source === undefined
        ? name
        : `${name} (${SECRET_SOURCE_LABELS[source]})`;
    }),
    tools: permissions?.tools ?? [],
    // The retired `pane` grant an old version may hold grants nothing.
    ui: (permissions?.ui ?? []).filter(
      (grant) => grant !== RETIRED_PLUGIN_UI_GRANT,
    ),
    ai: permissions?.ai === true ? ["model calls"] : [],
    threads: pluginThreadGrants(permissions?.threads).map(
      (grant) => THREAD_GRANT_LABELS[grant],
    ),
    models: permissions?.models ?? [],
    // Each declared mode is its own grant: a new one is a new way to run.
    agents:
      permissions?.agents === true
        ? [
            "Runs its agents as Threads",
            ...(code?.agentModes ?? []).map(
              ({ key, label }) => `${label} mode (${key})`,
            ),
          ]
        : [],
    shell: permissions?.shell === true ? ["run commands in the Orb"] : [],
    files:
      permissions?.files === undefined
        ? []
        : [
            "store files people can open",
            ...(permissions.files.uploads === true
              ? ["take people's uploads"]
              : []),
          ],
    // A new required setting asks the installer for something; an optional
    // one does not change what the code may reach.
    settings: (code?.settings ?? []).flatMap(({ label, required, type }) =>
      required ? [`${label} (${PLUGIN_SETTING_TYPES[type].review})`] : [],
    ),
    mcp: [
      ...new Set(
        manifest.mcpServers.flatMap((server) =>
          isStdioMcpServer(server) ? [] : [new URL(server.endpoint).host],
        ),
      ),
    ],
    // A local MCP server runs this command in the Thread's Orb.
    commands: [
      ...new Set(
        manifest.mcpServers.flatMap((server) =>
          isStdioMcpServer(server)
            ? [[server.command, ...server.args].join(" ")]
            : [],
        ),
      ),
    ],
    // A native tool the Orb host installs; a new source is a
    // new review.
    binaries: (code?.binaries ?? []).map(({ name, apt, url, sha256, path }) =>
      apt !== undefined
        ? `${name} (Debian package ${apt})`
        : url !== undefined
          ? `${name} (${url}${path === undefined ? "" : ` ${path}`}, sha256 ${sha256})`
          : `${name} (${path} in the plugin)`,
    ),
    // Other plugins it may call, and the views it draws.
    plugins: [...(permissions?.plugins ?? [])],
    views: [
      ...(code?.dataViews ?? []).map(
        ({ title, show }) => `View: ${title} (${show.join(", ")})`,
      ),
      // A screen runs the plugin's code in the person's browser on dx's
      // origin; each host and permission it adds is a new review.
      ...(code?.screens ?? []).flatMap(({ title, connect, allow }) => [
        `Screen: ${title}`,
        ...connect.map((host) => `Screen ${title} connects to ${host}`),
        ...allow.map(
          (permission) =>
            `Screen ${title} uses your ${SCREEN_PERMISSION_WORDS[permission]}`,
        ),
      ]),
    ],
    // A new export is something more other plugins may call.
    exports: (code?.exports ?? []).map(({ name }) => name),
    hosts:
      code === undefined
        ? []
        : pluginHostKinds(code).filter((kind) => kind !== "worker"),
    service: [
      ...pluginServiceGrants(code),
      // Each object is a class dx runs with storage of its own; one an
      // update drops keeps its instances' data until the plugin is removed
      // or objects.delete runs (wiki/plugin-objects-design.md).
      ...(code?.objects ?? []).map(({ name }) => objectGrant(name)),
    ],
    // Each channel kind receives addresses of that kind; sending notifies.
    notifications: [
      ...(code?.channels ?? []).map(({ kind }) => kind),
      // A kind that brings messages in posts into Threads as people.
      ...(code?.channels ?? []).flatMap((channel) =>
        channelReceives(channel) ? [`receive:${channel.kind}`] : [],
      ),
      // A kind that takes replies posts the agent's answers there.
      ...(code?.channels ?? []).flatMap((channel) =>
        channelTakesReplies(channel) ? [`reply:${channel.kind}`] : [],
      ),
      ...(permissions?.notifications === true ? ["send"] : []),
    ],
  } satisfies Record<PluginPermission, ReadonlyArray<string>>;
};

export const pluginPermissionDiff = (
  current: Grants,
  next: Grants,
): PluginPermissionDiff => {
  const before = lists(current);
  const after = lists(next);
  const changes = PLUGIN_PERMISSIONS.flatMap((permission) => {
    const was = new Set(before[permission]);
    const now = new Set(after[permission]);
    const added = after[permission].filter((value) => !was.has(value));
    const removed = before[permission].filter((value) => !now.has(value));
    return added.length + removed.length === 0
      ? []
      : [{ permission, added, removed }];
  });
  return {
    // An added MCP host is listed, but its tools already wait for their own
    // approval in Integrations & MCP before any of them runs.
    widens: changes.some(
      ({ permission, added }) => permission !== "mcp" && added.length > 0,
    ),
    changes,
  };
};
