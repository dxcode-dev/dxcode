import { getLogger } from "@logtape/logtape";
import { type Context, Hono } from "hono";
import { inheritRequestServices } from "../../http/request-services.js";
import type { AppEnv } from "../../http/types.js";
import {
  claimDxPrompt,
  type PendingDxPrompt,
  settleDxPrompt,
} from "../../plugins/thread-ui/thread-ui.js";

/**
 * Applying what `manage_dx` asked for, when the Thread's owner answers its
 * prompt above the composer. Each change runs inside the owner's own
 * browser request, through the same settings routes the Settings page
 * calls, so their authorization (browser session, workspace role), limits,
 * validation, and audit records are exactly the page's. The tool only
 * prepares the requests and waits for the outcome.
 *
 * A secret's value goes from the answer straight into the chosen secret
 * store: it is never written to the prompt's row, logged, or returned.
 */

const logger = getLogger(["dx", "settings", "manage-dx"]);

/**
 * One request a change runs: relative to `/v1/settings`, or a Project's
 * scripts route given in full (`/v1/projects/:id/orb-scripts/:kind`).
 */
export interface DxRequest {
  readonly method: "POST" | "PATCH" | "PUT" | "DELETE";
  readonly path: string;
  readonly json?: unknown;
  /** A plugin archive, base64: sent as the ZIP request body. */
  readonly zip?: string;
  /**
   * The request answers with a trigger's URL (create or rotate), named by
   * its trigger: dx shows it only to the person who applied the card.
   */
  readonly credential?: string;
}

/** What a `change` prompt's row keeps until it is applied or ends. */
export interface DxChangePlan {
  readonly topic: string;
  readonly operation: string;
  readonly requests: ReadonlyArray<DxRequest>;
  /**
   * Text the agent prepared with `{{trigger:<name>}}` where each credential
   * goes, such as a Slack app manifest: filled in only for the person who
   * applied the card.
   */
  readonly template?: string;
}

/** What a `secret` prompt's row keeps: where its answer is stored. */
export interface DxSecretPlan {
  readonly topic: "secrets";
  readonly operation: "request";
  /** The environment variables route, such as `/personal/environment-variables`. */
  readonly path: string;
  /** Its scope query, such as `?scope=project&projectId=…`; empty for personal. */
  readonly query: string;
  readonly name: string;
  /** The create request's scope fields. */
  readonly scope: { readonly scope?: string; readonly projectId?: string };
}

/** How a dx prompt ended, as the waiting tool call reads it. */
/**
 * What an applied change made that only the person who applied it sees, in
 * their answer's response: never in the prompt's row, the agent's result,
 * or a log, since a trigger's URL is its credential.
 */
export interface DxCredentialsShown {
  readonly items: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
  }>;
  readonly template?: string;
}

/** A template's credential placeholder: `{{trigger:<name>}}`. */
export const CREDENTIAL_PLACEHOLDER = /\{\{trigger:([^{}]{1,160})\}\}/g;

const fillTemplate = (template: string, items: DxCredentialsShown["items"]) =>
  template.replace(
    CREDENTIAL_PLACEHOLDER,
    (placeholder, label: string) =>
      items.find((item) => item.label === label)?.value ?? placeholder,
  );

/** A trigger's id and URL in a create or rotate answer. */
const triggerCredential = (payload: unknown) => {
  const data = (payload as { data?: unknown } | undefined)?.data as
    | {
        trigger?: { id?: unknown };
        capability?: { capabilityUrl?: unknown };
      }
    | undefined;
  const id = data?.trigger?.id;
  const url = data?.capability?.capabilityUrl;
  return typeof id === "string" && typeof url === "string"
    ? { id, url }
    : undefined;
};

export type DxOutcome =
  | { readonly approved: false }
  | {
      readonly approved: true;
      readonly applied: boolean;
      readonly results: ReadonlyArray<{
        readonly method: string;
        readonly path: string;
        readonly status: number;
        readonly data?: unknown;
      }>;
      readonly error?: string;
    };

let settingsRoutesModule: Promise<typeof import("../routes.js")> | undefined;

