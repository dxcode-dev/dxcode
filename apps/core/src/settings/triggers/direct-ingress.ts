import {
  DIRECT_TRIGGER_EVENT,
  directTriggerHeaderRefusal,
  MAX_TRIGGER_EVENTS_PER_MINUTE,
  MAX_TRIGGER_PAYLOAD_BYTES,
  type StoredPluginTrigger,
} from "@dx/domain";
import { getLogger } from "@logtape/logtape";
import { Effect, Result } from "effect";
import type { Context } from "hono";
import { readBoundedBody } from "../../http/bounded-body.js";
import type { AppEnv } from "../../http/types.js";
import {
  isAccountLinkConfirmUrl,
  receivesAddresses,
  withoutNumbers,
} from "../../notifications/notifications.js";
import { isDynamicWorkerConcurrencyLimit } from "../../plugins/worker-host/concurrency.js";
import { dispatchPluginEvent } from "../../plugins/worker-host/worker.js";
import { authorizeTrigger } from "./authorization.js";
import { redactTriggerCapabilities } from "./direct.js";

/**
 * A direct trigger's request (wiki/plugin-platform-direction.md,
 * "Triggers"). The ingress route has already found the trigger and checked
 * its capability; here the request reaches the plugin's code as it arrived,
 * as a `trigger.request` event, and the code's reply is the response. No
 * queue and no retry: the sender owns retries.
 *
 * The URL is on dx's origin and opens in a browser, so every reply is
 * sandboxed (no script, no sniffing, no referrer). No session cookie is read
 * or set, and the code never sees `authorization`, cookies, or dx's own
 * headers: only dx's short built-in list and the headers its manifest names,
 * which the manifest reader already refused for credentials.
 *
 * One redirect is allowed: 302 or 303 to dx's own account-link confirm
 * page, exactly as `accounts.complete` answered it, so the browser that
 * finished an outside sign-in reaches the confirm screen with no link left
 * on a page to copy (wiki/plugin-api-design.md, "`people` and `accounts`").
 * Any other `location`, or that one with another status, is a bad reply.
 */

const logger = getLogger(["dx", "settings", "triggers"]);

/** Request headers every direct trigger's code sees. */
const BUILT_IN_HEADERS = ["accept", "content-type", "user-agent"] as const;

/** Reply headers the code may set; dx sets the security ones itself. */
const REPLY_HEADERS = new Set([
  "allow",
  "cache-control",
  "content-type",
  "retry-after",
]);

/**
 * What every response on a trigger's URL carries, refusals and queued
 * triggers' answers included: the URL opens in a browser on dx's origin.
 */
