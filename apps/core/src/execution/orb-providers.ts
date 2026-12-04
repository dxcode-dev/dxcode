import type { OrbProviderId } from "@dx/domain";
import type { Bindings } from "../http/types.js";
import type {
  OrbProviderConnector,
  OrbProviderConnectors,
} from "../plugins/execution/connector.js";
import type {
  ExecutionProvider,
  ExecutionProviderId,
} from "../plugins/execution/provider.js";
import { makeAgent37Connector } from "./agent37/connector.js";
import {
  type Agent37Bindings,
  makeAgent37ExecutionProvider,
} from "./agent37/provider.js";
import { makeBoatConnector } from "./boat/connector.js";
import {
  type BoatBindings,
  makeBoatExecutionProvider,
} from "./boat/provider.js";
import { makeCloudflareConnector } from "./cloudflare/connector.js";
import {
  type CloudflareBindings,
  makeCloudflareExecutionProvider,
} from "./cloudflare/provider.js";
import { makeDockerConnector } from "./docker/connector.js";
import {
  type DockerBindings,
  makeDockerExecutionProvider,
} from "./docker/provider.js";
import { makeE2BConnector } from "./e2b/connector.js";
import { type E2BBindings, makeE2BExecutionProvider } from "./e2b/provider.js";
import { makeFreestyleConnector } from "./freestyle/connector.js";
import {
  type FreestyleBindings,
  makeFreestyleExecutionProvider,
} from "./freestyle/provider.js";
import { makeLizardConnector } from "./lizard/connector.js";
import { lizardExecutionProvider } from "./lizard/provider.js";
import type { LocalRuntimeBindings } from "./local/adapter.js";
import { makeLocalExecutionProvider } from "./local/provider.js";
import {
  makeRunnerExecutionProvider,
  type RunnerBindings,
} from "./runner/provider.js";

/**
 * One Orb provider's implementation: its `ExecutionProvider` (the workspace
 * lifecycle, commands, files, and dxd) and, when people and workspaces can
 * connect their own accounts, its connector. What the provider is (ID,
 * names, capabilities, sizes) is its `@dx/domain` descriptor.
 */
/**
 * What the providers built from the deployment's bindings read from them.
 * Each provider takes only its own part; ExecutionWorkspaces.fromEnv hands
 * the bindings in where the Worker or a Durable Object starts.
 */
export type ProviderBindings = FreestyleBindings &
  BoatBindings &
  DockerBindings &
  Agent37Bindings &
  E2BBindings &
  RunnerBindings &
  LocalRuntimeBindings &
  CloudflareBindings;

export interface OrbProviderModule {
  /**
   * The provider, or how to build it from the deployment's bindings for a
   * provider that reads them (Freestyle's workspace records and idle time).
   */
  readonly execution:
    | ExecutionProvider
    | ((bindings: ProviderBindings) => ExecutionProvider);
  /**
   * Its connector, or how to build it for the deployment's preview Orb image
   * (Docker, Cloudflare, and Agent37 boot a branch preview's own image).
   */
  readonly connector?:
    | OrbProviderConnector
    | ((preview: PreviewImage) => OrbProviderConnector | undefined);
}

/**
 * A branch preview's own Orb image on Docker Hub
 * (`docker.io/<repository>:<tag>`), which its Docker and Cloudflare
 * connections boot instead of the released one; see DX_PREVIEW_ORB_IMAGE.
 * Null when the deployment names none.
 */
type PreviewImage = {
  readonly image: string;
  readonly repository: string;
  readonly reference: string;
} | null;

const previewImageOf = (value: string | undefined): PreviewImage => {
  const match = /^docker\.io\/([^:@]+):([\w.-]+)$/.exec(value ?? "");
  return match === null
    ? null
    : {
        image: match[0],
        repository: match[1] as string,
        reference: match[2] as string,
      };
};

/** Cloudflare connections need a published public Orb image to copy. */
const cloudflareConnector = (preview: PreviewImage) =>
  makeCloudflareConnector(
    preview === null
      ? {}
      : {
          image: {
            registry: "registry-1.docker.io",
            repository: preview.repository,
            reference: preview.reference,
          },
        },
  );
