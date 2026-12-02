import type { SourceControlAccessDenied, ThreadSourceIntent } from "@dx/domain";
import type { Bindings } from "../http/types.js";
import { type SourceOwner, sourceAccessDenied } from "./authority.js";
import {
  healProjectSourceAuthority,
  healThreadSourceAuthority,
  memberSourceGrant,
  withHealedSource,
} from "./heal.js";
import type {
  AuthorizedSource,
  ReadFilesRequest,
  SourceControlProvider,
} from "./provider.js";
import { sourceControlProvider } from "./provider-registry.js";
import type { RepositoryReader } from "./repository-reader.js";

export type { SourceOwner } from "./authority.js";

export type { AuthorizedSource, ReadFilesRequest } from "./provider.js";

const deny = (
  reason: ConstructorParameters<typeof SourceControlAccessDenied>[0]["reason"],
  action: ConstructorParameters<typeof SourceControlAccessDenied>[0]["action"],
) => sourceAccessDenied(reason, action);

/** The enabled adapter for a stored provider id, or a refusal to rebind. */
const adapterOf = (provider: unknown): SourceControlProvider => {
  const adapter =
    typeof provider === "string" ? sourceControlProvider(provider) : undefined;
  if (adapter === undefined) throw deny("unsupported-provider", "rebind");
  return adapter;
};

