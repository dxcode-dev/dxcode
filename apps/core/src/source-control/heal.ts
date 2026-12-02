import { SourceControlAccessDenied } from "@dx/domain";
import type {
  GrantLookup,
  LiveSourceGrant,
  SourceControlProvider,
} from "./provider.js";

/** The adapter a stored provider id names, as far as healing asks it. */
export type HealingAdapterFor = (
  provider: string,
) => Pick<SourceControlProvider, "liveGrant" | "isWorkspaceGrant"> | undefined;

/**
 * The member's own connection that can reach a workspace Project's
 * repository, as the provider decides it: a live GitHub grant whose
 * installation is entitled to it, or the member's live Bitbucket connection
 * (Bitbucket decides repository access).
 */
export const memberSourceGrant = (
  input: GrantLookup & { readonly provider: SourceControlProvider },
) => input.provider.memberGrant(input);

const sameGrant = (
  live: LiveSourceGrant,
  row: Record<string, string | number | null>,
) =>
  live.grantId === row.owner_grant_id &&
  live.installationId === row.installation_id &&
  live.authorizationEpoch === Number(row.authorization_epoch) &&
  live.installationEpoch === Number(row.installation_epoch);

const moveProjectBinding = (
  db: D1Database,
  projectId: string,
  from: string,
  to: LiveSourceGrant,
) =>
  db
    .prepare(`
      UPDATE project_source_authority
         SET owner_grant_id = ?, installation_id = ?, authorization_epoch = ?,
             installation_epoch = ?, updated_at = ?
       WHERE project_id = ? AND owner_grant_id = ?
    `)
    .bind(
      to.grantId,
      to.installationId,
      to.authorizationEpoch,
      to.installationEpoch,
      new Date().toISOString(),
      projectId,
      from,
    );

/**
 * Keeps a personal Project binding usable while its owner can still reach the
 * repository: after a disconnect and reconnect, a reconnect with another
 * account, a reinstalled GitHub App, or epochs that moved without revoking
 * anything, the binding moves to the owner's live connection. The repository
 * never changes; a user with no live connection to it is still refused.
 */
export const healProjectSourceAuthority = async (
  db: D1Database,
  adapterFor: HealingAdapterFor,
  projectId: string,
  userId: string,
) => {
  const row = await db
    .prepare(`
      SELECT provider, owner_grant_id, installation_id, provider_repository_id,
             authorization_epoch, installation_epoch
        FROM project_source_authority
       WHERE project_id = ? AND owner_scope = 'personal' AND owner_id = ?
         AND provenance = 'live-grant' AND source_health = 'available'
         AND owner_grant_id IS NOT NULL
    `)
    .bind(projectId, userId)
    .first<Record<string, string | number | null>>();
  if (row === null) return false;
  const provider = adapterFor(String(row.provider));
  if (provider === undefined) return false;
  const live = await provider.liveGrant({
    userId,
    repositoryId: String(row.provider_repository_id),
    preferredGrantId: String(row.owner_grant_id),
  });
  if (live === undefined || sameGrant(live, row)) return false;
  return moveProjectBinding(db, projectId, String(row.owner_grant_id), live)
    .run()
    .then(
      (result) => result.meta.changes === 1,
      () => false,
    );
};

/**
 * The Thread form of `healProjectSourceAuthority`: the Thread's captured
 * authority, and its Project's binding when the Thread's owner owns it and it
 * used the same connection, move together to the owner's live connection to
 * the same repository.
 */
export const healThreadSourceAuthority = async (
  db: D1Database,
  adapterFor: HealingAdapterFor,
  threadId: string,
) => {
  const row = await db
    .prepare(`
      SELECT thread.owner_user_id, thread.project_id, snapshot.provider,
             authority.owner_grant_id, authority.installation_id,
             authority.provider_repository_id, authority.authorization_epoch,
             authority.installation_epoch
        FROM threads AS thread
        JOIN thread_source_snapshot AS snapshot ON snapshot.thread_id = thread.id
        JOIN thread_source_authority AS authority ON authority.thread_id = thread.id
       WHERE thread.id = ? AND thread.lifecycle_state = 'active'
    `)
    .bind(threadId)
    .first<Record<string, string | number | null>>();
  if (row === null) return false;
  const provider = adapterFor(String(row.provider));
  if (provider === undefined) return false;
  const userId = String(row.owner_user_id);
  const from = String(row.owner_grant_id);
  // A workspace grant follows its workspace binding, never a person.
  if (await provider.isWorkspaceGrant(from)) return false;
  const live = await provider.liveGrant({
    userId,
    repositoryId: String(row.provider_repository_id),
    preferredGrantId: from,
  });
  if (live === undefined || sameGrant(live, row)) return false;
  // Best effort: a refused or failed move leaves the authority as it was, and
  // the caller's own check then reports why.
  return db
    .batch([
      db
        .prepare(`
        UPDATE thread_source_authority
           SET owner_grant_id = ?, installation_id = ?, authorization_epoch = ?,
               installation_epoch = ?
         WHERE thread_id = ? AND owner_grant_id = ?
      `)
        .bind(
          live.grantId,
          live.installationId,
          live.authorizationEpoch,
          live.installationEpoch,
          threadId,
          from,
        ),
      db
        .prepare(`
        UPDATE project_source_authority
           SET owner_grant_id = ?, installation_id = ?, authorization_epoch = ?,
               installation_epoch = ?, updated_at = ?
         WHERE project_id = ? AND owner_grant_id = ? AND owner_scope = 'personal'
           AND owner_id = ? AND provenance = 'live-grant'
           AND provider_repository_id = ?
      `)
        .bind(
          live.grantId,
          live.installationId,
          live.authorizationEpoch,
          live.installationEpoch,
          new Date().toISOString(),
          row.project_id,
          from,
          userId,
          row.provider_repository_id,
        ),
    ])
    .then(
      (results) => results[0]?.meta.changes === 1,
      () => false,
    );
};

/**
 * Runs a source check; when it is refused and healing moved the source to the
 * owner's live connection, runs it once more. A healthy source pays nothing.
 */
export const withHealedSource = async <A>(
  heal: () => Promise<boolean>,
  check: () => Promise<A>,
): Promise<A> => {
  try {
    return await check();
  } catch (cause) {
    if (!(cause instanceof SourceControlAccessDenied) || !(await heal()))
      throw cause;
    return check();
  }
};
