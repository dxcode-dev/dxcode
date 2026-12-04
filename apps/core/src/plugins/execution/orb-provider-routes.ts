import {
  CreateOrbProviderConnectionRequestSchema,
  type OrbProviderConnectionData,
  OrbProviderConnectionParamsSchema,
  type OrbProviderData,
  OrbProviderErrorResponseSchema,
  type OrbProviderListData,
  OrbProviderListQuerySchema,
  OrbProviderListResponseSchema,
  OrbProviderParamsSchema,
  SetOrbProviderConnectionRequestSchema,
  SetOrbProviderPolicyRequestSchema,
  UpdateOrbProviderConnectionRequestSchema,
  WorkspaceOrbProviderParamsSchema,
} from "@dx/api";
import {
  isDeploymentOnlyOrbProvider,
  type Principal,
  type RunnerProfileId,
  SettingsScopeForbidden,
  type WorkspaceSlug,
  workspaceRoleHasPermission,
} from "@dx/domain";
import { Effect, Option, Result, Schema } from "effect";
import { type Context, Hono } from "hono";
import {
  accountDeploymentProviders,
  type DeploymentOrbs,
  loadDeploymentOrbs,
  namedSizeDeploymentProviders,
  presentedDeploymentProviders,
} from "../../execution/deployment-orbs.js";
import {
  registeredClosedOrbProviders,
  registeredOrbsUnavailableNotice,
} from "../../execution/deployment-orbs-registration.js";
import { pauseConnectionOrbs } from "../../execution/idle-deadlines.js";
import { orbProviderConnectorsFor } from "../../execution/orb-providers.js";
import { loadRunnerProfileCatalog } from "../../execution/runner-profiles/catalog.js";
import { readBoundedJson } from "../../http/bounded-body.js";
import type { AppEnv, Bindings } from "../../http/types.js";
import { orbProvidersLogger, settingsAuditLogger } from "../../logging.js";
import { decodeD1Binding } from "../../persistence/d1-binding.js";
import {
  type ConfigEncryptionKeyring,
  loadConfigEncryptionKeyring,
} from "../../settings/config-encryption.js";
import { SettingsService } from "../../settings/service.js";
import { WorkspacePolicyService } from "../../settings/workspace-policy/service.js";
import { findPlugin, isLocalRuntime } from "../registry.js";
import { workspacePolicyLayer } from "../resolution.js";
import {
  connectionIdOf,
  decryptOrbCredentials,
  deleteConnectionStatement,
  encryptOrbCredentials,
  findConnection,
  fullSizes,
  newConnectionId,
  type OrbConnection,
  type OrbConnectionKey,
  putConnectionStatement,
  renameConnectionStatement,
} from "./connections-d1.js";
import {
  type OrbPreparation,
  type OrbProviderConnector,
  type OrbProviderConnectors,
  OrbProviderCredentialsRejected,
} from "./connector.js";
import { hiddenOrbProviders } from "./orb-provider-beta.js";
import {
  connectionMember,
  loadOrbScope,
  NOT_OFFERED,
  type OrbScopeContext,
  orbProviderRecipes,
  orbProviderSet,
  unavailableSizes,
} from "./orb-providers.js";
import {
  connectionStatus,
  lacksSizes,
  PREPARATION_STALL_MS,
  restartPreparation,
  SIZE_RECHECK_MS,
  schedulePreparation,
  servedVersion,
} from "./preparation.js";
import {
  type ExecutionProviderId,
  resolveExecutionProviders,
} from "./provider.js";

type ErrorCode = (typeof OrbProviderErrorResponseSchema.Type)["data"]["code"];

class OrbProviderFailure extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status: 400 | 403 | 503,
    readonly detail?: string,
  ) {
    super(code);
  }
}

const messages: Record<ErrorCode, string> = {
  INVALID_ORB_PROVIDER_REQUEST: "Orb provider request is invalid.",
  ORB_PROVIDER_CREDENTIALS_REJECTED: "The provider rejected these credentials.",
  ORB_PROVIDER_SETTINGS_FORBIDDEN:
    "This Orb provider settings action is not permitted.",
  ORB_PROVIDER_SETTINGS_UNAVAILABLE:
    "Orb provider settings are temporarily unavailable.",
};

interface ScopeTarget {
  /** People's and workspaces' own; a deployment's accounts are its admin's. */
  readonly scope: Exclude<OrbConnectionKey["scope"], "deployment">;
  readonly targetId: string;
  readonly canUpdate: boolean;
  readonly workspaceSlug?: WorkspaceSlug;
}

const runEffect = async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) return result.success;
  if (result.failure instanceof SettingsScopeForbidden)
    throw new OrbProviderFailure("ORB_PROVIDER_SETTINGS_FORBIDDEN", 403);
  throw new OrbProviderFailure("ORB_PROVIDER_SETTINGS_UNAVAILABLE", 503);
};

const database = (c: Context<AppEnv>) => runEffect(decodeD1Binding(c.env.DB));

const personalTarget = (c: Context<AppEnv>): ScopeTarget => ({
  scope: "personal",
  targetId: c.get("principal").userId,
  canUpdate: true,
});

const workspaceTarget = async (
  c: Context<AppEnv>,
  db: D1Database,
): Promise<ScopeTarget> => {
  const params = Schema.decodeUnknownOption(WorkspaceOrbProviderParamsSchema)({
    workspaceSlug: c.req.param("workspaceSlug"),
  });
  if (Option.isNone(params))
    throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
  const access = await runEffect(
    Effect.gen(function* () {
      const settings = yield* SettingsService;
      return yield* settings.workspace(
        c.get("principal"),
        params.value.workspaceSlug,
      );
    }).pipe(Effect.provide(workspacePolicyLayer(db))),
  );
  return {
    scope: "workspace",
    targetId: access.workspace.workspace.id,
    workspaceSlug: params.value.workspaceSlug,
    canUpdate:
      access.workspace.workspace.lifecycleState === "active" &&
      workspaceRoleHasPermission(access.workspace.role, "workspace:update"),
  };
};

