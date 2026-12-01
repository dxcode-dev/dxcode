import { DIRECT_TRIGGER_EVENT, type PluginDirectTrigger } from "@dx/domain";
import { encodeBase64Url } from "../../encoding/base64.js";
import type { Bindings } from "../../http/types.js";

/**
 * Direct triggers (wiki/plugin-platform-direction.md, "Triggers"): dx creates
 * one for each trigger a plugin's manifest declares, with the install, owned
 * by the person the install acts as. Its capability is derived, never
 * stored: `dxt_` and the base64url HMAC-SHA256 of `<trigger id>:<rotated
 * at, epoch ms>` under a key derived from the deployment's auth secret. The
 * row keeps only its SHA-256, as for any trigger, so ingress checks it the
 * same way, a database leak reveals no URL, and the plugin's code can read
 * its URL at any time (`ctx.triggers.url`). Rotating changes `rotated_at`,
 * so the old URL stops at once.
 */

const encoder = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

const signingKey = (secret: string) => {
  let key = keys.get(secret);
  if (key === undefined) {
    key = crypto.subtle
      .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
      .then((base) =>
        crypto.subtle.deriveKey(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: new Uint8Array(),
            info: encoder.encode("dx plugin direct trigger v1"),
          },
          base,
          { name: "HMAC", hash: "SHA-256", length: 256 },
          false,
          ["sign"],
        ),
      );
    keys.set(secret, key);
  }
  return key;
};

/** The deployment secret direct triggers derive from, or undefined. */
export const directTriggerSecret = (
  bindings: Pick<Bindings, "BETTER_AUTH_SECRET">,
) =>
  bindings.BETTER_AUTH_SECRET === undefined ||
  bindings.BETTER_AUTH_SECRET === ""
    ? undefined
    : bindings.BETTER_AUTH_SECRET;

/** Anything shaped like a trigger capability, wherever it appears. */
const CAPABILITY = /dxt_[A-Za-z0-9_-]{43}/g;

/**
 * Text or JSON-able data with every trigger capability masked, for what a
 * plugin logs or throws: a direct trigger's request hands the code its own
 * URL, which holds the capability.
 */
export const redactTriggerCapabilities = <A>(value: A): A => {
  if (typeof value === "string") return value.replace(CAPABILITY, "dxt_…") as A;
  if (value === null || typeof value !== "object") return value;
  try {
    const text = JSON.stringify(value);
    return CAPABILITY.test(text)
      ? (JSON.parse(text.replace(CAPABILITY, "dxt_…")) as A)
      : value;
  } catch {
    return value;
  } finally {
    CAPABILITY.lastIndex = 0;
  }
};

/** A direct trigger's capability: the second segment of its URL. */
export const directTriggerCapability = async (
  secret: string,
  triggerId: string,
  rotatedAt: string,
) =>
  `dxt_${encodeBase64Url(
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        await signingKey(secret),
        encoder.encode(`${triggerId}:${Date.parse(rotatedAt)}`),
      ),
    ),
  )}`;

