import { E2B_ORB_PROFILES, type E2BOrbProfile } from "@dx/domain";
import {
  ApiClient,
  AuthenticationError,
  ConnectionConfig,
  Template,
  waitForFile,
} from "e2b";
import orbDockerfile from "../../../../../deploy/orb/Dockerfile?raw";
import orbHostname from "../../../../../deploy/orb/dx-orb-hostname.sh?raw";
import orbInit from "../../../../../deploy/orb/dx-orb-init?raw";
import orbOpenFiles from "../../../../../deploy/orb/dx-orb-open-files.sh?raw";
import orbInstall from "../../../../../deploy/orb/install.sh?raw";
import orbTmuxConfig from "../../../../../deploy/orb/tmux.conf?raw";
import terminalStub from "../../../../dxd/assets/dx-terminal-stub.sh?raw";
import { sourceAssetsTemplateCommands } from "../../source-control/workspace-assets.js";
import { type E2BAccount, e2bConnectionOptions } from "./account.js";

/**
 * The standard Orb template built into a person's or workspace's own E2B
 * team (bring-your-own keys). A user's team does not have dx's templates,
 * so saving a key builds them there with the deployment's recipe
 * (deploy/e2b/template.mjs): the base from deploy/orb/Dockerfile, started
 * by dx-orb-init, then one template per E2B Orb size from that base. The
 * Worker has no build context, so the Dockerfile's COPY instructions
 * become RUN steps that write the same bytes; the following RUN sets their
 * owner and mode, as for the copied files.
 */
const COPIED_FILES: Readonly<Record<string, string>> = {
  "deploy/orb/install.sh": orbInstall,
  "apps/dxd/assets/dx-terminal-stub.sh": terminalStub,
  "deploy/orb/dx-orb-init": orbInit,
  "deploy/orb/dx-orb-hostname.sh": orbHostname,
  "deploy/orb/dx-orb-open-files.sh": orbOpenFiles,
  "deploy/orb/tmux.conf": orbTmuxConfig,
};

const START_COMMAND = "/usr/local/bin/dx-orb-init";
const READY_FILE = "/home/user/.local/state/dxd/supervisor.pid";
const BASE_RESOURCES = { cpuCount: 2, memoryMB: 4096 } as const;

const base64 = (value: string) => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/** The Dockerfile with each COPY written inline; unknown sources fail. */
export const inlineOrbDockerfile = (
  dockerfile: string = orbDockerfile,
  files: Readonly<Record<string, string>> = COPIED_FILES,
) =>
  dockerfile
    .split("\n")
    .map((line) => {
      const copy = /^COPY\s+(\S+)\s+(\S+)\s*$/.exec(line);
      if (copy === null) return line;
      const [, source, destination] = copy as unknown as [
        string,
        string,
        string,
      ];
      const content = files[source];
      if (content === undefined)
        throw new Error(`The Orb recipe does not inline ${source}.`);
      const directory = destination.slice(0, destination.lastIndexOf("/"));
      return `RUN mkdir -p ${directory || "/"} && echo ${base64(content)} | base64 -d >${destination}`;
    })
    .join("\n");

/**
 * The recipe version: the inlined Dockerfile, the baked source assets, the
 * start command, and the size catalog. Template names carry it, so a recipe
 * change builds new templates next to the old ones and pinned Threads keep
 * theirs.
 */
export const orbTemplateRecipe = async (
  dockerfile: string = inlineOrbDockerfile(),
  profiles: ReadonlyArray<E2BOrbProfile> = E2B_ORB_PROFILES,
  sourceAssets: ReadonlyArray<string> = sourceAssetsTemplateCommands(),
) => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      [
        dockerfile,
        ...sourceAssets,
        START_COMMAND,
        READY_FILE,
        JSON.stringify(profiles),
      ].join("\0"),
    ),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
};

let currentRecipe: Promise<string> | undefined;

