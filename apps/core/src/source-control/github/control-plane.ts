import {
  type IntegrationOwner,
  integrationCredentialReferenceFor,
  signGitHubAppRelayState,
} from "@dx/domain";
import { Effect, Redacted, Schema } from "effect";
import {
  createOAuthProof,
  hashOAuthState,
} from "../../encoding/oauth-proof.js";
import { sourceControlLogger } from "../../logging.js";
import {
  type ConfigEncryptionKeyring,
  loadConfigEncryptionKeyring,
} from "../../settings/environment-variables/encryption.js";
import {
  IntegrationCredentialVault,
  IntegrationCredentialVaultD1,
  type IntegrationCredentialVaultShape,
} from "../../settings/integrations/credential-vault.js";
import { createGitHubAppJwt } from "./app-auth.js";
import {
  type GitHubAppConfiguration,
  type GitHubEnv,
  loadGitHubAppConfiguration,
} from "./configuration.js";
import { grantReachesRepositorySql } from "./grants.js";
import {
  createGitHubProvider,
  type GitHubInstallation,
  GitHubProviderError,
  type GitHubRepository,
} from "./provider-http.js";
import {
  createGitHubRenewal,
  type GitHubRenewer,
  memoryRenewalJournals,
  serializedRenewer,
} from "./token-renewal.js";
import { githubRenewerFor } from "./token-renewer.js";

const CEREMONY_TTL_MS = 10 * 60 * 1_000;
const USER_TOKEN_REFRESH_MARGIN_MS = 60 * 60 * 1_000;

export class GitHubControlPlaneInvalid extends Schema.TaggedError<GitHubControlPlaneInvalid>()(
  "GitHubControlPlaneInvalid",
  {},
) {}

export class GitHubControlPlaneForbidden extends Schema.TaggedError<GitHubControlPlaneForbidden>()(
  "GitHubControlPlaneForbidden",
  {},
) {}

export type GitHubOwner = {
  readonly scope: "personal" | "workspace";
  readonly id: string;
};

const personalOwner = (userId: string): IntegrationOwner => ({
  scope: "personal",
  id: userId as never,
});

const nowIso = () => new Date().toISOString();
const expiry = () => new Date(Date.now() + CEREMONY_TTL_MS).toISOString();
const RETURN_TO_ORIGIN = "https://dx.invalid";

const isSettingsPath = (pathname: string) =>
  pathname === "/settings" ||
  pathname.startsWith("/settings/") ||
  pathname === "/workspaces" ||
  pathname.startsWith("/workspaces/");

const validateReturnTo = (returnTo: string | undefined) => {
  if (returnTo === undefined) return undefined;
  if (
    returnTo.length < 1 ||
    returnTo.length > 2_048 ||
    !returnTo.startsWith("/") ||
    returnTo.startsWith("//")
  )
    throw new GitHubControlPlaneInvalid();
  try {
    const url = new URL(returnTo, RETURN_TO_ORIGIN);
    if (url.origin !== RETURN_TO_ORIGIN || isSettingsPath(url.pathname))
      throw new GitHubControlPlaneInvalid();
  } catch (cause) {
    if (cause instanceof GitHubControlPlaneInvalid) throw cause;
    throw new GitHubControlPlaneInvalid();
  }
  return returnTo;
};

const requiredPermissions = (
  config: GitHubAppConfiguration,
  installation: GitHubInstallation,
) => ({
  ...config.repositoryPermissions,
  ...(installation.account.type === "Organization"
    ? { organization_projects: config.organizationPermissions.projects }
    : {}),
});

const permissionsMatch = (
  config: GitHubAppConfiguration,
  installation: GitHubInstallation,
) =>
  Object.entries(requiredPermissions(config, installation)).every(
    ([name, level]) => installation.permissions[name] === level,
  );

const incrementEpoch = (
  db: D1Database,
  kind: "user-authorization" | "installation" | "owner-grant",
  subjectId: string,
  now: string,
) =>
  db
    .prepare(`
      INSERT INTO github_authorization_epoch (subject_kind, subject_id, epoch, updated_at)
      VALUES (?, ?, 2, ?)
      ON CONFLICT(subject_kind, subject_id) DO UPDATE SET
        epoch = epoch + 1, updated_at = excluded.updated_at
    `)
    .bind(kind, subjectId, now);

/**
 * Statements that disconnect a collaborator's grant: its selections go, and
 * its epoch moves so Threads that captured it are refused.
 */
const dropCollaboratorGrant = (
  db: D1Database,
  grantId: string,
  now: string,
) => [
  db
    .prepare(
      "DELETE FROM github_owner_repository_selection WHERE owner_grant_id = ?",
    )
    .bind(grantId),
  db
    .prepare(`
      UPDATE github_owner_grant SET status = 'disconnected', updated_at = ?
       WHERE id = ? AND repository_scope = 'selected'
    `)
    .bind(now, grantId),
  incrementEpoch(db, "owner-grant", grantId, now),
];

interface AuthorizationRow {
  readonly id: string;
  readonly access_token_reference_id: string;
  readonly refresh_token_reference_id: string | null;
  readonly provider_account_id: string;
  readonly provider_account_login: string;
  readonly expires_at: string | null;
}

interface OAuthTransactionRow {
  readonly id: string;
  readonly verifier_reference_id: string;
  readonly return_to: string | null;
}

interface SetupTransactionRow {
  readonly id: string;
  readonly actor_user_id: string;
  readonly owner_scope: "personal" | "workspace";
  readonly owner_id: string;
  readonly verifier_reference_id: string;
  readonly return_to: string | null;
}

const activeAuthorization = async (db: D1Database, userId: string) => {
  const row = await db
    .prepare(`
      SELECT id, access_token_reference_id, refresh_token_reference_id,
             provider_account_id, provider_account_login, expires_at
        FROM github_user_authorization
       WHERE user_id = ? AND status = 'active'
         AND access_token_reference_id IS NOT NULL
       ORDER BY updated_at DESC, id DESC LIMIT 1
    `)
    .bind(userId)
    .first<AuthorizationRow>();
  if (row === null) throw new GitHubControlPlaneForbidden();
  return row;
};

const readAccessToken = (
  vault: IntegrationCredentialVaultShape,
  keyring: ConfigEncryptionKeyring,
  userId: string,
  referenceId: string,
) =>
  Effect.runPromise(
    vault.read(
      keyring,
      personalOwner(userId),
      "access-token",
      integrationCredentialReferenceFor(referenceId as never),
    ),
  );

const listRepositoriesWithLease = async (
  provider: ReturnType<typeof createGitHubProvider>,
  appJwt: string,
  installationId: string,
) => {
  const token = await provider.createInstallationToken(appJwt, installationId);
  try {
    return await provider.listInstallationRepositories(token.token);
  } finally {
    await provider.revokeInstallationToken(token.token).catch(() => {
      sourceControlLogger.warn(
        "GitHub reconciliation token revocation failed.",
        {
          event: "github_reconciliation_token_revoke_failed",
        },
      );
    });
  }
};

const reconcileProvider = async (
  config: GitHubAppConfiguration,
  provider: ReturnType<typeof createGitHubProvider>,
  accessToken: string,
  installationId: string,
) => {
  const visible = await provider.listUserInstallations(accessToken);
  const actorInstallation = visible.find((item) => item.id === installationId);
  if (actorInstallation === undefined) throw new GitHubControlPlaneForbidden();
  const appJwt = await createGitHubAppJwt({
    appId: config.appId,
    privateKeyPem: Redacted.value(config.privateKeyPem),
  });
  const installation = await provider.getInstallation(appJwt, installationId);
  if (
    installation.id !== actorInstallation.id ||
    installation.account.id !== actorInstallation.account.id
  )
    throw new GitHubControlPlaneForbidden();
  const repositories = await listRepositoriesWithLease(
    provider,
    appJwt,
    installationId,
  );
  return { installation, repositories };
};

