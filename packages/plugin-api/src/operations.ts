import { Schema } from "effect";
import { limitRefusal, PLUGIN_LIMITS } from "./limits.js";
import {
  defineOperation,
  PLUGIN_EXPORT_NAME,
  type PluginOperationRate,
  type PluginOperationSpec,
  type PluginRuntime,
} from "./operation.js";
import {
  AskInfo,
  AskState,
  DeliveryOutcome,
  described,
  Json,
  NotificationReach,
  optional,
  PluginAgentRunOptions,
  PluginAgentRunResult,
  PluginAiGenerateOptions,
  PluginConfirmOptions,
  PluginConfirmWithFieldsOptions,
  PluginExecOptions,
  PluginFile,
  PluginInputOptions,
  PluginNoticeLevel,
  PluginQuickActionSpec,
  PluginSelectOptions,
  PluginSettingValue,
  PluginTimer,
  ShellResult,
  ThreadInfo,
  ThreadMessage,
  ThreadMessagesOptions,
  textMatching,
  textOfAtMost,
} from "./schemas.js";
import { REVIEW } from "./sentences.js";

/**
 * Every operation a plugin calls today, by its name on `ctx`: the one table
 * the rest is derived from (wiki/plugin-api-design.md). Version 1 holds what
 * existed before the table, unchanged; each operation is experimental until
 * the owner says "no breaking changes".
 *
 * `runtimes` records where dx serves each one today. The hosts grew apart
 * before this table: an Orb process has no `threads.open`, `plugins.call`,
 * `notifications`, `asks`, `triggers`, or `identity`, and QuickJS has no
 * `threads.open`, `threads.post`, or `identity`. Step 2 closes the gap.
 */

/** In the plugin's own code, wherever it runs inside dx. */
const IN_DX = ["worker", "quickjs", "orb"] as const;
/** In a Dynamic Worker, or QuickJS where there is none. */
const WORKER = ["worker", "quickjs"] as const;

const experimental = { since: 1, stability: "experimental" } as const;
const Struct = Schema.Struct;
const Str = Schema.String;
const Num = Schema.Number;
const Bool = Schema.Boolean;

const MINUTE = 60_000;
const HOUR = 3_600_000;

/**
 * A screen's calls to its plugin, per person and install: whatever a screen
 * may call, anyone who can open it may call by hand, and each call runs the
 * plugin's code and writes its row. A guard against a screen that calls in
 * a loop, which the operator may raise. A screen that retries a failing call
 * is the likeliest loop, so a failed call spends it too.
 */
const SCREEN_CALLS = {
  rate: "screen-calls",
  guard: "web.callsPerMinute",
  windowMs: MINUTE,
  by: "person",
  spentOnFailure: true,
  refusal: (most: string) =>
    `A screen calls its plugin at most ${most} times a minute for one person (the deployment's web.callsPerMinute).`,
} as const satisfies PluginOperationRate;

/**
 * Posts into one Thread, per minute: `threads.append`'s limit, which
 * `threads.post` counts toward, as its rows did before the dispatcher
 * counted rates.
 */
const THREAD_POSTS = {
  rate: "thread-posts",
  max: PLUGIN_LIMITS["threads.append"].perMinute,
  windowMs: MINUTE,
  by: { field: "threadId", orCallingThread: true },
  admittedBy: "binding",
  refusal: (most) =>
    `A plugin posts at most ${most} times a minute into one Thread.`,
} as const satisfies PluginOperationRate;

/**
 * Whether `conversations.receive` used its rates: a message dx accepted
 * before (`repeated`), ignored, or could not tie to a person gives them
 * back, so strangers in a busy channel spend none of the install's.
 */
const receivedMessage = (output: unknown) => {
  const answer = (output ?? {}) as Readonly<Record<string, unknown>>;
  return (
    answer.repeated !== true &&
    answer.ignored === undefined &&
    answer.declined !== "sender_not_linked"
  );
};

const threadId = described(
  Str,
  "The Thread, by id; absent for the Thread the call runs in.",
);

// ─── Files ───
/** Which files a call reaches; only the install's in version 1. */
const FILE_SCOPE = optional(
  Schema.Literals(["install", "person", "thread"]),
  "Whose files: `install`, the default, every person the install runs for; `person`, the area of the person who asked for this call themselves (their own message to the agent, a button they pressed, or their upload), which only they open, refused `wrong_context` in a call no person made or in an install that does not run for them. `thread` comes later.",
);
/** One file, by dx's id or by the plugin's key. */
const FILE_HANDLE = (operation: "files.get" | "files.delete") => ({
  id: optional(Str, "dx's id for the file, `pf_…`."),
  key: optional(
    textOfAtMost(
      PLUGIN_LIMITS[operation].keyChars,
      "The key it was stored under, compared as given.",
    ),
  ),
});
/** What `files.put` takes, and each entry of `files.putMany`. */
const FILE_PUT_ENTRY = Struct({
  key: textOfAtMost(
    PLUGIN_LIMITS["files.put"].keyChars,
    "The file's key in the install's folder, compared as given: `Export` and `export` are two keys. The same key with the same bytes again stores nothing.",
  ).check(Schema.isMinLength(1)),
  name: textOfAtMost(
    PLUGIN_LIMITS["files.put"].nameChars,
    "The file name a download gets, such as `incidents-2026-12-05.csv`; no control characters, `/`, or `\\`.",
  ).check(
    Schema.isMinLength(1),
    // biome-ignore lint/suspicious/noControlCharactersInRegex: it refuses them.
    Schema.isPattern(/^[^\u0000-\u001f\u007f/\\]+$/),
  ),
  mediaType: textOfAtMost(
    PLUGIN_LIMITS["files.put"].mediaTypeChars,
    "Its media type, `type/subtype` in lowercase with no parameters, such as `text/csv`; dx refuses any other form.",
  ),
  content: optional(
    Json,
    "The bytes, as a `ReadableStream`, in function code; the SDK makes it from what the plugin passes.",
  ),
  contentBase64: optional(Str, "The bytes in base64, in a program or QuickJS."),
  bytes: optional(Num, "The bytes' length, with `content`."),
  sha256: optional(
    textMatching(/^[0-9a-f]{64}$/, "The SHA-256 of the bytes, in hex."),
  ),
  scope: FILE_SCOPE,
});
const FILE_PUT_ANSWER = Struct({
  file: PluginFile,
  repeated: described(
    Bool,
    "The key already held these bytes; nothing was stored.",
  ),
});
/** The install's budget of stored files an hour, shared by every way in. */
const FILE_PUTS = (operation: "files.put" | "files.putMany" | "files.upload") =>
  ({
    rate: "file-puts",
    max:
      operation === "files.upload"
        ? PLUGIN_LIMITS["files.upload"].putsPerHour
        : PLUGIN_LIMITS[operation].perHour,
    windowMs: HOUR,
    by: "install",
    keep: (output: unknown) =>
      (output as { readonly repeated?: unknown } | undefined)?.repeated !==
      true,
    refusal: (most: string) => `A plugin stores at most ${most} files an hour.`,
  }) as const satisfies PluginOperationRate;

