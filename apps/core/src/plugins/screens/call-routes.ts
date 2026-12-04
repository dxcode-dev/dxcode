import {
  limitRefusal,
  PLUGIN_OPERATIONS,
  PLUGIN_REFUSAL_STATUS,
  type PluginLimit,
  type PluginRefusal,
  pluginOperation,
  type WebOperationName,
} from "@dxcode/plugin-api";
import { getLogger } from "@logtape/logtape";
import { type Context, Hono } from "hono";
import { readBoundedText } from "../../http/bounded-body.js";
import type { AppEnv } from "../../http/types.js";
import { threadsOf } from "../../threads/threads.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
import {
  dispatchPluginOperation,
  screenGrants,
} from "../worker-host/operations.js";
import { listOwnerCodePluginInstalls } from "../worker-host/resolve.js";

/**
 * `POST /v1/plugins/:installId/calls/:operation` (`CallPluginScreenOperationEndpoint`):
 * a plugin's screen calls its own plugin, with the signed-in person's
 * session, through Core's one dispatcher with the runtime `"web"`
 * (wiki/plugin-screens-design.md, "How a screen calls dx"). Everything
 * about the operation comes from the table (`@dxcode/plugin-api`): which
 * operations serve `"web"`, each one's body limit (`webInputBytes`), the
 * refusal codes and their HTTP status.
 *
 * What Core checks, in order:
 * 1. The operation serves `"web"`: `exports.call` or `views.get`, nothing
 *    else (`not_found`).
 * 2. The body is a JSON object within the operation's `webInputBytes`
 *    (`too_large` over it, `bad_input` otherwise).
 * 3. The install runs for the person: theirs, or their workspace's, on,
 *    and not a repository's (`not_found`, saying nothing of other installs).
 * 4. `exports.call` only for an install whose active version declares a
 *    screen (`not_granted`, from the grant `screens`).
 *
 * The person is the call's owner, as on a page a view's call button acts
 * today, so the plugin's grants act as them and `ctx.caller` names them.
 * Each request logs one `plugin_screen_call` line.
 *
 * Not mounted until a screen can open (step 8, build order item 4). Item 4
 * may mount it only with a CSRF check, an origin check, session-only
 * credentials (no bearer token), and a rate limit, each with its test.
 */

const logger = getLogger(["dx", "plugins", "screens"]);

/**
 * Each web operation's body limit, from its entry in the table. Typed by
 * `WebOperationName`, so an operation that starts serving `"web"` does not
 * compile here until it states one.
 */
const WEB_INPUT_BYTES: Readonly<Record<WebOperationName, PluginLimit>> = {
  "exports.call": PLUGIN_OPERATIONS["exports.call"].limits.webInputBytes,
  "views.get": PLUGIN_OPERATIONS["views.get"].limits.webInputBytes,
};

const isWebOperation = (name: string): name is WebOperationName =>
  pluginOperation(name)?.runtimes.includes("web") === true &&
  Object.hasOwn(WEB_INPUT_BYTES, name);

const refuse = (
  context: Context<AppEnv>,
  code: PluginRefusal,
  message: string,
) => {
  context.header("Cache-Control", "no-store");
  return context.json(
    {
      status: "error" as const,
      data: { code, message, requestId: context.get("requestId") },
    },
    PLUGIN_REFUSAL_STATUS[code] as 400,
  );
};

/** The body as a JSON object, `too_large` past the limit, else `bad_input`. */
const readBody = async (
  request: Request,
  limit: PluginLimit,
): Promise<Record<string, unknown> | "too_large" | "bad_input"> => {
  const text = await readBoundedText(request, limit).catch(() => undefined);
  if (text === undefined) return "too_large";
  try {
    const parsed = JSON.parse(text === "" ? "{}" : text) as unknown;
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : "bad_input";
  } catch {
    return "bad_input";
  }
};

/** The install, when it runs for the person and a screen may reach it. */
const installFor = async (
  db: D1Database,
  userId: string,
  installId: string,
): Promise<PluginInstallRecord | undefined> =>
  (await listOwnerCodePluginInstalls(db, userId)).find(
    (install) =>
      install.pluginId === installId &&
      install.scope !== "repository" &&
      install.draft === undefined,
  );

const waitUntilOf = (context: Context<AppEnv>) => {
  try {
    const execution = context.executionCtx;
    return (promise: Promise<unknown>) =>
      execution.waitUntil(promise.catch(() => undefined));
  } catch {
    return undefined;
  }
};

/** Mounted at `/v1/plugins` (item 4), behind the session. */
export const pluginScreenCallRoutes = new Hono<AppEnv>().post(
  "/:installId/calls/:operation",
  async (context) => {
    const started = Date.now();
    const installId = context.req.param("installId");
    const operation = context.req.param("operation");
    const userId = context.get("principal").userId;
    const log = (fields: Readonly<Record<string, unknown>>) => {
      const line = {
        event: "plugin_screen_call",
        requestId: context.get("requestId"),
        installId,
        operation,
        ms: Date.now() - started,
        ...fields,
      };
      if (fields.outcome === "success")
        logger.info("Plugin screen call.", line);
      else logger.warn(`Plugin screen call ${String(fields.outcome)}.`, line);
    };
    if (!isWebOperation(operation)) {
      log({ outcome: "refused", refusal: "not_found" });
      return refuse(
        context,
        "not_found",
        `A screen cannot call ${operation}; it may call only the operations whose runtimes list "web".`,
      );
    }
    const limit = WEB_INPUT_BYTES[operation];
    const body = await readBody(context.req.raw, limit);
    if (body === "too_large") {
      const refusal = limitRefusal(
        "too_large",
        limit,
        (most) =>
          `A screen's call to ${operation} sends at most ${most} bytes.`,
      );
      log({ outcome: "refused", refusal: refusal.refusal });
      return refuse(context, refusal.refusal, refusal.message);
    }
    if (body === "bad_input") {
      log({ outcome: "refused", refusal: "bad_input" });
      return refuse(
        context,
        "bad_input",
        "Send the operation's input as a JSON object.",
      );
    }
    const db = context.env.DB;
    const install =
      db === undefined ? undefined : await installFor(db, userId, installId);
    if (db === undefined || install === undefined) {
      log({ outcome: "refused", refusal: "not_found" });
      return refuse(
        context,
        "not_found",
        "No plugin installed for you here has that id. It may be off or removed.",
      );
    }
    const waitUntil = waitUntilOf(context);
    const answer = await dispatchPluginOperation(
      {
        runtime: "web",
        install,
        grants: screenGrants(install),
        input: "strict",
        db,
        bindings: context.env,
        threads: threadsOf(context),
        // On a page the viewer is the call's owner, as a view's button.
        actor: { ownerUserId: userId, requestId: context.get("requestId") },
        ...(waitUntil === undefined ? {} : { waitUntil }),
      },
      operation,
      body,
    );
    if ("refused" in answer) {
      log({
        outcome: "refused",
        refusal: answer.refused,
        plugin: install.name,
      });
      return refuse(context, answer.refused, answer.message);
    }
    log({ outcome: "success", plugin: install.name });
    context.header("Cache-Control", "no-store");
    return context.json({ result: answer.value ?? null });
  },
);
