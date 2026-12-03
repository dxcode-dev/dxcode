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
}

const registrations = Object.entries(authoritySqlRegistrations);

/** Only this file brands a fragment as a `WriteGuard`. */
declare const guards: unique symbol;

/**
 * A grant check that must sit in the write binding a Project or Thread, so
 * the check and the write commit together: in the write's own statement (a
 * Project's `INSERT … SELECT … WHERE`), or in the assertion insert of the
 * same D1 batch (a Thread's `source_admission_assertion`). A SQL fragment,
 * never a string, that only source control builds, as `ThreadSelection` is
 * for Thread deletion. Example: `projects/` writes a Project's source
 * authority `WHERE ${projectGrantLive(sql, authority)}`.
 *
 * The brand is a type: nothing stops `fragment as WriteGuard` at run time,
 * so "built only here, used only in its write" holds by its two callers,
 * `projects/repository-d1.ts` and `threads/repository-d1.ts`, until a lint
 * rule checks it. Every other SQL export counts against
 * `sql-exports-outside-owner`.
 */
export type WriteGuard = Fragment & { readonly [guards]: "WriteGuard" };

const guard = (fragment: Fragment) => fragment as WriteGuard;

const never = (sql: SqlClient) => sql`0`;

/**
 * Holds when `authority`'s grant is live through its provider's own tables;
 * never for a provider that registers none.
 */
export const projectGrantLive = (
  sql: SqlClient,
  authority: GrantAuthorityValues & { readonly provider: string },
): WriteGuard => {
  const registration = authoritySqlRegistrations[authority.provider];
  return guard(
    registration === undefined
      ? never(sql)
      : sql`(${registration.projectGrantLive(sql, authority)})`,
  );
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
export const bindingGrantLive = (sql: SqlClient): WriteGuard =>
  guard(
    byBindingProvider(sql, (registration) =>
      registration.bindingGrantLive(sql),
    ),
  );

/**
 * Holds when the member's own grant reaches the repository of the Project
 * binding aliased `binding`, as the binding's provider's tables say.
 */
export const memberGrantLive = (
  sql: SqlClient,
  grant: MemberGrantValues,
): WriteGuard =>
  guard(
    byBindingProvider(sql, (registration) =>
      registration.memberGrantLive(sql, grant),
    ),
  );
