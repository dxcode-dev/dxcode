import { randomUUID } from "node:crypto";
import type {
  ConnectionData,
  CreateConnectionRequestSchema,
  PutModeRequestSchema,
  SettingsFieldError,
  UpdateConnectionRequestSchema,
} from "@dx/api";
import {
  CLAUDE_CODE_PROVIDER_ID,
  CUSTOM_MODEL_PROVIDER,
  connectionDisplayName,
  customModelBaseUrlForFormatChange,
  EnvironmentVariableId,
  EnvironmentVariablePlaintext,
  isClaudeCodeModel,
  MAX_CONNECTION_HEADERS,
  MAX_CONNECTION_MODELS,
  MAX_MODEL_CONNECTIONS_PER_SCOPE,
  MODE_IDS,
  ModeConfig,
  type ModeId,
  ModelConnectionId,
  ModelConnectionTarget,
  ModelCredentialId,
  ModelId,
  ModelRoutingRepository,
  ModeProfileOverrideRepository,
  modelMappingLineError,
  type Profile,
  StoredModelConnection,
  Timestamp,
  type UserId,
  untestedModelConnectionHealth,
} from "@dx/domain";
import { Effect, Layer, Option, Schema } from "effect";
import {
  type ClaudePlanState,
  forgetClaudePlanUsage,
  loadClaudePlan,
  setClaudePlanExtraUsage,
} from "../../claude-code/plan.js";
import type { Bindings } from "../../http/types.js";
import { decodeD1Binding } from "../../persistence/d1-binding.js";
import {
  type ConfigEncryptionKeyring,
  loadConfigEncryptionKeyring,
} from "../config-encryption.js";
import {
  catalogProviderModels,
  DEFAULT_DEPLOYMENT_PROVIDERS,
  deploymentOffersConnection,
  type ProviderFieldSpec,
  pickerProviders,
  providerFieldValueValid,
  routedProviderIds,
  supportedProvider,
} from "./catalog.js";
import {
  CLAUDE_CODE_TOKEN_PREFIX,
  isClaudePlanToken,
  listClaudeCodeModels,
} from "./claude-code-token.js";
import {
  loadClaudePlanLoads,
  loadConnectionsForTarget,
  loadModeOverrideSources,
  loadRoutableConnections,
  loadSubscriptionModelIds,
  loadWorkspaceModeOverrides,
  type ModeOverrideSource,
} from "./connection-store-d1.js";
import { effectiveContextWindow } from "./context-window.js";
import { copilotServedModels } from "./copilot-mapping.js";
import { DEFAULT_PROFILE } from "./defaults.js";
import { DX_PROVIDER_ID, unservedDxModels } from "./deployment-models.js";
import { deploymentRouting } from "./deployment-routing.js";
import { validateAllowedModelEndpoint } from "./endpoint-policy.js";
import { recordDiscoveredModels } from "./live-catalog.js";
import { ModeProfileOverrideRepositoryD1 } from "./mode-profile-override-repository-d1.js";
import {
  encryptModelCredential,
  MODEL_CREDENTIAL_ID_PREFIX,
} from "./model-credential-encryption.js";
import {
  ModelCredentialRepository,
  ModelCredentialRepositoryD1,
  type StoredModelCredential,
} from "./model-credential-repository-d1.js";
import { ModelRoutingRepositoryD1 } from "./repository-d1.js";
import {
  canonicalModelKnown,
  canonicalModelName,
  findServingConnection,
  servedCapabilities,
} from "./resolver.js";

export type CreateConnectionInput = typeof CreateConnectionRequestSchema.Type;
export type UpdateConnectionInput = typeof UpdateConnectionRequestSchema.Type;

const CLAUDE_CODE_MODEL_ONLY =
  "Claude Code models run only through a Claude Pro/Max connection.";

const DX_MODEL_ONLY = "dx models run only on dx's own connection.";

/** Field-level validation failure rendered as `fieldErrors` on 400s. */
export class ModelRoutingValidationError extends Error {
  readonly _tag = "ModelRoutingValidationError";
  constructor(readonly fieldErrors: ReadonlyArray<SettingsFieldError>) {
    super("Model routing validation failed.");
  }
}

export class ModelConnectionNotFoundError extends Error {
  readonly _tag = "ModelConnectionNotFoundError";
}

export class ModelRoutingPersistenceError extends Error {
  readonly _tag = "ModelRoutingPersistenceError";
  constructor(readonly cause?: unknown) {
    super("Model routing persistence failed.");
  }
}

export const CUSTOM_PROVIDER_ID = "dx-custom";

const CLAUDE_CODE_TOKEN_SHAPE =
  "Paste the sk-ant-oat… token that claude setup-token prints.";

const claudeCodeTokenShaped = (token: string) =>
  token.trim().startsWith(CLAUDE_CODE_TOKEN_PREFIX) && !/\s/.test(token.trim());

/** Anthropic's model list must accept the token before dx stores it. */
/**
 * Checks a Claude plan token with Anthropic's model list, and keeps the
 * list: the models the plan serves join the catalog (live-catalog.ts).
 */
const verifiedClaudeCodeHealth = async (
  token: string,
  db: D1Database | undefined,
) => {
  const listed = await listClaudeCodeModels(token.trim());
  const check = listed.check;
  if (listed.check === "valid") {
    await recordDiscoveredModels(db, CLAUDE_CODE_PROVIDER_ID, listed.models);
    return { state: "healthy", code: "CONNECTED" } as const;
  }
  throw new ModelRoutingValidationError([
    {
      field: "apiKey",
      message:
        check === "rejected"
          ? "Anthropic rejected this token. Run claude setup-token again and paste the new token."
          : "Anthropic could not be reached to check this token. Try again.",
    },
  ]);
};

const CLAUDE_PLAN_TOKEN_ELSEWHERE =
  "A Claude plan token works only in a Claude Pro/Max connection.";

