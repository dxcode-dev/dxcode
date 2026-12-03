import type { ProviderAuthoritySql } from "../authority-sql.js";
import { grantReachesRepositorySql } from "./grants.js";

/**
 * GitHub's SQL over its own grant, installation, entitlement, and epoch
 * tables, which Projects and Threads put inside their own statements
 * (`ProviderAuthoritySql`).
 */
export const githubAuthoritySql: ProviderAuthoritySql = {
  projectGrantLive: (sql, authority) => sql`EXISTS (
    SELECT 1 FROM github_owner_grant AS grant_row
    JOIN github_installation AS installation
      ON installation.installation_id = grant_row.installation_id
    JOIN github_installation_repository AS entitlement
      ON entitlement.installation_id = grant_row.installation_id
     AND entitlement.provider_repository_id = ${authority.providerRepositoryId}
    WHERE grant_row.id = ${authority.grantId}
      AND grant_row.owner_scope = ${authority.ownerScope}
      AND grant_row.owner_id = ${authority.ownerId}
      AND grant_row.status = 'active' AND installation.status = 'active'
      AND entitlement.entitled = 1
      AND ${sql.literal(grantReachesRepositorySql())}
      AND COALESCE((SELECT epoch FROM github_authorization_epoch
        WHERE subject_kind = 'owner-grant' AND subject_id = grant_row.id), 1)
        = ${authority.authorizationEpoch}
      AND COALESCE((SELECT epoch FROM github_authorization_epoch
        WHERE subject_kind = 'installation'
          AND subject_id = grant_row.installation_id), 1)
        = ${authority.installationEpoch}
      AND CASE WHEN grant_row.owner_scope = 'workspace'
        THEN COALESCE((SELECT revision FROM workspace_policy
          WHERE workspace_id = grant_row.owner_id), 0) ELSE 0 END
        = ${authority.policyRevision}
  )`,
  bindingGrantLive: (
    sql,
  ) => sql`COALESCE((SELECT epoch FROM github_authorization_epoch
      WHERE subject_kind = 'owner-grant'
        AND subject_id = binding.owner_grant_id), 1)
      = binding.authorization_epoch
    AND COALESCE((SELECT epoch FROM github_authorization_epoch
      WHERE subject_kind = 'installation'
        AND subject_id = binding.installation_id), 1)
      = binding.installation_epoch
    AND EXISTS (
      SELECT 1 FROM github_owner_grant AS grant_row
      JOIN github_installation AS installation
        ON installation.installation_id = grant_row.installation_id
      JOIN github_installation_repository AS entitlement
        ON entitlement.installation_id = grant_row.installation_id
       AND entitlement.provider_repository_id = binding.provider_repository_id
      WHERE grant_row.id = binding.owner_grant_id
        AND grant_row.status = 'active'
        AND installation.status = 'active'
        AND entitlement.entitled = 1
        AND ${sql.literal(grantReachesRepositorySql())}
    )`,
  memberGrantLive: (sql, grant) => sql`EXISTS (
    SELECT 1 FROM github_owner_grant AS grant_row
    JOIN github_installation AS installation
      ON installation.installation_id = grant_row.installation_id
    JOIN github_installation_repository AS entitlement
      ON entitlement.installation_id = grant_row.installation_id
     AND entitlement.provider_repository_id = binding.provider_repository_id
    WHERE grant_row.id = ${grant.grantId}
      AND grant_row.installation_id = ${grant.installationId}
      AND grant_row.owner_scope = 'personal'
      AND grant_row.owner_id = ${grant.userId}
      AND grant_row.status = 'active'
      AND installation.status = 'active'
      AND entitlement.entitled = 1
      AND ${sql.literal(grantReachesRepositorySql())}
      AND COALESCE((SELECT epoch FROM github_authorization_epoch
        WHERE subject_kind = 'owner-grant'
          AND subject_id = grant_row.id), 1)
        = ${grant.authorizationEpoch}
      AND COALESCE((SELECT epoch FROM github_authorization_epoch
        WHERE subject_kind = 'installation'
          AND subject_id = grant_row.installation_id), 1)
        = ${grant.installationEpoch}
  )`,
  viewerReachesSql: (user, repositoryId) => `EXISTS (
    SELECT 1 FROM github_owner_grant AS grant_row
      JOIN github_installation AS installation
        ON installation.installation_id = grant_row.installation_id
      JOIN github_installation_repository AS entitlement
        ON entitlement.installation_id = grant_row.installation_id
       AND entitlement.provider_repository_id = ${repositoryId}
     WHERE grant_row.owner_scope = 'personal' AND grant_row.owner_id = ${user}
       AND grant_row.status = 'active' AND installation.status = 'active'
       AND entitlement.entitled = 1
       AND ${grantReachesRepositorySql()}
  )`,
  viewerConnectedSql: (user) => `EXISTS (
    SELECT 1 FROM github_owner_grant
     WHERE owner_scope = 'personal' AND owner_id = ${user} AND status = 'active'
  )`,
};
