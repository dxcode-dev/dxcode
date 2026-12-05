import type { DatabaseSync } from "node:sqlite";
import type { PluginTarget } from "@dx/domain";
import { Hono } from "hono";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../../http/types.js";
import { buildZip } from "../../settings/plugins/bundles/zip-fixture.js";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  seedPeople,
  sqliteD1,
} from "../../testing/plugin-web-fixture.js";
import { pluginFileRoutes } from "./route.js";

/*
 * The install's files route (wiki/plugin-files-design.md, section 3), on the
 * real migrations, the real install service, and the real dispatcher. Ways
 * it could fail, each covered below:
 *
 * 1. A file is served to a person the install does not run for (another
 *    workspace's), or after the install is turned off or removed.
 * 2. HTML or SVG is served inline from dx's origin, or a response lacks
 *    nosniff, the sandbox policy, or `Cross-Origin-Resource-Policy`.
 * 3. A range or a revalidation is answered with the whole file.
 * 4. An upload is taken with a foreign or missing `Origin`, a personal API
 *    token, for a manifest without `uploads`, or with a key outside
 *    `upload/`; the person's hourly uploads are not counted.
 * 5. A browser's `Content-Type` with parameters, or none, is stored as
 *    given, or refused.
 * 6. The same upload twice stores twice.
 * 7. A person with more apps than a Thread's places cannot upload to one
 *    of them, because the route finds installs as a Thread does.
 * 8. An upload writes no audit row, or one that holds the file's name or
 *    bytes instead of the person and the key.
 * 9. A missing or malformed Content-Length is read as 0; a name with a
 *    slash or a control character is stored.
 * 10. Another person reads or uploads to someone's personal install.
 * 11. An upload to the uploader's own area is served to another member, or
 *     collides with the same key in the install's or another person's.
 */

const template = migratedTemplate();
afterEach(() => template.close());
afterAll(() => template.remove());

const ACME: PluginTarget = { scope: "workspace", id: "org_acme" } as never;
const ORIGIN = "http://dx.test";

const filesPackage = (name: string, files: unknown) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        version: "1.0.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            permissions: { files },
          },
        },
      }),
    },
    { name: "dev.dxcode/index.js", content: "export default () => {};\n" },
  ]);

const sha256 = async (bytes: Uint8Array) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const setup = async () => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  const plugins = pluginService(db, r2.bucket);
  const uploads = await plugins.install(
    ACME,
    await filesPackage("acme.artifacts", { uploads: true }),
    "usr_ada",
  );
  const noUploads = await plugins.install(
    ACME,
    await filesPackage("acme.logwatch", true),
    "usr_ada",
  );
  /** The app as a person reaches it; `token` makes them a personal API token. */
  const as = (userId: string, options: { token?: boolean } = {}) => {
    const app = new Hono<AppEnv>()
      .use(async (context, next) => {
        context.set("requestId", "req_test");
        context.set("principal", {
          userId,
          ...(options.token === true ? { apiTokenScopes: ["read"] } : {}),
        } as never);
        await next();
      })
      .route(
        "/v1/plugins",
        pluginFileRoutes({
          // The real check reads the session from Better Auth; here a
          // principal with token scopes has none.
          requireSession: async (context) =>
            context.get("principal").apiTokenScopes === undefined,
        }),
      );
    return (path: string, init: RequestInit = {}) =>
      app.request(`${ORIGIN}${path}`, init, {
        DB: db,
        DX_STORAGE: r2.bucket,
      } as never);
  };
  const upload = async (
    request: ReturnType<typeof as>,
    installId: string,
    text: string,
    options: {
      key?: string;
      name?: string;
      type?: string | null;
      origin?: string | null;
      length?: string | null;
      scope?: "install" | "person";
    } = {},
  ) => {
    const bytes = new TextEncoder().encode(text);
    const headers: Record<string, string> = {
      "x-dx-sha256": await sha256(bytes),
    };
    if (options.length !== null)
      headers["content-length"] = options.length ?? String(bytes.byteLength);
    if (options.type !== null)
      headers["content-type"] = options.type ?? "text/plain";
    if (options.origin !== null) headers.origin = options.origin ?? ORIGIN;
    const query = new URLSearchParams({
      key: options.key ?? "upload/drop-1",
      name: options.name ?? "drop.txt",
      ...(options.scope === undefined ? {} : { scope: options.scope }),
    });
    return request(`/v1/plugins/${installId}/files?${query}`, {
      method: "POST",
      headers,
      body: bytes,
    });
  };
  return {
    sqlite,
    db,
    r2,
    plugins,
    uploads: uploads.id,
    noUploads: noUploads.id,
    as,
    upload,
  };
};

