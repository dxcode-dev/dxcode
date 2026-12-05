/**
 * Every plugin operation's limits, by operation and name, and a hook's
 * where it has any (`conversation.reply`): the one place their numbers are
 * written (wiki/plugin-api-design.md, step 1). The
 * operation table (`operations.ts`) takes each operation's `limits` from
 * here, Core reads them from the table, and the SDK states them. It holds
 * no schema, so a package the web app loads first (`@dx/domain`,
 * `@dx/api`) reads it as `@dxcode/plugin-api/limits` without the table.
 *
 * Counts over time (`perMinute`, `perHour`, or a name ending in either,
 * such as `startsPerHour`) are each the `max` of a rate in
 * the operation's `rates`, which Core's dispatcher counts (decided
 * 2026-12-02); `generate` fails one that no rate counts. Counts within one
 * call (`perCall`, `perDelivery`) stay with the call.
 *
 * Each number here is a `PluginLimit`, a brand only this file can put on a
 * number, and a refusal for a limit (`limit_reached`, `too_large`) is built
 * only from one (`limitRefusal`), which writes its sentence: a local
 * `const N = 64` does not compile as a limit (decided 2026-12-03). Core's
 * `refused` takes those codes only as a `LimitRefusal`, `textOfAtMost`
 * takes only a limit, and `scripts/check-limit-casts.mjs` refuses a cast
 * to either brand outside this file.
 */
/**
 * Files one install stores in an hour, whatever stores them: `files.put`,
 * each entry of `files.putMany`, and each upload count toward one budget,
 * the `file-puts` rate, so its number is written once here.
 */
const FILE_PUTS_PER_HOUR = 3_600;

