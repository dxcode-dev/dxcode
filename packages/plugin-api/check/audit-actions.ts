/**
 * A plugin audit row's action is a declared action (`pnpm check` compiles
 * this): an operation's, from the table, or one of `CORE_AUDIT_ACTIONS`.
 * Each `@ts-expect-error` fails the check if its line starts to compile, so
 * widening `PluginAuditAction` toward `string` (a table function's return
 * type, a new member typed `string`) fails here.
 */
import {
  CORE_AUDIT_ACTIONS,
  operationAuditAction,
  type PluginAuditAction,
} from "../src/audit-actions.js";

/** The shape Core's audit row gives its action. */
type Row = { readonly action: PluginAuditAction };

// Declared actions are rows.
export const fromTable: Row = { action: operationAuditAction("exec") };
export const fromList: Row = { action: CORE_AUDIT_ACTIONS.timerFire.action };

// A `let` variable holding an undeclared action.
let undeclared = "orb.exec";
// @ts-expect-error A string variable is no PluginAuditAction.
export const fromVariable: Row = { action: undeclared };
undeclared = "orb.exec2";

// A template string.
declare const kind: string;
// @ts-expect-error A template is no PluginAuditAction.
export const fromTemplate: Row = { action: `orb.${kind}` };

// A spread of `{ action: string }`.
declare const loose: { action: string };
// @ts-expect-error A spread string action is no PluginAuditAction.
export const fromSpread: Row = { ...loose };

// A wrapper that takes `action: string`.
// @ts-expect-error A wrapper's string parameter is no PluginAuditAction.
export const wrap = (action: string): Row => ({ action });