/** Settings routes, imported once and lazily: they are large. */
const settingsRoutes = () => {
  settingsRoutesModule ??= import("../routes.js");
  return settingsRoutesModule;
};

let orbScriptRoutesModule:
  | Promise<typeof import("../../projects/orb-scripts.js")>
  | undefined;
const orbScriptRoutes = () => {
  orbScriptRoutesModule ??= import("../../projects/orb-scripts.js");
  return orbScriptRoutesModule;
};

/** Where a plan's request goes: a full `/v1/` path, or under `/v1/settings`. */
export const settingsPath = (path: string) =>
  path.startsWith("/v1/") ? path : `/v1/settings${path}`;

const decodeBase64 = (value: string) =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

/** A route failure's message, with any field errors, for a person and the agent. */
const failureMessage = (status: number, payload: unknown) => {
  const data =
    typeof payload === "object" && payload !== null && "data" in payload
      ? (payload as { data?: unknown }).data
      : undefined;
  if (typeof data !== "object" || data === null)
    return `The settings request failed (${status}).`;
  const { message, detail, fieldErrors } = data as {
    message?: unknown;
    detail?: unknown;
    fieldErrors?: unknown;
  };
  const parts = [
    typeof message === "string" ? message : `Request failed (${status}).`,
  ];
  if (typeof detail === "string" && detail !== "") parts.push(detail);
  if (Array.isArray(fieldErrors))
    for (const field of fieldErrors)
      if (
        typeof field === "object" &&
        field !== null &&
        typeof (field as { message?: unknown }).message === "string"
      )
        parts.push((field as { message: string }).message);
  return parts.join(" ").slice(0, 1_000);
};

/**
 * Sends settings requests as the person answering, with their request's
 * own headers, so a route that needs a browser session sees theirs.
 */
const settingsClient = async (context: Context<AppEnv>) => {
  const { settingsRoutes: routes } = await settingsRoutes();
  const principal = context.get("principal");
  const app = new Hono<AppEnv>();
  app.use(async (inner, next) => {
    inner.set("principal", principal);
    inheritRequestServices(context, inner);
    inner.set("requestId", `${context.get("requestId")}_dx`);
    inner.set("requestStartedAt", Date.now());
    const auth = context.get("auth");
    if (auth !== undefined) inner.set("auth", auth);
    const session = context.get("authoritativeSession");
    if (session !== undefined) inner.set("authoritativeSession", session);
    await next();
  });
  app.route("/v1/settings", routes);
  app.route("/v1/projects", (await orbScriptRoutes()).projectOrbScriptRoutes);
  const forwarded = new Headers();
  for (const name of ["cookie", "authorization", "origin", "user-agent"]) {
    const value = context.req.header(name);
    if (value !== undefined) forwarded.set(name, value);
  }
  return async (
    method: "GET" | DxRequest["method"],
    path: string,
    body?: { readonly json?: unknown; readonly zip?: Uint8Array },
  ) => {
    const headers = new Headers(forwarded);
    let payload: BodyInit | undefined;
    if (body?.zip !== undefined) {
      headers.set("content-type", "application/zip");
      payload = body.zip.slice();
    } else if (body?.json !== undefined) {
      headers.set("content-type", "application/json");
      payload = JSON.stringify(body.json);
    }
    let executionCtx: typeof context.executionCtx | undefined;
    try {
      executionCtx = context.executionCtx;
    } catch {
      executionCtx = undefined;
    }
    // On the page's own origin, so a route that answers with a URL of dx
    // (a trigger's) names the address the person reached.
    const response = await app.request(
      new URL(settingsPath(path), context.req.url).href,
      { method, headers, ...(payload === undefined ? {} : { body: payload }) },
      context.env,
      executionCtx as never,
    );
    const json = (await response.json().catch(() => undefined)) as unknown;
    return { status: response.status, ok: response.ok, payload: json };
  };
};

/** The data a request returned, kept small for the agent. */
const summary = (payload: unknown) => {
  const data =
    typeof payload === "object" && payload !== null && "data" in payload
      ? (payload as { data?: unknown }).data
      : undefined;
  if (typeof data !== "object" || data === null) return undefined;
  const { id, name, version, enabled, kind } = data as Record<string, unknown>;
  const kept = Object.fromEntries(
    Object.entries({ id, name, version, enabled, kind }).filter(
      ([, value]) => value !== undefined,
    ),
  );
  return Object.keys(kept).length === 0 ? undefined : kept;
};

