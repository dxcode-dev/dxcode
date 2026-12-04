import type * as React from "react";
import { PluginStatusBadge } from "./plugin-status-badge.js";

interface Item {
  readonly key: string;
  readonly name: string;
  /** The name is a sentence, not a name or path, so it is not monospace. */
  readonly sentence?: boolean;
  readonly detail?: string;
  /** A short status after the detail, such as "Needs review". */
  readonly status?: string;
  /** Colors the status: an update's added, changed, or removed item. */
  readonly tone?: "added" | "changed" | "removed" | "unchanged";
  /** Shows the detail in full on its own line, such as a value kept. */
  readonly wrap?: boolean;
}

/** One kind of item in a bundle, as a titled list. */
export type PluginBundleGroupItem = Item;

export function PluginBundleGroup({
  icon,
  title,
  items,
}: {
  readonly icon: React.ReactNode;
  readonly title: string;
  readonly items: ReadonlyArray<Item>;
}) {
  if (items.length === 0) return null;
  return (
    <section className="plugin-bundle-group" aria-label={title}>
      <h3>
        {icon}
        <span>{title}</span>
        <span className="plugin-bundle-count">{items.length}</span>
      </h3>
      <ul>
        {items.map((item) => (
          <li
            key={item.key}
            className={item.wrap === true ? "plugin-bundle-wrap" : undefined}
          >
            {item.sentence === true ? (
              <span className="plugin-bundle-sentence">{item.name}</span>
            ) : (
              <code>{item.name}</code>
            )}
            {item.detail === undefined || item.detail === "" ? null : (
              <span className="plugin-bundle-detail" title={item.detail}>
                {item.detail}
              </span>
            )}
            {item.status === undefined ? null : (
              <PluginStatusBadge tone={item.tone} label={item.status} />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
