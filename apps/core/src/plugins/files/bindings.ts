import { pluginFilePath } from "@dx/api";
import {
  type LimitRefusal,
  limitRefusal,
  PLUGIN_FILE_MEDIA_TYPE,
  PLUGIN_LIMITS,
} from "@dxcode/plugin-api/limits";
import type { Bindings } from "../../http/types.js";
import { installRunsForPerson } from "../../settings/plugins/bundles/overlap.js";
import { guard, guardHint } from "../guards.js";
import { audited } from "../worker-host/audited.js";
import { actingPerson, type OperationCall } from "../worker-host/operations.js";
import { PluginRefused, refused } from "../worker-host/refusal.js";
import { type FileForm, fileFormOf, tooLargeOf } from "./form.js";
import {
  deleteFile,
  deleteFiles,
  type FileHandle,
  getFile,
  listFiles,
  type PutAnswer,
  putFile,
  type StoredFile,
} from "./store.js";

/**
 * The operation table's `files.*` for Core's dispatcher
 * (wiki/plugin-files-design.md): what each refuses, in which form bytes
 * cross where the call runs, and the store calls. Only the install's own
 * folder, `scope: "install"`, in this version.
 */

type FileBindings = Pick<
  Bindings,
  "DX_STORAGE" | "DX_PLUGIN_GUARDS" | "DX_PLATFORM"
>;

const bucketOf = (call: OperationCall) => {
  const bucket = (call.bindings as FileBindings).DX_STORAGE;
  if (bucket === undefined)
    throw refused(
      "unavailable",
      "This dx deployment has no file storage, so plugins cannot store files here.",
    );
  return bucket;
};

/** The install whose folder the call reaches: never a draft's or a repository's. */
const installOf = (call: OperationCall) => {
  if (call.install.draft !== undefined || call.install.scope === "repository")
    throw refused(
      "wrong_context",
      "A draft or a repository's plugin has no files; install it to store files.",
    );
  return call.install.pluginId;
};

/** Whether the call's install runs for its acting person, asked once a call. */
const runsForPerson = new WeakMap<OperationCall, Promise<boolean>>();

/**
 * The area a call reaches (wiki/plugin-files-design.md, section 6): the
 * install's own (`""`), or with `scope: "person"` the area of the person
 * who asked for the call themselves (`actingPerson`), never one a plugin
 * names, and only in an install that runs for them
 * (`installRunsForPerson`, as the files route asks). A call no person made
 * (a schedule, a timer, a webhook, an event, a program) and any call from
 * an object is refused. Example: Ben asks alone in Priya's shared Thread;
 * Priya's personal app answers `wrong_context` rather than keep a file of
 * Ben's he could never open and his leaving would never delete.
 */
const areaOf = async (call: OperationCall, scope: unknown): Promise<string> => {
  if (scope === undefined || scope === "install") return "";
  if (scope !== "person")
    throw refused(
      "bad_input",
      'scope is "install" or "person"; a Thread\'s files come later.',
    );
  const person =
    call.runtime === "object" ? undefined : actingPerson(call.actor);
  if (person === undefined)
    throw refused(
      "wrong_context",
      "A file of one person needs a call that person made: their own message to the agent, a button they pressed, or their upload.",
    );
  let runs = runsForPerson.get(call);
  if (runs === undefined) {
    runs = installRunsForPerson(call.db, installOf(call), person);
    runsForPerson.set(call, runs);
  }
  if (!(await runs))
    throw refused(
      "wrong_context",
      "A person's files are kept only in an app that runs for them: their own install or their workspace's. This install is neither for the person who asked.",
    );
  return person;
};

/** A file as the plugin reads it. */
export const pluginFileOf = (installId: string, file: StoredFile) => ({
  id: file.id,
  key: file.key,
  name: file.name,
  mediaType: file.mediaType,
  bytes: file.bytes,
  sha256: file.sha256,
  scope: file.personId === "" ? ("install" as const) : ("person" as const),
  createdAt: file.createdAt,
  url: pluginFilePath(installId, file.id),
});

const limitsOf = (bindings: FileBindings) => ({
  fileBytes: guard(bindings, "files.fileBytes"),
  installBytes: guard(bindings, "files.installBytes"),
  perInstall: guard(bindings, "files.perInstall"),
  writingMs: PLUGIN_LIMITS["files.put"].writingMinutes * 60_000,
});

