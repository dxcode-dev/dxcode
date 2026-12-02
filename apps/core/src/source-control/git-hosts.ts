import { connectedProviders, readThreadOwner } from "./connected.js";
import { sourceControlFacts } from "./descriptors.js";
import {
  createSourceControlRegistry,
  type SourceControlRegistry,
} from "./provider-registry.js";

/**
 * One Git host as it applies to one Thread, the data dxd writes Git
 * configuration from. Matches `DxdGitHost` in the dxd protocol.
 * Example: `{ host: "bitbucket.org", sshToHttps: true,
 * runnerCredentialFallback: false }` while the owner's Bitbucket connection
 * is active.
 */
export interface ThreadGitHost {
  readonly host: string;
  readonly sshToHttps: boolean;
  readonly runnerCredentialFallback: boolean;
}

const applied = (
  hosts: ReadonlyArray<ThreadGitHost>,
): ReadonlyArray<ThreadGitHost> =>
  hosts.filter((host) => host.sshToHttps || host.runnerCredentialFallback);

/**
 * Every enabled provider's Git hosts without a Thread owner, as for a plugin
 * Orb: a host whose SSH rewrite holds only while someone is connected gets
 * none.
 */
export const ownerlessGitHosts = (): ReadonlyArray<ThreadGitHost> =>
  applied(
    sourceControlFacts.flatMap((facts) =>
      facts.gitHosts.map((host) => ({
        host: host.host,
        sshToHttps: host.sshToHttps === "always",
        runnerCredentialFallback: host.runnerCredentialFallback,
      })),
    ),
  );

/**
 * Every enabled provider's Git hosts as they apply to the Thread, in registry
 * order: the providers whose SSH rewrite holds only while the Thread's owner
 * is `connected` are asked at once, after the owner is read (`owner`).
 */
export const threadGitHosts = async (
  db: D1Database,
  threadId: string,
  // `connected` reads D1 alone.
  registry: SourceControlRegistry = createSourceControlRegistry({
    db,
    env: {},
  }),
  owner: () => Promise<string | undefined> = () =>
    readThreadOwner(db, threadId),
): Promise<ReadonlyArray<ThreadGitHost>> => {
  const conditional = registry.adapters.flatMap((adapter) =>
    adapter.gitHosts.some((host) => host.sshToHttps === "while-connected")
      ? [adapter.descriptor.provider]
      : [],
  );
  const ownerUserId = conditional.length === 0 ? undefined : await owner();
  const connected = new Set(
    ownerUserId === undefined
      ? []
      : await connectedProviders(registry, ownerUserId, conditional),
  );
  return applied(
    registry.adapters.flatMap((adapter) =>
      adapter.gitHosts.map((host) => ({
        host: host.host,
        sshToHttps:
          host.sshToHttps === "always" ||
          connected.has(adapter.descriptor.provider),
        runnerCredentialFallback: host.runnerCredentialFallback,
      })),
    ),
  );
};
