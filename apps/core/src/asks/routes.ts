import {
  AnswerAskParamsSchema,
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  AskErrorResponseSchema,
  ListAsksQuerySchema,
  ListAsksResponseSchema,
} from "@dx/api";
import type { UserId } from "@dx/domain";
import { Option, Schema } from "effect";
import { type Context, Hono } from "hono";
import { readBoundedJson } from "../http/bounded-body.js";
import type { AppEnv } from "../http/types.js";
import { notificationLogger } from "../logging.js";
import { page } from "../notifications/notifications.js";
import { answerAsk, askData, asksPerson, listOpenAsks } from "./asks.js";
import { askChoices, readAsk } from "./store.js";
import { verifyAnswerToken } from "./tokens.js";

const failure = (
  context: Context<AppEnv>,
  code: "INVALID_REQUEST" | "ASK_NOT_FOUND" | "PERSISTENCE_UNAVAILABLE",
  status: 400 | 404 | 503,
  message: string,
) =>
  context.json(
    Schema.encodeUnknownSync(AskErrorResponseSchema)({
      status: "error",
      data: { code, message, requestId: context.get("requestId") },
    }),
    status,
  );

const handle = async (
  context: Context<AppEnv>,
  run: (db: D1Database, userId: UserId) => Promise<Response>,
) => {
  const db = context.env.DB;
  if (db === undefined)
    return failure(
      context,
      "PERSISTENCE_UNAVAILABLE",
      503,
      "Persistence is temporarily unavailable.",
    );
  try {
    return await run(db, context.get("principal").userId as UserId);
  } catch (cause) {
    notificationLogger.error("Ask request failed.", {
      event: "ask_request_failed",
      requestId: context.get("requestId"),
      cause,
    });
    return failure(
      context,
      "PERSISTENCE_UNAVAILABLE",
      503,
      "Persistence is temporarily unavailable.",
    );
  }
};

const deferOf = (context: Context<AppEnv>) => {
  try {
    const executionContext = context.executionCtx;
    return (work: Promise<unknown>) => executionContext.waitUntil(work);
  } catch {
    // Tests and in-process callers have no ExecutionContext: await instead.
    return undefined;
  }
};

/** Mounted at `/v1/asks`: the signed-in person's open asks. */
export const askRoutes = new Hono<AppEnv>()
  .get("/", (context) =>
    handle(context, async (db, userId) => {
      const query = Schema.decodeUnknownOption(ListAsksQuerySchema)({
        ...(context.req.query("threadId") === undefined
          ? {}
          : { threadId: context.req.query("threadId") }),
      });
      if (Option.isNone(query))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      const rows = await listOpenAsks(db, userId, query.value.threadId);
      return context.json(
        Schema.encodeUnknownSync(ListAsksResponseSchema)({
          status: "success",
          data: {
            items: await Promise.all(
              rows.map((row) => askData(db, row, userId)),
            ),
          },
        }),
        200,
      );
    }),
  )
  .post("/:askId/answer", (context) =>
    handle(context, async (db, userId) => {
      const params = Schema.decodeUnknownOption(AnswerAskParamsSchema)({
        askId: context.req.param("askId"),
      });
      const body = Schema.decodeUnknownOption(AnswerAskRequestSchema)(
        await readBoundedJson(context.req.raw).catch(() => undefined),
      );
      if (Option.isNone(params) || Option.isNone(body))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      // Someone the ask does not name, or who can no longer open its
      // Thread, learns nothing about it.
      if (!(await asksPerson(db, params.value.askId, userId)))
        return failure(context, "ASK_NOT_FOUND", 404, "No such ask.");
      const { answered, ask } = await answerAsk(
        context.env,
        {
          askId: params.value.askId,
          userId,
          choice: body.value.choice,
          channel: "web",
        },
        deferOf(context),
      );
      if (ask === null)
        return failure(context, "ASK_NOT_FOUND", 404, "No such ask.");
      return context.json(
        Schema.encodeUnknownSync(AnswerAskResponseSchema)({
          status: "success",
          data: { answered, ask: await askData(db, ask, userId) },
        }),
        200,
      );
    }),
  );

