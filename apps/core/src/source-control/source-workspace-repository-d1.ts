import {
  PersistenceUnavailable,
  SourceWorkspaceRepository,
  type SourceWorkspaceThread,
  ThreadSourceAuthority,
  ThreadSourceIntent,
  ThreadSourceSnapshot,
} from "@dx/domain";
import { Effect, Layer, Schema } from "effect";
import {
  createSourceControlRegistry,
  type SourceControlRegistry,
} from "./provider-registry.js";

const SourceRow = Schema.Struct({
  snapshot_thread_id: Schema.NullOr(Schema.String),
  snapshot_project_id: Schema.NullOr(Schema.String),
  snapshot_binding_revision: Schema.NullOr(Schema.Number),
  snapshot_provider: Schema.NullOr(Schema.String),
  snapshot_repository_full_name: Schema.NullOr(Schema.String),
  snapshot_clone_url: Schema.NullOr(Schema.String),
  snapshot_default_branch: Schema.NullOr(Schema.String),
  snapshot_initial_ref: Schema.NullOr(Schema.String),
  snapshot_initial_commit_sha: Schema.NullOr(Schema.String),
  snapshot_created_at: Schema.NullOr(Schema.String),
  intent_thread_id: Schema.NullOr(Schema.String),
  intent_project_id: Schema.NullOr(Schema.String),
  intent_binding_revision: Schema.NullOr(Schema.Number),
  intent_provider: Schema.NullOr(Schema.String),
  intent_repository_full_name: Schema.NullOr(Schema.String),
  intent_clone_url: Schema.NullOr(Schema.String),
  intent_created_at: Schema.NullOr(Schema.String),
  owner_grant_id: Schema.NullOr(Schema.String),
  installation_id: Schema.NullOr(Schema.String),
  provider_workspace_id: Schema.NullOr(Schema.String),
  provider_repository_id: Schema.NullOr(Schema.String),
  authorization_epoch: Schema.NullOr(Schema.Number),
  installation_epoch: Schema.NullOr(Schema.Number),
  policy_revision: Schema.NullOr(Schema.Number),
  private_submodule_repository_ids_json: Schema.NullOr(Schema.String),
  pre_clone_script: Schema.optional(Schema.NullOr(Schema.String)),
  setup_script: Schema.optional(Schema.NullOr(Schema.String)),
  resume_script: Schema.optional(Schema.NullOr(Schema.String)),
  desktop_resume_script: Schema.optional(Schema.NullOr(Schema.String)),
  orb_import_pending: Schema.optional(Schema.NullOr(Schema.Number)),
});

const unavailable = (operation: string) => (cause: unknown) =>
  PersistenceUnavailable.new({ operation }, cause);

/**
 * The Thread's source rows, by thread_id, and its Project's Orb scripts, by
 * the Project its caller passes: source control reads no `threads` row.
 */