/** This build's recipe version, computed once per isolate. */
export const currentOrbTemplateRecipe = () => {
  currentRecipe ??= orbTemplateRecipe();
  return currentRecipe;
};

export const teamTemplateName = (recipe: string, profile?: E2BOrbProfile) =>
  `dx-orb-${recipe}-${profile?.templateSuffix ?? "base"}`;

export type TeamTemplateBuildStatus = "building" | "ready" | "error";

export interface TeamTemplateBuild {
  /** Null for the base template. */
  readonly profileId: string | null;
  readonly name: string;
  /** Empty for a size E2B refused before building. */
  readonly templateId: string;
  readonly buildId: string;
  /** `skipped`: the team cannot build this size; `note` says why. */
  readonly status: TeamTemplateBuildStatus | "skipped";
  readonly note?: string;
}

export interface TeamTemplateState {
  readonly state: "building" | "ready" | "failed";
  /** The E2B team the key belongs to, once known. */
  readonly account: string | null;
  readonly builds: ReadonlyArray<TeamTemplateBuild>;
  readonly error: string | null;
}

export interface ListedTeamTemplate {
  readonly templateID: string;
  readonly buildID: string;
  readonly buildStatus: string;
  readonly names: ReadonlyArray<string>;
  readonly aliases: ReadonlyArray<string>;
}

export interface E2BTeamApi {
  /** Rejects with E2BKeyRejected when E2B refuses the key. */
  readonly listTemplates: (
    account: E2BAccount,
  ) => Promise<ReadonlyArray<ListedTeamTemplate>>;
  readonly buildBase: (
    account: E2BAccount,
    name: string,
  ) => Promise<{ readonly templateId: string; readonly buildId: string }>;
  readonly buildProfile: (
    account: E2BAccount,
    name: string,
    base: { readonly name: string; readonly buildId: string },
    profile: E2BOrbProfile,
  ) => Promise<{ readonly templateId: string; readonly buildId: string }>;
  readonly buildStatus: (
    account: E2BAccount,
    build: { readonly templateId: string; readonly buildId: string },
  ) => Promise<TeamTemplateBuildStatus>;
}

export class E2BKeyRejected extends Error {
  constructor() {
    super("E2B rejected this API key.");
  }
}

/** E2B refused to build a size's template (its CPU and memory exceed the team's tier). */
export class E2BSizeRefused extends Error {}

/** The SDK names a refused request `<status>: <message>`. */
const REFUSED = /^(400|403|422): /;

/**
 * The SDK refuses a key it can't parse (not `e2b_` and hex) while building
 * the client, before any request: that is a rejected key too, not an outage.
 */
const api = (account: E2BAccount) => {
  try {
    return new ApiClient(new ConnectionConfig(e2bConnectionOptions(account)))
      .api;
  } catch (cause) {
    if (cause instanceof AuthenticationError) throw new E2BKeyRejected();
    throw cause;
  }
};

/**
 * The Orb from deploy/orb/Dockerfile, started by dx-orb-init. The image has
 * no source assets: bake the current ones, so a new Orb's asset check
 * installs nothing.
 */
const orbTemplate = () =>
  sourceAssetsTemplateCommands()
    .reduce(
      (built, command) => built.runCmd(command, { user: "user" }),
      Template({ fileContextPath: "." }).fromDockerfile(inlineOrbDockerfile()),
    )
    .setStartCmd(START_COMMAND, waitForFile(READY_FILE));

const buildStatusOf = (status: string): TeamTemplateBuildStatus =>
  status === "ready" ? "ready" : status === "error" ? "error" : "building";

