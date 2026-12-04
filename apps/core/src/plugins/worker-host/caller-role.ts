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
