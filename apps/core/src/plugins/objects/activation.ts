/**
 * What a plugin object's host does about its facet for one entry, from the
 * activation the facet runs and the one the entry loaded
 * (wiki/plugin-objects-design.md, "Loading and versions"): mount the first
 * time, remount only forward to a higher activation (keeping the facet's
 * data), keep the same one, and answer `busy` (`stale`) to an entry that
 * loaded an older one, so a late call never rolls a plugin's code back.
 */
export const remountDecision = (
  mounted: number | undefined,
  entry: number,
): "keep" | "mount" | "remount" | "stale" =>
  mounted === undefined
    ? "mount"
    : entry > mounted
      ? "remount"
      : entry < mounted
        ? "stale"
        : "keep";
