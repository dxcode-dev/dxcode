import { sourceControlProviders } from "./provider-registry.js";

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

const declaredHosts = () =>
  sourceControlProviders().flatMap((adapter) => adapter.gitHosts);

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
    declaredHosts().map((host) => ({
      host: host.host,
      sshToHttps: host.sshToHttps === "always",
      runnerCredentialFallback: host.runnerCredentialFallback,
    })),
  );

/**
 * Every enabled provider's Git hosts as they apply to the Thread, in registry
 * order, with one D1 read for the hosts whose SSH rewrite holds only while the
 * Thread owner is connected.
 */
export const threadGitHosts = async (
  db: D1Database,
  threadId: string,
): Promise<ReadonlyArray<ThreadGitHost>> => {
  const hosts = declaredHosts();
  // Each conditional host's column in the one row read below.
  const conditional = hosts.flatMap((host) =>
    host.sshToHttps === "always" ? [] : [{ host, rule: host.sshToHttps }],
  );
  const columns = new Map(
    conditional.map(({ host }, index) => [host, `host_${index}`] as const),
  );
  const row =
    conditional.length === 0
      ? null
      : await db
          .prepare(
            `SELECT ${conditional
              .map(
                ({ host, rule }) =>
                  `${rule.whileConnectedSql("t.owner_user_id")} AS ${columns.get(host)}`,
              )
              .join(", ")}
               FROM threads t
              WHERE t.id = ?`,
          )
          .bind(threadId)
          .first<Record<string, number>>();
  return applied(
    hosts.map((host) => {
      const column = columns.get(host);
      return {
        host: host.host,
        sshToHttps: column === undefined ? true : row?.[column] === 1,
        runnerCredentialFallback: host.runnerCredentialFallback,
      };
    }),
  );
};