const loadCatalog = (bindings: Bindings, deploymentOrbs: DeploymentOrbs) =>
  runEffect(loadRunnerProfileCatalog(bindings, deploymentOrbs));

const loadScope = async (
  db: D1Database,
  userId: string,
  projectId: string | null,
  target: ScopeTarget,
) => {
  const scope = await loadOrbScope(db, userId, projectId).catch(() => {
    throw new OrbProviderFailure("ORB_PROVIDER_SETTINGS_UNAVAILABLE", 503);
  });
  // Users belong to at most one workspace; a workspace view must be theirs.
  if (
    target.scope === "workspace" &&
    scope.memberWorkspaceId !== target.targetId
  )
    throw new OrbProviderFailure("ORB_PROVIDER_SETTINGS_FORBIDDEN", 403);
  return scope;
};

/** What a connection's list entry shows beyond its row. */
interface ConnectionContext {
  readonly recipes: ReadonlyMap<ExecutionProviderId, string>;
  readonly connectors: OrbProviderConnectors;
  readonly localRuntime: boolean;
  /** The provider's sizes, in catalog order. */
  readonly sizeIds: ReadonlyArray<RunnerProfileId>;
  readonly providerName: string;
  /** Each connection's non-secret credential fields, by connection. */
  readonly values: ReadonlyMap<OrbConnection, Readonly<Record<string, string>>>;
}

const connectionData = (
  connection: OrbConnection | undefined,
  context: ConnectionContext,
): OrbProviderConnectionData | null => {
  if (connection === undefined) return null;
  const { recipes, connectors, localRuntime, sizeIds } = context;
  const recipe = recipes.get(connection.providerId);
  const connector = connectors[connection.providerId];
  const status =
    localRuntime || recipe === undefined
      ? null
      : connectionStatus(connection, recipe);
  const offered = connection.sizes;
  const full = fullSizes(connection);
  return {
    id: connection.connectionId,
    name: connection.name ?? context.providerName,
    sizes:
      offered === null ? sizeIds : sizeIds.filter((id) => offered.includes(id)),
    values: context.values.get(connection) ?? {},
    fullSizes: sizeIds.filter((id) => full.has(id)),
    configuredAt: connection.configuredAt,
    account: connection.account,
    status,
    updating:
      status !== null &&
      status !== "ready" &&
      connector !== undefined &&
      servedVersion(connection, connector) !== null,
    progress:
      status === "preparing" && connection.recipe === recipe
        ? connection.progress
        : null,
    error: status === "failed" ? connection.error : null,
    // A size its owner left out is a choice, not a refusal.
    unavailableSizes:
      status === null
        ? []
        : unavailableSizes(
            connectionMember(connection, { recipes, connectors }),
            sizeIds,
          ).filter(({ reason }) => reason !== NOT_OFFERED),
  };
};

/**
 * Each connection's non-secret credential fields (a self-hosted server's
 * API URL), for its edit form. A key that no longer decrypts shows none.
 */
const connectionValues = async (
  bindings: Pick<Bindings, "DX_CONFIG_ENCRYPTION_KEYS">,
  db: D1Database,
  connections: ReadonlyArray<OrbConnection>,
  connectors: OrbProviderConnectors,
): Promise<ReadonlyMap<OrbConnection, Readonly<Record<string, string>>>> => {
  const shown = connections.filter(
    ({ providerId }) =>
      connectors[providerId]?.fields.some(({ secret }) => !secret) === true,
  );
  if (shown.length === 0) return new Map();
  const keyring = await runEffect(loadConfigEncryptionKeyring(bindings));
  return new Map(
    await Promise.all(
      shown.map(async (connection) => {
        const fields = (connectors[connection.providerId]?.fields ?? [])
          .filter(({ secret }) => !secret)
          .map(({ id }) => id);
        const found = await findConnection(db, connection);
        const credentials =
          found === undefined
            ? {}
            : await decryptOrbCredentials(keyring, found.stored).catch(
                () => ({}),
              );
        return [
          connection,
          Object.fromEntries(
            Object.entries(credentials).filter(([id]) => fields.includes(id)),
          ),
        ] as const;
      }),
    ),
  );
};