export const PLUGIN_OPERATIONS = {
  // ─── Log ───
  log: defineOperation({
    ...experimental,
    summary:
      "Writes a line to dx's log: ctx.log.info, warn, and error. dx sends it without waiting.",
    form: "custom",
    input: Struct({
      level: Schema.Literals(["info", "warn", "error"]),
      message: Str,
      data: Json,
    }),
    output: Schema.Void,
    args: [
      { name: "level", as: "string" },
      { name: "message", as: "string" },
      { name: "data", as: "json", default: {} },
    ],
    runtimes: IN_DX,
    review: REVIEW.log,
    refusals: ["call_ended"],
    storageOnly: true,
  }),

  // ─── Storage ───
  "storage.get": defineOperation({
    ...experimental,
    summary:
      "Reads one key of the install's key-value storage; undefined when unset. A program's DX_API reads the same store.",
    form: "derived",
    input: Struct({ key: Str }),
    output: Schema.UndefinedOr(Json),
    args: [{ name: "key", as: "string" }],
    runtimes: [...IN_DX, "program"],
    review: REVIEW.storage,
    refusals: ["bad_input", "wrong_context", "call_ended"],
    storageOnly: true,
  }),
  "storage.set": defineOperation({
    ...experimental,
    summary: "Writes one key of the install's storage. Last write wins.",
    form: "derived",
    input: Struct({
      key: described(Str, "1 to 256 characters."),
      value: described(Json, "Any JSON value."),
    }),
    output: Schema.Void,
    args: [
      { name: "key", as: "string" },
      { name: "value", as: "json", default: null },
    ],
    runtimes: [...IN_DX, "program"],
    review: REVIEW.storage,
    refusals: [
      "wrong_context",
      "bad_input",
      "too_large",
      "limit_reached",
      "call_ended",
    ],
    storageOnly: true,
    limits: PLUGIN_LIMITS["storage.set"],
  }),
  "storage.delete": defineOperation({
    ...experimental,
    summary: "Deletes one key of the install's storage.",
    form: "derived",
    input: Struct({ key: Str }),
    output: Schema.Void,
    args: [{ name: "key", as: "string" }],
    runtimes: [...IN_DX, "program"],
    review: REVIEW.storage,
    refusals: ["bad_input", "wrong_context", "call_ended"],
    storageOnly: true,
  }),
  "storage.list": defineOperation({
    ...experimental,
    summary: "Lists the keys that start with a prefix, in order.",
    form: "derived",
    input: Struct({ prefix: described(Str, "Every key when empty.") }),
    output: Schema.Array(Str),
    args: [{ name: "prefix", as: "string", default: "" }],
    runtimes: [...IN_DX, "program"],
    review: REVIEW.storage,
    refusals: ["bad_input", "wrong_context", "call_ended"],
    storageOnly: true,
    limits: PLUGIN_LIMITS["storage.list"],
  }),

  // ─── Files (wiki/plugin-files-design.md) ───
  "files.put": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Stores one file in the install's own folder of dx's file storage, under `key`. The same key with the same bytes again stores nothing and answers `repeated: true`; with other bytes it is refused `conflict`. In function code the SDK takes the bytes as a `Uint8Array`, `ArrayBuffer`, or string and sends them as a stream; a program and QuickJS send `contentBase64`, up to the small-file ceiling. How large a file and the folder may be, and how many files it holds, are the deployment's guards (`DX_PLUGIN_GUARDS`).",
    form: "custom",
    input: FILE_PUT_ENTRY,
    output: FILE_PUT_ANSWER,
    args: [{ name: "options", as: "fields" }],
    runtimes: [...IN_DX, "program"],
    grant: "files",
    permission: "files",
    review: REVIEW.files,
    audit: { action: "files.put", target: "key" },
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "limit_reached",
      "conflict",
      "busy",
      "rate_limited",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["files.put"],
    rates: [FILE_PUTS("files.put")],
  }),
  "files.get": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Reads one of the install's files, by `id` or `key`: its details and its bytes, as a stream in function code, or `contentBase64` up to the small-file ceiling in a program or QuickJS.",
    form: "custom",
    input: Struct({
      ...FILE_HANDLE("files.get"),
      scope: FILE_SCOPE,
    }),
    output: Struct({
      file: PluginFile,
      content: optional(
        Json,
        "The bytes, as a `ReadableStream`, in function code.",
      ),
      contentBase64: optional(
        Str,
        "The bytes in base64, in a program or QuickJS.",
      ),
    }),
    args: [{ name: "options", as: "fields" }],
    runtimes: [...IN_DX, "program"],
    grant: "files",
    permission: "files",
    review: REVIEW.files,
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "not_found",
      "too_large",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["files.get"],
  }),
  "files.list": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Lists the install's files in order of `key`, those whose key starts with `prefix` when given, a page at a time: pass the answer's `cursor` for the next page. `usage` is the whole folder's bytes and files.",
    form: "custom",
    input: Struct({
      prefix: optional(
        textOfAtMost(
          PLUGIN_LIMITS["files.list"].keyChars,
          "Only keys that start with this text, compared as given; `%` and `_` are ordinary characters.",
        ),
      ),
      cursor: optional(Str, "The `cursor` of the page before."),
      limit: optional(
        Num,
        `Files a page holds, 1 to ${PLUGIN_LIMITS["files.list"].files.toLocaleString("en-US")}; ${PLUGIN_LIMITS["files.list"].defaultFiles} when left out.`,
      ),
      scope: FILE_SCOPE,
    }),
    output: Struct({
      files: Schema.Array(PluginFile),
      cursor: optional(Str, "Present when more files follow."),
      usage: Struct({
        bytes: described(Num, "Bytes the folder holds."),
        files: described(Num, "Files the folder holds."),
      }),
    }),
    args: [{ name: "options", as: "fields" }],
    runtimes: [...IN_DX, "program"],
    grant: "files",
    permission: "files",
    review: REVIEW.files,
    refusals: ["not_granted", "wrong_context", "bad_input", "call_ended"],
    limits: PLUGIN_LIMITS["files.list"],
  }),
  "files.delete": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Deletes one of the install's files, by `id` or `key`. `deleted` is false when there was none.",
    form: "custom",
    input: Struct({
      ...FILE_HANDLE("files.delete"),
      scope: FILE_SCOPE,
    }),
    output: Struct({ deleted: Bool }),
    args: [{ name: "options", as: "fields" }],
    runtimes: [...IN_DX, "program"],
    grant: "files",
    permission: "files",
    review: REVIEW.files,
    audit: {
      action: "files.delete",
      target: (input) =>
        typeof input.key === "string"
          ? input.key
          : typeof input.id === "string"
            ? input.id
            : undefined,
    },
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["files.delete"],
  }),
  "files.putMany": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Stores many files in one call, each as `files.put` would, and answers each at its index: never all or nothing, since one entry's refusal does not undo another's. Retrying the whole call is safe, by key. The entries' bytes together are at most the call's ceiling for its form.",
    form: "custom",
    input: Struct({
      files: Schema.Array(FILE_PUT_ENTRY).check(
        Schema.isMaxLength(PLUGIN_LIMITS["files.putMany"].perCall, {
          "dx/refusal": limitRefusal(
            "too_large",
            PLUGIN_LIMITS["files.putMany"].perCall,
            (most) => `files.putMany stores at most ${most} files a call.`,
          ),
        }),
      ),
    }),
    output: Struct({
      results: Schema.Array(
        Schema.Union([
          Struct({
            key: Str,
            file: PluginFile,
            repeated: Bool,
          }),
          Struct({
            key: Str,
            refused: Struct({ code: Str, message: Str }),
          }),
        ]),
      ),
    }),
    args: [{ name: "options", as: "fields" }],
    runtimes: [...IN_DX, "program"],
    grant: "files",
    permission: "files",
    review: REVIEW.files,
    audit: {
      action: "files.putMany",
      target: (input) =>
        Array.isArray(input.files) ? `${input.files.length} files` : undefined,
    },
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "rate_limited",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["files.putMany"],
    rates: [{ ...FILE_PUTS("files.putMany"), admittedBy: "binding" }],
  }),
  "files.deleteMany": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Deletes many of the install's files: by `ids` or `keys`, or the first ones in key order whose key starts with `prefix`, with `cursor` when more match. Each named file is deleted, or the call fails; a failed call may have removed some files' bytes, and the same call again finishes it.",
    form: "custom",
    input: Struct({
      ids: optional(
        Schema.Array(Str).check(
          Schema.isMaxLength(PLUGIN_LIMITS["files.deleteMany"].perCall),
        ),
      ),
      keys: optional(
        Schema.Array(
          textOfAtMost(PLUGIN_LIMITS["files.deleteMany"].keyChars),
        ).check(Schema.isMaxLength(PLUGIN_LIMITS["files.deleteMany"].perCall)),
      ),
      prefix: optional(
        textOfAtMost(PLUGIN_LIMITS["files.deleteMany"].keyChars),
      ),
      cursor: optional(Str, "The `cursor` of the call before, with `prefix`."),
      scope: FILE_SCOPE,
    }),
    output: Struct({
      deleted: described(Schema.Array(Str), "The keys deleted."),
      missing: described(Schema.Array(Str), "Keys or ids with no file."),
      cursor: optional(Str, "With `prefix`: more files match."),
    }),
    args: [{ name: "options", as: "fields" }],
    runtimes: [...IN_DX, "program"],
    grant: "files",
    permission: "files",
    review: REVIEW.files,
    audit: {
      action: "files.deleteMany",
      target: (input) =>
        typeof input.prefix === "string"
          ? `prefix ${input.prefix}`
          : Array.isArray(input.keys)
            ? `${input.keys.length} keys`
            : Array.isArray(input.ids)
              ? `${input.ids.length} ids`
              : undefined,
    },
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["files.deleteMany"],
  }),
  "files.upload": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "A person's upload to the install's files route (`POST /v1/plugins/<id>/files`), which dx runs for them; the plugin's code never calls it. Its key starts with `upload/`.",
    form: "none",
    input: Struct({
      ...FILE_PUT_ENTRY.fields,
      uploadedBy: described(Str, "The person uploading; the route sets it."),
    }),
    output: FILE_PUT_ANSWER,
    args: [],
    runtimes: ["web"],
    grant: "fileUploads",
    permission: "files:uploads",
    review: REVIEW.fileUploads,
    // The person is the row's owner; the key is its target; the file's name
    // and bytes are never in it.
    audit: { action: "files.upload", target: "key" },
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "limit_reached",
      "conflict",
      "busy",
      "rate_limited",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["files.upload"],
    rates: [
      {
        rate: "file-uploads",
        max: PLUGIN_LIMITS["files.upload"].perHour,
        windowMs: HOUR,
        by: { field: "uploadedBy" },
        refusal: (most) =>
          `A person uploads at most ${most} files an hour to one plugin.`,
      },
      {
        ...FILE_PUTS("files.upload"),
        max: PLUGIN_LIMITS["files.upload"].putsPerHour,
      },
    ],
  }),

  // ─── Timers ───
  "timers.set": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Sets a timer of the install, or of one of its objects' instances with `object` and `name`: when `at` passes, dx sends `timer.fired` to the function code, or `POST /timers/<timer>` to its program, or calls the object class's `onTimer`, at least once. Setting a timer again replaces it. A timer that fails keeps being tried, then is kept as `failed` for `timers.list`, never dropped. Timers survive turning the install off and on; removing it deletes them. How many it may hold, how far ahead, and when a failing one is given up are the deployment's guards (`DX_PLUGIN_GUARDS`).",
    form: "derived",
    input: Struct({
      timer: textOfAtMost(
        PLUGIN_LIMITS["timers.set"].timerChars,
        "The timer's name, its key within the install, such as `escalate.inc_9`.",
      ).check(Schema.isMinLength(1)),
      at: described(
        Num,
        "When it is due, in milliseconds since 1970 (`Date.now()` plus a delay). A time already past fires at once.",
      ),
      data: described(
        Json,
        `Handed back in \`timer.fired\`, as JSON; at most ${PLUGIN_LIMITS["timers.set"].dataBytes.toLocaleString("en-US")} bytes.`,
      ),
      object: optional(
        textOfAtMost(
          PLUGIN_LIMITS["objects.call"].nameChars,
          "One of the install's objects, as the manifest names it, such as `Incident`: the timer is that instance's, and fires its class's `onTimer`. Left out, the timer is the install's own (`timer.fired`). Inside an object, dx fills in the object and instance.",
        ),
      ),
      name: optional(
        textOfAtMost(
          PLUGIN_LIMITS["objects.call"].instanceChars,
          "The object's instance, such as `inc_9`; with `object` only. Its first timer creates it.",
        ).check(Schema.isMinLength(1)),
      ),
    }),
    output: Struct({
      replaced: described(
        Bool,
        "A timer of this name was pending and is replaced.",
      ),
    }),
    args: [{ name: "options", as: "fields" }],
    runtimes: [...IN_DX, "program", "object"],
    grant: "timers",
    review: REVIEW.timers,
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "limit_reached",
      "not_found",
      "rate_limited",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["timers.set"],
    rates: [
      {
        rate: "timer-sets",
        max: PLUGIN_LIMITS["timers.set"].perHour,
        windowMs: HOUR,
        by: "install",
        refusal: (most) => `A plugin sets at most ${most} timers an hour.`,
      },
    ],
  }),
  "timers.cancel": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Cancels a timer of the install, or of an object's instance with `object` and `name`, pending or failed. Cancelling one that does not exist does nothing.",
    form: "derived",
    input: Struct({
      timer: textOfAtMost(
        PLUGIN_LIMITS["timers.set"].timerChars,
        "The timer's name.",
      ),
      object: optional(
        textOfAtMost(
          PLUGIN_LIMITS["objects.call"].nameChars,
          "One of the install's objects, as the manifest names it, such as `Incident`: the timer is that instance's, and fires its class's `onTimer`. Left out, the timer is the install's own (`timer.fired`). Inside an object, dx fills in the object and instance.",
        ),
      ),
      name: optional(
        textOfAtMost(
          PLUGIN_LIMITS["objects.call"].instanceChars,
          "The object's instance, such as `inc_9`; with `object` only. Its first timer creates it.",
        ).check(Schema.isMinLength(1)),
      ),
    }),
    output: Struct({
      cancelled: described(Bool, "A timer of this name existed and is gone."),
    }),
    args: [{ name: "options", as: "fields" }],
    runtimes: [...IN_DX, "program", "object"],
    grant: "timers",
    review: REVIEW.timers,
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "not_found",
      "unavailable",
      "call_ended",
    ],
  }),
  "timers.list": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "The install's timers, or an object instance's with `object` and `name`, earliest due first: pending ones, and failed ones with their last error, with how many match.",
    form: "derived",
    input: Struct({
      state: optional(
        Schema.Literals(["pending", "failed"]),
        "Only timers in this state; both when left out.",
      ),
      object: optional(
        textOfAtMost(
          PLUGIN_LIMITS["objects.call"].nameChars,
          "One of the install's objects, as the manifest names it, such as `Incident`: the timer is that instance's, and fires its class's `onTimer`. Left out, the timer is the install's own (`timer.fired`). Inside an object, dx fills in the object and instance.",
        ),
      ),
      name: optional(
        textOfAtMost(
          PLUGIN_LIMITS["objects.call"].instanceChars,
          "The object's instance, such as `inc_9`; with `object` only. Its first timer creates it.",
        ).check(Schema.isMinLength(1)),
      ),
    }),
    output: Struct({
      timers: described(
        Schema.Array(PluginTimer),
        `Earliest due first; at most ${PLUGIN_LIMITS["timers.list"].timers.toLocaleString("en-US")}.`,
      ),
      total: described(
        Num,
        "How many timers match, though only the first are listed.",
      ),
    }),
    args: [{ name: "options", as: "fields", default: {} }],
    runtimes: [...IN_DX, "program", "object"],
    grant: "timers",
    review: REVIEW.timers,
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "not_found",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["timers.list"],
  }),

  // ─── Objects ───
  "objects.call": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Calls a method of one of the install's own objects (the manifest's `objects`): a class of the plugin's code that dx runs as a Durable Object with its own SQLite, one instance per `name`, created by its first call. Only methods the object lists, with input that fits their schemas. Reaches only this install's objects.",
    form: "derived",
    input: Struct({
      object: textOfAtMost(
        PLUGIN_LIMITS["objects.call"].nameChars,
        "The object class, as the manifest names it, such as `Room`.",
      ),
      name: textOfAtMost(
        PLUGIN_LIMITS["objects.call"].instanceChars,
        "The instance, such as a Thread id; its first call creates it.",
      ).check(Schema.isMinLength(1)),
      method: textOfAtMost(
        PLUGIN_LIMITS["objects.call"].methodChars,
        "A method the object lists in the manifest.",
      ),
      args: described(
        Json,
        `The method's arguments, as JSON; at most ${PLUGIN_LIMITS["objects.call"].argsBytes.toLocaleString("en-US")} bytes.`,
      ),
    }),
    output: described(Json, "The method's answer."),
    args: [{ name: "options", as: "fields" }],
    grant: "objects",
    review: REVIEW.objects,
    runtimes: ["worker", "orb", "program", "web"],
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "limit_reached",
      "not_found",
      "thread_not_found",
      "read_only",
      "busy",
      "rate_limited",
      "call_failed",
      "timed_out",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["objects.call"],
    // A screen's call shares the exports' budget; a Worker's passes it by.
    rates: [{ ...SCREEN_CALLS, runtimes: ["web"] }],
  }),
  "objects.list": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Lists the instances of one of the install's objects: names and when each was created, a page at a time.",
    form: "derived",
    input: Struct({
      object: textOfAtMost(
        PLUGIN_LIMITS["objects.call"].nameChars,
        "The object class.",
      ),
      prefix: optional(Str, "Only instances whose name starts with this."),
      cursor: optional(Str, "From the previous page's `cursor`."),
    }),
    output: Struct({
      instances: described(
        Schema.Array(Struct({ name: Str, createdAt: Str })),
        `By name; at most ${PLUGIN_LIMITS["objects.list"].instances.toLocaleString("en-US")} a page.`,
      ),
      cursor: optional(Str, "Present when there are more."),
    }),
    args: [{ name: "options", as: "fields" }],
    grant: "objects",
    review: REVIEW.objects,
    runtimes: ["worker", "orb", "program"],
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "not_found",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["objects.list"],
  }),
  "objects.delete": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Deletes one instance of one of the install's objects: its SQLite database, its timers, and its record. Deleting one that does not exist does nothing.",
    form: "derived",
    input: Struct({
      object: textOfAtMost(
        PLUGIN_LIMITS["objects.call"].nameChars,
        "The object class.",
      ),
      name: textOfAtMost(
        PLUGIN_LIMITS["objects.call"].instanceChars,
        "The instance.",
      ),
    }),
    output: Struct({
      deleted: described(Bool, "The instance existed and is gone."),
    }),
    args: [{ name: "options", as: "fields" }],
    grant: "objects",
    review: REVIEW.objects,
    runtimes: ["worker", "orb", "program"],
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "not_found",
      "unavailable",
      "call_ended",
    ],
  }),

  // ─── Settings ───
  "settings.get": defineOperation({
    ...experimental,
    summary: "The install's settings, with each declared default filled in.",
    form: "derived",
    input: Struct({}),
    output: Schema.Record(Str, PluginSettingValue),
    args: [],
    runtimes: [...IN_DX, "program", "object"],
    review: REVIEW.settings,
    refusals: ["bad_input", "call_ended"],
    storageOnly: true,
    limits: PLUGIN_LIMITS["settings.get"],
  }),

  // ─── Network ───
  fetch: defineOperation({
    ...experimental,
    summary:
      "An HTTPS request to a host the manifest's permissions.network lists. ctx.fetch returns it as a Response.",
    form: "custom",
    input: Struct({
      url: described(Str, "An absolute https:// URL on port 443."),
      init: Struct({
        method: optional(Str),
        headers: optional(Schema.Record(Str, Str)),
        body: optional(Str),
      }),
    }),
    output: Struct({
      status: Num,
      headers: Schema.Record(Str, Str),
      body: Str,
    }),
    args: [
      { name: "url", as: "string" },
      { name: "init", as: "json", default: {} },
    ],
    grant: "network",
    permission: "network",
    runtimes: IN_DX,
    review: REVIEW.network,
    refusals: [
      "wrong_context",
      "not_granted",
      "bad_input",
      "too_large",
      "timed_out",
      "denied",
      "unavailable",
      "failed",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS.fetch,
  }),

  // ─── Secrets ───
  "secrets.get": defineOperation({
    ...experimental,
    summary:
      'A secret the manifest\'s permissions.secrets lists, or undefined when none is set. A name marked { name, from: "install" | "admin" } is read from the install\'s own secrets and nowhere else. An Orb process gets one only for a draft.',
    form: "derived",
    input: Struct({ name: Str }),
    output: Schema.UndefinedOr(Str),
    args: [{ name: "name", as: "string" }],
    grant: "secrets",
    permission: "secrets",
    runtimes: IN_DX,
    review: REVIEW.secrets,
    refusals: ["not_granted", "wrong_context", "denied", "call_ended"],
  }),
  "secrets.set": defineOperation({
    ...experimental,
    summary:
      "Stores the install's own secret: a name the manifest's permissions.secrets marks { name, from: \"install\" }. dx keeps it encrypted with the install, apart from Secrets & Env Vars, so no Thread's commands receive it; secrets.get reads it back.",
    form: "derived",
    input: Struct({
      name: Str,
      value: textOfAtMost(PLUGIN_LIMITS["secrets.set"].valueChars),
    }),
    output: Schema.Void,
    args: [
      { name: "name", as: "string" },
      { name: "value", as: "string" },
    ],
    grant: "secrets",
    permission: "secrets",
    runtimes: WORKER,
    review: REVIEW.secrets,
    refusals: [
      "not_granted",
      "wrong_context",
      "denied",
      "bad_input",
      "too_large",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["secrets.set"],
    audit: { action: "secrets.set", target: "name" },
  }),
  "secrets.delete": defineOperation({
    ...experimental,
    summary:
      'Deletes the install\'s own secret, a name marked { name, from: "install" }; nothing when none is stored.',
    form: "derived",
    input: Struct({ name: Str }),
    output: Schema.Void,
    args: [{ name: "name", as: "string" }],
    grant: "secrets",
    permission: "secrets",
    runtimes: WORKER,
    review: REVIEW.secrets,
    refusals: ["not_granted", "wrong_context", "denied", "call_ended"],
    audit: { action: "secrets.delete", target: "name" },
  }),

  // ─── dx's tools ───
  "tools.call": defineOperation({
    ...experimental,
    summary:
      "Calls a dx tool the manifest's permissions.tools lists. Tool policy still applies.",
    form: "derived",
    input: Struct({ name: Str, input: Schema.Record(Str, Json) }),
    output: Json,
    args: [
      { name: "name", as: "string" },
      { name: "input", as: "json", default: {} },
    ],
    grant: "tools",
    permission: "tools",
    runtimes: IN_DX,
    review: REVIEW.tools,
    limits: PLUGIN_LIMITS["tools.call"],
    refusals: [
      "not_granted",
      "wrong_context",
      "not_found",
      "limit_reached",
      "call_failed",
      "call_ended",
    ],
  }),

  // ─── Models ───
  "ai.generate": defineOperation({
    ...experimental,
    summary:
      "Asks the Thread's model, or a model permissions.models lists, on the owner's model connections, as their Threads' own calls are. A Claude Pro/Max plan serves only Claude Code, so a plugin cannot call a `claude-code/...` model here.",
    form: "derived",
    input: PluginAiGenerateOptions,
    output: Str,
    args: [{ name: "options", as: "fields" }],
    grant: "ai",
    permission: "ai",
    runtimes: IN_DX,
    review: REVIEW.ai,
    audit: { action: "ai.generate" },
    refusals: [
      "not_granted",
      "wrong_context",
      "no_thread",
      "bad_input",
      "thread_not_found",
      "timed_out",
      "busy",
      "unavailable",
      "failed",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["ai.generate"],
  }),

  // ─── Views described as data ───
  "views.set": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Sets the value at a path in a declared view's state; open browsers redraw. Resolves the state's new version.",
    form: "derived",
    input: Struct({
      viewId: Str,
      path: described(
        Str,
        'Dot keys and list indexes, such as `rows.0.status`; `""` is the whole state.',
      ),
      value: Json,
    }),
    output: Num,
    args: [
      { name: "viewId", as: "string" },
      { name: "path", as: "string", default: "" },
      { name: "value", as: "json" },
    ],
    grant: "viewState",
    runtimes: [...IN_DX, "program"],
    review: REVIEW.views,
    refusals: [
      "not_granted",
      "wrong_context",
      "not_found",
      "bad_input",
      "too_large",
      "busy",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["views.set"],
  }),
  "views.get": defineOperation({
    ...experimental,
    summary: "A declared view's state, or the value at a path in it.",
    form: "derived",
    input: Struct({ viewId: Str, path: Str }),
    output: Json,
    args: [
      { name: "viewId", as: "string" },
      { name: "path", as: "string", default: "" },
    ],
    grant: "viewState",
    runtimes: [...IN_DX, "web"],
    review: REVIEW.views,
    limits: PLUGIN_LIMITS["views.get"],
    refusals: [
      "wrong_context",
      "not_granted",
      "not_found",
      "call_ended",
      "bad_input",
      "too_large",
    ],
  }),

  // ─── A plugin's screens ───
  "exports.call": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Runs one of the plugin's own exported functions, or its program's `/calls/<fn>`, for a screen in a person's browser, as a view's call button does: the person is the call's owner and `ctx.caller`. Served only for an install whose active version declares a screen.",
    form: "none",
    input: Struct({
      fn: textMatching(
        PLUGIN_EXPORT_NAME,
        "The export's name, as the manifest's `exports` lists it.",
      ),
      args: optional(Json),
    }),
    output: Json,
    args: [],
    grant: "screens",
    runtimes: ["web"],
    review: REVIEW.screens,
    audit: {
      action: "screen.call",
      target: "fn",
      writtenByFunction: {
        rows: "all",
        why: "The row is written before the plugin's function runs, and a call whose row cannot be written does not run.",
      },
    },
    limits: PLUGIN_LIMITS["exports.call"],
    rates: [SCREEN_CALLS],
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "not_found",
      "rate_limited",
      "call_failed",
    ],
  }),

  // ─── Threads ───
  "threads.create": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Starts a Thread as the trigger's owner, at most five per delivery. Only a call outside any Thread, such as a webhook delivery, may start Threads.",
    form: "derived",
    input: Struct({
      prompt: textOfAtMost(PLUGIN_LIMITS["threads.create"].promptChars),
      projectId: optional(
        textMatching(/^prj_[A-Za-z0-9_-]{1,64}$/, "A dx Project ID."),
      ),
      title: optional(textOfAtMost(PLUGIN_LIMITS["threads.create"].titleChars)),
      type: optional(
        Str,
        "The id of one of this plugin's views whose `show` includes `app`: it draws the new Thread's main area. Set only at creation.",
      ),
    }),
    output: Struct({ threadId: Str }),
    args: [{ name: "options", as: "fields" }],
    grant: "threads",
    permission: "threads:create",
    runtimes: IN_DX,
    review: REVIEW.threadsCreate,
    refusals: [
      "not_granted",
      "wrong_context",
      "not_found",
      "bad_input",
      "too_large",
      "limit_reached",
      "conflict",
      "rate_limited",
      "denied",
      "unavailable",
      "failed",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["threads.create"],
  }),
  "threads.open": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Opens a Thread as the install's person (a workspace install's installer), from any call. With `key`, the Thread already open for that key comes back with `created: false`, so repeated incidents open one Thread.",
    form: "derived",
    input: Struct({
      prompt: textOfAtMost(PLUGIN_LIMITS["threads.open"].promptChars),
      key: optional(
        textOfAtMost(PLUGIN_LIMITS["threads.open"].keyChars, "Not empty."),
      ),
      title: optional(textOfAtMost(PLUGIN_LIMITS["threads.open"].titleChars)),
      projectId: optional(Str),
    }),
    output: Struct({ threadId: Str, url: Str, created: Bool }),
    args: [{ name: "options", as: "fields" }],
    grant: "threadOpen",
    permission: "threads:create",
    runtimes: ["worker", "program", "object"],
    review: REVIEW.threadsCreate,
    audit: { action: "thread.open", target: "key" },
    rates: [
      {
        rate: "thread-opens",
        max: PLUGIN_LIMITS["threads.open"].perHour,
        windowMs: HOUR,
        by: "install",
        // Only a Thread it created counts: the one already open for a key
        // comes back free, also once the hour's opens are spent.
        admittedBy: "binding",
        keep: (output) =>
          (output as { readonly created?: unknown } | undefined)?.created ===
          true,
        refusal: (most) => `A plugin opens at most ${most} Threads an hour.`,
      },
    ],
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "rate_limited",
      "conflict",
      "unavailable",
      "failed",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["threads.open"],
  }),
  "threads.post": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Posts into an open Thread this install opened with `open`: a note (no model call) by default, or with `wake: true` and the `post` grant, a message the agent answers.",
    form: "derived",
    input: Struct({
      threadId: Str,
      text: textOfAtMost(PLUGIN_LIMITS["threads.post"].textChars),
      wake: optional(Bool, "Starts the agent; needs the `post` grant."),
    }),
    output: Schema.Void,
    args: [
      { name: "threadId", as: "string" },
      { name: "text", as: "string" },
      { name: "options", as: "fields" },
    ],
    grant: "threadPostOwn",
    permission: "threads:post",
    runtimes: ["worker", "program", "object"],
    review: REVIEW.threadsPost,
    audit: {
      action: (input) => (input.wake === true ? "thread.post" : "thread.note"),
      target: "threadId",
    },
    // Counted toward the Thread's posts a minute, never refused by it: a
    // program's posts had no limit of their own.
    rates: [
      {
        rate: THREAD_POSTS.rate,
        max: THREAD_POSTS.max,
        windowMs: THREAD_POSTS.windowMs,
        by: THREAD_POSTS.by,
        countOnly: true,
        refusal: THREAD_POSTS.refusal,
      },
    ],
    refusals: [
      "wrong_context",
      "not_granted",
      "bad_input",
      "too_large",
      "thread_not_found",
      "read_only",
      "thread_archived",
      "unavailable",
      "failed",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["threads.post"],
  }),
  "threads.info": defineOperation({
    ...experimental,
    summary:
      "A Thread's details: ctx.thread.info, or ctx.threads.get(id).info for another Thread in reach.",
    form: "custom",
    input: Struct({ threadId: optional(threadId) }),
    output: ThreadInfo,
    args: [{ name: "threadId", as: "string" }],
    grant: "threadRead",
    permission: "threads:read",
    runtimes: IN_DX,
    review: REVIEW.threadsRead,
    audit: { action: "thread.read", target: "threadId" },
    refusals: [
      "wrong_context",
      "not_granted",
      "no_thread",
      "bad_input",
      "thread_not_found",
      "call_ended",
    ],
  }),
  "threads.messages": defineOperation({
    ...experimental,
    summary:
      "Reads a Thread's messages, oldest first within the page. Defaults to the latest 10; combine `offset` and `limit` to page back.",
    form: "custom",
    input: Struct({
      threadId: optional(threadId),
      options: ThreadMessagesOptions,
    }),
    output: Schema.Array(ThreadMessage),
    args: [
      { name: "threadId", as: "string" },
      { name: "options", as: "json", default: {} },
    ],
    grant: "threadRead",
    permission: "threads:read",
    runtimes: IN_DX,
    review: REVIEW.threadsRead,
    audit: { action: "thread.messages", target: "threadId" },
    refusals: [
      "wrong_context",
      "not_granted",
      "no_thread",
      "bad_input",
      "thread_not_found",
      "busy",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["threads.messages"],
  }),
  "threads.append": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Posts into a Thread in reach as this plugin: append and appendUserMessage post messages the agent answers; note posts one it reads with the next.",
    form: "custom",
    input: Struct({
      threadId: optional(threadId),
      text: Str,
      note: described(Bool, "A note, with no model call."),
    }),
    output: Schema.Void,
    args: [
      { name: "threadId", as: "string" },
      { name: "text", as: "string" },
      { name: "note", as: "json" },
    ],
    grant: "threadPost",
    permission: "threads:post",
    runtimes: IN_DX,
    review: REVIEW.threadsPost,
    audit: {
      action: (input) => (input.note === true ? "thread.note" : "thread.post"),
      target: "threadId",
    },
    rates: [
      {
        rate: "thread-posts-in-call",
        max: PLUGIN_LIMITS["threads.append"].perCall,
        by: "call",
        admittedBy: "binding",
        refusal: (most) => `A plugin call posts at most ${most} times.`,
      },
      THREAD_POSTS,
    ],
    refusals: [
      "not_granted",
      "wrong_context",
      "no_thread",
      "bad_input",
      "too_large",
      "limit_reached",
      "thread_not_found",
      "read_only",
      "thread_archived",
      "rate_limited",
      "failed",
      "call_ended",
      "unavailable",
    ],
    limits: PLUGIN_LIMITS["threads.append"],
  }),
  "thread.createQuickAction": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Adds a button above the composer of the call's Thread, kept until removed or the plugin is uninstalled. Resolves its id.",
    form: "custom",
    input: Struct({ action: PluginQuickActionSpec }),
    output: Str,
    args: [{ name: "action", as: "json", default: {} }],
    grant: "quickActions",
    permission: "ui:quick-action",
    runtimes: IN_DX,
    review: REVIEW.quickActions,
    refusals: [
      "wrong_context",
      "not_granted",
      "no_thread",
      "bad_input",
      "limit_reached",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["thread.createQuickAction"],
  }),
  "thread.removeQuickAction": defineOperation({
    ...experimental,
    summary:
      "Removes one of this plugin's quick actions; false when it was gone.",
    form: "custom",
    input: Struct({ id: Str }),
    output: Bool,
    args: [{ name: "id", as: "string" }],
    grant: "quickActions",
    permission: "ui:quick-action",
    runtimes: IN_DX,
    review: REVIEW.quickActions,
    refusals: ["wrong_context", "not_granted", "no_thread", "call_ended"],
  }),

  // ─── The person in the Thread ───
  "ui.prompt": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Asks the person a question above the composer: ctx.ui.confirm, input, and select. Resolves null when nobody answered in time.",
    form: "custom",
    input: Struct({
      kind: Schema.Literals(["confirm", "input", "select"]),
      options: Schema.Union([
        PluginConfirmOptions,
        PluginConfirmWithFieldsOptions,
        PluginInputOptions,
        PluginSelectOptions,
      ]),
    }),
    output: Schema.Union([Bool, Str, Schema.Record(Str, Str), Schema.Null]),
    args: [
      { name: "kind", as: "string" },
      { name: "options", as: "json", default: {} },
    ],
    grant: "prompt",
    permission: "ui:prompt",
    runtimes: IN_DX,
    review: REVIEW.prompt,
    limits: PLUGIN_LIMITS["ui.prompt"],
    refusals: [
      "not_granted",
      "wrong_context",
      "no_thread",
      "thread_archived",
      "bad_input",
      "busy",
      "limit_reached",
      "call_ended",
    ],
    waitsOnPeople: true,
  }),
  "ui.notify": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Shows a toast to everyone who has the Thread open, and to anyone who opens it within a minute.",
    form: "custom",
    input: Struct({ message: Str, level: PluginNoticeLevel }),
    output: Schema.Void,
    args: [
      { name: "message", as: "string" },
      { name: "level", as: "json" },
    ],
    grant: "notify",
    permission: "ui:notify",
    runtimes: IN_DX,
    review: REVIEW.notify,
    rates: [
      {
        rate: "notices",
        max: PLUGIN_LIMITS["ui.notify"].perMinute,
        windowMs: MINUTE,
        // The notice shows in the Thread the call runs in, whatever the
        // input says.
        by: "callingThread",
        admittedBy: "binding",
        refusal: (most) =>
          `A plugin shows at most ${most} notices a minute in a Thread.`,
      },
    ],
    refusals: [
      "wrong_context",
      "not_granted",
      "no_thread",
      "bad_input",
      "rate_limited",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["ui.notify"],
  }),

  // ─── Commands in the Thread's Orb ───
  exec: defineOperation({
    ...experimental,
    summary:
      "Runs a command in the Thread's Orb, in its checkout, as the Thread's own commands run: ctx.$ and ctx.exec.",
    form: "custom",
    input: Struct({ command: Str, ...PluginExecOptions.fields }),
    output: ShellResult,
    args: [
      { name: "command", as: "string" },
      { name: "cwd", as: "json" },
      { name: "timeoutMs", as: "json" },
    ],
    grant: "shell",
    permission: "shell",
    runtimes: IN_DX,
    review: REVIEW.shell,
    audit: {
      action: "shell.exec",
      // The command runs in the calling Thread's Orb.
      target: "threadId",
      writtenByFunction: {
        rows: "all",
        why: "A row records one command, with its exit; on the Orb host the command runs where the dispatcher does not see it end, and a call records at most five refused commands.",
      },
    },
    refusals: [
      "not_granted",
      "wrong_context",
      "no_thread",
      "thread_archived",
      "bad_input",
      "too_large",
      "limit_reached",
      "denied",
      "unavailable",
      "failed",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS.exec,
  }),

  // ─── The plugin's other hosts, and other plugins ───
  "host.call": defineOperation({
    ...experimental,
    summary:
      "Calls a function the plugin exposed with dx.expose in another of its hosts: ctx.host(kind).call.",
    form: "custom",
    input: Struct({
      kind: Str,
      fn: textMatching(
        /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/,
        "The name of a function the host exposes: a JavaScript identifier of at most 64 characters.",
      ),
      args: Json,
    }),
    output: Json,
    args: [
      { name: "kind", as: "string" },
      { name: "fn", as: "string" },
      { name: "args", as: "json", default: null },
    ],
    runtimes: IN_DX,
    review: REVIEW.hosts,
    refusals: [
      "not_granted",
      "wrong_context",
      "no_thread",
      "bad_input",
      "not_found",
      "busy",
      "unavailable",
      "call_failed",
      "failed",
      "call_ended",
    ],
  }),
  "plugins.call": defineOperation({
    ...experimental,
    summary:
      "Calls a function another plugin exposed, when permissions.plugins lists it. Arguments that do not fit the export's declared `input` schema are refused before it runs; an answer outside its `output` still comes back, and dx audits the mismatch. The callee runs with its own permissions, settings, and secrets, and its time counts against this call's own limit.",
    form: "custom",
    input: Struct({
      plugin: Str,
      fn: Str,
      args: Json,
      budgetMs: optional(Num),
    }),
    output: Json,
    args: [
      { name: "plugin", as: "string" },
      { name: "fn", as: "string" },
      { name: "args", as: "json", default: null },
      { name: "budgetMs", as: "json" },
    ],
    grant: "plugins",
    permission: "plugins",
    runtimes: WORKER,
    review: REVIEW.plugins,
    audit: {
      action: "plugin.call",
      target: (input) => `${String(input.plugin)}.${String(input.fn)}`,
      writtenByFunction: {
        rows: "all",
        why: "The row is written after dx's checks and before the other plugin's code runs, so a call whose row cannot be written does not run.",
      },
    },
    refusals: [
      "wrong_context",
      "not_granted",
      "bad_input",
      "too_deep",
      "not_found",
      "timed_out",
      "call_failed",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["plugins.call"],
  }),

  "events.emit": defineOperation({
    since: 2,
    stability: "experimental",
    summary:
      "Tells the other plugins of this install's owner that something happened: an event the manifest declares under `events`, with `data` that fits its `schema`. dx keeps it in an outbox and answers at once; each install of the same workspace (a workspace install) or the same person (a personal install) that lists `<plugin>:<name>` in `subscribes` hears it later, at least once, in no set order, as itself. " +
      `The same \`key\` again within ${PLUGIN_LIMITS["events.emit"].keyDays} days is \`repeated\` and reaches no one. ` +
      "An emit inside a handler of another event joins that event's chain: a plugin already in it, or a chain of " +
      `${PLUGIN_LIMITS["events.emit"].depth}, is refused \`too_deep\`.`,
    form: "derived",
    input: Struct({
      name: textOfAtMost(
        PLUGIN_LIMITS["events.emit"].nameChars,
        "An event the manifest declares under `events`, such as `alert.raised`.",
      ),
      data: described(
        Json,
        `What happened, as JSON that fits the event's declared \`schema\`; at most ${PLUGIN_LIMITS["events.emit"].dataBytes.toLocaleString("en-US")} bytes.`,
      ),
      key: textOfAtMost(
        PLUGIN_LIMITS["events.emit"].keyChars,
        "Names this occurrence, unique for the event's name, such as `raised.<issue>`: a retry with the same key sends nothing new.",
      ).check(Schema.isMinLength(1)),
    }),
    output: Struct({
      eventId: described(
        Str,
        "The event's id, which each subscriber receives as `event.id`.",
      ),
      repeated: described(
        Bool,
        "An event of this name with this key was emitted before; nothing new was sent.",
      ),
      subscribers: described(
        Num,
        "How many installs of this workspace or person subscribe and will hear it; 0 for a repeat.",
      ),
    }),
    args: [{ name: "options", as: "fields" }],
    grant: "events",
    permission: "events",
    runtimes: ["worker", "quickjs", "orb", "program"],
    review: REVIEW.events,
    audit: { action: "event.emit", target: "name" },
    rates: [
      {
        rate: "event-emits",
        max: PLUGIN_LIMITS["events.emit"].perHour,
        windowMs: HOUR,
        by: "install",
        keep: (output) =>
          (output as { readonly repeated?: unknown } | undefined)?.repeated !==
          true,
        refusal: (most) => `A plugin emits at most ${most} events an hour.`,
      },
    ],
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "too_deep",
      "rate_limited",
      "unavailable",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["events.emit"],
  }),

  // ─── Agents ───
  "agents.run": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Runs one of the plugin's agents as a child Thread of the calling Thread and waits for its answer: agent.run.",
    form: "custom",
    input: Struct({
      definition: Json,
      message: Str,
      options: PluginAgentRunOptions,
    }),
    output: PluginAgentRunResult,
    args: [
      { name: "definition", as: "json" },
      { name: "message", as: "string" },
      { name: "options", as: "json", default: {} },
    ],
    // dx checks the grant itself, so a refused run is audited too.
    permission: "agents",
    runtimes: IN_DX,
    review: REVIEW.agents,
    limits: PLUGIN_LIMITS["agents.run"],
    audit: {
      action: "agent.run",
      writtenByFunction: {
        rows: "all",
        why: "Starting the agent's Thread writes the start's rows (startAgentThread, for every entry that starts one), and the run writes the answer's row with the agent's Thread as its target.",
      },
    },
    refusals: [
      "not_granted",
      "wrong_context",
      "no_thread",
      "thread_archived",
      "bad_input",
      "too_large",
      "thread_not_found",
      "too_deep",
      "timed_out",
      "unavailable",
      "failed",
      "call_ended",
    ],
    waitsOnPeople: true,
  }),

  // ─── Direct triggers ───
  "triggers.url": defineOperation({
    ...experimental,
    summary:
      "The URL of a direct trigger dx made with the install, by its name in the manifest's `triggers`. The URL holds its own credential: keep it out of logs. It changes when someone presses New URL in Settings → Triggers, so read it when it is needed.",
    form: "derived",
    input: Struct({ name: Str }),
    output: Str,
    args: [{ name: "name", as: "string" }],
    grant: "directTriggers",
    runtimes: WORKER,
    review: REVIEW.triggers,
    refusals: [
      "wrong_context",
      "not_granted",
      "not_found",
      "unavailable",
      "call_ended",
    ],
  }),

  // ─── Notifying people ───
  "notifications.send": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Alerts people about a Thread through dx, as each of them chose: a workspace install reaches its workspace's members about its workspace's Threads, a personal install only its person. `urgent` may ring a confirmed phone. The same `key` again notifies nobody twice.",
    form: "derived",
    input: Struct({
      threadId: textOfAtMost(PLUGIN_LIMITS["notifications.send"].threadIdChars),
      to: optional(
        Schema.Array(
          textOfAtMost(
            PLUGIN_LIMITS["notifications.send"].personChars,
            "A user id or an `@handle`; an entry that is neither is refused for itself, and the rest are notified.",
          ),
        ),
        `User ids or \`@handles\`, at most ${PLUGIN_LIMITS["notifications.send"].people}; a personal install may leave it out.`,
      ),
      subject: described(
        Str,
        `At most ${PLUGIN_LIMITS["notifications.send"].subjectChars} characters.`,
      ),
      message: described(
        Str,
        `At most ${PLUGIN_LIMITS["notifications.send"].messageChars} characters.`,
      ),
      urgent: optional(Bool),
      key: optional(Str),
      ask: optional(
        Struct({
          id: textOfAtMost(PLUGIN_LIMITS["notifications.send"].askIdChars),
          deadline: optional(Str),
        }),
        "Asks the people to acknowledge, on every channel: the first answer wins and stops the rest. Every page of one incident passes the same `id`; each adds its people. `deadline` (ISO 8601) fires `ask.deadline` once if nobody answered by then.",
      ),
    }),
    output: Struct({
      recipients: Schema.Array(NotificationReach),
      refused: described(
        Schema.Array(Struct({ to: Str, reason: Str })),
        "Whom it could not notify at all: not a member, cannot open it.",
      ),
      ask: optional(
        Struct({ id: Str, state: AskState }),
        "The ask, when `ask` was passed.",
      ),
    }),
    args: [{ name: "options", as: "fields" }],
    grant: "notificationsSend",
    permission: "notifications",
    runtimes: WORKER,
    review: REVIEW.notifications,
    limits: PLUGIN_LIMITS["notifications.send"],
    refusals: [
      "wrong_context",
      "not_granted",
      "bad_input",
      "too_large",
      "thread_not_found",
      "conflict",
      "failed",
      "call_ended",
    ],
  }),
  "notifications.outcome": defineOperation({
    ...experimental,
    summary:
      "What happened to a delivery on a channel this plugin provides; once each.",
    form: "derived",
    input: Struct({
      deliveryId: Str,
      outcome: described(
        Schema.Union([DeliveryOutcome, Schema.Literal("answered")]),
        "`answered`, the name before asks, still means `picked_up`.",
      ),
    }),
    output: Struct({ recorded: Bool }),
    args: [{ name: "options", as: "fields" }],
    grant: "notificationsOutcome",
    runtimes: WORKER,
    review: REVIEW.channel,
    refusals: ["wrong_context", "not_granted", "bad_input", "call_ended"],
  }),
  "notifications.respond": defineOperation({
    ...experimental,
    summary:
      "The person a delivery reached picked one of its ask's choices on this channel, such as pressing 1 on a call. dx decides whether it answers the ask: it must still be open and the person may still answer.",
    form: "derived",
    input: Struct({
      deliveryId: Str,
      choice: textMatching(
        /^[a-z][a-z0-9_]{0,31}$/,
        "A choice id from the delivery's `ask.choices`: at most 32 lowercase letters, digits, and underscores.",
      ),
    }),
    output: Struct({ answered: Bool, state: Schema.NullOr(AskState) }),
    args: [{ name: "options", as: "fields" }],
    grant: "notificationsOutcome",
    runtimes: WORKER,
    review: REVIEW.channel,
    refusals: ["wrong_context", "not_granted", "bad_input", "call_ended"],
  }),
  "asks.get": defineOperation({
    ...experimental,
    summary: "The ask, or null when this install opened none by that id.",
    form: "derived",
    input: Struct({ id: textOfAtMost(PLUGIN_LIMITS["asks.get"].idChars) }),
    limits: PLUGIN_LIMITS["asks.get"],
    output: Schema.NullOr(AskInfo),
    args: [{ name: "id", as: "string" }],
    grant: "notificationsSend",
    permission: "notifications",
    runtimes: WORKER,
    review: REVIEW.notifications,
    refusals: ["wrong_context", "not_granted", "bad_input", "call_ended"],
  }),
  "asks.update": defineOperation({
    shown: true,
    ...experimental,
    summary: "Moves an ask's deadline (ISO 8601), or clears it with null.",
    form: "derived",
    input: Struct({
      id: textOfAtMost(PLUGIN_LIMITS["asks.update"].idChars),
      deadline: Schema.NullOr(Str),
    }),
    limits: PLUGIN_LIMITS["asks.update"],
    output: Schema.NullOr(AskInfo),
    args: [
      { name: "id", as: "string" },
      { name: "options", as: "fields" },
    ],
    grant: "notificationsSend",
    permission: "notifications",
    runtimes: WORKER,
    review: REVIEW.notifications,
    refusals: ["wrong_context", "not_granted", "bad_input", "call_ended"],
  }),
  "asks.answer": defineOperation({
    shown: true,
    ...experimental,
    summary:
      "Answers for a person the ask names: `userId` defaults to `ctx.caller`, the person who pressed the plugin's own button. `answered` is false when it was no longer open or they may not answer.",
    form: "derived",
    input: Struct({
      id: textOfAtMost(PLUGIN_LIMITS["asks.answer"].idChars),
      choice: optional(Str),
      userId: optional(Str),
    }),
    limits: PLUGIN_LIMITS["asks.answer"],
    output: Struct({ answered: Bool, ask: Schema.NullOr(AskInfo) }),
    args: [
      { name: "id", as: "string" },
      { name: "options", as: "fields" },
    ],
    grant: "notificationsSend",
    permission: "notifications",
    runtimes: WORKER,
    review: REVIEW.notifications,
    refusals: ["wrong_context", "not_granted", "bad_input", "call_ended"],
  }),
  "asks.close": defineOperation({
    ...experimental,
    summary: "Stops asking everywhere: the incident is resolved.",
    form: "derived",
    input: Struct({ id: textOfAtMost(PLUGIN_LIMITS["asks.close"].idChars) }),
    limits: PLUGIN_LIMITS["asks.close"],
    output: Schema.NullOr(AskInfo),
    args: [{ name: "id", as: "string" }],
    grant: "notificationsSend",
    permission: "notifications",
    runtimes: WORKER,
    review: REVIEW.notifications,
    refusals: ["wrong_context", "not_granted", "bad_input", "call_ended"],
  }),

  // ─── Linked accounts ───
  "accounts.complete": defineOperation({
    ...experimental,
    summary:
      "Completes a link a person started in Settings with Connect, which reached the plugin as `account.link`: the outside service confirmed who they are. dx made `linkId` in that person's signed-in session for this install, so only they can be linked by it. `externalId` is their identity on the service, unique per kind, such as `T1:U42` for a Slack user; it is the `to` of each delivery. " +
      "After a sign-in page (`account.link` answered `redirect`), dx does not link yet: it answers `confirmUrl`, and the plugin redirects the browser that finished the sign-in there: the trigger answers `{ status: 302, headers: { location: confirmUrl } }`, the one redirect a trigger's reply may carry. dx links only when that is the browser that pressed Connect, signed in to dx as the person who did, and they press Confirm on a screen naming both accounts; otherwise whoever forwards their sign-in URL would link whoever opens it. " +
      "After a code (`account.link` answered `{ code, instructions }`), allowed only for a kind that only sends (not `receive: true`), there is no browser round trip and dx links at once, so the bot's message to the sender must name the dx account being linked (`person.name` from `account.link`), such as `This links your Slack to Cara Diaz in dx. Reply yes to link it.`, and complete only after they agree: the sender is the only one who can tell a code someone forwarded them. " +
      "The same call again does nothing new.",
    form: "derived",
    input: Struct({
      linkId: described(Str, "From `account.link`, as dx gave it."),
      externalId: described(Str, "1 to 256 characters."),
      label: optional(
        Str,
        "What Settings and the confirm screen show for the account, up to 128 characters: `@arjun in Acme`.",
      ),
    }),
    output: Schema.Union([
      Struct({ linked: Schema.Literal(true), kind: Str }),
      Struct({
        linked: Schema.Literal(false),
        confirmUrl: described(
          Str,
          "After a sign-in page: the dx page to send the browser to, where the person confirms. Shown once; called again with the same identity before it is shown, a new URL replaces it.",
        ),
      }),
      Struct({
        linked: Schema.Literal(false),
        refused: described(
          Schema.Literals([
            "link_not_found",
            "link_expired",
            "account_taken",
            "code_not_allowed",
          ]),
          "`link_not_found`: no open link by that id for this install, or its confirm page was already shown. `link_expired`: the person took longer than " +
            `${PLUGIN_LIMITS["accounts.complete"].linkMinutes} minutes; ` +
            "they press Connect again. `account_taken`: another person already linked that identity for the kind. `code_not_allowed`: the link was made by a code for a kind this install receives messages on (`receive: true`); dx takes a code only for a kind that only sends, because the bot can name the dx account only by a display name its owner edits.",
        ),
      }),
    ]),
    limits: PLUGIN_LIMITS["accounts.complete"],
    args: [{ name: "options", as: "fields" }],
    grant: "accounts",
    runtimes: WORKER,
    review: REVIEW.accounts,
    refusals: ["wrong_context", "not_granted", "bad_input", "call_ended"],
  }),

  // ─── Conversations ───
  "conversations.receive": defineOperation({
    shown: true,
    since: 2,
    stability: "experimental",
    summary:
      "A message in an outside conversation, on a kind this install declares with `receive: true`. dx finds the person who linked `from` through this install. With `start` and no Thread bound to the conversation yet, it opens a Thread that person owns; otherwise the message goes into the bound Thread as its sender. dx records the message before it answers and delivers it after, so the same `key` again is `repeated` and posts nothing new. A key names one message for the whole install, and dx keeps it " +
      `${PLUGIN_LIMITS["conversations.receive"].keyDays} days after receiving the message. ` +
      "A message without `start` in a conversation with no Thread is `ignored`, and its key is not recorded.",
    form: "derived",
    input: Struct({
      kind: described(
        Str,
        "A kind this install declares with `receive: true`, such as `slack`.",
      ),
      conversation: textOfAtMost(
        PLUGIN_LIMITS["conversations.receive"].conversationChars,
        "The outside conversation, such as `T1:C9:1733130000.000100` (team, channel, thread).",
      ),
      from: textOfAtMost(
        PLUGIN_LIMITS["conversations.receive"].fromChars,
        "The sender's outside identity, formed exactly as when they linked it: `T1:U42`.",
      ),
      text: textOfAtMost(
        PLUGIN_LIMITS["conversations.receive"].textChars,
        "Markdown.",
      ),
      key: textOfAtMost(
        PLUGIN_LIMITS["conversations.receive"].keyChars,
        "Names this outside message, not the event that carried it, and is unique across everything this install receives, not only within one conversation: include the team and channel, such as `T1:C9:1733130000.000200`. " +
          `dx keeps a key for ${PLUGIN_LIMITS["conversations.receive"].keyDays} days after it received the message; ` +
          "the same key again within them is `repeated`, and after them it is a new message.",
      ),
      start: optional(
        Bool,
        "The message asks for dx, such as an @dx mention. Only a message with `start` opens a Thread.",
      ),
      place: described(
        Schema.Literals(["direct", "channel"]),
        "Where the conversation is: `direct`, a message to the plugin's bot, whose Thread opens shared with no one; `channel`, a conversation several people see, whose Thread a workspace install shares with its workspace for Contribute. Either way, whoever holds Contribute on the Thread, as its owner may share it in dx, writes into it as themselves.",
      ),
      projectId: optional(
        textOfAtMost(PLUGIN_LIMITS["conversations.receive"].projectIdChars),
        "The Project for a new Thread, such as the plugin's setting for the channel: one of the install's workspace, or the sender's own for a personal install. Unset: a Thread with no Project.",
      ),
      projectName: optional(
        textOfAtMost(PLUGIN_LIMITS["conversations.receive"].projectNameChars),
        "A Project the message names for its new Thread, such as `web` from `@dx project=web fix the flaky test`; it wins over `projectId`. dx looks among the Projects the install reaches (as for `projectId`) that the sender may open a Thread in, and for a `direct` message to a workspace's install also among the sender's private Projects, which win a name both have: a name equal to the text, ignoring case, first; otherwise every name that contains it. One match opens the Thread there; none is `project_not_found`, several `project_ambiguous`. Read only by a message that opens a Thread: a message into a bound conversation keeps its Thread's Project.",
      ),
    }),
    output: Schema.Union([
      Struct({
        threadId: Str,
        url: Str,
        created: described(Bool, "This message opened the Thread."),
        repeated: described(
          Bool,
          "dx accepted a message with this key before; nothing new was posted.",
        ),
      }),
      Struct({
        accepted: described(
          Schema.Literal("pending"),
          "dx kept the message for the conversation's Thread, which is still opening and shared with no one yet, so it does not name the Thread. When the Thread opens, the message is posted if its sender may post there (Contribute), and dropped if not: the plugin hears that only once dx reports outcomes of messages.",
        ),
        repeated: described(
          Bool,
          "dx kept a message with this key before; nothing new was kept.",
        ),
      }),
      Struct({
        ignored: described(
          Schema.Literal("not_bound"),
          "No `start` and no Thread bound to the conversation. The key is not recorded, so the same message with `start` still opens one.",
        ),
      }),
      Struct({
        declined: Schema.Literal("sender_not_linked"),
        linkUrl: described(
          Str,
          "Where the sender links their account in dx (Settings → Integrations & MCP); the same for everyone, since dx does not know who they are.",
        ),
      }),
      Struct({
        declined: described(
          Schema.Literal("thread_closed"),
          "The bound Thread is archived or deleted, or the install no longer runs for its owner.",
        ),
        url: Str,
      }),
      Struct({
        declined: described(
          Schema.Literal("sender_not_allowed"),
          "The sender may not post into the bound Thread.",
        ),
      }),
      Struct({
        declined: described(
          Schema.Literal("project_not_reachable"),
          "`projectId` is not a Project of the install's workspace (a workspace install) or the sender's own personal Project (a personal install). Nothing was opened.",
        ),
      }),
      Struct({
        declined: described(
          Schema.Literal("project_not_found"),
          "No Project the install reaches and the sender may open a Thread in is named `projectName`, or has a name containing it. Nothing was opened.",
        ),
        matches: described(Schema.Array(Str), "Always empty."),
      }),
      Struct({
        declined: described(
          Schema.Literal("project_ambiguous"),
          "No Project is named `projectName` exactly, and several have a name containing it. Nothing was opened; the sender names one of `matches`.",
        ),
        matches: described(
          Schema.Array(Str),
          `The names that contain \`projectName\`, in order, at most ${PLUGIN_LIMITS["conversations.receive"].projectMatches} of them.`,
        ),
      }),
    ]),
    args: [{ name: "options", as: "fields" }],
    grant: "conversations",
    runtimes: WORKER,
    review: REVIEW.conversations,
    audit: { action: "conversation.receive", target: "conversation" },
    rates: [
      {
        rate: "conversation-starts",
        max: PLUGIN_LIMITS["conversations.receive"].startsPerHour,
        windowMs: HOUR,
        by: { field: "from" },
        when: (input) => input.start === true,
        // Only a mention that opened a Thread is a start: one in a
        // conversation already bound is a message.
        keep: (output) =>
          (output as { readonly created?: unknown } | undefined)?.created ===
          true,
        refusal: (most) =>
          `One sender starts at most ${most} conversations an hour.`,
      },
      {
        rate: "conversation-messages",
        max: PLUGIN_LIMITS["conversations.receive"].messagesPerMinute,
        windowMs: MINUTE,
        by: { field: "conversation" },
        keep: receivedMessage,
        refusal: (most) =>
          `One conversation takes at most ${most} messages a minute.`,
      },
      {
        rate: "conversation-install",
        max: PLUGIN_LIMITS["conversations.receive"].installPerHour,
        windowMs: HOUR,
        by: "install",
        keep: receivedMessage,
        refusal: (most) =>
          `A plugin receives at most ${most} messages an hour.`,
      },
    ],
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "too_large",
      "limit_reached",
      "rate_limited",
      "unavailable",
      "failed",
      "call_ended",
    ],
    limits: PLUGIN_LIMITS["conversations.receive"],
  }),

  // ─── Identity ───
  "identity.token": defineOperation({
    ...experimental,
    summary:
      "The install's cloud identity: an OIDC token whose subject names the install (`dx:wid:v1:[w:<workspace>:]u:<owner>:i:<install>`), for a cloud that trusts dx's issuer.",
    form: "derived",
    input: Struct({
      audience: Str,
      ttlSeconds: optional(Num, "60 to 3600; 600 by default."),
    }),
    output: Struct({
      token: Str,
      expiresAt: described(
        Num,
        "Epoch seconds, as dx's other identity tokens say it.",
      ),
    }),
    args: [
      { name: "audience", as: "string" },
      { name: "ttlSeconds", as: "number" },
    ],
    grant: "identity",
    runtimes: ["worker", "program"],
    review: REVIEW.identity,
    audit: { action: "identity.token", target: "audience" },
    refusals: [
      "not_granted",
      "wrong_context",
      "bad_input",
      "denied",
      "unavailable",
      "call_ended",
    ],
  }),

  // ─── A program's MCP servers ───
  "mcp.servers": defineOperation({
    ...experimental,
    summary:
      "The MCP servers people added for a program that runs them, with their commands, environment, and secrets.",
    form: "none",
    input: Struct({}),
    output: Struct({ servers: Schema.Array(Json) }),
    args: [],
    runtimes: ["program"],
    review: REVIEW.mcp,
    refusals: ["wrong_context", "bad_input", "not_found"],
  }),
} as const;

