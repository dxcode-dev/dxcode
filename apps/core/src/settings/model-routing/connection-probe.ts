import type { Api, Model } from "@earendil-works/pi-ai";

/**
 * How dx tests a model provider's key and reads the models it serves. One
 * set of rules for a person's connection (Settings → Model Providers) and an
 * installation's upstream, so a provider that checks out in one checks out
 * in the other. Callers do the fetch through their own guarded transport.
 */

export interface ProbeEndpoint {
  /** The Settings provider id, or any other id for a compatible service. */
  readonly providerId: string;
  /** The pi-ai wire API the endpoint speaks. */
  readonly api: string;
  readonly baseUrl: string;
}

export interface ProbeHealth {
  readonly state: "healthy" | "unhealthy";
  readonly code: string;
  /** The provider's own reason, with account names and key ids removed. */
  readonly detail?: string;
}

/** A provider error's text an admin may read: no ARNs, key ids, or tokens. */
const safeDetail = (message: string) =>
  message
    .replace(/arn:aws[^\s"']*/g, "<arn>")
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{12,}\b/g, "<key id>")
    .replace(/\b\d{12}\b/g, "<account>")
    .slice(0, 200);

/** Headers a connection's own headers may not set: dx owns auth and framing. */
const RESERVED_HEADER_NAMES = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "host",
  "content-length",
  "connection",
]);

const customHeaders = (
  headers: ReadonlyArray<{ readonly name: string; readonly value: string }>,
) =>
  Object.fromEntries(
    headers
      .filter(({ name }) => !RESERVED_HEADER_NAMES.has(name.toLowerCase()))
      .map(({ name, value }) => [name, value]),
  );

const trimmed = (url: string) => url.replace(/\/+$/, "");

/** `/v1/models` under a root the SDK adds its own `/v1` to. */
const versioned = (base: string) =>
  base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;

/**
 * The GET that lists an endpoint's models with `apiKey`. Undefined for
 * Bedrock, whose runtime endpoint lists nothing: its check is a one-token
 * call (`probeBedrock`).
 */
export const modelListRequest = (
  endpoint: ProbeEndpoint,
  apiKey: string,
  headers: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
  }> = [],
):
  | {
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
    }
  | undefined => {
  const base = trimmed(endpoint.baseUrl);
  const own = customHeaders(headers);
  switch (endpoint.api) {
    case "bedrock-converse-stream":
      return undefined;
    case "google-generative-ai":
      return {
        url: `${base}/models?pageSize=1000`,
        headers: { ...own, "x-goog-api-key": apiKey },
      };
    case "anthropic-messages":
      return {
        url: versioned(base),
        headers: {
          ...own,
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
      };
    case "azure-openai-responses":
      return {
        url: `${base}/models?api-version=v1`,
        headers: { ...own, "api-key": apiKey },
      };
    case "mistral-conversations":
      return {
        url: versioned(base),
        headers: { ...own, authorization: `Bearer ${apiKey}` },
      };
    default:
      return {
        url: `${base}/models`,
        headers: { ...own, authorization: `Bearer ${apiKey}` },
      };
  }
};

/**
 * The GET that tests a key. Usually the model list; OpenRouter lists its
 * models to anyone, so its check reads the key's own record instead.
 */
export const keyCheckRequest = (
  endpoint: ProbeEndpoint,
  apiKey: string,
  headers: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
  }> = [],
) => {
  const request = modelListRequest(endpoint, apiKey, headers);
  if (request === undefined || endpoint.providerId !== "openrouter")
    return request;
  return {
    url: `${new URL(endpoint.baseUrl).origin}/api/v1/key`,
    headers: { ...customHeaders(headers), authorization: `Bearer ${apiKey}` },
  };
};

/** At most this many model ids are read from a list. */
const MODEL_LIST_MAX = 1_000;

/**
 * The model ids in a list response: `{ data: [{ id }] }` (OpenAI, Anthropic
 * and most compatible services) or Gemini's `{ models: [{ name }] }`.
 * Undefined when the body is neither.
 */
