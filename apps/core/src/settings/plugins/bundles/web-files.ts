import type { PluginWebFileEntry } from "@dx/domain";
import { getLogger } from "@logtape/logtape";
import { Context, Effect, Layer } from "effect";
import type { PluginWebFile } from "./dx-screens.js";
import { PluginBundleRejected } from "./errors.js";
import { pluginRunsForOwnerSql } from "./overlap.js";

/**
 * Where an install's `web/` files live (wiki/plugin-screens-design.md, "How
 * the code reaches the browser"): R2 at `plugin-web/<installId>/<sha256>`,
 * written by Core after it hashed each file, and listed per version in
 * `trusted_plugin_web_file`. Versions of one install share identical files;
 * installs share nothing. Removing an install, or deleting its workspace,
 * deletes its objects; its version rows stay, naming files that are gone.
 */

const logger = getLogger(["dx", "settings", "plugins", "web"]);

/** Every object of one install starts with this. */
export const pluginWebPrefix = (installId: string) =>
  `plugin-web/${installId}/`;

/** The object holding one file's bytes, by its sha256. */
export const pluginWebObjectKey = (installId: string, sha256: string) =>
  `${pluginWebPrefix(installId)}${sha256}`;

/** R2 writes in flight at once while an install stores its files. */
const PUT_CONCURRENCY = 8;

/** Keys one R2 delete call takes at most. */
const DELETE_BATCH = 1_000;

/** Deletes every object under a prefix; answers how many it deleted. */
const deletePrefix = async (bucket: R2Bucket, prefix: string) => {
  let deleted = 0;
  for (;;) {
    // Deleted objects leave the listing, so each page starts again.
    const listed = await bucket.list({ prefix, limit: DELETE_BATCH });
    const keys = listed.objects.map(({ key }) => key);
    if (keys.length > 0) {
      await bucket.delete(keys);
      deleted += keys.length;
    }
    if (!listed.truncated || keys.length === 0) return deleted;
  }
};

/** Rows one statement lists: its JSON stays far below D1's 2 MB value. */
const ROWS_PER_STATEMENT = 1_000;

/**
 * The rows listing a version's `web/` files, for the version's batch. Each
 * statement inserts up to a thousand rows from one JSON value, so a
 * version of 5,000 files is five statements, not 5,000.
 */
export const webFileStatements = (
  db: D1Database,
  installId: string,
  version: string,
  files: ReadonlyArray<PluginWebFileEntry>,
) =>
  Array.from(
    { length: Math.ceil(files.length / ROWS_PER_STATEMENT) },
    (_, chunk) =>
      db
        .prepare(
          `INSERT INTO trusted_plugin_web_file (
             plugin_id, version, path, integrity, bytes, media_type
           )
           SELECT ?1, ?2, json_extract(value, '$.p'),
                  json_extract(value, '$.i'), json_extract(value, '$.b'),
                  json_extract(value, '$.m')
             FROM json_each(?3)`,
        )
        .bind(
          installId,
          version,
          JSON.stringify(
            files
              .slice(
                chunk * ROWS_PER_STATEMENT,
                (chunk + 1) * ROWS_PER_STATEMENT,
              )
              .map((file) => ({
                p: file.path,
                i: file.integrity,
                b: file.bytes,
                m: file.mediaType,
              })),
          ),
        ),
  );

/**
 * Deletes the R2 objects of removed installs not yet purged, and marks each
 * purged: one install, a deleted workspace's installs, or (for the minute
 * sweep) any, at most `limit` of them. An install whose objects could not
 * all be deleted stays unmarked, so the sweep tries it again. Never throws.
 */
export const purgeRemovedInstallWebFiles = async (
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
      ? ["AND id = ?1", [which.pluginId], 1]
      : "workspaceId" in which
        ? [
            "AND scope = 'workspace' AND target_id = ?1",
            [which.workspaceId],
            1_000,
          ]
        : ["", [], which.limit];
  let installs: ReadonlyArray<{ id: string }>;
  try {
    installs = (
      await db
        .prepare(
          `SELECT id FROM trusted_plugin
            WHERE removed_at IS NOT NULL AND web_purged_at IS NULL ${filter}
            ORDER BY random() LIMIT ${Math.max(1, Math.floor(limit))}`,
        )
        .bind(...bindings)
        .all<{ id: string }>()
    ).results;
  } catch (error) {
    logger.warn("Removed plugin installs could not be listed for purging.", {
      event: "plugin_web_purge_failed",
      error,
    });
    return 0;
  }
  let purged = 0;
  for (const { id } of installs) {
    try {
      const deleted = await deletePrefix(bucket, pluginWebPrefix(id));
      await db
        .prepare(
          `UPDATE trusted_plugin SET web_purged_at = ?2
            WHERE id = ?1 AND removed_at IS NOT NULL AND web_purged_at IS NULL`,
        )
        .bind(id, new Date().toISOString())
        .run();
      purged += 1;
      if (deleted > 0)
        logger.info("A removed plugin install's web files were deleted.", {
          event: "plugin_web_purged",
          pluginId: id,
          objects: deleted,
        });
    } catch (error) {
      logger.warn("A removed plugin install's web files were not deleted.", {
        event: "plugin_web_purge_failed",
        pluginId: id,
        error,
      });
    }
  }
  return purged;
};

