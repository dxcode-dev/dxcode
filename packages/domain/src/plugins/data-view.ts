import { PLUGIN_GUARDS, PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
/**
 * A plugin view described as data: a JSON file in the plugin's package that
 * dx draws with its own UI parts. Parts read their data from paths in the
 * view's state, which the plugin's code sets with
 * `ctx.views.set(viewId, path, value)`. Nothing in a view runs code: state
 * is drawn as text, and actions are dx's own (open or start a Thread, call
 * the plugin, open a link, copy).
 *
 * `validateDataView` checks a file and names the part and field that fail,
 * so an author (usually an agent) can fix it from the message alone.
 */

// ─── Limits ──────────────────────────────────────────────────────────────

/** A view file is at most this many bytes of JSON. */
export const MAX_DATA_VIEW_BYTES = 64 * 1_024;
/** A view's state is at most this many bytes of JSON. */
export const MAX_DATA_VIEW_STATE_BYTES: number =
  PLUGIN_LIMITS["views.set"].stateBytes;
/**
 * The most views (data views and screens together) a stored version holds:
 * the `views.perPlugin` guard's ceiling. The real limit is the guard
 * (default 8), which the bundle reader applies; this only bounds what a
 * stored row decodes.
 */
export const PLUGIN_VIEWS_CEILING: number =
  PLUGIN_GUARDS["views.perPlugin"].ceiling;
/** Parts in one view, counting those inside tabs. */
export const MAX_DATA_VIEW_PARTS = 200;

/**
 * View ids dx keeps for itself, each with what holds it: an app's own tabs
 * in Apps (Settings, About) and a plugin's web app (`app`). Install leaves
 * out a view that takes one, so `/launcher/<install>/settings` is always
 * dx's.
 *
 * Example: a view with id `settings` is left out; one with `setup` installs.
 */
export const RESERVED_DATA_VIEW_IDS = {
  settings: "dx's Settings tab on the plugin's app",
  about: "dx's About tab on the plugin's app",
  app: "a plugin's own web app",
} as const satisfies Record<string, string>;

// ─── Types ───────────────────────────────────────────────────────────────

/**
 * Where a view shows. `settings` is the install's setup: today a card on
 * Settings → Integrations & MCP, later the Settings tab of the plugin's app,
 * drawn by the same renderer from the same file.
 */
export const DATA_VIEW_PLACES = [
  "page",
  "panel",
  "card",
  "app",
  "settings",
] as const;
export type DataViewPlace = (typeof DATA_VIEW_PLACES)[number];

export const DATA_VIEW_PART_TYPES = [
  "heading",
  "text",
  "stat",
  "table",
  "list",
  "chart",
  "log",
  "form",
  "button",
  "tabs",
  "code",
  "badge",
  "empty",
  "address",
  "settings",
] as const;
export type DataViewPartType = (typeof DATA_VIEW_PART_TYPES)[number];

/**
 * Parts dx draws from its own data rather than the view's state: the
 * viewer's address for a channel kind (`address`) and the install's
 * settings form (`settings`). They need the install and the viewer, so a
 * view holding one shows only in `settings`.
 */
export const DX_DRAWN_PART_TYPES = ["address", "settings"] as const;
export type DxDrawnPartType = (typeof DX_DRAWN_PART_TYPES)[number];

export const DATA_VIEW_FORMATS = [
  "text",
  "number",
  "percent",
  "bytes",
  "duration",
  "money",
  "time",
] as const;
/**
 * How a value is written: `percent` reads 0.25 as 25%, `bytes` a byte count,
 * `duration` milliseconds, `money` US dollars, `time` an ISO timestamp.
 */
export type DataViewFormat = (typeof DATA_VIEW_FORMATS)[number];

export const DATA_VIEW_TONES = [
  "neutral",
  "info",
  "success",
  "warning",
  "danger",
] as const;
export type DataViewTone = (typeof DATA_VIEW_TONES)[number];

export const DATA_VIEW_ACTION_TYPES = [
  "open_thread",
  "start_thread",
  "call",
  "open_link",
  "copy",
] as const;
export type DataViewActionType = (typeof DATA_VIEW_ACTION_TYPES)[number];

/** A table column's or stat's `hint` is at most this many characters. */
export const MAX_DATA_VIEW_HINT = 200;
/** An action's `label` is at most this many characters. */
export const MAX_DATA_VIEW_ACTION_LABEL = 40;

interface ActionBase {
  /**
   * Names what the action does where dx draws its button: a table's row
   * button ("Filter", "Open issue") and a list item's action. Without it
   * the button says Open, Investigate, Open Link, Copy, or Run by type.
   */
  readonly label?: string;
}

/**
 * A dx action. Text fields are templates: `{{path}}` is replaced with the
 * value at that path of the view's state, or of the row (`row.<key>`) or
 * form (`form.<name>`) the action belongs to.
 */
export type DataViewAction = ActionBase &
  (
    | {
        readonly type: "open_thread";
        /** The Thread's id, a template such as `{{row.threadId}}`. */
        readonly thread: string;
      }
    | {
        readonly type: "start_thread";
        /** The first message of the new Thread. */
        readonly prompt: string;
        readonly title?: string;
      }
    | {
        readonly type: "call";
        /** A function the plugin exposes (`dx.expose`, manifest `exports`). */
        readonly fn: string;
        /** Arguments; each string in it is a template. */
        readonly args?: Readonly<Record<string, unknown>>;
        /** Where the function's reply goes in the view's state. */
        readonly result?: string;
        /** Asks this question before calling. */
        readonly confirm?: string;
      }
    | { readonly type: "open_link"; readonly url: string }
    | { readonly type: "copy"; readonly text: string }
  );

interface PartBase {
  /** Names the part in error messages; a form's id names its values. */
  readonly id?: string;
  /** Shown only while the value at this path is not empty. */
  readonly when?: string;
  /** Shown only while the value at this path is empty. */
  readonly unless?: string;
}

export interface DataViewColumn {
  readonly key: string;
  readonly label: string;
  /** Explains the column in a tooltip on its header. */
  readonly hint?: string;
  readonly format?: DataViewFormat;
  /** Draws the value as a badge, colored by value. */
  readonly tones?: Readonly<Record<string, DataViewTone>>;
  /** Hidden on phones. */
  readonly secondary?: boolean;
}

export interface DataViewSeries {
  readonly key: string;
  readonly label: string;
}

export interface DataViewOption {
  readonly value: string;
  readonly label: string;
}

export interface DataViewField {
  readonly type: "input" | "select" | "switch" | "textarea";
  readonly name: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly options?: ReadonlyArray<DataViewOption>;
  /** The field's first value, from this path of the state. */
  readonly bind?: string;
  readonly required?: boolean;
}

export type DataViewPart =
  | (PartBase & {
      readonly type: "heading";
      readonly text?: string;
      readonly bind?: string;
      readonly level?: 1 | 2 | 3;
    })
  | (PartBase & {
      readonly type: "text";
      readonly text?: string;
      readonly bind?: string;
      readonly tone?: "default" | "muted";
    })
  | (PartBase & {
      readonly type: "stat";
      readonly label: string;
      /** Explains the number in a tooltip on its label. */
      readonly hint?: string;
      readonly bind: string;
      readonly format?: DataViewFormat;
      readonly detail?: string;
      /** A change since the last period, as a number. */
      readonly change?: string;
      /** Whether a rise is good news (default) or bad news. */
      readonly rising?: "good" | "bad";
    })
  | (PartBase & {
      readonly type: "table";
      readonly label?: string;
      readonly bind: string;
      readonly columns: ReadonlyArray<DataViewColumn>;
      /** The row field that tells rows apart. */
      readonly rowKey?: string;
      readonly rowAction?: DataViewAction;
      readonly empty?: string;
    })
  | (PartBase & {
      readonly type: "list";
      readonly label?: string;
      readonly bind: string;
      readonly primary: string;
      readonly secondary?: string;
      readonly meta?: string;
      readonly badge?: string;
      readonly tones?: Readonly<Record<string, DataViewTone>>;
      readonly itemKey?: string;
      readonly itemAction?: DataViewAction;
      readonly empty?: string;
    })
  | (PartBase & {
      readonly type: "chart";
      readonly kind: "line" | "bar";
      readonly label: string;
      readonly bind: string;
      /** The point field that labels the x axis. */
      readonly x: string;
      readonly series: ReadonlyArray<DataViewSeries>;
      readonly format?: DataViewFormat;
    })
  | (PartBase & {
      readonly type: "log";
      readonly label?: string;
      readonly bind: string;
      readonly empty?: string;
    })
  | (PartBase & {
      readonly type: "form";
      readonly id: string;
      readonly fields: ReadonlyArray<DataViewField>;
      readonly submit: {
        readonly label: string;
        readonly action: DataViewAction;
      };
    })
  | (PartBase & {
      readonly type: "button";
      readonly label: string;
      readonly action: DataViewAction;
      readonly variant?: "default" | "secondary" | "outline" | "danger";
    })
  | (PartBase & {
      readonly type: "tabs";
      readonly tabs: ReadonlyArray<{
        readonly label: string;
        readonly parts: ReadonlyArray<DataViewPart>;
      }>;
    })
  | (PartBase & {
      readonly type: "code";
      readonly text?: string;
      readonly bind?: string;
      readonly language?: string;
    })
  | (PartBase & {
      readonly type: "badge";
      readonly text?: string;
      readonly bind?: string;
      readonly tone?: DataViewTone;
      readonly tones?: Readonly<Record<string, DataViewTone>>;
    })
  | (PartBase & {
      readonly type: "empty";
      readonly title: string;
      readonly description?: string;
    })
  | (PartBase & {
      /**
       * The viewer's own address for a channel kind the plugin declares,
       * drawn by dx: Connect and Remove per install for a kind on
       * `account`; the number, test call, and confirm for `phone`.
       */
      readonly type: "address";
      readonly kind: string;
    })
  | (PartBase & {
      /**
       * The install's settings form, for those who may change the plugin:
       * a workspace admin, or a personal install's owner. Core decides it
       * in one step (`authorizePluginBundles`, apps/core/src/settings/
       * plugins/bundles/access.ts): the list's `canMutate`, which is when
       * the part draws, and the `InstallManager` proof, without which the
       * settings read returns no values, places, or Project choices. Others
       * see nothing here.
       */
      readonly type: "settings";
    });

export interface DataViewDefinition {
  readonly title: string;
  readonly description?: string;
  /** The state a view starts with, before its plugin sets any. */
  readonly state?: unknown;
  readonly parts: ReadonlyArray<DataViewPart>;
}