const fileIdOf = async (response: Response) =>
  ((await response.json()) as { file: { id: string } }).file.id;

const typeOf = (sqlite: DatabaseSync, key: string) =>
  (
    sqlite
      .prepare("SELECT media_type FROM plugin_file WHERE key = ?")
      .get(key) as { media_type: string } | undefined
  )?.media_type;

describe("reading a file", () => {
  it("serves a person the install runs for, and no one else (1)", async () => {
    const { sqlite, uploads, as, upload } = await setup();
    const ada = as("usr_ada");
    const stored = await upload(ada, uploads, "hello");
    expect(stored.status).toBe(201);
    const id = await fileIdOf(stored);
    const path = `/v1/plugins/${uploads}/files/${id}`;
    const ok = await ada(path);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("hello");
    // Ben is in Acme too; Cy is in Globex.
    expect((await as("usr_ben")(path)).status).toBe(200);
    expect((await as("usr_cy")(path)).status).toBe(404);
    expect(
      (await ada(`/v1/plugins/${uploads}/files/pf_${"0".repeat(32)}`)).status,
    ).toBe(404);
    sqlite
      .prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?")
      .run(uploads);
    expect((await ada(path)).status).toBe(404);
    sqlite
      .prepare("UPDATE trusted_plugin SET enabled = 1 WHERE id = ?")
      .run(uploads);
    expect((await ada(path)).status).toBe(200);
    sqlite
      .prepare("UPDATE trusted_plugin SET removed_at = ? WHERE id = ?")
      .run(new Date().toISOString(), uploads);
    expect((await ada(path)).status).toBe(404);
  });

  it("serves HTML and SVG as attachments, under a sandbox, from its own origin only (2)", async () => {
    const { uploads, as, upload } = await setup();
    const ada = as("usr_ada");
    for (const [key, type, inline] of [
      ["upload/page", "text/html", false],
      ["upload/logo", "image/svg+xml", false],
      ["upload/pdf", "application/pdf", false],
      ["upload/note", "text/plain", true],
      ["upload/photo", "image/png", true],
    ] as const) {
      const id = await fileIdOf(
        await upload(ada, uploads, `<b>${key}</b>`, { key, type, name: "x" }),
      );
      const answer = await ada(`/v1/plugins/${uploads}/files/${id}`);
      expect(answer.headers.get("content-disposition")?.split(";")[0]).toBe(
        inline ? "inline" : "attachment",
      );
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
      expect(answer.headers.get("cross-origin-resource-policy")).toBe(
        "same-origin",
      );
      expect(answer.headers.get("content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
      expect(answer.headers.get("cache-control")).toBe("private, no-cache");
      const download = await ada(
        `/v1/plugins/${uploads}/files/${id}?download=1`,
      );
      expect(download.headers.get("content-disposition")?.split(";")[0]).toBe(
        "attachment",
      );
    }
  });

  it("answers a range and a revalidation without the whole file (3)", async () => {
    const { uploads, as, upload } = await setup();
    const ada = as("usr_ada");
    const id = await fileIdOf(await upload(ada, uploads, "0123456789"));
    const path = `/v1/plugins/${uploads}/files/${id}`;
    const part = await ada(path, { headers: { range: "bytes=2-4" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await part.text()).toBe("234");
    const etag = (await ada(path)).headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    const same = await ada(path, { headers: { "if-none-match": etag } });
    expect(same.status).toBe(304);
  });
});

describe("uploading a file", () => {
  it("refuses each request the call route's checks would (4)", async () => {
    const { uploads, noUploads, as, upload } = await setup();
    const ada = as("usr_ada");
    expect(
      (await upload(ada, uploads, "x", { origin: "https://evil.test" })).status,
    ).toBe(404);
    expect((await upload(ada, uploads, "x", { origin: null })).status).toBe(
      404,
    );
    expect(
      (await upload(as("usr_ada", { token: true }), uploads, "x")).status,
    ).toBe(404);
    expect((await upload(ada, noUploads, "x")).status).toBe(404);
    const outside = await upload(ada, uploads, "x", { key: "export:1" });
    expect(outside.status).toBe(400);
    expect(
      ((await outside.json()) as { data: { code: string } }).data.code,
    ).toBe("bad_input");
    // Cy is not in Acme.
    expect((await upload(as("usr_cy"), uploads, "x")).status).toBe(404);
  });

  it("counts a person's uploads an hour, apart from another's (4)", async () => {
    const { sqlite, uploads, as, upload } = await setup();
    // Ada's 600 uploads this hour, in one statement.
    sqlite
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
         INSERT INTO plugin_rate_admission (id, plugin_id, rate, subject, admitted_at)
         SELECT 'prl_' || i, ?, 'file-uploads', 'usr_ada', ? FROM n`,
      )
      .run(uploads, new Date().toISOString());
    const refused = await upload(as("usr_ada"), uploads, "x");
    expect(refused.status).toBe(429);
    expect(
      ((await refused.json()) as { data: { code: string } }).data.code,
    ).toBe("rate_limited");
    expect((await upload(as("usr_ben"), uploads, "x")).status).toBe(201);
  });

  it("stores a browser's type without its parameters, or as octet-stream (5)", async () => {
    const { sqlite, uploads, as, upload } = await setup();
    const ada = as("usr_ada");
    await upload(ada, uploads, "a,b", {
      key: "upload/csv",
      type: "Text/CSV; charset=utf-8",
    });
    await upload(ada, uploads, "??", { key: "upload/none", type: null });
    await upload(ada, uploads, "??", { key: "upload/bad", type: "not a type" });
    expect(typeOf(sqlite, "upload/csv")).toBe("text/csv");
    expect(typeOf(sqlite, "upload/none")).toBe("application/octet-stream");
    expect(typeOf(sqlite, "upload/bad")).toBe("application/octet-stream");
  });

  it("stores the same upload once, and records who uploaded it (6)", async () => {
    const { sqlite, r2, uploads, as, upload } = await setup();
    const ada = as("usr_ada");
    const first = await upload(ada, uploads, "same");
    const second = await upload(ada, uploads, "same");
    expect(first.status).toBe(201);
    expect(((await second.json()) as { repeated: boolean }).repeated).toBe(
      true,
    );
    expect(r2.keys(`plugin-files/${uploads}/`)).toHaveLength(1);
    expect(
      sqlite
        .prepare("SELECT uploaded_by FROM plugin_file WHERE plugin_id = ?")
        .all(uploads),
    ).toEqual([{ uploaded_by: "usr_ada" }]);
  });
});

describe("who uploads, and what it records", () => {
  it("takes an upload to a person's seventeenth app (7)", async () => {
    const { db, plugins, uploads, as, upload } = await setup();
    // Acme now runs 2 apps with code; 16 more make 18, past a Thread's 16.
    const ids: Array<string> = [];
    for (let index = 0; index < 16; index += 1)
      ids.push(
        (
          await plugins.install(
            ACME,
            await filesPackage(`acme.app-${index}`, { uploads: true }),
            "usr_ada",
          )
        ).id,
      );
    const { listOwnerCodePluginInstalls } = await import(
      "../worker-host/resolve.js"
    );
    const placed = new Set(
      (await listOwnerCodePluginInstalls(db, "usr_ada")).map(
        ({ pluginId }) => pluginId,
      ),
    );
    // Every app here takes uploads but acme.logwatch; those a Thread leaves out.
    const outside = [uploads, ...ids].filter((id) => !placed.has(id));
    // The test only means something for an app a Thread leaves out.
    expect(outside.length).toBeGreaterThan(0);
    for (const id of outside)
      expect((await upload(as("usr_ada"), id, "past sixteen")).status).toBe(
        201,
      );
  });

  it("audits an upload with the person and the key, never the name or bytes (8)", async () => {
    const { sqlite, uploads, as, upload } = await setup();
    const stored = await upload(as("usr_ben"), uploads, "secret bytes", {
      key: "upload/report",
      name: "salary-review.txt",
    });
    expect(stored.status).toBe(201);
    const rows = sqlite
      .prepare(
        "SELECT owner_user_id, target, outcome, detail_json FROM plugin_audit WHERE action = 'files.upload'",
      )
      .all() as Array<{
      owner_user_id: string;
      target: string;
      outcome: string;
      detail_json: string | null;
    }>;
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      owner_user_id: "usr_ben",
      target: "upload/report",
      outcome: "success",
    });
    const text = JSON.stringify(row);
    expect(text).not.toContain("salary-review");
    expect(text).not.toContain("secret bytes");
    expect(JSON.parse(row?.detail_json ?? "{}")).toMatchObject({
      bytes: 12,
      repeated: false,
    });
  });

  it("refuses a missing or malformed Content-Length, and a name with a slash or a control character (9)", async () => {
    const { uploads, as, upload } = await setup();
    const ada = as("usr_ada");
    const codeOf = async (response: Response) =>
      ((await response.json()) as { data: { code: string } }).data.code;
    // Headers arrive trimmed, so a padded number is a number.
    for (const length of [null, "", "abc", "-1", "1.5"]) {
      const refused = await upload(ada, uploads, "abc", { length });
      expect(refused.status, String(length)).toBe(400);
      expect(await codeOf(refused)).toBe("bad_input");
    }
    for (const name of [
      "a/b.txt",
      "a\\b.txt",
      "line\nbreak.txt",
      "tab\tname",
    ]) {
      const refused = await upload(ada, uploads, "abc", {
        key: `upload/${encodeURIComponent(name)}`,
        name,
      });
      expect(refused.status, name).toBe(400);
      expect(await codeOf(refused)).toBe("bad_input");
    }
  });

  it("keeps a personal install's files from another person (10)", async () => {
    const { plugins, as, upload } = await setup();
    const ben = await plugins.install(
      { scope: "personal", id: "usr_ben" } as never,
      await filesPackage("ben.notes", { uploads: true }),
      "usr_ben",
    );
    const stored = await upload(as("usr_ben"), ben.id, "ben's note");
    expect(stored.status).toBe(201);
    const id = await fileIdOf(stored);
    expect(
      (await as("usr_ben")(`/v1/plugins/${ben.id}/files/${id}`)).status,
    ).toBe(200);
    // Ada shares Ben's workspace but not his personal install.
    expect(
      (await as("usr_ada")(`/v1/plugins/${ben.id}/files/${id}`)).status,
    ).toBe(404);
    expect((await upload(as("usr_ada"), ben.id, "not hers")).status).toBe(404);
  });
});

describe("an upload to the uploader's own area", () => {
  it("is served to them alone, apart from the same key of the install's and another person's (11)", async () => {
    const { r2, uploads, as, upload } = await setup();
    const ada = as("usr_ada");
    const ben = as("usr_ben");
    const mine = await upload(ada, uploads, "ada's", {
      key: "upload/cv",
      scope: "person",
    });
    expect(mine.status).toBe(201);
    const body = (await mine.json()) as {
      file: { id: string; scope: string; url: string };
    };
    expect(body.file.scope).toBe("person");
    expect(
      (
        await upload(ben, uploads, "ben's", {
          key: "upload/cv",
          scope: "person",
        })
      ).status,
    ).toBe(201);
    expect(
      (await upload(ada, uploads, "everyone's", { key: "upload/cv" })).status,
    ).toBe(201);
    expect((await ada(body.file.url)).status).toBe(200);
    expect(await (await ada(body.file.url)).text()).toBe("ada's");
    expect((await ben(body.file.url)).status).toBe(404);
    expect(r2.keys(`plugin-files/${uploads}/person/usr_ada/`)).toHaveLength(1);
    expect(r2.keys(`plugin-files/${uploads}/person/usr_ben/`)).toHaveLength(1);
    expect(r2.keys(`plugin-files/${uploads}/install/`)).toHaveLength(1);
  });
});