/** Headers a connection may never set — auth and transport stay owned. */
const RESERVED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "host",
  "content-length",
  "connection",
  "proxy-authorization",
]);

const mask = (value: string): string => `••••${value.slice(-4)}`;

const toConnectionData = (
  connection: StoredModelConnection,
  credential: { present: boolean; tail?: string } | undefined,
  claudePlan: ClaudePlanState | undefined,
): ConnectionData => ({
  id: connection.id,
  name: connectionDisplayName(connection),
  kind: connection.kind,
  providerId: connection.providerId,
  ...(connection.baseUrl === undefined ? {} : { baseUrl: connection.baseUrl }),
  ...(connection.format === undefined ? {} : { format: connection.format }),
  fields: connection.fields,
  headers: connection.headers.map((header) => ({
    name: header.name,
    masked: mask(header.value),
  })),
  models: connection.models.map((model) => ({
    canonical: model.canonical,
    ...(model.upstream === undefined ? {} : { upstream: model.upstream }),
    ...(model.spec === undefined ? {} : { spec: model.spec }),
  })),
  enabled: connection.enabled,
  priority: connection.priority,
  health: connection.health,
  ...(credential === undefined ? {} : { credential }),
  serves:
    connection.kind === "custom" ||
    (connection.kind === "provider" && connection.models.length > 0)
      ? "declared"
      : "catalog",
  ...(claudePlan === undefined ? {} : { claudePlan }),
  createdAt: connection.createdAt,
  updatedAt: connection.updatedAt,
});

const now = () => Schema.decodeUnknownSync(Timestamp)(new Date().toISOString());

const modeResolution = <A>(modes: ReadonlyMap<ModeId, A>, mode: ModeId): A => {
  const resolution = modes.get(mode);
  if (resolution === undefined) {
    throw new ModelRoutingPersistenceError("Missing required mode resolution.");
  }
  return resolution;
};

const endpointError = (
  endpoint: string,
  allowlist: string | undefined,
  fieldErrors: SettingsFieldError[],
) => {
  const result = validateAllowedModelEndpoint(endpoint, allowlist);
  if ("error" in result) {
    fieldErrors.push({
      field: "baseUrl",
      message:
        result.error === "not-allowlisted"
          ? "This endpoint origin is not in the deployment model endpoint allowlist."
          : "Use a public HTTPS endpoint without credentials, query parameters, fragments, or private/local addressing.",
    });
  }
};

const normalizedEndpoint = (
  endpoint: string,
  allowlist: string | undefined,
) => {
  const result = validateAllowedModelEndpoint(endpoint, allowlist);
  return "endpoint" in result ? result.endpoint : undefined;
};

const originOf = (endpoint: string | undefined) =>
  endpoint !== undefined && URL.canParse(endpoint)
    ? new URL(endpoint).origin
    : endpoint;

/** Provider fields that move a connection's endpoint (`providerBaseUrl`). */
const ENDPOINT_FIELDS = ["resourceName", "accountId", "gatewayId", "region"];

const MAX_CONNECTION_NAME_LENGTH = 80;

const validateName = (name: string, fieldErrors: SettingsFieldError[]) => {
  if (name.trim() === "")
    fieldErrors.push({ field: "name", message: "Name is required." });
  else if (name.length > MAX_CONNECTION_NAME_LENGTH)
    fieldErrors.push({
      field: "name",
      message: `Use at most ${MAX_CONNECTION_NAME_LENGTH} characters.`,
    });
};

const validateHeaders = (
  headers: ReadonlyArray<{ name: string; value: string }>,
  fieldErrors: SettingsFieldError[],
) => {
  const seen = new Set<string>();
  headers.forEach((header, index) => {
    const normalizedName = header.name.toLowerCase();
    if (RESERVED_HEADERS.has(normalizedName)) {
      fieldErrors.push({
        field: `headers.${index}.name`,
        message: `Header ${header.name} is managed by dx and cannot be overridden.`,
      });
    }
    if (seen.has(normalizedName)) {
      fieldErrors.push({
        field: `headers.${index}.name`,
        message: `Duplicate header ${header.name}.`,
      });
    }
    seen.add(normalizedName);
    if (isClaudePlanToken(header.value))
      fieldErrors.push({
        field: `headers.${index}.value`,
        message: CLAUDE_PLAN_TOKEN_ELSEWHERE,
      });
  });
  if (headers.length > MAX_CONNECTION_HEADERS) {
    fieldErrors.push({
      field: "headers",
      message: `At most ${MAX_CONNECTION_HEADERS} custom headers.`,
    });
  }
};

const validateFields = (
  specFields: ReadonlyArray<ProviderFieldSpec>,
  fields: Record<string, string>,
  fieldErrors: SettingsFieldError[],
) => {
  for (const spec of specFields) {
    const value = fields[spec.key] ?? "";
    if (spec.required && value.trim() === "") {
      fieldErrors.push({
        field: `fields.${spec.key}`,
        message: `${spec.label} is required.`,
      });
    } else if (value !== "" && !providerFieldValueValid(spec.key, value)) {
      fieldErrors.push({
        field: `fields.${spec.key}`,
        message: `${spec.label} may contain only letters, digits, and hyphens${spec.key === "accountId" || spec.key === "gatewayId" ? " or underscores" : ""}.`,
      });
    }
  }
};

