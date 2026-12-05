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
  /** The repository's provider workspace, which some providers' APIs need. */
  readonly authority_workspace_id: string | null;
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
                authority.provider_repository_id AS authority_repository_id,
                authority.provider_workspace_id AS authority_workspace_id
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
  /** How long a provider's ask may take (`viewerAccess`). */
  deadlineMs?: number,
): Promise<ReadonlyMap<string, ProjectViewerAccess>> => {
  const byProvider = new Map<string, Set<string>>();
  const workspaces = new Map<string, string>();
  for (const row of rows) {
    if (!needsOwn(row, userId)) continue;
    const provider = row.authority_provider as string;
    const repositories = byProvider.get(provider) ?? new Set<string>();
    repositories.add(row.authority_repository_id ?? "");
    byProvider.set(provider, repositories);
    if (row.authority_workspace_id !== null)
      workspaces.set(
        row.authority_repository_id ?? "",
        row.authority_workspace_id,
      );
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
              ...(decidedOnly ? { decidedOnly, workspaces } : {}),
              ...(deadlineMs === undefined ? {} : { deadlineMs }),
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
 * from D1. A Project bound through another member's grant needs the
 * user's own connection that reaches the repository, and only a decided
 * answer counts (`viewerAccess`'s `decidedOnly`): GitHub's installation
 * entitlements decide it from dx's tables; Bitbucket's cannot, so Bitbucket
 * is asked with the user's own token (bitbucket/reach.ts), and its answer
 * kept 10 minutes for a yes and 1 for a no. One read per provider for all
 * of `projectIds` (a page of at most 100), after the Projects are read.
 * Example: a GitHub grant whose installation is entitled to the
 * repository; a Bitbucket repository Bitbucket answers the user's token 200
 * for.
 */
export const projectViewerAccess = async (
  sourceControl: Pick<SourceControlShape, "viewerAccess">,
  db: D1Database,
  userId: string,
  projectIds: ReadonlyArray<string>,
  /**
   * How long the provider may take to answer; a repository it has not
   * answered by then is not available and nothing is kept. The Project
   * routes pass `PROJECT_LIST_REACH_DEADLINE_MS`.
   */
  options: { readonly deadlineMs?: number } = {},
): Promise<ReadonlyMap<string, ProjectViewerAccess>> =>
  accessOf(
    sourceControl,
    userId,
    await accessRows(db, userId, projectIds),
    true,
    options.deadlineMs,
  );

/**
 * How long the Project list waits for Bitbucket to answer whether the
 * viewer reaches another member's repositories, all asked at once. Past
 * it, an unanswered repository shows as not reachable, is not kept, and is
 * asked again on the next read; the list never waits on a hung provider.
 */
export const PROJECT_LIST_REACH_DEADLINE_MS = 3_000;

/**
 * Whether `userId` could start a Thread in the Project themselves: they
 * reach it, and its source binding serves them (`projectViewerAccess`'s
 * `threads` is available). Nobody (undefined), as for a response no person
 * wrote, qualifies only where the binding needs no one's own connection:
 * no binding, or a workspace-owned one. Only a decided reach counts
 * (`viewerAccess`'s `decidedOnly`): GitHub's installation entitlements
 * decide it from dx's tables; Bitbucket's tables cannot, so Bitbucket is
 * asked with the person's own token (bitbucket/reach.ts, kept 10 minutes
 * for a yes and 1 for a no), and an unanswered ask counts as not reached.
 * Example: Acme's Payments, bound through Alice's personal GitHub grant,
 * qualifies for Alice and for Bob only once his own grant reaches the
 * repository, never for nobody; bound through Alice's Bitbucket connection,
 * it qualifies for Bob once Bitbucket answers his token 200.
 */
export const mayStartThreadIn = async (
  sourceControl: Pick<
    SourceControlShape,
    "refreshMemberGrants" | "viewerAccess"
  >,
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
    (await projectThreadsAccess(sourceControl, db, userId, projectId))
      .status === "available"
  );
};

/**
 * "May `userId` start a Thread in this Project, as far as its repository
 * goes", for the Project picker (`projectViewerAccessWithCollaborators`,
 * the same answer for a page) and create_thread's actor
 * (`mayStartThreadIn`). For another member's personal binding it asks the
 * provider's `viewerReaches` with `ask`, the question source admission
 * also asks before it admits a Thread (source-control/admission.ts: the
 * create route, a channel message's Thread, a plugin's, a child's), so the
 * four places answer alike. A Project not found, or with no binding, is
 * available here; whether the user reaches the Project is asked apart.
 * Example: Acme's Warehouse, bound through Ada's Bitbucket connection, is
 * `no-repository-access` for Ben while Bitbucket answers his token 404,
 * in all four places.
 */
export const projectThreadsAccess = async (
  sourceControl: Pick<
    SourceControlShape,
    "refreshMemberGrants" | "viewerAccess"
  >,
  db: D1Database,
  userId: string,
  projectId: string,
): Promise<ProjectViewerAccess["threads"]> =>
  (
    await projectViewerAccessWithCollaborators(sourceControl, db, userId, [
      projectId,
    ])
  ).get(projectId)?.threads ?? { status: "available" };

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
  options: { readonly deadlineMs?: number } = {},
) => {
  const access = await projectViewerAccess(
    sourceControl,
    db,
    userId,
    projectIds,
    options,
  );
  const providers = new Set(
    [...access.values()].flatMap((entry) =>
      entry.threads.status === "no-repository-access"
        ? [entry.threads.provider]
        : [],
    ),
  );
  if (providers.size === 0) return access;
  let refreshed = false;
  for (const provider of providers)
    if (
      await sourceControl.refreshMemberGrants({
        provider,
        userId,
        missing: false,
      })
    )
      refreshed = true;
  // A provider with no grants from others' connections (Bitbucket) has
  // nothing a second read would find.
  if (!refreshed) return access;
  return projectViewerAccess(sourceControl, db, userId, projectIds, options);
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
