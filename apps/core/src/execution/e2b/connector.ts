import {
  E2B_ORB_PROFILES,
  type E2BOrbProfile,
  type OrbProviderCredentials,
} from "@dx/domain";
import {
  failedPreparation,
  type OrbPreparation,
  type OrbPreparationOptions,
  type OrbProviderConnector,
  OrbProviderCredentialsRejected,
} from "../../plugins/execution/connector.js";
import { type E2BAccount, parseE2BApiUrl } from "./account.js";
import {
  advanceTeamTemplates,
  currentOrbTemplateRecipe,
  E2BKeyRejected,
  type E2BTeamApi,
  liveE2BTeamApi,
  readyProfileTemplates,
  startTeamTemplates,
  type TeamTemplateBuild,
  type TeamTemplateState,
  unavailableProfiles,
} from "./team-templates.js";

/** How often preparation reads E2B's build status. */
const BUILD_POLL_MS = 10_000;

/** The connection's account: its key, and its server when self-hosted. */
const accountOf = (credentials: OrbProviderCredentials): E2BAccount => {
  const apiKey = credentials.apiKey;
  if (apiKey === undefined)
    throw new OrbProviderCredentialsRejected("Enter an E2B API key.");
  const apiUrl = parseE2BApiUrl(credentials.apiUrl);
  if (apiUrl === null)
    throw new OrbProviderCredentialsRejected(
      "Enter the server's https:// URL, or leave API URL empty for E2B Cloud.",
    );
  return apiUrl === undefined ? { apiKey } : { apiKey, apiUrl };
};

/** The sizes a connection offers, in catalog order; every size by default. */
const profilesOf = (
  options: OrbPreparationOptions | undefined,
): ReadonlyArray<E2BOrbProfile> =>
  options?.sizes === undefined
    ? E2B_ORB_PROFILES
    : E2B_ORB_PROFILES.filter(({ id }) => options.sizes?.includes(id));

const buildsOf = (
  state: OrbPreparation["state"],
): ReadonlyArray<TeamTemplateBuild> =>
  Array.isArray(state.builds)
    ? (state.builds as ReadonlyArray<TeamTemplateBuild>)
    : [];

const progressOf = (
  builds: ReadonlyArray<TeamTemplateBuild>,
  profiles: ReadonlyArray<E2BOrbProfile>,
) => {
  const total = profiles.length + 1;
  const done = builds.filter(
    ({ status }) => status === "ready" || status === "skipped",
  ).length;
  const building = builds.find(({ status }) => status === "building");
  const size =
    building === undefined
      ? undefined
      : building.profileId === null
        ? "the base"
        : building.profileId;
  return {
    step:
      size === undefined
        ? "Starting the next template build"
        : `Building the Orb template (${size})`,
    done,
    total,
  };
};

const preparationOf = (
  state: TeamTemplateState,
  profiles: ReadonlyArray<E2BOrbProfile>,
): OrbPreparation => {
  const shared = { account: state.account, state: { builds: state.builds } };
  if (state.state === "failed")
    return failedPreparation(shared, state.error ?? "The template failed.");
  if (state.state === "ready")
    return { ...shared, status: "ready", progress: null, error: null };
  return {
    ...shared,
    status: "preparing",
    progress: progressOf(state.builds, profiles),
    error: null,
    nextStepInMs: BUILD_POLL_MS,
  };
};

/**
 * E2B in a person's or workspace's own team. Preparing the team builds the
 * standard Orb template and one template per size, from this build's
 * recipe; a team that already has them is ready at once.
 */
export const makeE2BConnector = (
  teamApi: E2BTeamApi = liveE2BTeamApi,
): OrbProviderConnector => ({
  providerId: "e2b",
  description:
    "Runs Orbs in your E2B team. dx builds its Orb templates there first, which takes a few minutes.",
  fields: [
    {
      id: "apiKey",
      label: "E2B API key",
      secret: true,
      placeholder: "e2b_…",
      help: "Create one in the E2B dashboard under API Keys.",
    },
    {
      id: "apiUrl",
      label: "API URL",
      secret: false,
      optional: true,
      placeholder: "https://… (self-hosted only)",
      help: "Only for a self-hosted server that speaks E2B's API, such as E2B Embed or AgentENV. Leave empty for E2B Cloud.",
    },
  ],
  multipleConnections: true,
  recipe: currentOrbTemplateRecipe,
  async start(credentials, recipe, options) {
    const profiles = profilesOf(options);
    try {
      return preparationOf(
        await startTeamTemplates(
          teamApi,
          accountOf(credentials),
          recipe,
          profiles,
        ),
        profiles,
      );
    } catch (cause) {
      if (cause instanceof E2BKeyRejected)
        throw new OrbProviderCredentialsRejected("E2B rejected this API key.");
      throw cause;
    }
  },
  async advance(credentials, recipe, current, options) {
    const profiles = profilesOf(options);
    try {
      return preparationOf(
        await advanceTeamTemplates(
          teamApi,
          accountOf(credentials),
          recipe,
          {
            state: "building",
            account: current.account,
            builds: buildsOf(current.state),
            error: null,
          },
          profiles,
        ),
        profiles,
      );
    } catch (cause) {
      if (cause instanceof E2BKeyRejected)
        return failedPreparation(current, "E2B rejected this API key.");
      throw cause;
    }
  },
  targets: (preparation) =>
    readyProfileTemplates({
      state: preparation.status === "ready" ? "ready" : "building",
      builds: buildsOf(preparation.state),
    }),
  unavailable: (preparation) =>
    unavailableProfiles({
      state: preparation.status === "ready" ? "ready" : "building",
      builds: buildsOf(preparation.state),
    }),
});
