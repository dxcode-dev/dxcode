import type { PluginRuntime } from "@dxcode/plugin-api";
import {
  type LimitRefusal,
  limitRefusal,
  PLUGIN_LIMITS,
  type PluginLimit,
} from "@dxcode/plugin-api/limits";
import type { Bindings } from "../../http/types.js";
import { loadOffCloudflareSettings } from "../../off-cloudflare/settings.js";
import { guard, guardHint } from "../guards.js";

/**
 * How a file's bytes cross a call of the plugin's code, and how many
 * (wiki/plugin-files-design.md, "Where it works"): what Core tells the SDK
 * beside the call's grants, and what the bindings check.
 */

type FormBindings = Pick<Bindings, "DX_PLUGIN_GUARDS" | "DX_PLATFORM">;

/** How bytes cross a call, and how many: what the call info carries. */
export interface FileForm {
  readonly form: "stream" | "inline";
  readonly callBytes: PluginLimit;
  /** The sentence a larger file gets, naming the ceiling. */
  readonly tooLarge: string;
}

export const tooLargeOf = (
  form: "stream" | "inline",
  limit: PluginLimit,
  guarded: boolean,
  loader: boolean,
) =>
  limitRefusal("too_large", limit, (most) =>
    form === "inline"
      ? `A file is at most ${most} bytes here, where its bytes cross as base64 (files.put.inlineBytes).`
      : loader
        ? `A file is at most ${most} bytes from a function on this deployment, where one call carries its bytes as one message (files.put.loaderBytes).`
        : `A file is at most ${most} bytes ${guarded ? guardHint("files.fileBytes") : "(files.fileBytes)."}`,
  );

/**
 * The form and ceiling of a call that runs in `runtime` on this
 * deployment: a stream up to the `files.fileBytes` guard on Cloudflare; a
 * stream up to `files.put.loaderBytes` from a Dynamic Worker on OpenOrange,
 * whose VM sends a call's body as one bridge message; base64 up to
 * `files.put.inlineBytes` in QuickJS, an Orb host, and a program.
 */
export const fileFormOf = (
  bindings: FormBindings,
  runtime: PluginRuntime,
): FileForm & { readonly refusal: LimitRefusal } => {
  const inline =
    runtime === "quickjs" || runtime === "orb" || runtime === "program";
  const fileBytes = guard(bindings, "files.fileBytes");
  const settings = loadOffCloudflareSettings(bindings);
  const onOrange =
    runtime === "worker" &&
    settings.valid &&
    settings.platform === "openorange";
  // What the call itself carries, where that is less than any file may be.
  const ceiling = inline
    ? PLUGIN_LIMITS["files.put"].inlineBytes
    : onOrange
      ? PLUGIN_LIMITS["files.put"].loaderBytes
      : undefined;
  const form = inline ? "inline" : "stream";
  // The smaller of the operator's guard and the call's own ceiling, and a
  // refusal naming whichever it is.
  const refusal =
    ceiling !== undefined && ceiling < fileBytes
      ? tooLargeOf(form, ceiling, false, !inline)
      : tooLargeOf("stream", fileBytes, true, false);
  return { form, callBytes: refusal.limit, tooLarge: refusal.message, refusal };
};

/** The form as the call info carries it to the plugin's runtime. */
export const callFileForm = (
  bindings: FormBindings,
  runtime: PluginRuntime,
): FileForm => {
  const { refusal: _refusal, ...form } = fileFormOf(bindings, runtime);
  return form;
};
