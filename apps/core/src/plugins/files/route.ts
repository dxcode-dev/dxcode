import { PluginId } from "@dx/domain";
import { PLUGIN_REFUSAL_STATUS, type PluginRefusal } from "@dxcode/plugin-api";
import { PLUGIN_FILE_MEDIA_TYPE } from "@dxcode/plugin-api/limits";
import { getLogger } from "@logtape/logtape";
import { Effect, Option, Schema } from "effect";
import { type Context, Hono } from "hono";
import { requireBrowserSession } from "../../auth/browser-session.js";
import { requestAuth } from "../../auth/request-auth.js";
import { loadAuthenticationRequirements } from "../../auth/requirements.js";
import type { AppEnv } from "../../http/types.js";
import { threadsOf } from "../../threads/threads.js";
import {
  dispatchPluginOperation,
  screenGrants,
} from "../worker-host/operations.js";
import { findOwnerCodePluginInstall } from "../worker-host/resolve.js";
import { isPluginFileId, servableFile } from "./store.js";

/**
 * An install's files on dx's own origin (wiki/plugin-files-design.md,
 * section 3), at `/v1/plugins/:installId/files…` (`GetPluginFileEndpoint`,
 * `UploadPluginFileEndpoint` in `@dx/api`).
 *
 * Reading: only a person the install runs for (`pluginRunsForOwnerSql`, the
 * check that decides whether its code runs for them), for a bundle; any
 * other request is the same 404. A file never runs: every answer carries a
 * sandboxed policy and `nosniff`, and only a closed list of types is shown
 * inline. Bytes stream from R2 through the Worker, since a screen's
 * document allows images and media from dx's origin only.
 *
 * Uploading: the screen call route's four conditions, each tested in
 * `route.test.ts`: a browser session only (a personal API token gets 404),
 * an `Origin` that is dx's own, a header (`X-Dx-Sha256`) no form or plain
 * cross-site request sends without a preflight, and a rate per person
 * (`files.upload`'s, counted by the dispatcher). The upload is the
 * operation `files.upload`, dispatched as the person.
 */

const logger = getLogger(["dx", "plugins", "files"]);

/** The types a browser may show in place; anything else downloads. */
const INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "video/mp4",
  "video/webm",
  "text/plain",
  "text/csv",
]);

const FILE_POLICY = "default-src 'none'; sandbox";

/**
 * A browser's `Content-Type` as stored: its parameters dropped, trimmed and
 * lowercased; empty or malformed is `application/octet-stream`.
 */
