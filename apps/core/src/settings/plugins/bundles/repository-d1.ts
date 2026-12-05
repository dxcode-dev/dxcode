import {
  MAX_PLUGIN_BUNDLE_SKIPPED,
  PersistenceUnavailable,
  PluginBundleRepository,
  type PluginCodeModuleContent,
  type PluginCodeSetting,
  PluginIntegrityConflict,
  PluginNotFound,
  PluginSecretMoveNeedsBrowserSession,
  pluginRebuildMessage,
  StoredPluginBundle,
  Timestamp,
} from "@dx/domain";
import { Effect, Layer, Schema } from "effect";
import { deleteConversationsOfRemovedInstalls } from "../../../conversations/receive.js";
import { deleteSecretsOfRemovedInstalls } from "../../../plugins/secrets/install-secrets.js";
import { secretMoveStatements } from "./secret-move.js";
import {
  keptSettingStatements,
  pluginSettingsOnUpdate,
  storedPluginSettings,
} from "./settings.js";
import { deleteEventsOfRemovedInstalls } from "../../../plugins/events/deletion.js";
import { pluginIconStatements } from "../../../plugins/icons/icons.js";
import {
  directTriggerStatements,
  revokeDirectTriggers,
} from "../../triggers/direct.js";
import { workspaceCopiesFor } from "./overlap.js";
import { GUARD_FAILED } from "../../../persistence/d1-deferred-writes.js";
import { webFileStatements } from "./web-files.js";

const BundleRow = Schema.Struct({
  id: Schema.String,
  scope: Schema.String,
  target_id: Schema.String,
  name: Schema.String,
  enabled: Schema.Finite,
  active_version: Schema.String,
  updated_at: Schema.String,
  manifest_json: Schema.String,
  source_json: Schema.String,
  integrity: Schema.String,
  trusted_at: Schema.String,
  trusted_by_user_id: Schema.String,
});

type BundleRow = typeof BundleRow.Type;

const unavailable = (operation: string) => (cause: unknown) =>
  PersistenceUnavailable.new({ operation }, cause);

const encodedTimestamp = (value: typeof Timestamp.Type) =>
  Schema.encodeSync(Timestamp)(value);

const bundleSelect = `
  SELECT trusted_plugin.id AS id,
         trusted_plugin.scope AS scope,
         trusted_plugin.target_id AS target_id,
         trusted_plugin.name AS name,
         trusted_plugin.enabled AS enabled,
         trusted_plugin.active_version AS active_version,
         trusted_plugin.updated_at AS updated_at,
         version.manifest_json AS manifest_json,
         version.source_json AS source_json,
         version.integrity AS integrity,
         version.trusted_at AS trusted_at,
         version.trusted_by_user_id AS trusted_by_user_id
    FROM trusted_plugin
    JOIN trusted_plugin_version version
      ON version.plugin_id = trusted_plugin.id
     AND version.version = trusted_plugin.active_version
   WHERE trusted_plugin.kind = 'bundle'
     AND trusted_plugin.removed_at IS NULL
     AND trusted_plugin.scope = ?
     AND trusted_plugin.target_id = ?`;

/**
 * The statements that keep a version's direct triggers (settings/triggers/
 * direct.ts) in the batch that writes it. Without the deployment secret dx
 * creates none: it cannot derive their URLs.
 */
const triggerStatements = (
  db: D1Database,
  triggerSecret: string | undefined,
  bundle: StoredPluginBundle,
  at: typeof Timestamp.Type,
) =>
  Effect.promise(async () => {
    const triggers = bundle.manifest.code?.triggers ?? [];
    const now = encodedTimestamp(at);
    if (triggerSecret === undefined)
      return triggers.length === 0
        ? []
        : [revokeDirectTriggers(db, bundle.id, now)];
    return directTriggerStatements(db, triggerSecret, {
      pluginId: bundle.id,
      version: bundle.version,
      // The person the install acts as: its owner, or the workspace
      // member who installed this version (services/installs.ts actingUserOf).
      ownerUserId:
        bundle.target.scope === "personal"
          ? bundle.target.id
          : bundle.installedByUserId,
      ...(bundle.target.scope === "workspace"
        ? { workspaceId: bundle.target.id }
        : {}),
      triggers,
      now,
    });
  });