/**
 * Moves every Project binding and Thread authority on an active installation
 * to the current epochs while the grant that captured it is still active and
 * the repository is still entitled. An epoch guards against authority
 * changing mid-flight; once a reconcile confirms the same authority is live
 * again, the stale copies would otherwise refuse every Thread until a manual
 * rebind. Workspace policy revisions are never realigned. Migration 0093
 * applies the same rule once to existing rows.
 */
const realignSourceAuthority = (
  db: D1Database,
  installationId: string,
  now: string,
) => {
  const live = (table: string) => `
    provider_repository_id IN (
      SELECT provider_repository_id FROM github_installation_repository
       WHERE installation_id = ${table}.installation_id AND entitled = 1)
    AND EXISTS (SELECT 1 FROM github_owner_grant
       WHERE id = ${table}.owner_grant_id
         AND installation_id = ${table}.installation_id AND status = 'active')
    AND EXISTS (SELECT 1 FROM github_installation
       WHERE installation_id = ${table}.installation_id AND status = 'active')`;
  const grantEpoch = (table: string) => `COALESCE((
    SELECT epoch FROM github_authorization_epoch
     WHERE subject_kind = 'owner-grant'
       AND subject_id = ${table}.owner_grant_id), 1)`;
  const installationEpoch = (table: string) => `COALESCE((
    SELECT epoch FROM github_authorization_epoch
     WHERE subject_kind = 'installation'
       AND subject_id = ${table}.installation_id), 1)`;
  const stale = (table: string) => `(
    authorization_epoch < ${grantEpoch(table)}
    OR installation_epoch < ${installationEpoch(table)})`;
  return [
    db
      .prepare(`
        UPDATE project_source_authority
           SET authorization_epoch = ${grantEpoch("project_source_authority")},
               installation_epoch = ${installationEpoch("project_source_authority")},
               updated_at = ?
         WHERE provider = 'github' AND provenance = 'live-grant'
           AND installation_id = ?
           AND ${live("project_source_authority")}
           AND ${stale("project_source_authority")}
      `)
      .bind(now, installationId),
    db
      .prepare(`
        UPDATE thread_source_authority
           SET authorization_epoch = ${grantEpoch("thread_source_authority")},
               installation_epoch = ${installationEpoch("thread_source_authority")}
         WHERE installation_id = ?
           AND ${live("thread_source_authority")}
           AND ${stale("thread_source_authority")}
      `)
      .bind(installationId),
  ];
};

const writeInstallation = async (
  db: D1Database,
  config: GitHubAppConfiguration,
  installation: GitHubInstallation,
  repositories: ReadonlyArray<GitHubRepository>,
  now: string,
  expectedEpoch: number,
) => {
  const previous = await db
    .prepare("SELECT status FROM github_installation WHERE installation_id = ?")
    .bind(installation.id)
    .first<{ status: string }>();
  const previousRepositories = await db
    .prepare(`
      SELECT provider_repository_id FROM github_installation_repository
       WHERE installation_id = ? AND entitled = 1
    `)
    .bind(installation.id)
    .all<{ provider_repository_id: string }>();
  const nextRepositoryIds = new Set(
    repositories.map((repository) => repository.id),
  );
  const removedRepositoryIds = previousRepositories.results
    .map((repository) => repository.provider_repository_id)
    .filter((repositoryId) => !nextRepositoryIds.has(repositoryId));
  const status =
    installation.suspendedAt !== undefined
      ? "suspended"
      : permissionsMatch(config, installation)
        ? "active"
        : "permissions-pending";
  const authorityChanged =
    previous !== null &&
    (previous.status !== status || removedRepositoryIds.length > 0);
  const grants = authorityChanged
    ? await db
        .prepare("SELECT id FROM github_owner_grant WHERE installation_id = ?")
        .bind(installation.id)
        .all<{ id: string }>()
    : { results: [] as Array<{ id: string }> };
  const currentEpoch = `COALESCE((SELECT epoch FROM github_authorization_epoch
    WHERE subject_kind = 'installation' AND subject_id = ?), 1)`;
  const results = await db.batch([
    db
      .prepare(`
        INSERT INTO github_installation (
          installation_id, app_id, provider_account_id, provider_account_type,
          provider_account_login, repository_selection, status,
          permissions_version, suspended_at, last_reconciled_at, created_at, updated_at
        ) SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?
          WHERE ${currentEpoch} = ?
        ON CONFLICT(installation_id) DO UPDATE SET
          app_id = excluded.app_id,
          provider_account_id = excluded.provider_account_id,
          provider_account_type = excluded.provider_account_type,
          provider_account_login = excluded.provider_account_login,
          repository_selection = excluded.repository_selection,
          status = excluded.status,
          suspended_at = excluded.suspended_at,
          removed_at = NULL,
          last_reconciled_at = excluded.last_reconciled_at,
          updated_at = excluded.updated_at
          WHERE ${currentEpoch} = ?
      `)
      .bind(
        installation.id,
        config.appId,
        installation.account.id,
        installation.account.type.toLowerCase(),
        installation.account.login,
        installation.repositorySelection,
        status,
        installation.suspendedAt?.toISOString() ?? null,
        now,
        now,
        now,
        installation.id,
        expectedEpoch,
        installation.id,
        expectedEpoch,
      ),
    db
      .prepare(
        `UPDATE github_installation_repository
            SET entitled = 0, last_reconciled_at = ?
          WHERE installation_id = ? AND ${currentEpoch} = ?`,
      )
      .bind(now, installation.id, installation.id, expectedEpoch),
    ...repositories.map((repository) =>
      db
        .prepare(`
          INSERT INTO github_installation_repository (
            installation_id, provider_repository_id, full_name, web_url,
            visibility, entitled, last_reconciled_at
          ) SELECT ?, ?, ?, ?, ?, 1, ?
            WHERE ${currentEpoch} = ?
          ON CONFLICT(installation_id, provider_repository_id) DO UPDATE SET
            full_name = excluded.full_name, web_url = excluded.web_url,
            visibility = excluded.visibility, entitled = 1,
            last_reconciled_at = excluded.last_reconciled_at
            WHERE ${currentEpoch} = ?
        `)
        .bind(
          installation.id,
          repository.id,
          repository.fullName,
          repository.webUrl,
          repository.visibility,
          now,
          installation.id,
          expectedEpoch,
          installation.id,
          expectedEpoch,
        ),
    ),
    ...removedRepositoryIds.map((repositoryId) =>
      db
        .prepare(`
          DELETE FROM github_owner_repository_selection
           WHERE installation_id = ? AND provider_repository_id = ?
             AND ${currentEpoch} = ?
        `)
        .bind(installation.id, repositoryId, installation.id, expectedEpoch),
    ),
    ...(authorityChanged
      ? [
          ...grants.results.map((grant) =>
            db
              .prepare(`
                INSERT INTO github_authorization_epoch (
                  subject_kind, subject_id, epoch, updated_at
                ) SELECT 'owner-grant', ?, 2, ? WHERE ${currentEpoch} = ?
                ON CONFLICT(subject_kind, subject_id) DO UPDATE SET
                  epoch = github_authorization_epoch.epoch + 1,
                  updated_at = excluded.updated_at
                WHERE ${currentEpoch} = ?
              `)
              .bind(
                grant.id,
                now,
                installation.id,
                expectedEpoch,
                installation.id,
                expectedEpoch,
              ),
          ),
          db
            .prepare(`
              INSERT INTO github_authorization_epoch (
                subject_kind, subject_id, epoch, updated_at
              ) SELECT 'installation', ?, 2, ? WHERE ${currentEpoch} = ?
              ON CONFLICT(subject_kind, subject_id) DO UPDATE SET
                epoch = github_authorization_epoch.epoch + 1,
                updated_at = excluded.updated_at
              WHERE github_authorization_epoch.epoch = ?
            `)
            .bind(
              installation.id,
              now,
              installation.id,
              expectedEpoch,
              expectedEpoch,
            ),
        ]
      : []),
    ...realignSourceAuthority(db, installation.id, now),
  ]);
  if (results[0]?.meta.changes !== 1) throw new GitHubControlPlaneInvalid();
  return { status, epoch: expectedEpoch + (authorityChanged ? 1 : 0) };
};