const listData = async (
  bindings: Bindings,
  db: D1Database,
  target: ScopeTarget,
  scope: OrbScopeContext,
  connectors: OrbProviderConnectors,
  deploymentOrbs: DeploymentOrbs,
  hiddenProviders: ReadonlySet<string>,
  /** Deployment accounts closed to the person (`registeredClosedOrbProviders`). */
  closedProviders: ReadonlySet<string>,
  /**
   * What the deployment says when no Orb can start for the person and they
   * have no own provider (`registeredOrbsUnavailableNotice`).
   */
  unavailableNotice: string | undefined,
): Promise<OrbProviderListData> => {
  const plugin = findPlugin("execution");
  const localRuntime = isLocalRuntime(bindings);
  const catalog = await loadCatalog(bindings, deploymentOrbs);
  const profiles = catalog.configuration.profiles;
  const adapters = new Set<string>(profiles.map(({ adapter }) => adapter));
  const deploymentProviders = resolveExecutionProviders(bindings);
  const envNamed = namedSizeDeploymentProviders(bindings, deploymentOrbs);
  const accountNamed = accountDeploymentProviders(deploymentOrbs);
  const recipes = await orbProviderRecipes(connectors);
  const own = target.scope === "personal" ? scope.personal : scope.workspace;
  const shownWorkspace = target.scope === "personal" ? scope.workspace : [];
  const values = await connectionValues(
    bindings,
    db,
    [...own, ...shownWorkspace],
    connectors,
  );
  const providers: Array<OrbProviderData> = (plugin?.providers ?? []).flatMap(
    (provider) => {
      const id = provider.id as ExecutionProviderId;
      // A beta provider the person has not turned on is not listed, nor a
      // deployment account closed to them unless they can connect their own.
      if (
        hiddenProviders.has(id) ||
        (closedProviders.has(id) &&
          (isDeploymentOnlyOrbProvider(id) || connectors[id] === undefined))
      )
        return [];
      // A deployment account the deployment presents under its own name
      // is offered in the Orb picker, not listed under the provider here.
      // Its named sizes run only under the deployment's own name; its own
      // sizes on the deployment's secret are listed here, as `orbProviderSet`
      // offers them.
      const deployment =
        deploymentProviders.some(({ providerId }) => providerId === id) &&
        !envNamed.has(id) &&
        !(
          deploymentOrbs[id]?.displayName !== undefined && !accountNamed.has(id)
        );
      // A deployment-only provider takes no one's own account: its connector
      // prepares the deployment's.
      const connector = isDeploymentOnlyOrbProvider(id)
        ? undefined
        : connectors[id];
      const sizeIds = profiles
        // A deployment's named sizes never run on a person's key.
        .filter(({ adapter, runsAs }) => adapter === id && runsAs === undefined)
        .map(({ id: sizeId }) => sizeId);
      // A provider is listed when it can run a Thread here: the deployment
      // provides it, or a connection could (its sizes are in the catalog).
      // The local runtime lists connectable providers so connections can be
      // managed, though it ignores them.
      if (
        !deployment &&
        !(connector !== undefined && (localRuntime || adapters.has(id)))
      )
        return [];
      const context: ConnectionContext = {
        recipes,
        connectors,
        localRuntime,
        sizeIds,
        providerName: provider.displayName,
        values,
      };
      const ofProvider = (connections: ReadonlyArray<OrbConnection>) =>
        connections
          .filter(({ providerId }) => providerId === id)
          .flatMap((connection) => {
            const data = connectionData(connection, context);
            return data === null ? [] : [data];
          });
      const connections = ofProvider(own);
      const workspaceConnections = ofProvider(shownWorkspace);
      return [
        {
          id,
          displayName: provider.displayName,
          description:
            connector?.description ??
            "Runs Orbs on this deployment's own account.",
          fields: connector?.fields ?? [],
          sizes: profiles
            // A deployment's named sizes never run on a person's key.
            .filter(
              ({ adapter, runsAs }) => adapter === id && runsAs === undefined,
            )
            .map(({ id: sizeId, label, resources }) => ({
              id: sizeId,
              label,
              resources,
            })),
          pauseResume: provider.capabilities.includes("execution.pause-resume")
            ? (provider.pauseResumePreserves ?? null)
            : null,
          deployment,
          connection: connections[0] ?? null,
          workspaceConnection: workspaceConnections[0] ?? null,
          multipleConnections: connector?.multipleConnections === true,
          connections,
          workspaceConnections,
        },
      ];
    },
  );
  // What the deployment's admin can change about its own accounts, such as
  // how long an unused Orb is kept; a failed read keeps the fixed text.
  const loadedDescriptions = new Map<string, string>();
  for (const [providerId, settings] of Object.entries(deploymentOrbs)) {
    const description = await settings?.loadPresentation?.(bindings).then(
      (presentation) => presentation.description,
      () => undefined,
    );
    if (description !== undefined)
      loadedDescriptions.set(providerId, description);
  }
  const resolved = orbProviderSet({
    closedProviders,
    deploymentProviders,
    profileAdapters: adapters,
    personal: scope.personal,
    workspace: scope.workspace,
    projectWorkspaceId: scope.projectWorkspaceId,
    policy: scope.policy,
    localRuntime,
    connectors,
    recipes,
    hiddenProviders,
    presentedDeployment: presentedDeploymentProviders(bindings, deploymentOrbs),
    namedSizeProviders: envNamed,
    accountProviders: accountNamed,
  });
  return {
    scope: target.scope,
    canUpdate: target.canUpdate,
    localRuntime,
    ...(resolved.length === 0 && unavailableNotice !== undefined
      ? { unavailableNotice }
      : {}),
    providers,
    personalKeysOnWorkspaceProjects:
      scope.memberWorkspaceId === null
        ? null
        : {
            allowed:
              scope.policy?.allowPersonalPluginOverrides === true &&
              scope.policy.allowPersonalExecutionOverrides,
            pluginOverridesAllowed:
              scope.policy?.allowPersonalPluginOverrides ?? true,
            executionOverridesAllowed:
              scope.policy?.allowPersonalExecutionOverrides ?? false,
          },
    resolved: resolved.map((member) => {
      const presented =
        member.scope === "deployment"
          ? deploymentOrbs[member.providerId]
          : undefined;
      const description =
        member.scope === "deployment"
          ? (loadedDescriptions.get(member.providerId) ??
            presented?.description)
          : undefined;
      return {
        providerId: member.providerId,
        scope: member.scope,
        account: member.account,
        status: member.status,
        // Only a provider that takes several connections names them.
        ...(member.connectionId === undefined ||
        connectors[member.providerId]?.multipleConnections !== true
          ? {}
          : {
              connectionId: member.connectionId,
              connectionName:
                member.name ??
                plugin?.providers.find(({ id }) => id === member.providerId)
                  ?.displayName ??
                member.providerId,
            }),
        ...(member.full === undefined || member.full.size === 0
          ? {}
          : { fullSizes: [...member.full] as Array<RunnerProfileId> }),
        ...(member.namedSizes === true ? { namedSizes: true as const } : {}),
        ...(presented?.displayName === undefined
          ? {}
          : { displayName: presented.displayName }),
        ...(description === undefined ? {} : { description }),
        unavailableSizes: unavailableSizes(
          member,
          profiles
            // Each account counts only the sizes it runs.
            .filter(
              ({ adapter, runsAs }) =>
                adapter === member.providerId &&
                (runsAs !== undefined) === (member.namedSizes === true),
            )
            .map(({ id }) => id),
        ),
      };
    }),
  };
};