export const uploadedMediaType = (header: string | null | undefined) => {
  const bare = (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return PLUGIN_FILE_MEDIA_TYPE.test(bare) ? bare : "application/octet-stream";
};

const decodeInstall = Schema.decodeUnknownOption(PluginId);

const notFound = (context: Context<AppEnv>) => {
  context.header("Cache-Control", "no-store");
  return context.json(
    {
      status: "error" as const,
      data: {
        code: "NOT_FOUND",
        message: "No such file.",
        requestId: context.get("requestId"),
      },
    },
    404,
  );
};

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

/** `filename*`, so any name a plugin gave survives, quoted safely. */
const disposition = (kind: "inline" | "attachment", name: string) =>
  `${kind}; filename*=UTF-8''${encodeURIComponent(name)}`;

/** One satisfiable `bytes=start-end` range, else undefined. */
const rangeOf = (header: string | undefined, size: number) => {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (match === null || size === 0) return undefined;
  const [, from, to] = match;
  if (from === "" && to === "") return undefined;
  const start = from === "" ? Math.max(0, size - Number(to)) : Number(from);
  const end =
    from === "" || to === "" ? size - 1 : Math.min(Number(to), size - 1);
  if (start > end || start >= size) return undefined;
  return { offset: start, length: end - start + 1 };
};

/** The person has a browser session, not a token: the default check. */
const browserSession = async (context: Context<AppEnv>) => {
  try {
    const requirements = await Effect.runPromise(
      loadAuthenticationRequirements(context.env),
    );
    await Effect.runPromise(
      requireBrowserSession(context, requestAuth(context, requirements)),
    );
    return true;
  } catch {
    return false;
  }
};

export const pluginFileRoutes = (
  options: {
    /** Whether the request carries a browser session; tests stand in for it. */
    readonly requireSession?: (context: Context<AppEnv>) => Promise<boolean>;
  } = {},
) =>
  new Hono<AppEnv>()
    .get("/:installId/files/:fileId", async (context) => {
      const installId = decodeInstall(context.req.param("installId"));
      const fileId = context.req.param("fileId");
      const userId = context.get("principal")?.userId;
      const db = context.env.DB;
      const bucket = context.env.DX_STORAGE;
      if (
        Option.isNone(installId) ||
        !isPluginFileId(fileId) ||
        !userId ||
        db === undefined ||
        bucket === undefined
      )
        return notFound(context);
      const servable = await servableFile(db, {
        installId: installId.value,
        fileId,
        userId,
      });
      if (servable === undefined) return notFound(context);
      const { file } = servable;
      const etag = `"${file.sha256}"`;
      const common = {
        "Cache-Control": "private, no-cache",
        ETag: etag,
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Security-Policy": FILE_POLICY,
        "X-Request-Id": context.get("requestId") ?? "",
      };
      if (context.req.header("if-none-match") === etag)
        return new Response(null, { status: 304, headers: common });
      const range = rangeOf(context.req.header("range"), file.bytes);
      const object = await bucket.get(
        servable.objectKey,
        range === undefined ? undefined : { range },
      );
      // A delete that failed half way left the row without its object.
      if (object === null) return notFound(context);
      const inline =
        context.req.query("download") !== "1" &&
        INLINE_TYPES.has(file.mediaType);
      return new Response((object as R2ObjectBody).body, {
        status: range === undefined ? 200 : 206,
        headers: {
          ...common,
          "Content-Type": file.mediaType,
          "Content-Length": String(range?.length ?? file.bytes),
          "Content-Disposition": disposition(
            inline ? "inline" : "attachment",
            file.name,
          ),
          ...(range === undefined
            ? {}
            : {
                "Content-Range": `bytes ${range.offset}-${range.offset + range.length - 1}/${file.bytes}`,
              }),
        },
      });
    })
    .post("/:installId/files", async (context) => {
      const started = Date.now();
      const installId = decodeInstall(context.req.param("installId"));
      const userId = context.get("principal")?.userId;
      const request = context.req.raw;
      const log = (outcome: string, fields: Record<string, unknown> = {}) =>
        logger.info("Plugin file upload.", {
          event: "plugin_file_upload",
          requestId: context.get("requestId"),
          installId: context.req.param("installId"),
          // The person uploading, when the session named one.
          ...(userId === undefined ? {} : { userId }),
          outcome,
          ms: Date.now() - started,
          ...fields,
        });
      // A browser session only, from dx's own origin: anything else learns
      // nothing about the install.
      const session = await (options.requireSession ?? browserSession)(context);
      if (
        Option.isNone(installId) ||
        !userId ||
        !session ||
        request.headers.get("origin") !== new URL(request.url).origin
      ) {
        log("not-found");
        return notFound(context);
      }
      const db = context.env.DB;
      const install =
        db === undefined
          ? undefined
          : // One install by id, with no cap on how many the person has
            // (a Thread's places are not this route's concern).
            await findOwnerCodePluginInstall(db, userId, installId.value);
      if (
        db === undefined ||
        install === undefined ||
        install.scope === "repository" ||
        install.draft !== undefined ||
        install.code.permissions.files?.uploads !== true
      ) {
        log("not-found");
        return notFound(context);
      }
      const sha256 = request.headers.get("x-dx-sha256") ?? "";
      // A missing or malformed Content-Length is refused, never read as 0.
      const declared = request.headers.get("content-length") ?? "";
      const length = /^\d+$/.test(declared) ? Number(declared) : Number.NaN;
      if (
        !/^[0-9a-f]{64}$/.test(sha256) ||
        !Number.isSafeInteger(length) ||
        request.body === null
      ) {
        log("refused", { refusal: "bad_input" });
        return refuse(
          context,
          "bad_input",
          "Send the file as the body, with Content-Length and X-Dx-Sha256, its SHA-256 in hex.",
        );
      }
      const answer = await dispatchPluginOperation(
        {
          runtime: "web",
          install,
          grants: screenGrants(install),
          input: "checked",
          db,
          bindings: context.env,
          threads: threadsOf(context),
          // The uploading person acts, and asked for it themselves, so the
          // upload may go to their own area (`scope=person`).
          actor: {
            ownerUserId: userId,
            personActed: true,
            requestId: context.get("requestId"),
          },
        },
        "files.upload",
        {
          key: context.req.query("key") ?? "",
          name: context.req.query("name") ?? "",
          mediaType: uploadedMediaType(request.headers.get("content-type")),
          content: request.body,
          bytes: length,
          sha256,
          uploadedBy: userId,
          ...(context.req.query("scope") === undefined
            ? {}
            : { scope: context.req.query("scope") }),
        },
      );
      if ("refused" in answer) {
        await request.body.cancel().catch(() => {});
        log("refused", { refusal: answer.refused });
        return refuse(context, answer.refused, answer.message);
      }
      log("stored", { bytes: length });
      context.header("Cache-Control", "no-store");
      return context.json(answer.value as object, 201);
    });
