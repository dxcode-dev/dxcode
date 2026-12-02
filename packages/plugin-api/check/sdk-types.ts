/**
 * Fails to compile when the SDK's generated types and the table disagree:
 * for every operation, the input and output types in
 * `packages/plugin/src/operations.generated.ts` must be assignable both
 * ways with the types Effect derives from the operation's schemas.
 *
 *   pnpm --filter @dxcode/plugin-api check
 */
import type {
  PluginHookTypes,
  PluginOperationTypes,
} from "../../plugin/src/operations.generated.js";
import type {
  DISPATCHER_REFUSALS,
  PluginHookName,
  PluginHooks,
  PluginOperationInput,
  PluginOperationName,
  PluginOperationOutput,
  PluginOperations,
} from "../src/index.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** The operations whose generated types differ from their schemas'. */
type Differ = {
  readonly [Name in PluginOperationName]: Same<
    PluginOperationTypes[Name]["input"],
    PluginOperationInput<Name>
  > extends true
    ? Same<
        PluginOperationTypes[Name]["output"],
        PluginOperationOutput<Name>
      > extends true
      ? never
      : Name
    : Name;
}[PluginOperationName];

/** The operations whose generated refusals differ from the table's. */
type RefusalsDiffer = {
  readonly [Name in PluginOperationName]: Same<
    PluginOperationTypes[Name]["refusals"],
    | PluginOperations[Name]["refusals"][number]
    | (typeof DISPATCHER_REFUSALS)[number]
  > extends true
    ? never
    : Name;
}[PluginOperationName];

/** The hooks whose generated payload or result differ from their schemas'. */
type HooksDiffer = {
  readonly [Name in PluginHookName]: Same<
    PluginHookTypes[Name]["event"],
    PluginHooks[Name]["payload"]["Type"]
  > extends true
    ? Same<
        PluginHookTypes[Name]["result"],
        PluginHooks[Name]["result"]["Type"]
      > extends true
      ? never
      : Name
    : Name;
}[PluginHookName];
type HooksMissing = Exclude<PluginHookName, keyof PluginHookTypes>;
type HooksExtra = Exclude<keyof PluginHookTypes, PluginHookName>;

/** Every operation has generated types, and no generated type is extra. */
type Missing = Exclude<PluginOperationName, keyof PluginOperationTypes>;
type Extra = Exclude<keyof PluginOperationTypes, PluginOperationName>;

type None<Names extends never> = Names;
export type GeneratedTypesMatchTheSchemas = [
  None<Differ>,
  None<RefusalsDiffer>,
  None<HooksDiffer>,
  None<HooksMissing>,
  None<HooksExtra>,
  None<Missing>,
  None<Extra>,
];