const invalidLink = (context: Context<AppEnv>) =>
  context.html(
    page(
      "This link no longer works",
      "Nobody is waiting for this answer any more, or the link is not valid. Open the Thread in dx to see what happened.",
    ),
    400,
  );

/** What the person sees after answering, or why it didn't count. */
const answeredText = async (
  db: D1Database,
  answered: boolean,
  askId: string,
) => {
  const ask = await readAsk(db, askId);
  const label =
    askChoices(ask ?? { choices_json: "[]" }).find(
      ({ id }) => id === ask?.answer_choice,
    )?.label ?? "Answered";
  if (answered)
    return {
      heading: label.endsWith("e") ? `${label}d` : "Done",
      body: "Thank you. dx stopped asking the others.",
    };
  if (ask?.state === "answered")
    return {
      heading: "Already handled",
      body: "Someone answered before you, so nothing changed.",
    };
  if (ask?.state === "open")
    return {
      heading: "Not answered",
      body: "dx could not take this answer from you. Open the Thread in dx to answer there.",
    };
  return {
    heading: "No longer waiting",
    body: "This alert was resolved or expired, so nothing changed.",
  };
};

/**
 * Mounted at `/api/asks/answer`, without sign-in: the signed token in an
 * email link or a push button answers for its person. Opening the link only
 * asks, so a mail scanner that follows links answers nothing; the page's
 * button sends the POST. The service worker posts JSON `{ token }` and
 * reads JSON back.
 */
export const askAnswerRoutes = new Hono<AppEnv>()
  .get("/", async (context) => {
    const secret = context.env.BETTER_AUTH_SECRET;
    const db = context.env.DB;
    const token = context.req.query("token") ?? "";
    const grant =
      secret === undefined ? undefined : await verifyAnswerToken(secret, token);
    if (grant === undefined || db === undefined) return invalidLink(context);
    // The page shows the ask's subject: only to someone who can still open
    // its Thread.
    if (!(await asksPerson(db, grant.askId, grant.userId as UserId)))
      return invalidLink(context);
    const ask = await readAsk(db, grant.askId);
    if (ask === null || ask.state !== "open") {
      const said = await answeredText(db, false, grant.askId);
      return context.html(page(said.heading, said.body));
    }
    const label =
      askChoices(ask).find(({ id }) => id === grant.choice)?.label ?? "Answer";
    const html = (value: string) =>
      value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
    return context.html(
      page(
        `${html(label)}?`,
        `${html(ask.sender_name)} is waiting for an answer${ask.subject === null ? "" : `: ${html(ask.subject)}`}. Answering stops dx asking the others.`,
        `<form method="post" action="?token=${encodeURIComponent(token)}">
        <button type="submit" style="font:inherit;font-size:14px;font-weight:600;color:#ffffff;background:#14171a;border:0;border-radius:8px;padding:10px 18px;cursor:pointer;">${html(label)}</button>
      </form>`,
      ),
    );
  })
  .post("/", async (context) => {
    const secret = context.env.BETTER_AUTH_SECRET;
    const db = context.env.DB;
    const json = (context.req.header("content-type") ?? "").includes(
      "application/json",
    );
    const token = json
      ? String(
          (
            (await readBoundedJson(context.req.raw, 4096).catch(
              () => ({}),
            )) as {
              token?: unknown;
            }
          ).token ?? "",
        )
      : (context.req.query("token") ?? "");
    const grant =
      secret === undefined ? undefined : await verifyAnswerToken(secret, token);
    if (grant === undefined || db === undefined)
      return json
        ? context.json(
            { answered: false, message: "This button no longer works." },
            400,
          )
        : invalidLink(context);
    const { answered } = await answerAsk(
      context.env,
      {
        askId: grant.askId,
        userId: grant.userId as UserId,
        choice: grant.choice,
        channel: grant.channel,
      },
      deferOf(context),
    );
    const said = await answeredText(db, answered, grant.askId);
    return json
      ? context.json({ answered, message: said.heading }, 200)
      : context.html(page(said.heading, said.body));
  });
