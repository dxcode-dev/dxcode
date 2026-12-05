import type { MessageAutomation, MessagePlugin } from "@dx/api";
import type {
  BundledPluginId,
  Principal,
  ThreadLifecycleState,
} from "@dx/domain";
import type { Context } from "hono";
import type { DxAuth } from "../auth/better-auth.js";
import type { BrowserSessionLookup } from "../auth/request-auth.js";
import type { BrowserSessionBinding } from "../auth/session-sockets.js";
import type { OrbContainerObject } from "../execution/execution.js";
import type { LinkedAccountsLayer } from "../notifications/notifications.js";
import type { ExecutionWorkspaces as ExecutionWorkspacesShape } from "../plugins/execution/provider.js";
import type {
  ProviderWebhookChanges,
  SourceControlBindings,
  SourceControlShape,
} from "../source-control/source-control.js";
import type { ThreadsLayer } from "../threads/threads.js";

/**
 * A deployment's bindings. Each source-control provider's own (its secret,
 * its retired token object) come from its folder (`SourceControlBindings`),
 * so none is named here.
 */
export interface Bindings extends SourceControlBindings {
  readonly DX_ENV?: string;
  readonly DX_DEPLOYMENT_TARGET?: string;
  /**
   * Off Cloudflare only: `cloudflare` or `openorange`, unset to detect it
   * (off-cloudflare/settings.ts). Cloudflare deployments leave it unset.
   */
  readonly DX_PLATFORM?: string;
  /**
   * Off Cloudflare only: the header a front proxy overwrites with the
   * caller's address (off-cloudflare/settings.ts). Ignored on Cloudflare.
   */
  readonly DX_CLIENT_ADDRESS_HEADER?: string;
  /** Off Cloudflare only: internal hosts Core may reach (off-cloudflare/allow-list.ts). */
  readonly DX_EGRESS_ALLOWED_HOSTS?: string;
  /** Off Cloudflare only: Workers AI over Cloudflare's REST API (workers-ai/enabled.ts). */
  readonly DX_WORKERS_AI_URL?: string;
  readonly DX_WORKERS_AI_API_TOKEN?: string;
  readonly DX_RUNTIME_MODE?: string;
  readonly DX_AUTH_URL?: string;
  readonly DX_AUTH_TRUSTED_ORIGINS?: string;
  readonly DX_AUTH_EMAIL_FROM?: string;
  readonly DX_TURNSTILE_SITE_KEY?: string;
  readonly DX_TURNSTILE_SECRET_KEY?: string;
  /** Comma-separated sign-in providers; see auth/sign-in-configuration.ts. */
  readonly DX_SIGN_IN_PROVIDERS?: string;
  readonly DX_SIGN_IN_ADMISSION?: string;
  readonly DX_SIGN_IN_ALLOWED_EMAIL_DOMAINS?: string;
  readonly DX_GOOGLE_CLIENT_ID?: string;
  readonly DX_GOOGLE_CLIENT_SECRET?: string;
  readonly DX_TERMS_URL?: string;
  readonly DX_PRIVACY_URL?: string;
  readonly DX_E2B_TEMPLATE?: string;
  readonly DX_E2B_TIMEOUT_MS?: string;
  readonly DX_WORKSPACE_INACTIVITY_MS?: string;
  /** Shortens the 60 s check of sockets' browser sessions in tests. */
  readonly DX_SESSION_SOCKET_CHECK_MS?: string;
  readonly DX_DXD_PUBLIC_URL?: string;
  /**
   * The Portal domain: guest port N of a Thread is served at
   * `https://t-<uuid>-pN.<domain>/`. Absent turns Portals off. `localhost:<port>`
   * serves them over HTTP for local development.
   */
  readonly DX_PORTAL_DOMAIN?: string;
  /**
   * The mail domain (wiki/agent-mail.md): every Thread's inbox and every
   * Project's address live on it. Absent turns mail off: the email handler
   * rejects everything, and no inbox, tool, or prompt line appears.
   */
  readonly DX_MAIL_DOMAIN?: string;
  /**
   * Branch previews only: the branch's Orb image on Docker Hub, which the
   * preview's Docker Cloud Sandboxes and Cloudflare connections boot instead
   * of the released one (deploy/orb/containers.mjs previewPublicOrbImage).
   */
  readonly DX_PREVIEW_ORB_IMAGE?: string;
  /**
   * R2's S3 endpoint for the storage bucket and the JSON
   * `{ accessKeyId, secretAccessKey }` Core signs attachment URLs with.
   * Every stage has attachments only with both; local development names its
   * loopback emulation of R2 (`attachments/local-r2.ts`).
   */
  readonly DX_ATTACHMENT_R2_ENDPOINT?: string;
  readonly DX_ATTACHMENT_R2_CREDENTIALS?: string;
  readonly DX_DXD_RELEASE_URL?: string;
  readonly DX_DXD_RELEASE_SHA256?: string;
  readonly DX_E2B_TEMPLATE_BUILD_ID?: string;
  readonly DX_DEPLOYMENT_REVISION?: string;
  readonly DX_MIGRATION_MANIFEST_VERSION?: string;
  readonly DX_LOCAL_RUNTIME_URL?: string;
  readonly DX_LOCAL_RUNTIME_TOKEN?: string;
  readonly DX_LOCAL_MODEL_PREVIEW?: string;
  /** `1` lets local development run Claude Code on a connected Claude plan. */
  readonly DX_LOCAL_CLAUDE_CODE?: string;
  readonly DX_RUNNER_PROFILE_CATALOG?: string;
  readonly DX_SOURCE_CONTROL_SCHEMA_VERSION?: string;
  readonly DX_SOURCE_SHALLOW_CLONE?: string;
  readonly DX_CONFIG_ENCRYPTION_KEYS?: string;
  readonly DX_WORKLOAD_IDENTITY_ISSUER?: string;
  readonly DX_WORKLOAD_IDENTITY_AUDIENCE_POLICIES?: string;
  readonly DX_WORKLOAD_IDENTITY_SIGNING_KEYS?: string;
  readonly DX_MODEL_ENDPOINT_ALLOWLIST?: string;
  readonly DX_MODEL_WORKERS_AI_ENABLED?: string;
  /** `false` turns Spaces off for this deployment (spaces/availability.ts). */
  readonly DX_SPACES_ENABLED?: string;
  readonly DX_LOCAL_MODEL_SEAM?: string;
  readonly DX_MODEL_DEPLOYMENT_PROVIDERS?: string;
  readonly DX_EXPERIMENTAL_FEATURE_FIXTURE?: string;
  readonly DX_MANAGED_SSH_SIGNING_ENABLED?: string;
  readonly DX_SIGNUP_ENABLED?: string;
  /**
   * Comma-separated emails of the deployment's report readers: people who
   * may list and open every bug report, in the app and through their
   * agents' bug report tools, besides each report's reporter.
   */
  readonly DX_BUG_REPORT_READERS?: string;
  /**
   * The central dx deployment's origin that this deployment shares each bug
   * report with, and the intake key it issued this deployment. Both, or
   * nothing is shared.
   */
  readonly DX_BUG_REPORT_DESTINATION?: string;
  readonly DX_BUG_REPORT_DESTINATION_KEY?: string;
  /**
   * On the central deployment: the secret its senders' intake keys derive
   * from. Without it, `/api/bug-reports/intake` answers 404.
   */
  readonly DX_BUG_REPORT_INTAKE_SECRET?: string;
  /**
   * `{ accountId, token }`: the read-only Workers Observability token the
   * deploy mints, which bug reports read the Thread's Worker logs with.
   * Absent marks Worker logs unavailable.
   */
  readonly DX_WORKER_LOGS?: string;
  /**
   * `{ accountId, token }`: the RealtimeKit-only token the deploy mints for
   * Huddle. Absent marks huddles unavailable.
   */
  readonly DX_REALTIMEKIT?: string;
  readonly DX_GITHUB_COPILOT_CLIENT_ID?: string;
  readonly DX_INTEGRATION_GITLAB_OAUTH?: string;
  readonly DX_INTEGRATION_FORGEJO_OAUTH?: string;
  readonly SARVAM_API_KEY?: string;
  readonly DX_INSTALLED_PLUGINS?: string;
  readonly EXA_API_KEY?: string;
  readonly BETTER_AUTH_SECRET?: string;
  /**
   * The deployment's VAPID key pair for Web Push, both base64url: the
   * uncompressed P-256 public key browsers subscribe with, and its private
   * scalar. Without them the push channel reports itself unavailable.
   */
  readonly DX_PUSH_VAPID_PUBLIC_KEY?: string;
  readonly DX_PUSH_VAPID_PRIVATE_KEY?: string;
  /**
   * The deployment's notification limits, as JSON with any of
   * `urgentPerHour`, `pluginAlertsPerHour`, `phoneTestsPerDay`, and
   * `phoneTestIntervalSeconds`. A workspace's admins may set their own; dx's
   * defaults fill what neither sets (notifications/limits.ts).
   */
  readonly DX_NOTIFICATION_LIMITS?: string;
  readonly E2B_API_KEY?: string;
  /**
   * Deployment administrators: comma-separated emails, matched against a
   * person's verified primary email. Absent: no administrators.
   */
  readonly DX_DEPLOYMENT_ADMIN_EMAILS?: string;
  /** The deployment's own Boat account; Boat is installed only with it. */
  readonly BOAT_API_KEY?: string;
  /**
   * Secret JSON for the modules a deployment registers itself; only they
   * read it. Public dx registers none, so it is absent.
   */
  readonly DX_DEPLOYMENT_PRIVATE_CONFIG?: string;
  readonly FLUE_DX_AGENT_AGENT?: DurableObjectNamespace;
  readonly PLUGIN_TRIGGER_DELIVERY?: DurableObjectNamespace;
  readonly THREAD_EXECUTION?: DurableObjectNamespace;
  readonly SUBSCRIPTION_CREDENTIAL_COORDINATOR?: DurableObjectNamespace;
  readonly REALTIME_HUB?: DurableObjectNamespace;
  readonly BYOK_CREDENTIAL_COORDINATOR?: DurableObjectNamespace;
  readonly THREAD_SEARCH_INDEX?: DurableObjectNamespace;
  /** One object per Orb provider connection, which prepares its account. */
  readonly ORB_PROVIDER_PREPARATION?: DurableObjectNamespace;
  /**
   * One object per source-control provider and subject
   * (`<provider>:<subject>`), which renews its rotating tokens one at a
   * time and keeps going when the request that asked ends. It replaces each
   * provider's retired coordinator, which its folder declares.
   */
  readonly SOURCE_CONTROL_TOKEN_COORDINATOR?: DurableObjectNamespace<
    import("../source-control/token-coordinator.js").SourceControlTokenCoordinatorObject
  >;
  /**
   * The Cloudflare Containers Orb provider: the Orb Worker's container
   * object namespace, bound across scripts. Present only when the deployment
   * installed the provider.
   */
  readonly ORB_CONTAINER?: DurableObjectNamespace<OrbContainerObject>;
  /**
   * The Orb Worker's executor namespace: one small container per Thread in
   * \`executor\` execution mode that runs Claude Code. Bound with
   * \`ORB_CONTAINER\`.
   */
  readonly THREAD_EXECUTOR?: DurableObjectNamespace<
    import("../executor/executor-object.js").ThreadExecutorObject
  >;
  /**
   * One object per paired machine (runners, `idFromName(machineId)`): the
   * machine's outbound connection. Its presence offers the `runner` Orb
   * provider, behind the `orb-provider-runner` experimental feature.
   */
  readonly RUNNER_SESSION?: DurableObjectNamespace<
    import("../runners/session-object.js").RunnerSessionObject
  >;
  readonly AI?: Ai;
  /** Starts the Dynamic Workers plugin code runs in (plugins/worker-host). */
  readonly LOADER?: WorkerLoader;
  /**
   * Plugins' Durable Object host: one object per install,
   * or per install and Thread, holding its SQLite, blob index, jobs, alarms,
   * and watches. Absent on stages deployed before it; the host is then off.
   */
  readonly PLUGIN_DURABLE_HOST?: DurableObjectNamespace<
    import("../plugins/hosts/durable/object.js").PluginDurableHostObject
  >;
  /**
   * `quickjs` runs plugin code in QuickJS inside this Worker when there is
   * no `LOADER` (plugins/worker-host/quickjs-host.ts); an operator's choice.
   */
  readonly DX_PLUGIN_HOST?: string;
  /**
   * The operator's plugin guards: a JSON object of guard name to number,
   * read only by plugins/guards.ts (wiki/plugin-objects-design.md).
   */
  readonly DX_PLUGIN_GUARDS?: string;
  /**
   * The plugin object host (plugins/objects/host-object.ts): one per
   * install, object, and instance.
   */
  readonly PLUGIN_OBJECT_HOST?: DurableObjectNamespace<
    import("../plugins/objects/host-object.js").PluginObjectHost
  >;
  /**
   * `off` stops plugin objects without a release; their data stays
   * (plugins/objects/capability.ts). Unset: on where the deployment can
   * run them.
   */
  readonly DX_PLUGIN_OBJECTS?: string;
  readonly DB?: D1Database;
  readonly EMAIL?: SendEmail;
  /**
   * Sends from any address on the mail domain (`DX_MAIL_DOMAIN`), which the
   * deployment onboards to Cloudflare Email Sending: the mail people send
   * from their Mail (wiki/agent-mail.md).
   */
  readonly MAIL_SEND?: SendEmail;
  readonly DX_STORAGE?: R2Bucket;
  /**
   * The web app and docs files a deployed Worker serves. Present only where
   * Cloudflare serves them; local development serves the app with Vite.
   */
  readonly ASSETS?: Fetcher;
}

