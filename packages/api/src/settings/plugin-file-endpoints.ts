import { PLUGIN_LIMITS, PLUGIN_REFUSAL_CODES, PluginId } from "@dx/domain";
import { Schema } from "effect";
import { defineEndpoint, FileAnswerSchema } from "../http/endpoint.js";
import { errorResponse } from "../http/response.js";

/**
 * A plugin install's files on dx's own origin (wiki/plugin-files-design.md,
 * section 3): reading one, and a person's upload. Each answers only for a
 * person the install runs for; anything else is the same 404, so an address
 * says nothing about a file someone may not open. The upload takes a
 * browser session only, its `Origin` must be dx's, and the install's
 * manifest must set `files.uploads`.
 */

export const PluginFileNotFoundResponseSchema = errorResponse(
  "NOT_FOUND",
  "No such file.",
);

export const PluginFileParamsSchema = Schema.Struct({
  installId: PluginId,
  fileId: Schema.String.check(Schema.isPattern(/^pf_[0-9a-f]{32}$/)),
});

/** `download=1` answers the file as an attachment, whatever its type. */
export const PluginFileQuerySchema = Schema.Struct({
  download: Schema.optional(Schema.Literal("1")),
});

/**
 * One file: its stored media type, `nosniff`, a sandboxed policy, and
 * `private, no-cache` with its sha256 as the ETag. Answers a `Range`.
 */
export const GetPluginFileEndpoint = defineEndpoint({
  id: "plugins.files.get",
  summary: "Read a file of a plugin install",
  method: "GET",
  path: "/v1/plugins/:installId/files/:fileId",
  params: PluginFileParamsSchema,
  query: PluginFileQuerySchema,
  success: FileAnswerSchema,
  answer: "file",
  refusals: [{ status: 404, schema: PluginFileNotFoundResponseSchema }],
});

export const PluginFileUploadParamsSchema = Schema.Struct({
  installId: PluginId,
});

/** The upload's key, under `upload/`, and the name a download gets. */
export const PluginFileUploadQuerySchema = Schema.Struct({
  key: Schema.String.check(
    Schema.isMinLength("upload/".length + 1),
    Schema.isMaxLength(PLUGIN_LIMITS["files.put"].keyChars),
  ),
  name: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PLUGIN_LIMITS["files.put"].nameChars),
  ),
  /** `person` puts it in the uploader's own area, which only they open. */
  scope: Schema.optional(Schema.Literals(["install", "person"])),
});

export const PluginFileSchema = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  name: Schema.String,
  mediaType: Schema.String,
  bytes: Schema.Number,
  sha256: Schema.String,
  scope: Schema.Literals(["install", "person"]),
  createdAt: Schema.String,
  url: Schema.String,
});

export const PluginFileUploadResponseSchema = Schema.Struct({
  file: PluginFileSchema,
  repeated: Schema.Boolean,
});

/**
 * A refusal of the upload, in dx's error answer, with the operation
 * table's code and sentence and its HTTP status (`PLUGIN_REFUSAL_STATUS`).
 */
export const PluginFileUploadRefusedResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literals(PLUGIN_REFUSAL_CODES),
    message: Schema.String,
    requestId: Schema.String,
  }),
});

/**
 * A person's upload: the bytes are the body, with `Content-Type`,
 * `Content-Length`, and `X-Dx-Sha256` (the bytes' SHA-256 in hex). The same
 * key and bytes again answer the stored file, `repeated`.
 */
export const UploadPluginFileEndpoint = defineEndpoint({
  id: "plugins.files.upload",
  summary: "Upload a file to a plugin install",
  method: "POST",
  path: "/v1/plugins/:installId/files",
  params: PluginFileUploadParamsSchema,
  query: PluginFileUploadQuerySchema,
  upload: "bytes",
  success: PluginFileUploadResponseSchema,
  successStatus: 201,
  refusals: [
    { status: 404, schema: PluginFileNotFoundResponseSchema },
    { status: 400, schema: PluginFileUploadRefusedResponseSchema },
    { status: 409, schema: PluginFileUploadRefusedResponseSchema },
    { status: 413, schema: PluginFileUploadRefusedResponseSchema },
    { status: 429, schema: PluginFileUploadRefusedResponseSchema },
    { status: 503, schema: PluginFileUploadRefusedResponseSchema },
  ],
});

/** A file's address: `/v1/plugins/plg_7/files/pf_3a9c…`. */
export const pluginFilePath = (installId: string, fileId: string) =>
  `/v1/plugins/${encodeURIComponent(installId)}/files/${encodeURIComponent(fileId)}`;