const load = async (
  db: D1Database,
  registry: SourceControlRegistry,
  { threadId, ownerUserId, projectId }: SourceWorkspaceThread,
) => {
  const raw = await db
    .prepare(`
      SELECT snapshot.thread_id AS snapshot_thread_id,
             snapshot.project_id AS snapshot_project_id,
             snapshot.binding_revision AS snapshot_binding_revision,
             snapshot.provider AS snapshot_provider,
             snapshot.repository_full_name AS snapshot_repository_full_name,
             snapshot.clone_url AS snapshot_clone_url,
             snapshot.default_branch AS snapshot_default_branch,
             snapshot.initial_ref AS snapshot_initial_ref,
             snapshot.initial_commit_sha AS snapshot_initial_commit_sha,
             snapshot.created_at AS snapshot_created_at,
             intent.thread_id AS intent_thread_id,
             intent.project_id AS intent_project_id,
             intent.binding_revision AS intent_binding_revision,
             intent.provider AS intent_provider,
             intent.repository_full_name AS intent_repository_full_name,
             intent.clone_url AS intent_clone_url,
             intent.created_at AS intent_created_at,
             authority.owner_grant_id, authority.installation_id,
             authority.provider_workspace_id,
             authority.provider_repository_id, authority.authorization_epoch,
             authority.installation_epoch, authority.policy_revision,
             authority.private_submodule_repository_ids_json,
             (SELECT body FROM project_orb_script
               WHERE project_id = thread.project_id AND kind = 'pre-clone')
               AS pre_clone_script,
             (SELECT body FROM project_orb_script
               WHERE project_id = thread.project_id AND kind = 'setup')
               AS setup_script,
             (SELECT body FROM project_orb_script
               WHERE project_id = thread.project_id AND kind = 'resume')
               AS resume_script,
             (SELECT body FROM project_orb_script
               WHERE project_id = thread.project_id AND kind = 'desktop-resume')
               AS desktop_resume_script,
             (EXISTS (SELECT 1 FROM project_repository
                       WHERE project_id = thread.project_id)
               AND NOT EXISTS (SELECT 1 FROM project_orb_import
                                WHERE project_id = thread.project_id))
               AS orb_import_pending
        FROM (SELECT ?1 AS id, ?2 AS project_id) AS thread
        LEFT JOIN thread_source_snapshot AS snapshot ON snapshot.thread_id = thread.id
        LEFT JOIN thread_source_intent AS intent ON intent.thread_id = thread.id
        LEFT JOIN thread_source_authority AS authority ON authority.thread_id = thread.id
       LIMIT 1
    `)
    .bind(threadId, projectId)
    .first();
  // One row always: the Thread is its caller's, and a Thread with no source
  // rows reads as an empty record.
  if (raw === null) throw new Error("source-record-unread");
  const row = Schema.decodeUnknownSync(SourceRow)(raw);
  const snapshot =
    row.snapshot_thread_id === null
      ? undefined
      : Schema.decodeUnknownSync(ThreadSourceSnapshot)({
          version: 2,
          threadId: row.snapshot_thread_id,
          projectId: row.snapshot_project_id,
          bindingRevision: row.snapshot_binding_revision,
          provider: row.snapshot_provider,
          repositoryName: row.snapshot_repository_full_name,
          cloneUrl: row.snapshot_clone_url,
          defaultBranch: row.snapshot_default_branch,
          sourceRevision: row.snapshot_initial_commit_sha,
          initialRef: row.snapshot_initial_ref,
          capturedAt: row.snapshot_created_at,
        });
  const intent =
    row.intent_thread_id === null
      ? undefined
      : Schema.decodeUnknownSync(ThreadSourceIntent)({
          version: 1,
          threadId: row.intent_thread_id,
          projectId: row.intent_project_id,
          bindingRevision: row.intent_binding_revision,
          provider: row.intent_provider,
          repositoryName: row.intent_repository_full_name,
          cloneUrl: row.intent_clone_url,
          createdAt: row.intent_created_at,
        });
  const ids = Schema.decodeUnknownSync(Schema.Array(Schema.String))(
    JSON.parse(row.private_submodule_repository_ids_json ?? "[]"),
  );
  const authority =
    row.owner_grant_id === null
      ? undefined
      : Schema.decodeUnknownSync(ThreadSourceAuthority)({
          threadId,
          grantId: row.owner_grant_id,
          installationId: row.installation_id ?? undefined,
          providerWorkspaceId: row.provider_workspace_id ?? undefined,
          providerRepositoryId: row.provider_repository_id,
          authorizationEpoch: row.authorization_epoch,
          installationEpoch: row.installation_epoch,
          policyRevision: row.policy_revision,
          privateSubmoduleRepositoryIds: ids,
        });
  const privateSubmodules = [];
  const submodules =
    ids.length === 0
      ? undefined
      : registry.adapterFor(String(row.snapshot_provider))?.privateSubmodules;
  for (const repositoryId of ids) {
    const repositoryName = await submodules?.repositoryName({
      installationId: row.installation_id,
      repositoryId,
    });
    if (repositoryName === undefined) throw new Error("submodule-not-entitled");
    privateSubmodules.push({
      providerRepositoryId: repositoryId,
      repositoryName,
    });
  }
  const preClone = row.pre_clone_script ?? undefined;
  const setup = row.setup_script ?? undefined;
  const resume = row.resume_script ?? undefined;
  const desktopResume = row.desktop_resume_script ?? undefined;
  return {
    actorUserId: ownerUserId,
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(intent === undefined ? {} : { intent }),
    ...(authority === undefined ? {} : { authority }),
    privateSubmodules,
    ...(row.orb_import_pending === 1
      ? { orbImportPending: true as const }
      : {}),
    ...(preClone === undefined &&
    setup === undefined &&
    resume === undefined &&
    desktopResume === undefined
      ? {}
      : {
          orbScripts: {
            ...(preClone === undefined ? {} : { preClone }),
            ...(setup === undefined ? {} : { setup }),
            ...(resume === undefined ? {} : { resume }),
            ...(desktopResume === undefined ? {} : { desktopResume }),
          },
        }),
  };
};

