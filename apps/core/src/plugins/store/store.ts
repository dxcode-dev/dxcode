import {
  type PluginCodeSetting,
  pluginSettingAccepts,
  pluginSettingProjects,
  withoutUnreachedProjects,
} from "@dx/domain";
import {
  type LimitRefusal,
  limitRefusal,
  PLUGIN_OPERATIONS,
} from "@dxcode/plugin-api";
import { Context, Effect, Layer, Schema } from "effect";
import {
  type InstallReach,
  installReachedProjects,
} from "../../projects/reach/reach.js";

/**
 * A plugin install's key-value storage and its settings: the one
 * implementation behind `storage.*` and `settings.get`, for code inside dx
 * and a program on a plugin Orb alike. Its layer takes only the D1 handle
 * it reads (wiki/architecture-direction.md, "Module shape").
 */

/** Whose storage: an install's, or a repository's plugin's per Project. */
export interface StoreOwner {
  readonly pluginId: string;
  readonly repository: boolean;
}

/** The parts of an install its settings read. */
export interface SettingsOwner {
  readonly pluginId: string;
  readonly settings: ReadonlyArray<PluginCodeSetting>;
  /**
   * Where the install acts, for a setting that names a Project; a
   * repository's plugin reaches none, so such a setting reads as unset.
   */
  readonly reach?: InstallReach;
}

/**
 * A refused write: its operation refusal and the message a person reads.
 * Built by hand only as `bad_input`; a limit's refusal only from
 * `limitRefusal` (`PluginStoreRefused.limit`), so its sentence states the
 * table's number.
 */
export class PluginStoreRefused extends Schema.TaggedError<PluginStoreRefused>()(
  "PluginStoreRefused",
  {
    refusal: Schema.Literals(["bad_input", "too_large", "limit_reached"]),
    message: Schema.String,
  },
) {
  /** What it was built from: a `bad_input`, or a limit's refusal. */
  readonly refused:
    | { readonly refusal: "bad_input"; readonly message: string }
    | LimitRefusal;

  constructor(
    refused:
      | { readonly refusal: "bad_input"; readonly message: string }
      | LimitRefusal,
  ) {
    super({ refusal: refused.refusal, message: refused.message });
    this.refused = refused;
  }

  /** A limit's refusal, built from the table with `limitRefusal`. */
  static limit(limit: LimitRefusal) {
    return new PluginStoreRefused(limit);
  }
}

export interface PluginStoreShape {
  /** The value at `key`, or undefined when none is stored. */
  readonly get: (owner: StoreOwner, key: string) => Effect.Effect<unknown>;
  readonly set: (
    owner: StoreOwner,
    key: string,
    value: unknown,
  ) => Effect.Effect<void, PluginStoreRefused>;
  readonly delete: (owner: StoreOwner, key: string) => Effect.Effect<void>;
  /** Keys that start with `prefix`, in order. */
  readonly list: (
    owner: StoreOwner,
    prefix: string,
  ) => Effect.Effect<ReadonlyArray<string>>;
  /** The install's settings, each declared default filled in. */
  readonly settings: (
    owner: SettingsOwner,
  ) => Effect.Effect<Readonly<Record<string, unknown>>>;
}

const limits = PLUGIN_OPERATIONS["storage.set"].limits;
const listLimits = PLUGIN_OPERATIONS["storage.list"].limits;
const tableOf = (owner: StoreOwner) =>
  owner.repository ? "repository_plugin_storage" : "plugin_install_storage";

export class PluginStore extends Context.Service<
  PluginStore,
  PluginStoreShape
