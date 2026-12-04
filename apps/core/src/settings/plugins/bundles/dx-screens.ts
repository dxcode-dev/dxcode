import {
  MAX_WEB_PATH_CHARS,
  type PluginScreenEntry,
  PluginViewId,
  type PluginWebFileEntry,
  SCREEN_PERMISSIONS,
  SCREEN_PLACES,
  ScreenConnectHost,
  type ScreenPermission,
  type ScreenPlace,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import {
  guard,
  guardHint,
  PluginGuardBindings,
} from "../../../plugins/guards.js";
import {
  type BundleFolder,
  isRecord,
  manifestPath,
  reject,
  skipUnknownFields,
} from "./bundle-reader.js";
import { packageable } from "./plugin-package.js";

/**
 * Reads the screens of `extensions["dev.dxcode"].views`: entries with
 * `module` (an ES module under `web/`) instead of `file`, which the plugin's
 * own code draws in a frame (wiki/plugin-screens-design.md, "How the code
 * reaches the browser"). With at least one screen, every file under `web/`
 * is read, checked against the deployment's guards, and hashed; Core
 * stores them in R2 under the install when it installs the version.
 *
 * Unlike a data view, a screen that fails a rule refuses the install: its
 * `connect` and `allow` are what the install review shows, so installing
 * the plugin without it would install something other than what its
 * author wrote. A package without a screen keeps its `web/` folder unread,
 * as before.
 */

const ENTRY_FIELDS = [
  "id",
  "title",
  "icon",
  "show",
  "module",
  "mode",
  "minWidth",
  "places",
  "dock",
  "connect",
  "allow",
];

/** The folder a screen's files live in. */
export const WEB_FOLDER = "web";

/** The sentence a `mode: "shell"` screen is refused with (step 10). */
export const SHELL_MODE_REFUSAL =
  "This deployment runs this plugin's screens in a frame; shell is for its official plugins.";

/** The sentence a package that ships dependencies is refused with. */
export const NODE_MODULES_REFUSAL =
  "Bundle the screen; web/ holds node_modules.";

/** The file types `web/` holds, by extension, with the media type served. */
export const WEB_FILE_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
};

/** `web/a.js`'s media type, or undefined when `web/` may not hold it. */
export const webMediaType = (path: string) =>
  Object.hasOwn(WEB_FILE_TYPES, extensionOf(path))
    ? WEB_FILE_TYPES[extensionOf(path)]
    : undefined;

/** Bytes in MiB for a sentence: `13 MiB`, `12.5 MiB`. */
const mebibytes = (bytes: number, beside?: number) => {
  // Enough digits that a size just over a limit never reads as the limit.
  for (const digits of [1, 3, 6]) {
    const text = (value: number) =>
      Number((value / 1_048_576).toFixed(digits)).toLocaleString("en-US", {
        maximumFractionDigits: digits,
      });
    if (beside === undefined || text(bytes) !== text(beside))
      return `${text(bytes)} MiB`;
  }
  return `${bytes.toLocaleString("en-US")} bytes`;
};

const hex = (digest: ArrayBuffer) =>
  Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** A `web/` file read from the package, with its bytes for R2. */
export interface PluginWebFile extends PluginWebFileEntry {
  readonly content: Uint8Array;
}

export interface ReadScreens {
  readonly screens: ReadonlyArray<PluginScreenEntry>;
  /** Every file under `web/`, sorted by path; empty without a screen. */
  readonly files: ReadonlyArray<PluginWebFile>;
  /** The sha256 of the sorted file list; absent without a screen. */
  readonly tree?: string;
}

/**
 * The version's `webTree`: the sha256 of one line per file, `path`, a tab,
 * and its sha256, sorted by path. Any change to a file, its name, or the
 * set of files is a new tree.
 */
export const webTreeOf = async (
  files: ReadonlyArray<Pick<PluginWebFileEntry, "path" | "integrity">>,
) =>
  hex(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        [...files]
          .sort((left, right) =>
            left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
          )
          .map(({ path, integrity }) => `${path}\t${integrity}\n`)
          .join(""),
      ),
    ),
  );

/** Whether an entry of `views` is a screen: it names a `module`. */
export const isScreenEntry = (item: unknown) =>
  isRecord(item) && item.module !== undefined;

const uniqueList = <A extends string>(
  value: unknown,
  allowed: ReadonlyArray<A> | ((item: unknown) => item is A),
): ReadonlyArray<A> | undefined => {
  if (!Array.isArray(value)) return undefined;
  const check =
    typeof allowed === "function"
      ? allowed
      : (item: unknown): item is A =>
          (allowed as ReadonlyArray<unknown>).includes(item);
  return value.every(check)
    ? [...new Set(value as ReadonlyArray<A>)]
    : undefined;
};

