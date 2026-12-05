import type { ProjectViewerAccess } from "@dx/api";
import { PROJECTLESS_PROJECT_NAME } from "@dx/domain";
import { activeMemberSql } from "../settings/members/membership-sql.js";
import type {
  SourceControlShape,
  ViewerSourceAccess,
} from "../source-control/source-control.js";

interface AccessRow {
  readonly id: string;
  readonly can_manage: number;
  readonly authority_provider: string | null;
  readonly authority_owner_scope: string | null;
  readonly authority_owner_id: string | null;
  readonly authority_repository_id: string | null;
  /** The user reaches the Project: their own, or their workspace's. */
  readonly reaches: number;
}

const BATCH = 50;

/** Each Project's management and binding, read for `userId` (null: nobody). */
const accessRows = async (
  db: D1Database,
  userId: string | null,
  projectIds: ReadonlyArray<string>,
) => {
  const rows: AccessRow[] = [];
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
                CASE WHEN (project.workspace_id IS NULL
                           AND project.owner_user_id = ?1)
                       OR (project.workspace_id IS NOT NULL
                           AND ${activeMemberSql("project.workspace_id", "?1")})
                     THEN 1 ELSE 0 END AS reaches,
                authority.provider AS authority_provider,
                authority.owner_scope AS authority_owner_scope,
                authority.owner_id AS authority_owner_id,
                authority.provider_repository_id AS authority_repository_id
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
    rows.push(...result.results);
  }
  return rows;
};

/**
 * A Project bound through another member's personal grant needs the
 * viewer's own connection: a workspace-owned grant serves every active
 * member, and the viewer's own grant is theirs. Nobody (null) has no
 * connection, so every personal grant needs one.
 */
const needsOwn = (row: AccessRow, userId: string | null) =>
  row.authority_provider !== null &&
  row.authority_owner_scope !== "workspace" &&
  row.authority_owner_id !== userId;

/** `projectViewerAccess` for rows already read. */
const accessOf = async (
  sourceControl: Pick<SourceControlShape, "viewerAccess">,
  userId: string,
  rows: ReadonlyArray<AccessRow>,
  /** Count a reach dx's tables cannot decide as none (`viewerAccess`). */
  decidedOnly = false,
): Promise<ReadonlyMap<string, ProjectViewerAccess>> => {
  const byProvider = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!needsOwn(row, userId)) continue;
    const provider = row.authority_provider as string;
    const repositories = byProvider.get(provider) ?? new Set<string>();
    repositories.add(row.authority_repository_id ?? "");
    byProvider.set(provider, repositories);
  }
  const viewer = new Map(
    await Promise.all(
      [...byProvider].map(
        async ([provider, repositoryIds]) =>
          [
            provider,
            await sourceControl.viewerAccess({
              provider,
              userId,
              repositoryIds: [...repositoryIds],
              ...(decidedOnly ? { decidedOnly } : {}),
            }),
          ] as const,
      ),
    ),
  );
  const access = new Map<string, ProjectViewerAccess>();
  for (const row of rows) {
    const provider = row.authority_provider;
    const source: ViewerSourceAccess =
      provider === null || !needsOwn(row, userId)
        ? "available"
        : (viewer.get(provider)?.get(row.authority_repository_id ?? "") ??
          (decidedOnly ? "no-repository-access" : "available"));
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
  return access;
};

/**
 * Computes whether the user can manage each Project and start Threads in it,
 * from local D1 state only (no provider calls). A Project bound through
 * another member's grant needs the user's own connection that reaches the
 * repository, as the provider's own tables say: source control reads them
 * (`SourceControlShape.viewerAccess`), one read per provider for all of
 * `projectIds` (a page of at most 100), after the Projects are read. Example: a GitHub grant whose installation is entitled
 * to the repository.
 */
