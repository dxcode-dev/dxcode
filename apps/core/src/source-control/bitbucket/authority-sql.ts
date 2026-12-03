import type { ProviderAuthoritySql } from "../authority-sql.js";

/**
 * Bitbucket's SQL over its own connection and repository tables, which
 * Projects and Threads put inside their own statements
 * (`ProviderAuthoritySql`). A Bitbucket grant is a person's own connection:
 * no installation, no workspace policy, and Bitbucket itself decides
 * repository access at admission.
 */
export const bitbucketAuthoritySql: ProviderAuthoritySql = {
  projectGrantLive: (sql, authority) => sql`${authority.ownerScope} = 'personal'
    AND ${authority.installationId} IS NULL
    AND ${authority.installationEpoch} = 0
    AND ${authority.policyRevision} = 0
    AND EXISTS (
      SELECT 1 FROM bitbucket_connection AS connection
      JOIN bitbucket_repository AS entitlement
        ON entitlement.connection_id = connection.id
       AND entitlement.repository_id = ${authority.providerRepositoryId}
       AND entitlement.workspace_id = ${authority.providerWorkspaceId}
     WHERE connection.id = ${authority.grantId}
       AND connection.user_id = ${authority.ownerId}
       AND connection.status = 'active'
       AND connection.authorization_epoch = ${authority.authorizationEpoch}
    )`,
  bindingGrantLive: (sql) => sql`binding.owner_scope = 'personal'
    AND binding.installation_id IS NULL
    AND binding.installation_epoch = 0
    AND binding.policy_revision = 0
    AND EXISTS (
      SELECT 1 FROM bitbucket_connection AS connection
      JOIN bitbucket_repository AS entitlement
        ON entitlement.connection_id = connection.id
       AND entitlement.repository_id = binding.provider_repository_id
       AND entitlement.workspace_id = binding.provider_workspace_id
     WHERE connection.id = binding.owner_grant_id
       AND connection.user_id = binding.owner_id
       AND connection.status = 'active'
       AND connection.authorization_epoch = binding.authorization_epoch
    )`,
  memberGrantLive: (sql, grant) => sql`${grant.installationId} IS NULL
    AND ${grant.installationEpoch} = 0
    AND EXISTS (
      SELECT 1 FROM bitbucket_connection AS connection
     WHERE connection.id = ${grant.grantId}
       AND connection.user_id = ${grant.userId}
       AND connection.status = 'active'
       AND connection.authorization_epoch = ${grant.authorizationEpoch}
    )`,
  // Any active connection reaches the repository as far as dx can tell.
  viewerReachesSql: (user) => `EXISTS (
    SELECT 1 FROM bitbucket_connection
     WHERE user_id = ${user} AND status = 'active'
  )`,
};
