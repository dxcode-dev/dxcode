import {
  type EnvironmentVariableAuditId,
  PersistenceUnavailable,
  type PluginBundleCode,
  type PluginSecretSource,
  type PluginTarget,
  pluginSecretSource,
  type StoredEnvironmentVariable,
  Timestamp,
  type UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import {
  installSecretStatement,
  listInstallSecrets,
  pluginSecretsAllowed,
} from "../../../plugins/secrets/install-secrets.js";
import {
  type ConfigEncryptionKeyring,
  loadConfigEncryptionKeyring,
} from "../../config-encryption.js";
import { decryptEnvironmentVariable } from "../../environment-variables/encryption.js";
import {
  decodeEnvironmentVariableRows,
  deleteVariableStatements,
  ENVIRONMENT_VARIABLE_COLUMNS,
} from "../../environment-variables/repository-d1.js";

/**
 * Moving a plugin's secrets out of Secrets & Env Vars when its install
 * takes a version that marks them `{ name, from }`. Each marked name the
 * install's own scope holds as an enabled secret (a workspace install: the
 * workspace's; a personal install: the person's) is copied into the
 * install's own secrets, in the batch that writes the version. The original
 * is deleted, with an audit row, only when no other live install at that
 * scope still reads the name from Secrets & Env Vars; from then no Thread's
 * commands receive it. Otherwise it stays, and the review and the card name
 * the plugin that still reads it. The install review lists both first.
 *
 * Example: Acme's Slack install updates to a version that marks
 * SLACK_BOT_TOKEN `install` and SLACK_SIGNING_SECRET `admin`. Both leave
 * Acme's workspace secrets in the update's batch, the plugin reads them as
 * before, and a command in an Acme Thread no longer receives either.
 *
 * A trigger or an MCP server that points at the secret by id keeps it too
 * (`secretReferences`).
 *
 * Example: Slack and a workspace's own "Slack digest" both list
 * SLACK_BOT_TOKEN. Updating Slack copies it into Slack's install; the
 * workspace secret stays for Slack digest, and Slack's card names it.
 *
 * A name the install already holds is left where it is; the card warns
 * about the copy, as it does for Project and personal copies.
 */

/** A secret the version takes from Secrets & Env Vars. */
export interface SecretMove {
  readonly name: string;
  readonly source: PluginSecretSource;
  readonly variable: StoredEnvironmentVariable;
  /**
   * Other live installs at the scope that still read it from Secrets & Env
   * Vars, by display name: when any does, the original stays.
   */
  readonly readBy: ReadonlyArray<string>;
}

/**
 * The live installs at a scope, other than `excludeId`, whose active
 * version reads each name from Secrets & Env Vars (listed, not marked).
 */
export const otherSecretReaders = async (
  db: D1Database,
  target: PluginTarget,
  excludeId: string | undefined,
  names: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, ReadonlyArray<string>>> => {
  const readers = new Map<string, Array<string>>();
  if (names.length === 0) return readers;
  const rows = await db
    .prepare(
      `SELECT trusted_plugin.id, version.manifest_json
         FROM trusted_plugin
         JOIN trusted_plugin_version AS version
           ON version.plugin_id = trusted_plugin.id
          AND version.version = trusted_plugin.active_version
        WHERE trusted_plugin.scope = ?1 AND trusted_plugin.target_id = ?2
          AND trusted_plugin.removed_at IS NULL AND trusted_plugin.id <> ?3`,
    )
    .bind(target.scope, target.id, excludeId ?? "")
    .all<{ id: string; manifest_json: string }>();
  for (const row of rows.results) {
    const manifest = JSON.parse(row.manifest_json) as {
      readonly displayName?: string;
      readonly name?: string;
      readonly code?: {
        readonly permissions?: {
          readonly secrets?: ReadonlyArray<string>;
          readonly secretSources?: Readonly<Record<string, string>>;
        };
      };
    };
    const permissions = manifest.code?.permissions;
    for (const name of names)
      if (
        permissions?.secrets?.includes(name) === true &&
        !Object.hasOwn(permissions.secretSources ?? {}, name)
      )
        readers.set(name, [
          ...(readers.get(name) ?? []),
          manifest.displayName ?? manifest.name ?? row.id,
        ]);
  }
  return readers;
};

/** The install a version is written for. */
export interface SecretMoveInstall {
  /** Undefined before the install exists, as in an install's preview. */
  readonly id: string | undefined;
  readonly target: PluginTarget;
  readonly code: PluginBundleCode | undefined;
}

/**
 * What else points at a stored secret by its id rather than its name: a
 * trigger that signs with it (`hmac_reference_json`) and an MCP server
 * that sends it (`auth_environment_variable_id`). Deleting the secret would
 * break each, so each keeps it, as another plugin's read does.
 * Example: a workspace trigger that checks webhooks with SLACK_SIGNING_SECRET
 * keeps that workspace secret where it is.
 */
export const secretReferences = async (
  db: D1Database,
  ids: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, ReadonlyArray<string>>> => {
  const references = new Map<string, Array<string>>();
  if (ids.length === 0) return references;
  const list = ids.map((_, index) => `?${index + 1}`).join(", ");
  const rows = await db
    .prepare(
      `SELECT json_extract(hmac_reference_json, '$.id') AS id,
              'the trigger ' || capability_name AS label
         FROM plugin_trigger
        WHERE status <> 'revoked' AND hmac_reference_json IS NOT NULL
          AND json_extract(hmac_reference_json, '$.id') IN (${list})
       UNION ALL
       SELECT auth_environment_variable_id, 'the MCP server ' || name
         FROM mcp_server
        WHERE auth_environment_variable_id IN (${list})`,
    )
    .bind(...ids)
    .all<{ id: string; label: string }>();
  for (const row of rows.results)
    references.set(row.id, [...(references.get(row.id) ?? []), row.label]);
  return references;
};

/** The marked names the version would move, with their stored originals. */
export const pendingSecretMoves = async (
  db: D1Database,
  install: SecretMoveInstall,
): Promise<ReadonlyArray<SecretMove>> => {
  const permissions = install.code?.permissions;
  if (permissions === undefined) return [];
  const marked = permissions.secrets.flatMap((name) => {
    const source = pluginSecretSource(permissions, name);
    return source === undefined ? [] : [{ name, source }];
  });
  if (marked.length === 0) return [];
  // A workspace that turns personal secrets off for plugins keeps a
  // personal install from taking one, as it keeps it from reading one.
  if (
    !(await pluginSecretsAllowed(db, {
      scope: install.target.scope,
      targetId: install.target.id,
    }))
  )
    return [];
  // Held only under the source this version marks: a value stored under
  // the other is not read, so the move replaces it.
  const held = new Set(
    install.id === undefined
      ? []
      : (await listInstallSecrets(db, install.id)).map(
          ({ name, source }) => `${source}:${name}`,
        ),
  );
  const wanted = marked.filter(
    ({ name, source }) => !held.has(`${source}:${name}`),
  );
  if (wanted.length === 0) return [];
  const rows = await db
    .prepare(
      `SELECT ${ENVIRONMENT_VARIABLE_COLUMNS} FROM environment_variable
        WHERE scope = ?1 AND target_id = ?2 AND kind = 'secret' AND enabled = 1
          AND name IN (${wanted.map((_, index) => `?${index + 3}`).join(", ")})`,
    )
    .bind(
      install.target.scope,
      install.target.id,
      ...wanted.map(({ name }) => name),
    )
    .all();
  const stored = await Effect.runPromise(
    decodeEnvironmentVariableRows(rows.results),
  );
  const readers = await otherSecretReaders(
    db,
    install.target,
    install.id,
    stored.map(({ name }) => name),
  );
  const references = await secretReferences(
    db,
    stored.map(({ id }) => id),
  );
  return wanted.flatMap(({ name, source }) => {
    const variable = stored.find((row) => row.name === name);
    return variable === undefined
      ? []
      : [
          {
            name,
            source,
            variable,
            readBy: [
              ...(readers.get(name) ?? []),
              ...(references.get(variable.id) ?? []),
            ],
          },
        ];
  });
};

/** What a review lists: names that leave, and names that stay and why. */
export const secretMoveReview = (moves: ReadonlyArray<SecretMove>) => {
  const moving = moves.filter(({ readBy }) => readBy.length === 0);
  const kept = moves.filter(({ readBy }) => readBy.length > 0);
  return {
    ...(moving.length === 0
      ? {}
      : { movingSecrets: moving.map(({ name }) => name) }),
    ...(kept.length === 0
      ? {}
      : { keptSecrets: kept.map(({ name, readBy }) => ({ name, readBy })) }),
  };
};

/**
 * The statements that move the version's marked secrets into the install,
 * for the batch that writes the version. Without the encryption keys dx
 * moves nothing, and the plugin reads none of them until it can.
 */
export const secretMoveStatements = (
  db: D1Database,
  configKeys: string | undefined,
  install: SecretMoveInstall & { readonly id: string },
  move: { readonly actorUserId: UserId; readonly at: string },
) =>
  Effect.tryPromise({
    try: () => moveStatements(db, configKeys, install, move),
    // Nothing is written: the version's batch never runs.
    catch: (cause) =>
      PersistenceUnavailable.new(
        { operation: "settings.pluginBundles.moveSecrets" },
        cause,
      ),
  });

/** The statements a move writes, and the originals they would delete. */
export interface SecretMoveBatch {
  readonly statements: ReadonlyArray<D1PreparedStatement>;
  readonly deletes: ReadonlyArray<string>;
}

const moveStatements = async (
  db: D1Database,
  configKeys: string | undefined,
  install: SecretMoveInstall & { readonly id: string },
  move: { readonly actorUserId: UserId; readonly at: string },
): Promise<SecretMoveBatch> => {
  if (configKeys === undefined) return { statements: [], deletes: [] };
  const moves = await pendingSecretMoves(db, install);
  if (moves.length === 0) return { statements: [], deletes: [] };
  const keyring: ConfigEncryptionKeyring = await Effect.runPromise(
    loadConfigEncryptionKeyring({ DX_CONFIG_ENCRYPTION_KEYS: configKeys }),
  );
  const statements: Array<D1PreparedStatement> = [];
  for (const { name, source, variable, readBy } of moves) {
    // A value that does not decrypt stops the version's batch, and the
    // error names the secret.
    const value = await Effect.runPromise(
      decryptEnvironmentVariable(
        keyring,
        {
          id: variable.id,
          target: variable.target,
          name: variable.name,
          kind: variable.kind,
        },
        variable.envelope,
      ),
    ).catch((cause: unknown) => {
      throw new Error(
        `The secret ${name} could not be decrypted to move it into the plugin.`,
        { cause },
      );
    });
    statements.push(
      await installSecretStatement(
        db,
        keyring,
        { pluginId: install.id, name, source },
        value,
        { now: move.at, userId: move.actorUserId, keepExisting: true },
      ),
    );
    // Another plugin still reads the original: it stays.
    if (readBy.length > 0) continue;
    statements.push(
      ...deleteVariableStatements(
        db,
        {
          id: variable.id,
          scope: variable.target.scope,
          targetId: variable.target.id,
          // Changed since it was read, or the install removed meanwhile
          // (so the copy above wrote nothing): the delete removes nothing,
          // its audit row fails, and the whole batch with it.
          updatedAt: Schema.encodeSync(Timestamp)(variable.updatedAt),
          whileInstallLive: install.id,
        },
        {
          id: `eva_${crypto.randomUUID()}` as EnvironmentVariableAuditId,
          target: variable.target,
          variableId: variable.id,
          name: variable.name,
          kind: variable.kind,
          action: "delete",
          actorUserId: move.actorUserId,
          requestId: `plugin-secret-move:${install.id}`,
          occurredAt: Schema.decodeSync(Timestamp)(move.at),
        },
      ),
    );
  }
  return {
    statements,
    deletes: moves
      .filter(({ readBy }) => readBy.length === 0)
      .map(({ name }) => name),
  };
};