export const projectViewerAccess = async (
  sourceControl: Pick<SourceControlShape, "viewerAccess">,
  db: D1Database,
  userId: string,
  projectIds: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, ProjectViewerAccess>> =>
  accessOf(sourceControl, userId, await accessRows(db, userId, projectIds));

/**
 * Whether `userId` could start a Thread in the Project themselves: they
 * reach it, and its source binding serves them (`projectViewerAccess`'s
 * `threads` is available). Nobody (undefined), as for a response no person
 * wrote, qualifies only where the binding needs no one's own connection:
 * no binding, or a workspace-owned one. Only a reach dx's own tables decide
 * counts (`viewerAccess`'s `decidedOnly`): GitHub's installation
 * entitlements do, Bitbucket's "any active connection" does not, so another
 * member's Bitbucket binding never qualifies. Example: Acme's Payments,
 * bound through Alice's personal GitHub grant, qualifies for Alice and for
 * Bob only once his own grant reaches the repository, never for nobody; the
 * same Project bound through Alice's Bitbucket connection qualifies only
 * for Alice.
 */
export const mayStartThreadIn = async (
  sourceControl: Pick<SourceControlShape, "viewerAccess">,
  db: D1Database,
  userId: string | undefined,
  projectId: string,
): Promise<boolean> => {
  const rows = await accessRows(db, userId ?? null, [projectId]);
  const row = rows[0];
  if (row === undefined) return false;
  if (userId === undefined) return !needsOwn(row, null);
  if (row.reaches !== 1) return false;
  return (
    (await accessOf(sourceControl, userId, rows, true)).get(projectId)?.threads
      .status === "available"
  );
};

/**
 * `projectViewerAccess`, after refreshing the user's grants from others'
 * connections (`SourceControl.refreshMemberGrants`) for each provider whose
 * Project shows no repository access: a GitHub collaborator on a teammate's
 * repository then sees it as available.
 */
export const projectViewerAccessWithCollaborators = async (
  sourceControl: Pick<
    SourceControlShape,
    "refreshMemberGrants" | "viewerAccess"
  >,
  db: D1Database,
  userId: string,
  projectIds: ReadonlyArray<string>,
) => {
  const access = await projectViewerAccess(
    sourceControl,
    db,
    userId,
    projectIds,
  );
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
  return projectViewerAccess(sourceControl, db, userId, projectIds);
};

/**
 * The live Projects a message's Project name picks among: those of one
 * workspace (`workspaceId`) while the user is its active member, the
 * user's private ones (null), or both (`workspaceId` with `privateToo`, for
 * a direct message to a workspace's install): what a new Thread's owner
 * reaches, as `threadProjectReachableSql` says. A name equal to `name`,
 * ignoring case, is the only answer when there is one; otherwise every
 * name containing it, in name order, at most `limit`. Names are unique
 * ignoring case within each of those sets (a unique index per owner's
 * private Projects and per workspace), so an equal name is one Project per
 * set. With `privateToo` the user's own wins a name both sets have (the
 * architecture Thread's decision of 12-04): the equal name answers only
 * it, and a name containing the text is listed once, as the user's own,
 * since naming it then opens that one.
 *
 * Example: in a workspace with `web-app`, `web-site`, and `api`, `web`
 * answers both `web-…` Projects, `API` answers `api`, and `docs` nothing;
 * with `privateToo` and a private `api`, `api` answers the private one.
 */
export const projectsNamed = async (
  db: D1Database,
  query: {
    readonly userId: string;
    readonly workspaceId: string | null;
    readonly privateToo?: boolean;
    readonly name: string;
    readonly limit: number;
  },
): Promise<ReadonlyArray<{ readonly id: string; readonly name: string }>> => {
  const sets = [
    ...(query.workspaceId === null
      ? []
      : [`project.workspace_id = ?2 AND ${activeMemberSql("?2", "?1")}`]),
    ...(query.workspaceId === null || query.privateToo === true
      ? ["project.workspace_id IS NULL AND project.owner_user_id = ?1"]
      : []),
  ];
  // One indexed SELECT per set, so neither reads the whole table.
  const among = (match: string) =>
    `SELECT id, name, private FROM (${sets
      .map(
        (set) => `SELECT project.id, project.name,
                         project.workspace_id IS NULL AS private
                    FROM projects AS project
                   WHERE ${set}
                     AND project.deleted_at IS NULL
                     AND project.name != ?3
                     AND ${match}`,
      )
      .join(" UNION ALL ")})
      ORDER BY name COLLATE NOCASE, private DESC, id
      LIMIT ?5`;
  const find = (match: string, text: string) =>
    db
      .prepare(among(match))
      .bind(
        query.userId,
        query.workspaceId,
        PROJECTLESS_PROJECT_NAME,
        text,
        query.limit,
      )
      .all<{ id: string; name: string }>()
      .then(({ results }) => {
        // The user's own comes first of two that read the same, and wins.
        const seen = new Set<string>();
        return results
          .filter((row) => {
            const key = row.name.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .map(({ id, name }) => ({ id, name }));
      });
  const equal = await find("project.name = ?4 COLLATE NOCASE", query.name);
  if (equal.length > 0) return equal;
  // LIKE ignores ASCII case; its wildcards in the name are literal.
  return find(
    "project.name LIKE ?4 ESCAPE '\\'",
    `%${query.name.replace(/[\\%_]/g, (character) => `\\${character}`)}%`,
  );
};