export type PluginOperations = typeof PLUGIN_OPERATIONS;
export type PluginOperationName = keyof PluginOperations;
export type PluginOperation = PluginOperations[PluginOperationName];

/** The JSON input an operation takes. */
export type PluginOperationInput<Name extends PluginOperationName> =
  PluginOperations[Name]["input"]["Type"];
/** What an operation returns. */
export type PluginOperationOutput<Name extends PluginOperationName> =
  PluginOperations[Name]["output"]["Type"];

/**
 * The operations a plugin's screen may call (`runtimes` lists `"web"`):
 * only its own plugin's server code and view state, never an operation
 * that acts with the install's grants (wiki/plugin-screens-design.md, "How
 * a screen calls dx"). Whoever can open a screen can call these by hand.
 * Widening this union is a reviewed edit; `objects.call` joined in step 6's
 * PR 4, reaching only an object's methods marked `web: true`.
 */
export type WebOperationName =
  | "exports.call"
  | "views.get"
  | "objects.call"
  /**
   * A person's upload through the install's files route, which dispatches
   * it with the session's person (wiki/plugin-files-design.md, section 3);
   * the screen call route refuses it, since its body is JSON.
   */
  | "files.upload";

/** Each operation whose `runtimes` list `"web"` but whose name is not in `WebOperationName`. */
type WebServedOutsideItsList = {
  readonly [Name in PluginOperationName]: Name extends WebOperationName
    ? never
    : "web" extends PluginOperations[Name]["runtimes"][number]
      ? Name
      : never;
}[PluginOperationName];

