import { PROJECTLESS_PROJECT_NAME } from "@dx/domain";

/**
 * The Projects a plugin install reaches: every live Project of a workspace
 * install's workspace, or a personal install's person's own Projects (none
 * in a workspace). One rule for a Project a plugin names, whether a person
 * picked it in the install's settings or the plugin passes it when it opens
 * a Thread from a conversation.
 *
 * Example: Acme's Slack install reaches Acme's `api-server` and `web`, and
 * not Priya's personal `notes`, though Priya is an Acme member.
 */
export interface InstallReach {
  readonly scope: "personal" | "workspace";
  /** The workspace's id, or the person's. */
  readonly id: string;
}

export interface ReachableProject {
  readonly id: string;
  readonly name: string;
}

/** The longest list Settings offers; a workspace has fewer in practice. */
const MAX_LISTED = 500;

// dx's own "No Project" (PROJECTLESS_PROJECT_NAME), which holds Threads
// with no Project, is no Project to pick.
const reachSql = `deleted_at IS NULL AND name <> ?3 AND (
     (?1 = 'workspace' AND workspace_id = ?2)
  OR (?1 = 'personal' AND workspace_id IS NULL AND owner_user_id = ?2))`;

/** The Projects the install reaches, by name. */
export const installProjects = async (
  db: D1Database,
  reach: InstallReach,
): Promise<ReadonlyArray<ReachableProject>> => {
  const rows = await db
    .prepare(
      `SELECT id, name FROM projects WHERE ${reachSql}
        ORDER BY name COLLATE NOCASE, id LIMIT ?4`,
    )
    .bind(reach.scope, reach.id, PROJECTLESS_PROJECT_NAME, MAX_LISTED)
    .all<ReachableProject>();
  return rows.results;
};

/** Ids per read: D1 binds at most 100 parameters to one statement. */
const BATCH = 90;

/** Of `projectIds`, the ones the install reaches. */
export const installReachedProjects = async (
  db: D1Database,
  reach: InstallReach,
  projectIds: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> => {
  const ids = [...new Set(projectIds)];
  const reached = new Set<string>();
  for (let start = 0; start < ids.length; start += BATCH) {
    const batch = ids.slice(start, start + BATCH);
    const rows = await db
      .prepare(
        `SELECT id FROM projects WHERE ${reachSql}
            AND id IN (${batch.map((_, index) => `?${index + 4}`).join(", ")})`,
      )
      .bind(reach.scope, reach.id, PROJECTLESS_PROJECT_NAME, ...batch)
      .all<{ id: string }>();
    for (const { id } of rows.results) reached.add(id);
  }
  return reached;
};
