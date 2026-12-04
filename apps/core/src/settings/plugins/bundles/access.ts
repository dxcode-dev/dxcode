import {
  type PluginTarget,
  type Principal,
  SettingsScopeForbidden,
  WorkspaceRole,
  WorkspaceSlug,
  workspaceRoleHasPermission,
} from "@dx/domain";
import { Effect, Option, Schema } from "effect";
import { SettingsService } from "../../service.js";

/**
 * Proof that the person who caused a plugin call may change the install: a
 * workspace admin (`integrations:manage`), or a personal install's owner.
 * Only `authorizePluginBundles` below builds it, in the same step that
 * decides `canMutate`, so nothing else can turn "may change" into a proof: a
 * hook the table keeps to managers (`causedBy: "manager"`, such as
 * `conversation.places`) runs only with one. The brand is a type; a cast
 * anywhere but this file counts in `brand-forgeries` (BRAND_OWNERS in
 * scripts/check-core-architecture.mjs).
 *
 * Example: Settings asks Slack for its channels with the admin's
 * `InstallManager`; a member's read gets none, so dx never asks.
 */
declare const manages: unique symbol;

export type InstallManager = {
  readonly [manages]: "InstallManager";
  /** The person who may change the install. */
  readonly userId: string;
};

export type RouteScope =
  | { readonly mode: "personal" }
  | { readonly mode: "workspace"; readonly workspaceSlug: string };

export interface BundleAccess {
  readonly target: PluginTarget;
  readonly canMutate: boolean;
  /** The caller's proof, exactly when `canMutate`. */
  readonly manager: InstallManager | undefined;
}

/**
 * A person's tie to an install's target: whether they own a personal
 * install, or their role in the workspace of a workspace install (undefined
 * when they are not an active member of it).
 */
export type InstallTie =
  | { readonly scope: "personal"; readonly owns: boolean }
  | { readonly scope: "workspace"; readonly role: string | undefined };

/**
 * Whether a person may change an install, its settings included: a personal
 * install's owner; for a workspace install, a member whose role has
 * `integrations:manage` (`owner` and `admin`). The one answer for Settings
 * (`authorizePluginBundles`), Apps (an app's `role`), and a settings-only
 * view's actions (`plugins/views/data-routes.ts`).
 *
 * Example: Acme's Slack is changed by Ada (`admin`), not by Ben (`member`).
 */
export const mayChangeInstall = (tie: InstallTie): boolean =>
  tie.scope === "personal"
    ? tie.owns
    : Schema.is(WorkspaceRole)(tie.role) &&
      workspaceRoleHasPermission(tie.role, "integrations:manage");

const decided = (
  target: PluginTarget,
  userId: string,
  canMutate: boolean,
): BundleAccess => ({
  target,
  canMutate,
  manager: canMutate ? ({ userId } as InstallManager) : undefined,
});

export const authorizePluginBundles = Effect.fn("authorizePluginBundles")(
  function* (route: RouteScope, principal: Principal) {
    const settings = yield* SettingsService;
    if (route.mode === "personal") {
      yield* settings.personal(principal);
      return decided(
        { scope: "personal", id: principal.userId },
        principal.userId,
        // Personal Plugins are always the caller's own.
        mayChangeInstall({ scope: "personal", owns: true }),
      );
    }
    const slug = Schema.decodeOption(WorkspaceSlug)(route.workspaceSlug);
    if (Option.isNone(slug)) {
      return yield* new SettingsScopeForbidden({ scope: "workspace" });
    }
    const access = yield* settings.workspace(principal, slug.value);
    return decided(
      { scope: "workspace", id: access.workspace.workspace.id },
      principal.userId,
      mayChangeInstall({ scope: "workspace", role: access.workspace.role }),
    );
  },
);