export const TRIGGER_SAFETY_HEADERS = {
  "content-security-policy": "default-src 'none'; sandbox",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

/** A response with the trigger safety headers set, and no cookie. */
export const sandboxed = (response: Response) => {
  const safe = new Response(response.body, response);
  for (const [name, value] of Object.entries(TRIGGER_SAFETY_HEADERS))
    safe.headers.set(name, value);
  safe.headers.delete("set-cookie");
  return safe;
};

/** Statuses whose response has no body. */
const NULL_BODY = new Set([101, 204, 205, 304]);

// Requests per trigger, per isolate: a burst of a minute's worth, then the
// queued path's rate.
const BUCKET_CAPACITY = MAX_TRIGGER_EVENTS_PER_MINUTE;
const BUCKET_REFILL_PER_MS = MAX_TRIGGER_EVENTS_PER_MINUTE / 60_000;
const BUCKET_CACHE_LIMIT = 10_000;
const buckets = new Map<string, { tokens: number; at: number }>();

/** Takes one request from the trigger's budget; false when it is spent. */
const admit = (triggerId: string, now = Date.now()) => {
  const bucket = buckets.get(triggerId);
  const tokens =
    bucket === undefined
      ? BUCKET_CAPACITY
      : Math.min(
          BUCKET_CAPACITY,
          bucket.tokens + Math.max(0, now - bucket.at) * BUCKET_REFILL_PER_MS,
        );
  if (tokens < 1) return false;
  if (bucket === undefined && buckets.size >= BUCKET_CACHE_LIMIT)
    buckets.clear();
  buckets.set(triggerId, { tokens: tokens - 1, at: now });
  return true;
};

const answer = (
  status: number,
  body: string | null,
  headers: Readonly<Record<string, string>> = {},
) =>
  new Response(NULL_BODY.has(status) ? null : body, {
    status,
    headers: {
      "cache-control": "no-store",
      ...headers,
      ...TRIGGER_SAFETY_HEADERS,
    },
  });

const refusal = (status: number, code: string, message: string) =>
  answer(status, JSON.stringify({ error: { code, message } }), {
    "content-type": "application/json",
    ...(status === 429 ? { "retry-after": "1" } : {}),
  });

/** Statuses a reply may redirect with. */
const REDIRECTS = new Set([302, 303]);

/**
 * The code's `{ status, headers, body }` as a response, or undefined.
 * `origin` is the deployment's, which a redirect must stay on.
 */
const replyOf = (value: unknown, origin: string | undefined) => {
  const reply = value as {
    status?: unknown;
    headers?: unknown;
    body?: unknown;
  } | null;
  const status = reply?.status ?? 200;
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 200 ||
    status > 599
  )
    return undefined;
  const headers: Record<string, string> = {};
  if (reply?.headers !== null && typeof reply?.headers === "object")
    for (const [name, header] of Object.entries(reply.headers))
      if (REPLY_HEADERS.has(name.toLowerCase()) && typeof header === "string")
        headers[name.toLowerCase()] = header;
  const location =
    reply?.headers !== null && typeof reply?.headers === "object"
      ? Object.entries(reply.headers).find(
          ([name]) => name.toLowerCase() === "location",
        )?.[1]
      : undefined;
  if (location !== undefined) {
    if (
      typeof location !== "string" ||
      !REDIRECTS.has(status) ||
      !isAccountLinkConfirmUrl(location, origin)
    )
      return undefined;
    headers.location = location;
    // A redirect carrying a one-time URL is never cached, whatever the
    // plugin said.
    headers["cache-control"] = "no-store";
  }
  const body =
    reply?.body === undefined || reply.body === null
      ? null
      : typeof reply.body === "string"
        ? reply.body
        : JSON.stringify(reply.body);
  if (body !== null && headers["content-type"] === undefined)
    headers["content-type"] =
      typeof reply?.body === "string"
        ? "text/plain; charset=utf-8"
        : "application/json";
  // A header value with a line break, or anything else a Response refuses,
  // is a bad reply: the caller gets a 502, never a bare 500.
  try {
    return answer(status, body, headers);
  } catch {
    return undefined;
  }
};

const waitUntilOf = (context: Context<AppEnv>) => {
  try {
    const execution = context.executionCtx;
    return (promise: Promise<unknown>) => execution.waitUntil(promise);
  } catch {
    return undefined;
  }
};

/**
 * Answers one request to a direct trigger. `path` is what follows the
 * trigger's URL (`/` when nothing does); the capability is never in it.
 */
