import { DurableObject } from "cloudflare:workers";
import {
  CLAUDE_CODE_PROVIDER_ID,
  ClaudePlanReading,
  type CustomApiFormat,
  claudePlanLimitText,
  normalizeCustomModelBaseUrl,
  type StoredModelConnection,
  ThreadModelSelection,
  UsagePriceMetadata,
} from "@dx/domain";
import {
  type Api,
  type AssistantMessageEvent,
  getSupportedThinkingLevels,
  type Model,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { Effect, Option, Schema } from "effect";
import {
  claudePlanAccess,
  claudePlanBlockedCause,
  loadClaudePlan,
  recordClaudePlanReading,
} from "../../claude-code/plan.js";
import {
  isPublicIpAddress,
  parseIpv4,
  resolvePublicDns,
} from "../../http/egress.js";
import type { Bindings } from "../../http/types.js";
import { settingsPersistenceLogger } from "../../logging.js";
import {
  observeExternal,
  traceInvocation,
} from "../../observability/boundaries.js";
import { egressFetch } from "../../off-cloudflare/egress.js";
import { createDxCloudflareModelProvider } from "../../runtime/cloudflare-model-provider.js";
import {
  builtInDeploymentModelEnabled,
  deploymentModelStubEnabled,
} from "../../runtime/model-routing-dev-defaults.js";
import { streamModelStub } from "../../runtime/model-stub.js";
import {
  classifyRunFailure,
  markRunFailure,
  type RunFailure,
  type RunFailureClass,
} from "../../runtime/run-failure.js";
import { CLAUDE_CODE_TITLE_DEFERRED } from "../../threads/dx-title-agent.js";
import { WARM_PATH, warmResponse } from "../../threads/initial-objects.js";
import { workersAi, workersAiEnabled } from "../../workers-ai/enabled.js";
import type { ConfigEncryptionKeyring } from "../config-encryption.js";
import { loadConfigEncryptionKeyring } from "../config-encryption.js";
import {
  CLAUDE_CODE_API,
  catalogProviderModels,
  IN_DO_APIS,
  providerBaseUrl,
  providerFieldsValid,
} from "../model-routing/catalog.js";
import {
  isClaudePlanToken,
  listClaudeCodeModels,
} from "../model-routing/claude-code-token.js";
import {
  bedrockProbeModel,
  keyCheckRequest,
  modelListRequest,
  parseDiscoveredModels,
  probeBedrock,
  probeHealth,
} from "../model-routing/connection-probe.js";
import {
  loadConnectionForTarget,
  updateConnectionHealth,
} from "../model-routing/connection-store-d1.js";
import {
  connectionApiKey,
  decryptConnectionCredential,
  loadConnectionCredential,
} from "../model-routing/credential-access.js";
import { dxModelCallReserveMicros } from "../model-routing/deployment-model-source.js";
import {
  DX_PROVIDER_ID,
  dxCallRoutes,
  dxConnectionUpstream,
  findDxModel,
  isDxConnection,
  loadDeploymentModels,
  scrubUpstreamText,
} from "../model-routing/deployment-models.js";
import {
  registeredDeploymentModelBilling,
  registeredDeploymentModelSource,
} from "../model-routing/deployment-models-registration.js";
import { validateAllowedModelEndpoint } from "../model-routing/endpoint-policy.js";
import {
  discoveredStale,
  loadLiveCatalog,
  recordDiscoveredModels,
} from "../model-routing/live-catalog.js";
import { connectionModelSpec } from "../model-routing/resolver.js";
import {
  ClaudePlanUnavailable,
  connectionModel,
  resolveRouteSubmission,
  resolveThreadSubmission,
  type SubmissionRoute,
  withEffectiveContextWindow,
} from "../model-routing/submission.js";
import { GITHUB_COPILOT_PROVIDER_ID } from "../model-subscriptions/github-copilot/catalog.js";
import {
  CopilotError,
  createGitHubCopilotProvider,
} from "../model-subscriptions/github-copilot/provider.js";
import { PersonalModelSubscriptionRepositoryD1 } from "../model-subscriptions/repository-d1.js";
import { PersonalModelSubscriptionService } from "../model-subscriptions/service.js";
import {
  connectionUsagePrice,
  deploymentUsagePrice,
} from "../usage/pricing.js";
import {
  recordDxCompletionUsage,
  recordPluginModelUsage,
} from "../usage/recorder.js";
import {
  pruneSubmissionUsageAttributions,
  readSubmissionUsageAttribution,
  storeSubmissionUsageAttribution,
} from "../usage/submission-attribution.js";
import { PROXY_STREAM } from "./flue-provider.js";
import { applyOpenRouterAttribution } from "./openrouter-attribution.js";
import {
  decodeProxyEnvelope,
  PROXY_ENVELOPE_HEADER,
  type ProxyEnvelope,
} from "./proxy-envelope.js";
import { classifyUpstreamRejection } from "./upstream-rejection.js";

/** How old a Claude plan's model list may get before a run reads it again. */
const CLAUDE_CODE_MODELS_MAX_AGE_MS = 12 * 60 * 60 * 1_000;

/**
 * Credential coordinator (decision 22): the only component that touches
 * decrypted keys. `/proxy` receives the adapter-serialized request, pins
 * the endpoint origin to the serving connection, swaps the placeholder
 * auth header for the real credential, applies custom headers and the
 * `-> upstream` rename, forwards with redirects refused and streams the
 * upstream response back unchanged. `/stream` runs the adapters that
 * refuse custom fetch (Google, Bedrock) inside the DO and relays events.
 * `/check` performs the Check Access probe.
 */

/**
 * Injectable upstream fetch — the coordinator always dials through this
 * indirection so workerd tests can swap it inside the isolate
 * (`globalThis.fetch` is read-only there). Production never reassigns it.
 */
export const upstreamFetch: { current: typeof fetch } = {
  current: egressFetch,
};
export const upstreamDns = { current: resolvePublicDns };
/**
 * Bound on the D1 work that prepares a submission route. Cloudflare resets
 * an object whose `blockConcurrencyWhile` runs past 30 s, so the slow part
 * runs outside the lock and fails as a retryable platform failure instead.
 */
export const modelRoutingDeadline = { ms: 20_000 };
const upstreamFetchCall = async (
  ...args: Parameters<typeof fetch>
): ReturnType<typeof fetch> => {
  const input = args[0];
  const hostname = new URL(input instanceof Request ? input.url : String(input))
    .hostname;
  const addresses =
    parseIpv4(hostname) !== undefined || hostname.includes(":")
      ? [hostname.replace(/^\[|\]$/g, "")]
      : await upstreamDns.current(hostname);
  // A local refusal, not a provider answer: it must not read as one.
  if (addresses.length === 0 || !addresses.every(isPublicIpAddress))
    throw new Error("ENDPOINT_NOT_ALLOWED");
  const impl = upstreamFetch.current;
  return observeExternal("model", "upstream", input, () => impl(...args));
};

const AUTH_HEADER_NAMES = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
]);
const STRIPPED_HEADER_NAMES = new Set([
  ...AUTH_HEADER_NAMES,
  "host",
  "content-length",
  "connection",
]);

const jsonResponse = (body: unknown, status: number) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

const runFailure = (
  failureClass: RunFailureClass,
  code: string,
  message: string,
): RunFailure => ({
  class: failureClass,
  code,
  message,
  retryable: failureClass === "transient" || failureClass === "platform",
});

/** A classified failure that `#fetch` answers as `failureResponse`. */
/**
 * The price a route is pinned at: a dx route's deployment price, charged
 * when the live configuration no longer prices the model (such as one the
 * admin disabled while the turn ran); or the price a person entered for a
 * Custom URL model, recorded but never charged.
 */
const pinnedRoutePrice = (route: {
  readonly connection: StoredModelConnection;
  readonly model: Pick<Model<Api>, "id" | "provider" | "cost">;
}) =>
  isDxConnection(route.connection)
    ? deploymentUsagePrice(DX_PROVIDER_ID, route.model.id)
    : connectionModelSpec(
          route.connection,
          `${route.model.provider}/${route.model.id}`,
        ) === undefined
      ? undefined
      : connectionUsagePrice(
          route.model.provider,
          route.model.id,
          route.model.cost,
        );

/** A dx model call's hold on its owner's balance (#2372). */
interface CallHold {
  readonly id: string;
  readonly userId: string;
}

/**
 * The response, calling `end` once when its body has been read to the end,
 * failed, or been cancelled; at once when it has no body.
 */
const releasedAtEnd = (response: Response, end: () => void) => {
  const body = response.body;
  if (body === null) {
    end();
    return response;
  }
  let ended = false;
  const once = () => {
    if (ended) return;
    ended = true;
    end();
  };
  const reader = body.getReader();
  const watched = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          once();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        once();
        controller.error(error);
      }
    },
    cancel: (reason) => {
      once();
      return reader.cancel(reason);
    },
  });
  return new Response(watched, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

class CoordinatorFailure extends Error {
  constructor(readonly failure: RunFailure) {
    super(failure.code);
  }
}

/**
 * The coordinator's failure body. Retryable classes answer 502 and permanent
 * ones 400, so the transport retries only what can succeed on retry.
 */
/**
 * A Claude plan token saved on another connection before dx refused that.
 * Core never sends it: only Claude Code in an Orb may.
 */
const planTokenElsewhere = (
  connection: StoredModelConnection,
  apiKey: string | undefined,
) =>
  apiKey !== undefined &&
  connection.providerId !== CLAUDE_CODE_PROVIDER_ID &&
  isClaudePlanToken(apiKey);

const PLAN_TOKEN_ELSEWHERE = runFailure(
  "account",
  "CLAUDE_PLAN_TOKEN_ELSEWHERE",
  "A Claude plan token works only in a Claude Pro/Max connection. Replace this connection's key in Settings, then retry.",
);

/** The installation's own upstream refused dx's key or quota. */
const DX_MODEL_UNAVAILABLE = runFailure(
  "account",
  "DX_MODEL_UNAVAILABLE",
  "This dx model is unavailable right now. Try again later, or pick another model.",
);

/**
 * Answers after which a dx call tries the alias's next upstream: the
 * upstream couldn't serve it (rate limit, its own outage, the installation's
 * key or quota), not that the request was wrong.
 */
const dxFailoverStatus = (status: number) =>
  status === 401 ||
  status === 402 ||
  status === 403 ||
  status === 404 ||
  status === 408 ||
  status === 429 ||
  status >= 500;

/**
 * A dx call's error as the person sees it: the installation's key, quota or
 * permissions become dx's own unavailability (an AWS denial names the
 * account and user); anything else loses every upstream's words.
 */
const dxErrorText = (connection: StoredModelConnection, message: string) =>
  classifyRunFailure({ message }).class === "account" ||
  /AccessDenied|not authorized|arn:aws/i.test(message)
    ? DX_MODEL_UNAVAILABLE.message
    : scrubUpstreamText(connection, message);

/**
 * How a dx upstream's key authenticates an in-coordinator adapter. A
 * Bedrock upstream with an access key ID signs with that IAM key (its
 * secret is the stored key); otherwise the key is a bearer API key.
 */
const dxAdapterAuth = (
  route: {
    readonly api: string;
    readonly fields: Readonly<Record<string, string>>;
  },
  key: string,
) =>
  route.api === "bedrock-converse-stream" && route.fields.accessKeyId
    ? {
        apiKey: undefined,
        bearerToken: undefined,
        env: {
          AWS_ACCESS_KEY_ID: route.fields.accessKeyId,
          AWS_SECRET_ACCESS_KEY: key,
          ...(route.fields.region ? { AWS_REGION: route.fields.region } : {}),
        },
      }
    : {
        apiKey: key,
        bearerToken: route.api === "bedrock-converse-stream" ? key : undefined,
      };

/**
 * A person never sees a dx model's upstream: its key, quota and billing
 * failures become dx's own, and its name is scrubbed from the rest.
 */
const asDxFailure = (
  connection: StoredModelConnection,
  failure: RunFailure,
): RunFailure => {
  if (!isDxConnection(connection)) return failure;
  if (failure.class === "account") return DX_MODEL_UNAVAILABLE;
  return {
    ...failure,
    message: scrubUpstreamText(connection, failure.message),
  };
};

const failureResponse = (failure: RunFailure, upstreamStatus?: number) =>
  jsonResponse(
    {
      code: failure.code,
      class: failure.class,
      ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
      message: failure.message,
    },
    failure.retryable ? 502 : 400,
  );

const UPSTREAM_BODY_LIMIT = 2_000;
const UPSTREAM_BODY_READ_MS = 5_000;
/**
 * A bounded prefix of an upstream error body, read for at most a few seconds,
 * with every secret redacted in plain and JSON-escaped spellings, longest
 * first so a secret containing another is never partly revealed.
 */
const readRejectionBody = async (
  response: Response,
  secrets: ReadonlyArray<string>,
) => {
  const spellings = [
    ...new Set(
      // Over-redacting a log line is harmless; skipping a short key leaks it.
      secrets
        .filter((value) => value.length > 0)
        .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]),
    ),
  ].sort((left, right) => right.length - left.length);
  const limit = UPSTREAM_BODY_LIMIT + (spellings[0]?.length ?? 0);
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), UPSTREAM_BODY_READ_MS);
  });
  try {
    while (reader !== undefined && text.length < limit) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk === undefined || chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    // Keep whatever arrived before the body failed.
  } finally {
    clearTimeout(timer);
    void reader?.cancel().catch(() => undefined);
  }
  return spellings
    .reduce(
      (redacted, secret) => redacted.replaceAll(secret, "[REDACTED]"),
      text,
    )
    .slice(0, UPSTREAM_BODY_LIMIT);
};