/**
 * Preparation runs in its own object; a read only restarts one that has
 * not stepped for a while (or whose recipe changed), so a lost alarm never
 * leaves a connection preparing forever.
 */
const resumeStalledPreparations = async (
  bindings: Bindings,
  db: D1Database,
  scope: OrbScopeContext,
  recipes: ReadonlyMap<ExecutionProviderId, string>,
  connectors: OrbProviderConnectors,
) => {
  const stalledBefore = Date.now() - PREPARATION_STALL_MS;
  const recheckBefore = Date.now() - SIZE_RECHECK_MS;
  await Promise.all(
    [...scope.personal, ...scope.workspace].flatMap((connection) => {
      const recipe = recipes.get(connection.providerId);
      const connector = connectors[connection.providerId];
      if (recipe === undefined || connector === undefined) return [];
      const stalled =
        connection.recipe !== recipe ||
        (connection.status === "preparing" &&
          Date.parse(connection.updatedAt) < stalledBefore);
      // A plan may have been upgraded since sizes were refused.
      const recheck =
        !stalled &&
        lacksSizes(connection, connector) &&
        Date.parse(connection.updatedAt) < recheckBefore;
      if (recheck)
        return [
          restartPreparation(db, connection, connector)
            .then((restarted) =>
              restarted ? schedulePreparation(bindings, connection) : undefined,
            )
            .catch(() => {
              orbProvidersLogger.warn("Orb size recheck could not start.", {
                event: "orb_size_recheck_failed",
                provider: connection.providerId,
              });
            }),
        ];
      return stalled
        ? [
            schedulePreparation(bindings, connection).catch(() => {
              orbProvidersLogger.warn("Orb preparation could not resume.", {
                event: "orb_preparation_resume_failed",
                provider: connection.providerId,
              });
            }),
          ]
        : [];
    }),
  );
};

const audit = (
  c: Context<AppEnv>,
  target: ScopeTarget,
  action: string,
  outcome: "success" | "rejected",
) =>
  settingsAuditLogger.info("Settings mutation audited.", {
    event: "settings_mutation_audited",
    action,
    scope: target.scope,
    outcome,
    requestId: c.get("requestId"),
    userId: c.get("principal").userId,
    pluginId: "execution",
    ...(target.scope === "workspace" ? { workspaceId: target.targetId } : {}),
  });

const respond = (c: Context<AppEnv>, run: () => Promise<OrbProviderListData>) =>
  run().then(
    (data) =>
      c.json(
        Schema.encodeUnknownSync(OrbProviderListResponseSchema)({
          status: "success",
          data,
        }),
        200,
      ),
    (error: unknown) => {
      const failure =
        error instanceof OrbProviderFailure
          ? error
          : new OrbProviderFailure("ORB_PROVIDER_SETTINGS_UNAVAILABLE", 503);
      if (!(error instanceof OrbProviderFailure))
        orbProvidersLogger.error("Orb provider settings request failed.", {
          event: "orb_provider_settings_failed",
          requestId: c.get("requestId"),
          error: error instanceof Error ? error.name : "unknown",
        });
      return c.json(
        Schema.encodeUnknownSync(OrbProviderErrorResponseSchema)({
          status: "error",
          data: {
            code: failure.code,
            message: messages[failure.code],
            requestId: c.get("requestId"),
            ...(failure.detail === undefined ? {} : { detail: failure.detail }),
          },
        } as never),
        failure.status,
      );
    },
  );

// An Orb provider connection or policy body: up to 16 credential fields
// of at most 4 KiB each, and a few settings.
const MAX_ORB_PROVIDER_REQUEST_BYTES = 128 * 1024;

const decodeBody = async <S extends Schema.Top>(
  c: Context<AppEnv>,
  schema: S & { readonly DecodingServices: never },
): Promise<S["Type"]> => {
  try {
    return Schema.decodeUnknownSync(schema)(
      await readBoundedJson(c.req.raw, MAX_ORB_PROVIDER_REQUEST_BYTES),
    );
  } catch {
    throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
  }
};

/**
 * The connectable provider a request names. Only a provider with a
 * connector takes credentials, and only where the catalog has its sizes
 * (the local runtime keeps the connection but ignores it).
 */
const connectableProvider = async (
  c: Context<AppEnv>,
  connectors: OrbProviderConnectors,
  /** Refuse a beta provider the person has not turned on. */
  offeredOnly = false,
): Promise<OrbProviderConnector> => {
  const params = Schema.decodeUnknownOption(OrbProviderParamsSchema)({
    providerId: c.req.param("providerId"),
  });
  const connector = Option.isNone(params)
    ? undefined
    : connectors[params.value.providerId];
  if (
    connector === undefined ||
    // Only the deployment's own account runs it (`deploymentOnly`).
    isDeploymentOnlyOrbProvider(connector.providerId) ||
    (!isLocalRuntime(c.env) &&
      !(
        await runEffect(loadRunnerProfileCatalog(c.env))
      ).configuration.profiles.some(
        ({ adapter }) => adapter === connector.providerId,
      ))
  )
    throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
  if (
    offeredOnly &&
    (await hiddenOrbProviders(c.env, c.get("principal"))).has(
      connector.providerId,
    )
  )
    throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
  return connector;
};

