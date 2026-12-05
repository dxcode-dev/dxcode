import { getLogger } from "@logtape/logtape";
import { Context, Effect, Layer } from "effect";
import { installRunsForPerson } from "../../settings/plugins/bundles/overlap.js";

/**
 * An install's files (wiki/plugin-files-design.md): R2 at
 * `plugin-files/<installId>/install/<fileId>`, beside the web files'
 * `plugin-web/<installId>/` and never under it, since the web files' hourly
 * sweep deletes every object there that no version names. Each object has a
 * row in `plugin_file`, written before the object and deleted only after it,
 * so the rows find every object; `plugin_file_usage` counts each install's
 * bytes and files so a put never sums its rows. This file is the only one
 * that writes either table or names the prefix.
 */

const logger = getLogger(["dx", "plugins", "files"]);

/** Every object of one install's files starts with this. */
export const pluginFilesPrefix = (installId: string) =>
  `plugin-files/${installId}/`;

/**
 * The object of one file: the install's own (`personId` empty) under
 * `install/`, or one person's under `person/<userId>/`, so a person's area
 * is one prefix to delete when they leave.
 */
export const fileObjectKey = (
  installId: string,
  personId: string,
  fileId: string,
) =>
  personId === ""
    ? `${pluginFilesPrefix(installId)}install/${fileId}`
    : `${personFilesPrefix(installId, personId)}${fileId}`;

/** Every object of one person's area in one install starts with this. */
export const personFilesPrefix = (installId: string, personId: string) =>
  `${pluginFilesPrefix(installId)}person/${personId}/`;

/** The object of one of the install's own files. */
export const installFileKey = (installId: string, fileId: string) =>
  fileObjectKey(installId, "", fileId);