/**
 * Who may load an install's screens from dx's origin: a person the install
 * runs for now (on, not removed, and theirs or their workspace's, as a
 * Thread of theirs would run it), and an install an admin made (a
 * workspace's) or one its person accepted (`screens_accepted_at`). A draft
 * is never a row here. `?2` is the person.
 */
const servableInstallSql = `
  plugin.kind = 'bundle'
  AND plugin.id = ?1
  AND ${pluginRunsForOwnerSql("plugin", "?2")}
  AND (plugin.scope = 'workspace'
    OR (plugin.scope = 'personal' AND plugin.screens_accepted_at IS NOT NULL))`;

/**
 * The active version of an install `userId` may load screens of, when its
 * tree is `tree`: its version and its code layer as stored, else undefined.
 */
export const servableScreenInstall = async (
  db: D1Database,
  input: {
    readonly installId: string;
    readonly userId: string;
    readonly tree: string;
  },
) => {
  const row = await db
    .prepare(
      `SELECT plugin.id AS id, version.version AS version,
              json_extract(version.manifest_json, '$.code') AS code_json
         FROM trusted_plugin plugin
         JOIN trusted_plugin_version version
           ON version.plugin_id = plugin.id
          AND version.version = plugin.active_version
        WHERE ${servableInstallSql}
          AND json_extract(version.manifest_json, '$.code.webTree') = ?3`,
    )
    .bind(input.installId, input.userId, input.tree)
    .first<{ id: string; version: string; code_json: string | null }>();
  return row === null || row.code_json === null
    ? undefined
    : { id: row.id, version: row.version, codeJson: row.code_json };
};

/**
 * One file of the active version's tree that `userId` may load, by its
 * path in the plugin (`web/oncall.js`): its R2 key, media type, and size.
 */
export const servableWebFile = async (
  db: D1Database,
  input: {
    readonly installId: string;
    readonly userId: string;
    readonly tree: string;
    readonly path: string;
  },
) => {
  const row = await db
    .prepare(
      `SELECT file.integrity AS integrity, file.media_type AS media_type,
              file.bytes AS bytes
         FROM trusted_plugin plugin
         JOIN trusted_plugin_version version
           ON version.plugin_id = plugin.id
          AND version.version = plugin.active_version
         JOIN trusted_plugin_web_file file
           ON file.plugin_id = version.plugin_id
          AND file.version = version.version
          AND file.path = ?4
        WHERE ${servableInstallSql}
          AND json_extract(version.manifest_json, '$.code.webTree') = ?3`,
    )
    .bind(input.installId, input.userId, input.tree, input.path)
    .first<{ integrity: string; media_type: string; bytes: number }>();
  return row === null
    ? undefined
    : {
        key: pluginWebObjectKey(input.installId, row.integrity),
        integrity: row.integrity,
        mediaType: row.media_type,
        bytes: row.bytes,
      };
};

/**
 * A version's `web/` files with their bytes, for an export: each row's
 * object from R2. A file whose object is gone (a removed install) is left
 * out, so the export reads as a plugin missing it.
 */
export const versionWebFiles = async (
  db: D1Database,
  bucket: R2Bucket | undefined,
  installId: string,
  version: string,
): Promise<ReadonlyArray<{ path: string; content: Uint8Array }>> => {
  if (bucket === undefined) return [];
  const rows = (
    await db
      .prepare(
        `SELECT path, integrity FROM trusted_plugin_web_file
          WHERE plugin_id = ?1 AND version = ?2 ORDER BY path`,
      )
      .bind(installId, version)
      .all<{ path: string; integrity: string }>()
  ).results;
  const files: Array<{ path: string; content: Uint8Array }> = [];
  for (const row of rows) {
    const object = await bucket.get(
      pluginWebObjectKey(installId, row.integrity),
    );
    if (object !== null)
      files.push({
        path: row.path,
        content: new Uint8Array(await object.arrayBuffer()),
      });
  }
  return files;
};

