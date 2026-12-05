import { env } from "cloudflare:workers";
import { Hono, type MiddlewareHandler } from "hono";
import { artifactLibraryRoutes } from "./artifact-library/routes.js";
import { askAnswerRoutes, askRoutes } from "./asks/routes.js";
import { LOCAL_R2_BUCKET, localR2Routes } from "./attachments/local-r2.js";
import { attachmentRoutes } from "./attachments/routes.js";
import { authenticate } from "./auth/authenticate.js";
import { authorizeApiTokenScope } from "./auth/authorize-api-token-scope.js";
import { authorizeThread } from "./auth/authorize-thread.js";
import { makeDeploymentAdminRoutes } from "./auth/deployment-admin.js";
import {
  registeredDeploymentAdminRoutes,
  registeredDeploymentHookRoutes,
  registeredDeploymentRoutes,
} from "./auth/deployment-admin-registration.js";
import { enforceThreadActive } from "./auth/enforce-thread-active.js";
import { authRoutes } from "./auth/routes.js";
import { threadAutomationRoutes } from "./automations/routes.js";
import { hearProviderWebhook } from "./automations/source-events.js";
import { avatarRoutes } from "./avatars/routes.js";
import { bugReportIntakeRoutes } from "./bug-reports/intake.js";
import {
  bugReportRoutes,
  threadBugReportRoutes,
} from "./bug-reports/routes.js";
import { deploymentReleaseRoutes } from "./deployment-release/deployment-release.js";
import { dictationRoutes } from "./dictation/routes.js";
import { dockRoutes } from "./dock/dock.js";
import { threadOrbFaultRoutes } from "./execution/cloudflare/orb-fault-route.js";
import {
  ExecutionWorkspaces,
  type ExecutionWorkspacesShape,
  executionWorkspacesOf,
} from "./execution/execution-workspaces.js";
import { feedbackWidgetPublicRoutes } from "./feedback-widget/public-routes.js";
import { healthHandler } from "./health/handler.js";
import { errorHandler, notFoundHandler } from "./http/http-errors.js";
import { withStoredIds } from "./http/public-ids.js";
import { requestId } from "./http/request-id.js";
import { requestLogging } from "./http/request-logging.js";
import type { AppEnv, Bindings } from "./http/types.js";
import { huddleLinkRoutes } from "./huddles/links.js";
import { threadHuddleRoutes } from "./huddles/routes.js";
import {
  devMailRoutes,
  mailboxRoutes,
  projectMailRoutes,
} from "./mail/routes.js";
import { provideLinkedAccounts } from "./notifications/notifications.js";
import {
  accountLinkSignedOutRoutes,
  notificationRoutes,
  notificationUnsubscribeRoutes,
} from "./notifications/routes.js";
import { installFlueObservation } from "./observability/flue.js";
import { installRuntimeTracing } from "./observability/platform-tracing.js";
import { offCloudflareStaticAssets } from "./off-cloudflare/static-assets.js";
import { onboardingRoutes } from "./onboarding/routes.js";
import { threadOrbDiskRoutes } from "./orb-disk/routes.js";
import { threadOrbMemoryRoutes } from "./orb-memory/routes.js";
import { confirmMissesAtPrimary, d1Session } from "./persistence/d1-session.js";
import { pluginAgentRoutes } from "./plugins/agents/routes.js";
import { mcpAppViewRoutes } from "./plugins/code/mcp-apps-route.js";
import { pluginFileRoutes } from "./plugins/files/route.js";
import { pluginIconRoutes } from "./plugins/icons/routes.js";
import { isScreenCallPath } from "./plugins/screens/call-routes.js";
import { pluginServiceHttpRoutes } from "./plugins/services/http.js";
import { pluginThreadUiRoutes } from "./plugins/thread-ui/routes.js";
import { pluginAppRoutes } from "./plugins/views/app-routes.js";
import { appsRoutes } from "./plugins/views/apps-routes.js";
import {
  pluginDataViewRoutes,
  pluginThreadDataViewRoutes,
} from "./plugins/views/data-routes.js";
import { pluginViewRoutes } from "./plugins/views/routes.js";
import { portalAuthRoutes } from "./portals/auth-routes.js";
import { portalHostRouting } from "./portals/host-routing.js";
import { threadPortalRoutes } from "./portals/routes.js";
import { projectRepositoryBrowseRoutes } from "./projects/repository-browse.js";
import { projectRoutes } from "./projects/routes.js";
import { threadQuickActionsRoutes } from "./quick-actions/routes.js";
import { readinessHandler } from "./readiness/handler.js";
import { realtimeRoutes } from "./realtime/realtime-hub.js";
import { runnerPublicRoutes } from "./runners/routes.js";
import {
  desktopOwnerOnlyOnRunner,
  ownerOnlyOnRunner,
} from "./runners/thread-gate.js";
import { waitUntil } from "./runtime/wait-until.js";
import { contentSecurityPolicy } from "./security/headers.js";
import { cspReportRoutes } from "./security/reports.js";
import {
  inviteAcceptRoutes,
  publicInviteRoutes,
} from "./settings/members/routes.js";
import {
  liveCatalogLoaded,
  loadLiveCatalog,
  seedModelsDev,
} from "./settings/model-routing/live-catalog.js";
import { settingsRoutes } from "./settings/routes.js";
import { pluginTriggerIngressRoutes } from "./settings/triggers/routes.js";
import { shellRoutes } from "./shell/routes.js";
import { sidebarLayoutRoutes } from "./sidebar-layout/routes.js";
import { pageNotFound } from "./site/page-not-found.js";
import { sourceControlRoutes } from "./source-control/routes.js";
import { hideSpaceThreads, requireSpaces } from "./spaces/availability.js";
import { messageCommentRoutes } from "./spaces/message-comments/routes.js";
import { spaceRoutes } from "./spaces/routes.js";
import {
  standaloneArtifactRoutes,
  threadArtifactRoutes,
} from "./thread-artifacts/routes.js";
import { threadChangesRoutes } from "./thread-changes/routes.js";
import { threadDeletionRoutes } from "./thread-deletion/routes.js";
import { threadDesktopRoutes } from "./thread-desktop/routes.js";
import { threadFilesRoutes } from "./thread-files/routes.js";
import { threadSandboxFileRoutes } from "./thread-files/sandbox.js";
import { threadSearchRoutes } from "./thread-search/routes.js";
import { messageReactionRoutes } from "./thread-sharing/message-reactions.js";
import { shareThreadReads } from "./thread-sharing/middleware.js";
import {
  sharedThreadRoutes,
  threadMemberRoutes,
  threadSharingRoutes,
} from "./thread-sharing/routes.js";
import { threadStorageRoutes } from "./thread-storage/routes.js";
import { threadUsageRoutes } from "./thread-usage/routes.js";
import {
  dxAgentRoutes,
  replaceQueuedThreadMessage,
  rewindThreadAgent,
} from "./threads/agent-routes.js";
import { threadDaemonRoutes } from "./threads/daemon-route.js";
import { createThreadMessageEditRoutes } from "./threads/message-edit-route.js";
import { createThreadMessageQueueRoutes } from "./threads/message-queue-routes.js";
import { threadPaneLayoutRoutes } from "./threads/pane-layout-route.js";
import { dropQueuedOnStop, STOP_ROUTE } from "./threads/queue-drop.js";
import { threadQueueDropAgent } from "./threads/queue-drop-agent.js";
import { threadRoutes } from "./threads/routes.js";
import { threadSendRoutes } from "./threads/send-route.js";
import { threadTerminalRoutes } from "./threads/terminal-route.js";
import {
  threadDraftRoutes,
  workspaceDraftRoutes,
} from "./threads/thread-draft-route.js";
import { provideThreads, threadsOf, withThreads } from "./threads/threads.js";
import {
  createTranscriptRoutes,
  serverTranscriptOn,
} from "./transcript/transcript-routes.js";
import { workloadIdentityRoutes } from "./workload-identity/routes.js";