/** The refusal of a put the store did not take. */
const putRefusal = (
  bindings: FileBindings,
  key: string,
  answer: Exclude<PutAnswer, { readonly stored: StoredFile }>,
  form: FileForm & { readonly refusal: LimitRefusal },
): PluginRefused => {
  switch (answer.refused) {
    case "file_bytes":
      return refused(form.refusal);
    case "install_bytes":
      return refused(
        limitRefusal(
          "limit_reached",
          guard(bindings, "files.installBytes"),
          (most) =>
            `This plugin's files hold at most ${most} bytes ${guardHint("files.installBytes")}`,
        ),
      );
    case "file_count":
      return refused(
        limitRefusal(
          "limit_reached",
          guard(bindings, "files.perInstall"),
          (most) =>
            `This plugin holds at most ${most} files ${guardHint("files.perInstall")}`,
        ),
      );
    case "conflict":
      return refused(
        "conflict",
        `${key} already holds other bytes. Delete it first, or use another key.`,
      );
    case "busy":
      return refused(
        "busy",
        `Another put of ${key} is still storing its bytes. Try again in a minute.`,
      );
    case "removed":
      return refused("unavailable", "This plugin was removed.");
    case "bad_bytes":
      return refused("bad_input", "The bytes did not match their sha256.");
    case "unavailable":
      return refused("unavailable", "dx could not store the file. Try again.");
  }
};

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const fromBase64 = (text: string) => {
  try {
    return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  } catch {
    throw refused("bad_input", "contentBase64 is not base64.");
  }
};

const toBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

interface Entry {
  readonly key?: unknown;
  readonly name?: unknown;
  readonly mediaType?: unknown;
  readonly content?: unknown;
  readonly contentBase64?: unknown;
  readonly bytes?: unknown;
  readonly sha256?: unknown;
  readonly scope?: unknown;
}

/** An entry's length before its bytes are read, for the call's ceiling. */
const lengthOf = (entry: Entry) =>
  typeof entry.contentBase64 === "string"
    ? Math.floor((entry.contentBase64.replace(/=+$/, "").length * 3) / 4)
    : typeof entry.bytes === "number"
      ? entry.bytes
      : 0;

/** An entry's bytes and sha256, in the form its call takes. */
const bodyOf = async (
  entry: Entry,
  form: FileForm & { readonly refusal: LimitRefusal },
) => {
  if (typeof entry.contentBase64 === "string") {
    if (lengthOf(entry) > PLUGIN_LIMITS["files.put"].inlineBytes)
      throw refused(
        tooLargeOf(
          "inline",
          PLUGIN_LIMITS["files.put"].inlineBytes,
          false,
          false,
        ),
      );
    const bytes = fromBase64(entry.contentBase64);
    const sha256 = hex(await crypto.subtle.digest("SHA-256", bytes));
    if (typeof entry.sha256 === "string" && entry.sha256 !== sha256)
      throw refused("bad_input", "The bytes did not match their sha256.");
    if (bytes.byteLength > form.callBytes) throw refused(form.refusal);
    return { body: bytes, bytes: bytes.byteLength, sha256 };
  }
  if (form.form === "inline")
    throw refused(
      "bad_input",
      "Send the bytes as contentBase64 here: this call cannot carry a stream.",
    );
  if (!(entry.content instanceof ReadableStream))
    throw refused(
      "bad_input",
      "Send the bytes as content, a ReadableStream, with bytes and sha256.",
    );
  if (
    typeof entry.bytes !== "number" ||
    !Number.isSafeInteger(entry.bytes) ||
    entry.bytes < 0 ||
    typeof entry.sha256 !== "string"
  )
    throw refused(
      "bad_input",
      "A stream's put takes bytes, its length, and sha256, its SHA-256 in hex.",
    );
  if (entry.bytes > form.callBytes) {
    await entry.content.cancel().catch(() => {});
    throw refused(form.refusal);
  }
  return {
    body: entry.content as ReadableStream<Uint8Array>,
    bytes: entry.bytes,
    sha256: entry.sha256,
  };
};

/** Puts of one `files.putMany` call in flight at once: not a plugin limit. */
const PUT_CONCURRENCY = 8;

