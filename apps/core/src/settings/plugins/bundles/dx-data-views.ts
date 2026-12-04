import {
  DATA_VIEW_PLACES,
  type DataViewPlace,
  dxDrawnPartsRefusal,
  MAX_DATA_VIEW_BYTES,
  MAX_DATA_VIEW_TITLE,
  type PluginDataViewEntry,
  PluginViewId,
  RESERVED_DATA_VIEW_IDS,
  validateDataView,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import {
  type BundleFolder,
  isRecord,
  manifestPath,
  skipUnknownFields,
} from "./bundle-reader.js";
import type { PluginCodeModule } from "./dx-extension.js";
import { isScreenEntry } from "./dx-screens.js";
import {
  guard,
  guardHint,
  PluginGuardBindings,
} from "../../../plugins/guards.js";

/**
 * Reads the array form of `extensions["dev.dxcode"].views`: views
 * described as data, each a JSON file in the plugin that dx draws with its
 * own parts. Every file is parsed and validated here, at install, so a
 * broken view never reaches a browser. A view that fails is left out and
 * listed as skipped with the part and field at fault; the rest of the
 * plugin installs. The files are stored with the version's files.
 */

const ENTRY_FIELDS = ["id", "title", "icon", "show", "file"];

export interface ReadDataViews {
  readonly entries: ReadonlyArray<PluginDataViewEntry>;
  /** Each view's file, stored beside the version's modules. */
  readonly files: ReadonlyArray<PluginCodeModule>;
}

const sha256 = async (text: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

export const readDxDataViews = Effect.fn("readDxDataViews")(function* (
  folder: BundleFolder,
  raw: ReadonlyArray<unknown>,
  label: string,
  /** Resolves an entry's icon as other item icons resolve. */
  resolveIcon: (raw: unknown, path: string) => string | undefined,
  /** The channel kinds the manifest declares, which an address part names. */
  declaredKinds: ReadonlyArray<string>,
) {
  const skip = (index: number, reason: string) =>
    folder.skip(`${label}.views[${index}]`, `This view is left out. ${reason}`);
  const entries: Array<PluginDataViewEntry> = [];
  const files: Array<PluginCodeModule> = [];
  // How many views a plugin declares is the views.perPlugin guard. With a
  // screen, dx-extension.ts refuses more; without one, the ones past it
  // are left out, as before screens.
  const most = guard(yield* PluginGuardBindings, "views.perPlugin");
  if (raw.length > most)
    folder.skip(
      `${label}.views`,
      `A plugin declares at most ${most.toLocaleString("en-US")} views ${guardHint("views.perPlugin")} The ones after it are left out.`,
    );
  for (const [index, item] of raw.slice(0, most).entries()) {
    // A screen (dx-screens.ts) names a module instead of a file.
    if (isScreenEntry(item)) continue;
    if (!isRecord(item)) {
      skip(index, "Each view is an object with id, title, file, and show.");
      continue;
    }
    skipUnknownFields(
      (path, reason) => folder.skip(path, reason),
      item,
      ENTRY_FIELDS,
      `${label}.views[${index}]`,
    );
    const id = item.id;
    if (!Schema.is(PluginViewId)(id)) {
      skip(
        index,
        `id is ${JSON.stringify(id)}; it must be 1 to 48 lowercase letters, digits, and hyphens, starting with a letter.`,
      );
      continue;
    }
    if (Object.hasOwn(RESERVED_DATA_VIEW_IDS, id)) {
      skip(
        index,
        `The id ${id} is taken by ${RESERVED_DATA_VIEW_IDS[id as keyof typeof RESERVED_DATA_VIEW_IDS]}; give the view another id.`,
      );
      continue;
    }
    if (entries.some((entry) => entry.id === id)) {
      skip(index, `Another view already has the id ${id}.`);
      continue;
    }
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (title.length < 1 || title.length > MAX_DATA_VIEW_TITLE) {
      skip(index, `title must be 1 to ${MAX_DATA_VIEW_TITLE} characters.`);
      continue;
    }
    const show = item.show ?? ["page"];
    if (
      !Array.isArray(show) ||
      show.length === 0 ||
      show.some(
        (place) =>
          !(DATA_VIEW_PLACES as ReadonlyArray<unknown>).includes(place),
      )
    ) {
      skip(
        index,
        `show is ${JSON.stringify(show)}; it lists where the view shows: ${DATA_VIEW_PLACES.join(", ")}.`,
      );
      continue;
    }
    // One setup per install: Integrations and the app draw one view there.
    if (
      show.includes("settings") &&
      entries.some((entry) => entry.show.includes("settings"))
    ) {
      skip(
        index,
        `Another view already shows in settings (${entries.find((entry) => entry.show.includes("settings"))?.id}); a plugin has one.`,
      );
      continue;
    }
    const path =
      typeof item.file === "string" ? manifestPath(item.file) : "outside";
    if (path === "outside" || path === "" || !path.endsWith(".json")) {
      skip(index, "file must name a .json file inside the plugin.");
      continue;
    }
    if (!folder.files.has(path)) {
      skip(index, `${path} is missing.`);
      continue;
    }
    const text = yield* folder.read(path, MAX_DATA_VIEW_BYTES);
    if (!text.ok) {
      skip(index, `${path}: ${text.reason}`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.text);
    } catch (error) {
      skip(
        index,
        `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
      );
      continue;
    }
    const checked = validateDataView(parsed);
    if (!checked.ok) {
      // One entry per problem, each naming the part and field, under the
      // file's path: the reasons are short, so none is cut.
      skip(index, `${path} does not describe a view; its problems follow.`);
      for (const error of checked.errors) folder.skip(path, error);
      continue;
    }
    const drawn = dxDrawnPartsRefusal(
      checked.view,
      show as ReadonlyArray<string>,
      declaredKinds,
    );
    if (drawn !== undefined) {
      skip(index, `${path}: ${drawn}`);
      continue;
    }
    const icon =
      item.icon === undefined
        ? undefined
        : resolveIcon(item.icon, `views[${index}].icon`);
    entries.push({
      id,
      title,
      ...(icon === undefined ? {} : { icon }),
      show: [...new Set(show as ReadonlyArray<DataViewPlace>)],
      file: path,
      integrity: yield* Effect.promise(() => sha256(text.text)),
      bytes: new TextEncoder().encode(text.text).byteLength,
    });
    if (!files.some((file) => file.path === path))
      files.push({ path, content: text.text });
  }
  return { entries, files } satisfies ReadDataViews;
});