/** Copilot's typed failure, from the upstream status and body when it has one. */
const copilotFailure = (error: CopilotError) => {
  if (error.status !== undefined && error.code !== "REDIRECT_BLOCKED")
    return {
      failure: classifyUpstreamRejection(
        error.status,
        error.upstreamBody ?? "",
      ),
      upstreamStatus: error.status,
    };
  switch (error.code) {
    case "MODEL_DISABLED":
    case "MODEL_UNSUPPORTED":
      return { failure: classifyRunFailure({ message: "MODEL_DISABLED" }) };
    case "UNAUTHORIZED":
    case "REAUTHORIZATION_REQUIRED":
    case "ACCESS_INVALID":
      return {
        failure: classifyRunFailure({ message: "COPILOT_UNAUTHORIZED" }),
      };
    case "NETWORK_ERROR":
    case "TIMEOUT":
    case "EMPTY_STREAM":
      return {
        failure: runFailure(
          "transient",
          "PROVIDER_UNAVAILABLE",
          "The model provider is temporarily unavailable.",
        ),
      };
    default:
      return {
        failure: runFailure(
          "internal",
          `COPILOT_${error.code}`,
          `GitHub Copilot failed the request (${error.code}).`,
        ),
      };
  }
};

/** Consecutive transient failures, within one coordinator, before a connection reads unhealthy. */
const TRANSIENT_FAILURES_BEFORE_UNHEALTHY = 3;

const withinRoutingDeadline = async <T>(work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new CoordinatorFailure(
            runFailure(
              "platform",
              "MODEL_ROUTING_TIMEOUT",
              "Preparing the model route timed out.",
            ),
          ),
        ),
      modelRoutingDeadline.ms,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

type ModelEnvelope = Pick<
  ProxyEnvelope,
  "threadId" | "submissionId" | "canonical"
>;

interface StreamEnvelope {
  readonly threadId: string;
  readonly submissionId?: string;
  readonly canonical: string;
  readonly context: unknown;
  readonly options: Record<string, unknown>;
}

interface CheckEnvelope {
  readonly target: { scope: string; id: string };
  readonly connectionId: string;
}

/** `/list-models`: a saved Custom URL, or one being added with its key. */
interface ListModelsEnvelope {
  readonly target: { scope: string; id: string };
  readonly connectionId?: string;
  readonly draft?: {
    readonly baseUrl: string;
    readonly format: CustomApiFormat;
    readonly apiKey: string;
  };
}

/**
 * Unpinned one-shot completion, e.g. the thread title. It may run before the
 * Thread row exists, so the Worker supplies the authenticated owner and the
 * requested model selection.
 */
interface CompleteEnvelope {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly selection: ThreadModelSelection;
  readonly systemPrompt: string;
  readonly message: string;
  readonly maxTokens: number;
  /**
   * Images or PDFs the message is about, for `view_media`'s analysis. A
   * completion with attachments never joins another one.
   */
  readonly attachments?: ReadonlyArray<CompleteAttachment>;
  /**
   * A plugin's own model call (`ctx.ai.generate`): it never joins another
   * completion, runs at the plugin's effort, and is recorded in the usage
   * ledger against the Thread, as the agent's own turns are.
   */
  readonly plugin?: { readonly id: string; readonly name: string };
  /** The plugin's effort; `none` sends no reasoning. Default low. */
  readonly reasoning?: CompleteReasoning;
}

const COMPLETE_REASONING = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

type CompleteReasoning = (typeof COMPLETE_REASONING)[number];

interface CompleteAttachment {
  readonly data: string;
  readonly mimeType: string;
}

const COMPLETE_ATTACHMENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
]);

const isCompleteEnvelope = (value: unknown): value is CompleteEnvelope => {
  const envelope = value as Partial<CompleteEnvelope> | null;
  return (
    typeof envelope?.threadId === "string" &&
    envelope.threadId !== "" &&
    typeof envelope.ownerUserId === "string" &&
    envelope.ownerUserId !== "" &&
    Schema.is(ThreadModelSelection)(envelope.selection) &&
    typeof envelope.systemPrompt === "string" &&
    typeof envelope.message === "string" &&
    envelope.message !== "" &&
    Number.isInteger(envelope.maxTokens) &&
    (envelope.maxTokens ?? 0) > 0 &&
    (envelope.plugin === undefined ||
      (typeof envelope.plugin?.id === "string" &&
        envelope.plugin.id !== "" &&
        typeof envelope.plugin.name === "string")) &&
    (envelope.reasoning === undefined ||
      (COMPLETE_REASONING as ReadonlyArray<unknown>).includes(
        envelope.reasoning,
      )) &&
    (envelope.attachments === undefined ||
      (Array.isArray(envelope.attachments) &&
        envelope.attachments.length <= 4 &&
        envelope.attachments.every(
          (attachment) =>
            typeof attachment?.data === "string" &&
            attachment.data !== "" &&
            typeof attachment.mimeType === "string" &&
            COMPLETE_ATTACHMENT_TYPES.has(attachment.mimeType),
        )))
  );
};

/** Analysis of a large image or PDF takes longer than a title. */
const COMPLETE_ATTACHMENTS_TIMEOUT_MS = 90_000;

/**
 * pi sends every attachment as an image block. Anthropic reads a PDF only
 * as a document block, so rewrite the PDFs in a built request.
 */