export const answerDirectTrigger = async (
  context: Context<AppEnv>,
  trigger: StoredPluginTrigger,
  path: string,
): Promise<Response> => {
  const method = context.req.method;
  const started = Date.now();
  const waitUntil = waitUntilOf(context);
  const finish = (response: Response) => {
    // History the Triggers page reads, off the response path.
    const namespace = context.env.PLUGIN_TRIGGER_DELIVERY;
    if (namespace !== undefined) {
      const record = namespace
        .get(namespace.idFromName(trigger.id))
        .fetch("https://trigger.invalid/record", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            triggerId: trigger.id,
            method,
            path,
            status: response.status,
          }),
        })
        .then(() => undefined)
        .catch(() => undefined);
      if (waitUntil === undefined) return record.then(() => response);
      waitUntil(record);
    }
    logger.info("Direct trigger answered.", {
      event: "plugin_trigger_direct",
      triggerId: trigger.id,
      pluginId: trigger.pluginId,
      method,
      status: response.status,
      ms: Date.now() - started,
    });
    return Promise.resolve(response);
  };
  if (method !== "GET" && method !== "POST")
    return refusal(405, "method", "Use GET or POST.");
  // Over the limit: refused before any work, and not recorded, so a flood
  // neither wakes the delivery object nor fills the history.
  if (!admit(trigger.id))
    return refusal(429, "rate-limited", "Too many requests.");
  const db = context.env.DB;
  if (db === undefined)
    return refusal(503, "unavailable", "The trigger is unavailable.");
  const raw =
    method === "GET"
      ? new Uint8Array()
      : await readBoundedBody(context.req.raw, MAX_TRIGGER_PAYLOAD_BYTES);
  if (raw === undefined)
    return finish(
      refusal(
        413,
        "too-large",
        `A request body is at most ${MAX_TRIGGER_PAYLOAD_BYTES} bytes.`,
      ),
    );
  const authorized = await Effect.runPromise(
    Effect.result(authorizeTrigger(db, trigger)),
  );
  if (Result.isFailure(authorized))
    return finish(
      refusal(403, "unavailable", "This trigger does not answer now."),
    );
  const install = authorized.success.install;
  const declared = (install.code.triggers ?? []).find(
    ({ name }) => name === trigger.capabilityName,
  );
  if (declared === undefined)
    return finish(
      refusal(403, "unavailable", "This trigger does not answer now."),
    );
  const headers: Record<string, string> = {};
  // The manifest reader refused credentials already; a stored manifest is
  // checked again here.
  const readable = declared.headers.filter(
    (name) => directTriggerHeaderRefusal(name) === undefined,
  );
  for (const name of [...BUILT_IN_HEADERS, ...readable]) {
    const value = context.req.header(name);
    if (value !== undefined) headers[name] = value;
  }
  const url = new URL(context.req.url);
  let reply: unknown;
  try {
    reply = await dispatchPluginEvent(
      {
        db,
        bindings: context.env,
        install,
        ownerUserId: trigger.ownerUserId,
        requestId: context.get("requestId"),
        ...(install.scope === "workspace"
          ? { workspaceId: install.targetId }
          : {}),
        ...(waitUntil === undefined ? {} : { waitUntil }),
      },
      DIRECT_TRIGGER_EVENT,
      {
        trigger: { id: trigger.id, name: trigger.capabilityName },
        method,
        // What the caller used, without the query: a sender's signature
        // usually covers it.
        url: `${url.origin}${url.pathname}`,
        path,
        query: url.search.replace(/^\?/, ""),
        headers,
        body: new TextDecoder().decode(raw),
      },
    );
  } catch (error) {
    if (isDynamicWorkerConcurrencyLimit(error))
      return finish(refusal(429, "busy", "The plugin is busy; try again."));
    logger.warn("Direct trigger handler failed.", {
      event: "plugin_trigger_direct",
      triggerId: trigger.id,
      pluginId: trigger.pluginId,
      outcome: "failed",
      // The code may have put its own URL in what it threw, and a channel's
      // code a person's number.
      reason: (receivesAddresses(install.code) ? withoutNumbers : String)(
        redactTriggerCapabilities(
          error instanceof Error ? error.message : "unknown",
        ),
      ).slice(0, 300),
    });
    return finish(
      refusal(502, "plugin-failed", `${install.displayName} did not answer.`),
    );
  }
  if (reply === undefined || reply === null)
    return finish(refusal(404, "not-found", "Nothing answers here."));
  return finish(
    replyOf(reply, context.env.DX_AUTH_URL) ??
      refusal(
        502,
        "bad-reply",
        `${install.displayName} did not answer with { status, headers, body }, or redirected somewhere other than dx's account-link confirm page.`,
      ),
  );
};
