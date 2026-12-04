import type {
  DataViewDefinition,
  DataViewPart,
  DxDrawnPartType,
} from "./data-view.js";
import { DX_DRAWN_PART_TYPES } from "./data-view.js";

/**
 * A plugin's `settings` view: its setup, which Settings → Integrations & MCP
 * draws as a card today and the plugin's app draws in its Settings tab
 * later, from the same definition. A plugin that declares a channel kind
 * and no view for `settings` gets the default below, built from the two
 * parts dx draws: the viewer's address for each kind, then the install's
 * settings form. Example, for a plugin that declares the kind `chat`:
 * `{ "title": "Chat", "parts": [ { "type": "address", "kind": "chat" },
 * { "type": "settings" } ] }`.
 */

/** A part dx draws, wherever it sits in the view (tabs included). */
export type DxDrawnPart = DataViewPart & { readonly type: DxDrawnPartType };

const isDrawn = (part: DataViewPart): part is DxDrawnPart =>
  (DX_DRAWN_PART_TYPES as ReadonlyArray<string>).includes(part.type);

/** The parts dx draws in a view, in order, those inside tabs included. */
export const dxDrawnParts = (
  parts: ReadonlyArray<DataViewPart>,
): ReadonlyArray<DxDrawnPart> =>
  parts.flatMap((part) =>
    part.type === "tabs"
      ? part.tabs.flatMap((tab) => dxDrawnParts(tab.parts))
      : isDrawn(part)
        ? [part]
        : [],
  );

/**
 * Why a view may not hold the parts dx draws, or undefined when it may.
 * They need an install and its viewer, so the view shows only in
 * `settings`; an address names a kind the plugin declares.
 */
export const dxDrawnPartsRefusal = (
  view: Pick<DataViewDefinition, "parts">,
  show: ReadonlyArray<string>,
  declaredKinds: ReadonlyArray<string>,
): string | undefined => {
  const drawn = dxDrawnParts(view.parts);
  if (drawn.length === 0) return undefined;
  if (show.some((place) => place !== "settings"))
    return `It holds ${drawn[0]?.type === "address" ? "an address" : "a settings"} part, which dx draws only on the install's setup: its show must be ["settings"].`;
  const unknown = drawn.find(
    (part) => part.type === "address" && !declaredKinds.includes(part.kind),
  );
  return unknown?.type === "address"
    ? `Its address part names ${unknown.kind}, which the plugin does not declare in channels${declaredKinds.length === 0 ? "" : ` (it declares ${declaredKinds.join(", ")})`}.`
    : undefined;
};

/**
 * The `settings` view of a plugin that declares channel kinds and no view
 * of its own for `settings`: an address per kind, then its settings form
 * when it has settings.
 */
export const defaultSettingsView = (plugin: {
  /** The plugin as people know it: its display name. */
  readonly title: string;
  readonly kinds: ReadonlyArray<string>;
  readonly hasSettings: boolean;
}): DataViewDefinition => ({
  title: plugin.title.slice(0, 80),
  parts: [
    ...plugin.kinds.map((kind) => ({ type: "address" as const, kind })),
    ...(plugin.hasSettings ? [{ type: "settings" as const }] : []),
  ],
});

/** An install's setup view: its own file, or the default dx builds. */
export type SetupView =
  | {
      readonly kind: "file";
      /** The entry of its view that shows in `settings`. */
      readonly view: { readonly id: string; readonly integrity: string };
    }
  | { readonly kind: "default"; readonly definition: DataViewDefinition };

/**
 * The view an install's setup draws, or undefined when it has none: a
 * plugin that declares neither a channel kind nor a view for `settings`
 * has no setup card. Example: a plugin that declares `chat` and no view
 * gets the default, an address for `chat` and then its settings form.
 */
export const setupViewOf = (plugin: {
  readonly displayName: string;
  readonly code?:
    | {
        readonly channels?: ReadonlyArray<{ readonly kind: string }>;
        readonly dataViews?: ReadonlyArray<{
          readonly id: string;
          readonly integrity: string;
          readonly show: ReadonlyArray<string>;
        }>;
        readonly settings?: ReadonlyArray<unknown>;
      }
    | undefined;
}): SetupView | undefined => {
  const own = plugin.code?.dataViews?.find(({ show }) =>
    show.includes("settings"),
  );
  if (own !== undefined)
    return {
      kind: "file",
      view: { id: own.id, integrity: own.integrity },
    };
  const kinds = (plugin.code?.channels ?? []).map(({ kind }) => kind);
  return kinds.length === 0
    ? undefined
    : {
        kind: "default",
        definition: defaultSettingsView({
          title: plugin.displayName,
          kinds,
          hasSettings: (plugin.code?.settings ?? []).length > 0,
        }),
      };
};