/** One put, as `files.put`, each entry of `files.putMany`, and an upload run it. */
const putEntry = async (
  call: OperationCall,
  entry: Entry,
  form: FileForm & { readonly refusal: LimitRefusal },
  uploadedBy?: string,
) => {
  const installId = installOf(call);
  const personId = await areaOf(call, entry.scope);
  const key = String(entry.key);
  if (uploadedBy === undefined && key.startsWith("upload/"))
    throw refused(
      "bad_input",
      "Keys that start with upload/ belong to people's uploads; use another key.",
    );
  if (uploadedBy !== undefined && !key.startsWith("upload/"))
    throw refused("bad_input", "An upload's key starts with upload/.");
  const mediaType = String(entry.mediaType);
  if (!PLUGIN_FILE_MEDIA_TYPE.test(mediaType))
    throw refused(
      "bad_input",
      "mediaType is type/subtype in lowercase with no parameters, such as text/csv.",
    );
  const bucket = bucketOf(call);
  const { body, bytes, sha256 } = await bodyOf(entry, form);
  const bindings = call.bindings as FileBindings;
  const answer = await putFile(
    call.db,
    bucket,
    installId,
    {
      key,
      name: String(entry.name),
      mediaType,
      bytes,
      sha256,
      body,
      ...(uploadedBy === undefined ? {} : { uploadedBy }),
      personId,
    },
    limitsOf(bindings),
  );
  if ("refused" in answer) throw putRefusal(bindings, key, answer, form);
  return {
    file: pluginFileOf(installId, answer.stored),
    repeated: answer.repeated,
  };
};

const handleOf = (input: {
  readonly id?: unknown;
  readonly key?: unknown;
}): FileHandle => {
  if ((input.id === undefined) === (input.key === undefined))
    throw refused("bad_input", "Name the file by id or by key, one of them.");
  return input.id !== undefined
    ? { id: String(input.id) }
    : { key: String(input.key) };
};

/** A put's audit detail: the file's id and size; never its name or bytes. */
const auditedPut = (answer: Awaited<ReturnType<typeof putEntry>>) =>
  audited(answer, {
    detail: {
      fileId: answer.file.id,
      bytes: answer.file.bytes,
      repeated: answer.repeated,
    },
  });