const LIMITS = {
  /**
   * The plugin's manifest, read at install (`plugin.json`): dx cuts a longer
   * display name or description, and leaves out a view whose title is
   * longer. The one entry that names no operation or hook: no call states
   * these, so the SDK lists none of them.
   */
  manifest: {
    displayNameChars: 96,
    descriptionChars: 1_024,
    viewTitleChars: 40,
  },
  "storage.set": { keys: 1_000, keyChars: 256, valueBytes: 65_536 },
  "storage.list": { keys: 1_000 },
  "secrets.set": { valueChars: 8_192 },
  "tools.call": { perCall: 32 },
  fetch: { responseBytes: 1_048_576, timeoutMs: 15_000 },
  "ai.generate": {
    maxTokens: 4_096,
    defaultMaxTokens: 1_024,
    timeoutMs: 60_000,
  },
  "views.set": { stateBytes: 524_288 },
  // A screen's call body (`POST /v1/plugins/:installId/calls/:operation`).
  "views.get": { webInputBytes: 65_536 },
  "exports.call": { webInputBytes: 65_536 },
  "threads.create": { perDelivery: 5, promptChars: 32_000, titleChars: 200 },
  "threads.open": {
    perHour: 20,
    keyChars: 200,
    promptChars: 32_000,
    titleChars: 200,
  },
  "threads.post": { textChars: 30_000 },
  "threads.messages": {
    messages: 20,
    defaultMessages: 10,
    maxOffset: 1_000,
    textChars: 32_000,
    toolJsonChars: 4_000,
  },
  "threads.append": { perCall: 5, perMinute: 10, textChars: 30_000 },
  "thread.createQuickAction": { perThread: 5, labelChars: 48 },
  "ui.prompt": { waiting: 8, defaultSeconds: 300, maxSeconds: 1_800 },
  "ui.notify": { perMinute: 10, messageChars: 500 },
  exec: {
    minTimeoutMs: 1_000,
    defaultTimeoutMs: 30_000,
    maxTimeoutMs: 60_000,
    outputBytes: 131_072,
    commandBytes: 16_384,
    runsPerCall: 32,
    concurrentPerCall: 4,
    // ctx.$ on the Orb host runs in the Orb and streams, so it runs longer
    // and keeps more of its output.
    orbDefaultTimeoutMs: 60_000,
    orbMaxTimeoutMs: 300_000,
    orbOutputBytes: 1_048_576,
    /** A command's `cwd`, a folder in the Thread's checkout. */
    cwdChars: 512,
  },
  "plugins.call": { depth: 3 },
  /**
   * Events between plugins (wiki/plugin-events-design.md): what one emit
   * may carry, how often, and how dx's outbox delivers it.
   */
  "events.emit": {
    perHour: 600,
    nameChars: 64,
    keyChars: 200,
    /** The event's `data`, as JSON. */
    dataBytes: 16_384,
    /** Emitters one event's chain holds: a plugin may not emit twice in it. */
    depth: 3,
    /** Days dx keeps an emitted key, so the same key again repeats. */
    keyDays: 7,
    /** The longest wait between two tries of one delivery. */
    maxBackoffMinutes: 15,
    /** How long dx tries to deliver an event before it gives up. */
    giveUpMinutes: 60,
    /** Deliveries one subscriber runs at once. */
    inFlightPerSubscriber: 4,
    /** Deliveries one cron sweep starts. */
    perSweep: 50,
    /** Events one manifest declares, and events it subscribes to. */
    declared: 32,
    subscriptions: 32,
  },
  "notifications.send": {
    people: 20,
    subjectChars: 100,
    messageChars: 300,
    keyChars: 128,
    threadIdChars: 128,
    /** Each entry of `to`: a user id or an `@handle`. */
    personChars: 128,
    askIdChars: 128,
  },
  "asks.get": { idChars: 128 },
  "asks.update": { idChars: 128 },
  "asks.answer": { idChars: 128 },
  "asks.close": { idChars: 128 },
  "accounts.complete": {
    /**
     * Minutes from Connect within which the link completes and, after a
     * sign-in page, the person confirms it in dx.
     */
    linkMinutes: 15,
  },
  "conversations.receive": {
    startsPerHour: 20,
    messagesPerMinute: 30,
    installPerHour: 600,
    textChars: 30_000,
    keyChars: 200,
    conversationChars: 256,
    fromChars: 256,
    projectIdChars: 128,
    /** The longest `projectName`: a Project's name is at most 64 characters. */
    projectNameChars: 64,
    /** Project names a `project_ambiguous` answer lists at most. */
    projectMatches: 10,
    /** Threads one conversation may have had deleted before it opens no more. */
    threadsPerConversation: 64,
    /** Days dx keeps a received message's key, so the same key repeats. */
    keyDays: 7,
  },
  /**
   * The `conversation.reply` hook's limits, which Core's outbox
   * (`conversations/replies.ts`) and the hook's descriptions read. How long
   * a reply's id is kept, so a late retry repeats, is
   * `conversations.receive`'s `keyDays`.
   */
  "settings.get": {
    /** The longest text a `string` setting holds. */
    textChars: 1_024,
    /** The longest stored JSON of one setting that is not a list. */
    valueJsonBytes: 2_048,
    /** The longest stored JSON of a `list`: every place, every column. */
    listJsonBytes: 128 * 1_024,
    /** The most columns a `list` setting declares. */
    listColumns: 6,
    /** The most Projects Settings offers for a `project` setting or column. */
    projectChoices: 500,
  },
  "conversation.places": {
    /** How long Settings waits for the answer before it shows saved rows. */
    timeoutMs: 20_000,
    /** The most places one answer lists; Settings shows the first ones. */
    places: 500,
    /** The longest place id dx keeps, such as a channel id. */
    idChars: 128,
    /** The longest name Settings shows for a place. */
    nameChars: 80,
  },
  "conversation.reply": {
    /** The longest reply text sent; a longer one is cut. */
    textChars: 100_000,
    /** The reply's short plain form, as dx's notifications cut it. */
    excerptChars: 280,
    /** How long dx keeps trying to deliver a reply. */
    giveUpMinutes: 60,
  },
  "agents.run": {
    messageChars: 32_000,
    titleChars: 200,
    defaultTimeoutMs: 600_000,
    maxTimeoutMs: 1_800_000,
  },
  /**
   * An install's timers (wiki/plugin-objects-design.md, "Timers without an
   * object"): ceilings a schema or the binding reads. The counts an
   * operator may raise are guards, in `PLUGIN_GUARDS` below.
   */
  "timers.set": {
    /** Timers one install sets in an hour, the `timer-sets` rate. */
    perHour: 600,
    /** A timer's name, its key within the install. */
    timerChars: 64,
    /** A timer's `data`, as JSON. */
    dataBytes: 4_096,
    /** The longest wait between two tries of a failing timer. */
    maxBackoffMinutes: 15,
    /** Due timers one alarm runs; the rest wait for the next alarm. */
    perAlarm: 10,
    /** While its install is off or waiting, how often it looks again. */
    parkedCheckMinutes: 60,
    /** A try this long after `dueAt` or later carries `late: true`. */
    lateSeconds: 60,
  },
  "timers.list": { timers: 512 },
  /**
   * A plugin's own objects (wiki/plugin-objects-design.md): ceilings a
   * schema or the manifest reader reads. How many instances an install may
   * hold is a guard, in `PLUGIN_GUARDS`.
   */
  "objects.call": {
    /** An object class's name in the manifest, such as `Room`. */
    nameChars: 64,
    /** An instance's name, such as a Thread id. */
    instanceChars: 128,
    /** A method's name. */
    methodChars: 64,
    /** The arguments and the answer of one call, as JSON. */
    argsBytes: 65_536,
    answerBytes: 65_536,
    /** Object classes one manifest declares, and methods one class lists. */
    declared: 8,
    methodsPerObject: 32,
    /** A screen's call body: the arguments with the object, instance, and method. */
    webInputBytes: 66_560,
  },
  "objects.list": { instances: 100 },
  /**
   * An install's files (wiki/plugin-files-design.md): ceilings a schema, the
   * SDK, or the route reads. How large a file and an install's folder may
   * be, and how many files it holds, are guards, in `PLUGIN_GUARDS`.
   */
  "files.put": {
    /** Files one install stores in an hour, the `file-puts` rate. */
    perHour: FILE_PUTS_PER_HOUR,
    keyChars: 200,
    nameChars: 255,
    mediaTypeChars: 127,
    /**
     * The small-file form's file, as `contentBase64`: a program's whole
     * call is one dxd frame of about 1 MiB (`DXD_MAX_SERVICE_FRAME_BYTES`),
     * and 512 KiB is 683 KiB in base64.
     */
    inlineBytes: 524_288,
    /**
     * A Dynamic Worker on OpenOrange sends a call's body as one bridge
     * message of at most 16 MiB in base64, which no setting raises: 12 MiB
     * failed when measured, and this is half of that
     * (wiki/raw/plugin-files-stream-2026-12-05/).
     */
    loaderBytes: 6_291_456,
    /** A write older than this is a Worker that died; the next put takes it over. */
    writingMinutes: 15,
  },
  "files.get": { keyChars: 200 },
  "files.list": { files: 1_000, defaultFiles: 100, keyChars: 200 },
  "files.delete": { keyChars: 200 },
  "files.putMany": { perCall: 100, perHour: FILE_PUTS_PER_HOUR },
  "files.deleteMany": { perCall: 1_000, keyChars: 200 },
  /** A person's upload through the install's files route. */
  "files.upload": {
    /** Uploads one person makes to one install in an hour. */
    perHour: 600,
    /** The install's `file-puts` budget, which uploads spend too. */
    putsPerHour: FILE_PUTS_PER_HOUR,
  },
} as const;

