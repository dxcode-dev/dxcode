import {
  OrbProviderCredentials,
  OrbProviderPreparationProgress,
} from "@dx/domain";
import { Effect, Option, Schema } from "effect";
import {
  type ConfigEncryptionKeyring,
  type ConfigValueEnvelope,
  decryptConfigValue,
  encryptConfigValue,
} from "../../settings/config-encryption.js";
import type { OrbPreparation, OrbPreparationState } from "./connector.js";
import type { ExecutionProviderId } from "./provider.js";

/**
 * Whose account it is: a person's, a workspace's, or one the deployment's
 * admin added (`deployment`, its target the account's own ID).
 */
export type OrbConnectionScope = "personal" | "workspace" | "deployment";

export interface OrbConnectionKey {
  readonly scope: OrbConnectionScope;
  readonly targetId: string;
  readonly providerId: ExecutionProviderId;
  /**
   * Which of the scope's connections of the provider; absent for its first,
   * whose ID is the provider's (every connection before named connections).
   */
  readonly connectionId?: string;
}

/** The key's connection ID: the provider's ID for a scope's first connection. */
export const connectionIdOf = (key: OrbConnectionKey) =>
  key.connectionId ?? key.providerId;

/** A connection added beside a scope's first one gets a generated ID. */
export const newConnectionId = () =>
  `oc_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

/**
 * A person's or workspace's own provider account and where dx's
 * preparation of it stands (`orb_connection`).
 */
export interface OrbConnection extends OrbConnectionKey {
  readonly connectionId: string;
  /** The name its owner gave it; null shows the provider's name. */
  readonly name: string | null;
  /** The sizes it offers (runner profile IDs); null offers every size. */
  readonly sizes: ReadonlyArray<string> | null;
  /** Size → when its server last refused an Orb of it for capacity. */
  readonly full: Readonly<Record<string, string>>;
  readonly createdAt: string;
  readonly configuredAt: string;
  /** The recipe preparation ran for; null before its first step. */
  readonly recipe: string | null;
  readonly account: string | null;
  readonly status: OrbPreparation["status"];
  readonly state: OrbPreparationState;
  readonly progress: OrbPreparation["progress"];
  readonly error: string | null;
  /**
   * The ready version new Threads keep pinning while the connection
   * prepares again (a new recipe, or new credentials for the same account).
   */
  readonly served: OrbServedVersion | null;
  readonly revision: number;
  readonly updatedAt: string;
}

/** What a connection's last ready preparation made, by runner profile ID. */
export interface OrbServedVersion {
  readonly account: string;
  readonly targets: Readonly<Record<string, string>>;
  /** Sizes the account could not run then, with the provider's reason. */
  readonly unavailable?: Readonly<Record<string, string>>;
}

/** The state key the served version is kept under, beside provider state. */
const SERVED_KEY = "$served";

const servedOf = (value: unknown): OrbServedVersion | null => {
  if (typeof value !== "object" || value === null) return null;
  const { account, targets, unavailable } = value as Record<string, unknown>;
  const strings = (record: unknown): record is Record<string, string> =>
    typeof record === "object" &&
    record !== null &&
    Object.values(record).every((entry) => typeof entry === "string");
  if (typeof account !== "string" || !strings(targets)) return null;
  return {
    account,
    targets,
    ...(strings(unavailable) ? { unavailable } : {}),
  };
};

/** Provider state with the served version beside it, for `state_json`. */
const stateJson = (
  state: OrbPreparationState,
  served: OrbServedVersion | null,
) => {
  const { [SERVED_KEY]: _previous, ...rest } = state;
  return JSON.stringify(
    served === null ? rest : { ...rest, [SERVED_KEY]: served },
  );
};

export interface OrbConnectionRow {
  readonly scope: OrbConnectionScope;
  readonly target_id: string;
  readonly provider_id: string;
  readonly connection_id: string;
  readonly name: string | null;
  readonly sizes_json: string | null;
  readonly full_json: string | null;
  readonly created_at: string;
  readonly configured_at: string;
  readonly recipe: string | null;
  readonly account: string | null;
  readonly status: OrbPreparation["status"];
  readonly state_json: string;
  readonly progress_json: string | null;
  readonly error: string | null;
  readonly revision: number;
  readonly updated_at: string;
}

const decodeProgress = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrbProviderPreparationProgress),
);

const parseState = (json: string): OrbPreparationState => {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as OrbPreparationState)
      : {};
  } catch {
    return {};
  }
};

const parseSizes = (json: string | null): ReadonlyArray<string> | null => {
  if (json === null) return null;
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string")
      : null;
  } catch {
    return null;
  }
};

const parseFull = (json: string | null): Readonly<Record<string, string>> => {
  const value = json === null ? {} : parseState(json);
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
};

export const connectionFromRow = (row: OrbConnectionRow): OrbConnection => {
  const progress =
    row.progress_json === null
      ? null
      : Option.getOrNull(decodeProgress(row.progress_json));
  const { [SERVED_KEY]: served, ...state } = parseState(row.state_json);
  return {
    scope: row.scope,
    targetId: row.target_id,
    providerId: row.provider_id as ExecutionProviderId,
    connectionId: row.connection_id,
    name: row.name,
    sizes: parseSizes(row.sizes_json),
    full: parseFull(row.full_json),
    createdAt: row.created_at,
    configuredAt: row.configured_at,
    recipe: row.recipe,
    account: row.account,
    status: row.status,
    state,
    progress,
    error: row.error,
    served: servedOf(served),
    revision: row.revision,
    updatedAt: row.updated_at,
  };
};

export const CONNECTION_COLUMNS = `scope, target_id, provider_id,
  connection_id, name, sizes_json, full_json, created_at, configured_at,
  recipe, account, status, state_json, progress_json, error, revision,
  updated_at`;

/** A scope's connections in the order people see them: first one first. */
export const CONNECTION_ORDER = `(connection_id = provider_id) DESC,
  created_at, connection_id`;

/** A connection's envelope, for decrypting its credentials. */
export interface StoredOrbCredentials extends OrbConnectionKey {
  readonly envelope: ConfigValueEnvelope;
}

/**
 * Orb credentials bind the same additional data Orb keys did in
 * `plugin_setting` (plugin `execution`), so a key migration 0084 copied
 * still decrypts, and an envelope can never be replayed in another scope,
 * target, or provider.
 */
const additionalData = (key: OrbConnectionKey) => ({
  // A connection added beside the first binds its own ID too, so one
  // connection's envelope never decrypts as another's.
  ...(connectionIdOf(key) === key.providerId
    ? {}
    : { connectionId: connectionIdOf(key) }),
  // A deployment account's envelope has a kind of its own, so it can never
  // stand in for a person's or workspace's key, or the reverse.
  kind:
    key.scope === "deployment"
      ? "deployment-orb-account-credential"
      : "plugin-credential",
  scope: key.scope,
  targetId: key.targetId,
  pluginId: "execution",
  providerId: key.providerId,
});

export const encryptOrbCredentials = (
  keyring: ConfigEncryptionKeyring,
  key: OrbConnectionKey,
  credentials: OrbProviderCredentials,
) =>
  Effect.runPromise(
    encryptConfigValue(
      keyring,
      additionalData(key),
      JSON.stringify(credentials),
    ),
  );

const decodeCredentials = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrbProviderCredentials),
);

/**
 * The connection's credentials. An Orb key copied from `plugin_setting` is
 * the bare E2B API key it always held.
 */
export const decryptOrbCredentials = async (
  keyring: ConfigEncryptionKeyring,
  stored: StoredOrbCredentials,
): Promise<OrbProviderCredentials> => {
  const plaintext = await Effect.runPromise(
    decryptConfigValue(keyring, additionalData(stored), stored.envelope),
  );
  const decoded = decodeCredentials(plaintext);
  if (Option.isSome(decoded)) return decoded.value;
  if (stored.providerId === "e2b" && /^\S+$/.test(plaintext))
    return { apiKey: plaintext };
  throw new Error("Orb credentials do not decode.");
};

interface EnvelopeRow {
  readonly scope: OrbConnectionScope;
  readonly target_id: string;
  readonly provider_id: string;
  readonly connection_id: string;
  readonly key_version: number;
  readonly value_nonce: string;
  readonly ciphertext: string;
  readonly wrapped_key_nonce: string;
  readonly wrapped_key: string;
}

export const storedCredentialsFromRow = (
  row: EnvelopeRow,
): StoredOrbCredentials => ({
  scope: row.scope,
  targetId: row.target_id,
  providerId: row.provider_id as ExecutionProviderId,
  connectionId: row.connection_id,
  envelope: {
    version: 1,
    keyVersion: row.key_version,
    valueNonce: row.value_nonce,
    ciphertext: row.ciphertext,
    wrappedKeyNonce: row.wrapped_key_nonce,
    wrappedKey: row.wrapped_key,
  },
});

/** One connection with its envelope; undefined when there is none. */
export const findConnection = async (
  db: D1Database,
  key: OrbConnectionKey,
): Promise<
  | {
      readonly connection: OrbConnection;
      readonly stored: StoredOrbCredentials;
    }
  | undefined
> => {
  const row = await db
    .prepare(
      `SELECT ${CONNECTION_COLUMNS}, key_version, value_nonce, ciphertext,
              wrapped_key_nonce, wrapped_key
         FROM orb_connection
        WHERE scope = ? AND target_id = ? AND provider_id = ?
          AND connection_id = ?`,
    )
    .bind(key.scope, key.targetId, key.providerId, connectionIdOf(key))
    .first<OrbConnectionRow & EnvelopeRow>();
  return row === null
    ? undefined
    : {
        connection: connectionFromRow(row),
        stored: storedCredentialsFromRow(row),
      };
};

const progressJson = (preparation: Pick<OrbPreparation, "progress">) =>
  preparation.progress === null ? null : JSON.stringify(preparation.progress);

/** Saving a connection again replaces its credentials and preparation. */
const REPLACE_CONNECTION = `DO UPDATE SET
         name = excluded.name,
         sizes_json = excluded.sizes_json,
         -- New credentials or sizes are checked afresh.
         full_json = NULL,
         envelope_version = 1,
         key_version = excluded.key_version,
         value_nonce = excluded.value_nonce,
         ciphertext = excluded.ciphertext,
         wrapped_key_nonce = excluded.wrapped_key_nonce,
         wrapped_key = excluded.wrapped_key,
         configured_at = excluded.configured_at,
         recipe = excluded.recipe,
         account = excluded.account,
         status = excluded.status,
         state_json = excluded.state_json,
         progress_json = excluded.progress_json,
         error = excluded.error,
         revision = orb_connection.revision + 1,
         updated_at = excluded.updated_at`;

/**
 * Saves credentials and their first preparation step. Saving again
 * replaces both, so earlier preparation never applies to new credentials.
 */
export const putConnectionStatement = (
  db: D1Database,
  key: OrbConnectionKey,
  input: {
    readonly envelope: ConfigValueEnvelope;
    readonly configuredAt: string;
    readonly recipe: string | null;
    readonly preparation: OrbPreparation;
    /** The version new Threads keep using while this one prepares. */
    readonly served?: OrbServedVersion | null;
    /** Its name; null shows the provider's. */
    readonly name?: string | null;
    /** The sizes it offers; null offers every size. */
    readonly sizes?: ReadonlyArray<string> | null;
    /**
     * Adds a connection: an existing one with the key is left as it is
     * (the statement changes no row), never replaced.
     */
    readonly onlyNew?: boolean;
  },
) =>
  db
    .prepare(
      `INSERT INTO orb_connection (
         scope, target_id, provider_id, connection_id, name, sizes_json,
         envelope_version, key_version,
         value_nonce, ciphertext, wrapped_key_nonce, wrapped_key,
         configured_at, recipe, account, status, state_json, progress_json,
         error, revision, updated_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT (scope, target_id, provider_id, connection_id) ${
         input.onlyNew === true ? "DO NOTHING" : REPLACE_CONNECTION
}`,
    )
    .bind(
      key.scope,
      key.targetId,
      key.providerId,
      connectionIdOf(key),
      input.name ?? null,
      input.sizes === undefined || input.sizes === null
        ? null
        : JSON.stringify(input.sizes),
      input.envelope.keyVersion,
      input.envelope.valueNonce,
      input.envelope.ciphertext,
      input.envelope.wrappedKeyNonce,
      input.envelope.wrappedKey,
      input.configuredAt,
      input.recipe,
      input.preparation.account,
      input.preparation.status,
      stateJson(input.preparation.state, input.served ?? null),
      progressJson(input.preparation),
      input.preparation.error,
      input.configuredAt,
      input.configuredAt,
    );

/**
 * Records one preparation step for the credentials it ran on. False when
 * the connection changed since `expected` was read (saved again, removed,
 * or another step won).
 */
export const recordPreparation = async (
  db: D1Database,
  expected: Pick<
    OrbConnection,
    | "scope"
    | "targetId"
    | "providerId"
    | "connectionId"
    | "configuredAt"
    | "revision"
  >,
  recipe: string,
  preparation: OrbPreparation,
  now: string,
  served: OrbServedVersion | null = null,
) =>
  (
    await db
      .prepare(
        `UPDATE orb_connection SET
           recipe = ?, account = ?, status = ?, state_json = ?,
           progress_json = ?, error = ?, revision = revision + 1,
           updated_at = ?
         WHERE scope = ? AND target_id = ? AND provider_id = ?
           AND connection_id = ? AND configured_at = ? AND revision = ?`,
      )
      .bind(
        recipe,
        preparation.account,
        preparation.status,
        stateJson(preparation.state, served),
        progressJson(preparation),
        preparation.error,
        now,
        expected.scope,
        expected.targetId,
        expected.providerId,
        connectionIdOf(expected),
        expected.configuredAt,
        expected.revision,
      )
      .run()
  ).meta.changes === 1;

/**
 * Starts a connection's preparation over at its next step (no recipe), with
 * `served` kept beside its state so new Threads use that version until the
 * new one is ready. Guarded by the connection's revision.
 */
export const restartPreparationRecord = async (
  db: D1Database,
  expected: Pick<
    OrbConnection,
    "scope" | "targetId" | "providerId" | "connectionId" | "revision" | "state"
  >,
  served: OrbServedVersion | null,
  now: string,
) =>
  (
    await db
      .prepare(
        `UPDATE orb_connection SET
           recipe = NULL, status = 'preparing', state_json = ?,
           progress_json = NULL, error = NULL, revision = revision + 1,
           updated_at = ?
         WHERE scope = ? AND target_id = ? AND provider_id = ?
           AND connection_id = ? AND revision = ?`,
      )
      .bind(
        stateJson(expected.state, served),
        now,
        expected.scope,
        expected.targetId,
        expected.providerId,
        connectionIdOf(expected),
        expected.revision,
      )
      .run()
  ).meta.changes === 1;

export const deleteConnectionStatement = (
  db: D1Database,
  key: OrbConnectionKey,
) =>
  db
    .prepare(
      `DELETE FROM orb_connection
        WHERE scope = ? AND target_id = ? AND provider_id = ?
          AND connection_id = ?`,
    )
    .bind(key.scope, key.targetId, key.providerId, connectionIdOf(key));

/** Renames a connection; its credentials and preparation stay. */
export const renameConnectionStatement = (
  db: D1Database,
  key: OrbConnectionKey,
  name: string | null,
) =>
  db
    .prepare(
      `UPDATE orb_connection SET name = ?
        WHERE scope = ? AND target_id = ? AND provider_id = ?
          AND connection_id = ?`,
    )
    .bind(name, key.scope, key.targetId, key.providerId, connectionIdOf(key));

/**
 * How long a size a server refused for capacity shows as full: one
 * refusal (after the create's retries) never blocks a connection's size
 * for long, since a paused or finished Orb frees its room.
 */
export const FULL_FOR_MS = 60_000;

/** The sizes a connection's server refused for capacity within FULL_FOR_MS. */
export const fullSizes = (
  connection: Pick<OrbConnection, "full">,
  now: number = Date.now(),
): ReadonlySet<string> =>
  new Set(
    Object.entries(connection.full).flatMap(([size, at]) =>
      now - Date.parse(at) < FULL_FOR_MS ? [size] : [],
    ),
  );

/**
 * Records that a connection's server refused an Orb of `size` for
 * capacity. It is no preparation step: the revision stays, so preparation
 * is never interrupted, and the connection stays ready.
 */
export const recordFullSize = (
  db: D1Database,
  key: OrbConnectionKey,
  size: string,
  at: string,
) =>
  db
    .prepare(
      `UPDATE orb_connection
          SET full_json = json_set(COALESCE(full_json, '{}'), ?, ?)
        WHERE scope = ? AND target_id = ? AND provider_id = ?
          AND connection_id = ?`,
    )
    .bind(
      `$."${size}"`,
      at,
      key.scope,
      key.targetId,
      key.providerId,
      connectionIdOf(key),
    );
