import { Context, Effect, Layer } from "effect";
import type { Context as HonoContext } from "hono";
import type { AppEnv, Bindings } from "../http/types.js";
import {
  composeExecutionWorkspaces,
  type ExecutionProvider,
  type ExecutionProviderId,
  type ExecutionWorkspaces as ExecutionWorkspacesShape,
} from "../plugins/execution/provider.js";
import {
  SourceControl,
  type SourceControlShape,
  sourceControlOf,
} from "../source-control/source-control.js";
import { makeExecutionActivation } from "./activation.js";
import { registeredOrbBilling } from "./orb-billing-registration.js";
import {
  executionProvidersFor,
  orbProviderConnectorsFor,
} from "./orb-providers.js";

export type { ExecutionWorkspacesShape };
export { executionProvidersFor };

/**
 * The Thread workspaces service: every Thread's Orb, through the provider
 * its runner profile names. Built once where the Worker starts and where each
 * Durable Object starts, from that entry's `env`, and handed to the code that
 * needs it, as `Threads` is. This module reads no `env` of its own, so
 * loading it builds nothing.
 */
/**
 * What the platform hands the service where it is built: how work outlives
 * the call that started it. The Worker's entry hands `waitUntil`, a Durable
 * Object its own `ctx.waitUntil`, so execution/ imports nothing from
 * cloudflare:workers.
 */
export interface ExecutionPlatform {
  readonly waitUntil: (work: Promise<unknown>) => void;
}

export class ExecutionWorkspaces extends Context.Service<
  ExecutionWorkspaces,
  ExecutionWorkspacesShape
>()("@dx/core/execution/ExecutionWorkspaces") {
  /**
   * The deployment's Execution providers, resolved from the plugin registry
   * and bindings, behind Core's activation pipeline. Every Thread's workspace
   * comes from the provider its runner profile names; none fails closed.
   * `providers` replaces the deployment's, as a test's own do.
   */
  static readonly fromEnv = (
    bindings: Bindings,
    platform: ExecutionPlatform,
    providers: Readonly<
      Partial<Record<ExecutionProviderId, ExecutionProvider>>
    > = executionProvidersFor(bindings, platform),
  ): Layer.Layer<ExecutionWorkspaces> => {
    let activationSourceControl: SourceControlShape | undefined;
    // Built once with the service: activation admits Orb starts with it, and
    // callers read it as `orbBilling`.
    const orbBilling = registeredOrbBilling(bindings);
    return Layer.succeed(
      ExecutionWorkspaces,
      ExecutionWorkspaces.of(
        composeExecutionWorkspaces(
          bindings,
          providers,
          makeExecutionActivation(
            { orbBilling },
            {
              bindings,
              waitUntil: platform.waitUntil,
              // Built on first use, once per service, from the same
              // bindings: activation reads the deployment's source control.
              sourceControl: () => {
                activationSourceControl ??= sourceControlOf(
                  SourceControl.fromEnv(bindings),
                );
                return activationSourceControl;
              },
            },
          ),
          undefined,
          undefined,
          (providerId) =>
            orbProviderConnectorsFor(bindings)[providerId] !== undefined,
          undefined,
          orbBilling,
        ),
      ),
    );
  };
}

/** The service as code receives it: built once where its work starts. */
export type ExecutionWorkspacesLayer = Layer.Layer<ExecutionWorkspaces>;

/**
 * The service's calls from code that is not an Effect. The layer needs
 * nothing, so this answers at once.
 */
export const executionWorkspacesOf = (
  layer: ExecutionWorkspacesLayer,
): ExecutionWorkspacesShape =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* ExecutionWorkspaces;
    }).pipe(Effect.provide(layer)),
  );

/**
 * The request's service, as `app.ts` built it once for the Worker where the
 * request entered. A request that did not pass the app's middleware, such
 * as `ownerRequest`'s for agent tools, automations, and plugins, or a test's,
 * gets one built from its own bindings, as `requestSourceControl` does.
 */
/**
 * The request's own `waitUntil`: the Worker's execution context, or the one
 * `ownerRequest` hands its inner request. Without one (a test's Hono app),
 * the work runs on, detached.
 */
const requestWaitUntil =
  (context: HonoContext<AppEnv>) =>
  (work: Promise<unknown>): void => {
    try {
      context.executionCtx.waitUntil(work);
    } catch {
      void work.catch(() => undefined);
    }
  };

export const requestExecutionWorkspaces = (
  context: HonoContext<AppEnv>,
): ExecutionWorkspacesShape => {
  const built = context.get("executionWorkspaces");
  if (built !== undefined) return built;
  const service = executionWorkspacesOf(
    ExecutionWorkspaces.fromEnv(context.env, {
      waitUntil: requestWaitUntil(context),
    }),
  );
  context.set("executionWorkspaces", service);
  return service;
};
