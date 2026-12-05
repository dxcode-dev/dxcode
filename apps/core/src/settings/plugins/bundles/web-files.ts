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
 * What an export or a share link gets when a file of the version it read is
 * gone because an update switched meanwhile and freed the files only that
 * version named (#3164). Asked again, it reads the new active version whole.
 */
export const WEB_FILES_CHANGED =
  "The plugin was updated while dx read its files. Try again.";

/** A file of the version read is gone, and that version is no longer active. */
export class WebFilesChanged extends Error {
  constructor() {
    super(WEB_FILES_CHANGED);
  }
}

/**
 * A file of the version read is gone, and that version is still active: the
 * file is lost, not replaced, so asking again would fail the same way. Its
 * reader answers its generic failure, and the loss is logged as an error.
 */
export class WebFilesLost extends Error {}

/** What a reader answers when the install was removed while it read. */
export const WEB_FILES_REMOVED =
  "The plugin was removed while dx read its files.";

/**
 * A file of the version read is gone because the install was removed
 * meanwhile (its removal purges its objects): neither an update nor a loss.
 */
export class WebFilesRemoved extends Error {
  constructor() {
    super(WEB_FILES_REMOVED);
  }
}

/**
 * The sentence a reader of `versionWebFiles` answers for its failure:
 * the update's or the removal's, else its own `generic` one (a lost file,
 * or R2 failing), which never asks to try again.
 */
export const webFilesFailure = (error: unknown, generic: string) =>
  error instanceof WebFilesChanged
    ? WEB_FILES_CHANGED
    : error instanceof WebFilesRemoved
      ? WEB_FILES_REMOVED
      : generic;

/**
 * A version's `web/` files with their bytes, for an export or a share
 * link: each row's object from R2. A missing object fails the read, never
 * a plugin missing a file: `WebFilesRemoved` when the install was removed
 * meanwhile, `WebFilesChanged` when an update replaced the version, and
 * `WebFilesLost` when it is still the active one.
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
    if (object === null) {
      const install = await db
        .prepare(
          "SELECT active_version, removed_at FROM trusted_plugin WHERE id = ?1",
        )
        .bind(installId)
        .first<{ active_version: string; removed_at: string | null }>();
      if (install === null || install.removed_at !== null)
        throw new WebFilesRemoved();
      if (install.active_version !== version) throw new WebFilesChanged();
      logger.error("A file of a plugin's active version is gone from R2.", {
        event: "plugin_web_file_lost",
        pluginId: installId,
        version,
        path: row.path,
        integrity: row.integrity,
      });
      throw new WebFilesLost();
    }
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

// ─── Freeing storage ─────────────────────────────────────────────────────
//
// An update deletes, after its version switch commits, the objects only the
// version it replaced named; the hourly sweep deletes objects no file row
// of the active version names (an update that failed or died, a delete that
// failed). Both hold the install's lease while they write or delete, so
// neither deletes what the other is about to name, and a version switch
// commits only while its update still holds it (`insertVersion`).

/**
 * How long an update's lease lasts between renewals. The update renews it
 * every `RENEW_EVERY_MS` while it writes, so a long update keeps it, and a
 * renewal can fail once (a D1 error) with time to spare. A lease past this
 * belongs to a Worker that died, so a new update waits at most this long
 * after one before it may take the lease.
 */
const LEASE_MS = 10 * 60_000;
/**
 * The sweep's lease: one install's listing and deletes take seconds, and it
 * renews the lease before each delete batch, stopping if another took it.
 * Short, so an update refused by the sweep waits a minute or two at most.
 */
const SWEEP_LEASE_MS = 2 * 60_000;

/** The sentence an update gets while another holds the install's lease. */
export const WEB_LEASE_HELD =
  "Another update of this plugin is still storing its files. Try again in a minute.";

/**
 * Takes the install's lease: its token, or undefined while another holds
 * an unexpired one (or the install is gone).
 */
export const claimWebLease = async (
  db: D1Database,
  installId: string,
  holder: "update" | "sweep",
  now = Date.now(),
) => {
  const length = holder === "sweep" ? SWEEP_LEASE_MS : LEASE_MS;
  const token = `${holder}_${crypto.randomUUID()}`;
  const result = await db
    .prepare(
      `UPDATE trusted_plugin SET web_lease_token = ?2, web_lease_until = ?3
        WHERE id = ?1 AND removed_at IS NULL
          AND (web_lease_until IS NULL OR web_lease_until <= ?4)`,
    )
    .bind(
      installId,
      token,
      new Date(now + length).toISOString(),
      new Date(now).toISOString(),
    )
    .run();
  return result.meta.changes === 1 ? token : undefined;
};

/**
 * Extends a lease while its holder still holds it: true, or false when it
 * expired and another took it, so the holder stops before writing or
 * deleting more.
 */
const renewWebLease = async (
  db: D1Database,
  installId: string,
  token: string,
  length: number,
) =>
  (
    await db
      .prepare(
        `UPDATE trusted_plugin SET web_lease_until = ?3
          WHERE id = ?1 AND web_lease_token = ?2`,
      )
      .bind(installId, token, new Date(Date.now() + length).toISOString())
      .run()
  ).meta.changes === 1;

/**
 * How often an update renews its lease while it writes: a D1 write every
 * few minutes, not one per batch, and half of `LEASE_MS`, so one renewal
 * that fails leaves time for the next.
 */
const RENEW_EVERY_MS = 5 * 60_000;

/**
 * The sentence an update gets when its lease was taken while it wrote, or
 * ran out while every renewal failed.
 */
export const WEB_LEASE_LOST =
  "The plugin changed while this update stored its files. Try again.";

/** Gives the lease back, if it is still this holder's. */
export const releaseWebLease = async (
  db: D1Database,
  installId: string,
  token: string,
) => {
  await db
    .prepare(
      `UPDATE trusted_plugin SET web_lease_token = NULL, web_lease_until = NULL
        WHERE id = ?1 AND web_lease_token = ?2`,
    )
    .bind(installId, token)
    .run();
};

/** Deletes keys, a thousand to a call. */
const deleteKeys = async (bucket: R2Bucket, keys: ReadonlyArray<string>) => {
  for (let start = 0; start < keys.length; start += DELETE_BATCH)
    await bucket.delete(keys.slice(start, start + DELETE_BATCH));
};

/**
 * After an update's switch committed: deletes the objects `previous` named
 * that no file row of the now-active version names, both read from the
 * rows in one statement. Answers how many it deleted; a failure is logged
 * and left to the sweep.
 */
export const pruneReplacedVersion = async (
  db: D1Database,
  bucket: R2Bucket,
  installId: string,
  previous: string,
) => {
  try {
    const gone = (
      await db
        .prepare(
          `SELECT integrity FROM trusted_plugin_web_file
            WHERE plugin_id = ?1 AND version = ?2
           EXCEPT
           SELECT file.integrity FROM trusted_plugin plugin
             JOIN trusted_plugin_web_file file
               ON file.plugin_id = plugin.id
              AND file.version = plugin.active_version
            WHERE plugin.id = ?1`,
        )
        .bind(installId, previous)
        .all<{ integrity: string }>()
    ).results.map(({ integrity }) => pluginWebObjectKey(installId, integrity));
    await deleteKeys(bucket, gone);
    if (gone.length > 0)
      logger.info("An update deleted the files only its old version named.", {
        event: "plugin_web_pruned",
        pluginId: installId,
        objects: gone.length,
      });
    return gone.length;
  } catch (error) {
    logger.warn(
      "An update's old files were not deleted; the hourly sweep will.",
      { event: "plugin_web_prune_failed", pluginId: installId, error },
    );
    return 0;
  }
};

/**
 * How long the sweep leaves a dead update's files after its lease ran out:
 * an update whose client gave up (and whose Worker stopped with it) never
 * gives its lease back, and a retry within the hour writes only the files
 * it did not (`put` skips what is stored). After that they are garbage.
 */
const DEAD_UPDATE_HOLD_MS = 60 * 60_000;

/** Every key under a prefix, page by page. */
const listKeys = async (bucket: R2Bucket, prefix: string) => {
  const keys: Array<string> = [];
  let cursor: string | undefined;
  for (;;) {
    const listed = await bucket.list({
      prefix,
      limit: DELETE_BATCH,
      ...(cursor === undefined ? {} : { cursor }),
    });
    keys.push(...listed.objects.map(({ key }) => key));
    if (!listed.truncated) return keys;
    cursor = (listed as { cursor?: string }).cursor;
    if (cursor === undefined) return keys;
  }
};

/**
 * The hourly sweep: for up to `limit` live installs that have web files,
 * the ones it saw longest ago first, deletes each object under the install
 * that no file row of the active version names. An install whose lease is
 * held (an update in flight) is skipped. With no such install it reads
 * nothing from R2. A failed install is retried next run and logged once,
 * until a run succeeds. Answers how many objects it deleted; never throws.
 */
export const sweepInstallWebFiles = async (
  db: D1Database,
  bucket: R2Bucket | undefined,
  options: { readonly limit: number; readonly now?: number },
): Promise<number> => {
  if (bucket === undefined) return 0;
  let installs: ReadonlyArray<{ id: string; failed: string | null }>;
  try {
    installs = (
      await db
        .prepare(
          `SELECT plugin.id AS id, plugin.web_sweep_failed_at AS failed
             FROM trusted_plugin plugin
            WHERE plugin.removed_at IS NULL AND plugin.kind = 'bundle'
              AND EXISTS (SELECT 1 FROM trusted_plugin_web_file file
                           WHERE file.plugin_id = plugin.id)
              -- An update's lease, past or not, less than an hour old: its
              -- Worker died (a live one gives it back), and its files are
              -- a retry's head start.
              AND NOT (substr(COALESCE(plugin.web_lease_token, ''), 1, 7) = 'update_'
                       AND COALESCE(plugin.web_lease_until, '') > ?2)
            ORDER BY plugin.web_swept_at IS NOT NULL, plugin.web_swept_at
            LIMIT ?1`,
        )
        .bind(
          Math.max(1, Math.floor(options.limit)),
          new Date(
            (options.now ?? Date.now()) - DEAD_UPDATE_HOLD_MS,
          ).toISOString(),
        )
        .all<{ id: string; failed: string | null }>()
    ).results;
  } catch (error) {
    logger.warn("Plugin installs with web files could not be listed.", {
      event: "plugin_web_sweep_failed",
      error,
    });
    return 0;
  }
  let deleted = 0;
  for (const { id, failed } of installs) {
    const now = options.now ?? Date.now();
    let token: string | undefined;
    try {
      token = await claimWebLease(db, id, "sweep", now);
      if (token === undefined) continue;
      const named = new Set(
        (
          await db
            .prepare(
              `SELECT file.integrity AS integrity FROM trusted_plugin plugin
                 JOIN trusted_plugin_web_file file
                   ON file.plugin_id = plugin.id
                  AND file.version = plugin.active_version
                WHERE plugin.id = ?1`,
            )
            .bind(id)
            .all<{ integrity: string }>()
        ).results.map(({ integrity }) => pluginWebObjectKey(id, integrity)),
      );
      const orphans = (await listKeys(bucket, pluginWebPrefix(id))).filter(
        (key) => !named.has(key),
      );
      // A batch at a time, each only while the lease is still the sweep's.
      for (let start = 0; start < orphans.length; start += DELETE_BATCH) {
        if (!(await renewWebLease(db, id, token, SWEEP_LEASE_MS)))
          throw new Error("The sweep's lease was taken.");
        await bucket.delete(orphans.slice(start, start + DELETE_BATCH));
        deleted += Math.min(DELETE_BATCH, orphans.length - start);
      }
      await db
        .prepare(
          `UPDATE trusted_plugin SET web_swept_at = ?2, web_sweep_failed_at = NULL
            WHERE id = ?1`,
        )
        .bind(id, new Date(now).toISOString())
        .run();
      if (orphans.length > 0)
        logger.info("The sweep deleted files no active version names.", {
          event: "plugin_web_swept",
          pluginId: id,
          objects: orphans.length,
        });
      if (failed !== null)
        logger.info("The sweep deleted an install's files after failing.", {
          event: "plugin_web_sweep_recovered",
          pluginId: id,
          failedSince: failed,
        });
    } catch (error) {
      // Left unswept, so the next run takes it first; logged the first time.
      const marked = await db
        .prepare(
          `UPDATE trusted_plugin SET web_sweep_failed_at = ?2
            WHERE id = ?1 AND web_sweep_failed_at IS NULL`,
        )
        .bind(id, new Date(now).toISOString())
        .run()
        .then(({ meta }) => meta.changes === 1)
        .catch(() => false);
      if (marked)
        logger.warn("The sweep could not delete an install's old files.", {
          event: "plugin_web_sweep_failed",
          pluginId: id,
          error,
        });
    } finally {
      if (token !== undefined)
        await releaseWebLease(db, id, token).catch(() => undefined);
    }
  }
  return deleted;
};

/** An update's lease was taken while it wrote. */
class LeaseLost extends Error {}

/** Where installs keep their `web/` files: R2, under each install. */
export class PluginWebStore extends Context.Service<
  PluginWebStore,
  {
    /**
     * Puts each distinct file under the install, before a row names it.
     * Files already under the install (those `keep`, a version of the
     * install, lists, and any an earlier try wrote) are not written again,
     * so a retried update resumes where the last one stopped. With
     * `lease`, the update's token, it renews the lease every few minutes
     * while it writes, and stops with `WEB_LEASE_LOST` when another took it
     * meanwhile.
     */
    readonly put: (
      installId: string,
      files: ReadonlyArray<PluginWebFile>,
      options?: { readonly keep?: string; readonly lease?: string | null },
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
    /**
     * Takes the install's lease for an update, before it writes a file:
     * its token, or `WEB_LEASE_HELD` while another update (or the sweep)
     * holds it.
     */
    readonly claim: (
      installId: string,
    ) => Effect.Effect<string, PluginBundleRejected>;
    /** Gives the lease back; never fails. */
    readonly release: (installId: string, token: string) => Effect.Effect<void>;
    /**
     * After the version switch committed, deletes the objects only
     * `previous` named; never fails (the sweep retries).
     */
    readonly pruneReplaced: (
      installId: string,
      previous: string,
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
  static readonly r2 = (db: D1Database, bucket: R2Bucket | undefined) => {
    // When each lease this store claimed or renewed runs out, by its token,
    // at the latest: the time before the write plus its length.
    const leaseUntil = new Map<string, number>();
    return Layer.succeed(
      PluginWebStore,
      PluginWebStore.of({
        claim: (installId) =>
          Effect.tryPromise({
            try: async () => {
              const now = Date.now();
              const token = await claimWebLease(db, installId, "update", now);
              if (token !== undefined) leaseUntil.set(token, now + LEASE_MS);
              return token;
            },
            catch: (error) => {
              logger.warn("A plugin install's lease could not be taken.", {
                event: "plugin_web_lease_failed",
                pluginId: installId,
                error,
              });
              return new PluginBundleRejected({
                reason: "dx could not store the plugin's web files. Try again.",
              });
            },
          }).pipe(
            Effect.flatMap((token) =>
              token === undefined
                ? Effect.fail(
                    new PluginBundleRejected({ reason: WEB_LEASE_HELD }),
                  )
                : Effect.succeed(token),
            ),
          ),
        release: (installId, token) =>
          Effect.promise(() =>
            releaseWebLease(db, installId, token).catch((error: unknown) =>
              logger.warn("A plugin install's lease was not given back.", {
                event: "plugin_web_lease_failed",
                pluginId: installId,
                error,
              }),
            ),
          ),
        pruneReplaced: (installId, previous) =>
          bucket === undefined
            ? Effect.void
            : Effect.promise(() =>
                pruneReplacedVersion(db, bucket, installId, previous),
              ).pipe(Effect.asVoid),
        files: (installId, version) =>
          Effect.tryPromise({
            try: () => versionWebFiles(db, bucket, installId, version),
            catch: (error) =>
              new PluginBundleRejected({
                reason: webFilesFailure(
                  error,
                  "dx could not read the plugin's web files.",
                ),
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
                    // Files the kept version lists, and every file already
                    // under the install: a retry after an update that
                    // stopped partway (its client went, and its Worker with
                    // it) writes only what is still missing. One listing
                    // call per thousand objects.
                    const prefix = pluginWebPrefix(installId);
                    const stored = new Set([
                      ...(options?.keep === undefined
                        ? []
                        : await versionWebIntegrities(
                            db,
                            installId,
                            options.keep,
                          )),
                      ...(await listKeys(bucket, prefix)).map((key) =>
                        key.slice(prefix.length),
                      ),
                    ]);
                    const distinct = [
                      ...new Map(
                        files.map((file) => [file.integrity, file]),
                      ).values(),
                    ].filter(({ integrity }) => !stored.has(integrity));
                    const lease = options?.lease ?? undefined;
                    let renewedAt = Date.now();
                    let until =
                      lease === undefined
                        ? Number.POSITIVE_INFINITY
                        : (leaseUntil.get(lease) ?? renewedAt + LEASE_MS);
                    let renewalFailed = false;
                    for (
                      let start = 0;
                      start < distinct.length;
                      start += PUT_CONCURRENCY
                    ) {
                      const now = Date.now();
                      if (
                        lease !== undefined &&
                        (now - renewedAt >= RENEW_EVERY_MS || now >= until)
                      ) {
                        // Taken: stop. Renewed: write on. A D1 error is not
                        // a lost lease: write on while it has time left.
                        const renewed = await renewWebLease(
                          db,
                          installId,
                          lease,
                          LEASE_MS,
                        ).catch((error: unknown) => {
                          if (!renewalFailed)
                            logger.warn(
                              "An update's lease was not renewed; it writes on while the lease lasts.",
                              {
                                event: "plugin_web_lease_renew_failed",
                                pluginId: installId,
                                error,
                              },
                            );
                          renewalFailed = true;
                          return undefined;
                        });
                        if (renewed === false) throw new LeaseLost();
                        if (renewed === true) {
                          renewedAt = now;
                          until = now + LEASE_MS;
                          leaseUntil.set(lease, until);
                        } else if (now >= until) throw new LeaseLost();
                      }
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
                    }
                  },
                  catch: (error) => {
                    if (error instanceof LeaseLost)
                      return new PluginBundleRejected({
                        reason: WEB_LEASE_LOST,
                      });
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
  };
}
