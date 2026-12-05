import type { ScreenPermission } from "@dx/domain";

/**
 * What a screen's frame may use from the browser
 * (wiki/plugin-screens-design.md, "The document's policy"). A frame on dx's
 * own origin would otherwise get every permission the shell has, so its
 * `allow` attribute names each permission on the closed list: `'self'` for
 * those the screen declares, `'none'` for the rest.
 *
 * The record is typed by the closed list, so a permission added to
 * `SCREEN_PERMISSIONS` fails to compile here until the frame names it.
 *
 * Example: Log Watch declares nothing, so its frame gets
 * `camera 'none'; microphone 'none'; display-capture 'none'; …`.
 */
export type ScreenFrameAllow = Readonly<
  Record<ScreenPermission, "self" | "none">
>;

export const screenFrameAllow = (
  declared: ReadonlyArray<ScreenPermission>,
): ScreenFrameAllow => {
  const has = (permission: ScreenPermission) =>
    declared.includes(permission) ? "self" : "none";
  return {
    camera: has("camera"),
    microphone: has("microphone"),
    "display-capture": has("display-capture"),
    "clipboard-read": has("clipboard-read"),
    "clipboard-write": has("clipboard-write"),
    fullscreen: has("fullscreen"),
  };
};

/** The frame's `allow` attribute: `camera 'self'; microphone 'none'; …`. */
export const screenFrameAllowAttribute = (allow: ScreenFrameAllow) =>
  (Object.entries(allow) as Array<[ScreenPermission, "self" | "none"]>)
    .map(([permission, source]) => `${permission} '${source}'`)
    .join("; ");