export const PluginBundleRepositoryD1 = (
  db: D1Database,
  /**
   * Required on every path that writes a version, so none can drop an
   * install's direct triggers by leaving it out: undefined says this
   * deployment has no secret to derive their URLs from.
   */
  options: {
    readonly triggerSecret: string | undefined;
    /**
     * The deployment's `DX_CONFIG_ENCRYPTION_KEYS`, which moving a
     * version's marked secrets into its install needs (secret-move.ts).
     * Required for the same reason: undefined moves none.
     */
    readonly configKeys: string | undefined;
    /**
     * The request came with a browser session. Without one, an install or
     * update whose move would delete a Secrets & Env Vars original is
     * refused (PluginSecretMoveNeedsBrowserSession), as deleting the
     * variable directly is. Required, so no caller leaves it out by mistake.
     */
    readonly browserSession: boolean;
  },
) =>
  Layer.sync(PluginBundleRepository, () => {
    // What an update read before its writes, by install and version.
    const prepared = new Map<string, ReadonlyArray<D1PreparedStatement>>();
    /**
     * The rows that keep each setting the active version runs on its default
     * with, that the new version leaves empty (settings.ts
     * pluginSettingsOnUpdate). Read while the old version is still active.
     */
    const keptFor = (bundle: StoredPluginBundle) =>
      Effect.tryPromise({
        try: async () => {
          const active = await db
            .prepare(
              `SELECT version.manifest_json AS manifest_json
                 FROM trusted_plugin
                 JOIN trusted_plugin_version version
                   ON version.plugin_id = trusted_plugin.id
                  AND version.version = trusted_plugin.active_version
                WHERE trusted_plugin.id = ?`,
            )
            .bind(bundle.id)
            .first<{ manifest_json: string }>();
          const before =
            active === null
              ? []
              : ((
                  JSON.parse(active.manifest_json) as {
                    code?: { settings?: ReadonlyArray<PluginCodeSetting> };
                  }
                ).code?.settings ?? []);
          const after = bundle.manifest.code?.settings ?? [];
          if (before.length === 0 || after.length === 0)
            return { statements: [], keys: [], losing: [] };
          const { rows, needingValues } = pluginSettingsOnUpdate(
            before,
            after,
            await storedPluginSettings(db, bundle.id),
          );
          return {
            statements: keptSettingStatements(
              db,
              bundle.id,
              rows,
              encodedTimestamp(bundle.updatedAt),
              bundle.installedByUserId,
            ),
            keys: rows.map(({ key }) => key),
            losing: needingValues.map(({ key }) => key),
          };
        },
        catch: unavailable("settings.pluginBundles.keptSettings"),
      });
    const writesFor = (bundle: StoredPluginBundle) =>
      Effect.gen(function* () {
        const moves = yield* movesFor(bundle);
        const kept = yield* keptFor(bundle);
        return {
          statements: [...moves, ...kept.statements],
          keptSettingKeys: kept.keys,
          losingSettingKeys: kept.losing,
        };
      });
    const movesFor = (bundle: StoredPluginBundle) =>
      Effect.gen(function* () {
        const moves = yield* secretMoveStatements(
          db,
          options.configKeys,
          { id: bundle.id, target: bundle.target, code: bundle.manifest.code },
          {
            actorUserId: bundle.installedByUserId,
            at: encodedTimestamp(bundle.updatedAt),
          },
        );
        if (moves.deletes.length > 0 && !options.browserSession)
          return yield* new PluginSecretMoveNeedsBrowserSession({
            names: moves.deletes,
          });
        return moves.statements;
      });
    return PluginBundleRepository.of({
      prepareUpdateWrites: Effect.fn(
        "PluginBundleRepository.prepareUpdateWrites",
      )(function* (bundle) {
        const writes = yield* writesFor(bundle);
        prepared.set(`${bundle.id}@${bundle.version}`, writes.statements);
        return {
          keptSettingKeys: writes.keptSettingKeys,
          losingSettingKeys: writes.losingSettingKeys,
        };
      }),
      list: Effect.fn("PluginBundleRepository.list")(function* (target) {
        return yield* query(
          db,
          `${bundleSelect} ORDER BY trusted_plugin.name, trusted_plugin.id`,
          [target.scope, target.id],
        );
      }),
      find: Effect.fn("PluginBundleRepository.find")(function* (target, id) {
        const found = yield* query(
          db,
          `${bundleSelect} AND trusted_plugin.id = ? LIMIT 1`,
          [target.scope, target.id, id],
        );
        if (found[0] === undefined) return yield* new PluginNotFound();
        return found[0];
      }),
      codeModules: Effect.fn("PluginBundleRepository.codeModules")(
        function* (id, version) {
          const result = yield* Effect.tryPromise({
            try: () =>
              db
                .prepare(
                  `SELECT path, content FROM trusted_plugin_file
                    WHERE plugin_id = ? AND version = ? ORDER BY path`,
                )
                .bind(id, version)
                .all<{ path: string; content: string }>(),
            catch: unavailable("settings.pluginBundles.codeModules"),
          });
          return result.results.map(({ path, content }) => ({ path, content }));
        },
      ),
      workspaceCopies: Effect.fn("PluginBundleRepository.workspaceCopies")(
        function* (userId) {
          return yield* Effect.tryPromise({
            try: () => workspaceCopiesFor(db, userId),
            catch: unavailable("settings.pluginBundles.workspaceCopies"),
          });
        },
      ),
      names: Effect.fn("PluginBundleRepository.names")(function* (target) {
        const result = yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                `SELECT name FROM trusted_plugin
                  WHERE scope = ? AND target_id = ? AND removed_at IS NULL`,
              )
              .bind(target.scope, target.id)
              .all<{ name: string }>(),
          catch: unavailable("settings.pluginBundles.names"),
        });
        return result.results.map(({ name }) => name);
      }),
      insert: Effect.fn("PluginBundleRepository.insert")(function* (
        bundle,
        codeModules = [],
        iconFiles = [],
        webFiles = [],
      ) {
        const files = [
          ...(yield* codeFileStatements(db, bundle, codeModules)),
          ...pluginIconStatements(db, iconFiles),
        ];
        // After the version row: each names its version.
        const web = webFileStatements(db, bundle.id, bundle.version, webFiles);
        const triggers = yield* triggerStatements(
          db,
          options.triggerSecret,
          bundle,
          bundle.installedAt,
        );
        const moves = yield* movesFor(bundle);
        yield* Effect.tryPromise({
          try: () =>
            db.batch([
              // A removed plugin keeps its row for audit but gives its name up.
              db
                .prepare(
                  `UPDATE trusted_plugin SET name = id
                    WHERE scope = ? AND target_id = ? AND name = ?
                      AND removed_at IS NOT NULL`,
                )
                .bind(bundle.target.scope, bundle.target.id, bundle.name),
              db
                .prepare(
                  `INSERT INTO trusted_plugin (
                     id, scope, target_id, name, enabled, active_version,
                     health_status, created_at, updated_at, kind
                   ) VALUES (?, ?, ?, ?, ?, ?, 'unchecked', ?, ?, 'bundle')`,
                )
                .bind(
                  bundle.id,
                  bundle.target.scope,
                  bundle.target.id,
                  bundle.name,
                  bundle.enabled ? 1 : 0,
                  bundle.version,
                  encodedTimestamp(bundle.installedAt),
                  encodedTimestamp(bundle.updatedAt),
                ),
              db
                .prepare(
                  `INSERT INTO trusted_plugin_version (
                     plugin_id, version, manifest_json, grants_json,
                     source_json, integrity, trusted, trusted_at,
                     trusted_by_user_id
                   ) VALUES (?, ?, ?, '{}', ?, ?, 1, ?, ?)`,
                )
                .bind(
                  bundle.id,
                  bundle.version,
                  JSON.stringify(bundle.manifest),
                  JSON.stringify(bundle.source),
                  bundle.integrity,
                  encodedTimestamp(bundle.installedAt),
                  bundle.installedByUserId,
                ),
              ...files,
              ...web,
              ...triggers,
              // After the install row: its secrets name it.
              ...moves,
            ]),
          catch: (cause) =>
            String(cause).includes("UNIQUE")
              ? new PluginIntegrityConflict()
              : unavailable("settings.pluginBundles.insert")(cause),
        });
      }),
      insertVersion: Effect.fn("PluginBundleRepository.insertVersion")(
        function* (
          bundle,
          switchFrom,
          codeModules = [],
          iconFiles = [],
          webFiles = [],
        ) {
          const files = [
            ...(yield* codeFileStatements(db, bundle, codeModules)),
            ...pluginIconStatements(db, iconFiles),
            ...webFileStatements(db, bundle.id, bundle.version, webFiles),
          ];
          const triggers = yield* triggerStatements(
            db,
            options.triggerSecret,
            bundle,
            bundle.updatedAt,
          );
          // Read before the update's first held-back write when it asked.
          const key = `${bundle.id}@${bundle.version}`;
          const writes =
            prepared.get(key) ?? (yield* writesFor(bundle)).statements;
          prepared.delete(key);
          const results = yield* Effect.tryPromise({
            try: () =>
              db.batch([
                db
                  .prepare(
                    `INSERT INTO trusted_plugin_version (
                       plugin_id, version, manifest_json, grants_json,
                       source_json, integrity, trusted, trusted_at,
                       trusted_by_user_id
                     ) VALUES (?, ?, ?, '{}', ?, ?, 1, ?, ?)`,
                  )
                  .bind(
                    bundle.id,
                    bundle.version,
                    JSON.stringify(bundle.manifest),
                    JSON.stringify(bundle.source),
                    bundle.integrity,
                    encodedTimestamp(bundle.updatedAt),
                    bundle.installedByUserId,
                  ),
                db
                  .prepare(
                    // Only from the version the update read, and only while
                    // it holds the install's web-files lease (web-files.ts).
                    `UPDATE trusted_plugin
                        SET active_version = ?, updated_at = ?,
                            activation = activation + 1
                      WHERE id = ? AND scope = ? AND target_id = ?
                        AND kind = 'bundle' AND removed_at IS NULL
                        AND active_version = ?6
                        AND (?7 IS NULL OR web_lease_token = ?7)`,
                  )
                  .bind(
                    bundle.version,
                    encodedTimestamp(bundle.updatedAt),
                    bundle.id,
                    bundle.target.scope,
                    bundle.target.id,
                    switchFrom.version,
                    switchFrom.webLease,
                  ),
                // A refused switch fails the whole batch, also when writes go
                // straight out (approving a proposal): no version row, file,
                // or trigger of a version that never became active.
                db.prepare(
                  `SELECT json('${GUARD_FAILED}') WHERE changes() = 0`,
                ),
                ...files,
                // After the version row: a trigger names its version.
                ...triggers,
                // Secrets the new version marks leave Secrets & Env Vars,
                // and each default the install runs on that the new version
                // empties is kept as its own value.
                ...writes,
              ]),
            // A key clash, or the guard after a refused switch: someone
            // changed the plugin meanwhile, and nothing was written.
            catch: (cause) =>
              String(cause).includes("UNIQUE") ||
              String(cause).includes("PRIMARY KEY") ||
              String(cause).includes("malformed JSON")
                ? new PluginIntegrityConflict()
                : unavailable("settings.pluginBundles.insertVersion")(cause),
          });
          if (results[1]?.meta.changes !== 1) {
            return yield* new PluginNotFound();
          }
        },
      ),
      setEnabled: Effect.fn("PluginBundleRepository.setEnabled")(
        function* (target, id, enabled, updatedAt) {
          yield* change(
            db,
            `UPDATE trusted_plugin SET enabled = ?, updated_at = ?
              WHERE id = ? AND scope = ? AND target_id = ? AND kind = 'bundle'
                AND removed_at IS NULL`,
            [
              enabled ? 1 : 0,
              encodedTimestamp(updatedAt),
              id,
              target.scope,
              target.id,
            ],
            "settings.pluginBundles.setEnabled",
          );
        },
      ),
      remove: Effect.fn("PluginBundleRepository.remove")(
        function* (target, id, removedAt) {
          const at = encodedTimestamp(removedAt);
          // Its direct triggers go with it, in the same batch.
          const results = yield* Effect.tryPromise({
            try: () =>
              db.batch([
                db
                  .prepare(
                    `UPDATE trusted_plugin
                        SET enabled = 0, updated_at = ?, removed_at = ?
                      WHERE id = ? AND scope = ? AND target_id = ? AND kind = 'bundle'
                        AND removed_at IS NULL`,
                  )
                  .bind(at, at, id, target.scope, target.id),
                db
                  .prepare(
                    `UPDATE plugin_trigger
                        SET status = 'revoked', revoked_at = ?1, updated_at = ?1
                      WHERE plugin_id = ?2 AND delivery = 'direct'
                        AND status != 'revoked'
                        AND EXISTS (
                          SELECT 1 FROM trusted_plugin
                           WHERE id = ?2 AND scope = ?3 AND target_id = ?4
                             AND removed_at = ?1)`,
                  )
                  .bind(at, id, target.scope, target.id),
                // Its conversations go with it: a binding lives as long as
                // its install.
                ...deleteConversationsOfRemovedInstalls(
                  db,
                  { pluginId: id },
                  at,
                ),
                // So do the secrets it held itself.
                deleteSecretsOfRemovedInstalls(db, { pluginId: id }, at),
                // So do the event deliveries waiting for it.
                ...deleteEventsOfRemovedInstalls(db, { pluginId: id }, at),
              ]),
            catch: unavailable("settings.pluginBundles.remove"),
          });
          if (results[0]?.meta.changes !== 1)
            return yield* new PluginNotFound();
        },
      ),
    });
  });