export const parseModelList = (
  body: unknown,
): ReadonlyArray<string> | undefined => {
  const value = body as
    | {
        readonly data?: ReadonlyArray<{ readonly id?: unknown }>;
        readonly models?: ReadonlyArray<{ readonly name?: unknown }>;
      }
    | undefined;
  const ids = Array.isArray(value?.data)
    ? value.data.map(({ id }) => id)
    : Array.isArray(value?.models)
      ? value.models.map(({ name }) =>
          typeof name === "string" ? name.replace(/^models\//, "") : name,
        )
      : undefined;
  if (ids === undefined) return undefined;
  return [
    ...new Set(
      ids.flatMap((id) =>
        typeof id === "string" && id.length > 0 && id.length <= 256 ? [id] : [],
      ),
    ),
  ]
    .slice(0, MODEL_LIST_MAX)
    .toSorted();
};

/** What a probe's answer says about the key. */
export const probeHealth = (
  response: Response | "ENDPOINT_NOT_ALLOWED" | undefined,
): ProbeHealth => {
  if (response === undefined)
    return { state: "unhealthy", code: "NETWORK_ERROR" };
  if (response === "ENDPOINT_NOT_ALLOWED")
    return { state: "unhealthy", code: response };
  if (response.status === 401 || response.status === 403)
    return { state: "unhealthy", code: "AUTH_REJECTED" };
  if (response.status >= 300 && response.status < 400)
    return { state: "unhealthy", code: "ENDPOINT_REDIRECT" };
  return response.ok
    ? { state: "healthy", code: "CONNECTED" }
    : { state: "unhealthy", code: `HTTP_${response.status}` };
};

/**
 * A Bedrock key's check: a one-token Converse call to `model`, since the
 * runtime endpoint has no list to read.
 */
export const probeBedrock = async (
  model: Model<Api>,
  apiKey: string,
  headers: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
  }> = [],
  /** An IAM access key ID: `apiKey` is then its secret, and the call is signed. */
  accessKeyId?: string,
): Promise<ProbeHealth> => {
  try {
    const { streamSimple } = await import(
      "@earendil-works/pi-ai/api/bedrock-converse-stream"
    );
    const events = streamSimple(
      model as never,
      {
        systemPrompt: undefined,
        messages: [{ role: "user", content: "ping", timestamp: 0 }],
        tools: [],
      } as never,
      {
        ...(accessKeyId === undefined
          ? { apiKey, bearerToken: apiKey }
          : {
              env: {
                AWS_ACCESS_KEY_ID: accessKeyId,
                AWS_SECRET_ACCESS_KEY: apiKey,
              },
            }),
        maxTokens: 1,
        headers: customHeaders(headers),
      } as never,
    );
    for await (const event of events) {
      if (event.type === "done") return { state: "healthy", code: "CONNECTED" };
      if (event.type === "error")
        return {
          state: "unhealthy",
          // AWS knew the key but its policy denies the model: the key is
          // fine, its permissions aren't.
          // A malformed Bedrock API key is also "AccessDenied", but the key
          // is what's wrong.
          code:
            /AccessDenied|not authorized/i.test(
              event.error.errorMessage ?? "",
            ) && !/Invalid API Key/i.test(event.error.errorMessage ?? "")
              ? "MODEL_ACCESS_DENIED"
              : "AUTH_REJECTED",
          detail: safeDetail(event.error.errorMessage ?? ""),
        };
    }
    return { state: "unhealthy", code: "ENDPOINT_UNRESOLVED" };
  } catch (error) {
    return {
      state: "unhealthy",
      code: "NETWORK_ERROR",
      detail: safeDetail(
        error instanceof Error ? error.message : String(error),
      ),
    };
  }
};

/** A Bedrock model a check can call in any commercial region. */
export const bedrockProbeModel = (
  models: ReadonlyArray<Model<Api>>,
): Model<Api> | undefined =>
  models.find(
    ({ id }) =>
      !id.startsWith("eu.") && !id.startsWith("au.") && !id.startsWith("jp."),
  );

/** A model an endpoint lists, with what its list says about it. */
export interface DiscoveredModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  /** USD per 1M tokens. */
  readonly price?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
}

const tokenCount = (value: unknown): number | undefined =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= 100_000_000
    ? value
    : undefined;

/** OpenRouter's USD price per token (a decimal string) as USD per 1M. */
const perMillion = (value: unknown): number | undefined => {
  const perToken =
    typeof value === "string" || typeof value === "number"
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(perToken) || perToken < 0) return undefined;
  const price = Math.round(perToken * 1_000_000 * 1_000_000) / 1_000_000;
  return price <= 1_000_000 ? price : undefined;
};

/**
 * The models a list response names, with any limits and prices it reports:
 * OpenAI-style `{ data: [{ id }] }` with OpenRouter's `context_length`,
 * `top_provider.max_completion_tokens` and per-token `pricing`, vLLM's
 * `max_model_len`, Anthropic's `display_name`, or Gemini's
 * `{ models: [{ name, inputTokenLimit, outputTokenLimit }] }`. Undefined
 * when the body is none of these.
 */
export const parseDiscoveredModels = (
  body: unknown,
): ReadonlyArray<DiscoveredModel> | undefined => {
  const value = body as
    | {
        readonly data?: ReadonlyArray<Record<string, unknown>>;
        readonly models?: ReadonlyArray<Record<string, unknown>>;
      }
    | undefined;
  const entries = Array.isArray(value?.data)
    ? value.data
    : Array.isArray(value?.models)
      ? value.models
      : undefined;
  if (entries === undefined) return undefined;
  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const rawId = entry.id ?? entry.name;
    const id =
      typeof rawId === "string" ? rawId.replace(/^models\//, "") : undefined;
    if (id === undefined || id.length === 0 || id.length > 256 || seen.has(id))
      continue;
    seen.add(id);
    const top = (entry.top_provider ?? {}) as Record<string, unknown>;
    const pricing = (entry.pricing ?? {}) as Record<string, unknown>;
    const name = [entry.display_name, entry.displayName, entry.name].find(
      (candidate): candidate is string =>
        typeof candidate === "string" &&
        candidate !== "" &&
        candidate !== rawId &&
        candidate.length <= 200,
    );
    const contextWindow =
      tokenCount(entry.context_length) ??
      tokenCount(top.context_length) ??
      tokenCount(entry.max_model_len) ??
      tokenCount(entry.inputTokenLimit);
    const maxTokens =
      tokenCount(top.max_completion_tokens) ??
      tokenCount(entry.max_completion_tokens) ??
      tokenCount(entry.outputTokenLimit);
    const input = perMillion(pricing.prompt);
    const output = perMillion(pricing.completion);
    const cacheRead = perMillion(pricing.input_cache_read);
    const cacheWrite = perMillion(pricing.input_cache_write);
    models.push({
      id,
      ...(name === undefined ? {} : { name }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(input === undefined || output === undefined
        ? {}
        : {
            price: {
              input,
              output,
              ...(cacheRead === undefined ? {} : { cacheRead }),
              ...(cacheWrite === undefined ? {} : { cacheWrite }),
            },
          }),
    });
    if (models.length >= MODEL_LIST_MAX) break;
  }
  return models.toSorted((a, b) => a.id.localeCompare(b.id));
};
