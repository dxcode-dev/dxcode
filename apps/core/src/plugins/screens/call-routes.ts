import { SCREEN_CALL_HEADER } from "@dxcode/plugin/web/protocol";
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
import { Effect } from "effect";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { loadAuthenticationRequirements } from "../../auth/requirements.js";
import { readBoundedText } from "../../http/bounded-body.js";
import type { AppEnv } from "../../http/types.js";
import { threadsOf } from "../../threads/threads.js";
import { admitScreenOperation, personInstall } from "../objects/admission.js";
import {
  dispatchPluginOperation,
  screenGrants,
} from "../worker-host/operations.js";
import { resolveThreadCodePlugins } from "../worker-host/resolve.js";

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
 * 1. The operation serves `"web"`: `exports.call`, `views.get`, or
 *    `objects.call`, nothing else (`not_found`).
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
 * Before any of that, `screenCallChecks` refuses (`not_granted`) whatever
 * is not a screen's own call from the person's browser, on both forms (the
 * page's and the Thread's) and for every operation, each check with its
 * test in `call-checks.test.ts`:
 * - session only: the credential is a browser session, never a personal
 *   API token, an organization key, or an external application's;
 * - origin: `Origin` is one of the deployment's trusted origins and the
 *   browser marks the request `Sec-Fetch-Site: same-origin`, as a frame on
 *   dx's own origin sends it;
 * - CSRF: the SDK's header (`SCREEN_CALL_HEADER: 1`) and a JSON body, which
 *   no cross-site form or no-cors fetch can send.
 * The rate is the operation table's `screen-calls` (per person and
 * install, `web.callsPerMinute`), which `exports.call` and a screen's
 * `objects.call` share, admitted by the dispatcher.
 *
 * Not mounted until a screen can open (step 8, build order item 4).
 */

const logger = getLogger(["dx", "plugins", "screens"]);

/**
 * Both forms of a screen's call: `/v1/plugins/:installId/calls/:operation`
 * and `/v1/threads/:threadId/plugins/:installId/calls/:operation`. app.ts
 * keeps middleware a screen's call does not need off these paths.
 */
const SCREEN_CALL_PATH =
  /^\/v1\/(?:threads\/[^/]+\/)?plugins\/[^/]+\/calls\/[^/]+$/;

export const isScreenCallPath = (path: string) => SCREEN_CALL_PATH.test(path);

/**
 * The web operations a person's upload reaches through its own route, with
 * the file as the body, never this JSON call (wiki/plugin-files-design.md,
 * section 3).
 */
type RoutedWebOperation = "files.upload";

/**
 * Each web operation's body limit, from its entry in the table. Typed by
 * `WebOperationName`, so an operation that starts serving `"web"` does not
 * compile here until it states one, or is routed elsewhere.
 */
const WEB_INPUT_BYTES: Readonly<
  Record<Exclude<WebOperationName, RoutedWebOperation>, PluginLimit>
> = {
  "exports.call": PLUGIN_OPERATIONS["exports.call"].limits.webInputBytes,
  "views.get": PLUGIN_OPERATIONS["views.get"].limits.webInputBytes,
  "objects.call": PLUGIN_OPERATIONS["objects.call"].limits.webInputBytes,
};

const isWebOperation = (
  name: string,
): name is Exclude<WebOperationName, RoutedWebOperation> =>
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
const waitUntilOf = (context: Context<AppEnv>) => {
  try {
    const execution = context.executionCtx;
    return (promise: Promise<unknown>) =>
      execution.waitUntil(promise.catch(() => undefined));
  } catch {
    return undefined;
  }
};

/** A credential that is the person's browser session, nothing else. */
const isBrowserSession = (context: Context<AppEnv>) => {
  const principal = context.get("principal") as
    | {
        readonly apiTokenScopes?: unknown;
        readonly application?: unknown;
      }
    | undefined;
  return (
    context.get("browserSession") !== undefined &&
    principal !== undefined &&
    principal.apiTokenScopes === undefined &&
    principal.application === undefined
  );
};

/**
 * Refuses whatever is not a screen's own call from the signed-in browser on
 * dx's origin, before the body is read. See the module's comment.
 */
