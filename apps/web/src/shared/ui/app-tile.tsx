import type { ReactNode } from "react";
import { cn } from "../utils.js";
import "./app-tile.css";

/**
 * One app on the launcher (Apps): its icon, its name with an optional
 * badge (Draft), and where it comes from (a workspace's name, or
 * Personal). The tile opens the app's page; `render` draws the element
 * that does, such as the router's link, given the tile's class and
 * content. Without it the tile is a plain block.
 *
 * Example: Log Watch's tile reads "Log Watch · Acme".
 */
export function AppTile({
  icon,
  title,
  subtitle,
  badge,
  render,
  className,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  /** Where it comes from: a workspace's name, or Personal. */
  readonly subtitle?: string;
  readonly badge?: ReactNode;
  readonly render?: (props: {
    readonly className: string;
    readonly children: ReactNode;
  }) => ReactNode;
  readonly className?: string;
}) {
  const children = (
    <>
      <span className="dx-app-tile-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="dx-app-tile-title">
        <strong>{title}</strong>
        {badge}
      </span>
      {subtitle === undefined ? null : (
        <span className="dx-app-tile-subtitle">{subtitle}</span>
      )}
    </>
  );
  const tileClass = cn("dx-app-tile", className);
  return render === undefined ? (
    <div className={tileClass}>{children}</div>
  ) : (
    render({ className: tileClass, children })
  );
}

/** Tiles in rows that fill the width, one item each. */
export function AppTileGrid({
  label,
  children,
  className,
}: {
  /** Names the list for assistive technology: "Apps". */
  readonly label: string;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <ul className={cn("dx-app-tile-grid", className)} aria-label={label}>
      {children}
    </ul>
  );
}
