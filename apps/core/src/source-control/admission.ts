import type { SourceControlAccessDenied, ThreadSourceIntent } from "@dx/domain";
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
  SourceThreadRead,
} from "./provider.js";
import {
  createSourceControlRegistry,
  type SourceControlRegistry,
} from "./provider-registry.js";
import type { RepositoryReader } from "./repository-reader.js";

/**
 * The adapters as far as D1 alone answers them: admitting a run and healing
 * read nothing else.
 */
const d1Registry = (db: D1Database) =>
  createSourceControlRegistry({ db, env: {} });

/** What admission reads: D1, and the adapters it asks. */
export interface AdmissionHandles {
  readonly db: D1Database;
  readonly registry: SourceControlRegistry;
}

export type { SourceOwner } from "./authority.js";

export type { AuthorizedSource, ReadFilesRequest } from "./provider.js";

const deny = (
  reason: ConstructorParameters<typeof SourceControlAccessDenied>[0]["reason"],
  action: ConstructorParameters<typeof SourceControlAccessDenied>[0]["action"],
) => sourceAccessDenied(reason, action);

/** The enabled adapter for a stored provider id, or a refusal to rebind. */
const adapterOf = (
  registry: SourceControlRegistry,
  provider: unknown,
): SourceControlProvider => {
  const adapter =
    typeof provider === "string" ? registry.adapterFor(provider) : undefined;
  if (adapter === undefined) throw deny("unsupported-provider", "rebind");
  return adapter;
};

export const authorizeSource = async (
  { registry }: AdmissionHandles,
  input: {
    readonly owner: SourceOwner;
    readonly grantId: string;
    readonly repositoryId: string;
    readonly provider: string;
    readonly workspaceId?: string;
    readonly readFiles?: ReadFilesRequest;
    readonly waitUntil?: (promise: Promise<unknown>) => void;
  },
): Promise<AuthorizedSource> => {
  const { provider, ...rest } = input;
  return adapterOf(registry, provider).authorize(rest);
};

export interface ProjectSourceInput {
  readonly projectId: string;
  readonly ownerUserId: string;
  readonly preferredGrantId?: string;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * What a Project's repository is to `ownerUserId`, from D1 alone: absent
 * (`undefined`, also when the Project is out of reach), an anonymous Git
 * locator, or a connected repository with the connection that user reaches it
 * through.
 */
const resolveProjectSourceTarget = async (
  handles: AdmissionHandles,
  input: ProjectSourceInput,
) => {
  const { registry } = handles;
  const binding = await handles.db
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
        registry.adapterFor(String(binding.provider)) === undefined) ||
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
  const adapter = adapterOf(registry, binding.provider);
  // A Thread clones on behalf of its creator: a personal grant authorizes only
  // the user who holds it. Another member of a workspace Project's workspace
  // uses their own connection to the same repository.
  const findMemberGrant = () =>
    memberSourceGrant({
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
      userId: input.ownerUserId,
      missing: memberGrant === null,
    });
    memberGrant = await findMemberGrant();
  }
  if (memberGrant === null) throw deny("grant-missing", "reconnect");
  // Another member's personal binding: the one question every place that
  // starts a Thread asks (`viewerReaches` with `ask`, which the Project
  // picker and create_thread ask through projects/access.ts), so admission
  // never admits where they would refuse. Bitbucket asks it of Bitbucket
  // with the person's own token, keeping the answer a while; an undecided
  // answer is no.
  if (memberGrant !== undefined) {
    const repositoryId = String(binding.provider_repository_id);
    const reach = await adapter.viewerReaches(
      input.ownerUserId,
      [repositoryId],
      {
        ask: {
          workspaces: new Map(
            binding.provider_workspace_id === null
              ? []
              : [[repositoryId, String(binding.provider_workspace_id)]],
          ),
        },
      },
    );
    // No answer (an outage, a slow provider, a refused token) is left to
    // `authorize`'s own live call, which answers 503 or 409: an outage
    // never reads as access removed.
    if (
      !reach.unanswered?.has(repositoryId) &&
      (!reach.decided || !reach.reaches.has(repositoryId))
    )
      throw reach.connected
        ? deny("repository-access-removed", "rebind")
        : deny("grant-missing", "reconnect");
  }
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
  handles: AdmissionHandles,
  input: ProjectSourceInput & { readonly readFiles?: ReadFilesRequest },
) => {
  const target = await resolveProjectSourceTarget(handles, input);
  if (target === undefined || target.kind === "anonymous") return target;
  const source = await authorizeSource(handles, {
    owner: target.owner,
    grantId: target.grantId,
    repositoryId: target.repositoryId,
    provider: target.provider,
    ...(target.workspaceId === undefined
      ? {}
      : { workspaceId: target.workspaceId }),
    ...(input.readFiles === undefined ? {} : { readFiles: input.readFiles }),
    waitUntil: input.waitUntil,
  });
  return {
    kind: "authorized" as const,
    ...source,
    bindingRevision: target.bindingRevision,
  };
};