/**
 * Hears one provider's translated webhook in the request that brought it;
 * `waitUntil` keeps work it starts running past the answer.
 */
export type ProviderWebhookListener = (
  context: Context<AppEnv>,
  changes: ProviderWebhookChanges,
  waitUntil: (promise: Promise<unknown>) => void,
) => Promise<unknown>;

export interface Variables {
  readonly requestId: string;
  /**
   * The Threads service for this request, built once from `env` where the
   * request enters the Worker (`provideThreads`).
   */
  readonly threads: ThreadsLayer;
  /**
   * Linked accounts for this request, built once from `env` where the
   * request enters the Worker (`provideLinkedAccounts`).
   */
  readonly linkedAccounts: LinkedAccountsLayer;
  /**
   * The source-control service for this request, built from `env` on its
   * first use, after the request's D1 session (`requestSourceControl`).
   */
  readonly sourceControl?: SourceControlShape;
  /**
   * The Thread workspaces service, built once for the Worker from its `env`
   * where `app.ts` starts (`requestExecutionWorkspaces` reads it).
   */
  readonly executionWorkspaces?: ExecutionWorkspacesShape;
  /**
   * What hears each provider's verified webhook, as the provider translated
   * it: the features that follow outside events, which `app.ts` sets. A
   * provider's route hands its webhooks here and imports no feature.
   */
  readonly providerWebhooks?: ProviderWebhookListener;
  /**
   * The response answers a caller outside dx on dx's origin (a direct
   * trigger): no cookie is set on it, a D1 bookmark included.
   */
  readonly cookieless?: true;
  readonly requestStartedAt: number;
  readonly authenticatedAt: number;
  readonly threadAuthorizedAt: number;
  /**
   * Inside a Thread authorized for a workspace member, the Thread owner: every
   * downstream credential, route, and setting resolves as the owner.
   */
  readonly principal: Principal;
  /** The signed-in user; differs from `principal` in a shared Thread. */
  readonly actor: Principal;
  /**
   * The browser session that authenticated this request; absent for API
   * tokens and external applications. WebSocket routes pass it to the socket
   * holder so the socket closes when the session ends (auth/session-sockets.ts).
   */
  readonly browserSession?: BrowserSessionBinding;
  /** Better Auth for this request (auth/request-auth.ts). */
  readonly auth?: DxAuth;
  /** This request's one D1 session read (auth/request-auth.ts). */
  readonly authoritativeSession?: Promise<BrowserSessionLookup>;
  readonly threadAccess: "owner" | "contribute" | "view";
  readonly threadOwnerUserId: string;
  /** Set by Thread authorization: the Thread's Project, from its read. */
  readonly threadProjectId?: string;
  readonly threadLifecycleState: ThreadLifecycleState;
  /** The Thread has a snooze (asleep or woken), so a message wakes it. */
  readonly threadSnoozed?: boolean;
  /** Set by Thread authorization: whether the Thread is a Space. */
  readonly threadKind?: "thread" | "space";
  /** The Thread's plugin type, `<plugin>/<type>`, when it has one. */
  readonly threadPluginType?: string;
  /**
   * Set by Thread authorization: the bundled plugins the owner's workspace
   * has off, whose routes refuse (`plugins/bundled-access.ts`).
   */
  readonly threadPluginsOff?: ReadonlyArray<BundledPluginId>;
  /** The Thread POST is a chat message: Flue records it without a model call. */
  readonly chatDelivery: boolean;
  /**
   * Set only in-process by the Thread tools: the Thread whose agent sent
   * this request's message, shown as its source in the receiving Thread.
   */
  readonly messageSourceThreadId?: string;
  /**
   * Set only in-process by the automation sweep: the schedule or GitHub
   * subscription that delivers this request's message.
   */
  readonly messageAutomation?: MessageAutomation;
  /**
   * Set only in-process by a plugin's thread access (plugins/worker-host/
   * thread-access.ts): the plugin that posts this request's message, and
   * whether it is a note, recorded without a model call.
   */
  readonly messagePlugin?: {
    readonly plugin: MessagePlugin;
    readonly note: boolean;
  };
  /**
   * Set only in-process by a Space's message comments: the Flue message a
   * person commented on, when their comment mentions dx and goes to the
   * agent in the main chat.
   */
  readonly messageCommentOn?: string;
  /**
   * Set only in-process by a Space's posts: the message is this person's
   * post, already stored (`create`, removed again if the agent refuses it),
   * so admission tags no new post.
   */
  readonly spacePost?: {
    readonly id: string;
    readonly kind: "create";
  };
  /** Set only in-process: a new Space's hidden setup message, not a post. */
  readonly spaceSetup?: true;
  /**
   * Set only in-process by the message edit route: the message replaces one
   * the person sent earlier, after the conversation was rewound to it.
   */
  readonly messageEdit?: true;
}

export interface AppEnv {
  readonly Bindings: Bindings;
  readonly Variables: Variables;
}
