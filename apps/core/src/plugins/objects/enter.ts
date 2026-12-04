import type { PluginInstallRecord } from "../worker-host/host.js";
import { remountDecision } from "./activation.js";
import { objectWorkerCode, objectWorkerId } from "./worker.js";

/**
 * The only place a plugin's class is loaded and mounted as a facet
 * (wiki/plugin-objects-design.md, "Loading and versions"; the architecture
 * check `object-facets` holds `ctx.facets` and `getDurableObjectClass` to
 * this file). Every entry into a host comes through `enterFacet`: it
 * remounts only forward, to a higher activation, keeping the facet's data,
 * and answers `busy` to an entry that loaded an older activation, so a late
 * call never rolls code back.
 */

const FACET = "main";
const ACTIVATION_KEY = "objects:activation";

export interface FacetDependencies {
  readonly state: DurableObjectState;
  readonly db: D1Database;
  readonly loader: WorkerLoader;
  /** The `DX` binding the class gets: Core's loopback, with the install. */
  readonly dx: (props: { readonly installId: string }) => unknown;
}

/**
 * The facet for this entry, mounted on the install's current code; or
 * `stale` when the entry loaded an older activation than the facet runs.
 */
export const enterFacet = async (
  dependencies: FacetDependencies,
  install: PluginInstallRecord,
  activation: number,
  exportName: string,
): Promise<Fetcher | "stale"> => {
  const { state } = dependencies;
  const mounted = await state.storage.get<number>(ACTIVATION_KEY);
  const decision = remountDecision(mounted, activation);
  if (decision === "stale") return "stale";
  if (decision === "remount")
    state.facets.abort(
      FACET,
      new Error("The plugin was updated; its object runs the new version."),
    );
  if (decision !== "keep") await state.storage.put(ACTIVATION_KEY, activation);
  return state.facets.get(FACET, async () => {
    const worker = dependencies.loader.get(objectWorkerId(install), () =>
      objectWorkerCode(
        dependencies.db,
        install,
        dependencies.dx({ installId: install.pluginId }),
      ),
    );
    return { class: worker.getDurableObjectClass(exportName) };
  }) as unknown as Fetcher;
};

/** Moves a facet that runs an older activation onto the new one's code. */
export const refreshFacet = async (
  state: DurableObjectState,
  activation: number,
) => {
  const mounted = await state.storage.get<number>(ACTIVATION_KEY);
  if (remountDecision(mounted, activation) !== "remount") return;
  state.facets.abort(
    FACET,
    new Error("The plugin was updated; its object runs the new version."),
  );
  await state.storage.put(ACTIVATION_KEY, activation);
};

/** Stops the facet; its database stays (the install was turned off). */
export const closeFacet = (state: DurableObjectState) =>
  state.facets.abort(FACET, new Error("The plugin was turned off."));

/** Deletes the facet's database (the install or the instance was removed). */
export const deleteFacet = (state: DurableObjectState) =>
  state.facets.delete(FACET);