/** The bindings `BINDINGS` takes for `files.*`. */
export const filesBindings = {
  "files.put": async (call: OperationCall, input: Entry) =>
    auditedPut(
      await putEntry(call, input, fileFormOf(call.bindings, call.runtime)),
    ),
  "files.upload": (
    call: OperationCall,
    input: Entry & { readonly uploadedBy?: unknown },
  ) => {
    // The route sets the person from the session; nobody else sends it.
    if (input.uploadedBy !== call.actor.ownerUserId)
      throw refused("bad_input", "An upload is made by the person signed in.");
    return putEntry(
      call,
      input,
      fileFormOf(call.bindings, call.runtime),
      call.actor.ownerUserId,
    ).then(auditedPut);
  },
  "files.get": async (
    call: OperationCall,
    input: {
      readonly id?: unknown;
      readonly key?: unknown;
      readonly scope?: unknown;
    },
  ) => {
    const installId = installOf(call);
    const handle = {
      ...handleOf(input),
      personId: await areaOf(call, input.scope),
    };
    const form = fileFormOf(call.bindings, call.runtime);
    const found = await getFile(call.db, bucketOf(call), installId, handle);
    if (found === undefined)
      throw refused("not_found", "The install has no such file.");
    const file = pluginFileOf(installId, found.file);
    if (found.file.bytes > form.callBytes) {
      await found.body.cancel().catch(() => {});
      throw refused(form.refusal);
    }
    if (form.form === "stream") return { file, content: found.body };
    const bytes = new Uint8Array(await new Response(found.body).arrayBuffer());
    return { file, contentBase64: toBase64(bytes) };
  },
  "files.list": async (
    call: OperationCall,
    input: {
      readonly prefix?: unknown;
      readonly cursor?: unknown;
      readonly limit?: unknown;
      readonly scope?: unknown;
    },
  ) => {
    const installId = installOf(call);
    const personId = await areaOf(call, input.scope);
    const most = PLUGIN_LIMITS["files.list"].files;
    const limit =
      input.limit === undefined
        ? PLUGIN_LIMITS["files.list"].defaultFiles
        : input.limit;
    if (
      typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > most
    )
      throw refused(
        "bad_input",
        `A page holds 1 to ${most.toLocaleString("en-US")} files.`,
      );
    const page = await listFiles(call.db, installId, {
      limit,
      personId,
      ...(input.prefix === undefined ? {} : { prefix: String(input.prefix) }),
      ...(input.cursor === undefined ? {} : { cursor: String(input.cursor) }),
    });
    return {
      files: page.files.map((file) => pluginFileOf(installId, file)),
      ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      usage: page.usage,
    };
  },
  "files.delete": async (
    call: OperationCall,
    input: {
      readonly id?: unknown;
      readonly key?: unknown;
      readonly scope?: unknown;
    },
  ) => {
    const installId = installOf(call);
    const handle = {
      ...handleOf(input),
      personId: await areaOf(call, input.scope),
    };
    try {
      const deleted = await deleteFile(
        call.db,
        bucketOf(call),
        installId,
        handle,
      );
      return audited({ deleted }, { detail: { deleted } });
    } catch (error) {
      if (error instanceof PluginRefused) throw error;
      throw refused("unavailable", "dx could not delete the file. Try again.");
    }
  },
  "files.putMany": async (
    call: OperationCall,
    input: { readonly files?: ReadonlyArray<Entry> },
  ) => {
    const entries = input.files ?? [];
    if (entries.length === 0)
      throw refused("bad_input", "files.putMany takes at least one file.");
    const keys = entries.map((entry) => String(entry.key));
    if (new Set(keys).size !== keys.length)
      throw refused(
        "bad_input",
        "Each entry of files.putMany has its own key.",
      );
    const form = fileFormOf(call.bindings, call.runtime);
    const total = entries.reduce((sum, entry) => sum + lengthOf(entry), 0);
    if (total > form.callBytes)
      throw refused(
        limitRefusal(
          "too_large",
          form.callBytes,
          (most) =>
            `The files of one files.putMany call are at most ${most} bytes together. ${form.tooLarge}`,
        ),
      );
    const results: Array<unknown> = new Array(entries.length);
    // A few at a time, as an install's web files are written.
    const groups = Array.from(
      { length: Math.ceil(entries.length / PUT_CONCURRENCY) },
      (_, group) =>
        entries
          .slice(group * PUT_CONCURRENCY, (group + 1) * PUT_CONCURRENCY)
          .map((entry, offset) => ({
            entry,
            index: group * PUT_CONCURRENCY + offset,
          })),
    );
    for (const group of groups)
      await Promise.all(
        group.map(async ({ entry, index }) => {
          const key = keys[index] ?? "";
          try {
            // Each entry spends one of the install's stored files this hour.
            const spent = await call.admitRates?.();
            if (spent !== undefined) throw refused("rate_limited", spent);
            results[index] = { key, ...(await putEntry(call, entry, form)) };
          } catch (error) {
            if (!(error instanceof PluginRefused)) throw error;
            results[index] = {
              key,
              refused: { code: error.code, message: error.message },
            };
          }
        }),
      );
    const outcomes = results as ReadonlyArray<{
      readonly repeated?: boolean;
      readonly refused?: unknown;
    }>;
    return audited(
      { results },
      {
        detail: {
          stored: outcomes.filter((result) => result.repeated === false).length,
          repeated: outcomes.filter((result) => result.repeated === true)
            .length,
          refused: outcomes.filter((result) => result.refused !== undefined)
            .length,
        },
      },
    );
  },
  "files.deleteMany": async (
    call: OperationCall,
    input: {
      readonly ids?: ReadonlyArray<unknown>;
      readonly keys?: ReadonlyArray<unknown>;
      readonly prefix?: unknown;
      readonly cursor?: unknown;
      readonly scope?: unknown;
    },
  ) => {
    const installId = installOf(call);
    const personId = await areaOf(call, input.scope);
    const named = [input.ids, input.keys, input.prefix].filter(
      (value) => value !== undefined,
    );
    if (named.length !== 1)
      throw refused(
        "bad_input",
        "Name the files by ids, keys, or prefix: one of them.",
      );
    if (input.cursor !== undefined && input.prefix === undefined)
      throw refused("bad_input", "A cursor goes with prefix.");
    const bucket = bucketOf(call);
    try {
      const answer = await deleteFiles(
        call.db,
        bucket,
        installId,
        input.ids !== undefined
          ? { ids: input.ids.map(String), personId }
          : input.keys !== undefined
            ? { keys: input.keys.map(String), personId }
            : {
                prefix: String(input.prefix),
                perCall: PLUGIN_LIMITS["files.deleteMany"].perCall,
                personId,
                ...(input.cursor === undefined
                  ? {}
                  : { cursor: String(input.cursor) }),
              },
      );
      return audited(answer, {
        detail: {
          deleted: answer.deleted.length,
          missing: answer.missing.length,
        },
      });
    } catch (error) {
      if (error instanceof PluginRefused) throw error;
      throw refused(
        "unavailable",
        "dx could not delete every file; some may be gone. The same call again finishes it.",
      );
    }
  },
};
