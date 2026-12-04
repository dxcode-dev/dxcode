import type { LimitRefusal, PlainRefusal } from "@dxcode/plugin-api";

// The operation table's refusal vocabulary, export-name pattern, and the
// operations a screen may call, for `@dx/api` and `@dx/client`, which read
// the table only through this package. From the schema-free `operation`
// entry, so the web app's first load carries no table.
export {
  PLUGIN_EXPORT_NAME,
  PLUGIN_REFUSAL_CODES,
} from "@dxcode/plugin-api/operation";
export type { PluginRefusal, WebOperationName } from "@dxcode/plugin-api";

/**
 * An error a dx module throws when a plugin operation is refused, such as a
 * notification send whose text is too long: Core's dispatcher answers the
 * plugin with its `refusal`. A refusal for a limit is the `LimitRefusal`
 * that `limitRefusal` built from the limit, so its sentence states the
 * table's number; any other is one of the operation's refusal codes, with
 * the error's message. Only an error of this class is read that way; a
 * `refusal` field on any other thrown object is not, so an error from
 * elsewhere never becomes a refusal by accident.
 */
export abstract class PluginOperationRefusal extends Error {
  abstract readonly refusal: PlainRefusal | LimitRefusal;
}
