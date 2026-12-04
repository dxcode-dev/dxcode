import type {
  PluginBundleSecretData,
  PluginBundleSecretExposure,
} from "@dx/api";
import {
  type PluginSecretSource,
  PROJECTLESS_PROJECT_NAME,
  pluginSecretSource,
  type StoredPluginBundle,
} from "@dx/domain";
import { operationAuditAction } from "@dxcode/plugin-api";
import { insertPluginAudit } from "../../../plugins/audit/audit.js";
import {
  deleteInstallSecret,
  listInstallSecrets,
  putInstallSecret,
} from "../../../plugins/secrets/install-secrets.js";
import type { ConfigEncryptionKeyring } from "../../config-encryption.js";
import { PluginBundleRejected } from "./errors.js";
import { otherSecretReaders, secretReferences } from "./secret-move.js";

/**
 * The secrets a plugin install holds itself, as its card shows them: each
 * name the manifest marks `{ name, from }`, whether a value is stored, and
 * every other place the same name is set as an enabled secret or variable.
 * Such a place still hands the value to Thread commands, which is what
 * holding it in the install avoids, so the card warns until it is removed.
 * Written once for any plugin.
 *
 * Example: after the Slack plugin moves its signing secret into its
 * install, Acme's card says "SLACK_SIGNING_SECRET is also a workspace
 * secret in Acme, so every Thread's commands receive it. Remove it."
 */

/** Whose install it is, and who is looking. */
export interface SecretsViewer {
  readonly scope: "personal" | "workspace";
  /** The person (personal) or the workspace (workspace). */
  readonly targetId: string;
  /** The signed-in person, whose own personal secrets are checked. */
  readonly userId: string;
}

const markedSecrets = (bundle: StoredPluginBundle) => {
  const permissions = bundle.manifest.code?.permissions;
  if (permissions === undefined) return [];
  return permissions.secrets.flatMap((name) => {
    const from = pluginSecretSource(permissions, name);
    return from === undefined ? [] : [{ name, from }];
  });
};

/** The marked name's source, or a rejection naming what may be changed. */
const markedSource = (
  bundle: StoredPluginBundle,
  name: string,
): PluginSecretSource => {
  const found = markedSecrets(bundle).find((secret) => secret.name === name);
  if (found === undefined)
    throw new PluginBundleRejected({
      reason: `${bundle.manifest.name} holds no secret named ${name}: its manifest marks none so.`,
    });
  return found.from;
};

interface ExposureRow {
  readonly id: string;
  readonly name: string;
  readonly scope: "workspace" | "project" | "personal";
  readonly label: string | null;
  readonly project_id: string | null;
}

/**
 * Every enabled environment variable (secret or not) with one of these
 * names that a Thread of this install's reach receives: for a workspace
 * install, the workspace's, its Projects', and the viewer's own; for a
 * personal install, the person's own, their Projects', and their
 * workspaces'. Other members' personal secrets are theirs to see.
 */
const exposures = async (
  db: D1Database,
  viewer: SecretsViewer,
  names: ReadonlyArray<string>,
): Promise<ReadonlyArray<ExposureRow>> => {
  if (names.length === 0) return [];
  // ?3 is the projectless placeholder's name: another member's is theirs.
  const list = names.map((_, index) => `?${index + 4}`).join(", ");
  const sql =
    viewer.scope === "workspace"
      ? `SELECT v.id, v.name, 'workspace' AS scope, o.name AS label, NULL AS project_id
           FROM environment_variable v
           JOIN organization o ON o.id = v.target_id
          WHERE v.scope = 'workspace' AND v.target_id = ?1 AND v.enabled = 1
            AND v.name IN (${list})
         UNION ALL
         SELECT v.id, v.name, 'project', p.name, p.id
           FROM environment_variable v
           JOIN projects p ON p.id = v.target_id
          WHERE v.scope = 'project' AND v.enabled = 1
            AND p.workspace_id = ?1 AND p.deleted_at IS NULL
            AND (p.name <> ?3 OR p.owner_user_id = ?2)
            AND v.name IN (${list})
         UNION ALL
         SELECT v.id, v.name, 'personal', NULL, NULL
           FROM environment_variable v
          WHERE v.scope = 'personal' AND v.target_id = ?2 AND v.enabled = 1
            AND v.name IN (${list})`
      : `SELECT v.id, v.name, 'personal' AS scope, NULL AS label, NULL AS project_id
           FROM environment_variable v
          WHERE v.scope = 'personal' AND v.target_id = ?1 AND v.enabled = 1
            AND v.name IN (${list})
         UNION ALL
         SELECT v.id, v.name, 'project', p.name, p.id
           FROM environment_variable v
           JOIN projects p ON p.id = v.target_id
          WHERE v.scope = 'project' AND v.enabled = 1
            AND p.owner_user_id = ?1 AND p.deleted_at IS NULL
            AND v.name IN (${list})
         UNION ALL
         SELECT v.id, v.name, 'workspace', o.name, NULL
           FROM environment_variable v
           JOIN organization o ON o.id = v.target_id
           JOIN member m ON m.organizationId = o.id
          WHERE v.scope = 'workspace' AND m.userId = ?1 AND v.enabled = 1
            AND v.name IN (${list})`;
  const rows = await db
    .prepare(sql)
    .bind(viewer.targetId, viewer.userId, PROJECTLESS_PROJECT_NAME, ...names)
    .all<ExposureRow>();
  return rows.results;
};