const validateModels = (
  models: ReadonlyArray<{ canonical: string; upstream?: string }>,
  fieldErrors: SettingsFieldError[],
) => {
  if (models.length === 0) {
    fieldErrors.push({
      field: "models",
      message: "Declare at least one model.",
    });
  }
  if (models.length > MAX_CONNECTION_MODELS) {
    fieldErrors.push({
      field: "models",
      message: `At most ${MAX_CONNECTION_MODELS} models.`,
    });
  }
  const seen = new Set<string>();
  models.forEach((model, index) => {
    if (isClaudeCodeModel(model.canonical)) {
      fieldErrors.push({
        field: `models.${index}.canonical`,
        message: CLAUDE_CODE_MODEL_ONLY,
      });
    } else if (model.canonical.startsWith(`${DX_PROVIDER_ID}/`)) {
      fieldErrors.push({
        field: `models.${index}.canonical`,
        message: DX_MODEL_ONLY,
      });
    } else if (!Schema.is(ModelId)(model.canonical)) {
      fieldErrors.push({
        field: `models.${index}.canonical`,
        message: `Model id ${model.canonical} is too long or has spaces.`,
      });
    }
    // A custom endpoint may serve any model, catalog-listed or self-hosted.
    if (
      model.upstream !== undefined &&
      (model.upstream.trim() === "" || model.upstream.length > 256)
    ) {
      fieldErrors.push({
        field: `models.${index}.upstream`,
        message: "Upstream ids are 1 to 256 characters.",
      });
    }
    if (seen.has(model.canonical)) {
      fieldErrors.push({
        field: `models.${index}.canonical`,
        message: `Duplicate model ${model.canonical}.`,
      });
    }
    seen.add(model.canonical);
  });
};

/**
 * A Custom URL's models as dx stores them. A model whose prefix is no
 * provider dx routes (such as `meta-llama/Llama-3.1-70B` on a vLLM server)
 * goes under `custom/`, so dx sends exactly what was typed.
 */
const customConnectionModels = <
  Model extends { readonly canonical: string; readonly upstream?: string },
>(
  models: ReadonlyArray<Model>,
): ReadonlyArray<Model> => {
  const routed = new Set([...routedProviderIds(), CLAUDE_CODE_PROVIDER_ID]);
  return models.map((model) =>
    routed.has(model.canonical.slice(0, model.canonical.indexOf("/")))
      ? model
      : { ...model, canonical: `${CUSTOM_MODEL_PROVIDER}/${model.canonical}` },
  );
};

/** A provider connection's model mapping lines; none serves its catalog. */
const validateProviderMapping = (
  lines: ReadonlyArray<{
    canonical: string;
    upstream?: string;
    spec?: unknown;
  }>,
  fieldErrors: SettingsFieldError[],
) => {
  if (lines.length > MAX_CONNECTION_MODELS) {
    fieldErrors.push({
      field: "models",
      message: `At most ${MAX_CONNECTION_MODELS} mapping lines.`,
    });
  }
  const seen = new Set<string>();
  lines.forEach((line, index) => {
    const message =
      modelMappingLineError(line) ??
      (seen.has(line.canonical)
        ? `Duplicate line ${line.canonical}.`
        : undefined);
    if (message !== undefined)
      fieldErrors.push({ field: `models.${index}.canonical`, message });
    if (line.spec !== undefined)
      fieldErrors.push({
        field: `models.${index}.spec`,
        message: "Model details apply to Custom URL models only.",
      });
    seen.add(line.canonical);
  });
};

const validateModeConfig = (
  config: ModeConfig,
  connections: ReadonlyArray<StoredModelConnection>,
  fieldErrors: SettingsFieldError[],
) => {
  const slots = [
    ["agent.model", config.agent.model],
    ["oracle.model", config.oracle?.model],
    ["subagents.model", config.subagents?.model],
  ] as const;
  for (const [field, model] of slots) {
    if (model !== undefined && isClaudeCodeModel(model)) {
      fieldErrors.push({ field, message: CLAUDE_CODE_MODEL_ONLY });
    } else if (
      model !== undefined &&
      !canonicalModelKnown(model, connections)
    ) {
      fieldErrors.push({
        field,
        message: `Unknown model ${model} — pick a model from the catalog.`,
      });
    }
  }
};

/** Health probe injected by routes (backed by the coordinator DO). */
export type CheckAccessProbe = (
  target: ModelConnectionTarget,
  connectionId: string,
) => Promise<StoredModelConnection["health"]>;

const modelLayers = (db: D1Database) =>
  Layer.mergeAll(
    ModelRoutingRepositoryD1(db),
    ModeProfileOverrideRepositoryD1(db),
    ModelCredentialRepositoryD1(db),
  );

export class ModelRoutingService {
  constructor(
    private readonly db: D1Database,
    private readonly keyring: ConfigEncryptionKeyring,
    private readonly defaultProfile: Profile = DEFAULT_PROFILE,
    private readonly extraConnections: ReadonlyArray<StoredModelConnection> = [],
    private readonly endpointAllowlist?: string,
    private readonly deploymentProviders?: string,
  ) {}