const isConnectHost = Schema.is(ScreenConnectHost);

export const readDxScreens = Effect.fn("readDxScreens")(function* (
  folder: BundleFolder,
  raw: ReadonlyArray<unknown>,
  label: string,
  /** Resolves an entry's icon as other item icons resolve. */
  resolveIcon: (raw: unknown, path: string) => string | undefined,
  /** The ids the manifest's data views took. */
  takenIds: ReadonlyArray<string>,
) {
  const bindings = yield* PluginGuardBindings;
  const widest = guard(bindings, "web.minWidthMax");
  const screens: Array<PluginScreenEntry> = [];
  for (const [index, item] of raw.entries()) {
    if (!isScreenEntry(item) || !isRecord(item)) continue;
    const at = `${label}.views[${index}]`;
    const refuse = (reason: string) => reject(`${at}: ${reason}`);
    if (item.file !== undefined)
      return yield* refuse(
        "a view has file (a data view) or module (a screen), never both.",
      );
    skipUnknownFields(
      (path, reason) => folder.skip(path, reason),
      item,
      ENTRY_FIELDS,
      at,
    );
    const id = item.id;
    if (!Schema.is(PluginViewId)(id))
      return yield* refuse(
        `id is ${JSON.stringify(id)}; it must be 1 to 48 lowercase letters, digits, and hyphens, starting with a letter.`,
      );
    if (id === "app")
      return yield* refuse(
        "The id app is taken by a plugin's own web app; give the screen another id.",
      );
    if (takenIds.includes(id) || screens.some((screen) => screen.id === id))
      return yield* refuse(`Another view already has the id ${id}.`);
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (title.length < 1 || title.length > 40)
      return yield* refuse("title must be 1 to 40 characters.");
    const show = item.show ?? ["page"];
    if (!Array.isArray(show) || show.length !== 1 || show[0] !== "page")
      return yield* refuse(
        `show is ${JSON.stringify(show)}; a screen shows on its app's page: ["page"].`,
      );
    const mode = item.mode ?? "frame";
    if (mode === "shell") return yield* refuse(SHELL_MODE_REFUSAL);
    if (mode !== "frame")
      return yield* refuse(
        `mode is ${JSON.stringify(mode)}; a screen's mode is frame.`,
      );
    const module =
      typeof item.module === "string" ? manifestPath(item.module) : "outside";
    if (
      module === "outside" ||
      !module.startsWith(`${WEB_FOLDER}/`) ||
      extensionOf(module) !== ".js"
    )
      return yield* refuse(
        `module is ${JSON.stringify(item.module)}; it must name a .js file under ${WEB_FOLDER}/.`,
      );
    if (!folder.files.has(module))
      return yield* refuse(`${module} is missing.`);
    const pixels = (field: string, value: unknown) =>
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= widest
        ? undefined
        : `${field} is ${JSON.stringify(value)}; it must be a whole number of pixels from 1 to ${widest.toLocaleString("en-US")} ${guardHint("web.minWidthMax")}`;
    if (item.minWidth !== undefined) {
      const problem = pixels("minWidth", item.minWidth);
      if (problem !== undefined) return yield* refuse(problem);
    }
    const places = uniqueList<ScreenPlace>(
      item.places ?? ["tab"],
      SCREEN_PLACES,
    );
    if (places === undefined || !places.includes("tab"))
      return yield* refuse(
        `places is ${JSON.stringify(item.places)}; it lists where the screen shows, from ${SCREEN_PLACES.join(", ")}, and always holds tab.`,
      );
    let dock: PluginScreenEntry["dock"];
    if (places.includes("dock")) {
      if (!isRecord(item.dock))
        return yield* refuse(
          'places holds dock, so dock must give its size: { "width": 340, "height": 260 }.',
        );
      skipUnknownFields(
        (path, reason) => folder.skip(path, reason),
        item.dock,
        ["width", "height"],
        `${at}.dock`,
      );
      const problem =
        pixels("dock.width", item.dock.width) ??
        pixels("dock.height", item.dock.height);
      if (problem !== undefined) return yield* refuse(problem);
      dock = {
        width: item.dock.width as number,
        height: item.dock.height as number,
      };
    } else if (item.dock !== undefined)
      return yield* refuse("dock gives a size only when places holds dock.");
    const connect = uniqueList<string>(item.connect ?? [], (host) =>
      isConnectHost(host),
    );
    if (connect === undefined)
      return yield* refuse(
        `connect is ${JSON.stringify(item.connect)?.slice(0, 120)}; it lists hosts such as "https://api.example.com" or "wss://*.example.com", each https:// or wss://, a host name, and an optional port.`,
      );
    const mostHosts = guard(bindings, "web.connectHosts");
    if (connect.length > mostHosts)
      return yield* refuse(
        `connect lists ${connect.length} hosts; a screen lists at most ${mostHosts.toLocaleString("en-US")} ${guardHint("web.connectHosts")}`,
      );
    const allow = uniqueList<ScreenPermission>(
      item.allow ?? [],
      SCREEN_PERMISSIONS,
    );
    if (allow === undefined)
      return yield* refuse(
        `allow is ${JSON.stringify(item.allow)?.slice(0, 120)}; it lists permissions from ${SCREEN_PERMISSIONS.join(", ")}.`,
      );
    const icon =
      item.icon === undefined
        ? undefined
        : resolveIcon(item.icon, `views[${index}].icon`);
    screens.push({
      id,
      title,
      ...(icon === undefined ? {} : { icon }),
      show: ["page"],
      module,
      mode: "frame",
      ...(item.minWidth === undefined
        ? {}
        : { minWidth: item.minWidth as number }),
      places: SCREEN_PLACES.filter((place) => places.includes(place)),
      ...(dock === undefined ? {} : { dock }),
      connect,
      allow: SCREEN_PERMISSIONS.filter((permission) =>
        allow.includes(permission),
      ),
    });
  }
  if (screens.length === 0) return { screens, files: [] } satisfies ReadScreens;
  const files = yield* readWebFiles(folder);
  return {
    screens,
    files,
    tree: yield* Effect.promise(() => webTreeOf(files)),
  } satisfies ReadScreens;
});

