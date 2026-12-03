import type { ProjectViewerAccess } from "@dx/api";
import { activeMemberSql } from "../settings/members/membership-sql.js";
import {
  type SourceControlShape,
  viewerAccessColumns,
} from "../source-control/source-control.js";

interface AccessRow {
  readonly id: string;
  readonly can_manage: number;
  readonly authority_provider: string | null;
  readonly authority_owner_scope: string | null;
  readonly authority_owner_id: string | null;
  /** The viewer's own connection, as `viewerAccessColumns` reads it. */
  readonly [column: string]: unknown;
}

/** The viewer's own connection to a Project's provider, as columns. */
const viewerSource = viewerAccessColumns(
  "?1",
  "authority.provider_repository_id",
);

const BATCH = 50;

/**
 * Computes whether the user can manage each Project and start Threads in it,
 * from local D1 state only (no provider calls). A Project bound through
 * another member's grant needs the user's own connection that reaches the
 * repository, as the provider's own tables say (`viewerAccessColumns`).
 * Example: a GitHub grant whose installation is entitled to the repository.
 */
export const projectViewerAccess = async (
  db: D1Database,
  userId: string,
  projectIds: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, ProjectViewerAccess>> => {
  const access = new Map<string, ProjectViewerAccess>();
  for (let index = 0; index < projectIds.length; index += BATCH) {
    const ids = projectIds.slice(index, index + BATCH);
    const result = await db
      .prepare(
        `SELECT project.id,
                CASE WHEN project.workspace_id IS NULL
                       OR (${activeMemberSql("project.workspace_id", "?1")}
                         AND (project.owner_user_id = ?1 OR EXISTS (
                           SELECT 1 FROM member
                            WHERE member.userId = ?1
                              AND member.organizationId = project.workspace_id
                              AND member.role IN ('owner', 'admin'))))
                     THEN 1 ELSE 0 END AS can_manage,
                authority.provider AS authority_provider,
                authority.owner_scope AS authority_owner_scope,
                authority.owner_id AS authority_owner_id${viewerSource.sql}
           FROM projects AS project
           LEFT JOIN project_repository AS repository
             ON repository.project_id = project.id
           LEFT JOIN project_source_authority AS authority
             ON authority.project_id = repository.project_id
            AND authority.binding_revision = repository.binding_revision
            AND authority.provenance = 'live-grant'
          WHERE project.id IN (${ids.map((_, position) => `?${position + 2}`).join(", ")})`,
      )
      .bind(userId, ...ids)
      .all<AccessRow>();
    for (const row of result.results) {
      const provider = row.authority_provider;
      const source =
        provider === null ||
        // A workspace-owned grant serves every active member.
        row.authority_owner_scope === "workspace" ||
        row.authority_owner_id === userId
          ? "available"
          : viewerSource.access(row, provider);
      const threads: ProjectViewerAccess["threads"] =
        provider === null || source === "available"
          ? { status: "available" }
          : {
              status: source,
              // Only a provider that registers its SQL reaches here.
              provider: provider as Extract<
                ProjectViewerAccess["threads"],
                { readonly provider: unknown }
              >["provider"],
            };
      access.set(row.id, { canManage: row.can_manage === 1, threads });
    }
  }
  return access;
};

/**
 * `projectViewerAccess`, after refreshing the user's grants from others'
 * connections (`SourceControl.refreshMemberGrants`) for each provider whose
 * Project shows no repository access: a GitHub collaborator on a teammate's
 * repository then sees it as available.
 */
export const projectViewerAccessWithCollaborators = async (
  sourceControl: Pick<SourceControlShape, "refreshMemberGrants">,
  db: D1Database,
  userId: string,
  projectIds: ReadonlyArray<string>,
) => {
  const access = await projectViewerAccess(db, userId, projectIds);
  const providers = new Set(
    [...access.values()].flatMap((entry) =>
      entry.threads.status === "no-repository-access"
        ? [entry.threads.provider]
        : [],
    ),
  );
  if (providers.size === 0) return access;
  for (const provider of providers)
    await sourceControl.refreshMemberGrants({
      provider,
      userId,
      missing: false,
    });
  return projectViewerAccess(db, userId, projectIds);
};
