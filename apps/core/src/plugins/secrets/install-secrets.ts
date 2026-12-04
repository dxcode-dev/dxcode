import type { PluginSecretSource } from "@dx/domain";
import { Effect, Schema } from "effect";
import {
  type ConfigEncryptionKeyring,
  decryptConfigValue,
  encryptConfigValue,
} from "../../settings/config-encryption.js";

/**
 * Secrets a plugin install holds itself: the one module that writes
 * `plugin_install_secret`. A manifest marks such a name
 * `{ name, from: "install" }` (its code writes it with `ctx.secrets.set`)
 * or `{ name, from: "admin" }` (only someone who may change the install
 * enters it, on its card). They never enter `environment_variable`, so no Thread's
 * commands receive them, and dx never reads a marked name from another
 * scope. The envelope binds the install, the name, and where the value came
 * from, so a value cannot be replayed on another install, under another
 * name, or as an environment-variable secret.
 *
 * Example: after Acme approves dx in Slack, the Slack plugin calls
 * `ctx.secrets.set("SLACK_BOT_TOKEN", "xoxb-…")`; a command in an Acme
 * Thread gets no such variable. Someone who may change the install can
 * also enter an `install` name, as a self-hosted Slack app's admin pastes
 * its bot token; the code can write no `admin` name.
 */

/** One install secret's address. */
export interface InstallSecretKey {
  readonly pluginId: string;
  readonly name: string;
  readonly source: PluginSecretSource;
}

/** A stored install secret, without its value. */
export interface InstallSecretEntry {
  readonly name: string;
  readonly source: PluginSecretSource;
  readonly updatedAt: string;
}

const additionalData = (key: InstallSecretKey) => ({
  pluginId: key.pluginId,
  name: key.name,
  source: key.source,
  kind: "plugin-install-secret",
});

const SecretRow = Schema.Struct({
  source: Schema.Literals(["install", "admin"]),
  key_version: Schema.Int,
  value_nonce: Schema.String,
  ciphertext: Schema.String,
  wrapped_key_nonce: Schema.String,
  wrapped_key: Schema.String,
});

const EntryRow = Schema.Struct({
  name: Schema.String,
  source: Schema.Literals(["install", "admin"]),
  updated_at: Schema.String,
});

/**
 * The statement that stores or replaces the install's secret, for the
 * caller's D1 batch: an update that moves a secret out of Secrets & Env
 * Vars writes it in the same batch that deletes the original.
 */
export const installSecretStatement = async (
  db: D1Database,
  keyring: ConfigEncryptionKeyring,
  key: InstallSecretKey,
  value: string,
  options: {
    readonly now: string;
    readonly userId?: string;
    /**
     * Leave a value already stored under the name and the same source, as
     * moving a secret in does: one the code wrote meanwhile is newer than
     * the copy. A value under the other source is replaced: nothing reads it.
     */
    readonly keepExisting?: boolean;
  },
): Promise<D1PreparedStatement> => {
  const envelope = await Effect.runPromise(
    encryptConfigValue(keyring, additionalData(key), value),
  );
  return db
    .prepare(
      // Only for a live install: one removed meanwhile keeps nothing.
      `INSERT INTO plugin_install_secret (
         plugin_id, name, source, envelope_version, key_version,
         value_nonce, ciphertext, wrapped_key_nonce, wrapped_key,
         updated_by_user_id, created_at, updated_at
       ) SELECT ?1, ?2, ?3, 1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10
          WHERE EXISTS (SELECT 1 FROM trusted_plugin
                         WHERE id = ?1 AND removed_at IS NULL)
       ON CONFLICT (plugin_id, name) DO UPDATE SET
         source = excluded.source,
         key_version = excluded.key_version,
         value_nonce = excluded.value_nonce,
         ciphertext = excluded.ciphertext,
         wrapped_key_nonce = excluded.wrapped_key_nonce,
         wrapped_key = excluded.wrapped_key,
         updated_by_user_id = excluded.updated_by_user_id,
         updated_at = excluded.updated_at
       ${options.keepExisting === true ? "WHERE plugin_install_secret.source <> excluded.source" : ""}`,
    )
    .bind(
      key.pluginId,
      key.name,
      key.source,
      envelope.keyVersion,
      envelope.valueNonce,
      envelope.ciphertext,
      envelope.wrappedKeyNonce,
      envelope.wrappedKey,
      options.userId ?? null,
      options.now,
    );
};

/** Stores or replaces the install's secret. */
export const putInstallSecret = async (
  db: D1Database,
  keyring: ConfigEncryptionKeyring,
  key: InstallSecretKey,
  value: string,
  options: { readonly now: string; readonly userId?: string },
) => {
  await (await installSecretStatement(db, keyring, key, value, options)).run();
};