/**
 * The Thread's source from D1. `registry` names a captured private
 * submodule; without one, the adapters are built from `db` alone, which is
 * all that lookup reads.
 */
export const SourceWorkspaceRepositoryD1 = (
  db: D1Database,
  registry: SourceControlRegistry = createSourceControlRegistry({
    db,
    env: {},
  }),
) =>
  Layer.succeed(
    SourceWorkspaceRepository,
    SourceWorkspaceRepository.of({
      findByThreadId: (thread) =>
        Effect.tryPromise({
          try: () => load(db, registry, thread),
          catch: unavailable("source-workspace.findByThreadId"),
        }),
      finalizeAnonymous: (intent, finalization) =>
        Effect.gen(function* () {
          const snapshot = yield* Schema.decodeUnknownEffect(
            Schema.toType(ThreadSourceSnapshot),
          )({
            version: 2,
            threadId: intent.threadId,
            projectId: intent.projectId,
            bindingRevision: intent.bindingRevision,
            provider: intent.provider,
            repositoryName: intent.repositoryName,
            cloneUrl: intent.cloneUrl,
            defaultBranch: finalization.defaultBranch,
            sourceRevision: finalization.sourceRevision,
            initialRef: finalization.initialRef,
            capturedAt: finalization.capturedAt,
          });
          const encoded =
            yield* Schema.encodeEffect(ThreadSourceSnapshot)(snapshot);
          return yield* Effect.tryPromise({
            try: async () => {
              await db.batch([
                db
                  .prepare(`
                    INSERT INTO thread_source_snapshot (
                      thread_id, project_id, binding_revision, provider,
                      repository_full_name, clone_url, default_branch,
                      initial_ref, initial_commit_sha, created_at
                    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                      FROM thread_source_intent AS intent
                     WHERE intent.thread_id = ?
                       AND intent.project_id = ?
                       AND intent.binding_revision = ?
                       AND intent.provider = ?
                       AND intent.repository_full_name = ?
                       AND intent.clone_url = ?
                    ON CONFLICT(thread_id) DO NOTHING
                  `)
                  .bind(
                    encoded.threadId,
                    encoded.projectId,
                    encoded.bindingRevision,
                    encoded.provider,
                    encoded.repositoryName,
                    encoded.cloneUrl,
                    encoded.defaultBranch,
                    encoded.initialRef,
                    encoded.sourceRevision,
                    encoded.capturedAt,
                    intent.threadId,
                    intent.projectId,
                    intent.bindingRevision,
                    intent.provider,
                    intent.repositoryName,
                    intent.cloneUrl,
                  ),
                db
                  .prepare(`
                    INSERT INTO thread_source_finalization_assertion (thread_id)
                    VALUES ((SELECT thread_id FROM thread_source_snapshot
                      WHERE thread_id = ? AND project_id = ? AND binding_revision = ?
                        AND provider = ? AND repository_full_name = ? AND clone_url = ?
                        AND default_branch = ? AND initial_ref = ?
                        AND initial_commit_sha = ?))
                  `)
                  .bind(
                    encoded.threadId,
                    encoded.projectId,
                    encoded.bindingRevision,
                    encoded.provider,
                    encoded.repositoryName,
                    encoded.cloneUrl,
                    encoded.defaultBranch,
                    encoded.initialRef,
                    encoded.sourceRevision,
                  ),
                db
                  .prepare(
                    "DELETE FROM thread_source_intent WHERE thread_id = ?",
                  )
                  .bind(encoded.threadId),
                db
                  .prepare(
                    "DELETE FROM thread_source_finalization_assertion WHERE thread_id = ?",
                  )
                  .bind(encoded.threadId),
              ]);
              // Only the snapshot is read back: no owner acts here.
              const stored = await load(db, registry, {
                threadId: intent.threadId,
                ownerUserId: "",
                projectId: intent.projectId,
              });
              if (stored.snapshot === undefined)
                throw new Error("source-finalization-missing");
              return stored.snapshot;
            },
            catch: unavailable("source-workspace.finalizeAnonymous"),
          });
        }),
    }),
  );
