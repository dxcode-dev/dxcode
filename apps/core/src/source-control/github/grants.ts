import { type SourceOwner, sourceAccessDenied } from "../authority.js";
import type {
  GrantLookup,
  LiveSourceGrant,
  MemberGrant,
  SourceControlProvider,
} from "../provider.js";

export interface LiveGrantAuthority {
  readonly installation_id: string;
  readonly grant_status: string;
  readonly installation_status: string;
  readonly entitled: number;
  readonly grant_epoch: number;
  readonly installation_epoch: number;
  readonly policy_revision: number;
}

/**
 * SQL that holds when the grant aliased `grant` reaches the repository row
 * aliased `entitlement` (a `github_installation_repository`): every entitled
 * repository for a grant from installing the App, and only its selected ones
 * for a collaborator's grant on someone else's installation.
 */
export const grantReachesRepositorySql = (
  grant = "grant_row",
  entitlement = "entitlement",
) => `(${grant}.repository_scope = 'installation' OR EXISTS (
  SELECT 1 FROM github_owner_repository_selection AS selection
   WHERE selection.owner_grant_id = ${grant}.id
     AND selection.provider_repository_id = ${entitlement}.provider_repository_id))`;

/**
 * The grant's live state for one repository. With `owner`, only a grant that
 * owner holds answers; without it, the grant id alone selects it.
 */
export const readLiveGrantAuthority = async (
  db: D1Database,
  owner: SourceOwner | undefined,
  grantId: string,
  repositoryId: string,
) =>
  db
    .prepare(`
      SELECT grant_row.installation_id, grant_row.status AS grant_status,
             installation.status AS installation_status,
             CASE WHEN entitlement.entitled = 1
                   AND ${grantReachesRepositorySql()} THEN 1 ELSE 0 END AS entitled,
             COALESCE(grant_epoch.epoch, 1) AS grant_epoch,
             COALESCE(installation_epoch.epoch, 1) AS installation_epoch,
             CASE WHEN grant_row.owner_scope = 'workspace'
               THEN COALESCE(policy.revision, 0) ELSE 0 END AS policy_revision
        FROM github_owner_grant AS grant_row
        JOIN github_installation AS installation
          ON installation.installation_id = grant_row.installation_id
        LEFT JOIN github_installation_repository AS entitlement
          ON entitlement.installation_id = grant_row.installation_id
         AND entitlement.provider_repository_id = ?
        LEFT JOIN github_authorization_epoch AS grant_epoch
          ON grant_epoch.subject_kind = 'owner-grant' AND grant_epoch.subject_id = grant_row.id
        LEFT JOIN github_authorization_epoch AS installation_epoch
          ON installation_epoch.subject_kind = 'installation'
         AND installation_epoch.subject_id = grant_row.installation_id
        LEFT JOIN workspace_policy AS policy
          ON grant_row.owner_scope = 'workspace' AND policy.workspace_id = grant_row.owner_id
       WHERE grant_row.id = ?
         ${owner === undefined ? "" : "AND grant_row.owner_scope = ? AND grant_row.owner_id = ?"}
       LIMIT 1
    `)
    .bind(
      repositoryId,
      grantId,
      ...(owner === undefined ? [] : [owner.scope, owner.id]),
    )
    .first<LiveGrantAuthority>();

export const validateLiveGrantAuthority = (row: LiveGrantAuthority | null) => {
  if (row === null) throw sourceAccessDenied("grant-missing", "reconnect");
  if (row.grant_status !== "active")
    throw sourceAccessDenied(
      row.grant_status === "disconnected"
        ? "grant-disconnected"
        : "connection-reauthorization-required",
      "reconnect",
    );
  if (row.installation_status !== "active")
    throw sourceAccessDenied(
      row.installation_status === "suspended"
        ? "installation-suspended"
        : row.installation_status === "permissions-pending"
          ? "installation-permissions-changed"
          : "installation-removed",
      "reconfigure",
    );
  if (row.entitled !== 1)
    throw sourceAccessDenied("repository-access-removed", "rebind");
  return row;
};

/**
 * A live GitHub grant of the person's whose installation is entitled to the
 * repository.
 */
