import type { SqlClient } from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";
import { authoritySqlRegistrations } from "./provider-registry.js";

/**
 * A grant as a Project's source authority names it, in values: the grant,
 * its owner, the repository, and the epochs it was read at.
 */
export interface GrantAuthorityValues {
  readonly grantId: string | null;
  readonly ownerScope: string;
  readonly ownerId: string;
  readonly installationId: string | null;
  readonly providerWorkspaceId: string | null;
  readonly providerRepositoryId: string;
  readonly authorizationEpoch: number;
  readonly installationEpoch: number;
  readonly policyRevision: number;
}

/** A Thread owner's own grant, as a Thread captures it, in values. */
export interface MemberGrantValues {
  readonly grantId: string;
  readonly installationId: string | null;
  readonly userId: string;
  readonly authorizationEpoch: number;
  readonly installationEpoch: number;
}

/**
 * A built-in provider's SQL over its own tables, which Projects and Threads
 * put inside their own statements so a check and its write stay one
 * statement (and one D1 round). Core-only, registered beside the adapter in
 * `provider-registry.ts` and outside the contract: a provider that is a
 * plugin keeps no D1 tables, so it has none.
 * Example: GitHub's `projectGrantLive` is an `EXISTS` over
 * `github_owner_grant` and its installation; Bitbucket's reads
 * `bitbucket_connection`.
 */
export interface ProviderAuthoritySql {
  /**
   * Holds when the grant in `authority` is live, reaches the repository, and
   * is at the epochs `authority` names.
   */
  readonly projectGrantLive: (
    sql: SqlClient,
    authority: GrantAuthorityValues,
  ) => Fragment;
  /**
   * Holds when the Project binding aliased `binding` (a
   * `project_source_authority` row) is live through its own grant, at the
   * epochs the row names.
   */
  readonly bindingGrantLive: (sql: SqlClient) => Fragment;
  /**
   * Holds when the member's own grant in `grant` is live and reaches the
   * repository of the Project binding aliased `binding`.
   */
  readonly memberGrantLive: (
    sql: SqlClient,
    grant: MemberGrantValues,
  ) => Fragment;
  /**
   * SQL text that holds when the person `user` (an SQL expression, such as
   * `?1`) reaches the repository `repositoryId` (an SQL expression) through
   * their own connection.
   */
  readonly viewerReachesSql: (user: string, repositoryId: string) => string;
  /**
   * SQL text that holds when `user` connected the provider at all. Absent
   * when connecting reaches every repository, so a connected person who does
   * not reach it never shows.
   */
  readonly viewerConnectedSql?: (user: string) => string;
}

const registrations = Object.entries(authoritySqlRegistrations);

const never = (sql: SqlClient) => sql`0`;

/**
 * Holds when `authority`'s grant is live through its provider's own tables;
 * never for a provider that registers none.
 */
export const projectGrantLive = (
  sql: SqlClient,
  authority: GrantAuthorityValues & { readonly provider: string },
): Fragment => {
  const registration = authoritySqlRegistrations[authority.provider];
  return registration === undefined
    ? never(sql)
    : sql`(${registration.projectGrantLive(sql, authority)})`;
};

/** Every provider's clause, each taken when `binding.provider` names it. */
const byBindingProvider = (
  sql: SqlClient,
  clause: (registration: ProviderAuthoritySql) => Fragment,
): Fragment =>
  sql.join(
    " OR ",
    true,
    "0",
  )(
    registrations.map(
      ([provider, registration]) =>
        sql`(binding.provider = ${provider} AND (${clause(registration)}))`,
    ),
  );

/**
 * Holds when the Project binding aliased `binding` is live through its own
 * grant, as its provider's tables say.
 */
export const bindingGrantLive = (sql: SqlClient): Fragment =>
  byBindingProvider(sql, (registration) => registration.bindingGrantLive(sql));

/**
 * Holds when the member's own grant reaches the repository of the Project
 * binding aliased `binding`, as the binding's provider's tables say.
 */
export const memberGrantLive = (
  sql: SqlClient,
  grant: MemberGrantValues,
): Fragment =>
  byBindingProvider(sql, (registration) =>
    registration.memberGrantLive(sql, grant),
  );

/** What a Project's repository is to a viewer, from their own connection. */
export type ViewerSourceAccess =
  | "available"
  | "no-repository-access"
  | "connect";

/**
 * Columns to select beside a `project_source_authority` row, and how to read
 * them: whether the viewer `user` (an SQL expression, such as `?1`) reaches
 * the repository `repositoryId` (an SQL expression) through their own
 * connection to the row's provider.
 * Example: `viewerAccessColumns("?1", "authority.provider_repository_id")`.
 */
export const viewerAccessColumns = (user: string, repositoryId: string) => {
  const columns = registrations.flatMap(([, registration], index) => [
    `${registration.viewerReachesSql(user, repositoryId)} AS source_reaches_${index}`,
    ...(registration.viewerConnectedSql === undefined
      ? []
      : [
          `${registration.viewerConnectedSql(user)} AS source_connected_${index}`,
        ]),
  ]);
  return {
    /** The columns, each after a comma, to append to a select list. */
    sql: columns.map((column) => `,\n${column}`).join(""),
    /**
     * The viewer's access to `provider`'s repository from the row;
     * `available` for a provider that registers no SQL.
     */
    access: (
      row: Readonly<Record<string, unknown>>,
      provider: string,
    ): ViewerSourceAccess => {
      const index = registrations.findIndex(([id]) => id === provider);
      if (index === -1 || row[`source_reaches_${index}`] === 1)
        return "available";
      return row[`source_connected_${index}`] === 1
        ? "no-repository-access"
        : "connect";
    },
  };
};