/** Who changed a secret from Settings, for the plugin's audit. */
export interface SecretAudit {
  readonly userId: string;
  readonly requestId: string;
}

/**
 * A row in the plugin's audit for a person entering or deleting one of its
 * secrets, as `ctx.secrets.set` writes one for the code: the name, never
 * the value.
 */
const auditSecret = (
  db: D1Database,
  bundle: StoredPluginBundle,
  name: string,
  action: "secrets.set" | "secrets.delete",
  audit: SecretAudit,
) =>
  insertPluginAudit(db, {
    pluginId: bundle.id,
    pluginName: bundle.name,
    pluginVersion: bundle.version,
    scope: bundle.target.scope,
    ownerUserId: audit.userId,
    action,
    target: name,
    outcome: "success",
    detail: { by: "settings" },
    requestId: audit.requestId,
  });

/** The install's own secrets, each with where else its name is set. */
export const readPluginSecrets = async (
  db: D1Database,
  bundle: StoredPluginBundle,
  viewer: SecretsViewer,
): Promise<ReadonlyArray<PluginBundleSecretData>> => {
  const marked = markedSecrets(bundle);
  const stored = await listInstallSecrets(db, bundle.id);
  // Values kept under a name this version no longer marks: nothing reads
  // them, so the card offers only Clear.
  const unused = stored
    .filter((row) => !marked.some(({ name }) => name === row.name))
    .map(
      (row): PluginBundleSecretData => ({
        name: row.name,
        from: row.source,
        set: true,
        unused: true,
        updatedAt: row.updatedAt,
        alsoSet: [],
      }),
    );
  if (marked.length === 0) return unused;
  const readers = await otherSecretReaders(
    db,
    { scope: viewer.scope, id: viewer.targetId } as never,
    bundle.id,
    marked.map(({ name }) => name),
  );
  const [elsewhere] = await Promise.all([
    exposures(
      db,
      viewer,
      marked.map(({ name }) => name),
    ),
  ]);
  const references = await secretReferences(
    db,
    elsewhere.map(({ id }) => id),
  );
  const current = marked.map(({ name, from }) => {
    const entry = stored.find(
      (secret) => secret.name === name && secret.source === from,
    );
    return {
      name,
      from,
      set: entry !== undefined,
      ...(entry === undefined ? {} : { updatedAt: entry.updatedAt }),
      alsoSet: elsewhere
        .filter((row) => row.name === name)
        .map(
          (row): PluginBundleSecretExposure => ({
            scope: row.scope,
            ...(row.label === null ? {} : { name: row.label }),
            ...(row.project_id === null ? {} : { projectId: row.project_id }),
            // The install's own scope: other plugins, triggers, and MCP
            // servers there may still read it.
            ...(row.scope === viewer.scope &&
            [...(readers.get(name) ?? []), ...(references.get(row.id) ?? [])]
              .length > 0
              ? {
                  readBy: [
                    ...(readers.get(name) ?? []),
                    ...(references.get(row.id) ?? []),
                  ],
                }
              : {}),
          }),
        ),
    };
  });
  return [...current, ...unused];
};

/**
 * Stores a value someone who may change the install entered for a marked
 * name: an `admin` name, which only they enter, or an `install` name, which
 * the code also writes. Example: a self-hosted Slack install with its own
 * Slack app pastes its bot token; dx's hosted one gets it from Slack.
 */
export const writePluginSecret = async (
  db: D1Database,
  keyring: ConfigEncryptionKeyring,
  bundle: StoredPluginBundle,
  name: string,
  value: string,
  audit: SecretAudit,
) => {
  const source = markedSource(bundle, name);
  await putInstallSecret(
    db,
    keyring,
    { pluginId: bundle.id, name, source },
    value,
    { now: new Date().toISOString(), userId: audit.userId },
  );
  await auditSecret(
    db,
    bundle,
    name,
    operationAuditAction("secrets.set"),
    audit,
  );
};

/**
 * Deletes a secret the install holds, whoever wrote it, including one kept
 * under a name its version no longer marks.
 */
export const removePluginSecret = async (
  db: D1Database,
  bundle: StoredPluginBundle,
  name: string,
  audit: SecretAudit,
) => {
  const deleted = await deleteInstallSecret(db, { pluginId: bundle.id, name });
  if (!deleted) markedSource(bundle, name);
  await auditSecret(
    db,
    bundle,
    name,
    operationAuditAction("secrets.delete"),
    audit,
  );
};
