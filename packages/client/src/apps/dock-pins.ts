import { type AppEntry, DOCK_PIN_LIMIT, type DockPin } from "@dx/api";

/**
 * The dock's pinned apps, the same for every UI (the web's new shell and
 * the Mac app): pins come from `GET /v1/dock/pins`, every one the person
 * made, and apps from Apps (`GET /v1/apps`). A pin shows while its app is
 * in that list. A hidden pin (its app removed, turned off, or no longer run
 * for the person) keeps its place in the list, so an app turned off for an
 * hour comes back where it was; it is dropped only when the dock would
 * otherwise pass `DOCK_PIN_LIMIT`. Each change builds the whole new list to
 * `PUT` back.
 *
 * Example: pins Log Watch, Slack, Phone Calls; an admin turns Slack off;
 * the dock shows Log Watch, Phone Calls. Ben moves Phone Calls up and the
 * list becomes Phone Calls, Log Watch, Slack: Slack is still pinned.
 */

type Apps = ReadonlyArray<Pick<AppEntry, "installId">>;

const listed = (apps: Apps) => new Set(apps.map((app) => app.installId));

const isApp = (pin: DockPin, installId: string) =>
  pin.kind === "app" && pin.id === installId;

/** The pinned apps the dock shows, in the person's order. */
export const dockApps = <App extends Pick<AppEntry, "installId">>(
  pins: ReadonlyArray<DockPin>,
  apps: ReadonlyArray<App>,
): ReadonlyArray<App> => {
  const byInstall = new Map(apps.map((app) => [app.installId, app]));
  return pins.flatMap((pin) => {
    const app = pin.kind === "app" ? byInstall.get(pin.id) : undefined;
    return app === undefined ? [] : [app];
  });
};

/** Whether an app is pinned, shown or not. */
export const isPinned = (pins: ReadonlyArray<DockPin>, installId: string) =>
  pins.some((pin) => isApp(pin, installId));

/** Whether another app fits: 12 shown pins at most. */
export const canPin = (pins: ReadonlyArray<DockPin>, apps: Apps) =>
  dockApps(pins, apps).length < DOCK_PIN_LIMIT;

/**
 * The list with the app pinned last; unchanged when it is already pinned.
 * When the list is full, hidden pins make room first, oldest first.
 */
export const pinApp = (
  pins: ReadonlyArray<DockPin>,
  installId: string,
  apps: Apps,
): ReadonlyArray<DockPin> => {
  if (isPinned(pins, installId)) return pins;
  const shown = listed(apps);
  let room = pins.length + 1 - DOCK_PIN_LIMIT;
  const kept = pins.filter((pin) => {
    if (room <= 0 || shown.has(pin.id)) return true;
    room -= 1;
    return false;
  });
  return [...kept, { kind: "app", id: installId }];
};

/** The list without the app. */
export const unpinApp = (
  pins: ReadonlyArray<DockPin>,
  installId: string,
): ReadonlyArray<DockPin> => pins.filter((pin) => !isApp(pin, installId));

/**
 * The list with the app moved one place in the dock (-1 up, 1 down): up,
 * it goes just before the shown app above it; down, just after the shown
 * app below it. Hidden pins keep their places beside the pins around them.
 * Unchanged at an end or when the app is not pinned.
 *
 * Example: Log Watch, Slack (hidden), Phone Calls; Phone Calls up gives
 * Phone Calls, Log Watch, Slack.
 */
export const moveApp = (
  pins: ReadonlyArray<DockPin>,
  installId: string,
  by: -1 | 1,
  apps: Apps,
): ReadonlyArray<DockPin> => {
  const shown = listed(apps);
  const from = pins.findIndex((pin) => isApp(pin, installId));
  const moving = pins[from];
  if (moving === undefined) return pins;
  let neighbour = from + by;
  while (
    neighbour >= 0 &&
    neighbour < pins.length &&
    !shown.has(pins[neighbour]?.id ?? "")
  )
    neighbour += by;
  const other = pins[neighbour];
  if (other === undefined) return pins;
  const rest = pins.filter((_, index) => index !== from);
  const at = rest.indexOf(other) + (by === 1 ? 1 : 0);
  return [...rest.slice(0, at), moving, ...rest.slice(at)];
};
