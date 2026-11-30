import type { Bindings } from "../../http/types.js";

/**
 * The internet address of an install's `service.http`, which its program
 * receives as `DX_HTTP_URL`; undefined on a deployment with no public URL.
 */
export const pluginServiceHttpUrl = (
  bindings: Pick<Bindings, "DX_AUTH_URL">,
  pluginId: string,
) =>
  bindings.DX_AUTH_URL !== undefined && URL.canParse(bindings.DX_AUTH_URL)
    ? `${new URL(bindings.DX_AUTH_URL).origin}/api/plugin-services/${encodeURIComponent(pluginId)}/http`
    : undefined;
