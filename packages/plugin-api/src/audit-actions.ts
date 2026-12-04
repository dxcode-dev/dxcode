import {
  PLUGIN_OPERATIONS,
  type PluginOperationName,
  type PluginOperations,
} from "./operations.js";

/**
 * Every action a plugin audit row (`plugin_audit`) can carry is either an
 * operation's, in its `audit` entry in `PLUGIN_OPERATIONS`, or one of these:
 * rows Core writes for a plugin's work that no operation call stands for.
 * An audit reader finds every action in those two places. Core reads an
 * action from here or from the table and never writes one as a string
 * (check-core-architecture.mjs, audit-action-literals). Example:
 * `action: CORE_AUDIT_ACTIONS.draftLoad.action`.
 */
export const CORE_AUDIT_ACTIONS = {
  agentModeStart: {
    action: "agent.mode.start",
    records:
      "A person started a Thread in a plugin's agent mode, or a plugin agent's run started its Thread in a mode.",
  },
  draftLoad: {
    action: "draft.load",
    records:
      "A draft plugin was loaded or reloaded into a Thread from its Orb (dxd plugin load), or its load was refused.",
  },
  draftUnload: {
    action: "draft.unload",
    records: "A draft plugin was unloaded from a Thread (dxd plugin unload).",
  },
  serviceHttp: {
    action: "service.http",
    records:
      "A request reached a plugin's HTTP service through dx, with the service's answer or why it had none.",
  },
  viewCall: {
    action: "view.call",
    records:
      "A plugin view called its plugin's data route on behalf of the person viewing it.",
  },
  timerFire: {
    action: "timer.fire",
    records:
      "A plugin's timer came due and dx fired it, failed to, or held it back because its install does not run (rejected, marked skipped).",
  },
  eventDeliver: {
    action: "event.deliver",
    records:
      "dx delivered an event to a subscribing plugin's handler, as the person or install the handler ran as.",
  },
  objectCreate: {
    action: "object.create",
    records:
      "An instance of a plugin's own object was created by its first call.",
  },
  objectRefresh: {
    action: "object.refresh",
    records:
      "An instance of a plugin's own object moved to the install's new version, keeping its data.",
  },
  objectDestroy: {
    action: "object.destroy",
    records:
      "An instance of a plugin's own object and its data were destroyed: by objects.delete, or with its removed install or deleted Thread.",
  },
  objectCall: {
    action: "object.call",
    records:
      "A call to a method of a plugin's own object was refused or failed; a call that works writes no row.",
  },
} as const satisfies Record<
  string,
  { readonly action: string; readonly records: string }
>;

/** An action from `CORE_AUDIT_ACTIONS`. */
export type CoreAuditAction =
  (typeof CORE_AUDIT_ACTIONS)[keyof typeof CORE_AUDIT_ACTIONS]["action"];

/** An action a call's function or its literal names: `(input) => "a" | "b"` gives `"a" | "b"`. */
type ActionOf<Action> = Action extends (...args: never[]) => infer Named
  ? Named
  : Action;

/** The audit action, or actions, the operation `Name` declares in the table. */
export type OperationAuditActionOf<Name extends PluginOperationName> =
  PluginOperations[Name] extends {
    readonly audit: { readonly action: infer Action };
  }
    ? ActionOf<Action>
    : never;

/** Every audit action the operation table declares. */
export type OperationAuditAction = {
  [Name in PluginOperationName]: OperationAuditActionOf<Name>;
}[PluginOperationName];

/**
 * Every action a plugin audit row can carry: an operation's, from the
 * table, or one of `CORE_AUDIT_ACTIONS`. A row typed with it refuses any
 * other string, wherever it was built.
 */
export type PluginAuditAction = OperationAuditAction | CoreAuditAction;

/**
 * The audit action an operation's own function writes when its table entry
 * says `writtenByFunction`, read from the table so the row carries exactly
 * the table's name. Throws for an operation with no fixed action. Example:
 * `operationAuditAction("exec")` is `"shell.exec"`.
 */
export const operationAuditAction = <Name extends PluginOperationName>(
  name: Name,
): OperationAuditActionOf<Name> => {
  const audit = (
    PLUGIN_OPERATIONS[name] as {
      readonly audit?: { readonly action: unknown };
    }
  ).audit;
  if (typeof audit?.action !== "string")
    throw new Error(`The operation ${name} has no fixed audit action.`);
  return audit.action as OperationAuditActionOf<Name>;
};
