/**
 * The operator's off switch for plugin objects, `DX_PLUGIN_OBJECTS`
 * (apps/core/src/plugins/objects/capability.ts): `off` stops them without a
 * release and keeps their data; unset (or empty, as a workflow forwards an
 * unset variable) leaves them on. Any other value fails the deploy, so a
 * typo never deploys objects on while the operator meant them off.
 */
export const pluginObjectsSwitch = (value) => {
  const text =
    value === undefined || value === null ? "" : String(value).trim();
  if (text === "") return undefined;
  if (text === "off") return "off";
  throw new Error(
    `DX_PLUGIN_OBJECTS accepts only "off" (or unset, which keeps plugin objects on); got ${JSON.stringify(text.slice(0, 40))}.`,
  );
};
