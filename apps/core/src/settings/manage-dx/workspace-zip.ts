import { MAX_THREAD_STORAGE_FILE_BYTES } from "@dx/api";
import { ThreadId } from "@dx/domain";
import { Schema } from "effect";
import type { DxdStorageExportResult } from "../../execution/dxd/protocol.js";
import {
  deleteThreadStorageFile,
  findThreadStorageFile,
  putThreadStorageFile,
} from "../../thread-storage/store.js";
import type { ThreadToolsContext } from "../../threads/agent-tools.js";
import {
  DaemonUnavailable,
  StorageTransferOutdated,
  transferThreadStorage,
} from "../../threads/daemon-client.js";

/**
 * Moves a plugin's ZIP between the Thread's workspace and the Worker, the
 * way the thread file tools move files: dxd uploads the workspace file to
 * Thread storage (R2) and Core reads it there, or Core stores the bytes and
 * dxd writes them into the workspace. The staged copy is deleted either way.
 */

type Bindings = ThreadToolsContext["bindings"];

const workspaceFailure = (cause: unknown) =>
  cause instanceof StorageTransferOutdated
    ? new Error(
        "This workspace is still updating its daemon. Try again in a minute.",
      )
    : cause instanceof DaemonUnavailable
      ? new Error("This workspace did not answer. Try again in a minute.")
      : cause;

/** The bytes of one file in this Thread's workspace. */
export const readWorkspaceFile = async (
  bindings: Bindings,
  db: D1Database,
  threadId: string,
  path: string,
): Promise<Uint8Array> => {
  const thread = Schema.decodeUnknownSync(ThreadId)(threadId);
  let result: DxdStorageExportResult;
  try {
    result = await transferThreadStorage(bindings, thread, {
      operation: "storage.export",
      files: [{ path }],
      maxBytes: MAX_THREAD_STORAGE_FILE_BYTES,
    });
  } catch (cause) {
    throw workspaceFailure(cause);
  }
  const file = result.kind === "exported" ? result.files[0] : undefined;
  if (file === undefined) throw new Error(`Could not read ${path}.`);
  if (file.kind === "empty") return new Uint8Array();
  if (file.kind !== "stored")
    throw new Error(
      `Could not read ${path}: ${file.reason}${file.message === undefined ? "" : `, ${file.message}`}.`,
    );
  const row = await findThreadStorageFile(db, file.id);
  if (row === null || row.thread_id !== threadId)
    throw new Error(`Could not read ${path}.`);
  try {
    const object = await bindings.DX_STORAGE?.get(row.object_key);
    if (object === null || object === undefined)
      throw new Error(`Could not read ${path}.`);
    return new Uint8Array(await object.arrayBuffer());
  } finally {
    await deleteThreadStorageFile(bindings, row).catch(() => undefined);
  }
};

/** Writes bytes to a path in this Thread's workspace, replacing a file there. */
export const writeWorkspaceFile = async (
  bindings: Bindings,
  db: D1Database,
  threadId: string,
  path: string,
  bytes: Uint8Array,
): Promise<{ readonly path: string; readonly size: number }> => {
  const thread = Schema.decodeUnknownSync(ThreadId)(threadId);
  const id = await putThreadStorageFile(bindings, {
    threadId,
    name: path.split("/").at(-1) || "plugin.zip",
    mimeType: "application/zip",
    bytes,
  });
  try {
    const result = await transferThreadStorage(bindings, thread, {
      operation: "storage.import",
      files: [{ path, source: { kind: "stored", id } }],
      overwrite: true,
      createParents: true,
    }).catch((cause: unknown) => {
      throw workspaceFailure(cause);
    });
    const written = result.kind === "imported" ? result.files[0] : undefined;
    if (written === undefined || written.kind === "skipped")
      throw new Error(
        `Could not write ${path}${written?.message === undefined ? "" : `: ${written.message}`}.`,
      );
    return { path: written.path, size: written.size };
  } finally {
    const row = await findThreadStorageFile(db, id);
    if (row !== null)
      await deleteThreadStorageFile(bindings, row).catch(() => undefined);
  }
};