const sha256Hex = async (text: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

export const directTriggerCapabilityHash = async (
  secret: string,
  triggerId: string,
  rotatedAt: string,
) => sha256Hex(await directTriggerCapability(secret, triggerId, rotatedAt));

/**
 * The statements that make an install's direct triggers match its active
 * version, for the same batch that writes the version: revoke the ones it
 * no longer declares, move the kept ones to this version and the person it
 * acts as, and create the new ones. Nothing changes for queued triggers.
 */
export const directTriggerStatements = async (
  db: D1Database,
  secret: string,
  input: {
    readonly pluginId: string;
    readonly version: string;
    readonly ownerUserId: string;
    /** A workspace install's workspace, which owns its triggers. */
    readonly workspaceId?: string | undefined;
    readonly triggers: ReadonlyArray<PluginDirectTrigger>;
    readonly now: string;
  },
): Promise<ReadonlyArray<D1PreparedStatement>> => {
  const names = JSON.stringify(input.triggers.map(({ name }) => name));
  const created = await Promise.all(
    input.triggers.map(async ({ name }) => {
      const id = `trg_${crypto.randomUUID()}`;
      return db
        .prepare(
          `INSERT INTO plugin_trigger (
             id, owner_user_id, plugin_id, plugin_version, capability_name,
             source, event_type, action_name, idempotent, status,
             capability_hash, hmac_reference_json, created_at, updated_at,
             rotated_at, revoked_at, delivery, scope, workspace_id
           )
           SELECT ?1, ?2, ?3, ?4, ?5, 'webhook', ?6, ?5, 0, 'active', ?7, NULL,
                  ?8, ?8, ?8, NULL, 'direct',
                  CASE WHEN ?9 IS NULL THEN 'personal' ELSE 'workspace' END, ?9
            WHERE NOT EXISTS (
              SELECT 1 FROM plugin_trigger
               WHERE plugin_id = ?3 AND capability_name = ?5
                 AND delivery = 'direct' AND status != 'revoked')`,
        )
        .bind(
          id,
          input.ownerUserId,
          input.pluginId,
          input.version,
          name,
          DIRECT_TRIGGER_EVENT,
          await directTriggerCapabilityHash(secret, id, input.now),
          input.now,
          input.workspaceId ?? null,
        );
    }),
  );
  return [
    revokeDirectTriggers(db, input.pluginId, input.now, names),
    db
      .prepare(
        `UPDATE plugin_trigger
            SET owner_user_id = ?1, plugin_version = ?2, updated_at = ?3
          WHERE plugin_id = ?4 AND delivery = 'direct' AND status != 'revoked'
            AND capability_name IN (SELECT value FROM json_each(?5))`,
      )
      .bind(input.ownerUserId, input.version, input.now, input.pluginId, names),
    ...created,
  ];
};

/**
 * Revokes an install's direct triggers: all of them, or those whose names
 * `keep` (a JSON list) leaves out.
 */
export const revokeDirectTriggers = (
  db: D1Database,
  pluginId: string,
  now: string,
  keep = "[]",
) =>
  db
    .prepare(
      `UPDATE plugin_trigger
          SET status = 'revoked', revoked_at = ?1, updated_at = ?1
        WHERE plugin_id = ?2 AND delivery = 'direct' AND status != 'revoked'
          AND capability_name NOT IN (SELECT value FROM json_each(?3))`,
    )
    .bind(now, pluginId, keep);

/**
 * The URL of an install's direct trigger, for its code: the public origin,
 * the trigger, and its derived capability. Undefined when the install has
 * no such trigger.
 */
export const directTriggerUrl = async (
  bindings: Pick<Bindings, "BETTER_AUTH_SECRET" | "DX_AUTH_URL">,
  db: D1Database,
  pluginId: string,
  name: string,
): Promise<string | undefined> => {
  const secret = directTriggerSecret(bindings);
  if (
    secret === undefined ||
    bindings.DX_AUTH_URL === undefined ||
    !URL.canParse(bindings.DX_AUTH_URL)
  )
    return undefined;
  const row = await db
    .prepare(
      `SELECT id, rotated_at, capability_hash FROM plugin_trigger
        WHERE plugin_id = ? AND capability_name = ? AND delivery = 'direct'
          AND status != 'revoked'
        LIMIT 1`,
    )
    .bind(pluginId, name)
    .first<{ id: string; rotated_at: string; capability_hash: string }>();
  if (row === null) return undefined;
  const capability = await directTriggerCapability(
    secret,
    row.id,
    row.rotated_at,
  );
  // The deployment's secret changed since the URL was made: the derived one
  // would answer 403, so say how to fix it instead of handing it out.
  if ((await sha256Hex(capability)) !== row.capability_hash)
    throw new Error(
      `This plugin's ${name} trigger was made under a deployment secret that has since changed, so dx cannot rebuild its URL. An admin presses New URL on it in Settings → Triggers; the plugin then reads the new URL.`,
    );
  return `${new URL(bindings.DX_AUTH_URL).origin}/api/triggers/${row.id}/${capability}`;
};