/** Compiles only for `never`, and names what it got otherwise. */
type None<Names extends never> = Names;

/**
 * Fails Core's and `@dxcode/plugin-api check`'s type checks, naming the
 * operation ("Type '"threads.post"' does not satisfy the constraint
 * 'never'"), when `"web"` is added to one outside `WebOperationName`.
 * `defineOperation` sees no name, so the check reads the whole table.
 */
export type WebOperationsOnly = None<WebServedOutsideItsList>;

/** The operations one runtime serves. */
export type PluginOperationIn<Runtime extends PluginRuntime> = {
  readonly [Name in PluginOperationName]: Runtime extends PluginOperations[Name]["runtimes"][number]
    ? Name
    : never;
}[PluginOperationName];

/** The operation of a name, or undefined when dx has none. */
export const pluginOperation = (
  name: unknown,
):
  | (PluginOperationSpec & { readonly name: PluginOperationName })
  | undefined =>
  typeof name === "string" && Object.hasOwn(PLUGIN_OPERATIONS, name)
    ? {
        ...PLUGIN_OPERATIONS[name as PluginOperationName],
        name: name as PluginOperationName,
      }
    : undefined;

/** The operations served in one runtime, by name. */
export const pluginOperationsIn = (
  runtime: PluginRuntime,
): ReadonlyArray<PluginOperationName> =>
  (Object.keys(PLUGIN_OPERATIONS) as Array<PluginOperationName>).filter(
    (name) =>
      (
        PLUGIN_OPERATIONS[name].runtimes as ReadonlyArray<PluginRuntime>
      ).includes(runtime),
  );
