import type { SourceControlProvider } from "./provider.js";
import type { ProviderTokenRenewal } from "./token-renewal.js";

/**
 * A compile-time check that the provider contract takes values: no member of
 * `SourceControlProvider` or `ProviderTokenRenewal` takes a D1 database or a
 * deployment's bindings (an object with `DB`), answers a prepared statement,
 * or is named `…Sql`. A provider that is a plugin is handed none of those, so
 * each such member is one GitLab-as-a-plugin could not implement.
 * Example: main's `checkRunStart(db: D1Database, run)` fails `typecheck`
 * with `"SourceControlProvider.checkRunStart(param 1): D1Database"`.
 */

type IsAny<T> = 0 extends 1 & T ? true : false;

/** Depth left for recursion, as a tuple whose length shrinks. */
type Depth = readonly unknown[];
type Less<D extends Depth> = D extends readonly [unknown, ...infer Rest]
  ? Rest
  : [];

/**
 * What `T` is when it is a handle a plugin cannot be given: a D1 database, or
 * a deployment's bindings (a type that declares a `DB` key; a record such as
 * `Record<string, string>` does not).
 */
type Handle<T> =
  IsAny<T> extends true
    ? never
    : [T] extends [never]
      ? never
      : T extends {
            readonly prepare: unknown;
            readonly batch: unknown;
            readonly exec: unknown;
          }
        ? "D1Database"
        : T extends object
          ? string extends keyof T
            ? never
            : "DB" extends keyof T
              ? "Bindings"
              : never
          : never;

/** A prepared statement: SQL answered instead of a value. */
type Statement<T> =
  IsAny<T> extends true
    ? false
    : [T] extends [never]
      ? false
      : T extends {
            readonly bind: unknown;
            readonly first: unknown;
            readonly all: unknown;
            readonly run: unknown;
          }
        ? true
        : false;

type ParameterViolations<
  P extends readonly unknown[],
  Path extends string,
  D extends Depth,
> = {
  [K in keyof P & `${number}`]:
    | ([Handle<P[K]>] extends [never]
        ? never
        : `${Path}(param ${K}): ${Handle<P[K]>}`)
    | Violations<P[K], `${Path}(param ${K})`, D>;
}[keyof P & `${number}`];

/** Every violation in `T`, as a path and what is wrong there. */
type Violations<T, Path extends string, D extends Depth> = D extends readonly []
  ? never
  : IsAny<T> extends true
    ? never
    : // A handle is reported where it is taken, not looked into.
      [Handle<T>] extends [never]
      ? Inside<T, Path, D>
      : never;

type Inside<T, Path extends string, D extends Depth> = T extends (
  ...args: infer P
) => infer R
  ?
      | ParameterViolations<P, Path, Less<D>>
      | (Statement<Awaited<R>> extends true
          ? `${Path}(): answers a prepared statement`
          : never)
  : T extends ReadonlyArray<infer E>
    ? Violations<E, `${Path}[]`, Less<D>>
    : T extends object
      ? {
          [K in keyof T & string]-?:
            | (K extends `${string}Sql` ? `${Path}.${K}: SQL text` : never)
            | ([Handle<T[K]>] extends [never]
                ? never
                : `${Path}.${K}: ${Handle<T[K]>}`)
            | Violations<T[K], `${Path}.${K}`, Less<D>>;
        }[keyof T & string]
      : never;

type Assert<Holds extends true> = Holds;

type ContractViolations =
  | Violations<SourceControlProvider, "SourceControlProvider", [1, 1, 1, 1, 1]>
  | Violations<ProviderTokenRenewal, "ProviderTokenRenewal", [1, 1, 1, 1, 1]>;

/**
 * Fails to compile, naming each offending member, when the contract stops
 * taking values.
 */
export type SourceControlContractTakesValues = Assert<
  [ContractViolations] extends [never] ? true : ContractViolations
>;