/**
 * Every file under `web/`, checked from the archive's headers before any
 * is inflated: `node_modules` first, by name, then the count, each size,
 * and the total against the deployment's guards, then each type.
 */
const readWebFiles = Effect.fn("readWebFiles")(function* (
  folder: BundleFolder,
) {
  const bindings = yield* PluginGuardBindings;
  // Hidden files and folders (`.gitkeep`, `.vite/`) are not the screen's,
  // as a skill's are not: noted and left out.
  const paths = folder.under(WEB_FOLDER).filter((path) => {
    if (!path.split("/").some((segment) => segment.startsWith(".")))
      return true;
    folder.skip(path, "A hidden file under web/ is left out.");
    return false;
  });
  if (
    paths.some((path) =>
      path
        .split("/")
        .some((segment) => segment.toLowerCase() === "node_modules"),
    )
  )
    return yield* reject(NODE_MODULES_REFUSAL);
  const mostFiles = guard(bindings, "web.files");
  if (paths.length > mostFiles)
    return yield* reject(
      `web/ holds ${paths.length.toLocaleString("en-US")} files; a plugin's web/ holds at most ${mostFiles.toLocaleString("en-US")} ${guardHint("web.files")}`,
    );
  const mostFileBytes = guard(bindings, "web.fileBytes");
  const mostTotalBytes = guard(bindings, "web.totalBytes");
  let total = 0;
  for (const path of paths) {
    const entry = folder.files.get(path);
    if (entry === undefined) continue;
    if (entry.size > mostFileBytes)
      return yield* reject(
        `${path} holds ${mebibytes(entry.size, mostFileBytes)}; a file under web/ holds at most ${mebibytes(mostFileBytes)} ${guardHint("web.fileBytes")}`,
      );
    total += entry.size;
  }
  if (total > mostTotalBytes)
    return yield* reject(
      `web/ holds ${mebibytes(total, mostTotalBytes)}; a plugin's web/ holds at most ${mebibytes(mostTotalBytes)} ${guardHint("web.totalBytes")}`,
    );
  for (const path of paths) {
    const entry = folder.files.get(path);
    if (entry === undefined) continue;
    if (webMediaType(path) === undefined)
      return yield* reject(
        `${path}: web/ holds ${Object.keys(WEB_FILE_TYPES).join(", ")} files only.`,
      );
    if (path.length > MAX_WEB_PATH_CHARS)
      return yield* reject(
        `${path.slice(0, 64)}…: a path under web/ is at most ${MAX_WEB_PATH_CHARS} characters.`,
      );
    if (!packageable(entry))
      return yield* reject(
        `${path}: dx cannot read this file; store it as a plain file in the archive.`,
      );
  }
  const files: Array<PluginWebFile> = [];
  for (const path of [...paths].sort()) {
    const entry = folder.files.get(path);
    if (entry === undefined) continue;
    const read = yield* folder.peekBytes(path, entry.size);
    if (!read.ok || read.bytes.byteLength !== entry.size)
      return yield* reject(`dx could not read ${path}.`);
    // The reader's bytes are never shared memory.
    const content = read.bytes as Uint8Array<ArrayBuffer>;
    files.push({
      path,
      integrity: hex(
        yield* Effect.promise(() => crypto.subtle.digest("SHA-256", content)),
      ),
      bytes: entry.size,
      mediaType: webMediaType(path) as string,
      content,
    });
  }
  return files;
});
