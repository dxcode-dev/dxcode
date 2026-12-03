/**
 * A compile-time check that a contract takes values: no member of a contract
 * a registry registers (`SourceControlProvider`, `ProviderTokenRenewal`)
 * takes a D1 database or a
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

/** How deep the check looks into a contract's members. */
type CheckDepth = [1, 1, 1, 1, 1];

/**
 * `T` when every member of the contract takes and answers values; otherwise
 * a type naming each offending member, so the registration that asks for it
 * fails to compile with that path. A registry types what it registers with
 * it, so any contract a registry takes is checked without being listed.
 * Example: a builder typed `(handles) => ContractTakesValues<SourceControlProvider>`
 * stops compiling when a member gains a `db: D1Database` parameter, with
 * `"SourceControlProvider.checkRunStart(param 0): D1Database"`.
 */
export type ContractTakesValues<T, Name extends string = "contract"> = [
  Violations<T, Name, CheckDepth>,
] extends [never]
  ? T
  : { readonly "contract takes values": Violations<T, Name, CheckDepth> };