export const githubMemberGrant = async (
  db: D1Database,
  input: GrantLookup,
): Promise<MemberGrant | null> => {
  const row = await db
    .prepare(`
      SELECT grant_row.id, grant_row.repository_scope
        FROM github_owner_grant AS grant_row
        JOIN github_installation AS installation
          ON installation.installation_id = grant_row.installation_id
        JOIN github_installation_repository AS entitlement
          ON entitlement.installation_id = grant_row.installation_id
         AND entitlement.provider_repository_id = ?
       WHERE grant_row.owner_scope = 'personal' AND grant_row.owner_id = ?
         AND grant_row.status = 'active' AND installation.status = 'active'
         AND entitlement.entitled = 1
         AND ${grantReachesRepositorySql()}
       ORDER BY grant_row.id = ? DESC, grant_row.created_at, grant_row.id
       LIMIT 1
    `)
    .bind(input.repositoryId, input.userId, input.preferredGrantId ?? "")
    .first<{
      id: string;
      repository_scope: "installation" | "selected";
    }>();
  return row === null
    ? null
    : { id: row.id, repositoryScope: row.repository_scope };
};

const githubLiveGrant = async (
  db: D1Database,
  input: GrantLookup & { readonly preferredGrantId: string },
) => {
  const grant = await githubMemberGrant(db, input);
  if (grant === null) return undefined;
  const live = await readLiveGrantAuthority(
    db,
    { scope: "personal", id: input.userId },
    grant.id,
    input.repositoryId,
  );
  if (
    live === null ||
    live.grant_status !== "active" ||
    live.installation_status !== "active" ||
    live.entitled !== 1
  )
    return undefined;
  return {
    grantId: grant.id,
    installationId: live.installation_id,
    authorizationEpoch: Number(live.grant_epoch),
    installationEpoch: Number(live.installation_epoch),
  } satisfies LiveSourceGrant;
};

/**
 * What healing asks GitHub, from D1 alone: the person's live grant to move a
 * binding onto, and whether a grant belongs to a workspace.
 */
export const githubHealing = (db: D1Database) => ({
  liveGrant: (input: GrantLookup & { readonly preferredGrantId: string }) =>
    githubLiveGrant(db, input),
  isWorkspaceGrant: async (grantId: string) =>
    (await db
      .prepare(
        "SELECT 1 AS found FROM github_owner_grant WHERE id = ? AND owner_scope = 'workspace'",
      )
      .bind(grantId)
      .first()) !== null,
});

/**
 * Which of `repositoryIds` the person reaches through their own personal
 * grants (`SourceControlProvider.viewerReaches`), and whether they hold an
 * active personal grant at all: one D1 round trip.
 */
export const githubViewerReaches =
  (db: D1Database): NonNullable<SourceControlProvider["viewerReaches"]> =>
  async (userId, repositoryIds) => {
    const [reached, connected] = await db.batch<Record<string, unknown>>([
      db
        .prepare(`
          SELECT DISTINCT entitlement.provider_repository_id AS repository_id
            FROM github_owner_grant AS grant_row
            JOIN github_installation AS installation
              ON installation.installation_id = grant_row.installation_id
            JOIN github_installation_repository AS entitlement
              ON entitlement.installation_id = grant_row.installation_id
             AND entitlement.provider_repository_id IN (
                   SELECT value FROM json_each(?2))
           WHERE grant_row.owner_scope = 'personal' AND grant_row.owner_id = ?1
             AND grant_row.status = 'active' AND installation.status = 'active'
             AND entitlement.entitled = 1
             AND ${grantReachesRepositorySql()}
        `)
        .bind(userId, JSON.stringify(repositoryIds)),
      db
        .prepare(`
          SELECT 1 AS connected FROM github_owner_grant
           WHERE owner_scope = 'personal' AND owner_id = ?1 AND status = 'active'
           LIMIT 1
        `)
        .bind(userId),
    ]);
    return {
      reaches: new Set(
        (reached?.results ?? []).map(({ repository_id }) =>
          String(repository_id),
        ),
      ),
      connected: (connected?.results.length ?? 0) > 0,
      // Installation entitlements and selections are dx's own record.
      decided: true,
    };
  };