export const liveE2BTeamApi: E2BTeamApi = {
  listTemplates: async (account) => {
    const response = await api(account).GET("/templates");
    if (response.response.status === 401 || response.response.status === 403)
      throw new E2BKeyRejected();
    if (response.data === undefined)
      throw new Error(
        `E2B template list failed (${response.response.status}).`,
      );
    return response.data.map((template) => ({
      templateID: template.templateID,
      buildID: template.buildID,
      buildStatus: template.buildStatus,
      names: template.names ?? [],
      aliases: template.aliases ?? [],
    }));
  },
  buildBase: async (account, name) => {
    const build = await Template.buildInBackground(orbTemplate(), name, {
      ...e2bConnectionOptions(account),
      ...BASE_RESOURCES,
    });
    return { templateId: build.templateId, buildId: build.buildId };
  },
  buildProfile: async (account, name, base, profile) => {
    // E2B Cloud resizes the base build, pinned as `<name>:<build>`. A
    // self-hosted server such as AgentENV resumes a template's committed
    // snapshot and cannot change its CPU or memory, so there each size
    // builds from the Orb recipe itself (its build cache keeps that short).
    const template =
      account.apiUrl === undefined
        ? Template({ fileContextPath: "." }).fromTemplate(
            `${base.name}:${base.buildId}`,
          )
        : orbTemplate();
    const build = await Template.buildInBackground(template, name, {
      ...e2bConnectionOptions(account),
      cpuCount: profile.resources.cpuCores,
      memoryMB: profile.resources.memoryMb,
    }).catch((cause: unknown) => {
      if (cause instanceof Error && REFUSED.test(cause.message))
        throw new E2BSizeRefused(cause.message.slice(0, 300));
      throw cause;
    });
    return { templateId: build.templateId, buildId: build.buildId };
  },
  buildStatus: async (account, build) => {
    const response = await api(account).GET(
      "/templates/{templateID}/builds/{buildID}/status",
      {
        params: {
          path: { templateID: build.templateId, buildID: build.buildId },
          query: { limit: 0 },
        },
      },
    );
    if (response.response.status === 401 || response.response.status === 403)
      throw new E2BKeyRejected();
    if (response.data === undefined)
      throw new Error(`E2B build status failed (${response.response.status}).`);
    return buildStatusOf(response.data.status);
  },
};

/** E2B names a team's template `<team>/<name>`; the team is the account. */
const findListed = (
  templates: ReadonlyArray<ListedTeamTemplate>,
  name: string,
) =>
  templates.find(
    (template) =>
      template.aliases.includes(name) ||
      template.names.some((full) => full === name || full.endsWith(`/${name}`)),
  );

export const teamOf = (
  templates: ReadonlyArray<ListedTeamTemplate>,
): string | null => {
  for (const template of templates)
    for (const full of template.names) {
      const slash = full.indexOf("/");
      if (slash > 0) return full.slice(0, slash);
    }
  return null;
};

const failed = (
  current: Omit<TeamTemplateState, "state" | "error">,
  error: string,
): TeamTemplateState => ({ ...current, state: "failed", error });

/**
 * Starts (or verifies) the Orb templates in the key's team. Listing first
 * validates the key, names the team, and reuses templates an earlier save
 * already built, so re-saving or rotating a key within the same team is
 * ready at once.
 */
export const startTeamTemplates = async (
  teamApi: E2BTeamApi,
  account: E2BAccount,
  recipe: string,
  profiles: ReadonlyArray<E2BOrbProfile> = E2B_ORB_PROFILES,
): Promise<TeamTemplateState> => {
  // A self-hosted server names templates without a team; its host names
  // the account instead, so Threads pin to it as to an E2B team.
  const accountOf = (templates: ReadonlyArray<ListedTeamTemplate>) =>
    teamOf(templates) ??
    (account.apiUrl === undefined ? null : new URL(account.apiUrl).host);
  let templates = await teamApi.listTemplates(account);
  const builds: Array<TeamTemplateBuild> = [];
  for (const profile of [undefined, ...profiles]) {
    const name = teamTemplateName(recipe, profile);
    const listed = findListed(templates, name);
    if (listed === undefined || listed.buildStatus === "error") continue;
    builds.push({
      profileId: profile?.id ?? null,
      name,
      templateId: listed.templateID,
      buildId: listed.buildID,
      status: buildStatusOf(listed.buildStatus),
    });
  }
  const state = await advanceTeamTemplates(
    teamApi,
    account,
    recipe,
    { state: "building", account: accountOf(templates), builds, error: null },
    profiles,
  );
  if (state.account !== null || state.builds.length === 0) return state;
  // A team without templates names itself once the first build exists.
  templates = await teamApi.listTemplates(account);
  return { ...state, account: accountOf(templates) };
};