/**
 * The brand a limit carries. Its private member makes it nominal: no plain
 * number has it, and only a cast puts it on one, so a limit comes from this
 * table. Never a value: it is only declared.
 */
export declare abstract class PluginLimitBrand {
  private readonly pluginLimit: true;
}

/** A number `limits.ts` wrote; only this file makes one. */
export type PluginLimit = number & PluginLimitBrand;

/** The table's numbers, each branded as a limit. */
type Branded<T> = {
  readonly [Operation in keyof T]: {
    readonly [Name in keyof T[Operation]]: T[Operation][Name] & PluginLimit;
  };
};

export const PLUGIN_LIMITS = LIMITS as Branded<typeof LIMITS>;

export type PluginLimits = typeof PLUGIN_LIMITS;

/**
 * The longest path under a plugin's `web/` folder dx keeps, `web/`
 * included: the bundle reader refuses a longer one, a stored version's
 * `PluginWebPath` decodes no longer one, the file route's path is this
 * less `web/`, and `trusted_plugin_web_file`'s CHECK holds the same number
 * (a test reads the migration).
 */
export const MAX_WEB_PATH_CHARS = 512;

/**
 * A file's media type as dx stores it (wiki/plugin-files-design.md):
 * `type/subtype`, lowercase, no parameters, at most 127 characters, as
 * `files.put`'s `mediaTypeChars` says. The bindings refuse any other form,
 * and the files route stores a browser's other forms as
 * `application/octet-stream`.
 */
