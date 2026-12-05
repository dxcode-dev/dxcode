import * as React from "react";
import { EmptyState } from "../../../shared/ui/empty-state.js";
import { Notice } from "../../../shared/ui/notice.js";
import { attachSlot, screenStore } from "./screen-store.js";

/**
 * A screen's place in its tab: the screen layer draws the screen's frame
 * over this area while it is mounted (wiki/plugin-screens-design.md, "Tab").
 * Leaving the tab unmounts it; the screen then docks if it asked to, or
 * ends. A screen whose install was turned off or removed is gone, and the
 * tab says so.
 *
 * Example: `/launcher/plg_7/oncall` renders `<ScreenSlot screen="plg_7/oncall" />`
 * after `openScreen(...)`.
 */
export function ScreenSlot({ screen }: { readonly screen: string }) {
  const state = React.useSyncExternalStore(
    screenStore.subscribe,
    screenStore.snapshot,
    screenStore.snapshot,
  );
  // The tab's area, for as long as the tab shows it.
  const slotRef = (slot: HTMLDivElement | null) => {
    if (slot === null) return;
    attachSlot(screen, slot);
    return () => attachSlot(screen, undefined);
  };
  const gone = state.gone[screen];
  if (gone !== undefined)
    return (
      <div className="screen-slot">
        <Notice
          title={
            gone.reason === "off"
              ? `${gone.title} was turned off`
              : gone.reason === "removed"
                ? `${gone.title} was removed`
                : `${gone.title} is no longer available`
          }
          description={
            gone.reason === "unavailable"
              ? "It may have been turned off or removed."
              : "Its screens show again when an admin turns it back on."
          }
        />
      </div>
    );
  if (!state.screens.some((entry) => entry.descriptor.key === screen))
    return (
      <div className="screen-slot">
        <EmptyState title="This screen is closed" />
      </div>
    );
  return <div className="screen-slot" ref={slotRef} data-screen={screen} />;
}