/**
 * One step of the build: reads the status of builds in progress and starts
 * the next template when its predecessor is ready (the base, then each
 * size in catalog order, one at a time, as the deployment builds them). A
 * size other than the smallest that the team cannot build is skipped, so
 * the connection is ready with the sizes it can run; the base or the
 * smallest size failing fails the connection.
 */
export const advanceTeamTemplates = async (
  teamApi: E2BTeamApi,
  account: E2BAccount,
  recipe: string,
  current: TeamTemplateState,
  profiles: ReadonlyArray<E2BOrbProfile> = E2B_ORB_PROFILES,
): Promise<TeamTemplateState> => {
  if (current.state !== "building") return current;
  const smallest = profiles[0]?.id;
  const builds: Array<TeamTemplateBuild> = [];
  for (const build of current.builds) {
    const status =
      build.status === "building"
        ? await teamApi.buildStatus(account, build)
        : build.status;
    builds.push(
      status === "error" &&
        build.profileId !== null &&
        build.profileId !== smallest
        ? {
            ...build,
            status: "skipped",
            note: "E2B could not build this size's template.",
          }
        : { ...build, status },
    );
  }
  const progress = { account: current.account, builds };
  const broken = builds.find(({ status }) => status === "error");
  if (broken !== undefined)
    return failed(progress, `E2B could not build ${broken.name}.`);
  if (builds.some(({ status }) => status === "building"))
    return { ...progress, state: "building", error: null };
  const base = builds.find(({ profileId }) => profileId === null);
  if (base === undefined) {
    const name = teamTemplateName(recipe);
    const started = await teamApi.buildBase(account, name);
    return {
      ...progress,
      state: "building",
      error: null,
      builds: [
        ...builds,
        { profileId: null, name, ...started, status: "building" },
      ],
    };
  }
  const next = profiles.find(
    (profile) => !builds.some(({ profileId }) => profileId === profile.id),
  );
  if (next === undefined) return { ...progress, state: "ready", error: null };
  const name = teamTemplateName(recipe, next);
  const started = await teamApi
    .buildProfile(account, name, base, next)
    .catch((cause: unknown) => {
      if (cause instanceof E2BSizeRefused && next.id !== smallest)
        return { refused: cause.message };
      throw cause;
    });
  return {
    ...progress,
    state: "building",
    error: null,
    builds: [
      ...builds,
      "refused" in started
        ? {
            profileId: next.id,
            name,
            templateId: "",
            buildId: "",
            status: "skipped",
            note: `E2B refused this size: ${started.refused}`,
          }
        : { profileId: next.id, name, ...started, status: "building" },
    ],
  };
};

/** The template each size creates from, once every build is settled. */
export const readyProfileTemplates = (
  state: Pick<TeamTemplateState, "state" | "builds">,
): ReadonlyMap<string, string> | undefined =>
  state.state !== "ready"
    ? undefined
    : new Map(
        state.builds.flatMap(({ profileId, name, status }) =>
          profileId === null || status === "skipped"
            ? []
            : [[profileId, name] as const],
        ),
      );

/** Sizes the team could not build, with E2B's reason, once settled. */
export const unavailableProfiles = (
  state: Pick<TeamTemplateState, "state" | "builds">,
): ReadonlyMap<string, string> | undefined =>
  state.state !== "ready"
    ? undefined
    : new Map(
        state.builds.flatMap(({ profileId, status, note }) =>
          profileId === null || status !== "skipped"
            ? []
            : [[profileId, note ?? "E2B could not build this size."] as const],
        ),
      );