export const PLUGIN_FILE_MEDIA_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/;

/**
 * Guards: dx's own numbers against a mistake, each a deployment setting the
 * operator can raise in `DX_PLUGIN_GUARDS`, each saying what it protects
 * (wiki/plugin-objects-design.md, "Limits: ceilings and guards"). A limit a
 * schema reads cannot be one, since a schema is built once from this file:
 * those are ceilings, in `PLUGIN_LIMITS` above. Core reads a guard only as
 * `guard(name)` (`apps/core/src/plugins/guards.ts`), never this table.
 */
const GUARDS = {
  "timers.perInstall": {
    default: 256,
    protects:
      "The work one alarm of the install's Durable Object does, on one thread.",
  },
  "timers.perObject": {
    default: 64,
    protects:
      "The work one alarm of an object instance's host does, on one thread.",
  },
  "timers.failedKept": {
    default: 64,
    protects:
      "The install's Durable Object storage, from a timer that fails on every try.",
  },
  "timers.maxAheadDays": {
    default: 30,
    protects:
      "A timestamp in seconds read as milliseconds, which would set a timer decades out that no one sees fire.",
  },
  "objects.instancesPerInstall": {
    default: 10_000,
    protects:
      "A loop that creates an instance per call, and the time of the update, off, and removal walks, which visit every instance.",
  },
  "timers.giveUpMinutes": {
    default: 60,
    protects: "A timer that fails forever, waking its host again and again.",
  },
  /**
   * A package's `web/` files (wiki/plugin-screens-design.md, "Limits and
   * their ceilings"): each default is at most half of what broke when
   * measured on a branch preview, where Core reads the whole package in
   * memory at install.
   */
  "web.totalBytes": {
    default: 12_582_912,
    protects:
      "Core's memory while it reads a package's web/ files at install, also when several people install at once.",
  },
  "web.fileBytes": {
    default: 12_582_912,
    protects:
      "Core's memory while it reads one web/ file of a package at install.",
  },
  "web.files": {
    default: 5_000,
    protects:
      "Core's subrequests in one install request: one file-storage write for each web/ file. Raising it lengthens the install or update request: on a branch preview an update writing 2,500 files ran 549 seconds, and a client that gives up first stops it (a retry writes only the files still missing).",
  },
  "web.minWidthMax": {
    default: 1_600,
    ceiling: 100_000,
    protects:
      "A screen asking for a width, or a dock size, no window can give it.",
  },
  "web.connectHosts": {
    default: 16,
    ceiling: 64,
    protects:
      "A screen's connect list, which the install review shows and its document's policy names.",
  },
  /**
   * The web shell's own bounds on a running screen, carried to it on each
   * screen's descriptor (`ScreenDescriptor`), so the shell writes no number.
   */
  "web.readySeconds": {
    default: 15,
    protects:
      "A person looking at an empty frame: a screen that has not said it is drawn in this time shows the failure notice with Reload.",
  },
  "web.draftBytes": {
    default: 65_536,
    protects:
      "The tab's memory for a screen's draft, which the shell keeps and hands back after a reload.",
  },
  /**
   * A screen's calls to its own plugin (`exports.call`, and `objects.call`
   * from a screen), counted together per person and install over a minute
   * by the dispatcher's `screen-calls` rate.
   */
  "web.callsPerMinute": {
    default: 120,
    protects:
      "The plugin's functions and Core, from a screen that calls one of its exports or objects in a loop: each call runs the plugin's code and writes its audit row.",
  },
  "web.watchesPerScreen": {
    default: 16,
    protects:
      "The shell's realtime connection, from a screen that watches views in a loop: each watch holds a signed watch and reads the view again on every change.",
  },
  /**
   * An install's files (wiki/plugin-files-design.md, "Limits"). One member
   * can fill an install's folder through uploads; that is accepted while
   * apps are trusted.
   */
  "files.fileBytes": {
    default: 26_214_400,
    protects:
      "The plugin's own isolate, which holds a file's bytes to hash them, and the time one call or upload holds Core.",
  },
  "files.installBytes": {
    default: 1_073_741_824,
    protects:
      "The deployment's R2 storage, from an install that writes in a loop and never deletes.",
  },
  "files.perInstall": {
    default: 10_000,
    protects:
      "The removal purge and files.list, which walk every file of the install.",
  },
  "views.perPlugin": {
    default: 8,
    ceiling: 64,
    protects:
      "A manifest listing far more views and screens than a person can open.",
  },
} as const;