/** Deletes the install's secret; true when one was stored. */
export const deleteInstallSecret = async (
  db: D1Database,
  key: Pick<InstallSecretKey, "pluginId" | "name">,
) => {
  const result = await db
    .prepare(
      "DELETE FROM plugin_install_secret WHERE plugin_id = ? AND name = ?",
    )
    .bind(key.pluginId, key.name)
    .run();
  return result.meta.changes > 0;
};

/**
 * The install's secret, or undefined when none is stored under that name
 * and source. A stored value that fails to decrypt throws: callers fail
 * closed instead of acting with no credential.
 */
export const readInstallSecret = async (
  db: D1Database,
  keyring: ConfigEncryptionKeyring,
  key: InstallSecretKey,
): Promise<string | undefined> => {
  const row = await db
    .prepare(
      `SELECT source, key_version, value_nonce, ciphertext, wrapped_key_nonce, wrapped_key
         FROM plugin_install_secret
        WHERE plugin_id = ? AND name = ?`,
    )
    .bind(key.pluginId, key.name)
    .first();
  if (row === null) return undefined;
  const stored = Schema.decodeUnknownSync(SecretRow)(row);
  // A value written under the other source (the manifest changed where the
  // name comes from) is not this one's.
  if (stored.source !== key.source) return undefined;
  return Effect.runPromise(
    decryptConfigValue(keyring, additionalData(key), {
      version: 1,
      keyVersion: stored.key_version,
      valueNonce: stored.value_nonce,
      ciphertext: stored.ciphertext,
      wrappedKeyNonce: stored.wrapped_key_nonce,
      wrappedKey: stored.wrapped_key,
    }),
  );
};

/** The install's stored secrets, by name, without their values. */
export const listInstallSecrets = async (
  db: D1Database,
  pluginId: string,
): Promise<ReadonlyArray<InstallSecretEntry>> => {
  const rows = await db
    .prepare(
      `SELECT name, source, updated_at FROM plugin_install_secret
        WHERE plugin_id = ? ORDER BY name`,
    )
    .bind(pluginId)
    .all();
  return Schema.decodeUnknownSync(Schema.Array(EntryRow))(rows.results).map(
    (row) => ({
      name: row.name,
      source: row.source,
      updatedAt: row.updated_at,
    }),
  );
};

/**
 * Whether an install may read secrets at all: the one answer the plugin
 * host's `secrets.get`, a service's environment, and moving secrets into an
 * install all ask first. A personal install's secrets are a personal
 * override, which a workspace the person belongs to may turn off
 * (`allow_personal_secret_overrides = 0`); that covers the install's own
 * secrets too. A workspace install may always.
 * Example: Ada's workspace turns personal secrets off; her personal
 * plugin's `ctx.secrets.get("GITHUB_TOKEN")` is refused, and installing it
 * moves nothing out of her personal secrets.
 */
export const pluginSecretsAllowed = async (
  db: D1Database,
  install: {
    readonly scope: "personal" | "workspace" | "repository";
    readonly targetId: string;
  },
): Promise<boolean> => {
  if (install.scope !== "personal") return true;
  const denied = await db
    .prepare(
      `SELECT 1 FROM member
         JOIN workspace_policy policy
           ON policy.workspace_id = member.organizationId
        WHERE member.userId = ? AND policy.allow_personal_secret_overrides = 0
        LIMIT 1`,
    )
    .bind(install.targetId)
    .first();
  return denied === null;
};

/** Whose installs a removal batch marked removed. */
export type RemovedSecretOwners =
  | { readonly pluginId: string }
  | { readonly workspaceId: string };

/**
 * The statement that deletes the secrets of installs the same batch marked
 * removed, matched on the batch's own `removed_at`. Removal only marks an
 * install, so its foreign key never cascades.
 * Example: uninstalling Acme's Slack passes `{ pluginId }`; deleting the
 * Acme workspace passes `{ workspaceId }`.
 */
export const deleteSecretsOfRemovedInstalls = (
  db: D1Database,
  owners: RemovedSecretOwners,
  removedAt: string,
): D1PreparedStatement => {
  const [where, value] =
    "pluginId" in owners
      ? ["id = ?1", owners.pluginId]
      : ["scope = 'workspace' AND target_id = ?1", owners.workspaceId];
  return db
    .prepare(
      `DELETE FROM plugin_install_secret WHERE plugin_id IN (
         SELECT id FROM trusted_plugin WHERE ${where} AND removed_at = ?2)`,
    )
    .bind(value, removedAt);
};