/**
 * Admits a run at Orb start, from D1 alone: the Thread is active and, when it
 * has a connected source, the grant it captured is still live, entitled, and
 * at the captured epochs, and its Project still binds the snapshot's
 * revision. It makes no provider calls. Source control reads only its own
 * rows, by thread_id; `thread` is the caller's read of the Thread (its owner
 * and Project when active, else undefined), made beside this one, so the
 * run start's round trips do not grow. Credentialed commands still re-check
 * through `SourceRuntimeBroker`.
 */
const checkRunStart = async (
  { db, registry }: AdmissionHandles,
  threadId: string,
  thread: Promise<SourceThreadRead | undefined>,
) => {
  const [row, active] = await Promise.all([
    db
      .prepare(`
      SELECT snapshot.project_id, snapshot.provider, snapshot.binding_revision,
             repository.binding_revision AS project_binding_revision,
             authority.owner_grant_id, authority.installation_id,
             authority.provider_repository_id, authority.authorization_epoch,
             authority.installation_epoch, authority.policy_revision
        FROM thread_source_snapshot AS snapshot
        LEFT JOIN thread_source_authority AS authority ON authority.thread_id = snapshot.thread_id
        LEFT JOIN project_repository AS repository ON repository.project_id = snapshot.project_id
       WHERE snapshot.thread_id = ?
       LIMIT 1
    `)
      .bind(threadId)
      .first<Record<string, string | number | null>>(),
    thread,
  ]);
  if (active === undefined || !active.active)
    throw new Error("Thread is not active.");
  if (row === null || row.provider == null || row.owner_grant_id == null)
    return;
  // A Thread's Project never changes; a snapshot of another is not its own.
  if (row.project_id !== active.thread.projectId)
    throw deny("stale-snapshot", "rebind");
  if (row.project_binding_revision !== row.binding_revision)
    throw deny("stale-snapshot", "rebind");
  await adapterOf(registry, row.provider).checkRunStart({
    read: active,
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
  handles: AdmissionHandles,
  input: Parameters<typeof checkProjectSource>[1],
) =>
  withHealedSource(
    () =>
      healProjectSourceAuthority(
        handles.db,
        handles.registry.adapterFor,
        input.projectId,
        input.ownerUserId,
      ),
    () => checkProjectSource(handles, input),
  );

/**
 * Admits a run at Orb start (`checkRunStart`). A refused Thread whose
 * captured connection was replaced moves to its owner's live connection to
 * the same repository (`healThreadSourceAuthority`), then is checked again.
 * Only an active Thread heals: the check refuses any other before it can be
 * refused for its source. `thread` is the caller's read of the Thread
 * (activation's target read); an archived or deleted Thread's read is
 * inactive, and refused.
 */
export const authorizeRunStart = (
  db: D1Database,
  threadId: string,
  thread: Promise<SourceThreadRead | undefined>,
  registry: SourceControlRegistry = d1Registry(db),
) =>
  withHealedSource(
    async () => {
      const read = await thread;
      return read === undefined
        ? false
        : healThreadSourceAuthority(db, registry.adapterFor, read);
    },
    () => checkRunStart({ db, registry }, threadId, thread),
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
  handles: AdmissionHandles,
  input: ProjectSourceInput & {
    readonly read: (reader: RepositoryReader) => Promise<A>;
  },
) =>
  withHealedSource(
    () =>
      healProjectSourceAuthority(
        handles.db,
        handles.registry.adapterFor,
        input.projectId,
        input.ownerUserId,
      ),
    async () => {
      const target = await resolveProjectSourceTarget(handles, input);
      if (target === undefined || target.kind === "anonymous") return target;
      return {
        kind: "read" as const,
        value: await target.adapter.readRepository(
          {
            owner: target.owner,
            grantId: target.grantId,
            repositoryId: target.repositoryId,
            ...(target.workspaceId === undefined
              ? {}
              : { workspaceId: target.workspaceId }),
            ...(input.waitUntil === undefined
              ? {}
              : { waitUntil: input.waitUntil }),
          },
          input.read,
        ),
      };
    },
  );