const anthropicDocuments = (payload: unknown) => {
  const messages = (payload as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return undefined;
  return {
    ...(payload as Record<string, unknown>),
    messages: messages.map((message: { content?: unknown }) =>
      Array.isArray(message.content)
        ? {
            ...message,
            content: message.content.map(
              (block: {
                type?: string;
                source?: { media_type?: string; data?: string };
              }) =>
                block.type === "image" &&
                block.source?.media_type === "application/pdf"
                  ? {
                      type: "document",
                      source: {
                        type: "base64",
                        media_type: "application/pdf",
                        data: block.source.data,
                      },
                    }
                  : block,
            ),
          }
        : message,
    ),
  };
};

const COMPLETE_TIMEOUT_MS = 25_000;
/** A plugin's call may reason longer; the plugin host waits 60 seconds. */
const COMPLETE_PLUGIN_TIMEOUT_MS = 55_000;

/** The model's lowest supported thinking level; "off" asks none. */
const lowestReasoning = (model: Model<Api>): CompleteReasoning => {
  const lowest = getSupportedThinkingLevels(model)[0] ?? "off";
  return lowest === "off" ? "none" : lowest;
};

const completionRequest = (envelope: CompleteEnvelope) =>
  JSON.stringify([
    envelope.ownerUserId,
    envelope.selection,
    envelope.systemPrompt,
    envelope.message,
    envelope.maxTokens,
  ]);

/** Final assistant message from the adapter NDJSON relayed by `/stream`. */
const finalStreamEvent = async (
  response: Response,
): Promise<AssistantMessageEvent | undefined> => {
  let final: AssistantMessageEvent | undefined;
  for (const line of (await response.text()).split("\n")) {
    if (line.trim() === "") continue;
    const event = JSON.parse(line) as AssistantMessageEvent;
    if (event.type === "done" || event.type === "error") final = event;
  }
  return final;
};

const canonicalParts = (canonical: string) => {
  const slash = canonical.indexOf("/");
  return {
    provider: canonical.slice(0, slash),
    model: canonical.slice(slash + 1),
  };
};

interface ResolveEnvelope {
  readonly threadId: string;
  readonly submissionId: string;
  readonly recovery?: boolean;
}

type CopilotRuntime = {
  readonly repository: PersonalModelSubscriptionRepositoryD1;
  readonly provider: ReturnType<typeof createGitHubCopilotProvider>;
  readonly service: PersonalModelSubscriptionService;
};

type PinnedSubmission = SubmissionRoute & {
  readonly credential?: Awaited<ReturnType<typeof loadConnectionCredential>>;
};

type StoredPinnedSubmission = PinnedSubmission & { readonly expiresAt: number };
const SUBMISSION_ROUTE_PREFIX = "submission-route:";
// Idle retention. A pin in use is renewed, so a submission that keeps making
// model calls keeps its route for as long as Flue lets it run.
const SUBMISSION_ROUTE_RETENTION_MS = 24 * 60 * 60 * 1_000;
const MAX_PINNED_SUBMISSION_ROUTES = 512;
const submissionRouteKey = (submissionId: string) =>
  `${SUBMISSION_ROUTE_PREFIX}${encodeURIComponent(submissionId)}`;

export class ByokCredentialCoordinatorObject extends DurableObject<Bindings> {
  #runtime: Promise<CopilotRuntime> | undefined;
  #keyring: Promise<ConfigEncryptionKeyring> | undefined;
  #refresh: Promise<void> | undefined;
  readonly #transientFailures = new Map<string, number>();
  /**
   * One title completion per Thread; concurrent creations share this DO. Only
   * an identical request (a double-submitted creation) joins the call.
   */
  readonly #completing = new Map<
    string,
    {
      readonly request: string;
      readonly result: Promise<{
        readonly status: number;
        readonly body: unknown;
      }>;
    }
  >();
  /** DO storage caches reads and preserves the snapshot on eviction. */
  async #readPin(submissionId: string) {
    const key = submissionRouteKey(submissionId);
    const pin = await this.ctx.storage.get<StoredPinnedSubmission>(key);
    if (pin !== undefined && pin.expiresAt <= Date.now()) {
      await this.ctx.storage.delete(key);
      return undefined;
    }
    return pin;
  }

  /** Read at the primary, after the liveness check refused the Thread. */
  async #threadArchived(threadId: string, ownerUserId: string) {
    const row = await this.#db()
      .prepare(
        "SELECT 1 AS archived FROM threads WHERE id = ? AND owner_user_id = ? AND lifecycle_state = 'archived'",
      )
      .bind(threadId, ownerUserId)
      .first();
    return row !== null;
  }

  async #renewPin(submissionId: string, expiresAt: number) {
    if (expiresAt - Date.now() >= SUBMISSION_ROUTE_RETENTION_MS / 2) return;
    await this.ctx.blockConcurrencyWhile(async () => {
      // Re-read so a concurrent credential removal is never overwritten.
      const current = await this.#readPin(submissionId);
      if (current === undefined) return;
      await this.ctx.storage.put(submissionRouteKey(submissionId), {
        ...current,
        expiresAt: Date.now() + SUBMISSION_ROUTE_RETENTION_MS,
      });
    });
  }

  async #prunePins(now = Date.now()) {
    const entries = [
      ...(await this.ctx.storage.list<StoredPinnedSubmission>({
        prefix: SUBMISSION_ROUTE_PREFIX,
      })),
    ].sort((left, right) => left[1].expiresAt - right[1].expiresAt);
    const live = entries.filter(([, pin]) => pin.expiresAt > now);
    const deleted = entries.filter(([, pin]) => pin.expiresAt <= now);
    if (deleted.length > 0)
      await this.ctx.storage.delete(deleted.map(([key]) => key));
    const nextExpiry = live[0]?.[1].expiresAt;
    const alarm = await this.ctx.storage.getAlarm();
    if (nextExpiry !== undefined && (alarm === null || nextExpiry < alarm))
      await this.ctx.storage.setAlarm(nextExpiry);
    return live.length;
  }

  /**
   * A new Claude Code submission is refused while the plan is used up for its
   * model, before the agent wakes the workspace; the text is the limit
   * card's. A run that already started is checked again at
   * `/claude-code-credential` and by its own readings.
   */
  async #refuseBlockedClaudePlan(route: SubmissionRoute) {
    if (route.connection.providerId !== CLAUDE_CODE_PROVIDER_ID) return;
    const plan = claudePlanAccess(
      await loadClaudePlan(this.#db(), route.connection.id),
      route.model.id,
    );
    if (plan.blockedUntil === undefined) return;
    throw new ClaudePlanLimitReached(
      claudePlanLimitText({
        ...(plan.limitWindow === undefined ? {} : { window: plan.limitWindow }),
        resetsAt: plan.blockedUntil,
        cause: claudePlanBlockedCause(plan),
      }),
    );
  }

  async #prepare(envelope: ResolveEnvelope) {
    if (!envelope.threadId || !envelope.submissionId)
      throw new Error("SUBMISSION_REQUIRED");
    const pinned = (pin: StoredPinnedSubmission | undefined) =>
      pin?.threadId === envelope.threadId &&
      pin.submissionId === envelope.submissionId;
    const previous = await this.#readPin(envelope.submissionId);
    if (previous !== undefined && pinned(previous)) {
      await this.#storeUsageAttribution(previous);
      return previous;
    }
    if (envelope.recovery) throw new Error("SUBMISSION_ROUTE_UNAVAILABLE");
    const started = performance.now();
    // D1 runs outside the lock: a stalled query must neither hold every other
    // submission of this Thread nor outlive blockConcurrencyWhile's 30 s,
    // after which Cloudflare resets the object.
    const resolved = await withinRoutingDeadline(this.#resolveRoute(envelope));
    const result = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        // A concurrent /resolve of the same submission may have pinned first.
        const current = await this.#readPin(envelope.submissionId);
        if (current !== undefined && pinned(current))
          return { route: current, stored: false };
        const activePins = await this.#prunePins();
        // A live pin may still serve model calls. Preserve existing work and
        // refuse new preparation rather than evicting an in-flight route.
        if (activePins >= MAX_PINNED_SUBMISSION_ROUTES)
          throw new Error("SUBMISSION_ROUTE_CAPACITY");
        // Keep ciphertext and its route together. Rotation must never send a
        // new credential to an old submission's pinned endpoint.
        const pin: StoredPinnedSubmission = {
          ...resolved,
          expiresAt: Date.now() + SUBMISSION_ROUTE_RETENTION_MS,
        };
        await this.ctx.storage.put(submissionRouteKey(pin.submissionId), pin);
        await this.#prunePins();
        await this.#storeUsageAttribution(pin);
        return { route: pin, stored: true };
      } catch (error) {
        // Rejecting blockConcurrencyWhile resets the DO. Validation failures
        // must instead return a normal terminal response to the caller.
        return { error };
      }
    });
    if ("error" in result) throw result.error;
    if (result.stored)
      settingsPersistenceLogger.info("Submission model resolved.", {
        event: "model_route_resolved",
        threadId: result.route.threadId,
        submissionId: result.route.submissionId,
        connectionId: result.route.connection.id,
        model: `${result.route.model.provider}/${result.route.model.id}`,
        durationMs: Math.round(performance.now() - started),
      });
    return result.route;
  }

  /** The D1 half of preparation: route, credential and Claude plan. */
  async #resolveRoute(envelope: ResolveEnvelope): Promise<PinnedSubmission> {
    const route = await resolveThreadSubmission(
      this.env,
      envelope.threadId,
      envelope.submissionId,
    );
    const credential = await loadConnectionCredential(
      this.#db(),
      route.connection,
    );
    if (route.connection.credentialId !== undefined && credential === undefined)
      throw new Error("CREDENTIAL_UNAVAILABLE");
    await this.#refuseBlockedClaudePlan(route);
    await this.#refuseUnpaidDxModel(route);
    return { ...route, credential };
  }

  /**
   * A dx route pinned earlier stops, before its next model call, once the
   * admin disables its upstream or model or the owner's balance falls to the
   * model's floor. The configuration is cached per isolate for a few
   * seconds; the balance is read on each call.
   */
  async #refuseStoppedDxRoute(pin: PinnedSubmission) {
    if (!isDxConnection(pin.connection)) return undefined;
    await loadDeploymentModels(this.#db());
    // Served while any upstream speaking the pinned format still serves the
    // alias: the pinned one, or one it fails over to.
    if (dxCallRoutes(pin.connection, pin.model.id, pin.model.api).length === 0)
      throw new CoordinatorFailure(DX_MODEL_UNAVAILABLE);
    return this.#refuseUnpaidDxModel(pin, true);
  }

  /**
   * A new submission on a dx model starts only when the deployment's billing
   * admits its owner, such as only while their model balance is above zero.
   * A model call (`call`) also holds what it may cost until `#releaseHold`,
   * so parallel Threads can't all spend the same balance (#2372). A call
   * refused only for the owner's other running calls is retried, so it
   * starts once one of them ends.
   */
  async #refuseUnpaidDxModel(route: SubmissionRoute, call = false) {
    if (!isDxConnection(route.connection)) return undefined;
    const model = findDxModel(route.model.id);
    const hold = call ? { id: crypto.randomUUID() } : undefined;
    const decision = await registeredDeploymentModelBilling.admit(
      this.#db(),
      route.ownerUserId,
      {
        minBalanceMicros: model?.minBalanceMicros ?? 0,
        ...(model === undefined
          ? {}
          : {
              id: model.id,
              name: model.name,
              reserveMicros: dxModelCallReserveMicros(model),
            }),
      },
      hold,
      {
        waitKey: `${route.threadId}:${route.submissionId}`,
        defer: (work) => this.ctx.waitUntil(work),
      },
      route.threadId,
    );
    if ("reason" in decision)
      throw new CoordinatorFailure(
        decision.busy === true
          ? runFailure("transient", "DX_MODEL_BALANCE_BUSY", decision.reason)
          : runFailure(
              "account",
              decision.belowFloor === true
                ? "DX_MODEL_BALANCE_LOW"
                : "DX_MODEL_BALANCE_EMPTY",
              decision.reason,
            ),
      );
    return hold === undefined
      ? undefined
      : { id: hold.id, userId: route.ownerUserId };
  }

  /** Ends a call's hold once the call has ended; its charge follows. */
  #releaseHold(hold: CallHold | undefined) {
    if (hold === undefined) return;
    this.ctx.waitUntil(
      registeredDeploymentModelBilling
        .release(this.#db(), hold.userId, hold)
        .catch((error: unknown) =>
          settingsPersistenceLogger.warn("dx model hold not released.", {
            event: "dx_model_hold_release_failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
    );
  }

  /** Runs a model call, and ends its hold when the response has ended. */
  async #holding(
    hold: CallHold | undefined,
    call: () => Promise<Response>,
  ): Promise<Response> {
    if (hold === undefined) return call();
    let response: Response;
    try {
      response = await call();
    } catch (error) {
      this.#releaseHold(hold);
      throw error;
    }
    return releasedAtEnd(response, () => this.#releaseHold(hold));
  }

  #db() {
    if (this.env.DB === undefined) throw new Error("D1 binding unavailable");
    return this.env.DB;
  }

  #storeUsageAttribution(pin: SubmissionRoute) {
    const price = pinnedRoutePrice(pin);
    return storeSubmissionUsageAttribution(
      this.ctx.storage,
      pin.threadId,
      pin.submissionId,
      {
        connectionId: pin.connection.id,
        providerId: pin.model.provider,
        modelId: pin.model.id,
        ...(price === undefined
          ? {}
          : { price: Schema.encodeSync(UsagePriceMetadata)(price) }),
      },
      new Date(),
    );
  }

  alarm() {
    return traceInvocation(
      "ByokCredentialCoordinator.alarm",
      undefined,
      async () => {
        await pruneSubmissionUsageAttributions(this.ctx.storage);
        await this.#prunePins();
      },
    );
  }

  #validateEndpoint(connection: StoredModelConnection) {
    if (connection.baseUrl === undefined) {
      // A catalog base URL is built from these fields.
      if (!providerFieldsValid(connection.fields))
        throw new Error("ENDPOINT_NOT_ALLOWED");
      return;
    }
    const result = validateAllowedModelEndpoint(
      connection.baseUrl,
      this.env.DX_MODEL_ENDPOINT_ALLOWLIST,
    );
    if ("error" in result) throw new Error("ENDPOINT_NOT_ALLOWED");
  }

  #loadKeyring() {
    this.#keyring ??= Effect.runPromise(
      loadConfigEncryptionKeyring(this.env),
    ).catch((error) => {
      this.#keyring = undefined;
      throw error;
    });
    return this.#keyring;
  }

  /** One upstream's key for a call on a dx connection. */
  async #dxKeyFor(connection: StoredModelConnection, upstreamId: string) {
    return registeredDeploymentModelSource
      .upstreamKey(this.#db(), this.env, upstreamId)
      .catch((error: unknown) => {
        settingsPersistenceLogger.warn("dx model upstream key unreadable.", {
          event: "dx_model_key_unreadable",
          connectionId: connection.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      });
  }

  #loadCopilotRuntime() {
    if (this.#runtime !== undefined) return this.#runtime;
    this.#runtime = (async () => {
      const keyring = await this.#loadKeyring();
      const repository = new PersonalModelSubscriptionRepositoryD1(this.#db());
      const clientId = this.env.DX_GITHUB_COPILOT_CLIENT_ID;
      if (!clientId?.trim())
        throw new CopilotError({ code: "INVALID_CLIENT_ID" });
      const db = this.#db();
      const provider = createGitHubCopilotProvider({
        clientId,
        recordModels: (models) =>
          recordDiscoveredModels(db, GITHUB_COPILOT_PROVIDER_ID, models),
      });
      return {
        repository,
        provider,
        service: new PersonalModelSubscriptionService(
          repository,
          provider,
          keyring,
        ),
      };
    })().catch((error) => {
      this.#runtime = undefined;
      throw error;
    });
    return this.#runtime;
  }

  /**
   * Never select here. Every call must use the prepared submission route.
   *
   * The Thread and its connection must still be live before a request goes
   * upstream. The check runs at a D1 replica near this object (~10–30 ms
   * instead of a ~250 ms trip to the primary from far regions) and at the
   * primary at the same time. A request is sent only after the replica says
   * live; if the primary then says gone, the request is aborted at once and
   * nothing of it is handed back (`live`). A replica that says not live, or
   * fails, defers to the primary before anything is sent. So a removal can
   * still let one request leave within the replica lag (about 1 s at most).
   */
  async #resolve(
    threadId: string,
    submissionId: string | undefined,
    canonical: string,
  ): Promise<{
    readonly pin: PinnedSubmission;
    readonly live: Promise<void>;
    readonly hold?: CallHold;
  }> {
    if (!submissionId) throw new Error("SUBMISSION_ROUTE_UNAVAILABLE");
    const pin = await this.#readPin(submissionId);
    if (pin?.threadId !== threadId || pin.submissionId !== submissionId)
      throw new Error("SUBMISSION_ROUTE_UNAVAILABLE");
    if (`${pin.model.provider}/${pin.model.id}` !== canonical)
      throw new Error("SUBMISSION_MODEL_MISMATCH");
    const liveness = (db: Pick<D1Database, "prepare">) =>
      db
        .prepare(`
      SELECT t.id FROM threads t
      WHERE t.id = ? AND t.owner_user_id = ? AND t.lifecycle_state = 'active'
        AND (? = 'deployment' OR EXISTS (
          SELECT 1 FROM model_connection c WHERE c.id = ? AND c.scope = ? AND c.target_id = ?
            AND c.enabled = 1
            AND ((c.scope = 'personal' AND c.target_id = t.owner_user_id)
              OR (c.scope = 'workspace' AND EXISTS (SELECT 1 FROM member m WHERE m.userId = t.owner_user_id AND m.organizationId = c.target_id)))
        ))
    `)
        .bind(
          threadId,
          pin.ownerUserId,
          pin.connection.kind,
          pin.connection.id,
          pin.connection.target.scope,
          pin.connection.target.id,
        )
        .first();
    const primary = this.#db();
    const atPrimary = liveness(primary);
    atPrimary.catch(() => undefined);
    const confirmed = async () => {
      if (await atPrimary) return;
      // An archived Thread keeps its connection: it is refused for what it
      // is, and keeps the token for when it is restored (#1668).
      if (await this.#threadArchived(threadId, pin.ownerUserId))
        throw new Error("THREAD_ARCHIVED");
      await this.ctx.blockConcurrencyWhile(async () => {
        const current = await this.#readPin(submissionId);
        if (
          current?.threadId === threadId &&
          current.submissionId === submissionId
        ) {
          const { credential: _credential, ...route } = current;
          await this.ctx.storage.put(submissionRouteKey(submissionId), route);
        }
      });
      throw new Error("CONNECTION_REMOVED");
    };
    const nearby =
      typeof primary.withSession === "function"
        ? await liveness(primary.withSession("first-unconstrained")).catch(
            () => null,
          )
        : null;
    // Only the primary can say a Thread or connection is gone.
    if (!nearby) await confirmed();
    this.#validateEndpoint(pin.connection);
    const hold = await this.#refuseStoppedDxRoute(pin);
    try {
      await this.#renewPin(submissionId, pin.expiresAt);
    } catch (error) {
      this.#releaseHold(hold);
      throw error;
    }
    const live = nearby ? confirmed() : Promise.resolve();
    live.catch(() => undefined);
    return { pin, live, ...(hold === undefined ? {} : { hold }) };
  }

  /**
   * Runs one upstream call under the primary's liveness check. The call is
   * aborted the moment the primary says the Thread or connection is gone, so
   * a request that left on a just-removed key stops at once. The response's
   * status and headers come back as soon as the provider sends them, and its
   * body only once the primary says live: no model output reaches the agent
   * before then.
   */
  async #underLiveness(
    live: Promise<void>,
    signal: AbortSignal,
    call: (signal: AbortSignal) => Promise<Response>,
  ) {
    const removed = new AbortController();
    let checked: "live" | "gone" | undefined;
    live.then(
      () => {
        checked = "live";
      },
      () => {
        checked = "gone";
        removed.abort(new Error("CONNECTION_REMOVED"));
      },
    );
    let response: Response;
    try {
      response = await call(AbortSignal.any([signal, removed.signal]));
    } catch (error) {
      await live;
      throw error;
    }
    if (checked === "live") return response;
    const body = response.body;
    if (checked === "gone" || body === null) {
      try {
        await live;
      } catch (error) {
        await body?.cancel().catch(() => undefined);
        throw error;
      }
      return response;
    }
    const reader = body.getReader();
    let confirmed = false;
    const gated = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!confirmed) {
          try {
            await live;
            confirmed = true;
          } catch (error) {
            await reader.cancel().catch(() => undefined);
            const code =
              error instanceof Error && error.message === "THREAD_ARCHIVED"
                ? "THREAD_ARCHIVED"
                : "CONNECTION_REMOVED";
            // An account failure: Flue settles the turn instead of retrying.
            controller.error(
              new Error(
                markRunFailure({
                  class: "account",
                  code,
                  message: LIVENESS_FAILURE_MESSAGES[code],
                  retryable: false,
                }),
              ),
            );
            return;
          }
        }
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(gated, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  async #handleProxy(
    envelope: ProxyEnvelope,
    request: Request,
    signal: AbortSignal,
  ) {
    const routingStarted = performance.now();
    const { pin, live, hold } = await this.#resolve(
      envelope.threadId,
      envelope.submissionId,
      envelope.canonical,
    );
    return this.#holding(hold, () =>
      this.#underLiveness(live, signal, (upstream) =>
        this.#proxyWithPin(pin, envelope, request, upstream, routingStarted),
      ),
    );
  }

  /**
   * Connection health from real outcomes. An account failure needs the
   * owner, so it shows at once; one transient failure says nothing about the
   * connection, so only a run of them does; success heals. A rejected request
   * (`internal`) leaves health as it was.
   */
  #recordOutcome(
    connection: StoredModelConnection,
    failure?: RunFailure,
    upstreamStatus?: number,
  ) {
    if (failure === undefined || failure.class === "account") {
      this.#transientFailures.delete(connection.id);
      void updateConnectionHealth(
        this.#db(),
        connection,
        failure === undefined
          ? { state: "healthy", code: "CONNECTED" }
          : { state: "unhealthy", code: failure.code },
      );
      return;
    }
    if (failure.class === "internal") return;
    const count = (this.#transientFailures.get(connection.id) ?? 0) + 1;
    this.#transientFailures.set(connection.id, count);
    if (count >= TRANSIENT_FAILURES_BEFORE_UNHEALTHY)
      void updateConnectionHealth(this.#db(), connection, {
        state: "unhealthy",
        code:
          upstreamStatus === undefined
            ? failure.code
            : `HTTP_${upstreamStatus}`,
      });
  }

  #logRejection(
    pin: PinnedSubmission,
    canonical: string,
    status: number,
    body: string,
  ) {
    settingsPersistenceLogger.warn("Model provider rejected the request.", {
      event: "model_upstream_rejected",
      threadId: pin.threadId,
      submissionId: pin.submissionId,
      connectionId: pin.connection.id,
      model: canonical,
      status,
      body,
    });
  }

  async #proxyWithPin(
    pin: PinnedSubmission,
    envelope: ProxyEnvelope,
    request: Request,
    signal: AbortSignal,
    routingStarted: number,
  ) {
    const { connection } = pin;

    if (connection.kind === "subscription") {
      const notConnected = () => {
        const failure = classifyRunFailure({
          message: "SUBSCRIPTION_NOT_CONNECTED",
        });
        this.#recordOutcome(connection, failure);
        return failureResponse(failure);
      };
      const runtime = await this.#loadCopilotRuntime();
      let row = await runtime.repository.find(pin.ownerUserId, connection.id);
      if (row === undefined || row.status !== "connected")
        return notConnected();
      if (Date.parse(row.refreshAfter) <= Date.now()) {
        if (this.#refresh === undefined) {
          this.#refresh = runtime.service
            .refresh(pin.ownerUserId, connection.id)
            .then(() => undefined)
            .finally(() => {
              this.#refresh = undefined;
            });
        }
        await this.#refresh;
        row = await runtime.repository.find(pin.ownerUserId, connection.id);
        if (row === undefined || row.status !== "connected")
          return notConnected();
        if (!row.modelIds.includes(pin.upstreamModel))
          settingsPersistenceLogger.warn(
            "Copilot entitlement refresh dropped a pinned model.",
            {
              event: "copilot_entitlement_refresh_dropped_model",
              threadId: pin.threadId,
              submissionId: pin.submissionId,
              connectionId: connection.id,
              model: pin.upstreamModel,
              entitledModels: row.modelIds.length,
            },
          );
      }
      // Routing admitted this model when it pinned the submission. A later
      // entitlement list that drops it (Copilot has answered with an empty
      // one) must not end the submission using it; new submissions get the
      // current list at routing, and a real refusal comes back from Copilot.
      const enabledModelIds = row.modelIds.includes(pin.upstreamModel)
        ? row.modelIds
        : [...row.modelIds, pin.upstreamModel];
      const resolved = await runtime.service.resolveAccess(
        pin.ownerUserId,
        connection.id,
      );
      try {
        const response = await runtime.provider.invoke({
          modelId: pin.upstreamModel,
          access: resolved.access,
          entitlements: {
            enabledModelIds,
            catalogRevision: row.catalogRevision,
            observedAt: Date.parse(row.observedAt),
          },
          payload: JSON.parse(await request.text()) as Record<string, unknown>,
          threadId: envelope.threadId,
          signal,
        });
        this.#recordOutcome(connection);
        return response;
      } catch (error) {
        if (!(error instanceof CopilotError)) throw error;
        if (error.code === "REQUEST_CANCELLED")
          return jsonResponse({ code: "REQUEST_CANCELLED" }, 499);
        if (error.code === "UNAUTHORIZED") {
          if (this.#refresh === undefined) {
            this.#refresh = runtime.service
              .refresh(pin.ownerUserId, connection.id)
              .then(() => undefined)
              .finally(() => {
                this.#refresh = undefined;
              });
          }
          await this.#refresh.catch(() => undefined);
        }
        const { failure, upstreamStatus } = copilotFailure(error);
        if (upstreamStatus !== undefined)
          this.#logRejection(
            pin,
            envelope.canonical,
            upstreamStatus,
            error.upstreamBody ?? "",
          );
        this.#recordOutcome(connection, failure, upstreamStatus);
        return failureResponse(failure, upstreamStatus);
      }
    }

    const dx = isDxConnection(connection);
    if (connection.kind === "deployment" && !dx) {
      return jsonResponse({ code: "DEPLOYMENT_VIA_BINDING" }, 400);
    }
    if (dx) return this.#proxyDx(pin, envelope, request, signal);

    const apiKey = await decryptConnectionCredential(
      await this.#loadKeyring(),
      pin.credential,
    ).catch((error: unknown) => {
      settingsPersistenceLogger.warn("BYOK credential decrypt failed.", {
        event: "byok_credential_decrypt_failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    });
    if (apiKey === undefined) {
      settingsPersistenceLogger.warn("BYOK credential unavailable.", {
        event: "byok_credential_unavailable",
        connectionId: connection.id,
        hasCredentialId: connection.credentialId !== undefined,
        scope: connection.target.scope,
      });
      return failureResponse(
        runFailure(
          "account",
          "CREDENTIAL_UNAVAILABLE",
          "The credential for this model connection could not be read. Reconnect it in Settings, then retry.",
        ),
      );
    }
    if (planTokenElsewhere(connection, apiKey)) {
      this.#recordOutcome(connection, PLAN_TOKEN_ELSEWHERE);
      return failureResponse(PLAN_TOKEN_ELSEWHERE);
    }

    const base = new URL(pin.model.baseUrl);
    const target = new URL(envelope.request.url);
    if (
      target.origin !== base.origin ||
      !target.pathname.startsWith(`${base.pathname.replace(/\/$/, "")}/`)
    ) {
      return jsonResponse({ code: "ORIGIN_MISMATCH" }, 400);
    }

    const headers = new Headers();
    for (const [name, value] of Object.entries(envelope.request.headers)) {
      const lowered = name.toLowerCase();
      if (STRIPPED_HEADER_NAMES.has(lowered)) continue;
      headers.set(name, value);
    }
    applyOpenRouterAttribution(target, headers);
    for (const header of connection.headers) {
      if (STRIPPED_HEADER_NAMES.has(header.name.toLowerCase())) continue;
      headers.set(header.name, header.value);
    }
    const incomingAuth = Object.keys(envelope.request.headers).find((name) =>
      AUTH_HEADER_NAMES.has(name.toLowerCase()),
    );
    if (incomingAuth !== undefined) {
      const scheme = envelope.request.headers[incomingAuth]
        .trim()
        .startsWith("Bearer ")
        ? "Bearer "
        : "";
      headers.set(incomingAuth, `${scheme}${apiKey}`);
    } else {
      headers.set("authorization", `Bearer ${apiKey}`);
    }

    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    body.model = pin.upstreamModel;

    settingsPersistenceLogger.info("Model request authorized.", {
      event: "model_route_authorized",
      threadId: pin.threadId,
      submissionId: pin.submissionId,
      connectionId: connection.id,
      model: envelope.canonical,
      durationMs: Math.round(performance.now() - routingStarted),
    });
    let upstream: Response;
    try {
      upstream = await upstreamFetchCall(target.toString(), {
        method: envelope.request.method,
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (
        signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        return jsonResponse({ code: "REQUEST_CANCELLED" }, 499);
      }
      if (error instanceof Error && error.message === "ENDPOINT_NOT_ALLOWED")
        throw error;
      const failure = runFailure(
        "transient",
        "UPSTREAM_UNREACHABLE",
        "The model provider could not be reached.",
      );
      this.#recordOutcome(connection, failure);
      return failureResponse(failure);
    }
    if (upstream.ok) {
      this.#recordOutcome(connection);
      return new Response(upstream.body, {
        status: upstream.status,
        headers: upstream.headers,
      });
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      void upstream.body?.cancel().catch(() => undefined);
      const failure = runFailure(
        "account",
        "ENDPOINT_REDIRECT",
        "The model endpoint answered with a redirect, which dx does not follow. Check the connection's base URL in Settings.",
      );
      this.#recordOutcome(connection, failure, upstream.status);
      return failureResponse(failure, upstream.status);
    }
    // The provider's reason is otherwise visible nowhere. Custom headers can
    // carry credentials too, and a JSON body may echo any of them escaped.
    const detail = await readRejectionBody(upstream, [
      apiKey,
      ...connection.headers.map(({ value }) => value),
    ]);
    this.#logRejection(pin, envelope.canonical, upstream.status, detail);
    const failure = asDxFailure(
      connection,
      classifyUpstreamRejection(upstream.status, detail),
    );
    this.#recordOutcome(connection, failure, upstream.status);
    return failureResponse(failure, upstream.status);
  }

  /**
   * A dx model call through the proxy: to the pinned upstream, then to the
   * alias's other upstreams that speak the same format while one fails
   * before answering (unreachable, rate-limited, refused the installation's
   * key or quota, a 5xx). The person is charged the alias's pinned price
   * whichever upstream answers, and sees no upstream's name.
   */
  async #proxyDx(
    pin: PinnedSubmission,
    envelope: ProxyEnvelope,
    request: Request,
    signal: AbortSignal,
  ) {
    const { connection } = pin;
    const routes = dxCallRoutes(connection, pin.model.id, pin.model.api);
    const base = new URL(pin.model.baseUrl);
    const target = new URL(envelope.request.url);
    const basePath = base.pathname.replace(/\/$/, "");
    if (
      target.origin !== base.origin ||
      !target.pathname.startsWith(`${basePath}/`)
    ) {
      return jsonResponse({ code: "ORIGIN_MISMATCH" }, 400);
    }
    // The path under the pinned endpoint, such as /chat/completions.
    const suffix = `${target.pathname.slice(basePath.length)}${target.search}`;
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    const incomingAuth = Object.keys(envelope.request.headers).find((name) =>
      AUTH_HEADER_NAMES.has(name.toLowerCase()),
    );
    let last: { failure: RunFailure; status?: number } = {
      failure: DX_MODEL_UNAVAILABLE,
    };
    for (const [index, route] of routes.entries()) {
      const more = index < routes.length - 1;
      const apiKey = await this.#dxKeyFor(connection, route.upstreamId);
      if (apiKey === undefined) {
        settingsPersistenceLogger.warn("dx model upstream key unavailable.", {
          event: "dx_model_key_unavailable",
          connectionId: connection.id,
          upstreamId: route.upstreamId,
        });
        continue;
      }
      const url = new URL(`${route.baseUrl.replace(/\/$/, "")}${suffix}`);
      const headers = new Headers();
      for (const [name, value] of Object.entries(envelope.request.headers)) {
        if (STRIPPED_HEADER_NAMES.has(name.toLowerCase())) continue;
        headers.set(name, value);
      }
      applyOpenRouterAttribution(url, headers);
      for (const header of route.headers) {
        if (STRIPPED_HEADER_NAMES.has(header.name.toLowerCase())) continue;
        headers.set(header.name, header.value);
      }
      if (incomingAuth !== undefined) {
        const scheme = envelope.request.headers[incomingAuth]
          .trim()
          .startsWith("Bearer ")
          ? "Bearer "
          : "";
        headers.set(incomingAuth, `${scheme}${apiKey}`);
      } else headers.set("authorization", `Bearer ${apiKey}`);
      settingsPersistenceLogger.info("Model request authorized.", {
        event: "model_route_authorized",
        threadId: pin.threadId,
        submissionId: pin.submissionId,
        connectionId: connection.id,
        upstreamId: route.upstreamId,
        model: envelope.canonical,
        attempt: index + 1,
      });
      let upstream: Response;
      try {
        upstream = await upstreamFetchCall(url.toString(), {
          method: envelope.request.method,
          headers,
          body: JSON.stringify({ ...body, model: route.upstreamModel }),
          redirect: "manual",
          signal,
        });
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof Error && error.name === "AbortError")
        )
          return jsonResponse({ code: "REQUEST_CANCELLED" }, 499);
        last = {
          failure: runFailure(
            "transient",
            "UPSTREAM_UNREACHABLE",
            "The model provider could not be reached.",
          ),
        };
        if (more) {
          this.#logDxFailover(pin, route.upstreamId, "unreachable");
          continue;
        }
        break;
      }
      if (upstream.ok) {
        this.#recordOutcome(connection);
        return new Response(upstream.body, {
          status: upstream.status,
          headers: upstream.headers,
        });
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        void upstream.body?.cancel().catch(() => undefined);
        last = { failure: DX_MODEL_UNAVAILABLE, status: upstream.status };
        if (more) {
          this.#logDxFailover(pin, route.upstreamId, `HTTP_${upstream.status}`);
          continue;
        }
        break;
      }
      const detail = await readRejectionBody(upstream, [
        apiKey,
        ...route.headers.map(({ value }) => value),
      ]);
      this.#logRejection(pin, envelope.canonical, upstream.status, detail);
      last = {
        failure: asDxFailure(
          connection,
          classifyUpstreamRejection(upstream.status, detail),
        ),
        status: upstream.status,
      };
      if (more && dxFailoverStatus(upstream.status)) {
        this.#logDxFailover(pin, route.upstreamId, `HTTP_${upstream.status}`);
        continue;
      }
      break;
    }
    this.#recordOutcome(connection, last.failure, last.status);
    return failureResponse(last.failure, last.status);
  }

  #logDxFailover(pin: PinnedSubmission, upstreamId: string, reason: string) {
    settingsPersistenceLogger.warn(
      "dx model call moved to the next upstream.",
      {
        event: "dx_model_failover",
        threadId: pin.threadId,
        submissionId: pin.submissionId,
        connectionId: pin.connection.id,
        model: pin.model.id,
        upstreamId,
        reason,
      },
    );
  }

  async #handleStream(envelope: StreamEnvelope, signal: AbortSignal) {
    const { pin, live, hold } = await this.#resolve(
      envelope.threadId,
      envelope.submissionId,
      envelope.canonical,
    );
    return this.#holding(hold, () =>
      this.#underLiveness(live, signal, (upstream) =>
        this.#streamWithPin(pin, envelope, upstream),
      ),
    );
  }

  async #streamWithPin(
    pin: PinnedSubmission,
    envelope: StreamEnvelope,
    signal: AbortSignal,
  ) {
    const { connection } = pin;
    // A dx model runs here on the deployment's Workers AI binding, or on an
    // upstream whose adapter refuses a custom fetch (Google, Bedrock).
    const dx = isDxConnection(connection);
    const dxBinding = dx && pin.model.api === "cloudflare-ai-binding";
    const dxUpstream = dx ? dxConnectionUpstream(connection) : undefined;
    if (
      connection.kind !== "provider" &&
      !(connection.kind === "deployment" && !dx) &&
      !dx
    ) {
      return jsonResponse({ code: "UNSUPPORTED_IN_DO_CONNECTION" }, 400);
    }
    const entry = pin.model;
    // The provider whose adapter and auth the call uses: a dx model's
    // upstream provider, never "dx".
    const provider = dx
      ? (dxUpstream?.upstream.providerId ?? "cloudflare")
      : canonicalParts(envelope.canonical).provider;
    if (!IN_DO_APIS.has(entry.api) && connection.kind !== "deployment") {
      return jsonResponse({ code: "UNSUPPORTED_WIRE_API" }, 400);
    }
    const dxRoutes =
      dx && !dxBinding
        ? dxCallRoutes(connection, entry.id, entry.api)
        : undefined;
    if (dxRoutes !== undefined && dxRoutes.length === 0)
      return failureResponse(DX_MODEL_UNAVAILABLE);
    const apiKey =
      dxRoutes !== undefined
        ? "per-route"
        : dxBinding || connection.kind === "deployment"
          ? "binding"
          : await decryptConnectionCredential(
              await this.#loadKeyring(),
              pin.credential,
            );
    if (apiKey === undefined) {
      return jsonResponse({ code: "CREDENTIAL_UNAVAILABLE" }, 403);
    }
    if (planTokenElsewhere(connection, apiKey)) {
      this.#recordOutcome(connection, PLAN_TOKEN_ELSEWHERE);
      return failureResponse(PLAN_TOKEN_ELSEWHERE);
    }
    // The upstream knows a dx model by its own id; events go back as dx's.
    const minted = dx
      ? ({
          ...entry,
          id: pin.upstreamModel,
          provider,
        } as typeof entry)
      : entry;
    if (
      connection.kind === "deployment" &&
      (dxBinding
        ? // An admin added this dx model on purpose, so it runs on the
          // binding even while dx's own use of Workers AI is off.
          this.env.AI === undefined
        : !dx && !builtInDeploymentModelEnabled(this.env))
    )
      return jsonResponse({ code: "BINDING_MISSING" }, 400);
    const asDx = (event: AssistantMessageEvent): AssistantMessageEvent => {
      if (!dx) return event;
      // No upstream's name reaches the person, even in its errors.
      const relabel = <T>(value: T): T =>
        typeof value === "object" && value !== null && "model" in value
          ? ({
              ...value,
              provider: entry.provider,
              model: entry.id,
              ...("errorMessage" in value &&
              typeof value.errorMessage === "string"
                ? { errorMessage: dxErrorText(connection, value.errorMessage) }
                : {}),
            } as T)
          : value;
      return Object.fromEntries(
        Object.entries(event).map(([key, value]) => [key, relabel(value)]),
      ) as AssistantMessageEvent;
    };
    const ownHeaders = (
      headers: ReadonlyArray<{ readonly name: string; readonly value: string }>,
    ) =>
      Object.fromEntries(
        headers
          .filter(({ name }) => !STRIPPED_HEADER_NAMES.has(name.toLowerCase()))
          .map(({ name, value }) => [name, value]),
      );
    const adapter = async (model: typeof entry, options: object) =>
      model.api === "bedrock-converse-stream"
        ? (
            await import("@earendil-works/pi-ai/api/bedrock-converse-stream")
          ).streamSimple(
            model as never,
            envelope.context as never,
            options as never,
          )
        : (
            await import("@earendil-works/pi-ai/api/google-generative-ai")
          ).streamSimple(
            model as never,
            envelope.context as never,
            options as never,
          );
    const coordinator = this;
    const events: AsyncIterable<AssistantMessageEvent> =
      dxRoutes !== undefined
        ? (async function* () {
            for (const [index, route] of dxRoutes.entries()) {
              const more = index < dxRoutes.length - 1;
              const key = await coordinator.#dxKeyFor(
                connection,
                route.upstreamId,
              );
              if (key === undefined) continue;
              const options = {
                ...envelope.options,
                maxRetries: 0,
                signal,
                headers: ownHeaders(route.headers),
                ...dxAdapterAuth(route, key),
              };
              const routeEvents = await adapter(
                {
                  ...entry,
                  id: route.upstreamModel,
                  provider: route.providerId ?? provider,
                  baseUrl: route.baseUrl,
                } as typeof entry,
                options,
              );
              // Hold events until the upstream answers: one that fails
              // before any output hands the call to the next upstream.
              const held: Array<AssistantMessageEvent> = [];
              let answered = false;
              for await (const event of routeEvents) {
                if (!answered && event.type === "start") {
                  held.push(event);
                  continue;
                }
                // The SDK's error text doesn't say reliably whether the
                // request itself was wrong, so any failure before output
                // moves; each upstream is tried at most once.
                if (
                  !answered &&
                  more &&
                  event.type === "error" &&
                  event.reason === "error"
                ) {
                  coordinator.#logDxFailover(
                    pin,
                    route.upstreamId,
                    classifyRunFailure({
                      message: event.error.errorMessage ?? "",
                    }).code,
                  );
                  break;
                }
                if (!answered) {
                  answered = true;
                  yield* held;
                }
                yield event;
              }
              if (answered) return;
            }
            throw new Error(DX_MODEL_UNAVAILABLE.message);
          })()
        : connection.kind === "deployment" &&
            !dx &&
            deploymentModelStubEnabled(this.env)
          ? // Previews and staging: the stub answers, never Workers AI.
            streamModelStub(
              minted,
              envelope.context as never,
              { ...envelope.options, maxRetries: 0, signal } as never,
            )
          : connection.kind === "deployment" &&
              (dxBinding || (!dx && workersAiEnabled(this.env))) &&
              this.env.AI !== undefined
            ? createDxCloudflareModelProvider(
                workersAi(this.env) ?? this.env.AI,
              ).streamSimple(
                minted,
                envelope.context as never,
                {
                  ...envelope.options,
                  maxRetries: 0,
                  signal,
                  headers: ownHeaders(connection.headers),
                  apiKey,
                } as never,
              )
            : await adapter(minted, {
                ...envelope.options,
                maxRetries: 0,
                signal,
                headers: ownHeaders(connection.headers),
                apiKey,
                bearerToken:
                  entry.api === "bedrock-converse-stream" ? apiKey : undefined,
              });
    const encoder = new TextEncoder();
    const record = (errorMessage?: string) =>
      this.#recordOutcome(
        connection,
        errorMessage === undefined
          ? undefined
          : classifyRunFailure({ message: errorMessage }),
      );
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const event of events) {
            if (event.type === "done") record();
            else if (event.type === "error" && event.reason === "error")
              record(event.error.errorMessage ?? "");
            controller.enqueue(
              encoder.encode(`${JSON.stringify(asDx(event))}\n`),
            );
          }
          controller.close();
        } catch (error) {
          record(error instanceof Error ? error.message : "Adapter failed.");
          controller.enqueue(
            encoder.encode(
              `${JSON.stringify({
                type: "error",
                reason: "aborted",
                error: {
                  role: "assistant",
                  content: [],
                  api: minted.api,
                  provider: entry.provider,
                  model: entry.id,
                  usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: {
                      input: 0,
                      output: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                      total: 0,
                    },
                  },
                  stopReason: "error",
                  errorMessage:
                    error instanceof Error ? error.message : "Adapter failed.",
                  timestamp: Date.now(),
                },
              })}\n`,
            ),
          );
          controller.close();
        }
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
    });
  }

  /**
   * One-shot, tool-free completion for background thread metadata (the
   * title). It resolves the owner's route like a new submission,
   * then reuses the pinned transports without storing a pin or usage
   * attribution and without `blockConcurrencyWhile`, so it never delays the
   * agent's own `/resolve`. A title runs at the model's lowest thinking
   * effort.
   */
  async #handleComplete(
    envelope: CompleteEnvelope,
    requestSignal: AbortSignal,
  ) {
    // Media analysis and plugins' own calls are each their own completion:
    // only the Thread's owner may ask, and nothing joins them.
    if (envelope.attachments !== undefined || envelope.plugin !== undefined) {
      const owner = await this.#db()
        .prepare("SELECT owner_user_id FROM threads WHERE id = ?")
        .bind(envelope.threadId)
        .first<string>("owner_user_id");
      if (owner !== envelope.ownerUserId)
        return jsonResponse({ code: "THREAD_OWNER_MISMATCH" }, 403);
      return this.#complete(envelope, requestSignal);
    }
    const joined = await this.#joinCompletion(envelope);
    if (joined !== undefined) return joined;
    // The row may not exist yet; once it does, only its owner may title it.
    const owner = await this.#db()
      .prepare("SELECT owner_user_id FROM threads WHERE id = ?")
      .bind(envelope.threadId)
      .first<string>("owner_user_id");
    if (owner !== null && owner !== envelope.ownerUserId)
      return jsonResponse({ code: "THREAD_OWNER_MISMATCH" }, 403);
    const rejoined = await this.#joinCompletion(envelope);
    if (rejoined !== undefined) return rejoined;
    const result = this.#complete(envelope, requestSignal).then(
      async (response) => ({
        status: response.status,
        body: await response
          .json()
          .catch(() => ({ code: "COMPLETION_FAILED" })),
      }),
    );
    this.#completing.set(envelope.threadId, {
      request: completionRequest(envelope),
      result,
    });
    try {
      const { status, body } = await result;
      return jsonResponse(body, status);
    } finally {
      this.#completing.delete(envelope.threadId);
    }
  }

  async #joinCompletion(envelope: CompleteEnvelope) {
    const inFlight = this.#completing.get(envelope.threadId);
    if (inFlight === undefined) return undefined;
    if (inFlight.request !== completionRequest(envelope))
      return jsonResponse({ code: "COMPLETION_IN_FLIGHT" }, 409);
    const { status, body } = await inFlight.result;
    return jsonResponse(body, status);
  }

  async #complete(envelope: CompleteEnvelope, requestSignal: AbortSignal) {
    const started = performance.now();
    const attachments = envelope.attachments ?? [];
    const timeoutMs =
      envelope.plugin !== undefined
        ? COMPLETE_PLUGIN_TIMEOUT_MS
        : attachments.length === 0
          ? COMPLETE_TIMEOUT_MS
          : COMPLETE_ATTACHMENTS_TIMEOUT_MS;
    const signal = AbortSignal.any([
      requestSignal,
      AbortSignal.timeout(timeoutMs),
    ]);
    const route = await resolveRouteSubmission(
      this.env,
      {
        threadId: envelope.threadId,
        ownerUserId: envelope.ownerUserId,
        selection: envelope.selection,
      },
      `complete:${crypto.randomUUID()}`,
    );
    this.#validateEndpoint(route.connection);
    // A title, media analysis, or plugin call on a dx model is charged like
    // a turn, so it starts only while the owner's balance is above the floor.
    const hold = await this.#refuseUnpaidDxModel(route, true);
    try {
      const pinnedPrice = pinnedRoutePrice(route);
      const credential = await loadConnectionCredential(
        this.#db(),
        route.connection,
      );
      if (
        route.connection.credentialId !== undefined &&
        credential === undefined
      )
        throw new Error("CREDENTIAL_UNAVAILABLE");
      const pin: PinnedSubmission = { ...route, credential };
      const canonical = `${route.model.provider}/${route.model.id}`;
      // The Claude plan is used only through the Claude Code CLI, so a Claude
      // Code Thread's title waits for its first run (see claude-code/registration.ts).
      if (route.model.api === CLAUDE_CODE_API)
        return jsonResponse({ code: CLAUDE_CODE_TITLE_DEFERRED }, 409);
      // A title asks the model's lowest effort; "off" sends none, which each
      // adapter turns into its provider's own no-thinking setting (GLM 4.7
      // Flash ignores low effort and timed out on most titles). Media analysis
      // runs at low; a plugin may ask for another, and `none` sends none.
      const asked =
        envelope.reasoning ??
        (envelope.plugin === undefined && attachments.length === 0
          ? lowestReasoning(route.model)
          : "low");
      const reasoning = asked === "none" ? undefined : asked;
      // pi's API adapters read the prompt only from the transcript's leading
      // system message; a raw `systemPrompt` field is ignored.
      const pdf = attachments.some(
        ({ mimeType }) => mimeType === "application/pdf",
      );
      if (attachments.length > 0 && !route.model.input.includes("image"))
        return jsonResponse({ code: "MODEL_CANNOT_READ_MEDIA" }, 422);
      if (pdf && route.model.api !== "anthropic-messages")
        return jsonResponse({ code: "MODEL_CANNOT_READ_PDF" }, 422);
      const context = normalizeContext({
        systemPrompt: envelope.systemPrompt,
        messages: [
          {
            role: "user",
            content:
              attachments.length === 0
                ? envelope.message
                : [
                    ...attachments.map(({ data, mimeType }) => ({
                      type: "image" as const,
                      data,
                      mimeType,
                    })),
                    { type: "text" as const, text: envelope.message },
                  ],
            timestamp: Date.now(),
          },
        ],
      });
      let final: AssistantMessageEvent | undefined;
      // The adapter sees a failed proxy answer only as an SDK error; keep the
      // coordinator's classification for this route's own answer.
      let rejected:
        | { failure: RunFailure; upstreamStatus?: number }
        | undefined;
      if (
        IN_DO_APIS.has(route.model.api) ||
        route.model.api === "cloudflare-ai-binding" ||
        (route.connection.kind === "deployment" &&
          !isDxConnection(route.connection))
      ) {
        const response = await this.#streamWithPin(
          pin,
          {
            threadId: pin.threadId,
            submissionId: pin.submissionId,
            canonical,
            context,
            options: { maxTokens: envelope.maxTokens, reasoning },
          },
          signal,
        );
        if (!response.ok) return response;
        final = await finalStreamEvent(response);
      } else {
        const loadAdapter = PROXY_STREAM[route.model.api];
        if (loadAdapter === undefined)
          return jsonResponse({ code: "UNSUPPORTED_WIRE_API" }, 400);
        const adapter = await loadAdapter();
        const proxyFetch: typeof fetch = async (input, init) => {
          const request = new Request(input, init);
          const response = await this.#proxyWithPin(
            pin,
            {
              threadId: pin.threadId,
              submissionId: pin.submissionId,
              canonical,
              request: {
                url: request.url,
                method: request.method,
                headers: Object.fromEntries(request.headers.entries()),
              },
            },
            request,
            signal,
            performance.now(),
          );
          if (!response.ok) {
            const body = await response
              .clone()
              .json<{
                code?: string;
                class?: RunFailureClass;
                upstreamStatus?: number;
                message?: string;
              }>()
              .catch(() => undefined);
            if (
              body?.code !== undefined &&
              body.class !== undefined &&
              body.message !== undefined
            )
              rejected = {
                failure: runFailure(body.class, body.code, body.message),
                ...(body.upstreamStatus === undefined
                  ? {}
                  : { upstreamStatus: body.upstreamStatus }),
              };
          }
          return response;
        };
        for await (const event of adapter.streamSimple(route.model, context, {
          maxTokens: envelope.maxTokens,
          reasoning,
          maxRetries: 0,
          timeoutMs,
          apiKey: "dx-placeholder",
          signal,
          fetch: proxyFetch,
          ...(pdf ? { onPayload: anthropicDocuments } : {}),
        })) {
          if (event.type === "done" || event.type === "error") final = event;
        }
      }
      if (final?.type !== "done") {
        settingsPersistenceLogger.warn("One-shot completion failed.", {
          event: "model_one_shot_failed",
          threadId: pin.threadId,
          connectionId: pin.connection.id,
          model: canonical,
          error: final?.type === "error" ? final.error.errorMessage : undefined,
        });
        // An in-DO adapter reports its provider's failure as an error event.
        const adapterFailure =
          final?.type === "error"
            ? classifyRunFailure({ message: final.error.errorMessage ?? "" })
            : undefined;
        if (rejected !== undefined)
          return failureResponse(rejected.failure, rejected.upstreamStatus);
        return adapterFailure !== undefined &&
          adapterFailure.class !== "internal"
          ? failureResponse(adapterFailure, adapterFailure.status)
          : jsonResponse({ code: "COMPLETION_FAILED" }, 502);
      }
      const durationMs = Math.round(performance.now() - started);
      settingsPersistenceLogger.info("One-shot completion finished.", {
        event: "model_one_shot_completed",
        threadId: pin.threadId,
        connectionId: pin.connection.id,
        model: canonical,
        inputTokens: final.message.usage.input,
        outputTokens: final.message.usage.output,
        durationMs,
        ...(envelope.plugin === undefined
          ? {}
          : { pluginId: envelope.plugin.id, plugin: envelope.plugin.name }),
      });
      // A title or media analysis is dx's own; a plugin's call is the
      // owner's, so it counts in the Thread's usage and cost like a turn.
      if (envelope.plugin !== undefined)
        await recordPluginModelUsage(this.env as Bindings, {
          threadId: pin.threadId,
          pluginName: envelope.plugin.name,
          connectionId: pin.connection.id,
          providerId: route.model.provider,
          modelId: route.model.id,
          observedProviderName: pin.connection.name,
          usage: final.message.usage,
          durationMs,
          pinnedPrice,
        }).catch((error: unknown) => {
          settingsPersistenceLogger.warn(
            "Plugin model usage was not recorded.",
            {
              event: "plugin_model_usage_record_failed",
              threadId: pin.threadId,
              pluginId: envelope.plugin?.id,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        });
      // dx's own title and media calls on a dx model are metered too.
      if (envelope.plugin === undefined && isDxConnection(pin.connection))
        await recordDxCompletionUsage(this.env as Bindings, {
          threadId: pin.threadId,
          ownerUserId: envelope.ownerUserId,
          connectionId: pin.connection.id,
          modelId: route.model.id,
          kind: attachments.length === 0 ? "title" : "media",
          usage: final.message.usage,
          durationMs,
          pinnedPrice,
        }).catch((error: unknown) => {
          settingsPersistenceLogger.warn(
            "dx completion usage was not recorded.",
            {
              event: "dx_completion_usage_record_failed",
              threadId: pin.threadId,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        });
      return jsonResponse(
        {
          text: final.message.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join(""),
        },
        200,
      );
    } finally {
      this.#releaseHold(hold);
    }
  }

  async #claudeCodeToken(pin: PinnedSubmission) {
    if (pin.connection.providerId !== CLAUDE_CODE_PROVIDER_ID)
      throw new Error("SUBMISSION_MODEL_MISMATCH");
    const keyring = await this.#loadKeyring();
    const token = await decryptConnectionCredential(
      keyring,
      pin.credential,
    ).catch(() => undefined);
    if (token === undefined) throw new Error("CREDENTIAL_UNAVAILABLE");
    return token;
  }

  /**
   * The Claude Code CLI in the Thread workspace needs the plan's OAuth token
   * itself; it is returned only for the pinned Claude Code route.
   */
  async #handleClaudeCodeCredential(envelope: ModelEnvelope) {
    const { pin, live } = await this.#resolve(
      envelope.threadId,
      envelope.submissionId,
      envelope.canonical,
    );
    // A plan token leaves this object only for a live Thread.
    await live;
    const token = await this.#claudeCodeToken(pin);
    const plan = claudePlanAccess(
      await loadClaudePlan(this.#db(), pin.connection.id),
      pin.model.id,
    );
    // The plan's model list, read again twice a day by whichever run asks
    // first, so a model Anthropic ships appears in every picker.
    if (discoveredStale(CLAUDE_CODE_PROVIDER_ID, CLAUDE_CODE_MODELS_MAX_AGE_MS))
      this.ctx.waitUntil(
        listClaudeCodeModels(token).then((listed) =>
          listed.check === "valid"
            ? recordDiscoveredModels(
                this.#db(),
                CLAUDE_CODE_PROVIDER_ID,
                listed.models,
              )
            : undefined,
        ),
      );
    return jsonResponse({ token, plan }, 200);
  }

  /**
   * Records the plan limits a Claude Code run reported, and answers with the
   * plan's current extra usage choice, which the owner may change mid-run.
   */
  async #handleClaudeCodeUsage(
    envelope: ModelEnvelope & {
      readonly reading?: unknown;
      readonly observedAt?: unknown;
    },
  ) {
    const reading = Option.getOrUndefined(
      Schema.decodeUnknownOption(ClaudePlanReading)(envelope.reading),
    );
    const observedAt = envelope.observedAt;
    if (
      reading === undefined ||
      typeof observedAt !== "number" ||
      !Number.isInteger(observedAt) ||
      observedAt < 0
    )
      return jsonResponse({ code: "INVALID_REQUEST" }, 400);
    const { pin, live } = await this.#resolve(
      envelope.threadId,
      envelope.submissionId,
      envelope.canonical,
    );
    await live;
    if (pin.connection.providerId !== CLAUDE_CODE_PROVIDER_ID)
      throw new Error("SUBMISSION_MODEL_MISMATCH");
    const state = await recordClaudePlanReading(
      this.#db(),
      pin.connection.id,
      reading,
      observedAt,
    );
    return jsonResponse({ plan: claudePlanAccess(state, pin.model.id) }, 200);
  }

  async #handleCheck(envelope: CheckEnvelope) {
    const connection = await loadConnectionForTarget(
      this.#db(),
      envelope.target as StoredModelConnection["target"],
      envelope.connectionId,
    );
    if (connection === undefined) {
      return jsonResponse({ code: "CONNECTION_NOT_FOUND" }, 404);
    }
    this.#validateEndpoint(connection);
    const keyring = await this.#loadKeyring();
    let health: { state: string; code: string };
    if (connection.kind === "subscription") {
      const runtime = await this.#loadCopilotRuntime();
      const row = await runtime.repository.find(
        envelope.target.id,
        connection.id,
      );
      if (row === undefined || row.status !== "connected") {
        health = { state: "unhealthy", code: "REAUTHORIZATION_REQUIRED" };
      } else {
        await runtime.service
          .refresh(envelope.target.id, connection.id)
          .catch(() => undefined);
        const current = await runtime.repository.find(
          envelope.target.id,
          connection.id,
        );
        health =
          current !== undefined &&
          current.status === "connected" &&
          current.modelIds.length > 0
            ? { state: "healthy", code: "CONNECTED" }
            : { state: "unhealthy", code: "NO_ACTIVE_MODELS" };
      }
    } else if (connection.kind === "deployment") {
      health = !builtInDeploymentModelEnabled(this.env)
        ? { state: "unhealthy", code: "BINDING_MISSING" }
        : { state: "healthy", code: "BINDING_CONFIGURED" };
    } else {
      const apiKey = await connectionApiKey(this.#db(), keyring, connection);
      if (apiKey === undefined) {
        health = { state: "unhealthy", code: "CREDENTIAL_UNAVAILABLE" };
      } else if (planTokenElsewhere(connection, apiKey)) {
        health = { state: "unhealthy", code: PLAN_TOKEN_ELSEWHERE.code };
      } else if (connection.providerId === CLAUDE_CODE_PROVIDER_ID) {
        // Only the Claude Code binary sends a plan token to Anthropic, and
        // its runs report the plan's limits. The check reads nothing and
        // keeps the stored health.
        return jsonResponse(
          {
            health: {
              state: connection.health.state,
              code: connection.health.code,
            },
          },
          200,
        );
      } else if (connection.providerId === "amazon-bedrock") {
        const region = connection.fields.region;
        const entry = bedrockProbeModel(
          catalogProviderModels("amazon-bedrock"),
        );
        health =
          region === undefined
            ? { state: "unhealthy", code: "FIELD_REGION_REQUIRED" }
            : entry === undefined
              ? { state: "unhealthy", code: "ENDPOINT_UNRESOLVED" }
              : await probeBedrock(
                  {
                    ...entry,
                    baseUrl: providerBaseUrl(
                      "amazon-bedrock",
                      entry.baseUrl,
                      connection.fields,
                      connection.baseUrl,
                    ),
                  },
                  apiKey,
                );
      } else {
        const canonical =
          connection.kind === "custom"
            ? connection.models[0]?.canonical
            : `${connection.providerId}/${catalogProviderModels(connection.providerId)[0]?.id}`;
        const model =
          canonical === undefined
            ? undefined
            : connectionModel(connection, canonical);
        const request =
          model === undefined
            ? undefined
            : keyCheckRequest(
                {
                  providerId: connection.providerId,
                  api: model.api,
                  baseUrl: model.baseUrl,
                },
                apiKey,
                connection.headers,
              );
        health =
          request === undefined
            ? { state: "unhealthy", code: "ENDPOINT_UNRESOLVED" }
            : await this.#probeJsonGet(request.url, { ...request.headers });
      }
    }
    await updateConnectionHealth(this.#db(), connection, health);
    return jsonResponse({ health }, 200);
  }

  /**
   * The models a Custom URL's endpoint lists, with the limits and prices
   * its list reports, read with its stored key or the key being added. The
   * endpoint policy, public DNS, and no redirects apply as in an access
   * check; the answer never carries the key.
   */
  async #handleListModels(envelope: ListModelsEnvelope) {
    let endpoint: { providerId: string; api: string; baseUrl: string };
    let apiKey: string | undefined;
    let headers: ReadonlyArray<{ name: string; value: string }> = [];
    if (envelope.connectionId !== undefined) {
      const connection = await loadConnectionForTarget(
        this.#db(),
        envelope.target as StoredModelConnection["target"],
        envelope.connectionId,
      );
      if (
        connection?.kind !== "custom" ||
        connection.baseUrl === undefined ||
        connection.format === undefined
      )
        return jsonResponse({ code: "CONNECTION_NOT_FOUND" }, 404);
      try {
        this.#validateEndpoint(connection);
      } catch {
        return jsonResponse({ code: "ENDPOINT_NOT_ALLOWED" }, 400);
      }
      apiKey = await connectionApiKey(
        this.#db(),
        await this.#loadKeyring(),
        connection,
      );
      if (apiKey === undefined)
        return jsonResponse({ code: "CREDENTIAL_UNAVAILABLE" }, 409);
      endpoint = {
        providerId: connection.providerId,
        api: connection.format,
        baseUrl: normalizeCustomModelBaseUrl(
          connection.format,
          connection.baseUrl,
        ),
      };
      headers = connection.headers;
    } else if (envelope.draft !== undefined) {
      const allowed = validateAllowedModelEndpoint(
        envelope.draft.baseUrl,
        this.env.DX_MODEL_ENDPOINT_ALLOWLIST,
      );
      if ("error" in allowed)
        return jsonResponse({ code: "ENDPOINT_NOT_ALLOWED" }, 400);
      apiKey = envelope.draft.apiKey;
      endpoint = {
        providerId: "dx-custom",
        api: envelope.draft.format,
        baseUrl: normalizeCustomModelBaseUrl(
          envelope.draft.format,
          envelope.draft.baseUrl,
        ),
      };
    } else {
      return jsonResponse({ code: "CONNECTION_NOT_FOUND" }, 404);
    }
    const request = modelListRequest(endpoint, apiKey, headers);
    if (request === undefined)
      return jsonResponse({ code: "MODEL_LIST_UNREADABLE" }, 502);
    const response = await upstreamFetchCall(request.url, {
      method: "GET",
      headers: { ...request.headers },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    }).catch((error: unknown) =>
      error instanceof Error && error.message === "ENDPOINT_NOT_ALLOWED"
        ? ("ENDPOINT_NOT_ALLOWED" as const)
        : undefined,
    );
    if (!(response instanceof Response) || !response.ok) {
      if (response instanceof Response)
        void response.body?.cancel().catch(() => undefined);
      return jsonResponse({ code: probeHealth(response).code }, 502);
    }
    const models = parseDiscoveredModels(
      await response.json().catch(() => undefined),
    );
    return models === undefined
      ? jsonResponse({ code: "MODEL_LIST_UNREADABLE" }, 502)
      : jsonResponse({ models }, 200);
  }

  async #probeJsonGet(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ state: string; code: string }> {
    const response = await upstreamFetchCall(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    }).catch((error: unknown) =>
      error instanceof Error && error.message === "ENDPOINT_NOT_ALLOWED"
        ? ("ENDPOINT_NOT_ALLOWED" as const)
        : undefined,
    );
    if (response instanceof Response)
      void response.body?.cancel().catch(() => undefined);
    return probeHealth(response);
  }

  fetch(request: Request): Promise<Response> {
    return traceInvocation("ByokCredentialCoordinator.fetch", request, () =>
      this.#fetch(request),
    );
  }

  async #fetch(request: Request): Promise<Response> {
    // A new Thread wakes this object early; see initial-objects.ts.
    if (request.method === "GET" && new URL(request.url).pathname === WARM_PATH)
      return warmResponse();
    if (request.method !== "POST") {
      return jsonResponse({ code: "NOT_FOUND" }, 404);
    }
    const pathname = new URL(request.url).pathname;
    // Resolving and serving a model reads the runtime catalog.
    await loadLiveCatalog(this.env.DB);
    const envelope =
      pathname === "/proxy"
        ? decodeProxyEnvelope(request.headers.get(PROXY_ENVELOPE_HEADER))
        : ((await request
            .text()
            .then((text) => JSON.parse(text))
            .catch(() => undefined)) as
            | StreamEnvelope
            | CheckEnvelope
            | ResolveEnvelope
            | ModelEnvelope
            | undefined);
    if (envelope === undefined) {
      return jsonResponse({ code: "INVALID_REQUEST" }, 400);
    }
    try {
      switch (pathname) {
        case "/usage-route": {
          const { threadId, submissionId } = envelope as ResolveEnvelope;
          if (!threadId || !submissionId)
            return jsonResponse({ code: "INVALID_REQUEST" }, 400);
          const attribution = await readSubmissionUsageAttribution(
            this.ctx.storage,
            threadId,
            submissionId,
          );
          return attribution === undefined
            ? jsonResponse({ code: "NOT_FOUND" }, 404)
            : jsonResponse(attribution, 200);
        }
        case "/resolve": {
          const route = await this.#prepare(envelope as ResolveEnvelope).catch(
            (error: unknown) => {
              // The Thread was archived before its run started (#1849): an
              // account failure with the text the Thread's error card shows,
              // never retried.
              if (error instanceof Error && error.message === "THREAD_ARCHIVED")
                return undefined;
              throw error;
            },
          );
          if (route === undefined) {
            settingsPersistenceLogger.warn("BYOK invocation failed.", {
              event: "byok_invocation_failed",
              code: "THREAD_ARCHIVED",
            });
            return failureResponse({
              class: "account",
              code: "THREAD_ARCHIVED",
              message: LIVENESS_FAILURE_MESSAGES.THREAD_ARCHIVED,
              retryable: false,
            });
          }
          return jsonResponse(
            {
              model: `${route.model.provider}/${route.model.id}`,
              thinking: route.thinking,
            },
            200,
          );
        }
        case "/model": {
          const { threadId, submissionId, canonical } =
            envelope as ModelEnvelope;
          if (!submissionId) throw new Error("SUBMISSION_ROUTE_UNAVAILABLE");
          const pin = await this.#readPin(submissionId);
          if (pin?.threadId !== threadId || pin.submissionId !== submissionId)
            throw new Error("SUBMISSION_ROUTE_UNAVAILABLE");
          if (`${pin.model.provider}/${pin.model.id}` !== canonical)
            throw new Error("SUBMISSION_MODEL_MISMATCH");
          return jsonResponse(withEffectiveContextWindow(pin.model), 200);
        }
        case "/proxy":
          return await this.#handleProxy(
            envelope as ProxyEnvelope,
            request,
            request.signal,
          );
        case "/stream":
          return await this.#handleStream(
            envelope as StreamEnvelope,
            request.signal,
          );
        case "/check":
          return await this.#handleCheck(envelope as CheckEnvelope);
        case "/list-models":
          return await this.#handleListModels(envelope as ListModelsEnvelope);
        case "/claude-code-credential":
          return await this.#handleClaudeCodeCredential(
            envelope as ModelEnvelope,
          );
        case "/claude-code-usage":
          return await this.#handleClaudeCodeUsage(
            envelope as ModelEnvelope & {
              readonly reading?: unknown;
              readonly observedAt?: unknown;
            },
          );
        case "/complete":
          return isCompleteEnvelope(envelope)
            ? await this.#handleComplete(envelope, request.signal)
            : jsonResponse({ code: "INVALID_REQUEST" }, 400);
        default:
          return jsonResponse({ code: "NOT_FOUND" }, 404);
      }
    } catch (error) {
      if (error instanceof ClaudePlanLimitReached)
        return jsonResponse(
          { code: "CLAUDE_PLAN_LIMIT", message: error.message },
          400,
        );
      // The Thread's plan is disabled or gone; it takes no other. The
      // Thread's error card shows the text with a Model Routing button.
      if (error instanceof ClaudePlanUnavailable)
        return failureResponse({
          class: "account",
          code: error.code,
          message: error.message,
          retryable: false,
        });
      if (error instanceof CoordinatorFailure) {
        settingsPersistenceLogger.warn("BYOK invocation failed.", {
          event: "byok_invocation_failed",
          code: error.failure.code,
          class: error.failure.class,
        });
        return failureResponse(error.failure);
      }
      const detail = error instanceof Error ? error.message : "";
      const permanent =
        PERMANENT_FAILURE_CODES.has(detail) ||
        detail.startsWith("MODEL_NOT_SERVED:");
      const code = permanent ? detail : "MODEL_ROUTING_UNAVAILABLE";
      settingsPersistenceLogger.warn("BYOK invocation failed.", {
        event: "byok_invocation_failed",
        code,
      });
      // Deterministic failures (unknown thread, unserved model, redirect or
      // origin refusal) are 400 so the transport does not retry them —
      // everything else stays 502 and participates in Flue's retry loop.
      return jsonResponse(
        {
          code,
          ...(code === "CONNECTION_REMOVED" || code === "THREAD_ARCHIVED"
            ? { error: { code, message: LIVENESS_FAILURE_MESSAGES[code] } }
            : {}),
        },
        permanent ? 400 : 502,
      );
    }
  }
}

class ClaudePlanLimitReached extends Error {}

/** Why a Thread's request was refused after it was admitted. */
const LIVENESS_FAILURE_MESSAGES = {
  CONNECTION_REMOVED:
    "The model connection was deleted or is no longer accessible.",
  THREAD_ARCHIVED: "This Thread is archived. Restore it to continue.",
} as const;

const PERMANENT_FAILURE_CODES = new Set([
  "ENDPOINT_NOT_ALLOWED",
  "WORKSPACE_MEMBERSHIP_INVALID",
  "SUBMISSION_REQUIRED",
  "SUBMISSION_ROUTE_UNAVAILABLE",
  "SUBMISSION_MODEL_MISMATCH",
  "CONNECTION_REMOVED",
  "THREAD_ARCHIVED",
  "THREAD_ROUTE_NOT_FOUND",
  "MODEL_NOT_SERVED",
  "ENDPOINT_REDIRECT",
  "ORIGIN_MISMATCH",
]);