/**
 * The connector's generated credentials: the ones this connection already
 * has, else new ones.
 */
const generatedCredentials = async (
  keyring: ConfigEncryptionKeyring,
  found: Awaited<ReturnType<typeof findConnection>>,
  connector: OrbProviderConnector,
): Promise<Record<string, string>> => {
  const generators = Object.entries(connector.generatedFields ?? {});
  if (generators.length === 0) return {};
  const current =
    found === undefined
      ? {}
      : await decryptOrbCredentials(keyring, found.stored).catch(() => ({}));
  return Object.fromEntries(
    generators.map(([id, generate]) => [
      id,
      (current as Record<string, string | undefined>)[id] ?? generate(),
    ]),
  );
};

/**
 * Pauses the Orbs running on a connection that is being removed, with its
 * own credentials. A key that no longer decrypts, or a provider that
 * pauses its Orbs by itself, pauses nothing; a failure never blocks the
 * removal.
 */
const pauseOrbsOnRemovedConnection = async (
  bindings: Bindings,
  db: D1Database,
  key: OrbConnectionKey,
  connector: OrbProviderConnector,
) => {
  const pause = connector.pause;
  if (pause === undefined || key.scope === "deployment") return;
  const found = await findConnection(db, key);
  if (found === undefined) return;
  try {
    const keyring = await runEffect(loadConfigEncryptionKeyring(bindings));
    const credentials = await decryptOrbCredentials(keyring, found.stored);
    await pauseConnectionOrbs(
      db,
      {
        scope: key.scope,
        targetId: key.targetId,
        providerId: key.providerId,
        connectionId: connectionIdOf(key),
      },
      (sandboxId) => pause(credentials, sandboxId),
    );
  } catch (cause) {
    orbProvidersLogger.warn("A removed key's Orbs could not be paused.", {
      event: "orb_connection_removal_pause_failed",
      providerId: key.providerId,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  }
};

const providerDisplayName = (connector: OrbProviderConnector) =>
  findPlugin("execution")?.providers.find(
    ({ id }) => id === connector.providerId,
  )?.displayName ?? connector.providerId;

/**
 * A new connection's name when its person gave none: a self-hosted
 * server's host (its URL field), else the provider's name.
 */
const defaultConnectionName = (
  connector: OrbProviderConnector,
  credentials: Readonly<Record<string, string>>,
) => {
  for (const { id, secret } of connector.fields) {
    const value = credentials[id];
    if (secret || value === undefined || !URL.canParse(value)) continue;
    const host = new URL(value).host;
    if (host.length > 0) return host.slice(0, 64);
  }
  return providerDisplayName(connector);
};

/** `name`, numbered when another connection of the provider has it. */
const freeConnectionName = (
  connections: ReadonlyArray<OrbConnection>,
  providerName: string,
  name: string,
) => {
  const taken = new Set(
    connections.map((connection) =>
      (connection.name ?? providerName).toLowerCase(),
    ),
  );
  for (let number = 1; ; number += 1) {
    const candidate = number === 1 ? name : `${name.slice(0, 60)} ${number}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
};

/** Saved in the local runtime, which never reaches the provider. */
const unpreparedConnection: OrbPreparation = {
  status: "preparing",
  account: null,
  state: {},
  progress: null,
  error: null,
};

export interface OrbProviderRouteOptions {
  readonly connectors?: OrbProviderConnectors;
  /** How the deployment presents its own accounts; tests pass their own. */
  readonly deploymentOrbs?: DeploymentOrbs;
  /** Which of them are closed to a person; tests pass their own. */
  readonly closedOrbProviders?: typeof registeredClosedOrbProviders;
}

const mount = (
  router: Hono<AppEnv>,
  resolveTarget: (c: Context<AppEnv>, db: D1Database) => Promise<ScopeTarget>,
  options: OrbProviderRouteOptions,
) => {
  const connectorsOf = (c: Context<AppEnv>) =>
    options.connectors ?? orbProviderConnectorsFor(c.env);
  // How the deployment presents its accounts, read per request: its admin
  // can change which accounts run its named sizes.
  const presentation = (bindings: Bindings) =>
    options.deploymentOrbs === undefined
      ? loadDeploymentOrbs(bindings)
      : Promise.resolve(options.deploymentOrbs);
  const closedOrbProviders =
    options.closedOrbProviders ?? registeredClosedOrbProviders;

  router.get("/", (c) =>
    respond(c, async () => {
      const query = Schema.decodeUnknownOption(OrbProviderListQuerySchema)({
        ...(c.req.query("projectId") === undefined
          ? {}
          : { projectId: c.req.query("projectId") }),
      });
      if (Option.isNone(query))
        throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
      const db = await database(c);
      const target = await resolveTarget(c, db);
      const userId = c.get("principal").userId;
      const scope = await loadScope(
        db,
        userId,
        query.value.projectId ?? null,
        target,
      );
      await resumeStalledPreparations(
        c.env,
        db,
        scope,
        await orbProviderRecipes(connectorsOf(c)),
        connectorsOf(c),
      );
      return listData(
        c.env,
        db,
        target,
        scope,
        connectorsOf(c),
        await presentation(c.env),
        await hiddenOrbProviders(c.env, c.get("principal")),
        await closedOrbProviders(c.env, c.get("principal").userId),
        await registeredOrbsUnavailableNotice(c.env, c.get("principal").userId),
      );
    }),
  );

  /** The list after a change, as every mutation answers. */
  const listAfter = async (
    c: Context<AppEnv>,
    db: D1Database,
    target: ScopeTarget,
  ) =>
    listData(
      c.env,
      db,
      target,
      await loadScope(db, c.get("principal").userId, null, target),
      connectorsOf(c),
      await presentation(c.env),
      await hiddenOrbProviders(c.env, c.get("principal")),
      await closedOrbProviders(c.env, c.get("principal").userId),
      await registeredOrbsUnavailableNotice(c.env, c.get("principal").userId),
    );

  /** The scope a mutation acts in, refused unless its person may change it. */
  const mutationTarget = async (
    c: Context<AppEnv>,
    db: D1Database,
    action: string,
  ) => {
    const target = await resolveTarget(c, db);
    const scope = await loadScope(db, c.get("principal").userId, null, target);
    if (!target.canUpdate) {
      audit(c, target, action, "rejected");
      throw new OrbProviderFailure("ORB_PROVIDER_SETTINGS_FORBIDDEN", 403);
    }
    return { target, scope };
  };

  /**
   * Saves a connection's credentials, name, and sizes: the provider verifies
   * the credentials in this request, then the connection's object prepares
   * the account for the sizes it offers.
   */
  const saveConnection = async (
    c: Context<AppEnv>,
    db: D1Database,
    target: ScopeTarget,
    connector: OrbProviderConnector,
    key: OrbConnectionKey,
    input: {
      readonly credentials: Readonly<Record<string, string>>;
      /** A secret field left out keeps its saved value. */
      readonly keepSecrets: boolean;
      readonly existing: Awaited<ReturnType<typeof findConnection>>;
      readonly name: string | null;
      readonly sizes: ReadonlyArray<string> | null;
      /**
       * Adds the connection: when its key is taken meanwhile (two first
       * Adds at once), it is saved under `retryKey` instead of replacing it.
       */
      readonly retryKey?: OrbConnectionKey;
    },
  ) => {
    const keyring = await runEffect(loadConfigEncryptionKeyring(c.env));
    const saved =
      input.existing === undefined
        ? {}
        : await decryptOrbCredentials(keyring, input.existing.stored).catch(
            () => ({}),
          );
    // A saved secret is sent only where it was saved: a change to a
    // non-secret field (a self-hosted server's API URL, set, changed, or
    // cleared) needs the secret again, or the key would reach a server its
    // owner never chose.
    const sameServer = connector.fields.every(
      ({ id, secret }) =>
        secret ||
        input.credentials[id] ===
          (saved as Record<string, string | undefined>)[id],
    );
    const kept = Object.fromEntries(
      connector.fields.flatMap(({ id, secret }) => {
        const value = (saved as Record<string, string | undefined>)[id];
        return input.keepSecrets &&
          sameServer &&
          secret &&
          value !== undefined &&
          !(id in input.credentials)
          ? [[id, value] as const]
          : [];
      }),
    );
    const credentials = {
      ...kept,
      ...input.credentials,
      ...(await generatedCredentials(keyring, input.existing, connector)),
    };
    // The provider's fields only, each required one filled in.
    const fieldIds = connector.fields.map(({ id }) => id);
    const submitted = Object.keys(credentials).filter(
      (id) => !(id in (connector.generatedFields ?? {})),
    );
    if (
      !submitted.every((id) => fieldIds.includes(id)) ||
      !connector.fields.every(
        ({ id, optional }) => optional === true || submitted.includes(id),
      )
    )
      throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
    const localRuntime = isLocalRuntime(c.env);
    let preparation = unpreparedConnection;
    const recipe = localRuntime ? null : await connector.recipe();
    if (recipe !== null)
      try {
        preparation = await connector.start(
          credentials,
          recipe,
          input.sizes === null ? {} : { sizes: input.sizes },
        );
      } catch (cause) {
        if (cause instanceof OrbProviderCredentialsRejected) {
          audit(c, target, "orb-provider.connection.set", "rejected");
          throw new OrbProviderFailure(
            "ORB_PROVIDER_CREDENTIALS_REJECTED",
            400,
            cause.detail,
          );
        }
        orbProvidersLogger.warn("Orb provider verification failed.", {
          event: "orb_connection_start_failed",
          scope: target.scope,
          provider: connector.providerId,
          error:
            cause instanceof Error ? cause.message.slice(0, 200) : "unknown",
        });
        throw new OrbProviderFailure("ORB_PROVIDER_SETTINGS_UNAVAILABLE", 503);
      }
    // New credentials for the same account keep the version new Threads
    // use until these are ready (a token rotation stops nothing).
    const existing = input.existing;
    const served =
      existing === undefined ||
      preparation.status === "ready" ||
      existing.connection.account === null ||
      existing.connection.account !== preparation.account
        ? null
        : servedVersion(existing.connection, connector);
    const put = async (saving: OrbConnectionKey) =>
      (
        await putConnectionStatement(db, saving, {
          envelope: await encryptOrbCredentials(keyring, saving, credentials),
          configuredAt: new Date().toISOString(),
          recipe,
          preparation,
          served,
          name: input.name,
          sizes: input.sizes,
          onlyNew: input.retryKey !== undefined,
        }).run()
      ).meta.changes === 1;
    let savedKey = key;
    if (!(await put(key))) {
      if (input.retryKey === undefined || !(await put(input.retryKey)))
        throw new OrbProviderFailure("ORB_PROVIDER_SETTINGS_UNAVAILABLE", 503);
      savedKey = input.retryKey;
    }
    if (preparation.status === "preparing")
      await schedulePreparation(c.env, savedKey);
    audit(c, target, "orb-provider.connection.set", "success");
  };

  /**
   * The sizes a request offers, checked against the provider's: null (every
   * size) when it names none or names them all.
   */
  const offeredSizes = async (
    c: Context<AppEnv>,
    connector: OrbProviderConnector,
    sizes: ReadonlyArray<string> | undefined,
  ): Promise<ReadonlyArray<string> | null | undefined> => {
    if (sizes === undefined) return undefined;
    if (connector.multipleConnections !== true)
      throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
    const providerSizes = (
      await runEffect(loadRunnerProfileCatalog(c.env))
    ).configuration.profiles
      .filter(
        ({ adapter, runsAs }) =>
          adapter === connector.providerId && runsAs === undefined,
      )
      .map(({ id }) => id as string);
    if (!sizes.every((size) => providerSizes.includes(size)))
      throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
    return providerSizes.every((size) => sizes.includes(size))
      ? null
      : providerSizes.filter((size) => sizes.includes(size));
  };

  /** Two connections of one provider in a scope never share a name. */
  const assertNameFree = (
    scope: OrbScopeContext,
    target: ScopeTarget,
    connector: OrbProviderConnector,
    name: string,
    connectionId: string | undefined,
  ) => {
    const providerName = providerDisplayName(connector);
    const taken = (
      target.scope === "personal" ? scope.personal : scope.workspace
    )
      .filter(
        (connection) =>
          connection.providerId === connector.providerId &&
          connection.connectionId !== connectionId,
      )
      .some(
        (connection) =>
          (connection.name ?? providerName).toLowerCase() ===
          name.toLowerCase(),
      );
    if (taken)
      throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
  };

  /** The connection a named-connection route addresses. */
  const connectionParams = (c: Context<AppEnv>) => {
    const params = Schema.decodeUnknownOption(
      OrbProviderConnectionParamsSchema,
    )({
      providerId: c.req.param("providerId"),
      connectionId: c.req.param("connectionId"),
    });
    if (Option.isNone(params))
      throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
    return params.value.connectionId;
  };

  /** Saves the scope's first connection (the one every scope had before names). */
  router.put("/:providerId/connection", (c) =>
    respond(c, async () => {
      const body = await decodeBody(c, SetOrbProviderConnectionRequestSchema);
      const db = await database(c);
      const { target } = await mutationTarget(
        c,
        db,
        "orb-provider.connection.set",
      );
      const connector = await connectableProvider(c, connectorsOf(c), true);
      const key: OrbConnectionKey = {
        scope: target.scope,
        targetId: target.targetId,
        providerId: connector.providerId,
      };
      const existing = await findConnection(db, key);
      // This route replaces the credentials: every field as submitted.
      await saveConnection(c, db, target, connector, key, {
        credentials: body.credentials,
        keepSecrets: false,
        existing,
        name: existing?.connection.name ?? null,
        sizes: existing?.connection.sizes ?? null,
      });
      return listAfter(c, db, target);
    }),
  );

  /** Adds a connection of a provider a scope can connect more than once. */
  router.post("/:providerId/connections", (c) =>
    respond(c, async () => {
      const body = await decodeBody(
        c,
        CreateOrbProviderConnectionRequestSchema,
      );
      const db = await database(c);
      const { target, scope } = await mutationTarget(
        c,
        db,
        "orb-provider.connection.set",
      );
      const connector = await connectableProvider(c, connectorsOf(c), true);
      const own = (
        target.scope === "personal" ? scope.personal : scope.workspace
      ).filter(({ providerId }) => providerId === connector.providerId);
      // Only a provider that takes several adds a second one; a scope's
      // first connection keeps the provider's ID, as before names.
      if (own.length > 0 && connector.multipleConnections !== true)
        throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
      const first = !own.some(
        ({ connectionId }) => connectionId === connector.providerId,
      );
      const owner = {
        scope: target.scope,
        targetId: target.targetId,
        providerId: connector.providerId,
      };
      const generated: OrbConnectionKey = {
        ...owner,
        connectionId: newConnectionId(),
      };
      const key: OrbConnectionKey = first
        ? { ...owner, connectionId: connector.providerId }
        : generated;
      const name =
        body.name ??
        freeConnectionName(
          own,
          providerDisplayName(connector),
          defaultConnectionName(connector, body.credentials),
        );
      assertNameFree(scope, target, connector, name, undefined);
      await saveConnection(c, db, target, connector, key, {
        credentials: body.credentials,
        keepSecrets: false,
        existing: undefined,
        name,
        sizes: (await offeredSizes(c, connector, body.sizes)) ?? null,
        // Never replaces a connection: another first Add that won takes
        // the provider's ID, and this one gets its own.
        retryKey: generated,
      });
      return listAfter(c, db, target);
    }),
  );

  /**
   * Changes a connection: new credentials or sizes prepare it again, while
   * its Threads keep the version they pinned; a new name alone does not.
   */
  router.put("/:providerId/connections/:connectionId", (c) =>
    respond(c, async () => {
      const body = await decodeBody(
        c,
        UpdateOrbProviderConnectionRequestSchema,
      );
      const db = await database(c);
      const { target, scope } = await mutationTarget(
        c,
        db,
        "orb-provider.connection.set",
      );
      const connector = await connectableProvider(c, connectorsOf(c), true);
      const key: OrbConnectionKey = {
        scope: target.scope,
        targetId: target.targetId,
        providerId: connector.providerId,
        connectionId: connectionParams(c),
      };
      const existing = await findConnection(db, key);
      if (existing === undefined)
        throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
      if (body.name !== undefined)
        assertNameFree(scope, target, connector, body.name, key.connectionId);
      const name =
        body.name === undefined ? existing.connection.name : body.name;
      const sizes = await offeredSizes(c, connector, body.sizes);
      const sameSizes =
        sizes === undefined ||
        JSON.stringify(sizes) === JSON.stringify(existing.connection.sizes);
      if (body.credentials === undefined && sameSizes) {
        await renameConnectionStatement(db, key, name).run();
        audit(c, target, "orb-provider.connection.rename", "success");
        return listAfter(c, db, target);
      }
      const keyring = await runEffect(loadConfigEncryptionKeyring(c.env));
      // Without new credentials the saved ones prepare the new sizes.
      const credentials =
        body.credentials ??
        (await decryptOrbCredentials(keyring, existing.stored).catch(() => {
          throw new OrbProviderFailure("INVALID_ORB_PROVIDER_REQUEST", 400);
        }));
      await saveConnection(c, db, target, connector, key, {
        credentials,
        keepSecrets: true,
        existing,
        name,
        sizes: sizes === undefined ? existing.connection.sizes : sizes,
      });
      return listAfter(c, db, target);
    }),
  );

  /** Prepares a failed connection again with the credentials it has. */
  const retry = (c: Context<AppEnv>, connectionId: string | undefined) =>
    respond(c, async () => {
      const db = await database(c);
      const { target } = await mutationTarget(
        c,
        db,
        "orb-provider.connection.retry",
      );
      const connector = await connectableProvider(c, connectorsOf(c), true);
      const key: OrbConnectionKey = {
        scope: target.scope,
        targetId: target.targetId,
        providerId: connector.providerId,
        ...(connectionId === undefined ? {} : { connectionId }),
      };
      // A failed connection prepares again; so does a ready one whose
      // account could not run every size (Check again after a plan
      // upgrade), which keeps serving its sizes meanwhile.
      const found = await findConnection(db, key);
      const connection = found?.connection;
      if (
        connection !== undefined &&
        (connection.status === "failed" || lacksSizes(connection, connector)) &&
        (await restartPreparation(db, connection, connector))
      )
        await schedulePreparation(c.env, key);
      audit(c, target, "orb-provider.connection.retry", "success");
      return listAfter(c, db, target);
    });
  router.post("/:providerId/connection/retry", (c) => retry(c, undefined));
  router.post("/:providerId/connections/:connectionId/retry", (c) =>
    retry(c, connectionParams(c)),
  );

  const remove = (c: Context<AppEnv>, connectionId: string | undefined) =>
    respond(c, async () => {
      const db = await database(c);
      const { target } = await mutationTarget(
        c,
        db,
        "orb-provider.connection.delete",
      );
      const connector = await connectableProvider(c, connectorsOf(c));
      const key: OrbConnectionKey = {
        scope: target.scope,
        targetId: target.targetId,
        providerId: connector.providerId,
        ...(connectionId === undefined ? {} : { connectionId }),
      };
      // Orbs still running on this key are paused with it now: once it is
      // gone nothing can pause them, and the provider bills them on.
      await pauseOrbsOnRemovedConnection(c.env, db, key, connector);
      // Threads pinned to this connection fail closed from their next
      // operation; what preparation made stays in the owner's account.
      await deleteConnectionStatement(db, key).run();
      audit(c, target, "orb-provider.connection.delete", "success");
      return listAfter(c, db, target);
    });
  router.delete("/:providerId/connection", (c) => remove(c, undefined));
  router.delete("/:providerId/connections/:connectionId", (c) =>
    remove(c, connectionParams(c)),
  );
};

export const makePersonalOrbProviderRoutes = (
  options: OrbProviderRouteOptions = {},
) => {
  const router = new Hono<AppEnv>();
  mount(router, async (c) => personalTarget(c), options);
  return router;
};

export const makeWorkspaceOrbProviderRoutes = (
  options: OrbProviderRouteOptions = {},
) => {
  const router = new Hono<AppEnv>();
  const connectorsOf = (c: Context<AppEnv>) =>
    options.connectors ?? orbProviderConnectorsFor(c.env);
  // How the deployment presents its accounts, read per request: its admin
  // can change which accounts run its named sizes.
  const presentation = (bindings: Bindings) =>
    options.deploymentOrbs === undefined
      ? loadDeploymentOrbs(bindings)
      : Promise.resolve(options.deploymentOrbs);
  const closedOrbProviders =
    options.closedOrbProviders ?? registeredClosedOrbProviders;
  /**
   * The workspace's explicit opt-in for members' own Orb connections on
   * workspace projects, written through WorkspacePolicyService so revision,
   * audit, and permission checks stay in one owner. It applies together
   * with the general plugin flag.
   */
  router.put("/policy", (c) =>
    respond(c, async () => {
      const body = await decodeBody(c, SetOrbProviderPolicyRequestSchema);
      const db = await database(c);
      const target = await workspaceTarget(c, db);
      const principal: Principal = c.get("principal");
      const slug = target.workspaceSlug as WorkspaceSlug;
      await runEffect(
        Effect.gen(function* () {
          const policies = yield* WorkspacePolicyService;
          const current = yield* policies.get(principal, slug);
          if (
            current.canUpdate &&
            current.policy.restrictions.allowPersonalExecutionOverrides ===
              body.allowPersonalKeysOnWorkspaceProjects
          )
            return;
          yield* policies.update(
            principal,
            slug,
            {
              restrictions: {
                ...current.policy.restrictions,
                allowPersonalExecutionOverrides:
                  body.allowPersonalKeysOnWorkspaceProjects,
              },
            },
            current.policy.revision,
            [],
            c.get("requestId"),
          );
        }).pipe(Effect.provide(workspacePolicyLayer(db))),
      );
      return listData(
        c.env,
        db,
        target,
        await loadScope(db, principal.userId, null, target),
        connectorsOf(c),
        await presentation(c.env),
        await hiddenOrbProviders(c.env, c.get("principal")),
        await closedOrbProviders(c.env, c.get("principal").userId),
        await registeredOrbsUnavailableNotice(c.env, c.get("principal").userId),
      );
    }),
  );
  mount(router, workspaceTarget, options);
  return router;
};

export const personalOrbProviderRoutes = makePersonalOrbProviderRoutes();
export const workspaceOrbProviderRoutes = makeWorkspaceOrbProviderRoutes();