export const authorizeSource = async (input: {
  readonly db: D1Database;
  readonly bindings: Bindings;
  readonly owner: SourceOwner;
  readonly grantId: string;
  readonly repositoryId: string;
  readonly provider: string;
  readonly workspaceId?: string;
  readonly readFiles?: ReadFilesRequest;
  readonly fetcher?: typeof fetch;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<AuthorizedSource> => {
  const { provider, ...rest } = input;
  return adapterOf(provider).authorize(rest);
};

interface ProjectSourceInput {
  readonly db: D1Database;
  readonly bindings: Bindings;
  readonly projectId: string;
  readonly ownerUserId: string;
  readonly preferredGrantId?: string;
  readonly fetcher?: typeof fetch;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * What a Project's repository is to `ownerUserId`, from D1 alone: absent
 * (`undefined`, also when the Project is out of reach), an anonymous Git
 * locator, or a connected repository with the connection that user reaches it
 * through.
 */
const resolveProjectSourceTarget = async (input: ProjectSourceInput) => {
  const binding = await input.db
    .prepare(`
      SELECT repository.provider, repository.binding_revision,
             repository.full_name, repository.clone_url,
             authority.project_id AS authority_project_id,
             authority.owner_scope, authority.owner_id, authority.owner_grant_id,
             authority.provider_repository_id, authority.provider_workspace_id,
             authority.provenance,
             authority.source_health
        FROM project_repository AS repository
        LEFT JOIN project_source_authority AS authority
          ON authority.project_id = repository.project_id
         AND authority.binding_revision = repository.binding_revision
       WHERE repository.project_id = ?
         AND EXISTS (
           SELECT 1 FROM projects
            WHERE id = ?
              AND ((workspace_id IS NULL AND owner_user_id = ?)
                OR workspace_id = (
                  SELECT member.organizationId FROM member
                    JOIN organization ON organization.id = member.organizationId
                   WHERE member.userId = ? AND organization.lifecycleState = 'active')))
    `)
    .bind(
      input.projectId,
      input.projectId,
      input.ownerUserId,
      input.ownerUserId,
    )
    .first<Record<string, string | number | null>>();
  if (binding === null) return undefined;
  if (binding.authority_project_id === null) {
    if (
      (binding.provider !== "git" &&
        sourceControlProvider(String(binding.provider)) === undefined) ||
      typeof binding.clone_url !== "string" ||
      typeof binding.full_name !== "string"
    )
      throw deny("stale-binding", "rebind");
    return {
      kind: "anonymous" as const,
      bindingRevision: Number(binding.binding_revision),
      provider: binding.provider as ThreadSourceIntent["provider"],
      repositoryName: binding.full_name,
      cloneUrl: binding.clone_url,
    };
  }
  if (binding.owner_grant_id === null) throw deny("stale-binding", "rebind");
  if (
    binding.provenance !== "live-grant" ||
    binding.source_health !== "available" ||
    typeof binding.clone_url !== "string"
  )
    throw deny("stale-binding", "rebind");
  const adapter = adapterOf(binding.provider);
  // A Thread clones on behalf of its creator: a personal grant authorizes only
  // the user who holds it. Another member of a workspace Project's workspace
  // uses their own connection to the same repository.
  const findMemberGrant = () =>
    memberSourceGrant(input.db, {
      provider: adapter,
      userId: input.ownerUserId,
      repositoryId: String(binding.provider_repository_id),
      ...(input.preferredGrantId === undefined
        ? {}
        : { preferredGrantId: input.preferredGrantId }),
    });
  let memberGrant =
    binding.owner_scope === "personal" && binding.owner_id !== input.ownerUserId
      ? await findMemberGrant()
      : undefined;
  // A grant that comes from someone else's connection (a GitHub collaborator
  // on the creator's installation) is checked now when the person has none,
  // and kept fresh when they reach only selected repositories.
  if (
    adapter.refreshMemberGrants !== undefined &&
    (memberGrant === null || memberGrant?.repositoryScope === "selected")
  ) {
    await adapter.refreshMemberGrants({
      bindings: input.bindings,
      db: input.db,
      userId: input.ownerUserId,
      missing: memberGrant === null,
    });
    memberGrant = await findMemberGrant();
  }
  if (memberGrant === null) throw deny("grant-missing", "reconnect");
  return {
    kind: "connected" as const,
    bindingRevision: Number(binding.binding_revision),
    provider: adapter.descriptor.provider,
    adapter,
    owner:
      memberGrant === undefined
        ? {
            scope: binding.owner_scope as "personal" | "workspace",
            id: String(binding.owner_id),
          }
        : { scope: "personal" as const, id: input.ownerUserId },
    grantId:
      memberGrant === undefined
        ? String(binding.owner_grant_id)
        : memberGrant.id,
    repositoryId: String(binding.provider_repository_id),
    ...(binding.provider_workspace_id === null
      ? {}
      : { workspaceId: String(binding.provider_workspace_id) }),
  };
};

const checkProjectSource = async (
  input: ProjectSourceInput & { readonly readFiles?: ReadFilesRequest },
) => {
  const target = await resolveProjectSourceTarget(input);
  if (target === undefined || target.kind === "anonymous") return target;
  const source = await authorizeSource({
    db: input.db,
    bindings: input.bindings,
    owner: target.owner,
    grantId: target.grantId,
    repositoryId: target.repositoryId,
    provider: target.provider,
    ...(target.workspaceId === undefined
      ? {}
      : { workspaceId: target.workspaceId }),
    ...(input.readFiles === undefined ? {} : { readFiles: input.readFiles }),
    fetcher: input.fetcher,
    waitUntil: input.waitUntil,
  });
  return {
    kind: "authorized" as const,
    ...source,
    bindingRevision: target.bindingRevision,
  };
};

export const authorizeThreadSource = async (input: {
  readonly db: D1Database;
  readonly bindings: Bindings;
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly fetcher?: typeof fetch;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}) => {
  const row = await input.db
    .prepare(`
      SELECT thread.project_id, snapshot.binding_revision,
             authority.owner_grant_id, authority.installation_id,
             authority.provider_repository_id, authority.authorization_epoch,
             authority.installation_epoch, authority.policy_revision,
             repository.project_id AS repository_project_id,
             intent.thread_id AS intent_thread_id
        FROM threads AS thread
        LEFT JOIN thread_source_snapshot AS snapshot ON snapshot.thread_id = thread.id
        LEFT JOIN thread_source_authority AS authority ON authority.thread_id = thread.id
        LEFT JOIN thread_source_intent AS intent ON intent.thread_id = thread.id
        LEFT JOIN project_repository AS repository ON repository.project_id = thread.project_id
       WHERE thread.id = ? AND thread.owner_user_id = ?
    `)
    .bind(input.threadId, input.ownerUserId)
    .first<Record<string, string | number | null>>();
  if (row === null || row.repository_project_id === null) return;
  if (row.owner_grant_id === null) return;
  const provider = await input.db
    .prepare("SELECT provider FROM thread_source_snapshot WHERE thread_id = ?")
    .bind(input.threadId)
    .first<{ provider: string }>();
  const recheck = adapterOf(provider?.provider).recheckThreadSource;
  if (recheck !== undefined) {
    await recheck({
      db: input.db,
      bindings: input.bindings,
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      ...(input.fetcher === undefined ? {} : { fetcher: input.fetcher }),
    });
    return;
  }
  const source = await authorizeProjectSource({
    db: input.db,
    bindings: input.bindings,
    projectId: String(row.project_id),
    ownerUserId: input.ownerUserId,
    preferredGrantId: String(row.owner_grant_id),
    fetcher: input.fetcher,
    waitUntil: input.waitUntil,
  });
  if (
    source === undefined ||
    source.kind !== "authorized" ||
    source.bindingRevision !== Number(row.binding_revision) ||
    source.grantId !== row.owner_grant_id ||
    source.installationId !== row.installation_id ||
    source.providerRepositoryId !== row.provider_repository_id ||
    source.authorizationEpoch !== Number(row.authorization_epoch) ||
    source.installationEpoch !== Number(row.installation_epoch) ||
    source.policyRevision !== Number(row.policy_revision)
  )
    throw deny("stale-snapshot", "rebind");
};

/**
 * Admits a run at Orb start, from D1 alone: the Thread is active and, when it
 * has a connected source, the grant it captured is still live, entitled, and
 * at the captured epochs, and its Project still binds the snapshot's
 * revision. It makes no provider calls, and a Thread without a connected
 * source costs the lifecycle read it already made. Credentialed commands
 * still re-check through `SourceRuntimeBroker`.
 */
const checkRunStart = async (db: D1Database, threadId: string) => {
  const row = await db
    .prepare(`
      SELECT thread.lifecycle_state, thread.owner_user_id,
             snapshot.provider, snapshot.binding_revision,
             repository.binding_revision AS project_binding_revision,
             authority.owner_grant_id, authority.installation_id,
             authority.provider_repository_id, authority.authorization_epoch,
             authority.installation_epoch, authority.policy_revision
        FROM threads AS thread
        LEFT JOIN thread_source_snapshot AS snapshot ON snapshot.thread_id = thread.id
        LEFT JOIN thread_source_authority AS authority ON authority.thread_id = thread.id
        LEFT JOIN project_repository AS repository ON repository.project_id = thread.project_id
       WHERE thread.id = ?
       LIMIT 1
    `)
    .bind(threadId)
    .first<Record<string, string | number | null>>();
  if (row?.lifecycle_state !== "active")
    throw new Error("Thread is not active.");
  if (row.provider == null || row.owner_grant_id == null) return;
  if (row.project_binding_revision !== row.binding_revision)
    throw deny("stale-snapshot", "rebind");
  await adapterOf(row.provider).checkRunStart(db, {
    threadId,
    ownerUserId: String(row.owner_user_id),
    grantId: String(row.owner_grant_id),
    installationId:
      row.installation_id === null ? null : String(row.installation_id),
    providerRepositoryId: String(row.provider_repository_id),
    authorizationEpoch: Number(row.authorization_epoch),
    installationEpoch: Number(row.installation_epoch),
    policyRevision: Number(row.policy_revision),
  });
};

export const authorizeProjectSource = (
  input: Parameters<typeof checkProjectSource>[0],
) =>
  withHealedSource(
    () =>
      healProjectSourceAuthority(input.db, input.projectId, input.ownerUserId),
    () => checkProjectSource(input),
  );

/**
 * Admits a run at Orb start (`checkRunStart`). A Thread whose captured
 * connection was replaced moves to its owner's live connection to the same
 * repository first (`healThreadSourceAuthority`).
 */
export const authorizeRunStart = (db: D1Database, threadId: string) =>
  withHealedSource(
    () => healThreadSourceAuthority(db, threadId),
    () => checkRunStart(db, threadId),
  );

/**
 * What `read` answered for a Project's connected repository, read through the
 * viewer's own connection, as the provider's adapter leases it, rechecked
 * afterwards. A Project without a
 * repository answers `undefined`, and one bound to an anonymous Git locator
 * answers that locator for the caller to read publicly. Provider and access
 * errors pass through unmapped, after one heal onto the viewer's live
 * connection to the same repository.
 */
export const readProjectRepository = <A>(
  input: ProjectSourceInput & {
    readonly read: (reader: RepositoryReader) => Promise<A>;
  },
) =>
  withHealedSource(
    () =>
      healProjectSourceAuthority(input.db, input.projectId, input.ownerUserId),
    async () => {
      const target = await resolveProjectSourceTarget(input);
      if (target === undefined || target.kind === "anonymous") return target;
      return {
        kind: "read" as const,
        value: await target.adapter.readRepository(
          {
            db: input.db,
            bindings: input.bindings,
            owner: target.owner,
            grantId: target.grantId,
            repositoryId: target.repositoryId,
            ...(target.workspaceId === undefined
              ? {}
              : { workspaceId: target.workspaceId }),
            ...(input.fetcher === undefined ? {} : { fetcher: input.fetcher }),
            ...(input.waitUntil === undefined
              ? {}
              : { waitUntil: input.waitUntil }),
          },
          input.read,
        ),
      };
    },
  );
