import type { Schema } from "effect";

/**
 * The form of one plugin operation: a call plugin code makes into dx, written
 * once as data (wiki/plugin-api-design.md, "How an operation is defined").
 * Core's dispatcher, the runtime that builds `ctx`, the hosts' allowlists,
 * and the install review read the same definition.
 */

/**
 * Where plugin code runs and calls dx from:
 * - `worker`: the plugin's Cloudflare Dynamic Worker.
 * - `quickjs`: the fallback where a deployment has no Dynamic Worker loader.
 * - `orb`: a process in the Thread's Orb (the manifest's `host.orb` entry).
 * - `program`: a program on a plugin Orb, over HTTP to `DX_API`.
 */
export type PluginRuntime = "worker" | "quickjs" | "orb" | "program";

/**
 * What one call may reach, as dx tells the plugin runtime with the call
 * (`call.grants`). Core computes it from the manifest and where the call
 * runs; the runtime puts an operation on `ctx` only when its grant is true.
 */
export interface PluginCallGrants {
  readonly network: boolean;
  readonly secrets: boolean;
  readonly tools: boolean;
  readonly ai: boolean;
  readonly prompt: boolean;
  readonly notify: boolean;
  readonly quickActions: boolean;
  readonly threads: boolean;
  /** `ctx.$` and `ctx.exec`: commands in the Thread's Orb. */
  readonly shell: boolean;
  /** `permissions.threads` `read`: Thread details and messages. */
  readonly threadRead: boolean;
  /** `permissions.threads` `post`: messages and notes into Threads. */
  readonly threadPost: boolean;
  /** `dx.createAgent(...).run`: only inside a Thread. */
  readonly agents: boolean;
  /** `ctx.plugins.call`, when `permissions.plugins` lists any. */
  readonly plugins?: boolean;
  /** `ctx.views.set`: the install declares views described as data. */
  readonly viewState?: boolean;
  // ─── Install actions (one contract with a program's DX_API) ───
  /** `ctx.threads.open`: a personal or workspace install granted `create`. */
  readonly threadOpen?: boolean;
  /** `ctx.threads.post`: into Threads it opened; `create` or `post`. */
  readonly threadPostOwn?: boolean;
  /** `ctx.identity.token`: a personal or workspace install. */
  readonly identity?: boolean;
  /** `ctx.triggers.url`: an install that declares direct triggers. */
  readonly directTriggers?: boolean;
  /** `ctx.notifications.send`: `permissions.notifications`. */
  readonly notificationsSend?: boolean;
  /** `ctx.notifications.outcome`: an install that provides a channel. */
  readonly notificationsOutcome?: boolean;
  /**
   * `ctx.accounts.complete`: an install that provides a channel kind on
   * `account`.
   */
  readonly accounts?: boolean;
}

export type PluginCallGrant = keyof PluginCallGrants;

/**
 * A manifest permission an install review names in one sentence; see
 * `PLUGIN_PERMISSION_REVIEW`. The keys are the install review's own keys,
 * stable across versions.
 */
export type PluginReviewPermission =
  | "network"
  | "secrets"
  | "tools"
  | "ai"
  | "agents"
  | "threads:create"
  | "threads:read"
  | "threads:post"
  | "shell"
  | "notifications"
  | "ui:prompt"
  | "ui:notify"
  | "ui:quick-action"
  | "plugins";

/**
 * One positional argument of the `ctx` method, and how it fills the input.
 * The runtime turns the plugin's value into JSON the same way for every
 * operation:
 * - `string`: `String(value)`, or `default` when the value is undefined and
 *   the argument has one.
 * - `number`: `Number(value)`; undefined stays undefined.
 * - `json`: a JSON copy of the value, or `default` when there is none.
 * - `fields`: the value is an object whose fields are input fields, such as
 *   the options of `ctx.threads.open({ prompt, key })`. The arguments
 *   before it keep their own fields.
 */
export type PluginOperationArgument<Field extends string = string> =
  | {
      readonly name: Field;
      readonly as: "string" | "number" | "json";
      readonly default?: string | null | Readonly<Record<string, never>>;
    }
  | { readonly name: string; readonly as: "fields" };

/**
 * How the runtime gives the operation to plugin code:
 * - `derived`: `ctx.<namespace>.<method>(...args)`, built from this
 *   definition alone, present when `grant` is.
 * - `custom`: a `ctx` member with a shape of its own (a Thread handle,
 *   `fetch` returning a `Response`, `ctx.$`), written in the runtime.
 * - `none`: not on `ctx`; only a program reaches it, over HTTP.
 */
export type PluginOperationForm = "derived" | "custom" | "none";

export interface PluginOperationSpec<
  Input extends Schema.Top = Schema.Top,
  Output extends Schema.Top = Schema.Top,
> {
  /** One sentence for the reference: what it does. */
  readonly summary: string;
  /** The plugin API version that added it. */
  readonly since: number;
  /**
   * `experimental` until the owner says "no breaking changes"; a `stable`
   * operation only gains optional fields.
   */
  readonly stability: "experimental" | "stable";
  readonly form: PluginOperationForm;
  /**
   * The JSON it takes. Its type is the SDK's, and dx decodes a program's
   * request with it.
   */
  readonly input: Input;
  /** What it returns. */
  readonly output: Output;
  /** The `ctx` method's arguments, in order, each one input field. */
  readonly args: ReadonlyArray<
    PluginOperationArgument<
      unknown extends Input["Type"] ? string : keyof Input["Type"] & string
    >
  >;
  /** The call grant that puts it on `ctx`; dx refuses the call without it. */
  readonly grant?: PluginCallGrant;
  /** The manifest permission whose review sentence covers it. */
  readonly permission?: PluginReviewPermission;
  /** Where dx serves it. */
  readonly runtimes: ReadonlyArray<PluginRuntime>;
  /**
   * It waits on a person or another agent, so a host's own time limit for
   * the plugin's code pauses meanwhile.
   */
  readonly waitsOnPeople?: true;
  /** Its limits, by name. Core enforces them; the SDK states them. */
  readonly limits?: Readonly<Record<string, number>>;
}

/**
 * Defines one operation. Its input and output are Effect schemas: one
 * definition gives the SDK's types and the check dx runs on a program's
 * request.
 *
 * ```ts
 * defineOperation({
 *   summary: "Reads one key of the install's storage.",
 *   since: 1,
 *   stability: "experimental",
 *   form: "derived",
 *   input: Schema.Struct({ key: Schema.String }),
 *   output: Schema.Unknown,
 *   args: [{ name: "key", as: "string" }],
 *   runtimes: ["worker", "quickjs", "orb", "program"],
 * })
 * ```
 */
export const defineOperation = <
  const Input extends Schema.Top,
  const Output extends Schema.Top,
  const Spec extends PluginOperationSpec<Input, Output>,
>(
  spec: Spec & { readonly input: Input; readonly output: Output },
): Spec => spec;