/** The sha256 of each file a version of an install lists. */
const versionWebIntegrities = async (
  db: D1Database,
  installId: string,
  version: string,
) =>
  (
    await db
      .prepare(
        `SELECT DISTINCT integrity FROM trusted_plugin_web_file
          WHERE plugin_id = ?1 AND version = ?2`,
      )
      .bind(installId, version)
      .all<{ integrity: string }>()
  ).results.map(({ integrity }) => integrity);

/** Where installs keep their `web/` files: R2, under each install. */
export class PluginWebStore extends Context.Service<
  PluginWebStore,
  {
    /**
     * Puts each distinct file under the install, before a row names it.
     * With `keep`, a version of the install, files it already lists are
     * in R2 and are not written again.
     */
    readonly put: (
      installId: string,
      files: ReadonlyArray<PluginWebFile>,
      options?: { readonly keep?: string },
    ) => Effect.Effect<void, PluginBundleRejected>;
    /**
     * Deletes the objects of a removed install and marks it purged. With
     * `failedInstall`, after an install or update that failed: when no
     * row names the install (its rows never committed) or it was removed
     * meanwhile, deletes every object under it; when it is live (the
     * commit went through though the request failed), deletes nothing.
     * Never fails: the minute sweep retries a removed install.
     */
    readonly purge: (
      installId: string,
      options?: { readonly failedInstall?: boolean },
    ) => Effect.Effect<void>;
    /** A version's `web/` files with their bytes, for an export. */
    readonly files: (
      installId: string,
      version: string,
    ) => Effect.Effect<
      ReadonlyArray<{ path: string; content: Uint8Array }>,
      PluginBundleRejected
    >;
  }
>()("@dx/core/settings/plugins/PluginWebStore") {
  static readonly r2 = (db: D1Database, bucket: R2Bucket | undefined) =>
    Layer.succeed(
      PluginWebStore,
      PluginWebStore.of({
        files: (installId, version) =>
          Effect.tryPromise({
            try: () => versionWebFiles(db, bucket, installId, version),
            catch: () =>
              new PluginBundleRejected({
                reason: "dx could not read the plugin's web files.",
              }),
          }),
        put: (installId, files, options) =>
          files.length === 0
            ? Effect.void
            : bucket === undefined
              ? Effect.fail(
                  new PluginBundleRejected({
                    reason:
                      "This dx deployment has no file storage, so it cannot install a plugin with screens.",
                  }),
                )
              : Effect.tryPromise({
                  try: async () => {
                    const stored = new Set(
                      options?.keep === undefined
                        ? []
                        : await versionWebIntegrities(
                            db,
                            installId,
                            options.keep,
                          ),
                    );
                    const distinct = [
                      ...new Map(
                        files.map((file) => [file.integrity, file]),
                      ).values(),
                    ].filter(({ integrity }) => !stored.has(integrity));
                    for (
                      let start = 0;
                      start < distinct.length;
                      start += PUT_CONCURRENCY
                    )
                      await Promise.all(
                        distinct
                          .slice(start, start + PUT_CONCURRENCY)
                          .map((file) =>
                            bucket.put(
                              pluginWebObjectKey(installId, file.integrity),
                              file.content,
                              {
                                sha256: file.integrity,
                                httpMetadata: { contentType: file.mediaType },
                              },
                            ),
                          ),
                      );
                  },
                  catch: (error) => {
                    logger.warn("A plugin's web files were not stored.", {
                      event: "plugin_web_store_failed",
                      pluginId: installId,
                      error,
                    });
                    return new PluginBundleRejected({
                      reason:
                        "dx could not store the plugin's web files. Try again.",
                    });
                  },
                }),
        purge: (installId, options) =>
          bucket === undefined
            ? Effect.void
            : Effect.promise(async () => {
                if (options?.failedInstall === true) {
                  const row = await db
                    .prepare(
                      "SELECT removed_at FROM trusted_plugin WHERE id = ?1",
                    )
                    .bind(installId)
                    .first<{ removed_at: string | null }>()
                    .catch(() => ({ removed_at: null }));
                  // Live rows name these objects: never delete them.
                  if (row !== null && row.removed_at === null) return;
                  await deletePrefix(bucket, pluginWebPrefix(installId)).catch(
                    (error: unknown) =>
                      logger.warn(
                        "A failed install's web files were not deleted.",
                        {
                          event: "plugin_web_purge_failed",
                          pluginId: installId,
                          error,
                        },
                      ),
                  );
                  return;
                }
                await purgeRemovedInstallWebFiles(db, bucket, {
                  pluginId: installId,
                });
              }),
      }),
    );
}