installRuntimeTracing();
installFlueObservation();

const app = new Hono<AppEnv>();

app.use("*", portalHostRouting);
app.use("*", requestId);
app.use("*", requestLogging);
// The Thread workspaces service, built once for the Worker from its `env`
// where it starts (its first request) and handed to every request's routes
// (execution/execution-workspaces.ts). Built from the Worker's own `env`,
// before the request's D1 session, as the module-level service was.
let workerExecutionWorkspaces: ExecutionWorkspacesShape | undefined;
const provideExecutionWorkspaces: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  workerExecutionWorkspaces ??= executionWorkspacesOf(
    ExecutionWorkspaces.fromEnv(env as Bindings, { waitUntil }),
  );
  context.set("executionWorkspaces", workerExecutionWorkspaces);
  await next();
};
app.use("*", provideExecutionWorkspaces);
app.use("*", d1Session);
// The Threads service, built once per request (threads/threads.ts), after
// the request's D1 session replaced `env.DB`, so it and the source control
// it carries read and write through the session's bookmark.
app.use("*", provideThreads);
// Linked accounts, built once per request the same way.
app.use("*", provideLinkedAccounts);
// A provider's verified webhooks, as it translated them, reach the feature
// that follows outside events (subscriptions, issue links, and shipping).
// Set before any route, so it names no route and adds none to a provider's
// paths: a middleware mounted after a route would rename what that route's
// requests report (plugin-trigger-direct.test.ts), and one on a provider's
// path would add to its routes (source-control-routes.test.ts).
app.use("*", async (context, next) => {
  context.set("providerWebhooks", hearProviderWebhook);
  await next();
});
app.use("*", contentSecurityPolicy);
// Off Cloudflare only: static assets with the package's _headers rules.
app.use("*", offCloudflareStaticAssets);