  #run<A>(
    effect: Effect.Effect<
      A,
      unknown,
      | ModelRoutingRepository
      | ModeProfileOverrideRepository
      | ModelCredentialRepository
    >,
  ): Promise<A> {
    return Effect.runPromise(
      effect.pipe(
        Effect.provide(modelLayers(this.db)),
        Effect.catchTags({
          PersistenceUnavailable: (error: { operation: string }) =>
            error.operation === "settings.modelRouting.connectionLimit"
              ? Effect.fail(
                  new ModelRoutingValidationError([
                    {
                      field: "name",
                      message: `At most ${MAX_MODEL_CONNECTIONS_PER_SCOPE} connections per scope.`,
                    },
                  ]),
                )
              : Effect.fail(new ModelRoutingPersistenceError(error)),
          ModelConnectionNotFound: () =>
            Effect.fail(new ModelConnectionNotFoundError()),
          SchemaError: (error: unknown) =>
            Effect.fail(
              new ModelRoutingValidationError([
                {
                  field: "request",
                  message: `Invalid value. ${String(
                    (error as { message?: unknown })?.message ?? error,
                  ).slice(0, 400)}`,
                },
              ]),
            ),
        }),
      ) as Effect.Effect<A, Error>,
    );
  }

  async #credentialData(
    connection: StoredModelConnection,
  ): Promise<{ present: boolean; tail?: string } | undefined> {
    if (connection.kind === "deployment") return undefined;
    if (connection.kind === "subscription") {
      const row = await this.db
        .prepare(
          `SELECT status FROM personal_model_subscription_connection
           WHERE id = ? AND owner_user_id = ?`,
        )
        .bind(connection.id, connection.target.id)
        .first<{ status: string }>();
      return { present: row?.status === "connected" };
    }
    if (connection.credentialId === undefined) return { present: false };
    return { present: true };
  }

  async #connectionData(
    connection: StoredModelConnection,
  ): Promise<ConnectionData> {
    return toConnectionData(
      connection,
      await this.#credentialData(connection),
      connection.providerId === CLAUDE_CODE_PROVIDER_ID
        ? await loadClaudePlan(this.db, connection.id)
        : undefined,
    );
  }

  async listConnections(
    target: ModelConnectionTarget,
  ): Promise<ConnectionData[]> {
    const connections = await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        return yield* repository.listConnections(target);
      }),
    );
    return Promise.all(
      connections.map((connection) => this.#connectionData(connection)),
    );
  }

  #validateCreate(input: CreateConnectionInput): SettingsFieldError[] {
    const fieldErrors: SettingsFieldError[] = [];
    if (input.kind === "subscription" || input.kind === "deployment") {
      fieldErrors.push({
        field: "kind",
        message:
          input.kind === "subscription"
            ? "Connect subscriptions from their provider flow."
            : "Deployment connections are composed by the runtime.",
      });
      return fieldErrors;
    }
    validateName(input.name, fieldErrors);
    if (input.baseUrl !== undefined) {
      endpointError(input.baseUrl, this.endpointAllowlist, fieldErrors);
    }
    if (input.kind === "provider") {
      const spec = supportedProvider(input.providerId);
      if (
        spec === undefined ||
        spec.connectionKind !== "provider" ||
        !deploymentOffersConnection(input, this.deploymentProviders)
      ) {
        fieldErrors.push({
          field: "providerId",
          message: `Unsupported provider ${input.providerId}.`,
        });
      } else {
        validateFields(spec.fields, input.fields ?? {}, fieldErrors);
      }
      if ((input.apiKey ?? "") === "") {
        fieldErrors.push({ field: "apiKey", message: "API key is required." });
      } else if (
        input.providerId === CLAUDE_CODE_PROVIDER_ID &&
        !claudeCodeTokenShaped(input.apiKey ?? "")
      ) {
        fieldErrors.push({ field: "apiKey", message: CLAUDE_CODE_TOKEN_SHAPE });
      }
      validateProviderMapping(input.models ?? [], fieldErrors);
      if (input.format !== undefined) {
        fieldErrors.push({
          field: "format",
          message: "API format applies to custom connections only.",
        });
      }
    }
    if (input.kind === "custom") {
      if (input.providerId !== CUSTOM_PROVIDER_ID) {
        fieldErrors.push({
          field: "providerId",
          message: `Custom connections use provider id ${CUSTOM_PROVIDER_ID}.`,
        });
      }
      if ((input.baseUrl ?? "").trim() === "") {
        fieldErrors.push({
          field: "baseUrl",
          message: "Base URL is required.",
        });
      }
      if (input.format === undefined) {
        fieldErrors.push({
          field: "format",
          message: "Pick the API format this endpoint speaks.",
        });
      }
      if ((input.apiKey ?? "") === "") {
        fieldErrors.push({ field: "apiKey", message: "API key is required." });
      }
      validateModels(input.models ?? [], fieldErrors);
    }
    validateHeaders(input.headers ?? [], fieldErrors);
    if (
      input.providerId !== CLAUDE_CODE_PROVIDER_ID &&
      isClaudePlanToken(input.apiKey ?? "")
    )
      fieldErrors.push({
        field: "apiKey",
        message: CLAUDE_PLAN_TOKEN_ELSEWHERE,
      });
    return fieldErrors;
  }

  async #buildCredential(
    target: ModelConnectionTarget,
    connectionName: string,
    apiKey: string,
    timestamp: string,
  ): Promise<StoredModelCredential> {
    const credentialId = Schema.decodeUnknownSync(ModelCredentialId)(
      `${MODEL_CREDENTIAL_ID_PREFIX}${randomUUID()}`,
    );
    const credentialName = `${connectionName} key`;
    const keyring = this.keyring;
    return await this.#run(
      Effect.gen(function* () {
        const envelope = yield* encryptModelCredential(
          keyring,
          {
            id: Schema.decodeUnknownSync(EnvironmentVariableId)(credentialId),
            target,
            name: credentialName,
          },
          Schema.decodeUnknownSync(EnvironmentVariablePlaintext)(apiKey),
        );
        const stored = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            id: ModelCredentialId,
            target: ModelConnectionTarget,
            name: Schema.String,
            envelope: Schema.Unknown,
            createdAt: Timestamp,
            updatedAt: Timestamp,
          }),
        )({
          id: credentialId,
          target,
          name: credentialName,
          envelope,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        return stored as StoredModelCredential;
      }),
    );
  }

  async createConnection(
    target: ModelConnectionTarget,
    request: CreateConnectionInput,
  ): Promise<ConnectionData> {
    const input =
      request.kind === "custom" && request.models !== undefined
        ? { ...request, models: customConnectionModels(request.models) }
        : request;
    const fieldErrors = this.#validateCreate(input);
    // A workspace shares Custom URLs and provider API keys with its members.
    // Subscriptions bill one person's own plan, so they stay personal.
    if (
      target.scope === "workspace" &&
      (input.kind === "subscription" ||
        input.kind === "deployment" ||
        input.providerId === CLAUDE_CODE_PROVIDER_ID)
    )
      fieldErrors.push({
        field: "kind",
        message:
          "Claude Pro/Max and GitHub Copilot are one person's plans, so they connect in personal model routing only.",
      });
    const existing = await loadConnectionsForTarget(this.db, target);
    if (existing.length >= MAX_MODEL_CONNECTIONS_PER_SCOPE) {
      fieldErrors.push({
        field: "name",
        message: `At most ${MAX_MODEL_CONNECTIONS_PER_SCOPE} connections per scope.`,
      });
    }
    if (existing.some((connection) => connection.name === input.name)) {
      fieldErrors.push({
        field: "name",
        message: "A connection with this name already exists.",
      });
    }
    if (fieldErrors.length > 0)
      throw new ModelRoutingValidationError(fieldErrors);
    const claudeCodeHealth =
      input.providerId === CLAUDE_CODE_PROVIDER_ID
        ? await verifiedClaudeCodeHealth(input.apiKey ?? "", this.db)
        : undefined;

    const timestamp = new Date().toISOString();
    const endpointResult =
      input.baseUrl === undefined
        ? undefined
        : normalizedEndpoint(input.baseUrl, this.endpointAllowlist);
    const apiKey =
      input.providerId === CLAUDE_CODE_PROVIDER_ID
        ? input.apiKey?.trim()
        : input.apiKey;
    const credential =
      apiKey === undefined || apiKey === ""
        ? undefined
        : await this.#buildCredential(target, input.name, apiKey, timestamp);
    const priority =
      existing.length === 0
        ? 0
        : Math.max(...existing.map((connection) => connection.priority)) + 1;
    const connection = Schema.decodeUnknownSync(StoredModelConnection)({
      id: `mcon_${randomUUID()}`,
      target,
      name: input.name,
      kind: input.kind,
      providerId: input.providerId,
      ...(endpointResult === undefined ? {} : { baseUrl: endpointResult }),
      ...(input.format === undefined ? {} : { format: input.format }),
      fields: input.fields ?? {},
      headers: input.headers ?? [],
      models: input.models ?? [],
      enabled: input.enabled ?? true,
      priority,
      health:
        claudeCodeHealth === undefined
          ? untestedModelConnectionHealth()
          : { ...claudeCodeHealth, checkedAt: timestamp },
      ...(credential === undefined ? {} : { credentialId: credential.id }),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await this.#run(
      Effect.gen(function* () {
        if (credential === undefined) {
          const repository = yield* ModelRoutingRepository;
          yield* repository.insertConnection(connection);
        } else {
          const credentials = yield* ModelCredentialRepository;
          yield* credentials.insertConnection(connection, credential);
        }
      }),
    );
    return this.#connectionData(connection);
  }

  async updateConnection(
    target: ModelConnectionTarget,
    id: string,
    request: UpdateConnectionInput,
  ): Promise<ConnectionData> {
    const current = await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        return yield* repository.findConnection(
          target,
          Schema.decodeUnknownSync(ModelConnectionId)(id),
        );
      }),
    );
    if (current.kind === "subscription" || current.kind === "deployment") {
      throw new ModelRoutingValidationError([
        {
          field: "connectionId",
          message: "This connection is managed by its provider flow.",
        },
      ]);
    }
    const input =
      current.kind === "custom" && request.models !== undefined
        ? { ...request, models: customConnectionModels(request.models) }
        : request;
    const fieldErrors: SettingsFieldError[] = [];
    const merged = { ...current, ...input };
    if (input.name !== undefined) validateName(input.name, fieldErrors);
    if (typeof input.baseUrl === "string") {
      endpointError(input.baseUrl, this.endpointAllowlist, fieldErrors);
    }
    if (current.kind === "provider") {
      const spec = supportedProvider(current.providerId);
      if (spec !== undefined)
        validateFields(spec.fields, merged.fields ?? {}, fieldErrors);
      validateProviderMapping(merged.models ?? [], fieldErrors);
    }
    if (current.kind === "custom") {
      if (input.baseUrl === null) {
        fieldErrors.push({
          field: "baseUrl",
          message: "Base URL is required.",
        });
      }
      if (merged.models !== undefined)
        validateModels(merged.models, fieldErrors);
    }
    validateHeaders(merged.headers ?? [], fieldErrors);
    if (
      current.providerId !== CLAUDE_CODE_PROVIDER_ID &&
      isClaudePlanToken(input.apiKey ?? "")
    )
      fieldErrors.push({
        field: "apiKey",
        message: CLAUDE_PLAN_TOKEN_ELSEWHERE,
      });
    const siblings = (await loadConnectionsForTarget(this.db, target)).filter(
      (connection) => connection.id !== id,
    );
    if (
      merged.name !== undefined &&
      siblings.some((connection) => connection.name === merged.name)
    ) {
      fieldErrors.push({
        field: "name",
        message: "A connection with this name already exists.",
      });
    }
    const claudeCodeToken =
      current.providerId === CLAUDE_CODE_PROVIDER_ID &&
      input.apiKey !== undefined &&
      input.apiKey !== ""
        ? input.apiKey
        : undefined;
    if (
      claudeCodeToken !== undefined &&
      !claudeCodeTokenShaped(claudeCodeToken)
    )
      fieldErrors.push({ field: "apiKey", message: CLAUDE_CODE_TOKEN_SHAPE });
    if (fieldErrors.length > 0)
      throw new ModelRoutingValidationError(fieldErrors);
    const claudeCodeHealth =
      claudeCodeToken === undefined
        ? undefined
        : await verifiedClaudeCodeHealth(claudeCodeToken, this.db);

    const timestamp = new Date().toISOString();
    const endpointResult =
      input.baseUrl === undefined
        ? current.kind === "custom" &&
          current.baseUrl !== undefined &&
          current.format !== undefined &&
          merged.format !== undefined &&
          merged.format !== current.format
          ? customModelBaseUrlForFormatChange(current.format, current.baseUrl)
          : current.baseUrl
        : input.baseUrl === null
          ? undefined
          : normalizedEndpoint(input.baseUrl, this.endpointAllowlist);
    let credentialId = current.credentialId;
    let replacementCredential: StoredModelCredential | undefined;
    const apiKey = claudeCodeToken?.trim() ?? input.apiKey;
    // A stored key belongs to the host it was entered for (#2688, as #2355
    // for MCP servers): moving the connection to another host needs it
    // entered again, or anyone who may edit it could send it anywhere.
    if (
      current.credentialId !== undefined &&
      (apiKey === undefined || apiKey === "") &&
      (originOf(endpointResult) !== originOf(current.baseUrl) ||
        ENDPOINT_FIELDS.some(
          (key) => (merged.fields?.[key] ?? "") !== (current.fields[key] ?? ""),
        ))
    )
      throw new ModelRoutingValidationError([
        {
          field: "apiKey",
          message: "Enter the API key again for the new endpoint.",
        },
      ]);
    if (apiKey !== undefined && apiKey !== "") {
      replacementCredential = await this.#buildCredential(
        target,
        merged.name ?? current.name,
        apiKey,
        timestamp,
      );
      credentialId = replacementCredential.id;
    }
    const { baseUrl: _currentBaseUrl, ...encodedCurrent } = Schema.encodeSync(
      StoredModelConnection,
    )(current);
    const next = Schema.decodeUnknownSync(StoredModelConnection)({
      ...encodedCurrent,
      ...(merged.name === undefined ? {} : { name: merged.name }),
      ...(endpointResult === undefined ? {} : { baseUrl: endpointResult }),
      ...(merged.format === undefined ? {} : { format: merged.format }),
      fields: merged.fields ?? current.fields,
      headers: merged.headers ?? current.headers,
      models: merged.models ?? current.models,
      ...(credentialId === undefined ? {} : { credentialId }),
      ...(claudeCodeHealth === undefined
        ? {}
        : { health: { ...claudeCodeHealth, checkedAt: timestamp } }),
      updatedAt: timestamp,
    });
    await this.#run(
      Effect.gen(function* () {
        if (replacementCredential === undefined) {
          const repository = yield* ModelRoutingRepository;
          yield* repository.replaceConnection(next);
        } else {
          const credentials = yield* ModelCredentialRepository;
          yield* credentials.rotateConnection(
            next,
            current.credentialId,
            replacementCredential,
          );
        }
      }),
    );
    if (claudeCodeToken !== undefined)
      await forgetClaudePlanUsage(this.db, current.id);
    return this.#connectionData(next);
  }

  /** Whether Claude Code may keep working on the plan's paid extra usage. */
  async setClaudeExtraUsage(
    target: ModelConnectionTarget,
    id: string,
    allowExtraUsage: boolean,
  ): Promise<ConnectionData> {
    const current = await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        return yield* repository.findConnection(
          target,
          Schema.decodeUnknownSync(ModelConnectionId)(id),
        );
      }),
    );
    if (current.providerId !== CLAUDE_CODE_PROVIDER_ID)
      throw new ModelRoutingValidationError([
        {
          field: "allowExtraUsage",
          message: "Only a Claude Pro/Max connection has extra usage.",
        },
      ]);
    await setClaudePlanExtraUsage(this.db, current.id, allowExtraUsage);
    return this.#connectionData(current);
  }

  async setEnabled(
    target: ModelConnectionTarget,
    id: string,
    enabled: boolean,
  ): Promise<ConnectionData> {
    const current = await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        return yield* repository.findConnection(
          target,
          Schema.decodeUnknownSync(ModelConnectionId)(id),
        );
      }),
    );
    const next: StoredModelConnection = {
      ...current,
      enabled,
      updatedAt: now(),
    };
    await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        yield* repository.replaceConnection(next);
      }),
    );
    return this.#connectionData(next);
  }

  async reorderConnections(
    target: ModelConnectionTarget,
    orderedIds: ReadonlyArray<string>,
  ): Promise<ConnectionData[]> {
    await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        yield* repository.reorderConnections(
          target,
          orderedIds.map((id) =>
            Schema.decodeUnknownSync(ModelConnectionId)(id),
          ),
        );
      }),
    );
    return this.listConnections(target);
  }

  async checkAccess(
    target: ModelConnectionTarget,
    id: string,
    probe: CheckAccessProbe,
  ): Promise<ConnectionData> {
    await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        return yield* repository.findConnection(
          target,
          Schema.decodeUnknownSync(ModelConnectionId)(id),
        );
      }),
    );
    await probe(target, id);
    const current = await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        return yield* repository.findConnection(
          target,
          Schema.decodeUnknownSync(ModelConnectionId)(id),
        );
      }),
    );
    return this.#connectionData(current);
  }

  async removeConnection(
    target: ModelConnectionTarget,
    id: string,
  ): Promise<void> {
    const current = await loadConnectionsForTarget(this.db, target);
    const connection = current.find((candidate) => candidate.id === id);
    if (connection === undefined) throw new ModelConnectionNotFoundError();
    if (connection.kind === "subscription") {
      throw new ModelRoutingValidationError([
        {
          field: "connectionId",
          message: "Disconnect subscriptions from their provider flow.",
        },
      ]);
    }
    await this.#run(
      Effect.gen(function* () {
        const repository = yield* ModelRoutingRepository;
        yield* repository.removeConnection(
          target,
          Schema.decodeUnknownSync(ModelConnectionId)(id),
        );
      }),
    );
  }

  // Catalog / graph / choices / profile (personal) -------------------------

  catalog(options?: { readonly includeSubscriptions?: boolean }): {
    providers: ReadonlyArray<{
      id: string;
      name: string;
      description: string;
      connectionKind: string;
      transport: string;
      fields: ReadonlyArray<ProviderFieldSpec>;
      models: ReadonlyArray<{
        id: string;
        name: string;
        contextWindow: number;
        maxOutputTokens: number;
        reasoning: boolean;
        vision: boolean;
      }>;
    }>;
  } {
    return {
      providers: pickerProviders(
        this.deploymentProviders,
        new Set(
          this.extraConnections
            .filter((connection) => connection.kind === "deployment")
            .map((connection) => connection.providerId),
        ),
      )
        .filter(
          (spec) =>
            options?.includeSubscriptions !== false ||
            spec.connectionKind !== "subscription",
        )
        .map((spec) => ({
          id: spec.id,
          name: spec.name,
          description: spec.description,
          connectionKind: spec.connectionKind,
          transport: spec.transport,
          fields: spec.fields,
          models: catalogProviderModels(spec.id).map((model) => ({
            id: `${spec.id}/${model.id}`,
            name: model.name,
            contextWindow: effectiveContextWindow(
              `${spec.id}/${model.id}`,
              model.contextWindow,
            ),
            maxOutputTokens: model.maxTokens,
            reasoning: model.reasoning,
            vision: model.input.includes("image"),
          })),
        })),
    };
  }

  async #routable(userId: UserId, target?: ModelConnectionTarget) {
    const connections = [
      ...(target === undefined
        ? await loadRoutableConnections(this.db, userId)
        : await loadConnectionsForTarget(this.db, target)
      ).filter(
        (connection) =>
          (connection.kind !== "subscription" ||
            connection.target.scope === "personal") &&
          deploymentOffersConnection(connection, this.deploymentProviders),
      ),
      ...this.extraConnections,
    ];
    const entitlements = new Map<string, ReadonlySet<string>>(
      await Promise.all(
        connections
          .filter((connection) => connection.kind === "subscription")
          .map(
            async (connection) =>
              [
                connection.id,
                new Set(
                  (await loadSubscriptionModelIds(
                    this.db,
                    userId,
                    connection.id,
                  )) ?? [],
                ),
              ] as const,
          ),
      ),
    );
    const modes = await this.#modes(userId, target);
    return { connections, entitlements, modes };
  }

  /**
   * Effective Mode Dial for a user (personal override, then workspace
   * override, then the shipped profile), or for a workspace target its own
   * override over the shipped profile.
   */
  async #modes(userId: UserId, target?: ModelConnectionTarget) {
    const overrides: ReadonlyMap<
      ModeId,
      { readonly config: ModeConfig; readonly source: ModeOverrideSource }
    > =
      target?.scope === "workspace"
        ? new Map(
            [...(await loadWorkspaceModeOverrides(this.db, target.id))].map(
              ([mode, config]) => [
                mode,
                { config, source: "override" as const },
              ],
            ),
          )
        : await loadModeOverrideSources(this.db, userId);
    return new Map(
      MODE_IDS.map(
        (mode) =>
          [
            mode,
            overrides.get(mode) ?? {
              config: this.defaultProfile.modes[mode],
              source: "default" as const,
            },
          ] as const,
      ),
    );
  }

  async graph(userId: UserId, target?: ModelConnectionTarget) {
    const { connections, entitlements, modes } = await this.#routable(
      userId,
      target,
    );
    const edges = MODE_IDS.map((mode) => {
      const config = modeResolution(modes, mode).config;
      const match = findServingConnection(
        connections,
        config.agent.model,
        (id) => entitlements.get(id),
      );
      return {
        mode,
        model: config.agent.model,
        connectionId: match?.connection.id ?? null,
      };
    });
    return {
      modes: MODE_IDS.map((mode) => {
        const resolution = modeResolution(modes, mode);
        const served =
          edges.find((edge) => edge.mode === mode)?.connectionId !== null;
        return {
          mode,
          config: {
            model: resolution.config.agent.model,
            thinking: resolution.config.agent.thinking,
          },
          modelName: canonicalModelName(resolution.config.agent.model),
          source: resolution.source,
          served,
        };
      }),
      connections: connections.map((connection) => ({
        connectionId: connection.id,
        name: connectionDisplayName(connection),
        kind: connection.kind,
        scope: connection.target.scope,
        priority: connection.priority,
        enabled: connection.enabled,
      })),
      edges,
    };
  }

  async choices(userId: UserId, target?: ModelConnectionTarget) {
    const { connections, entitlements, modes } = await this.#routable(
      userId,
      target,
    );
    const candidates = new Set<string>();
    for (const connection of connections) {
      if (connection.kind === "subscription") {
        for (const canonical of copilotServedModels().keys())
          candidates.add(canonical);
        continue;
      }
      const canonicals =
        connection.kind === "custom"
          ? connection.models.map((model) => model.canonical)
          : catalogProviderModels(connection.providerId).map(
              (model) => `${connection.providerId}/${model.id}`,
            );
      for (const canonical of canonicals) candidates.add(canonical);
    }
    const served = new Map(
      [...candidates].flatMap((canonical) => {
        const match = findServingConnection(connections, canonical, (id) =>
          entitlements.get(id),
        );
        return match === undefined ? [] : [[canonical, match] as const];
      }),
    );
    // Each plan's last-known limits, as Claude Code runs reported them, and
    // its running Threads, for the automatic pick.
    const claudeConnections = connections.filter(
      ({ providerId }) => providerId === CLAUDE_CODE_PROVIDER_ID,
    );
    const claudeLoads = await loadClaudePlanLoads(
      this.db,
      claudeConnections.map(({ id }) => id),
    );
    const claudePlans = await Promise.all(
      claudeConnections.map(async (connection) => {
        const { usage, allowExtraUsage } = await loadClaudePlan(
          this.db,
          connection.id,
        );
        return {
          connectionId: connection.id,
          name: connection.name,
          enabled: connection.enabled,
          allowExtraUsage,
          ...(usage === undefined ? {} : { usage }),
          load: claudeLoads.get(connection.id) ?? 0,
        };
      }),
    );
    return {
      claudePlans,
      unservedModels: unservedDxModels().filter(
        ({ canonical }) => !served.has(canonical),
      ),
      modes: MODE_IDS.map((mode) => {
        const resolution = modeResolution(modes, mode);
        const match = findServingConnection(
          connections,
          resolution.config.agent.model,
          (id) => entitlements.get(id),
        );
        return {
          mode,
          config: {
            model: resolution.config.agent.model,
            thinking: resolution.config.agent.thinking,
          },
          modelName: canonicalModelName(resolution.config.agent.model),
          source: resolution.source,
          served: match !== undefined,
          servingConnectionName:
            match === undefined
              ? null
              : connectionDisplayName(match.connection),
        };
      }),
      models: [...served].map(([canonical, { connection }]) => {
        const capabilities = servedCapabilities(connection, canonical);
        return {
          canonical,
          name: canonicalModelName(canonical),
          connectionId: connection.id,
          connectionName: connectionDisplayName(connection),
          connectionKind: connection.kind,
          connectionProviderId: connection.providerId,
          connectionScope: connection.target.scope,
          contextWindow: capabilities.contextWindow,
          reasoning: capabilities.reasoning,
          vision: capabilities.vision,
        };
      }),
    };
  }

  async profile(userId: UserId) {
    const { modes } = await this.#routable(userId);
    return {
      id: "default" as const,
      modes: Object.fromEntries(
        MODE_IDS.map((mode) => {
          const resolution = modeResolution(modes, mode);
          return [
            mode,
            {
              config: resolution.config,
              source: resolution.source,
            },
          ];
        }),
      ),
    };
  }

  async putMode(
    userId: UserId,
    mode: ModeId,
    config: typeof PutModeRequestSchema.Type,
  ): Promise<Awaited<ReturnType<ModelRoutingService["profile"]>>> {
    const decoded = Schema.decodeUnknownOption(ModeConfig)(config);
    if (Option.isNone(decoded)) {
      throw new ModelRoutingValidationError([
        { field: "config", message: "Invalid mode configuration." },
      ]);
    }
    const fieldErrors: SettingsFieldError[] = [];
    validateModeConfig(
      decoded.value,
      await loadRoutableConnections(this.db, userId),
      fieldErrors,
    );
    if (fieldErrors.length > 0)
      throw new ModelRoutingValidationError(fieldErrors);
    await this.#run(
      Effect.gen(function* () {
        const overrides = yield* ModeProfileOverrideRepository;
        yield* overrides.upsertOverride({
          userId,
          profileId: "default",
          mode,
          config: decoded.value,
          updatedAt: now(),
        });
      }),
    );
    return this.profile(userId);
  }

  async workspaceProfile(userId: UserId, workspaceId: string) {
    const modes = await this.#modes(userId, {
      scope: "workspace",
      id: workspaceId,
    } as ModelConnectionTarget);
    return {
      id: "default" as const,
      modes: Object.fromEntries(
        MODE_IDS.map((mode) => [mode, modeResolution(modes, mode)]),
      ),
    };
  }

  async putWorkspaceMode(
    userId: UserId,
    workspaceId: string,
    mode: ModeId,
    config: typeof PutModeRequestSchema.Type,
  ) {
    const decoded = Schema.decodeUnknownOption(ModeConfig)(config);
    if (Option.isNone(decoded)) {
      throw new ModelRoutingValidationError([
        { field: "config", message: "Invalid mode configuration." },
      ]);
    }
    const fieldErrors: SettingsFieldError[] = [];
    validateModeConfig(
      decoded.value,
      await loadConnectionsForTarget(this.db, {
        scope: "workspace",
        id: workspaceId,
      } as ModelConnectionTarget),
      fieldErrors,
    );
    if (fieldErrors.length > 0)
      throw new ModelRoutingValidationError(fieldErrors);
    await this.db
      .prepare(
        `INSERT INTO workspace_mode_profile_override
           (workspace_id, profile_id, mode, config, updated_by_user_id, updated_at)
         VALUES (?, 'default', ?, ?, ?, ?)
         ON CONFLICT (workspace_id, profile_id, mode)
         DO UPDATE SET config = excluded.config,
                       updated_by_user_id = excluded.updated_by_user_id,
                       updated_at = excluded.updated_at`,
      )
      .bind(
        workspaceId,
        mode,
        JSON.stringify(Schema.encodeSync(ModeConfig)(decoded.value)),
        userId,
        new Date().toISOString(),
      )
      .run();
    return this.workspaceProfile(userId, workspaceId);
  }

  async resetWorkspaceMode(userId: UserId, workspaceId: string, mode: ModeId) {
    await this.db
      .prepare(
        "DELETE FROM workspace_mode_profile_override WHERE workspace_id = ? AND profile_id = 'default' AND mode = ?",
      )
      .bind(workspaceId, mode)
      .run();
    return this.workspaceProfile(userId, workspaceId);
  }

  async resetMode(
    userId: UserId,
    mode: ModeId,
  ): Promise<Awaited<ReturnType<ModelRoutingService["profile"]>>> {
    await this.#run(
      Effect.gen(function* () {
        const overrides = yield* ModeProfileOverrideRepository;
        yield* overrides.removeOverride(userId, "default", mode);
      }),
    );
    return this.profile(userId);
  }
}

/**
 * The service over a Worker's bindings: D1, the config keyring, and the
 * deployment's own connections and mode defaults.
 */
export const modelRoutingServiceFor = async (bindings: Bindings) => {
  const db = await Effect.runPromise(decodeD1Binding(bindings.DB));
  const keyring = await Effect.runPromise(
    loadConfigEncryptionKeyring(bindings),
  );
  const deployment = await deploymentRouting(bindings);
  return new ModelRoutingService(
    db,
    keyring,
    deployment.profile,
    deployment.connections,
    bindings.DX_MODEL_ENDPOINT_ALLOWLIST,
    // Unset offers every API-key provider; "" or "none" (no known ID)
    // offers none.
    bindings.DX_MODEL_DEPLOYMENT_PROVIDERS ?? DEFAULT_DEPLOYMENT_PROVIDERS,
  );
};
