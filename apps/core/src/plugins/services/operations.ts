import {
  type PluginOperationIn,
  type PluginOperationInput,
  pluginOperation,
} from "@dxcode/plugin-api";
import { Schema } from "effect";
import type { Bindings } from "../../http/types.js";
import type { ServiceInstall } from "./installs.js";
import { pluginMcpServerEntries } from "./mcp-server-list.js";
import {
  installRecord,
  installSettings,
  installState,
  issueInstallToken,
  openInstallThread,
  postInstallThread,
  type ServiceReply,
} from "./requests.js";
import { setServiceViewState } from "./views.js";

/**
 * The operation form of DX_API (wiki/plugin-api-design.md): a program calls
 * `POST /<operation>` with the operation's input as JSON, for each operation
 * the table serves a program (`runtimes` holds `program`). dx decodes the
 * body with the operation's input schema, so nothing unchecked reaches the
 * operation, then runs the same function as the paths' form (`/state/<key>`,
 * `/threads`, …), which stays for programs built against it.
 *
 * The answer is `{ "result": <output> }`, or `{}` when the operation returns
 * nothing (or `storage.get` finds no value); a refusal keeps the status and
 * `{ error: { code, message } }` of the paths' form, and input that does not
 * decode, or has a field the operation does not take, is 400 `bad-input`.
 */

type Program = PluginOperationIn<"program">;

interface Context {
  readonly bindings: Bindings;
  readonly db: D1Database;
  readonly install: ServiceInstall;
}

const refuse = (
  status: number,
  code: string,
  message: string,
): ServiceReply => ({
  status,
  body: { error: { code, message } },
});

/** The paths' reply as the operation form's: its result, or its refusal. */
const answer = async (
  reply: Promise<ServiceReply>,
  result?: (body: Record<string, unknown>) => unknown,
): Promise<ServiceReply> => {
  const settled = await reply;
  if (settled.status >= 400 || result === undefined)
    return settled.status >= 400
      ? settled
      : { status: settled.status, body: {} };
  return {
    status: 200,
    body: { result: result((settled.body ?? {}) as Record<string, unknown>) },
  };
};

const stateUrl = (prefix = "") =>
  new URL(`http://service.invalid/state?prefix=${encodeURIComponent(prefix)}`);

/** Each operation a program is served, by the function that does it. */
const BINDINGS: {
  readonly [Name in Program]: (
    context: Context,
    input: PluginOperationInput<Name>,
  ) => Promise<ServiceReply>;
} = {
  "storage.get": async ({ db, install }, { key }) => {
    const reply = await installState(db, install, "GET", key, stateUrl(), {});
    if (reply.status === 404) return { status: 200, body: {} };
    return answer(Promise.resolve(reply), (body) => body.value);
  },
  "storage.set": ({ db, install }, { key, value }) =>
    answer(installState(db, install, "PUT", key, stateUrl(), { value })),
  "storage.delete": ({ db, install }, { key }) =>
    answer(installState(db, install, "DELETE", key, stateUrl(), {})),
  "storage.list": ({ db, install }, { prefix }) =>
    answer(
      installState(db, install, "GET", undefined, stateUrl(prefix), {}),
      (body) => body.keys,
    ),
  "settings.get": ({ db, install }) =>
    answer(installSettings(db, install), (body) => body.values),
  "views.set": ({ bindings, install }, { viewId, path, value }) =>
    answer(
      setServiceViewState(bindings, installRecord(install), viewId, {
        path,
        value,
      }),
      (body) => body.version,
    ),
  "threads.open": ({ bindings, db, install }, input) =>
    answer(
      openInstallThread(bindings, db, install, { ...input }),
      (body) => body,
    ),
  "threads.post": ({ bindings, db, install }, { threadId, text, wake }) =>
    answer(
      postInstallThread(bindings, db, install, threadId, {
        text,
        wake: wake === true,
      }),
    ),
  "identity.token": ({ bindings, db, install }, { audience, ttlSeconds }) =>
    answer(
      issueInstallToken(bindings, db, install, {
        audience,
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
      }),
      (body) => body,
    ),
  "mcp.servers": async ({ db, install }) =>
    install.code.service?.mcp === undefined
      ? refuse(404, "not-found", "This plugin's program runs no MCP servers.")
      : {
          status: 200,
          body: {
            result: {
              servers: await pluginMcpServerEntries(db, install.pluginId),
            },
          },
        },
};

/**
 * `POST /<operation>`, when `name` names an operation the table serves a
 * program; undefined when it does not, so the paths' form answers it.
 */
export const programOperation = async (
  context: Context,
  request: { readonly method: string; readonly body: unknown },
  name: string,
): Promise<ServiceReply | undefined> => {
  const operation = pluginOperation(name);
  if (operation === undefined || !operation.runtimes.includes("program"))
    return undefined;
  if (request.method !== "POST")
    return refuse(405, "method", `Call ${name} with POST.`);
  let input: unknown;
  try {
    // A field the operation does not take is refused, not dropped: a typo
    // such as `Key` would otherwise lose the key without a word.
    input = Schema.decodeUnknownSync(operation.input as Schema.Codec<unknown>, {
      onExcessProperty: "error",
    })(request.body ?? {});
  } catch (error) {
    return refuse(
      400,
      "bad-input",
      `${name} takes other input: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const binding = BINDINGS[operation.name as Program] as (
    context: Context,
    input: unknown,
  ) => Promise<ServiceReply>;
  return binding(context, input);
};