type ApprovedOutcome = Extract<DxOutcome, { readonly approved: true }>;

interface Applied<Outcome extends DxOutcome = DxOutcome> {
  readonly outcome: Outcome;
  readonly credentials?: DxCredentialsShown;
}

const runChange = async (
  context: Context<AppEnv>,
  plan: DxChangePlan,
): Promise<Applied<ApprovedOutcome>> => {
  const send = await settingsClient(context);
  const results: Array<{
    method: string;
    path: string;
    status: number;
    data?: unknown;
  }> = [];
  const items: Array<{ label: string; value: string }> = [];
  // A credential made before a later request failed still shows: its old
  // URL may have stopped already.
  // A partly applied change fills what it made and leaves the rest's
  // placeholders in place.
  const shown = (): DxCredentialsShown | undefined =>
    items.length === 0
      ? undefined
      : {
          items,
          ...(plan.template === undefined
            ? {}
            : { template: fillTemplate(plan.template, items) }),
        };
  for (const request of plan.requests) {
    let response: Awaited<ReturnType<typeof send>>;
    try {
      response = await send(request.method, request.path, {
        ...(request.json === undefined ? {} : { json: request.json }),
        ...(request.zip === undefined
          ? {}
          : { zip: decodeBase64(request.zip) }),
      });
    } catch (error) {
      if (items.length === 0) throw error;
      // URLs already made still reach the person: their old URLs stopped.
      logger.error("A dx settings change failed partway.", {
        event: "manage_dx_apply_failed",
        topic: plan.topic,
        operation: plan.operation,
        error: error instanceof Error ? error.message : String(error),
      });
      const credentials = shown();
      return {
        outcome: {
          approved: true,
          applied: false,
          results,
          error: "dx could not finish the change. Try again shortly.",
        },
        ...(credentials === undefined ? {} : { credentials }),
      };
    }
    const credential =
      request.credential === undefined || !response.ok
        ? undefined
        : triggerCredential(response.payload);
    if (credential !== undefined && request.credential !== undefined)
      items.push({ label: request.credential, value: credential.url });
    // The agent learns which trigger changed, never its URL.
    const data =
      request.credential === undefined
        ? summary(response.payload)
        : credential === undefined
          ? undefined
          : { id: credential.id, name: request.credential };
    results.push({
      method: request.method,
      path: request.path.split("?")[0] ?? request.path,
      status: response.status,
      ...(data === undefined ? {} : { data }),
    });
    if (!response.ok) {
      const credentials = shown();
      return {
        outcome: {
          approved: true,
          applied: false,
          results,
          error: failureMessage(response.status, response.payload),
        },
        ...(credentials === undefined ? {} : { credentials }),
      };
    }
  }
  const credentials = shown();
  return {
    outcome: { approved: true, applied: true, results },
    ...(credentials === undefined ? {} : { credentials }),
  };
};

/** Stores the secret: replaces one with the same name, or creates it. */
const storeSecret = async (
  context: Context<AppEnv>,
  plan: DxSecretPlan,
  value: string,
) => {
  const send = await settingsClient(context);
  const listed = await send("GET", `${plan.path}${plan.query}`);
  if (!listed.ok)
    return {
      approved: true,
      applied: false,
      results: [],
      error: failureMessage(listed.status, listed.payload),
    } satisfies DxOutcome;
  const items =
    (listed.payload as { data?: { items?: unknown } } | undefined)?.data
      ?.items ?? [];
  const existing = Array.isArray(items)
    ? (
        items as Array<{
          reference?: { id?: unknown };
          name?: unknown;
          kind?: unknown;
        }>
      )
        .map((item) => ({ ...item, id: item.reference?.id }))
        .find((item) => item.name === plan.name)
    : undefined;
  if (existing !== undefined && existing.kind !== "secret")
    return {
      approved: true,
      applied: false,
      results: [],
      error: `${plan.name} already exists there as a plain variable. Delete it first, or choose another name.`,
    } satisfies DxOutcome;
  const request =
    existing !== undefined && typeof existing.id === "string"
      ? {
          method: "POST" as const,
          path: `${plan.path}/${encodeURIComponent(existing.id)}/rotate${plan.query}`,
          json: { value },
        }
      : {
          method: "POST" as const,
          path: plan.path,
          json: { ...plan.scope, name: plan.name, kind: "secret", value },
        };
  const response = await send(request.method, request.path, {
    json: request.json,
  });
  const result = {
    method: request.method,
    path: request.path.split("?")[0] ?? request.path,
    status: response.status,
    data: {
      name: plan.name,
      replaced: existing !== undefined,
    },
  };
  return response.ok
    ? ({ approved: true, applied: true, results: [result] } satisfies DxOutcome)
    : ({
        approved: true,
        applied: false,
        results: [result],
        error: failureMessage(response.status, response.payload),
      } satisfies DxOutcome);
};