app.get("/healthz", healthHandler);
app.get("/readyz", readinessHandler);
// Local development only: its emulation of R2's S3 API for attachments.
app.route(`/${LOCAL_R2_BUCKET}`, localR2Routes);
// Local development only: feeds a raw .eml to the email handler's code.
app.route("/dev/mail", devMailRoutes);

app.route("/api/auth", authRoutes);
app.route("/api/csp-reports", cspReportRoutes);
app.route("/api/workload-identity", workloadIdentityRoutes);
app.route("/api/triggers", pluginTriggerIngressRoutes);
// A plugin program's internet address (`service.http`): its own tokens, no session.
app.route("/api/plugin-services", pluginServiceHttpRoutes);
app.route("/api/invites", publicInviteRoutes);
// Other deployments forward bug reports here with an intake key, not a session.
app.route("/api/bug-reports", bugReportIntakeRoutes);
app.route("/api/notifications/unsubscribe", notificationUnsubscribeRoutes);
// An email link or a push button answers an ask with its signed token.
app.route("/api/asks/answer", askAnswerRoutes);
// Websites embed the Feedback Widget; its panel signs in with its own grant.
app.route("/api/feedback-widget", feedbackWidgetPublicRoutes);
// Each source-control provider's routes that authenticate each request
// themselves: webhooks, the Git gateway.
for (const group of sourceControlRoutes("public"))
  app.route(group.path, group.routes);