export const screenCallChecks: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  const refusal = async (): Promise<string | undefined> => {
    if (!isBrowserSession(context))
      return "A screen's call runs only from the signed-in browser, not with an API token or an application's credential.";
    const origin = context.req.header("origin");
    const requirements = await Effect.runPromise(
      loadAuthenticationRequirements(context.env),
    );
    if (
      origin === undefined ||
      !requirements.trustedOrigins.includes(origin) ||
      context.req.header("sec-fetch-site") !== "same-origin"
    )
      return "A screen's call comes from a screen on dx's own origin.";
    if (
      context.req.header(SCREEN_CALL_HEADER) !== "1" ||
      !(context.req.header("content-type") ?? "")
        .toLowerCase()
        .startsWith("application/json")
    )
      return `A screen's call sends ${SCREEN_CALL_HEADER}: 1 and a JSON body, as dx's screen SDK does.`;
    return undefined;
  };
  const message = await refusal();
  if (message === undefined) return next();
  logger.warn("Plugin screen call refused.", {
    event: "plugin_screen_call",
    requestId: context.get("requestId"),
    installId: context.req.param("installId"),
    operation: context.req.param("operation"),
    outcome: "refused",
    refusal: "not_granted",
    check: message,
  });
  return refuse(context, "not_granted", message);
};

/**
 * Answers one screen call. The install and the viewer come from
 * `personInstall`, as a socket's do: in the Thread form, a Thread the
 * viewer can open and an install that runs in it.
 */
const screenCall =
  (routeThreadOf: (context: Context<AppEnv>) => string | undefined) =>
  async (context: Context<AppEnv>) => {
    const started = Date.now();
    const installId = context.req.param("installId");
    const operation = context.req.param("operation") ?? "";
    const principal = context.get("principal");
    const userId = principal.userId;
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
    const routeThread = routeThreadOf(context);
    const found =
      db === undefined
        ? undefined
        : await personInstall(
            (thread) => resolveThreadCodePlugins(context.env, db, thread),
            db,
            principal,
            installId ?? "",
            routeThread,
          );
    if (found === "thread") {
      log({ outcome: "refused", refusal: "thread_not_found" });
      return refuse(
        context,
        "thread_not_found",
        "No Thread you can open has that id.",
      );
    }
    const install = found?.install;
    if (db === undefined || found === undefined || install === undefined) {
      log({ outcome: "refused", refusal: "not_found" });
      return refuse(
        context,
        "not_found",
        "No plugin installed for you here has that id. It may be off or removed.",
      );
    }
    // Every operation passes the admission: in the Thread form, the
    // owner's personal install answers a person the Thread is shared with
    // as if it were not there, and a View-only viewer runs no function.
    const admitted = admitScreenOperation(found.viewer, operation);
    if (!admitted.ok) {
      log({ outcome: "refused", refusal: admitted.refused });
      return refuse(context, admitted.refused, admitted.message);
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
        // The viewer is the call's owner, as a view's button on a page.
        actor: {
          ownerUserId: userId,
          requestId: context.get("requestId"),
          ...(routeThread === undefined ? {} : { threadId: routeThread }),
        },
        viewer: found.viewer,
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
  };

/** Mounted at `/v1/plugins` (item 4), behind the session. */
export const pluginScreenCallRoutes = new Hono<AppEnv>()
  .use("/:installId/calls/:operation", screenCallChecks)
  .post(
    "/:installId/calls/:operation",
    screenCall(() => undefined),
  );

/**
 * The Thread form, `POST /v1/threads/:threadId/plugins/:installId/calls/:operation`
 * (`CallPluginThreadScreenOperationEndpoint`), for a panel in a Thread
 * (wiki/plugin-objects-design.md, "A plugin's screen"): the viewer must be
 * able to open the Thread and the install must run in it; an `install`
 * object needs the install to run for the viewer too, and a View-only
 * viewer reaches no method that writes (`admitCaller`). Mounted at
 * `/v1/threads` with the page form, under the same conditions (step 8,
 * build order item 4).
 */
export const pluginThreadScreenCallRoutes = new Hono<AppEnv>()
  .use("/:threadId/plugins/:installId/calls/:operation", screenCallChecks)
  .post(
    "/:threadId/plugins/:installId/calls/:operation",
    screenCall((context) => context.req.param("threadId")),
  );