const installationEpoch = async (db: D1Database, installationId: string) => {
  const row = await db
    .prepare(`
      SELECT epoch FROM github_authorization_epoch
       WHERE subject_kind = 'installation' AND subject_id = ?
    `)
    .bind(installationId)
    .first<{ epoch: number }>();
  return row?.epoch ?? 1;
};

export const reconcileGitHubInstallationWithApp = async (input: {
  readonly db: D1Database;
  readonly config: GitHubAppConfiguration;
  readonly installationId: string;
  readonly fetcher?: typeof fetch;
}) => {
  const expectedEpoch = await installationEpoch(input.db, input.installationId);
  const provider = createGitHubProvider(input.config, input.fetcher);
  const appJwt = await createGitHubAppJwt({
    appId: input.config.appId,
    privateKeyPem: Redacted.value(input.config.privateKeyPem),
  });
  const installation = await provider.getInstallation(
    appJwt,
    input.installationId,
  );
  const repositories = await listRepositoriesWithLease(
    provider,
    appJwt,
    input.installationId,
  );
  const result = await writeInstallation(
    input.db,
    input.config,
    installation,
    repositories,
    nowIso(),
    expectedEpoch,
  );
  return result.status;
};

export const createGitHubControlPlane = (input: {
  readonly db: D1Database;
  readonly config: GitHubAppConfiguration;
  readonly keyring: ConfigEncryptionKeyring;
  readonly vault: IntegrationCredentialVaultShape;
  readonly fetcher?: typeof fetch;
  /**
   * Who renews the user token: the authorization's Durable Object in a
   * deployment (`githubRenewerFor`), else this isolate.
   */
  readonly renewer?: GitHubRenewer;
}) => {
  const { db, config, keyring, vault } = input;
  /** A relayed preview's state names its host for the relay to route. */
  const ceremonyProof = async (expiresAt: string) => {
    const proof = await createOAuthProof();
    if (config.relay === undefined) return proof;
    return {
      ...proof,
      state: await signGitHubAppRelayState({
        webhookSecret: Redacted.value(config.webhookSecret),
        host: config.relay.host,
        expiresAt: new Date(expiresAt),
      }),
    };
  };
  const putTokenPair = async (
    owner: IntegrationOwner,
    accessToken: string,
    refreshToken: string,
  ) => {
    const accessReference = await Effect.runPromise(
      vault.put(keyring, owner, "access-token", accessToken),
    );
    try {
      const refreshReference = await Effect.runPromise(
        vault.put(keyring, owner, "refresh-token", refreshToken),
      );
      return { accessReference, refreshReference };
    } catch (cause) {
      await Effect.runPromise(
        Effect.ignore(vault.remove(owner, accessReference)),
      );
      throw cause;
    }
  };
  const provider = createGitHubProvider(config, input.fetcher);

  /**
   * Whether the GitHub user behind `accessToken` controls the installation
   * on `account`: it is their own user account, or they are an admin of its
   * organization. Anyone GitHub merely shows the installation to, such as an
   * outside collaborator on one of its repositories, does not.
   */
  const administersInstallation = async (
    accessToken: string,
    actorAccountId: string,
    account: {
      readonly id: string;
      readonly login: string;
      readonly type: string;
    },
  ) => {
    if (account.type.toLowerCase() === "user")
      return account.id === actorAccountId;
    try {
      const membership = await provider.getUserOrganizationMembership(
        accessToken,
        account.login,
      );
      return membership.role === "admin" && membership.state === "active";
    } catch (cause) {
      // A non-member, or an App without the Members permission.
      if (
        cause instanceof GitHubProviderError &&
        (cause.category === "forbidden" || cause.category === "not-found")
      )
        return false;
      throw cause;
    }
  };

  const removeExpiredTransactions = async () => {
    const now = nowIso();
    const [oauth, setup] = await Promise.all([
      db
        .prepare(`
          SELECT id, actor_user_id, verifier_reference_id
            FROM github_oauth_transaction WHERE expires_at <= ?
        `)
        .bind(now)
        .all<{
          id: string;
          actor_user_id: string;
          verifier_reference_id: string;
        }>(),
      db
        .prepare(`
          SELECT id, actor_user_id, verifier_reference_id
            FROM github_setup_transaction WHERE expires_at <= ?
        `)
        .bind(now)
        .all<{
          id: string;
          actor_user_id: string;
          verifier_reference_id: string;
        }>(),
    ]);
    const expired = [...oauth.results, ...setup.results];
    if (expired.length === 0) return;
    await db.batch([
      ...oauth.results.map((transaction) =>
        db
          .prepare("DELETE FROM github_oauth_transaction WHERE id = ?")
          .bind(transaction.id),
      ),
      ...setup.results.map((transaction) =>
        db
          .prepare("DELETE FROM github_setup_transaction WHERE id = ?")
          .bind(transaction.id),
      ),
    ]);
    await Promise.all(
      expired.map((transaction) =>
        Effect.runPromise(
          Effect.ignore(
            vault.remove(
              personalOwner(transaction.actor_user_id),
              integrationCredentialReferenceFor(
                transaction.verifier_reference_id as never,
              ),
            ),
          ),
        ),
      ),
    );
  };

  /**
   * Uninstalls the App from installations the user left behind. Only their
   * own GitHub user account's installation qualifies: an organization admin
   * can't be verified here, so organization installations, and anyone
   * else's, keep the App and lose only the user's already disconnected grant.
   */
  const removeOrphanedInstallations = async (userId: string) => {
    const installations = await db
      .prepare(`
        SELECT DISTINCT stale.installation_id
          FROM github_owner_grant AS stale
          JOIN github_installation AS installation
            ON installation.installation_id = stale.installation_id
         WHERE stale.owner_scope = 'personal' AND stale.owner_id = ?
           AND stale.status = 'disconnected'
           AND stale.repository_scope = 'installation'
           AND installation.provider_account_type = 'user'
           AND EXISTS (
             SELECT 1 FROM github_user_authorization AS authorization
              WHERE authorization.user_id = stale.owner_id
                AND authorization.provider_account_id =
                    installation.provider_account_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM github_owner_grant AS current
              WHERE current.installation_id = stale.installation_id
                AND current.status != 'disconnected'
           )
      `)
      .bind(userId)
      .all<{ installation_id: string }>();
    if (installations.results.length === 0) return;
    const appJwt = await createGitHubAppJwt({
      appId: config.appId,
      privateKeyPem: Redacted.value(config.privateKeyPem),
    });
    for (const installation of installations.results) {
      await provider.deleteInstallation(appJwt, installation.installation_id);
      const now = nowIso();
      const grants = await db
        .prepare("SELECT id FROM github_owner_grant WHERE installation_id = ?")
        .bind(installation.installation_id)
        .all<{ id: string }>();
      await db.batch([
        db
          .prepare(`
            UPDATE github_installation
               SET status = 'removed', removed_at = ?, updated_at = ?
             WHERE installation_id = ?
          `)
          .bind(now, now, installation.installation_id),
        db
          .prepare(`
            UPDATE github_installation_repository
               SET entitled = 0, last_reconciled_at = ?
             WHERE installation_id = ?
          `)
          .bind(now, installation.installation_id),
        db
          .prepare(
            "DELETE FROM github_owner_repository_selection WHERE installation_id = ?",
          )
          .bind(installation.installation_id),
        incrementEpoch(db, "installation", installation.installation_id, now),
        ...grants.results.map((grant) =>
          incrementEpoch(db, "owner-grant", grant.id, now),
        ),
      ]);
    }
  };

  const beginAuthorization = async (
    userId: string,
    browserSessionId: string,
    returnTo?: string,
  ) => {
    const validatedReturnTo = validateReturnTo(returnTo);
    await removeExpiredTransactions();
    await removeOrphanedInstallations(userId);
    const expiresAt = expiry();
    const proof = await ceremonyProof(expiresAt);
    const stateHash = await hashOAuthState(proof.state);
    const owner = personalOwner(userId);
    const verifier = await Effect.runPromise(
      vault.put(keyring, owner, "pkce-verifier", proof.codeVerifier),
    );
    try {
      await db
        .prepare(`
          INSERT INTO github_oauth_transaction (
            id, state_hash, actor_user_id, browser_session_id,
            verifier_reference_id, return_to, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .bind(
          `gho_${crypto.randomUUID()}`,
          stateHash,
          userId,
          browserSessionId,
          verifier.id,
          validatedReturnTo ?? null,
          expiresAt,
          nowIso(),
        )
        .run();
    } catch (cause) {
      await Effect.runPromise(Effect.ignore(vault.remove(owner, verifier)));
      throw cause;
    }
    return {
      authorizationUrl: provider.authorizationUrl(
        proof.state,
        proof.codeChallenge,
      ),
      expiresAt,
    };
  };

  const completeAuthorization = async (
    userId: string,
    browserSessionId: string,
    state: string,
    code: string,
  ) => {
    const stateHash = await hashOAuthState(state);
    const now = nowIso();
    const claim = await db
      .prepare(`
        UPDATE github_oauth_transaction SET consumed_at = ?
         WHERE state_hash = ? AND actor_user_id = ? AND browser_session_id = ?
           AND consumed_at IS NULL AND expires_at > ?
      `)
      .bind(now, stateHash, userId, browserSessionId, now)
      .run();
    if (claim.meta.changes !== 1) throw new GitHubControlPlaneInvalid();
    const transaction = await db
      .prepare(
        "SELECT id, verifier_reference_id, return_to FROM github_oauth_transaction WHERE state_hash = ?",
      )
      .bind(stateHash)
      .first<OAuthTransactionRow>();
    if (transaction === null) throw new GitHubControlPlaneInvalid();
    const owner = personalOwner(userId);
    const verifierReference = integrationCredentialReferenceFor(
      transaction.verifier_reference_id as never,
    );
    const verifier = await Effect.runPromise(
      vault.read(keyring, owner, "pkce-verifier", verifierReference),
    );
    await db
      .prepare("DELETE FROM github_oauth_transaction WHERE id = ?")
      .bind(transaction.id)
      .run();
    await Effect.runPromise(
      Effect.ignore(vault.remove(owner, verifierReference)),
    );
    const tokens = await provider.exchangeCode(code, verifier);
    const user = await provider.getUser(tokens.accessToken);
    const { accessReference, refreshReference } = await putTokenPair(
      owner,
      tokens.accessToken,
      tokens.refreshToken,
    );
    const id = `ghu_${userId}_${user.id}`;
    const previous = await db
      .prepare(`
        SELECT access_token_reference_id, refresh_token_reference_id
          FROM github_user_authorization
         WHERE user_id = ? AND provider_account_id = ?
      `)
      .bind(userId, user.id)
      .first<{
        access_token_reference_id: string | null;
        refresh_token_reference_id: string | null;
      }>();
    const otherAuthorizations = await db
      .prepare(`
        SELECT id, access_token_reference_id, refresh_token_reference_id
          FROM github_user_authorization
         WHERE user_id = ? AND provider_account_id != ? AND status = 'active'
      `)
      .bind(userId, user.id)
      .all<{
        id: string;
        access_token_reference_id: string | null;
        refresh_token_reference_id: string | null;
      }>();
    const replacedPersonalGrants =
      otherAuthorizations.results.length === 0
        ? { results: [] as Array<{ id: string }> }
        : await db
            .prepare(`
              SELECT id FROM github_owner_grant
               WHERE owner_scope = 'personal' AND owner_id = ?
                 AND status != 'disconnected'
            `)
            .bind(userId)
            .all<{ id: string }>();
    try {
      await db.batch([
        db
          .prepare(`
          INSERT INTO github_user_authorization (
            id, user_id, provider_account_id, provider_account_login, status,
            access_token_reference_id, refresh_token_reference_id, expires_at,
            refresh_expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user_id, provider_account_id) DO UPDATE SET
            provider_account_login = excluded.provider_account_login,
            status = 'active',
            access_token_reference_id = excluded.access_token_reference_id,
            refresh_token_reference_id = excluded.refresh_token_reference_id,
            expires_at = excluded.expires_at,
            refresh_expires_at = excluded.refresh_expires_at,
            next_renewal_at = NULL,
            renewal_failures = 0,
            renewal_failing_since = NULL,
            last_renewal_error = NULL,
            updated_at = excluded.updated_at
        `)
          .bind(
            id,
            userId,
            user.id,
            user.login,
            accessReference.id,
            refreshReference.id,
            tokens.expiresAt.toISOString(),
            tokens.refreshExpiresAt?.toISOString() ?? null,
            now,
            now,
          ),
        db
          .prepare(`
          UPDATE github_user_authorization
             SET status = 'revoked', access_token_reference_id = NULL,
                 refresh_token_reference_id = NULL, updated_at = ?
           WHERE user_id = ? AND provider_account_id != ? AND status = 'active'
        `)
          .bind(now, userId, user.id),
        ...otherAuthorizations.results.map((authorization) =>
          incrementEpoch(db, "user-authorization", authorization.id, now),
        ),
        ...(otherAuthorizations.results.length === 0
          ? []
          : [
              db
                .prepare(`
                  UPDATE github_owner_grant
                     SET status = 'disconnected', updated_at = ?
                   WHERE owner_scope = 'personal' AND owner_id = ?
                     AND status != 'disconnected'
                `)
                .bind(now, userId),
              ...replacedPersonalGrants.results.map((grant) =>
                incrementEpoch(db, "owner-grant", grant.id, now),
              ),
            ]),
      ]);
      const staleReferences = [
        previous?.access_token_reference_id,
        previous?.refresh_token_reference_id,
        ...otherAuthorizations.results.flatMap((authorization) => [
          authorization.access_token_reference_id,
          authorization.refresh_token_reference_id,
        ]),
      ].filter(
        (reference): reference is string =>
          reference !== null && reference !== undefined,
      );
      await Promise.all(
        staleReferences.map((reference) =>
          Effect.runPromise(
            Effect.ignore(
              vault.remove(
                owner,
                integrationCredentialReferenceFor(reference as never),
              ),
            ),
          ),
        ),
      );
    } catch (cause) {
      await Promise.all([
        Effect.runPromise(Effect.ignore(vault.remove(owner, accessReference))),
        Effect.runPromise(Effect.ignore(vault.remove(owner, refreshReference))),
      ]);
      throw cause;
    }
    await syncCollaboratorGrantsQuietly(userId);
    return transaction.return_to ?? undefined;
  };

  const freshAuthorization = async (actorUserId: string) => {
    const authorization = await activeAuthorization(db, actorUserId);
    if (
      authorization.expires_at !== null &&
      Date.parse(authorization.expires_at) > Date.now() + 30_000
    )
      return authorization;
    await refresh(actorUserId);
    return activeAuthorization(db, actorUserId);
  };

  const beginInstallation = async (
    actorUserId: string,
    browserSessionId: string,
    owner: GitHubOwner,
    returnTo?: string,
  ) => {
    const validatedReturnTo = validateReturnTo(returnTo);
    await removeExpiredTransactions();
    try {
      await freshAuthorization(actorUserId);
    } catch (cause) {
      if (
        !(cause instanceof GitHubControlPlaneForbidden) &&
        !(
          cause instanceof GitHubProviderError &&
          (cause.category === "unauthorized" ||
            cause.category === "invalid-grant" ||
            cause.category === "invalid-response")
        )
      )
        throw cause;
      const authorization = await beginAuthorization(
        actorUserId,
        browserSessionId,
        validatedReturnTo,
      );
      return {
        installationUrl: authorization.authorizationUrl,
        expiresAt: authorization.expiresAt,
      };
    }
    const expiresAt = expiry();
    const proof = await ceremonyProof(expiresAt);
    const stateHash = await hashOAuthState(proof.state);
    const verifier = await Effect.runPromise(
      vault.put(
        keyring,
        personalOwner(actorUserId),
        "pkce-verifier",
        proof.codeVerifier,
      ),
    );
    try {
      await db
        .prepare(`
          INSERT INTO github_setup_transaction (
            id, state_hash, actor_user_id, browser_session_id, owner_scope,
            owner_id, status, verifier_reference_id, return_to, expires_at,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
        `)
        .bind(
          `ghs_${crypto.randomUUID()}`,
          stateHash,
          actorUserId,
          browserSessionId,
          owner.scope,
          owner.id,
          verifier.id,
          validatedReturnTo ?? null,
          expiresAt,
          nowIso(),
        )
        .run();
    } catch (cause) {
      await Effect.runPromise(
        Effect.ignore(vault.remove(personalOwner(actorUserId), verifier)),
      );
      throw cause;
    }
    const query = new URLSearchParams({ state: proof.state });
    return {
      installationUrl: `https://github.com/apps/${config.appSlug}/installations/select_target?${query}`,
      expiresAt,
    };
  };

  const pendingSetup = `actor_user_id = ? AND browser_session_id = ?
    AND status = 'pending' AND consumed_at IS NULL AND expires_at > ?`;

  /**
   * Completes the setup transaction named by `state`. GitHub omits `state`
   * when the user saves an installation that already exists, so without it
   * this browser session's newest pending setup is completed instead, and
   * `undefined` means this session has none.
   */
  const completeInstallation = async (
    actorUserId: string,
    browserSessionId: string,
    state: string | undefined,
    installationId: string,
  ) => {
    if (!/^[1-9][0-9]{0,30}$/.test(installationId))
      throw new GitHubControlPlaneInvalid();
    const now = nowIso();
    const pending =
      state === undefined
        ? await db
            .prepare(`
              SELECT id, owner_scope, owner_id FROM github_setup_transaction
               WHERE ${pendingSetup}
               ORDER BY created_at DESC, id DESC LIMIT 1
            `)
            .bind(actorUserId, browserSessionId, now)
            .first<{ id: string; owner_scope: string; owner_id: string }>()
        : await db
            .prepare(`
              SELECT id, owner_scope, owner_id FROM github_setup_transaction
               WHERE state_hash = ? AND ${pendingSetup}
            `)
            .bind(
              await hashOAuthState(state),
              actorUserId,
              browserSessionId,
              now,
            )
            .first<{ id: string; owner_scope: string; owner_id: string }>();
    if (pending === null) {
      if (state === undefined) return undefined;
      throw new GitHubControlPlaneInvalid();
    }
    if (pending.owner_scope !== "personal" || pending.owner_id !== actorUserId)
      throw new GitHubControlPlaneForbidden();
    const claim = await db
      .prepare(`
        UPDATE github_setup_transaction SET status = 'oauth-proved'
         WHERE id = ? AND ${pendingSetup}
      `)
      .bind(pending.id, actorUserId, browserSessionId, now)
      .run();
    if (claim.meta.changes !== 1) throw new GitHubControlPlaneInvalid();
    const transaction = await db
      .prepare(`
        SELECT id, actor_user_id, owner_scope, owner_id, verifier_reference_id,
               return_to
          FROM github_setup_transaction WHERE id = ?
      `)
      .bind(pending.id)
      .first<SetupTransactionRow>();
    if (transaction === null) throw new GitHubControlPlaneInvalid();
    const authorization = await freshAuthorization(actorUserId);
    const accessToken = await readAccessToken(
      vault,
      keyring,
      actorUserId,
      authorization.access_token_reference_id,
    );
    const expectedEpoch = await installationEpoch(db, installationId);
    try {
      const reconciled = await reconcileProvider(
        config,
        provider,
        accessToken,
        installationId,
      );
      const { status, epoch } = await writeInstallation(
        db,
        config,
        reconciled.installation,
        reconciled.repositories,
        now,
        expectedEpoch,
      );
      // Only the installation's owner or org admin gets the installation;
      // anyone else gets the repositories GitHub lists for them, which the
      // collaborator sync below fills in.
      const repositoryScope = (await administersInstallation(
        accessToken,
        authorization.provider_account_id,
        reconciled.installation.account,
      ))
        ? "installation"
        : "selected";
      // Another person's user account: an existing `installation` grant
      // here came from setup before #2353, so it is narrowed as well. On an
      // organization, an existing grant keeps its scope: GitHub shows org
      // admins only with the App's Members permission.
      const narrow =
        repositoryScope === "selected" &&
        reconciled.installation.account.type === "User";
      const grantId = `ghg_${transaction.owner_scope}_${transaction.owner_id}_${installationId}`;
      const completed = await db.batch([
        db
          .prepare(`
          UPDATE github_setup_transaction SET status = 'completed', consumed_at = ?
           WHERE id = ? AND status = 'oauth-proved' AND expires_at > ?
             AND EXISTS (SELECT 1 FROM github_user_authorization
               WHERE id = ? AND status = 'active' AND access_token_reference_id = ?)
             AND COALESCE((SELECT epoch FROM github_authorization_epoch
               WHERE subject_kind = 'installation' AND subject_id = ?), 1) = ?
        `)
          .bind(
            nowIso(),
            transaction.id,
            nowIso(),
            authorization.id,
            authorization.access_token_reference_id,
            installationId,
            epoch,
          ),
        db
          .prepare(`
            INSERT INTO github_owner_grant (
              id, owner_scope, owner_id, installation_id, status,
              repository_scope, created_by_user_id, created_at, updated_at
            ) SELECT ?, ?, ?, ?, 'active', ?, ?, ?, ?
              WHERE EXISTS (SELECT 1 FROM github_setup_transaction WHERE id = ? AND status = 'completed')
            ON CONFLICT(owner_scope, owner_id, installation_id) DO UPDATE SET
              status = 'active', updated_at = excluded.updated_at,
              repository_scope = CASE WHEN ? THEN 'selected'
                ELSE github_owner_grant.repository_scope END
          `)
          .bind(
            grantId,
            transaction.owner_scope,
            transaction.owner_id,
            installationId,
            repositoryScope,
            actorUserId,
            now,
            now,
            transaction.id,
            narrow ? 1 : 0,
          ),
        // Threads that captured a narrowed grant are checked again.
        ...(narrow ? [incrementEpoch(db, "owner-grant", grantId, now)] : []),
        db
          .prepare(
            "DELETE FROM github_setup_transaction WHERE id = ? AND status = 'completed'",
          )
          .bind(transaction.id),
      ]);
      if (completed[0]?.meta.changes !== 1)
        throw new GitHubControlPlaneInvalid();
      const verifierReference = integrationCredentialReferenceFor(
        transaction.verifier_reference_id as never,
      );
      await Effect.runPromise(
        Effect.ignore(
          vault.remove(personalOwner(actorUserId), verifierReference),
        ),
      );
      await syncCollaboratorGrantsQuietly(actorUserId);
      return {
        grantId,
        status,
        returnTo: transaction.return_to ?? undefined,
      };
    } catch (cause) {
      await db
        .prepare("DELETE FROM github_setup_transaction WHERE id = ?")
        .bind(transaction.id)
        .run();
      await Effect.runPromise(
        Effect.ignore(
          vault.remove(
            personalOwner(actorUserId),
            integrationCredentialReferenceFor(
              transaction.verifier_reference_id as never,
            ),
          ),
        ),
      );
      throw cause;
    }
  };

  const reconcile = (
    actorUserId: string,
    grantId: string,
    owner: GitHubOwner,
  ) =>
    Effect.gen(function* () {
      const grant = yield* Effect.tryPromise({
        try: () =>
          db
            .prepare(`
              SELECT installation_id FROM github_owner_grant
               WHERE id = ? AND owner_scope = ? AND owner_id = ? AND status != 'disconnected'
            `)
            .bind(grantId, owner.scope, owner.id)
            .first<{ installation_id: string }>(),
        catch: (cause) => cause,
      });
      if (grant === null) return yield* new GitHubControlPlaneForbidden();
      const authorization = yield* Effect.tryPromise({
        try: () => freshAuthorization(actorUserId),
        catch: (cause) => cause,
      });
      const accessToken = yield* Effect.tryPromise({
        try: () =>
          readAccessToken(
            vault,
            keyring,
            actorUserId,
            authorization.access_token_reference_id,
          ),
        catch: (cause) => cause,
      });
      const expectedEpoch = yield* Effect.tryPromise({
        try: () => installationEpoch(db, grant.installation_id),
        catch: (cause) => cause,
      });
      const result = yield* Effect.tryPromise({
        try: () =>
          reconcileProvider(
            config,
            provider,
            accessToken,
            grant.installation_id,
          ),
        catch: (cause) => cause,
      });
      const now = nowIso();
      const { status, epoch } = yield* Effect.tryPromise({
        try: () =>
          writeInstallation(
            db,
            config,
            result.installation,
            result.repositories,
            now,
            expectedEpoch,
          ),
        catch: (cause) => cause,
      });
      if (status !== "active") return;
      const reactivated = yield* Effect.tryPromise({
        try: () =>
          db
            .prepare(`
              UPDATE github_owner_grant SET status = 'active', updated_at = ?
               WHERE id = ? AND owner_scope = ? AND owner_id = ?
                 AND status != 'disconnected'
                 AND EXISTS (SELECT 1 FROM github_user_authorization
                   WHERE id = ? AND status = 'active' AND access_token_reference_id = ?)
                 AND COALESCE((SELECT epoch FROM github_authorization_epoch
                   WHERE subject_kind = 'installation' AND subject_id = ?), 1) = ?
            `)
            .bind(
              now,
              grantId,
              owner.scope,
              owner.id,
              authorization.id,
              authorization.access_token_reference_id,
              grant.installation_id,
              epoch,
            )
            .run(),
        catch: (cause) => cause,
      });
      if (reactivated.meta.changes !== 1)
        return yield* new GitHubControlPlaneInvalid();
    });

  /**
   * Matches the user's collaborator grants to GitHub. For every App
   * installation dx knows that GitHub lists for the user's token but the
   * user did not install, the user holds a `selected` grant reaching exactly
   * the repositories GitHub lists for them there (those they own or
   * collaborate on), among the ones the installation is entitled to. A
   * repository they lost moves the grant's epoch, and a grant left with none
   * is disconnected. Grants from installing the App are never touched,
   * except an `installation` grant on another person's user account: only
   * that account can install there, so it came from setup before #2353 and
   * is narrowed to a `selected` grant here.
   */
  const syncCollaboratorGrants = async (actorUserId: string) => {
    const authorization = await freshAuthorization(actorUserId);
    const accessToken = await readAccessToken(
      vault,
      keyring,
      actorUserId,
      authorization.access_token_reference_id,
    );
    const visible = await provider.listUserInstallations(accessToken);
    const stored = await db
      .prepare(`
        SELECT grant_row.id, grant_row.installation_id,
               grant_row.repository_scope, grant_row.status,
               installation.provider_account_type AS account_type,
               installation.provider_account_id AS account_id
          FROM github_owner_grant AS grant_row
          LEFT JOIN github_installation AS installation
            ON installation.installation_id = grant_row.installation_id
         WHERE grant_row.owner_scope = 'personal' AND grant_row.owner_id = ?
      `)
      .bind(actorUserId)
      .all<{
        id: string;
        installation_id: string;
        repository_scope: "installation" | "selected";
        status: string;
        account_type: string | null;
        account_id: string | null;
      }>();
    // An account switch disconnects every personal grant, so an active one
    // belongs to this authorization's GitHub account. A disconnected one
    // could come back through setup or this sync, so it is narrowed too.
    const narrowed = stored.results.filter(
      (grant) =>
        grant.repository_scope === "installation" &&
        grant.account_type === "user" &&
        grant.account_id !== authorization.provider_account_id,
    );
    const grants = {
      results: stored.results.map((grant) =>
        narrowed.includes(grant)
          ? { ...grant, repository_scope: "selected" as const }
          : grant,
      ),
    };
    const byInstallation = new Map(
      grants.results.map((grant) => [grant.installation_id, grant]),
    );
    const reached = new Map<string, ReadonlyArray<string>>();
    for (const installation of visible) {
      const own = byInstallation.get(installation.id);
      if (own !== undefined && own.repository_scope === "installation")
        continue;
      const known = await db
        .prepare(
          "SELECT 1 AS found FROM github_installation WHERE installation_id = ? AND status = 'active'",
        )
        .bind(installation.id)
        .first<{ found: number }>();
      if (known === null) continue;
      const repositories = await provider.listUserInstallationRepositories(
        accessToken,
        installation.id,
      );
      const ids = repositories.map((repository) => repository.id);
      if (ids.length === 0) continue;
      const entitled = await db
        .prepare(`
          SELECT provider_repository_id FROM github_installation_repository
           WHERE installation_id = ? AND entitled = 1
             AND provider_repository_id IN (SELECT value FROM json_each(?))
        `)
        .bind(installation.id, JSON.stringify(ids))
        .all<{ provider_repository_id: string }>();
      if (entitled.results.length > 0)
        reached.set(
          installation.id,
          entitled.results.map((row) => row.provider_repository_id),
        );
    }
    const now = nowIso();
    const statements: D1PreparedStatement[] = [
      db
        .prepare(`
          UPDATE github_user_authorization
             SET collaborator_grants_synced_at = ?
           WHERE id = ?
        `)
        .bind(now, authorization.id),
      // Before the statements below, which act only on `selected` grants.
      ...narrowed.flatMap((grant) => [
        db
          .prepare(`
            UPDATE github_owner_grant
               SET repository_scope = 'selected', updated_at = ?
             WHERE id = ? AND repository_scope = 'installation'
          `)
          .bind(now, grant.id),
        incrementEpoch(db, "owner-grant", grant.id, now),
      ]),
    ];
    for (const grant of grants.results) {
      if (grant.repository_scope !== "selected") continue;
      if (grant.status === "disconnected") continue;
      if (!reached.has(grant.installation_id))
        statements.push(...dropCollaboratorGrant(db, grant.id, now));
    }
    for (const [installationId, repositoryIds] of reached) {
      const grantId =
        byInstallation.get(installationId)?.id ??
        `ghg_personal_${actorUserId}_${installationId}`;
      const previous = await db
        .prepare(`
          SELECT provider_repository_id FROM github_owner_repository_selection
           WHERE owner_grant_id = ?
        `)
        .bind(grantId)
        .all<{ provider_repository_id: string }>();
      const next = new Set(repositoryIds);
      const lost = previous.results.some(
        (row) => !next.has(row.provider_repository_id),
      );
      statements.push(
        db
          .prepare(`
            INSERT INTO github_owner_grant (
              id, owner_scope, owner_id, installation_id, status,
              repository_scope, created_by_user_id, created_at, updated_at
            ) VALUES (?, 'personal', ?, ?, 'active', 'selected', ?, ?, ?)
            ON CONFLICT(owner_scope, owner_id, installation_id) DO UPDATE SET
              status = 'active', updated_at = excluded.updated_at
             WHERE github_owner_grant.repository_scope = 'selected'
          `)
          .bind(grantId, actorUserId, installationId, actorUserId, now, now),
        db
          .prepare(`
            DELETE FROM github_owner_repository_selection
             WHERE owner_grant_id = ?
               AND provider_repository_id NOT IN (SELECT value FROM json_each(?))
          `)
          .bind(grantId, JSON.stringify(repositoryIds)),
        ...repositoryIds.map((repositoryId) =>
          db
            .prepare(`
              INSERT OR IGNORE INTO github_owner_repository_selection (
                owner_grant_id, installation_id, provider_repository_id,
                selected_at, selected_by_user_id
              ) VALUES (?, ?, ?, ?, ?)
            `)
            .bind(grantId, installationId, repositoryId, now, actorUserId),
        ),
        ...(lost ? [incrementEpoch(db, "owner-grant", grantId, now)] : []),
      );
    }
    await db.batch(statements);
    for (const grant of narrowed)
      sourceControlLogger.warn(
        "GitHub installation grant on another user's account narrowed.",
        {
          event: "github_installation_grant_narrowed",
          grantId: grant.id,
          installationId: grant.installation_id,
        },
      );
  };

  /**
   * `syncCollaboratorGrants` without failing the caller, at most once a
   * minute unless `force`: a person without a GitHub sign-in, or a GitHub
   * outage, leaves their grants as they were.
   */
  const syncCollaboratorGrantsQuietly = async (
    actorUserId: string,
    force = true,
  ) => {
    try {
      if (!force) {
        const recent = await db
          .prepare(`
            SELECT 1 AS found FROM github_user_authorization
             WHERE user_id = ? AND status = 'active'
               AND collaborator_grants_synced_at > ?
          `)
          .bind(actorUserId, new Date(Date.now() - 60_000).toISOString())
          .first<{ found: number }>();
        if (recent !== null) return;
      }
      await syncCollaboratorGrants(actorUserId);
    } catch (cause) {
      sourceControlLogger.warn("GitHub collaborator grant sync failed.", {
        event: "github_collaborator_grant_sync_failed",
        failureCategory:
          cause instanceof GitHubProviderError
            ? `provider:${cause.category}`
            : cause instanceof GitHubControlPlaneForbidden
              ? "no-authorization"
              : "unknown",
      });
    }
  };

  const renewer =
    input.renewer ??
    serializedRenewer(() =>
      createGitHubRenewal({
        db,
        keyring,
        vault,
        provider,
        journalFor: memoryRenewalJournals(),
      }),
    );

  /**
   * Renews the user token through its coordinator, which rotates it at most
   * once at a time and never loses GitHub's answer. A token with more than an
   * hour left is current and left alone. A refused refresh token ends the
   * authorization: the person reconnects.
   */
  const refresh = async (actorUserId: string) => {
    const authorization = await activeAuthorization(db, actorUserId);
    if (authorization.refresh_token_reference_id === null)
      throw new GitHubControlPlaneForbidden();
    const result = await renewer.renew({
      authorizationId: authorization.id,
      userId: actorUserId,
      trigger: "use",
    });
    if (result.outcome === "reauthorization-required")
      throw new GitHubControlPlaneForbidden();
    if (result.outcome === "unavailable" || result.outcome === "rate-limited")
      throw new GitHubProviderError({
        category: result.outcome,
        ...(result.outcome === "rate-limited" && result.retryAt !== undefined
          ? { retryAt: new Date(result.retryAt) }
          : {}),
      });
  };

  /**
   * The user's current GitHub App user access token for native Git and `gh`.
   * GitHub disables the previous token when a refresh token is used, so it
   * is renewed early, by the cron and by the coordinator. A renewal may
   * rotate the pair and remove the reference this request read; follow the
   * current reference instead.
   */
  const userAccessToken = async (actorUserId: string) => {
    const unexpired = (authorization: AuthorizationRow, marginMs: number) =>
      authorization.expires_at === null ||
      Date.parse(authorization.expires_at) > Date.now() + marginMs;
    let authorization = await activeAuthorization(db, actorUserId);
    if (!unexpired(authorization, USER_TOKEN_REFRESH_MARGIN_MS)) {
      try {
        await refresh(actorUserId);
      } catch (cause) {
        const current = await activeAuthorization(db, actorUserId);
        // Unless another request rotated the pair, keep serving the current
        // token until it actually expires, for example during an outage.
        if (
          current.access_token_reference_id ===
            authorization.access_token_reference_id &&
          !unexpired(current, 30_000)
        )
          throw cause;
      }
      authorization = await activeAuthorization(db, actorUserId);
    }
    const read = (row: AuthorizationRow) =>
      readAccessToken(
        vault,
        keyring,
        actorUserId,
        row.access_token_reference_id,
      );
    try {
      return await read(authorization);
    } catch (cause) {
      const current = await activeAuthorization(db, actorUserId);
      if (
        current.access_token_reference_id ===
        authorization.access_token_reference_id
      )
        throw cause;
      return read(current);
    }
  };

  const revokeAuthorization = async (actorUserId: string) => {
    const authorization = await activeAuthorization(db, actorUserId);
    const owner = personalOwner(actorUserId);
    const accessToken = await readAccessToken(
      vault,
      keyring,
      actorUserId,
      authorization.access_token_reference_id,
    );
    const now = nowIso();
    const personalGrants = await db
      .prepare(`
        SELECT id FROM github_owner_grant
         WHERE owner_scope = 'personal' AND owner_id = ? AND status = 'active'
      `)
      .bind(actorUserId)
      .all<{ id: string }>();
    const revoked = await db.batch([
      db
        .prepare(`
          UPDATE github_user_authorization
             SET status = 'revoked', access_token_reference_id = NULL,
                 refresh_token_reference_id = NULL, updated_at = ?
           WHERE id = ? AND status = 'active'
        `)
        .bind(now, authorization.id),
      incrementEpoch(db, "user-authorization", authorization.id, now),
      db
        .prepare(`
          UPDATE github_owner_grant
             SET status = 'reauthorization-required', updated_at = ?
           WHERE owner_scope = 'personal' AND owner_id = ? AND status = 'active'
        `)
        .bind(now, actorUserId),
      ...personalGrants.results.map((grant) =>
        incrementEpoch(db, "owner-grant", grant.id, now),
      ),
    ]);
    if (revoked[0]?.meta.changes !== 1) throw new GitHubControlPlaneInvalid();
    const references = [
      authorization.access_token_reference_id,
      authorization.refresh_token_reference_id,
    ].filter((reference): reference is string => reference !== null);
    try {
      await provider.revoke(accessToken);
    } finally {
      await Promise.all(
        references.map((reference) =>
          Effect.runPromise(
            Effect.ignore(
              vault.remove(
                owner,
                integrationCredentialReferenceFor(reference as never),
              ),
            ),
          ),
        ),
      );
    }
  };

  const disconnect = async (
    actorUserId: string,
    grantId: string,
    owner: GitHubOwner,
  ) => {
    const grant = await db
      .prepare(`
        SELECT installation_id, repository_scope FROM github_owner_grant
         WHERE id = ? AND owner_scope = ? AND owner_id = ?
           AND status != 'disconnected'
      `)
      .bind(grantId, owner.scope, owner.id)
      .first<{
        installation_id: string;
        repository_scope: "installation" | "selected";
      }>();
    if (grant === null) throw new GitHubControlPlaneForbidden();
    if (grant.repository_scope === "selected") {
      // A collaborator's grant is someone else's installation: drop only the
      // grant, never the installation or its owner's grant.
      const now = nowIso();
      await db.batch(dropCollaboratorGrant(db, grantId, now));
      return;
    }
    const authorization = await activeAuthorization(db, actorUserId);
    const accessToken = await readAccessToken(
      vault,
      keyring,
      actorUserId,
      authorization.access_token_reference_id,
    );
    const account = await db
      .prepare(`
        SELECT provider_account_id AS id, provider_account_login AS login,
               provider_account_type AS type
          FROM github_installation WHERE installation_id = ?
      `)
      .bind(grant.installation_id)
      .first<{ id: string; login: string; type: string }>();
    if (
      account === null ||
      !(await administersInstallation(
        accessToken,
        authorization.provider_account_id,
        account,
      ))
    ) {
      // Uninstalling is for whoever controls the installation. Anyone else
      // loses only their own grant.
      const now = nowIso();
      await db.batch([
        db
          .prepare(
            "DELETE FROM github_owner_repository_selection WHERE owner_grant_id = ?",
          )
          .bind(grantId),
        db
          .prepare(`
            UPDATE github_owner_grant SET status = 'disconnected', updated_at = ?
             WHERE id = ?
          `)
          .bind(now, grantId),
        incrementEpoch(db, "owner-grant", grantId, now),
      ]);
      return;
    }
    const appJwt = await createGitHubAppJwt({
      appId: config.appId,
      privateKeyPem: Redacted.value(config.privateKeyPem),
    });

    await provider.deleteInstallation(appJwt, grant.installation_id);

    const now = nowIso();
    const installationGrants = await db
      .prepare("SELECT id FROM github_owner_grant WHERE installation_id = ?")
      .bind(grant.installation_id)
      .all<{ id: string }>();
    const result = await db.batch([
      db
        .prepare(`
          UPDATE github_installation
             SET status = 'removed', removed_at = ?, updated_at = ?
           WHERE installation_id = ?
        `)
        .bind(now, now, grant.installation_id),
      db
        .prepare(`
          UPDATE github_owner_grant
             SET status = 'disconnected', updated_at = ?
           WHERE installation_id = ? AND status != 'disconnected'
        `)
        .bind(now, grant.installation_id),
      db
        .prepare(`
          UPDATE github_installation_repository
             SET entitled = 0, last_reconciled_at = ?
           WHERE installation_id = ?
        `)
        .bind(now, grant.installation_id),
      db
        .prepare(
          "DELETE FROM github_owner_repository_selection WHERE installation_id = ?",
        )
        .bind(grant.installation_id),
      db
        .prepare(`
          UPDATE github_user_authorization
             SET status = 'revoked', access_token_reference_id = NULL,
                 refresh_token_reference_id = NULL, updated_at = ?
           WHERE id = ? AND status = 'active'
             AND NOT EXISTS (
               SELECT 1 FROM github_owner_grant
                WHERE owner_scope = 'personal' AND owner_id = ?
                  AND status != 'disconnected'
             )
        `)
        .bind(now, authorization.id, actorUserId),
      db
        .prepare(`
        INSERT INTO github_authorization_epoch (subject_kind, subject_id, epoch, updated_at)
        SELECT 'user-authorization', ?, 2, ? WHERE changes() = 1
        ON CONFLICT(subject_kind, subject_id) DO UPDATE SET
          epoch = epoch + 1, updated_at = excluded.updated_at
      `)
        .bind(authorization.id, now),
      incrementEpoch(db, "installation", grant.installation_id, now),
      ...installationGrants.results.map((row) =>
        incrementEpoch(db, "owner-grant", row.id, now),
      ),
    ]);
    // Other installations still use this user's renewable authorization.
    if (result[4]?.meta.changes !== 1) return;

    try {
      await provider.revoke(accessToken);
    } catch (cause) {
      sourceControlLogger.warn(
        "GitHub OAuth token revocation failed after App uninstall.",
        {
          event: "github_disconnect_oauth_revoke_failed",
          failureCategory:
            cause instanceof GitHubProviderError
              ? `provider:${cause.category}`
              : "unknown",
        },
      );
    } finally {
      const references = [
        authorization.access_token_reference_id,
        authorization.refresh_token_reference_id,
      ].filter((reference): reference is string => reference !== null);
      await Promise.all(
        references.map((reference) =>
          Effect.runPromise(
            Effect.ignore(
              vault.remove(
                personalOwner(actorUserId),
                integrationCredentialReferenceFor(reference as never),
              ),
            ),
          ),
        ),
      );
    }
  };

  return {
    beginAuthorization,
    completeAuthorization,
    beginInstallation,
    completeInstallation,
    reconcile,
    refresh,
    syncCollaboratorGrants,
    syncCollaboratorGrantsQuietly,
    userAccessToken,
    revokeAuthorization,
    disconnect,
    provider,
  };
};

/** The user's current GitHub user access token; see `userAccessToken`. */
export const readGitHubUserAccessToken = async (
  bindings: GitHubEnv,
  db: D1Database,
  userId: string,
) => {
  const config = await Effect.runPromise(loadGitHubAppConfiguration(bindings));
  const keyring = await Effect.runPromise(
    loadConfigEncryptionKeyring(bindings),
  );
  const vault = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* IntegrationCredentialVault;
    }).pipe(Effect.provide(IntegrationCredentialVaultD1(db))),
  );
  return createGitHubControlPlane({
    db,
    config,
    keyring,
    vault,
    renewer: githubRenewerFor(bindings, db),
  }).userAccessToken(userId);
};

