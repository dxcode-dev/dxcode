import type * as React from "react";
import { cn } from "../utils.js";
import "./dock.css";
import { Tooltip } from "./tooltip.js";

/**
 * dx's dock: the thin bar of apps at the edge of the screen, as on a
 * desktop operating system. `vertical` runs down the left edge with icons
 * only and each name in a tooltip; `horizontal` runs along a phone's bottom
 * edge with a short name under each icon.
 *
 * Arrow keys move between its items (Up and Down, or Left and Right), and
 * Home and End go to the first and the last; Tab reaches each item too.
 *
 * Example: Threads, Projects, Log Watch, a separator, Apps, and at the foot
 * the person's avatar.
 */
export function Dock({
  label,
  itemsLabel = "Apps",
  orientation = "vertical",
  children,
  className,
}: {
  /** Names the navigation landmark for assistive technology: "Dock". */
  readonly label: string;
  /** Names the row of items inside it, which owns the arrow keys: "Apps". */
  readonly itemsLabel?: string;
  readonly orientation?: "vertical" | "horizontal";
  readonly children: React.ReactNode;
  readonly className?: string;
}) {
  return (
    <nav
      aria-label={label}
      className={cn("dx-dock", className)}
      data-orientation={orientation}
    >
      {/* A toolbar owns its arrow keys, so the app's own shortcuts (such
          as Down for the next Thread) leave them to the dock. */}
      <div
        role="toolbar"
        aria-label={itemsLabel}
        aria-orientation={orientation}
        className="dx-dock-items"
        onKeyDown={(event) => moveFocus(event, orientation)}
      >
        {children}
      </div>
    </nav>
  );
}

const ITEM = "[data-dock-item]";

/** Arrow keys, Home, and End move focus among the dock's items. */
const moveFocus = (
  event: React.KeyboardEvent<HTMLElement>,
  orientation: "vertical" | "horizontal",
) => {
  const previous = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
  const next = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
  if (![previous, next, "Home", "End"].includes(event.key)) return;
  const items = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(ITEM),
  ].filter((item) => !item.hasAttribute("disabled"));
  const at = items.findIndex((item) => item.contains(document.activeElement));
  if (at === -1) return;
  const to =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : event.key === next
          ? Math.min(at + 1, items.length - 1)
          : Math.max(at - 1, 0);
  event.preventDefault();
  items[to]?.focus();
};

/** What an item's element receives: spread it onto a link or a button. */
export interface DockItemProps {
  readonly className: string;
  /** Its name, the count, and the icon; the name is what it is called. */
  readonly children: React.ReactNode;
  readonly "aria-current": "page" | undefined;
  /** The item's name, for finding it among the dock's items. */
  readonly "data-dock-item": string;
  readonly "data-selected": "" | undefined;
}

/**
 * One app in the dock: its icon, its name, and a mark when it is the app in
 * front (`selected`). `render` draws the element that opens it, such as the
 * router's link, given the props to spread on it. `count` shows a number on
 * the icon's corner, such as unread mail.
 */
export function DockItem({
  icon,
  label,
  selected = false,
  count,
  tooltip = true,
  render,
}: {
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly selected?: boolean;
  /** Unread or waiting items; hidden at 0. */
  readonly count?: number;
  /** The name in a tooltip, on a vertical dock. */
  readonly tooltip?: boolean;
  readonly render: (props: DockItemProps) => React.ReactElement;
}) {
  const counted = count !== undefined && count > 0;
  // The name is the item's own text, so what people read and what a
  // screen reader says match: "Mail" and then ", 3 unread".
  const element = render({
    className: "dx-dock-item",
    "aria-current": selected ? "page" : undefined,
    "data-dock-item": label,
    "data-selected": selected ? "" : undefined,
    children: (
      <>
        <span className="dx-dock-item-icon" aria-hidden="true">
          {icon}
          {counted ? (
            <span className="dx-dock-item-count">
              {count > 99 ? "99+" : count}
            </span>
          ) : null}
        </span>
        <span className="dx-dock-item-label">{label}</span>
        {counted ? (
          <span className="dx-dock-item-unread">, {count} unread</span>
        ) : null}
      </>
    ),
  });
  return tooltip ? (
    <Tooltip content={label} side="right" delay={500}>
      {element as React.ReactElement<Record<string, unknown>>}
    </Tooltip>
  ) : (
    element
  );
}

/** A thin line between groups of items, such as before Apps. */
export function DockSeparator() {
  return <hr className="dx-dock-separator" />;
}

/** Pushes what follows to the dock's far end, such as the avatar. */
export function DockSpacer() {
  return <span className="dx-dock-spacer" aria-hidden="true" />;
}
