import { WorkspaceRole, workspaceRoleHasPermission } from "@dx/domain";
import { Option, Schema } from "effect";
import type { PluginInstallRecord } from "./host.js";

/**
 * `ctx.caller.role`: what the person a call acts for may do to the install
 * (wiki/plugin-screens-design.md, "How a screen calls dx"), so a plugin can
 * keep a save to admins.
 * - `owner`: the person of a personal install (a draft is its author's),
 *   or the Thread's owner for a plugin a repository carries.
 * - `admin`: a workspace install's member who may change it
 *   (`integrations:manage`, as the bundle routes check).
 * - `member`: anyone else, such as a member of a shared Thread acting on its
 *   owner's personal install.
 *
 * Example: Priya, a member of Acme, presses Acknowledge on Log Watch's
 * screen; its export reads `{ userId: "usr_priya", role: "member" }`.
 */
export type PluginCallerRole = "owner" | "admin" | "member";

const decodeRole = Schema.decodeUnknownOption(WorkspaceRole);

export const pluginCallerRole = async (
  db: D1Database,
  install: Pick<PluginInstallRecord, "scope" | "targetId">,
  caller: {
    readonly userId: string;
    readonly ownerUserId: string;
    /**
     * The person alone asked for the call: their click on a view or a
     * screen, or a tool call in a response whose every word they wrote and
     * no automation delivered (`soleAuthor`). Any other call is `member`: a
     * response nobody wrote or that read others' words, a webhook, a
     * schedule, or a channel's message runs as the installer or the
     * Thread's owner, who asked for none of them.
     */
    readonly personActed: boolean;
  },
): Promise<PluginCallerRole> => {
  if (!caller.personActed) return "member";
  if (install.scope === "personal")
    return caller.userId === install.targetId ? "owner" : "member";
  if (install.scope === "repository")
    return caller.userId === caller.ownerUserId ? "owner" : "member";
  const row = await db
    .prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
    )
    .bind(install.targetId, caller.userId)
    .first<{ role: string }>();
  const role = decodeRole(row?.role);
  return Option.isSome(role) &&
    workspaceRoleHasPermission(role.value, "integrations:manage")
    ? "admin"
    : "member";
};

/** At most this many characters of a person's name reach a plugin. */
export const PERSON_NAME_CHARS = 128;
/** At most this many characters of a person's handle reach a plugin. */
const PERSON_HANDLE_CHARS = 64;

/**
 * A person's name and handle as dx vouches for them, from their own
 * account: the display name (else the sign-in name) clipped to
 * `PERSON_NAME_CHARS`, and the username lowercased, left out when there is
 * none. The one reading of who a person is, for a function's `ctx.caller`
 * and an object's `caller` alike, so the same person reads the same in both.
 * Example: `{ name: "Ada Lovelace", handle: "ada" }`.
 */
export const personIdentity = async (
  db: D1Database,
  userId: string,
): Promise<{ readonly name?: string; readonly handle?: string }> => {
  const row = await db
    .prepare(
      `SELECT COALESCE(account.display_name, person.name) AS name,
              lower(account.username) AS handle
         FROM "user" person
         LEFT JOIN personal_account account ON account.user_id = person.id
        WHERE person.id = ?
        LIMIT 1`,
    )
    .bind(userId)
    .first<{ name: string | null; handle: string | null }>();
  return {
    ...(row?.name ? { name: row.name.slice(0, PERSON_NAME_CHARS) } : {}),
    ...(row?.handle
      ? { handle: row.handle.slice(0, PERSON_HANDLE_CHARS) }
      : {}),
  };
};

/**
 * `ctx.caller.name` and `ctx.caller.handle`: who the person is
 * (`personIdentity`), so a plugin shows who pressed a button without taking
 * a name from the browser, where any member could send another's. Only for
 * a call the person asked for themselves (`personActed`), as `role` is: a
 * schedule, a webhook, a timer, a channel's message, or a response someone
 * else's words joined names nobody, and reads nothing. Example: Ada presses
 * Acknowledge on Log Watch's schedule; its export reads `{ userId:
 * "usr_ada", role: "admin", name: "Ada Lovelace", handle: "ada" }` and
 * records "@ada".
 */
export const pluginCallerIdentity = async (
  db: D1Database,
  caller: {
    readonly userId: string;
    /** As `pluginCallerRole` takes it: the person alone asked for the call. */
    readonly personActed: boolean;
  },
): Promise<{ readonly name?: string; readonly handle?: string }> =>
  caller.personActed ? personIdentity(db, caller.userId) : {};