/**
 * Matches the user's collaborator grants to GitHub (`syncCollaboratorGrants`)
 * without failing: at most once a minute unless `force`.
 */
export const syncGitHubCollaboratorGrants = async (
  bindings: GitHubEnv,
  db: D1Database,
  userId: string,
  force = true,
) => {
  let controlPlane: ReturnType<typeof createGitHubControlPlane>;
  try {
    const config = await Effect.runPromise(
      loadGitHubAppConfiguration(bindings),
    );
    const keyring = await Effect.runPromise(
      loadConfigEncryptionKeyring(bindings),
    );
    const vault = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* IntegrationCredentialVault;
      }).pipe(Effect.provide(IntegrationCredentialVaultD1(db))),
    );
    controlPlane = createGitHubControlPlane({
      db,
      config,
      keyring,
      vault,
      renewer: githubRenewerFor(bindings, db),
    });
  } catch {
    // A deployment without the GitHub App has no grants to sync.
    return;
  }
  await controlPlane.syncCollaboratorGrantsQuietly(userId, force);
};

/** The person's GitHub sign-in, for Settings to ask for a reconnect. */
export const readGitHubUserAuthorizationStatus = async (
  db: D1Database,
  userId: string,
) => {
  const row = await db
    .prepare(`
      SELECT provider_account_login, status FROM github_user_authorization
       WHERE user_id = ? AND status IN ('active', 'reauthorization-required')
       ORDER BY updated_at DESC, id DESC LIMIT 1
    `)
    .bind(userId)
    .first<{
      provider_account_login: string;
      status: "active" | "reauthorization-required";
    }>();
  return row === null
    ? undefined
    : { login: row.provider_account_login, status: row.status };
};