/** dx's id for a file: `pf_` and 32 hex characters, 128 random bits. */
export const newPluginFileId = () =>
  `pf_${[...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;

export const isPluginFileId = (value: unknown): value is string =>
  typeof value === "string" && /^pf_[0-9a-f]{32}$/.test(value);

/** The guards and the stale-write time one put reads. */
export interface FileLimits {
  readonly fileBytes: number;
  readonly installBytes: number;
  readonly perInstall: number;
  /** A write older than this is a Worker that died. */
  readonly writingMs: number;
}

/** One stored file, as its row holds it. */
export interface StoredFile {
  readonly id: string;
  /** Empty for the install's own file, else the person whose area holds it. */
  readonly personId: string;
  readonly key: string;
  readonly name: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
}

interface FileRow {
  readonly id: string;
  /** Empty for the install's own file, else the person whose area holds it. */
  readonly person_id: string;
  readonly key: string;
  readonly name: string;
  readonly media_type: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly state: "writing" | "ready";
  readonly created_at: string;
}

const storedOf = (row: FileRow): StoredFile => ({
  id: row.id,
  personId: row.person_id,
  key: row.key,
  name: row.name,
  mediaType: row.media_type,
  bytes: row.bytes,
  sha256: row.sha256,
  createdAt: row.created_at,
});

const ROW = `id, person_id, key, name, media_type, bytes, sha256, state, created_at`;

/** A row's object. */
const objectOf = (installId: string, row: Pick<FileRow, "id" | "person_id">) =>
  fileObjectKey(installId, row.person_id, row.id);

/**
 * An install is live while its row exists, is a bundle, and is not removed.
 * One turned off is still live: its files are kept, and no put arrives.
 */
const LIVE = `EXISTS (SELECT 1 FROM trusted_plugin
                WHERE id = ?1 AND kind = 'bundle' AND removed_at IS NULL)`;

export type PutAnswer =
  | { readonly stored: StoredFile; readonly repeated: boolean }
  | {
      readonly refused:
        | "file_bytes"
        | "install_bytes"
        | "file_count"
        | "conflict"
        | "busy"
        | "removed"
        | "bad_bytes"
        | "unavailable";
    };

export interface PutInput {
  readonly key: string;
  readonly name: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly body: ReadableStream<Uint8Array> | Uint8Array;
  readonly uploadedBy?: string;
  /** One person's area; the install's own when absent or empty. */
  readonly personId?: string;
}

/** A body of known length, as R2 needs a stream to be. */
const ofLength = (
  body: ReadableStream<Uint8Array> | Uint8Array,
  bytes: number,
): ReadableStream<Uint8Array> | Uint8Array => {
  if (!(body instanceof ReadableStream)) return body;
  const Fixed = (
    globalThis as {
      readonly FixedLengthStream?: new (
        length: number,
      ) => TransformStream<Uint8Array, Uint8Array>;
    }
  ).FixedLengthStream;
  return Fixed === undefined ? body : body.pipeThrough(new Fixed(bytes));
};

const cancel = async (body: ReadableStream<Uint8Array> | Uint8Array) => {
  if (body instanceof ReadableStream) await body.cancel().catch(() => {});
};

/** Deletes one file's row and gives its count back, in one batch. */
const forgetStatements = (db: D1Database, installId: string, id: string) => [
  db
    .prepare(
      `UPDATE plugin_file_usage
          SET bytes = max(0, bytes - (SELECT bytes FROM plugin_file WHERE id = ?2)),
              files = max(0, files - 1)
        WHERE plugin_id = ?1
          AND EXISTS (SELECT 1 FROM plugin_file WHERE id = ?2 AND plugin_id = ?1)`,
    )
    .bind(installId, id),
  db
    .prepare("DELETE FROM plugin_file WHERE id = ?2 AND plugin_id = ?1")
    .bind(installId, id),
];

const forget = (db: D1Database, installId: string, id: string) =>
  db.batch(forgetStatements(db, installId, id));

/**
 * Stores one file of the install under `key` (wiki/plugin-files-design.md,
 * "The tables and a put"). The same key with the same bytes answers the
 * stored file, `repeated`; with other bytes, `conflict`.
 */
export const putFile = async (
  db: D1Database,
  bucket: R2Bucket,
  installId: string,
  input: PutInput,
  limits: FileLimits,
  now = Date.now(),
): Promise<PutAnswer> => {
  if (input.bytes > limits.fileBytes) {
    await cancel(input.body);
    return { refused: "file_bytes" };
  }
  const existing = await db
    .prepare(
      `SELECT ${ROW} FROM plugin_file
        WHERE plugin_id = ?1 AND person_id = ?3 AND key = ?2`,
    )
    .bind(installId, input.key, input.personId ?? "")
    .first<FileRow>();
  if (existing !== null) {
    if (existing.state === "ready") {
      await cancel(input.body);
      return existing.sha256 === input.sha256
        ? { stored: storedOf(existing), repeated: true }
        : { refused: "conflict" };
    }
    if (Date.parse(existing.created_at) > now - limits.writingMs) {
      await cancel(input.body);
      return { refused: "busy" };
    }
    // A write whose Worker died: its object, if any, then its row.
    await bucket.delete(objectOf(installId, existing));
    await forget(db, installId, existing.id);
  }
  const id = newPluginFileId();
  const createdAt = new Date(now).toISOString();
  let reserved: boolean;
  try {
    const results = await db.batch([
      db
        .prepare(
          "INSERT OR IGNORE INTO plugin_file_usage (plugin_id, bytes, files) VALUES (?1, 0, 0)",
        )
        .bind(installId),
      db
        .prepare(
          `UPDATE plugin_file_usage SET bytes = bytes + ?2, files = files + 1
            WHERE plugin_id = ?1 AND bytes + ?2 <= ?3 AND files + 1 <= ?4
              AND ${LIVE}`,
        )
        .bind(installId, input.bytes, limits.installBytes, limits.perInstall),
      db
        .prepare(
          `INSERT INTO plugin_file
             (id, plugin_id, person_id, key, name, media_type, bytes, sha256,
              state, created_at, uploaded_by)
           SELECT ?1, ?2, ?10, ?3, ?4, ?5, ?6, ?7, 'writing', ?8, ?9
            WHERE changes() = 1`,
        )
        .bind(
          id,
          installId,
          input.key,
          input.name,
          input.mediaType,
          input.bytes,
          input.sha256,
          createdAt,
          input.uploadedBy ?? null,
          input.personId ?? "",
        ),
    ]);
    reserved = (results[2]?.meta.changes ?? 0) === 1;
  } catch (error) {
    // Another put of the key reserved it between the read and this batch.
    await cancel(input.body);
    logger.info("A plugin file's key was taken while reserving it.", {
      event: "plugin_file_reserve_raced",
      pluginId: installId,
      error,
    });
    return { refused: "busy" };
  }
  if (!reserved) {
    await cancel(input.body);
    const state = await db
      .prepare(
        `SELECT ${LIVE} AS live,
                (SELECT bytes FROM plugin_file_usage WHERE plugin_id = ?1) AS bytes,
                (SELECT files FROM plugin_file_usage WHERE plugin_id = ?1) AS files`,
      )
      .bind(installId)
      .first<{ live: number; bytes: number | null; files: number | null }>();
    if (state === null || state.live !== 1) return { refused: "removed" };
    return (state.files ?? 0) + 1 > limits.perInstall
      ? { refused: "file_count" }
      : { refused: "install_bytes" };
  }
  const objectKey = fileObjectKey(installId, input.personId ?? "", id);
  try {
    await bucket.put(objectKey, ofLength(input.body, input.bytes), {
      sha256: input.sha256,
      httpMetadata: { contentType: input.mediaType },
    });
  } catch (error) {
    await forget(db, installId, id).catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    const mismatch = /checksum|sha-?256|length|bytes/i.test(message);
    if (!mismatch)
      logger.warn("A plugin file was not stored.", {
        event: "plugin_file_store_failed",
        pluginId: installId,
        error,
      });
    return { refused: mismatch ? "bad_bytes" : "unavailable" };
  }
  const ready = await db
    .prepare(
      `UPDATE plugin_file SET state = 'ready'
        WHERE id = ?2 AND plugin_id = ?1 AND ${LIVE}`,
    )
    .bind(installId, id)
    .run();
  if (ready.meta.changes !== 1) {
    // Removed while it wrote: its purge may have run before the object.
    await bucket.delete(objectKey).catch(() => undefined);
    await forget(db, installId, id).catch(() => undefined);
    return { refused: "removed" };
  }
  return {
    stored: {
      id,
      personId: input.personId ?? "",
      key: input.key,
      name: input.name,
      mediaType: input.mediaType,
      bytes: input.bytes,
      sha256: input.sha256,
      createdAt,
    },
    repeated: false,
  };
};

/** One file, by id or key, in the install's own area or one person's. */
export type FileHandle = (
  | { readonly id: string }
  | { readonly key: string }
) & { readonly personId?: string };

const rowOf = (db: D1Database, installId: string, handle: FileHandle) =>
  "id" in handle
    ? db
        .prepare(
          `SELECT ${ROW} FROM plugin_file
            WHERE plugin_id = ?1 AND person_id = ?3 AND id = ?2 AND state = 'ready'`,
        )
        .bind(installId, handle.id, handle.personId ?? "")
        .first<FileRow>()
    : db
        .prepare(
          `SELECT ${ROW} FROM plugin_file
            WHERE plugin_id = ?1 AND person_id = ?3 AND key = ?2 AND state = 'ready'`,
        )
        .bind(installId, handle.key, handle.personId ?? "")
        .first<FileRow>();

/**
 * One of the install's files with its bytes, or a range of them; undefined
 * when there is none, or its object is gone (a delete that failed half way).
 */
export const getFile = async (
  db: D1Database,
  bucket: R2Bucket,
  installId: string,
  handle: FileHandle,
  range?: { readonly offset: number; readonly length: number },
) => {
  const row = await rowOf(db, installId, handle);
  if (row === null) return undefined;
  const object = await bucket.get(
    objectOf(installId, row),
    range === undefined ? undefined : { range },
  );
  if (object === null) return undefined;
  return { file: storedOf(row), body: (object as R2ObjectBody).body };
};

/**
 * The least key above every key that starts with `prefix`, in code point
 * order, which is SQLite's BINARY order on UTF-8: `a/` gives `a0`.
 * Undefined when there is none (every character is the last code point).
 */
export const prefixEnd = (prefix: string) => {
  const points = Array.from(prefix, (char) => char.codePointAt(0) ?? 0);
  for (let last = points.pop(); last !== undefined; last = points.pop()) {
    // The next code point, skipping the surrogates, which UTF-8 never holds.
    const next = last + 1 === 0xd800 ? 0xe000 : last + 1;
    try {
      return String.fromCodePoint(...points, next);
    } catch {
      // Past the last code point: raise the one before it instead.
    }
  }
  return undefined;
};

/**
 * Up to `take` ready files of the install whose key starts with `prefix`
 * and comes after `cursor`, in key order: a range on the index that
 * `UNIQUE (plugin_id, person_id, key)` creates, so it reads only the rows
 * it answers.
 */
const prefixRows = async (
  db: D1Database,
  installId: string,
  personId: string,
  prefix: string,
  cursor: string | undefined,
  take: number,
) => {
  const end = prefixEnd(prefix);
  // Each bound only when it applies, so SQLite reads a range of the index.
  const bounds = [
    ...(end === undefined ? [] : [{ sql: "key < ?", value: end }]),
    ...(cursor === undefined ? [] : [{ sql: "key > ?", value: cursor }]),
  ];
  return (
    await db
      .prepare(
        `SELECT ${ROW} FROM plugin_file
          WHERE plugin_id = ? AND person_id = ? AND key >= ?
            ${bounds.map(({ sql }) => `AND ${sql}`).join(" ")}
            AND state = 'ready'
          ORDER BY key LIMIT ?`,
      )
      .bind(
        installId,
        personId,
        prefix,
        ...bounds.map(({ value }) => value),
        take,
      )
      .all<FileRow>()
  ).results;
};

/** The install's files in key order, a page at a time, and its usage. */
export const listFiles = async (
  db: D1Database,
  installId: string,
  options: {
    readonly prefix?: string;
    readonly cursor?: string;
    readonly limit?: number;
    /** One person's area; the install's own when absent or empty. */
    readonly personId?: string;
  },
) => {
  const limit = Math.max(1, Math.floor(options.limit ?? 100));
  const prefix = options.prefix ?? "";
  // `prefix` is compared as text, never as a LIKE pattern.
  const rows = await prefixRows(
    db,
    installId,
    options.personId ?? "",
    prefix,
    options.cursor,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const usage = await db
    .prepare("SELECT bytes, files FROM plugin_file_usage WHERE plugin_id = ?1")
    .bind(installId)
    .first<{ bytes: number; files: number }>();
  const last = page.at(-1);
  return {
    files: page.map(storedOf),
    // A row past the page means more follow.
    ...(rows.at(limit) !== undefined && last !== undefined
      ? { cursor: last.key }
      : {}),
    usage: { bytes: usage?.bytes ?? 0, files: usage?.files ?? 0 },
  };
};

/** Deletes one of the install's files; false when there was none. */
export const deleteFile = async (
  db: D1Database,
  bucket: R2Bucket,
  installId: string,
  handle: FileHandle,
) => {
  const row = await rowOf(db, installId, handle);
  if (row === null) return false;
  // The object first: a row stays until its object is gone.
  await bucket.delete(objectOf(installId, row));
  await forget(db, installId, row.id);
  return true;
};

/**
 * Deletes many of the install's files, by ids, keys, or a prefix a page at
 * a time. Each named file is deleted, or the call throws: R2 promises no
 * atomicity across keys, so a failed call may have removed some objects;
 * their rows stay, and the same call again finishes it.
 */
export const deleteFiles = async (
  db: D1Database,
  bucket: R2Bucket,
  installId: string,
  which: (
    | { readonly ids: ReadonlyArray<string> }
    | { readonly keys: ReadonlyArray<string> }
    | {
        readonly prefix: string;
        readonly cursor?: string;
        readonly perCall: number;
      }
  ) & {
    /** One person's area; the install's own when absent or empty. */
    readonly personId?: string;
  },
): Promise<{
  deleted: ReadonlyArray<string>;
  missing: ReadonlyArray<string>;
  cursor?: string;
}> => {
  let rows: ReadonlyArray<FileRow>;
  let missing: ReadonlyArray<string> = [];
  let cursor: string | undefined;
  if ("prefix" in which) {
    const page = await prefixRows(
      db,
      installId,
      which.personId ?? "",
      which.prefix,
      which.cursor,
      Math.max(1, which.perCall) + 1,
    );
    rows = page.slice(0, Math.max(1, which.perCall));
    const last = rows.at(-1);
    if (page.at(rows.length) !== undefined && last !== undefined)
      cursor = last.key;
  } else {
    const named = "ids" in which ? which.ids : which.keys;
    const column = "ids" in which ? "id" : "key";
    rows =
      named.length === 0
        ? []
        : (
            await db
              .prepare(
                `SELECT ${ROW} FROM plugin_file
                  WHERE plugin_id = ?1 AND person_id = ?3 AND state = 'ready'
                    AND ${column} IN (SELECT value FROM json_each(?2))
                  ORDER BY key`,
              )
              .bind(installId, JSON.stringify(named), which.personId ?? "")
              .all<FileRow>()
          ).results;
    const found = new Set(
      rows.map((row) => ("ids" in which ? row.id : row.key)),
    );
    missing = [...new Set(named)].filter((name) => !found.has(name));
  }
  if (rows.length > 0) {
    // One R2 call; when it throws, every row stays for the retry.
    await bucket.delete(rows.map((row) => objectOf(installId, row)));
    await db.batch(
      rows.flatMap((row) => forgetStatements(db, installId, row.id)),
    );
  }
  return {
    deleted: rows.map((row) => row.key),
    missing,
    ...(cursor === undefined ? {} : { cursor }),
  };
};

/**
 * The file a person's browser asks for, when the install runs for them (the
 * check that decides whether its code runs for them) and is a bundle, and
 * the file is the install's own or in that person's own area.
 */
export const servableFile = async (
  db: D1Database,
  input: {
    readonly installId: string;
    readonly fileId: string;
    readonly userId: string;
  },
) => {
  if (!(await installRunsForPerson(db, input.installId, input.userId)))
    return undefined;
  const row = await db
    .prepare(
      `SELECT ${ROW} FROM plugin_file
        WHERE plugin_id = ?1 AND person_id IN ('', ?3) AND id = ?2
          AND state = 'ready'`,
    )
    .bind(input.installId, input.fileId, input.userId)
    .first<FileRow>();
  return row === null
    ? undefined
    : {
        file: storedOf(row),
        personId: row.person_id,
        objectKey: objectOf(input.installId, row),
      };
};

/** Keys one R2 list or delete call takes at most. */
const BATCH = 1_000;

const deletePrefix = async (bucket: R2Bucket, prefix: string) => {
  let deleted = 0;
  for (;;) {
    // Deleted objects leave the listing, so each page starts again.
    const listed = await bucket.list({ prefix, limit: BATCH });
    const keys = listed.objects.map(({ key }) => key);
    if (keys.length > 0) {
      await bucket.delete(keys);
      deleted += keys.length;
    }
    if (!listed.truncated || keys.length === 0) return deleted;
  }
};

/**
 * Deletes the files of removed installs: one install, a deleted workspace's
 * installs, or (for the minute's retry) up to `limit` of any. Objects
 * first, then rows and the counter, so an install whose objects could not
 * all be deleted keeps its rows and is tried again. Never throws; answers
 * how many installs it emptied.
 */
export const purgeRemovedInstallFiles = async (
  db: D1Database,
  bucket: R2Bucket | undefined,
  which:
    | { readonly pluginId: string }
    | { readonly workspaceId: string }
    | { readonly limit: number },
): Promise<number> => {
  if (bucket === undefined) return 0;
  const [filter, bindings, limit] =
    "pluginId" in which
      ? ["AND plugin.id = ?1", [which.pluginId], 1]
      : "workspaceId" in which
        ? [
            "AND plugin.scope = 'workspace' AND plugin.target_id = ?1",
            [which.workspaceId],
            1_000,
          ]
        : ["", [], which.limit];
  let installs: ReadonlyArray<{ id: string }>;
  try {
    installs = (
      await db
        .prepare(
          `SELECT plugin.id AS id FROM trusted_plugin plugin
            WHERE plugin.removed_at IS NOT NULL ${filter}
              AND (EXISTS (SELECT 1 FROM plugin_file file WHERE file.plugin_id = plugin.id)
                OR EXISTS (SELECT 1 FROM plugin_file_usage usage WHERE usage.plugin_id = plugin.id))
            ORDER BY random() LIMIT ${Math.max(1, Math.floor(limit))}`,
        )
        .bind(...bindings)
        .all<{ id: string }>()
    ).results;
  } catch (error) {
    logger.warn("Removed installs' files could not be listed for purging.", {
      event: "plugin_files_purge_failed",
      error,
    });
    return 0;
  }
  let purged = 0;
  for (const { id } of installs) {
    try {
      const deleted = await deletePrefix(bucket, pluginFilesPrefix(id));
      await db.batch([
        db.prepare("DELETE FROM plugin_file WHERE plugin_id = ?1").bind(id),
        db
          .prepare("DELETE FROM plugin_file_usage WHERE plugin_id = ?1")
          .bind(id),
      ]);
      purged += 1;
      logger.info("A removed install's files were deleted.", {
        event: "plugin_files_purged",
        pluginId: id,
        objects: deleted,
      });
    } catch (error) {
      logger.warn("A removed install's files were not deleted.", {
        event: "plugin_files_purge_failed",
        pluginId: id,
        error,
      });
    }
  }
  return purged;
};

/**
 * Deletes the areas of people who no longer belong to the workspace whose
 * install holds them (wiki/plugin-files-design.md, section 6): one person
 * who just left or was removed (`workspaceId` and `userId`), or, for the
 * hourly retry, up to `limit` such areas anywhere. Objects first, then the
 * rows and the counter, so an area whose objects could not all be deleted
 * keeps its rows and is tried again. The install's own files, and a
 * personal install's, are never touched. Never throws; answers how many
 * areas it emptied.
 */
export const purgeDepartedPersonFiles = async (
  db: D1Database,
  bucket: R2Bucket | undefined,
  which:
    | { readonly workspaceId: string; readonly userId: string }
    | { readonly limit: number },
): Promise<number> => {
  if (bucket === undefined) return 0;
  const [filter, bindings, limit] =
    "workspaceId" in which
      ? [
          "AND plugin.target_id = ?1 AND file.person_id = ?2",
          [which.workspaceId, which.userId],
          1_000,
        ]
      : ["", [], which.limit];
  let areas: ReadonlyArray<{ plugin_id: string; person_id: string }>;
  try {
    areas = (
      await db
        .prepare(
          `SELECT DISTINCT file.plugin_id AS plugin_id, file.person_id AS person_id
             FROM plugin_file file
             JOIN trusted_plugin plugin ON plugin.id = file.plugin_id
            WHERE file.person_id <> '' AND plugin.scope = 'workspace' ${filter}
              AND NOT EXISTS (SELECT 1 FROM member
                               WHERE member.organizationId = plugin.target_id
                                 AND member.userId = file.person_id)
            LIMIT ${Math.max(1, Math.floor(limit))}`,
        )
        .bind(...bindings)
        .all<{ plugin_id: string; person_id: string }>()
    ).results;
  } catch (error) {
    logger.warn("Departed people's files could not be listed.", {
      event: "plugin_person_files_purge_failed",
      error,
    });
    return 0;
  }
  let purged = 0;
  for (const area of areas) {
    try {
      const deleted = await deletePrefix(
        bucket,
        personFilesPrefix(area.plugin_id, area.person_id),
      );
      await db.batch([
        db
          .prepare(
            `UPDATE plugin_file_usage
                SET bytes = max(0, bytes - (SELECT COALESCE(SUM(bytes), 0) FROM plugin_file
                                             WHERE plugin_id = ?1 AND person_id = ?2)),
                    files = max(0, files - (SELECT COUNT(*) FROM plugin_file
                                             WHERE plugin_id = ?1 AND person_id = ?2))
              WHERE plugin_id = ?1`,
          )
          .bind(area.plugin_id, area.person_id),
        db
          .prepare(
            "DELETE FROM plugin_file WHERE plugin_id = ?1 AND person_id = ?2",
          )
          .bind(area.plugin_id, area.person_id),
      ]);
      purged += 1;
      logger.info("A departed person's files were deleted.", {
        event: "plugin_person_files_purged",
        pluginId: area.plugin_id,
        objects: deleted,
      });
    } catch (error) {
      logger.warn("A departed person's files were not deleted.", {
        event: "plugin_person_files_purge_failed",
        pluginId: area.plugin_id,
        error,
      });
    }
  }
  return purged;
};

/**
 * The store's hourly pass: deletes writes older than `writingMs` (a Worker
 * that died) with their objects, and sets up to `limit` installs' counters
 * from their rows, so a counter left wrong is right within the hour. Never
 * throws.
 */
export const hourlyFilesPass = async (
  db: D1Database,
  bucket: R2Bucket | undefined,
  options: {
    readonly limit: number;
    readonly writingMs: number;
    readonly now?: number;
  },
) => {
  const now = options.now ?? Date.now();
  const limit = Math.max(1, Math.floor(options.limit));
  let staleDeleted = 0;
  let countersRepaired = 0;
  try {
    if (bucket !== undefined) {
      const stale = (
        await db
          .prepare(
            `SELECT id, plugin_id, person_id FROM plugin_file
              WHERE state = 'writing' AND created_at < ?1
              ORDER BY created_at LIMIT ?2`,
          )
          .bind(new Date(now - options.writingMs).toISOString(), limit)
          .all<{ id: string; plugin_id: string; person_id: string }>()
      ).results;
      for (const row of stale) {
        await bucket.delete(objectOf(row.plugin_id, row));
        await forget(db, row.plugin_id, row.id);
        staleDeleted += 1;
      }
    }
    const repaired = await db
      .prepare(
        `UPDATE plugin_file_usage
            SET bytes = (SELECT COALESCE(SUM(bytes), 0) FROM plugin_file
                          WHERE plugin_file.plugin_id = plugin_file_usage.plugin_id),
                files = (SELECT COUNT(*) FROM plugin_file
                          WHERE plugin_file.plugin_id = plugin_file_usage.plugin_id)
          WHERE plugin_id IN (SELECT plugin_id FROM plugin_file_usage
                               ORDER BY random() LIMIT ?1)`,
      )
      .bind(limit)
      .run();
    countersRepaired = repaired.meta.changes ?? 0;
  } catch (error) {
    logger.warn("The plugin files' hourly pass stopped.", {
      event: "plugin_files_pass_failed",
      error,
    });
  }
  return { staleDeleted, countersRepaired };
};

/**
 * The files part of removing an install, for the install service: deletes
 * the install's objects, then its rows and counter. Never fails; the
 * minute's retry (`purgeRemovedInstallFiles` with `limit`) finishes what
 * this could not.
 */
export class PluginFileStore extends Context.Service<
  PluginFileStore,
  { readonly purge: (installId: string) => Effect.Effect<void> }
>()("@dx/core/plugins/files/PluginFileStore") {
  static readonly r2 = (db: D1Database, bucket: R2Bucket | undefined) =>
    Layer.succeed(
      PluginFileStore,
      PluginFileStore.of({
        purge: (installId) =>
          Effect.promise(() =>
            purgeRemovedInstallFiles(db, bucket, { pluginId: installId }),
          ).pipe(Effect.asVoid),
      }),
    );
}