/** A guard's name, as an operator writes it in `DX_PLUGIN_GUARDS`. */
export type PluginGuardName = keyof typeof GUARDS;

/**
 * The most an operator may set a guard to, where a stored row's schema
 * bounds what the guard lets in: `@dx/domain` reads it as
 * `PLUGIN_GUARDS[name].ceiling` (the views a version holds, a screen's
 * sizes and hosts). A guard with one types it as a number, so a schema
 * reads it without a check; the rest have none.
 */
type GuardCeiling<Name extends PluginGuardName> =
  (typeof GUARDS)[Name] extends { readonly ceiling: number }
    ? { readonly ceiling: number }
    : { readonly ceiling?: undefined };

/**
 * Every guard: its default and what it protects. A default is a plain
 * number, not a `PluginLimit`, so no schema (`textOfAtMost`) or limit
 * refusal can take it: only `guard(name)`'s answer, which applies the
 * operator's number, is a limit.
 */
export const PLUGIN_GUARDS: {
  readonly [Name in PluginGuardName]: {
    readonly default: number;
    readonly protects: string;
  } & GuardCeiling<Name>;
} = GUARDS;

export const PLUGIN_GUARD_NAMES = Object.keys(
  GUARDS,
) as ReadonlyArray<PluginGuardName>;

/**
 * The one way an operator's number becomes a limit: the guard's default,
 * or the override `DX_PLUGIN_GUARDS` gives, which its one reader has
 * checked is a positive whole number. Only that reader may call it
 * (`scripts/check-limit-casts.mjs`).
 */
export const brandGuardOverride = (
  name: PluginGuardName,
  override: number | undefined,
): PluginLimit => (override ?? GUARDS[name].default) as PluginLimit;

/**
 * The brand a limit's refusal carries, so `limitRefusal` is its only
 * constructor: an object literal with the same fields does not type-check
 * as one. Never a value: it is only declared.
 */
export declare abstract class LimitRefusalBrand {
  private readonly limitRefusal: true;
}

/** A refusal for a limit: its code, the limit, and what the plugin reads. */
export type LimitRefusal = LimitRefusalBrand & {
  readonly refusal: "limit_reached" | "too_large";
  readonly limit: PluginLimit;
  readonly message: string;
};

/**
 * The one way to refuse for a limit: from a limit this table wrote, with a
 * sentence the limit's number is written into. Example:
 * `limitRefusal("too_large", PLUGIN_LIMITS["threads.post"].textChars,
 * (most) => \`A post is at most ${most} characters.\`)`.
 */
export const limitRefusal = (
  refusal: LimitRefusal["refusal"],
  limit: PluginLimit,
  sentence: (limit: string) => string,
): LimitRefusal =>
  // The one place the brand is put on a refusal.
  ({
    refusal,
    limit,
    message: sentence(limit.toLocaleString("en-US")),
  }) as LimitRefusal;
