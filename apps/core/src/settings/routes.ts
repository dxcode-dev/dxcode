import {
  type DictationProviderData,
  GetSettingsContextForbiddenResponseSchema,
  GetSettingsContextPersistenceUnavailableResponseSchema,
  GetSettingsContextResponseSchema,
} from "@dx/api";
import {
  type BundledPluginId,
  NEW_SHELL_FEATURE_ID,
  SERVER_TRANSCRIPT_FEATURE_ID,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { Effect, Layer, Match, Result, Schema } from "effect";
import { type Context, Hono } from "hono";
import { personalTimeZoneRoutes } from "../automations/routes.js";
import { avatarUrl } from "../avatars/storage.js";
import {
  personalDictationVocabularyRoutes,
  workspaceDictationVocabularyRoutes,
} from "../dictation/vocabulary.js";
import { feedbackWidgetEmbedRoutes } from "../feedback-widget/embed-routes.js";
import type { AppEnv } from "../http/types.js";
import { realtimeKitAccess } from "../huddles/realtimekit.js";
import { authorizationLogger, dictationLogger } from "../logging.js";
import { mailboxFor } from "../mail/config.js";
import {
  notificationPreferenceRoutes,
  workspaceNotificationLimitsRoutes,
} from "../notifications/notifications.js";
import { personalOrbUsageRoutes } from "../orb-usage/routes.js";
import { decodeD1Binding } from "../persistence/d1-binding.js";
import {
  personalOrbProviderRoutes,
  workspaceOrbProviderRoutes,
} from "../plugins/execution/orb-provider-routes.js";
import {
  type ResolvedCapabilities,
  resolveCapabilities,
} from "../plugins/resolution.js";
import {
  personalFirstPartyPluginRoutes,
  workspaceFirstPartyPluginRoutes,
} from "../plugins/routes.js";
import {
  personalPluginOrbRoutes,
  pluginPluginOrbRoutes,
  workspacePluginOrbRoutes,
} from "../plugins/services/orb-choice.js";
import { dictationFrom } from "../plugins/speech/speech.js";
import { portalConfiguration } from "../portals/host.js";
import { personalRunnerRoutes } from "../runners/routes.js";
import { spaceAgentModelRoutes } from "../spaces/agent-model.js";
import { requireSpaces, spacesEnabled } from "../spaces/availability.js";
import {
  personalSpaceCoordinatorOrbRoutes,
  workspaceSpaceCoordinatorOrbRoutes,
} from "../spaces/coordinator-orb.js";
import { clefAvailable } from "../workers-ai/clef.js";
import { personalAccountRoutes } from "./account/routes.js";
import { personalAgentInstructionsRoutes } from "./agent-instructions/routes.js";
import { workspaceApplicationRoutes } from "./applications/routes.js";
import {
  personalEnvironmentVariableRoutes,
  workspaceEnvironmentVariableRoutes,
} from "./environment-variables/routes.js";
import { personalSwitches } from "./experimental-features/personal-switches.js";
import { personalExperimentalFeaturesRoutes } from "./experimental-features/routes.js";
import { personalIntegrationRoutes } from "./integrations/routes.js";
import { personalSigningKeyRoutes } from "./keys/routes.js";
import {
  personalMcpServerRoutes,
  workspaceMcpServerRoutes,
} from "./mcp-servers/routes.js";
import { workspaceMemberRoutes } from "./members/routes.js";
import {
  personalModelRoutingRoutes,
  workspaceModelRoutingRoutes,
} from "./model-routing/routes.js";
import { personalModelSubscriptionRoutes } from "./model-subscriptions/routes.js";
import { limitOrbProviderConnectionSaves } from "./orb-provider-connection-budget.js";
import {
  personalPluginBundleRoutes,
  workspacePluginBundleRoutes,
} from "./plugins/bundles/routes.js";
import {
  personalPluginCatalogRoutes,
  workspacePluginCatalogRoutes,
} from "./plugins/catalogs/routes.js";
import {
  personalProjectDefaultsRoutes,
  workspaceProjectDefaultsRoutes,
} from "./project-defaults/routes.js";
import { personalSecurityRoutes } from "./security/routes.js";
import { type SettingsAccessContext, SettingsService } from "./service.js";
import { personalSkillRoutes, workspaceSkillRoutes } from "./skills/routes.js";
import {
  personalPluginTriggerRoutes,
  workspacePluginTriggerRoutes,
} from "./triggers/routes.js";
import { personalUsageRoutes } from "./usage/routes.js";
import { workspaceUsageRoutes } from "./usage/workspace-routes.js";
import { WorkspaceRepositoryD1 } from "./workspace/repository-d1.js";
import { workspaceProfileRoutes } from "./workspace/routes.js";
import { workspaceAgentInstructionsRoutes } from "./workspace-agent-instructions/routes.js";
import { workspacePolicyRoutes } from "./workspace-policy/routes.js";

const responseData = (
  access: SettingsAccessContext,
  dictation: DictationProviderData | undefined,
  portalDomain: string | undefined,
  composerQuickActions: boolean,
  huddle: boolean,
  mailDomain: string | undefined,
  spaces: boolean,
  serverTranscript: boolean,
  newShell: boolean,
  pluginsOff: ReadonlyArray<BundledPluginId>,
) => ({
  activeScope: access.activeScope,
  dictationAvailable: dictation !== undefined,
  ...(pluginsOff.length > 0 ? { pluginsOff } : {}),
  // Only when the deployment offers them.
  ...(composerQuickActions ? { composerQuickActions } : {}),
  ...(huddle ? { huddle } : {}),
  ...(spaces ? { spaces } : {}),
  ...(serverTranscript ? { serverTranscript } : {}),
  ...(newShell ? { newShell } : {}),
  ...(dictation === undefined ? {} : { dictation }),
  ...(portalDomain === undefined ? {} : { portalDomain }),
  ...(mailDomain === undefined ? {} : { mailDomain }),
  workspace:
    access.workspace === undefined
      ? undefined
      : {
          id: access.workspace.workspace.id,
          displayName: access.workspace.workspace.displayName,
          shortName: access.workspace.workspace.shortName,
          lifecycleState: access.workspace.workspace.lifecycleState,
          revision: access.workspace.workspace.revision,
          role: access.workspace.role,
          ...(access.workspace.workspace.avatarKey === undefined
            ? {}
            : {
                avatarUrl: avatarUrl(access.workspace.workspace.avatarKey),
              }),
        },
});

const handlePersonalSettingsContext = async (context: Context<AppEnv>) => {
  const requestId = context.get("requestId");
  const operation = Effect.gen(function* () {
    const db = yield* decodeD1Binding(context.env.DB);
    const repositoryLayer = WorkspaceRepositoryD1(db).pipe(
      Layer.provide(D1Client.layer({ db })),
    );
    const access = yield* Effect.gen(function* () {
      const service = yield* SettingsService;
      return yield* service.personal(context.get("principal"));
    }).pipe(
      Effect.provide(
        SettingsService.layer.pipe(Layer.provide(repositoryLayer)),
      ),
    );
    // One plugin resolution answers both: dictation is the Speech plugin,
    // available only when it resolves a provider for this user, and the
    // bundled plugins their workspace turned off hide their places. A
    // resolution failure hides the microphone and keeps every bundled
    // plugin's places rather than failing the settings context.
    const host = { db, bindings: context.env };
    const resolved: ResolvedCapabilities | undefined = yield* Effect.promise(
      () =>
        resolveCapabilities(
          { userId: context.get("principal").userId },
          host,
        ).catch(() => {
          dictationLogger.warn(
            "Dictation availability could not be resolved.",
            { event: "dictation_availability_failed", requestId },
          );
          return undefined;
        }),
    );
    const dictation =
      resolved === undefined ? undefined : dictationFrom(host, resolved);
    const pluginsOff = (resolved?.bundled ?? []).flatMap(({ plugin, on }) =>
      on ? [] : [plugin.id],
    );
    // Composer quick actions need Workers AI's Clef Flash; Huddle needs the
    // deployment's RealtimeKit app, which it turns on only when it chooses
    // to pay for calls.
    const composerQuickActions = clefAvailable(context.env);
    const huddle = realtimeKitAccess(context.env) !== undefined;
    // The person's own experimental features, in one read; a read failure
    // leaves them off.
    const switches = yield* Effect.promise(() =>
      personalSwitches(db, context.get("principal").userId, [
        SERVER_TRANSCRIPT_FEATURE_ID,
        NEW_SHELL_FEATURE_ID,
      ]).catch(() => undefined),
    );
    const serverTranscript = switches?.[SERVER_TRANSCRIPT_FEATURE_ID] === true;
    const newShell = switches?.[NEW_SHELL_FEATURE_ID] === true;
    return yield* Schema.encodeUnknownEffect(GetSettingsContextResponseSchema)({
      status: "success",
      data: responseData(
        access,
        dictation,
        portalConfiguration(context.env)?.domain,
        composerQuickActions,
        huddle,
        // Shown only to people who turned the Mail on.
        (yield* Effect.promise(() =>
          mailboxFor(context.env, context.get("principal").userId).catch(
            () => undefined,
          ),
        ))?.domain,
        spacesEnabled(context.env),
        serverTranscript,
        newShell,
        pluginsOff,
      ),
    });
  });

  const result = await Effect.runPromise(Effect.result(operation));
  if (Result.isSuccess(result)) return context.json(result.success, 200);

  return Match.value(result.failure).pipe(
    Match.tags({
      SettingsScopeForbidden: () => {
        authorizationLogger.warn("Settings scope authorization failed.", {
          event: "settings_authorization_failed",
          scope: "personal",
          requestId,
        });
        return context.json(
          Schema.encodeUnknownSync(GetSettingsContextForbiddenResponseSchema)({
            status: "error",
            data: {
              code: "SETTINGS_SCOPE_FORBIDDEN",
              message: "The settings scope is unavailable for this user.",
              requestId,
            },
          }),
          403,
        );
      },
      PersistenceUnavailable: () =>
        context.json(
          Schema.encodeUnknownSync(
            GetSettingsContextPersistenceUnavailableResponseSchema,
          )({
            status: "error",
            data: {
              code: "PERSISTENCE_UNAVAILABLE",
              message: "Settings are temporarily unavailable.",
              requestId,
            },
          }),
          503,
        ),
      SettingsMembershipInvariantViolation: (error) => {
        throw error;
      },
      D1BindingUnavailable: (error) => {
        throw error;
      },
      ConfigError: (error) => {
        throw error;
      },
      SchemaError: (error) => {
        throw error;
      },
    }),
    Match.exhaustive,
  );
};

export const settingsRoutes = new Hono<AppEnv>();

settingsRoutes.route("/personal/account", personalAccountRoutes);
settingsRoutes.route("/personal/time-zone", personalTimeZoneRoutes);
settingsRoutes.route(
  "/personal/agent-instructions",
  personalAgentInstructionsRoutes,
);
settingsRoutes.route(
  "/personal/environment-variables",
  personalEnvironmentVariableRoutes,
);
settingsRoutes.route(
  "/personal/dictation-vocabulary",
  personalDictationVocabularyRoutes,
);
settingsRoutes.route("/personal/integrations", personalIntegrationRoutes);
settingsRoutes.route(
  "/personal/model-routing/subscriptions",
  personalModelSubscriptionRoutes,
);
settingsRoutes.route("/personal/model-routing", personalModelRoutingRoutes);
settingsRoutes.route("/personal/mcp-servers", personalMcpServerRoutes);
settingsRoutes.route("/personal/notifications", notificationPreferenceRoutes);
settingsRoutes.route(
  "/personal/first-party-plugins",
  personalFirstPartyPluginRoutes,
);
// Before the Orb provider routes, so a refused save never reaches them.
settingsRoutes.put(
  "/personal/orb-providers/:providerId/connection",
  limitOrbProviderConnectionSaves,
);
settingsRoutes.post(
  "/personal/orb-providers/:providerId/connections",
  limitOrbProviderConnectionSaves,
);
settingsRoutes.put(
  "/personal/orb-providers/:providerId/connections/:connectionId",
  limitOrbProviderConnectionSaves,
);
settingsRoutes.route("/personal/orb-providers", personalOrbProviderRoutes);
settingsRoutes.route("/personal/runners", personalRunnerRoutes);
settingsRoutes.route("/personal/plugin-bundles", personalPluginBundleRoutes);
settingsRoutes.route("/personal/plugin-catalogs", personalPluginCatalogRoutes);
settingsRoutes.route("/personal/skills", personalSkillRoutes);
settingsRoutes.route("/personal/usage", personalUsageRoutes);
settingsRoutes.route("/personal/orb-usage", personalOrbUsageRoutes);
settingsRoutes.route(
  "/personal/experimental-features",
  personalExperimentalFeaturesRoutes,
);
settingsRoutes.route("/personal/security", personalSecurityRoutes);
settingsRoutes.use("/personal/space-agent-model/*", requireSpaces);
settingsRoutes.route("/personal/space-agent-model", spaceAgentModelRoutes);
settingsRoutes.use("/personal/space-coordinator-orb/*", requireSpaces);
settingsRoutes.route(
  "/personal/space-coordinator-orb",
  personalSpaceCoordinatorOrbRoutes,
);
settingsRoutes.route("/personal/plugin-orb", personalPluginOrbRoutes);
settingsRoutes.route("/plugin-orb/plugins/:pluginId", pluginPluginOrbRoutes);
settingsRoutes.route("/personal/feedback-widget", feedbackWidgetEmbedRoutes);
settingsRoutes.route("/personal/projects", personalProjectDefaultsRoutes);
settingsRoutes.route("/personal/keys", personalSigningKeyRoutes);
settingsRoutes.route("/personal/triggers", personalPluginTriggerRoutes);
settingsRoutes.route("/workspaces", workspaceProfileRoutes);
settingsRoutes.route("/workspaces", workspaceApplicationRoutes);
settingsRoutes.route("/workspaces/:workspaceSlug", workspaceMemberRoutes);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/environment-variables",
  workspaceEnvironmentVariableRoutes,
);

