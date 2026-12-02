import { type ThreadStorageFile, threadStoragePath } from "@dx/api";
import type { AttachmentTransfer } from "../attachments/transfer.js";
import type { Bindings } from "../http/types.js";
import {
  mayReadOrbContents,
  type ThreadAccess,
} from "../thread-sharing/access.js";

/**
 * One file in a Thread's storage: its D1 row and R2 object. The row is the
 * index other features read (the transcript, other Threads); the object holds
 * the bytes, under the Thread's own prefix.
 */
export interface ThreadStorageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly object_key: string;
  readonly upload_id: string | null;
  readonly name: string;
  readonly mime_type: string;
  readonly size: number;
  readonly state: "uploading" | "ready";
  readonly created_at: number;
  /** A temporary file's end; null for a file that lasts with its Thread. */
  readonly expires_at: number | null;
}

export const newThreadStorageFileId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `tsf_${[...bytes].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
};

export const isThreadStorageFileId = (
  value: string | undefined | null,
): value is string =>
  typeof value === "string" && /^tsf_[0-9a-f]{32}$/.test(value);

export const threadStorageObjectKey = (threadId: string, id: string) =>
  `thread-storage/${threadId}/${id}`;

export const threadStorageFileData = (
  row: ThreadStorageRow,
  origin: string,
): ThreadStorageFile => ({
  id: row.id,
  threadId: row.thread_id,
  name: row.name,
  mimeType: row.mime_type,
  size: row.size,
  url: `${origin}${threadStoragePath(row.thread_id, row.id, row.name)}`,
  createdAt: row.created_at,
  ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
});

/** A finished file that has not expired: the only kind anyone reads. */
export const isReadableThreadStorageFile = (
  row: ThreadStorageRow,
  now: number,
) => row.state === "ready" && (row.expires_at === null || row.expires_at > now);

/**
 * Work a read-only Orb restart rescued (`restoreUnsavedWork` names it): a
 * copy of the Orb's uncommitted files, which can hold an untracked `.env`.
 */
const RESCUED_WORK_NAME = /^dx-recovered-[0-9T-]+\.tar\.gz$/;

/**
 * Whether a reader with this access to the file's Thread may open it. The
 * rescued work is Orb contents, so a View-only member may not; every other
 * file is what the agent shared. The browser route and another Thread's
 * dxd both ask here.
 */
export const mayReadStoredFile = (
  row: Pick<ThreadStorageRow, "name">,
  access: ThreadAccess,
) => !RESCUED_WORK_NAME.test(row.name) || mayReadOrbContents(access);

export const findThreadStorageFile = (db: D1Database, id: string) =>
  db
    .prepare("SELECT * FROM thread_storage_files WHERE id = ?")
    .bind(id)
    .first<ThreadStorageRow>();

/** Uploads a Thread started and did not finish within this are deleted. */
export const UNFINISHED_UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Delete a Thread's uploads that never finished: dxd stopped, the Orb went
 * away mid-transfer, or a part failed. Runs whenever the Thread starts
 * another upload, so nothing depends on a scheduled job.
 */
export const purgeUnfinishedUploads = async (
  db: D1Database,
  transfer: AttachmentTransfer,
  threadId: string,
  now: number,
) => {
  const { results } = await db
    .prepare(
      `SELECT * FROM thread_storage_files
        WHERE thread_id = ? AND state = 'uploading' AND created_at < ?
        LIMIT 20`,
    )
    .bind(threadId, now - UNFINISHED_UPLOAD_RETENTION_MS)
    .all<ThreadStorageRow>();
  for (const row of results) {
    await db
      .prepare(
        "DELETE FROM thread_storage_files WHERE id = ? AND state = 'uploading'",
      )
      .bind(row.id)
      .run();
    if (row.upload_id !== null)
      await transfer
        .abort(row.object_key, row.upload_id)
        .catch(() => undefined);
  }
  return results.length;
};

/**
 * Keep bytes Core holds as a file in the Thread's storage for as long as
 * the Thread lasts, such as work dx copied out of a broken Orb.
 */
export const putThreadStorageFile = async (
  bindings: Pick<Bindings, "DB" | "DX_STORAGE">,
  input: {
    readonly threadId: string;
    readonly name: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
  },
) => {
  if (bindings.DB === undefined || bindings.DX_STORAGE === undefined)
    throw new Error("Thread storage is not configured.");
  const id = newThreadStorageFileId();
  const key = threadStorageObjectKey(input.threadId, id);
  await bindings.DX_STORAGE.put(key, input.bytes, {
    httpMetadata: { contentType: input.mimeType },
  });
  await bindings.DB.prepare(
    `INSERT INTO thread_storage_files
       (id, thread_id, object_key, upload_id, name, mime_type, size,
        state, created_at, expires_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, 'ready', ?, NULL)`,
  )
    .bind(
      id,
      input.threadId,
      key,
      input.name,
      input.mimeType,
      input.bytes.byteLength,
      Date.now(),
    )
    .run();
  return id;
};

/**
 * Delete one file Core read from D1: its bytes first, so a retry still
 * finds the row. The row must still belong to the same Thread.
 */
export const deleteThreadStorageFile = async (
  bindings: Pick<Bindings, "DB" | "DX_STORAGE">,
  row: Pick<ThreadStorageRow, "id" | "thread_id" | "object_key">,
) => {
  await bindings.DX_STORAGE?.delete(row.object_key);
  await bindings.DB?.prepare(
    "DELETE FROM thread_storage_files WHERE id = ? AND thread_id = ?",
  )
    .bind(row.id, row.thread_id)
    .run();
};

/**
 * The scheduled sweep across every Thread: temporary files past their
 * expiry, and uploads left unfinished for a day by a Thread that never
 * started another. Returns how many files it deleted.
 */
export const sweepThreadStorage = async (
  bindings: Pick<Bindings, "DB" | "DX_STORAGE">,
  transfer: AttachmentTransfer | undefined,
  now: number,
  limit = 200,
) => {
  const db = bindings.DB;
  if (db === undefined) return 0;
  // Two queries, each served by its own partial index (0100 and 0101).
  const { results: expired } = await db
    .prepare(
      `SELECT * FROM thread_storage_files
        WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ?`,
    )
    .bind(now, limit)
    .all<ThreadStorageRow>();
  const { results: abandoned } = await db
    .prepare(
      `SELECT * FROM thread_storage_files
        WHERE state = 'uploading' AND created_at < ? LIMIT ?`,
    )
    .bind(now - UNFINISHED_UPLOAD_RETENTION_MS, limit)
    .all<ThreadStorageRow>();
  const results = [
    ...expired,
    ...abandoned.filter(({ id }) => !expired.some((row) => row.id === id)),
  ];
  for (const row of results) {
    if (row.state === "uploading" && row.upload_id !== null)
      await transfer
        ?.abort(row.object_key, row.upload_id)
        .catch(() => undefined);
    await deleteThreadStorageFile(bindings, row);
  }
  return results.length;
};

const DELETE_PAGE = 1_000;

/**
 * Remove everything a deleted Thread stored: the bytes under its prefix
 * first, so a retry after a failure still finds the rows, then the rows.
 * Unfinished multipart uploads hold no object; R2 expires them.
 */
export const deleteThreadStorage = async (
  bindings: Pick<Bindings, "DB" | "DX_STORAGE">,
  threadId: string,
) => {
  const bucket = bindings.DX_STORAGE;
  if (bucket !== undefined)
    for (;;) {
      const page = await bucket.list({
        prefix: `thread-storage/${threadId}/`,
        limit: DELETE_PAGE,
      });
      if (page.objects.length > 0)
        await bucket.delete(page.objects.map(({ key }) => key));
      if (!page.truncated) break;
    }
  if (bindings.DB !== undefined)
    await deleteThreadStorageRows(bindings.DB, threadId).run();
};

/**
 * The statement that deletes every file row of one Thread, for a caller
 * that deletes the bytes itself and keeps the rows in its own D1 batch.
 */
export const deleteThreadStorageRows = (db: D1Database, threadId: string) =>
  db
    .prepare("DELETE FROM thread_storage_files WHERE thread_id = ?")
    .bind(threadId);