export const listGitHubGrants = async (db: D1Database, owner: GitHubOwner) => {
  const grants = await db
    .prepare(`
      SELECT grant_row.id, grant_row.owner_scope, grant_row.owner_id,
             grant_row.installation_id, grant_row.status,
             installation.status AS installation_status,
             installation.provider_account_id, installation.provider_account_login,
             installation.provider_account_type, installation.repository_selection
        FROM github_owner_grant AS grant_row
        JOIN github_installation AS installation
          ON installation.installation_id = grant_row.installation_id
       WHERE grant_row.owner_scope = ? AND grant_row.owner_id = ?
         AND grant_row.status != 'disconnected'
       ORDER BY grant_row.id
    `)
    .bind(owner.scope, owner.id)
    .all<Record<string, string>>();
  return Promise.all(
    grants.results.map(async (grant) => {
      const repositories = await db
        .prepare(`
          SELECT repository.provider_repository_id, repository.full_name,
                 repository.web_url, repository.visibility
            FROM github_installation_repository AS repository
            JOIN github_owner_grant AS grant_row ON grant_row.id = ?
           WHERE repository.installation_id = ? AND repository.entitled = 1
             AND ${grantReachesRepositorySql("grant_row", "repository")}
           ORDER BY repository.provider_repository_id
        `)
        .bind(grant.id, grant.installation_id)
        .all<Record<string, string | number>>();
      return {
        id: grant.id,
        ownerScope: grant.owner_scope,
        ownerId: grant.owner_id,
        installationId: grant.installation_id,
        status: grant.status,
        installationStatus: grant.installation_status,
        account: {
          id: grant.provider_account_id,
          login: grant.provider_account_login,
          type: grant.provider_account_type,
        },
        repositorySelection: grant.repository_selection,
        repositories: repositories.results.map((repository) => ({
          id: String(repository.provider_repository_id),
          fullName: String(repository.full_name),
          webUrl: String(repository.web_url),
          visibility: repository.visibility,
        })),
      };
    }),
  );
};