settingsRoutes.route("/workspaces/:workspaceSlug/usage", workspaceUsageRoutes);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/triggers",
  workspacePluginTriggerRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/notification-limits",
  workspaceNotificationLimitsRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/dictation-vocabulary",
  workspaceDictationVocabularyRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/mcp-servers",
  workspaceMcpServerRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/first-party-plugins",
  workspaceFirstPartyPluginRoutes,
);
settingsRoutes.put(
  "/workspaces/:workspaceSlug/orb-providers/:providerId/connection",
  limitOrbProviderConnectionSaves,
);
settingsRoutes.post(
  "/workspaces/:workspaceSlug/orb-providers/:providerId/connections",
  limitOrbProviderConnectionSaves,
);
settingsRoutes.put(
  "/workspaces/:workspaceSlug/orb-providers/:providerId/connections/:connectionId",
  limitOrbProviderConnectionSaves,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/orb-providers",
  workspaceOrbProviderRoutes,
);
settingsRoutes.use(
  "/workspaces/:workspaceSlug/space-coordinator-orb/*",
  requireSpaces,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/space-coordinator-orb",
  workspaceSpaceCoordinatorOrbRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/plugin-orb",
  workspacePluginOrbRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/plugin-bundles",
  workspacePluginBundleRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/plugin-catalogs",
  workspacePluginCatalogRoutes,
);
settingsRoutes.route("/workspaces/:workspaceSlug/skills", workspaceSkillRoutes);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/projects",
  workspaceProjectDefaultsRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/policy",
  workspacePolicyRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/model-routing",
  workspaceModelRoutingRoutes,
);
settingsRoutes.route(
  "/workspaces/:workspaceSlug/agent-instructions",
  workspaceAgentInstructionsRoutes,
);
settingsRoutes.get("/personal", handlePersonalSettingsContext);
