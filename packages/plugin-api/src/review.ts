import type { PluginReviewPermission } from "./operation.js";
import type { PluginOperation } from "./operations.js";

export {
  listInWords,
  PLUGIN_PERMISSION_REVIEW,
  type PluginReviewManifest,
} from "./permission-reviews.js";

type PermissionOf<Operation> = Operation extends {
  readonly permission: infer Permission;
}
  ? Permission
  : never;
/** Fails to compile when a permission's sentence covers no operation. */
type EveryPermissionCovers<Uncovered extends never> = Uncovered;
export type PluginReviewCoverage = EveryPermissionCovers<
  Exclude<PluginReviewPermission, PermissionOf<PluginOperation>>
>;