const sha256 = async (value: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

/** The version's code modules, stored immutably beside it. */
const codeFileStatements = (
  db: D1Database,
  bundle: StoredPluginBundle,
  modules: ReadonlyArray<PluginCodeModuleContent>,
) =>
  Effect.promise(() =>
    Promise.all(
      modules.map(async ({ path, content }) =>
        db
          .prepare(
            `INSERT INTO trusted_plugin_file (
               plugin_id, version, path, media_type, content, size_bytes,
               integrity
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            bundle.id,
            bundle.version,
            path,
            path.endsWith(".json") ? "application/json" : "text/javascript",
            content,
            new TextEncoder().encode(content).byteLength,
            await sha256(content),
          ),
      ),
    ),
  );

const change = (
  db: D1Database,
  sql: string,
  bindings: ReadonlyArray<unknown>,
  operation: string,
) =>
  Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: () =>
        db
          .prepare(sql)
          .bind(...bindings)
          .run(),
      catch: unavailable(operation),
    });
    if (result.meta.changes !== 1) return yield* new PluginNotFound();
  });

const query = (db: D1Database, sql: string, bindings: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: () =>
        db
          .prepare(sql)
          .bind(...bindings)
          .all(),
      catch: unavailable("settings.pluginBundles.query"),
    });
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(BundleRow))(
      result.results,
    );
    return yield* Effect.all(rows.map(decodeBundle));
  });

const decodeBundle = (row: BundleRow) =>
  Effect.gen(function* () {
    const [manifest, source] = yield* Effect.try({
      try: () =>
        [JSON.parse(row.manifest_json), JSON.parse(row.source_json)] as const,
      catch: unavailable("settings.pluginBundles.decode"),
    });
    // A version that uses a feature dx removed does not load (worker.ts
    // `decodePluginCode`); the Plugins page lists why with what it skipped.
    const rebuild = pluginRebuildMessage(
      (manifest as { code?: unknown } | null)?.code,
    );
    return yield* Schema.decodeUnknownEffect(StoredPluginBundle)({
      id: row.id,
      target: { scope: row.scope, id: row.target_id },
      name: row.name,
      enabled: row.enabled === 1,
      version: row.active_version,
      manifest:
        rebuild === undefined
          ? manifest
          : {
              ...manifest,
              skipped: [
                ...((manifest as { skipped?: ReadonlyArray<unknown> })
                  .skipped ?? []),
                { path: "plugin.json#extensions.dev.dxcode", reason: rebuild },
              ].slice(-MAX_PLUGIN_BUNDLE_SKIPPED),
            },
      source,
      integrity: row.integrity,
      installedAt: row.trusted_at,
      installedByUserId: row.trusted_by_user_id,
      updatedAt: row.updated_at,
    });
  });
