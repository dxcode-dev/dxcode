/**
 * The statements that end a deleted workspace's GitHub access, which the
 * workspace's deletion runs in its one D1 batch (`settings/workspace/
 * deletion.ts`). They read the workspace's `integration_credential` rows, so
 * the batch runs them before it deletes those rows.
 * - The App setup and OAuth ceremonies whose verifier the workspace held are
 *   deleted.
 * - Its owner grants are disconnected, and their repository selections
 *   deleted.
 */
export const githubWorkspaceDeletion = (
  db: D1Database,
  workspaceId: string,
  now: string,
): ReadonlyArray<D1PreparedStatement> => [
  ...["github_setup_transaction", "github_oauth_transaction"].map((table) =>
    db
      .prepare(
        `DELETE FROM ${table}
          WHERE verifier_reference_id IN (
            SELECT id FROM integration_credential
             WHERE owner_scope = 'workspace' AND owner_id = ?1)`,
      )
      .bind(workspaceId),
  ),
  db
    .prepare(
      `DELETE FROM github_owner_repository_selection
        WHERE owner_grant_id IN (
          SELECT id FROM github_owner_grant
           WHERE owner_scope = 'workspace' AND owner_id = ?1)`,
    )
    .bind(workspaceId),
  db
    .prepare(
      `UPDATE github_owner_grant SET status = 'disconnected', updated_at = ?2
        WHERE owner_scope = 'workspace' AND owner_id = ?1
          AND status != 'disconnected'`,
    )
    .bind(workspaceId, now),
];