// A deployment's own hooks that outside services call, signing each request
// themselves, so no session. Other /v1/deployment paths fall through to the
// signed-in routes below.
app.route("/v1/deployment", registeredDeploymentHookRoutes);
app.route("/v1", threadDaemonRoutes);
// A person's own machine (`dxd runner`): pairing by one-time code, then its
// own token; no session.
app.route("/v1/runner", runnerPublicRoutes);
// Plugin icons by the hash of their bytes; see plugins/icons/routes.ts.
app.route("/v1/plugins/icons", pluginIconRoutes);
// Navigated to, not fetched: it redirects to sign-in instead of answering 401.
app.route("/v1/portal-auth", portalAuthRoutes);
// An account link's confirm URL in a signed-out browser: its own cookie,
// no session. Other account-link paths fall through to the signed-in routes.
app.route("/v1/notifications/account-links", accountLinkSignedOutRoutes);
// Models learned after the release (live-catalog.ts). An isolate's first
// request reads them before any route lists, validates, or resolves a model;
// later requests use what the isolate holds and refresh it in the background
// at most once a minute, so a request adds no D1 round trip for it.
// A plugin screen's call never reads it: no operation a screen calls lists
// or resolves a model, and the read, up to a second on the primary, was the
// slowest statement in such a call (plugin screen-call speed, item 5).
app.use("/v1/*", async (context, next) => {
  if (isScreenCallPath(context.req.path)) return next();
  const db = context.env?.DB;
  let execution: { waitUntil(promise: Promise<unknown>): void } | undefined;
  try {
    execution = context.executionCtx;
  } catch {
    // Tests and some internal calls reach the app without one.
    execution = undefined;
  }
  if (!liveCatalogLoaded()) await loadLiveCatalog(db);
  else execution?.waitUntil(loadLiveCatalog(db));
  // A deployed stage with no models.dev copy reads it now instead of waiting
  // for the cron; local development and tests keep the pinned catalog.
  if (execution !== undefined && context.env?.DX_ENV !== "local")
    seedModelsDev(db, (promise) => execution.waitUntil(promise));
  await next();
});
app.use("/v1/*", authenticate);
app.use("/v1/*", authorizeApiTokenScope);
// The Artifacts library: every artifact the person may open.
app.route("/v1/artifacts", artifactLibraryRoutes);
// A standalone artifact's reads and writes, authorized by the artifact.
app.route("/v1/standalone-artifacts", standaloneArtifactRoutes);
app.route("/v1/attachments", attachmentRoutes);
app.route("/v1/avatars", avatarRoutes);
app.route("/v1/bug-reports", bugReportRoutes);
app.route(
  "/v1/deployment-admin",
  makeDeploymentAdminRoutes(registeredDeploymentAdminRoutes),
);
// The release this deployment runs, for every signed-in person.
app.route("/v1/deployment", deploymentReleaseRoutes);
// A deployment's own routes for every signed-in person.
app.route("/v1/deployment", registeredDeploymentRoutes);
app.route("/v1/dictation", dictationRoutes);
// Where a huddle link opens, for the signed-in person.
app.route("/v1/huddle-links", huddleLinkRoutes);
app.route("/v1/invites", inviteAcceptRoutes);
app.route("/v1/notifications", notificationRoutes);
app.route("/v1/asks", askRoutes);
// Each source-control provider's signed-in routes: OAuth callbacks,
// connections, and grants.
for (const group of sourceControlRoutes("signed-in"))
  app.route(group.path, group.routes);