>()("@dx/core/plugins/PluginStore") {
  static readonly layer = (db: D1Database) =>
    Layer.succeed(
      PluginStore,
      PluginStore.of({
        get: (owner, key) =>
          Effect.promise(async () => {
            const row = await db
              .prepare(
                `SELECT value_json FROM ${tableOf(owner)} WHERE plugin_id = ? AND key = ?`,
              )
              .bind(owner.pluginId, key)
              .first<{ value_json: string }>();
            return row === null
              ? undefined
              : (JSON.parse(row.value_json) as unknown);
          }),
        set: (owner, key, value) =>
          Effect.gen(function* () {
            if (key.length < 1 || key.length > limits.keyChars)
              return yield* new PluginStoreRefused({
                refusal: "bad_input",
                message: `A storage key is 1 to ${limits.keyChars} characters.`,
              });
            const json = JSON.stringify(value ?? null);
            if (new TextEncoder().encode(json).byteLength > limits.valueBytes)
              return yield* PluginStoreRefused.limit(
                limitRefusal(
                  "too_large",
                  limits.valueBytes,
                  (most) => `A stored value is at most ${most} bytes of JSON.`,
                ),
              );
            const table = tableOf(owner);
            // The key limit is checked in the write itself, so concurrent
            // writes cannot pass it together.
            const written = yield* Effect.promise(() =>
              db
                .prepare(
                  `INSERT INTO ${table} (plugin_id, key, value_json, updated_at)
                   SELECT ?1, ?2, ?3, ?4
                    WHERE EXISTS (SELECT 1 FROM ${table} WHERE plugin_id = ?1 AND key = ?2)
                       OR (SELECT count(*) FROM ${table} WHERE plugin_id = ?1) < ?5
                   ON CONFLICT (plugin_id, key) DO UPDATE SET
                     value_json = excluded.value_json, updated_at = excluded.updated_at`,
                )
                .bind(
                  owner.pluginId,
                  key,
                  json,
                  new Date().toISOString(),
                  limits.keys,
                )
                .run(),
            );
            if (written.meta.changes === 0)
              return yield* PluginStoreRefused.limit(
                limitRefusal(
                  "limit_reached",
                  limits.keys,
                  (most) => `A plugin stores at most ${most} keys.`,
                ),
              );
          }),
        delete: (owner, key) =>
          Effect.promise(() =>
            db
              .prepare(
                `DELETE FROM ${tableOf(owner)} WHERE plugin_id = ? AND key = ?`,
              )
              .bind(owner.pluginId, key)
              .run(),
          ).pipe(Effect.asVoid),
        list: (owner, prefix) =>
          Effect.promise(async () => {
            // A key range, so the (plugin_id, key) primary key reads only the
            // keys under the prefix. Text compares as UTF-8 bytes (BINARY),
            // and no valid UTF-8 character starts with byte F5, so
            // `prefix || x'F5'` is above every key that starts with the
            // prefix, U+10FFFF included, and below every other key above it.
            // The empty prefix spans every key.
            const rows = await db
              .prepare(
                `SELECT key FROM ${tableOf(owner)}
                  WHERE plugin_id = ?1 AND key >= ?2
                    AND key < ?2 || CAST(x'F5' AS TEXT)
                  ORDER BY key LIMIT ?3`,
              )
              .bind(owner.pluginId, prefix, listLimits.keys)
              .all<{ key: string }>();
            return rows.results.map(({ key }) => key);
          }),
        settings: (owner) =>
          Effect.promise(async () => {
            const rows = await db
              .prepare(
                "SELECT key, value_json FROM plugin_install_setting WHERE plugin_id = ?",
              )
              .bind(owner.pluginId)
              .all<{ key: string; value_json: string }>();
            const stored = new Map(
              rows.results.map(({ key, value_json }) => [
                key,
                JSON.parse(value_json) as unknown,
              ]),
            );
            const values: Record<string, unknown> = {};
            for (const setting of owner.settings) {
              const matches = (value: unknown) =>
                pluginSettingAccepts(setting, value);
              // A value saved for an older version's type falls back to the
              // default.
              const saved = stored.get(setting.key);
              const value = matches(saved) ? saved : setting.default;
              if (matches(value)) values[setting.key] = value;
            }
            // A Project the install no longer reaches (deleted, or moved
            // out of its workspace) reads as unset: a project setting has
            // no value, a list's row loses that cell.
            const named = owner.settings.flatMap((setting) =>
              pluginSettingProjects(setting, values[setting.key]),
            );
            if (named.length > 0) {
              const reached =
                owner.reach === undefined
                  ? new Set<string>()
                  : await installReachedProjects(db, owner.reach, named);
              for (const setting of owner.settings) {
                const kept = withoutUnreachedProjects(
                  setting,
                  values[setting.key],
                  reached,
                );
                if (kept === undefined) delete values[setting.key];
                else values[setting.key] = kept;
              }
            }
            return values;
          }),
      }),
    );
}
