import { lazyComponent } from "../../shared/stale-chunk.js";

/**
 * The new shell's dock, in its own chunk: a person with "New shell" off
 * never downloads it.
 */
export const ProductDock = lazyComponent(() =>
  import("./product-dock.js").then((module) => ({
    default: module.ProductDock,
  })),
);