export class DxPromptInvalid extends Error {
  override readonly name = "DxPromptInvalid";
}

/**
 * Answers a dx prompt: `null` or `false` cancels it, `true` applies a
 * change, and text is a secret's value. Runs at most once per prompt.
 * Returns undefined when the prompt was answered or expired meanwhile; the
 * outcome is what the agent reads, and `credentials` go only to the person
 * who answered.
 */
export const answerDxPrompt = async (
  context: Context<AppEnv>,
  input: {
    readonly threadId: string;
    readonly promptId: string;
    readonly userId: string;
    readonly prompt: PendingDxPrompt;
    readonly answer: unknown;
  },
): Promise<Applied | undefined> => {
  const db = context.env.DB as D1Database;
  const { prompt, answer } = input;
  const plan = (prompt.plan as DxChangePlan | DxSecretPlan | null) ?? null;
  const declined = answer === null || answer === false;
  // A dx card changes settings, so only a signed-in browser applies it: an
  // API token reaches the settings routes only with its settings scope.
  if (!declined && context.get("principal").apiTokenScopes !== undefined)
    throw new DxPromptInvalid("Apply dx changes from the dx app.");
  if (!declined) {
    if (prompt.kind === "change" && answer !== true)
      throw new DxPromptInvalid("Apply a change with true.");
    if (
      prompt.kind === "secret" &&
      (typeof answer !== "string" || answer.trim() === "")
    )
      throw new DxPromptInvalid("Enter the secret's value.");
  }
  const log = {
    threadId: input.threadId,
    promptId: input.promptId,
    topic: plan?.topic,
    operation: plan?.operation,
  };
  if (declined || plan === null) {
    const outcome: DxOutcome = { approved: false };
    const settled = await settleDxPrompt(db, {
      ...input,
      outcome,
      from: "pending",
    });
    if (settled)
      logger.info("The owner cancelled a dx settings change.", {
        event: "manage_dx_declined",
        ...log,
      });
    return settled ? { outcome } : undefined;
  }
  if (!(await claimDxPrompt(db, input))) return undefined;
  let outcome: ApprovedOutcome;
  let credentials: DxCredentialsShown | undefined;
  try {
    if (prompt.kind === "secret")
      outcome = await storeSecret(
        context,
        plan as DxSecretPlan,
        answer as string,
      );
    else
      ({ outcome, credentials } = await runChange(
        context,
        plan as DxChangePlan,
      ));
  } catch (error) {
    logger.error("A dx settings change failed to run.", {
      event: "manage_dx_apply_failed",
      ...log,
      error: error instanceof Error ? error.message : String(error),
    });
    outcome = {
      approved: true,
      applied: false,
      results: [],
      error: "dx could not apply the change. Try again shortly.",
    };
  }
  await settleDxPrompt(db, { ...input, outcome, from: "applying" });
  const level = outcome.applied ? "info" : "warn";
  logger[level]("A dx settings change ran.", {
    event: outcome.applied ? "manage_dx_applied" : "manage_dx_refused",
    ...log,
    requests: outcome.results.map(
      ({ method, path, status }) => `${method} ${path} ${status}`,
    ),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
  });
  return { outcome, ...(credentials === undefined ? {} : { credentials }) };
};