/** Agent37 connections register the published public Orb image. */
const agent37Connector = (preview: PreviewImage) =>
  makeAgent37Connector(preview === null ? {} : { image: preview.image });
/** Docker Sandboxes connections boot the published public Orb image. */
const dockerConnector = (preview: PreviewImage) =>
  makeDockerConnector(preview === null ? {} : { image: preview.image });

/**
 * Every Orb provider's implementation, one entry per `@dx/domain`
 * descriptor. See wiki/plugin-platform-direction.md "Adding an Orb
 * provider".
 */
export const ORB_PROVIDER_MODULES: Readonly<
  Record<OrbProviderId, OrbProviderModule>
> = Object.freeze({
  e2b: {
    execution: (bindings) =>
      makeE2BExecutionProvider({ bindings }) as ExecutionProvider,
    connector: makeE2BConnector(),
  },
  cloudflare: {
    execution: (bindings) =>
      makeCloudflareExecutionProvider({ bindings }) as ExecutionProvider,
    connector: cloudflareConnector,
  },
  freestyle: {
    execution: (bindings) =>
      makeFreestyleExecutionProvider({ bindings }) as ExecutionProvider,
    connector: makeFreestyleConnector(),
  },
  docker: {
    execution: (bindings) =>
      makeDockerExecutionProvider({ bindings }) as ExecutionProvider,
    connector: dockerConnector,
  },
  boat: {
    execution: (bindings) =>
      makeBoatExecutionProvider({ bindings }) as ExecutionProvider,
    connector: makeBoatConnector(),
  },
  // Deployment-only: its connector prepares the deployment's own account,
  // and people can never connect one (`deploymentOnly`).
  lizard: {
    execution: lizardExecutionProvider as ExecutionProvider,
    connector: makeLizardConnector(),
  },
  agent37: {
    execution: (bindings) =>
      makeAgent37ExecutionProvider({ bindings }) as ExecutionProvider,
    connector: agent37Connector,
  },
  // A person's own machine; deployments that bind RUNNER_SESSION offer it
  // to people who turn on `orb-provider-runner`. Nothing to connect.
  runner: {
    execution: (bindings) => makeRunnerExecutionProvider({ bindings }),
  },
  local: {
    execution: (bindings) => makeLocalExecutionProvider({ bindings }),
  },
});

const providerIds = Object.keys(
  ORB_PROVIDER_MODULES,
) as Array<ExecutionProviderId>;

/** Implementations of the providers the Execution plugin registers. */
/** Every provider, built from the deployment's bindings where one needs them. */
export const executionProvidersFor = (
  bindings: ProviderBindings,
): Readonly<Record<ExecutionProviderId, ExecutionProvider>> =>
  Object.freeze(
    Object.fromEntries(
      providerIds.map((id) => {
        const execution = ORB_PROVIDER_MODULES[id].execution;
        return [
          id,
          typeof execution === "function" ? execution(bindings) : execution,
        ];
      }),
    ) as Record<ExecutionProviderId, ExecutionProvider>,
  );

/** What the connectors read from the deployment's bindings. */
export type ConnectorBindings = Pick<Bindings, "DX_PREVIEW_ORB_IMAGE">;

const connectorsByImage = new Map<string, OrbProviderConnectors>();

/**
 * Every provider's connector for the deployment's bindings: one set per
 * preview Orb image, kept, as the module built it once before.
 */
export const orbProviderConnectorsFor = (
  bindings: ConnectorBindings,
): OrbProviderConnectors => {
  const key = bindings.DX_PREVIEW_ORB_IMAGE ?? "";
  const kept = connectorsByImage.get(key);
  if (kept !== undefined) return kept;
  const preview = previewImageOf(bindings.DX_PREVIEW_ORB_IMAGE);
  const connectors: OrbProviderConnectors = Object.freeze(
    Object.fromEntries(
      providerIds.flatMap((id) => {
        const entry = ORB_PROVIDER_MODULES[id].connector;
        const connector = typeof entry === "function" ? entry(preview) : entry;
        return connector === undefined ? [] : [[id, connector] as const];
      }),
    ),
  );
  connectorsByImage.set(key, connectors);
  return connectors;
};