app.route("/v1/plugin-agents", pluginAgentRoutes);
// Plugin pages and the caller's views catalog.
app.route("/v1/apps", appsRoutes);
app.route("/v1/plugins/views", pluginAppRoutes);
app.route("/v1/plugins/views", pluginDataViewRoutes);
app.route("/v1/plugins/views", pluginViewRoutes);
// An install's files: a person reads one, or uploads one from its screen
// (wiki/plugin-files-design.md, section 3).
app.route("/v1/plugins", pluginFileRoutes());
app.route("/v1/projects", projectRoutes);
app.route("/v1/projects", projectRepositoryBrowseRoutes);
app.route("/v1/projects", projectMailRoutes);
// The person's dx Mail: theirs alone, never an API key's or an app's.
app.route("/v1/mailbox", mailboxRoutes);
app.route("/v1/onboarding", onboardingRoutes);
app.route("/v1/realtime", realtimeRoutes);
app.route("/v1/settings", settingsRoutes);
app.route("/v1/shared-threads", sharedThreadRoutes);
app.route("/v1/shell", shellRoutes);
app.route("/v1/sidebar-layout", sidebarLayoutRoutes);
app.route("/v1/dock/pins", dockRoutes);
// A deployment with Spaces off answers no Space route and no Space's own
// Thread; `/*` also matches the bare path.
app.use("/v1/spaces/*", requireSpaces);
app.route("/v1/spaces", spaceRoutes);
app.route("/v1/thread-search", threadSearchRoutes);
app.use("/v1/threads/:threadId/*", hideSpaceThreads);
app.use("/v1/threads/:threadId", shareThreadReads);
app.use("/v1/threads/:threadId/readiness", shareThreadReads);
app.route("/v1/threads", threadRoutes);
app.route("/v1/threads", threadDeletionRoutes);
app.route("/v1/threads", threadSharingRoutes);
app.use("/v1/threads/:threadId/members", authorizeThread);
app.use("/v1/threads/:threadId/follow", authorizeThread);
app.route("/v1/threads", threadMemberRoutes);
app.use("/v1/threads/:threadId/bug-reports", authorizeThread);
app.route("/v1/threads", threadBugReportRoutes);
// `/changes/*` also matches `/changes`, and `/files/*` `/files`; registering
// both would authorize twice, one more D1 round trip per request.
app.use("/v1/threads/:threadId/changes/*", authorizeThread);
app.route("/v1/threads", threadChangesRoutes);
app.use("/v1/threads/:threadId/files/*", authorizeThread);
app.use("/v1/threads/:threadId/files/*", enforceThreadActive);
app.route("/v1/threads", threadFilesRoutes);
app.use("/v1/threads/:threadId/files-sandbox", authorizeThread);
app.use("/v1/threads/:threadId/files-sandbox", enforceThreadActive);
app.route("/v1/threads", threadSandboxFileRoutes);
// Not `enforceThreadActive`: stored files outlive the Orb and stay readable
// while the Thread is archived. `/storage/*` also matches `/storage`.
app.use("/v1/threads/:threadId/storage/*", authorizeThread);
app.route("/v1/threads", threadStorageRoutes);
// Artifacts outlive the Orb too. `/artifacts/*` also matches `/artifacts`.
app.use("/v1/threads/:threadId/artifacts/*", authorizeThread);
app.route("/v1/threads", threadArtifactRoutes);
// A Space's message comments; `/message-comments/*` also matches the list.
app.use("/v1/threads/:threadId/message-comments/*", authorizeThread);
app.route("/v1/threads", messageCommentRoutes);
// Reactions on a shared Thread's messages; `/message-reactions/*` also
// matches the list.
app.use("/v1/threads/:threadId/message-reactions/*", authorizeThread);
app.route("/v1/threads", messageReactionRoutes);
// `/terminal/*` also matches `/terminal`: the attach and its warm-up.
app.use("/v1/threads/:threadId/terminal/*", authorizeThread);
app.use("/v1/threads/:threadId/terminal/*", enforceThreadActive);
app.use("/v1/threads/:threadId/terminal/*", ownerOnlyOnRunner);
app.route("/v1/threads", threadTerminalRoutes);
// `/portals/*` also matches `/portals`; authorizing twice would see the
// owner a contributor is impersonating.
app.use("/v1/threads/:threadId/portals/*", authorizeThread);
app.route("/v1/threads", threadPortalRoutes);
// `/memory/*` also matches `/memory`; see Portals above.
app.use("/v1/threads/:threadId/memory/*", authorizeThread);
app.route("/v1/threads", threadOrbMemoryRoutes);
// Cost & Usage; `/usage/*` also matches `/usage`. Whoever may open the
// Thread may read it.
app.use("/v1/threads/:threadId/usage/*", authorizeThread);
app.route("/v1/threads", threadUsageRoutes);
app.use("/v1/threads/:threadId/disk/*", authorizeThread);
app.route("/v1/threads", threadOrbDiskRoutes);
// The fault route below checks the access authorizeThread sets.
app.use("/v1/threads/:threadId/orb/*", authorizeThread);
// Branch previews only: reproduces slow Orb restores (#1956).
app.route("/v1/threads", threadOrbFaultRoutes);
// `/automations/*` also matches `/automations`; see Portals above.
app.use("/v1/threads/:threadId/automations/*", authorizeThread);
app.route("/v1/threads", threadAutomationRoutes);
// A person edits or deletes one of their messages: a waiting one changes in
// the queue; for one the agent read, the agent goes back to it.
app.use("/v1/threads/:threadId/messages/*", authorizeThread);
const threadMessageAgent = {
  // Stop, withdraw, and the queue, as dropQueued drives them.
  ...threadQueueDropAgent,
  rewind: (
    threadId: string,
    input: Parameters<typeof rewindThreadAgent>[1],
    env: Bindings,
  ) => rewindThreadAgent(threadId, input, env),
  routes: async () => dxAgentRoutes,
  replace: (
    threadId: string,
    submissionId: string,
    expectBody: string,
    body: string,
    env: Bindings,
  ) =>
    replaceQueuedThreadMessage(threadId, submissionId, expectBody, body, env),
};
app.route("/v1/threads", createThreadMessageEditRoutes(threadMessageAgent));
app.route("/v1/threads", createThreadMessageQueueRoutes(threadMessageAgent));
// The transcript as items Core projects (prototype, behind the
// `server-transcript` experimental feature).
app.use("/v1/threads/:threadId/transcript", authorizeThread);
app.use("/v1/threads/:threadId/transcript/*", authorizeThread);
app.route(
  "/v1/threads",
  createTranscriptRoutes({
    observe: (context, threadId, options) =>
      withThreads(threadsOf(context), (threads) =>
        threads.observe(threadId, options),
      ),
    read: (context, input) =>
      withThreads(threadsOf(context), (threads) => threads.read(input)),
    featureOn: serverTranscriptOn,
  }),
);
// Installed plugins' prompts, notices, quick actions, and commands; the
// list is `/plugin-ui`, everything else is under it.
app.use("/v1/threads/:threadId/plugin-ui", authorizeThread);
app.use("/v1/threads/:threadId/plugin-ui/*", authorizeThread);
app.route("/v1/threads", pluginThreadUiRoutes);
app.route("/v1/threads", pluginThreadDataViewRoutes);
// A Thread's huddle, a Space's included, and its link: shared Threads only.
app.use("/v1/threads/:threadId/huddle", authorizeThread);
app.use("/v1/threads/:threadId/huddle/*", authorizeThread);
app.route("/v1/threads", threadHuddleRoutes);
app.use("/v1/threads/:threadId/quick-actions", authorizeThread);
app.route("/v1/threads", threadQuickActionsRoutes);
app.use("/v1/threads/:threadId/desktop/*", authorizeThread);
app.use("/v1/threads/:threadId/desktop/*", enforceThreadActive);
app.use("/v1/threads/:threadId/desktop/*", desktopOwnerOnlyOnRunner);
app.route("/v1/threads", threadDesktopRoutes);
// Per person, not per Thread: a member's panes never replace the owner's.
app.route("/v1/threads", threadPaneLayoutRoutes);
app.use("/v1/threads/:threadId/mcp-apps/*", authorizeThread);
app.route("/v1/threads", mcpAppViewRoutes);
// Per person too: each member of a shared Thread has their own draft.
app.route("/v1/threads", threadDraftRoutes);
app.route("/v1/drafts", workspaceDraftRoutes);
// A send is `Threads.post` (threads/send-route.ts), never the agent route's
// middleware; reads and the rest stay on DxAgent's routes behind admission.
app.route("/v1/agents/dx", threadSendRoutes);
// A person's Stop drops what is queued: through dropQueued (queue-drop.ts),
// which gives the chat authors back once the agent's routes accept it.
// Authorized first: Stop reads the queue before the agent's routes run, so
// someone else's Thread must 404 before its agent is reached at all. The
// agent routes' own authorizeThread then keeps this result.
app.use(STOP_ROUTE, authorizeThread);
app.use(STOP_ROUTE, dropQueuedOnStop(threadQueueDropAgent.queued));
app.route("/v1/agents/dx", dxAgentRoutes);

app.notFound(pageNotFound(notFoundHandler));
app.onError(errorHandler);
// A read a D1 replica answered "not found" is answered again at the primary.
app.fetch = confirmMissesAtPrimary(app.fetch) as typeof app.fetch;
// `t-`/`p-` IDs in a path reach every route as `thr_`/`prj_`.
app.fetch = withStoredIds(app.fetch);

export default app;
