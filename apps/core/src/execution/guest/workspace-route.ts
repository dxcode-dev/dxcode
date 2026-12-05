import { executionWorkspaceLogger } from "../../logging.js";
import type {
  DxdRouteUnavailable,
  WorkspaceSandboxRoute,
} from "./dxd-guest-client.js";

/**
 * Whether the Thread's dxd serves `sandbox` now, as the Thread execution
 * object answers after waiting up to `waitMs` (`threadSandboxReadiness`).
 */
export type WorkspaceSandboxReadiness = (
  waitMs: number,
) => Promise<
  | { readonly ready: true; readonly release: string | null }
  | { readonly ready: false; readonly reason: "not-ready" | "outdated" }
>;

/**
 * How long a turn's first sandbox waits for the Thread's dxd before it takes
 * the provider route. A warm Orb's daemon is already registered; a woken
 * one reconnects within a few seconds of the wake. A fresh Orb's first
 * registration took up to 11.7 s (Agent37, on the #3010 and #3019
 * previews): a shorter wait would send that turn to the provider route,
 * where Boat and Agent37 fail every command once the workspace's variables
 * pass the command line's limit.
 */
export const DXD_ROUTE_READY_WAIT_MS = 15_000;

/**
 * Who owns the Thread, so source control can say which providers with a
 * command-line tool they connected (GitHub's `gh` gets dx's wrapper). The
 * agent acts without the person's session, so it comes from D1.
 */
export const readOwnerActivationSettings = async (
  db: D1Database,
  threadId: string,
): Promise<{ readonly ownerUserId: string | undefined }> => {
  const row = await db
    .prepare("SELECT owner_user_id FROM threads WHERE id = ?")
    .bind(threadId)
    .first<{ owner_user_id: string }>();
  return { ownerUserId: row?.owner_user_id };
};

/**
 * The same settings from an owner the caller already read: no D1 read.
 * Example: activation's target read found the owner.
 */
export const ownerActivationSettings = (owner: {
  readonly userId: string;
}) => ({
  ownerUserId: owner.userId,
});

/**
 * The route the agent's sandbox takes for this activation: dxd when the
 * Thread's daemon serves `sandbox` within the bound, else the provider,
 * with the reason.
 *
 * The provider route stays as the fallback, never as a choice: the local
 * runtime and runners need it always, and any provider needs it for a turn
 * whose dxd is not registered yet (`not-ready`) or predates the route
 * (`outdated`), and for one operation no attempt delivered, a command dxd
 * answered `not-started` included (`dxdRoutedSandbox`).
 */
export const chooseWorkspaceSandboxRoute = async (input: {
  readonly provider: string;
  /** Undefined where the deployment has no Thread execution object. */
  readonly readiness: WorkspaceSandboxReadiness | undefined;
  readonly waitMs?: number;
}): Promise<WorkspaceSandboxRoute> => {
  // The local runtime and runners map the guest's `/home/user` onto a
  // Thread folder in their provider API; dxd's sandbox route takes paths
  // as given, so on a Mac it would write to `/home/user` itself (ENOTSUP).
  if (
    input.provider === "local" ||
    input.provider === "runner" ||
    input.readiness === undefined
  )
    return { route: "provider", reason: "unsupported" };
  const readiness = await input.readiness(
    input.waitMs ?? DXD_ROUTE_READY_WAIT_MS,
  );
  return readiness.ready
    ? { route: "dxd", release: readiness.release }
    : { route: "provider", reason: readiness.reason };
};

/**
 * The `onFallback` of a Thread's routed sandbox: one
 * `workspace_sandbox_route_fallback` line per operation that ran on the
 * provider, with why dxd could not take it.
 */
export const logSandboxFallback =
  (threadId: string, provider: string) =>
  (operation: string, cause: DxdRouteUnavailable) =>
    executionWorkspaceLogger.warn(
      "A sandbox operation took the provider route.",
      {
        event: "workspace_sandbox_route_fallback",
        threadId,
        provider,
        operation,
        reason: cause.reason,
      },
    );
