import type { PluginTarget } from "@dx/domain";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildZip } from "../../settings/plugins/bundles/zip-fixture.js";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  seedPeople,
  sqliteD1,
} from "../../testing/plugin-web-fixture.js";
import {
  dispatchPluginOperation,
  programGrants,
} from "../worker-host/operations.js";
import { listOwnerCodePluginInstalls } from "../worker-host/resolve.js";

/*
 * `files.*` through Core's one dispatcher, as a program on a plugin Orb and
 * function code call them (wiki/plugin-files-design.md, "Where it works"),
 * on the real migrations, install service, bindings, and store. Ways they
 * could fail:
 *
 * 1. A program's file is larger than one dxd frame carries, so the call
 *    breaks the frame instead of being refused `too_large`.
 * 2. A program's `putMany` whose entries fit one by one but not together
 *    breaks the frame, or stores some of them.
 * 3. Base64 bytes are stored or read back changed.
 * 4. Plugin code puts under `upload/`, which belongs to people's uploads,
 *    or reaches another scope than the install's own.
 * 5. Function code on OpenOrange is let stream past what one call's bridge
 *    message carries.
 * 6. An operator's guard does not refuse at its number, or its refusal does
 *    not name the setting to raise.
 */

const template = migratedTemplate();
afterEach(() => template.close());
afterAll(() => template.remove());

const ACME: PluginTarget = { scope: "workspace", id: "org_acme" } as never;
const KIB = 1_024;

const setup = async (bindingsExtra: Record<string, string> = {}) => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  const plugins = pluginService(db, r2.bucket);
  await plugins.install(
    ACME,
    await buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "acme.logwatch",
          version: "1.0.0",
          extensions: {
            "dev.dxcode": {
              apiVersion: 1,
              entry: "dev.dxcode/index.js",
              permissions: { files: true },
            },
          },
        }),
      },
      { name: "dev.dxcode/index.js", content: "export default () => {};\n" },
    ]),
    "usr_ada",
  );
  const [install] = await listOwnerCodePluginInstalls(db, "usr_ada");
  if (install === undefined) throw new Error("not installed");
  const call = (runtime: "program" | "worker", name: string, input: unknown) =>
    dispatchPluginOperation(
      {
        runtime,
        install,
        grants: programGrants(install),
        input: "checked",
        db,
        bindings: { DX_STORAGE: r2.bucket, ...bindingsExtra } as never,
        threads: undefined as never,
        actor: { ownerUserId: "usr_ada" },
      },
      name,
      input,
    );
  return { r2, install, call };
};

const base64Of = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const randomOf = (size: number) => {
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += 65_536)
    crypto.getRandomValues(bytes.subarray(at, at + 65_536));
  return bytes;
};

describe("a program's small-file form", () => {
  it("stores and reads 400 KiB as base64, unchanged (3)", async () => {
    const { call } = await setup();
    const bytes = randomOf(400 * KIB);
    const put = await call("program", "files.put", {
      key: "export:1",
      name: "export.bin",
      mediaType: "application/octet-stream",
      contentBase64: base64Of(bytes),
    });
    expect(put).toMatchObject({ value: { repeated: false } });
    const got = await call("program", "files.get", { key: "export:1" });
    expect(
      "value" in got && (got.value as { contentBase64: string }).contentBase64,
    ).toBe(base64Of(bytes));
  });

  it("refuses 600 KiB too_large, naming files.put.inlineBytes (1)", async () => {
    const { r2, install, call } = await setup();
    const answer = await call("program", "files.put", {
      key: "big",
      name: "big.bin",
      mediaType: "application/octet-stream",
      contentBase64: base64Of(randomOf(600 * KIB)),
    });
    expect(answer).toMatchObject({ refused: "too_large" });
    expect("message" in answer && answer.message).toContain(
      "files.put.inlineBytes",
    );
    expect(r2.keys(`plugin-files/${install.pluginId}/`)).toEqual([]);
  });

  it("refuses a putMany of two 400 KiB entries as one call, storing none (2)", async () => {
    const { r2, install, call } = await setup();
    const entry = (key: string) => ({
      key,
      name: `${key}.bin`,
      mediaType: "application/octet-stream",
      contentBase64: base64Of(randomOf(400 * KIB)),
    });
    const answer = await call("program", "files.putMany", {
      files: [entry("a"), entry("b")],
    });
    expect(answer).toMatchObject({ refused: "too_large" });
    expect("message" in answer && answer.message).toContain(
      "files.put.inlineBytes",
    );
    expect(r2.keys(`plugin-files/${install.pluginId}/`)).toEqual([]);
  });
});

describe("what plugin code may reach", () => {
  it("refuses keys under upload/, a Thread's scope, and a person's from a program (4)", async () => {
    const { call } = await setup();
    const file = {
      name: "x.txt",
      mediaType: "text/plain",
      contentBase64: base64Of(new TextEncoder().encode("x")),
    };
    expect(
      await call("program", "files.put", { ...file, key: "upload/x" }),
    ).toMatchObject({ refused: "bad_input" });
    // A program's call is no person's own ask, so it reaches no one's area.
    expect(
      await call("program", "files.put", {
        ...file,
        key: "x",
        scope: "person",
      }),
    ).toMatchObject({ refused: "wrong_context" });
    expect(
      await call("program", "files.put", {
        ...file,
        key: "x",
        scope: "thread",
      }),
    ).toMatchObject({ refused: "bad_input" });
    expect(
      await call("program", "files.put", {
        ...file,
        key: "x",
        mediaType: "text/plain; charset=utf-8",
      }),
    ).toMatchObject({ refused: "bad_input" });
  });

  it("refuses a stream past files.put.loaderBytes from function code on OpenOrange (5)", async () => {
    const { call } = await setup({ DX_PLATFORM: "openorange" });
    const answer = await call("worker", "files.put", {
      key: "big",
      name: "big.bin",
      mediaType: "application/octet-stream",
      content: new Blob([new Uint8Array(6_291_457)]).stream(),
      bytes: 6_291_457,
      sha256: "0".repeat(64),
    });
    expect(answer).toMatchObject({ refused: "too_large" });
    expect("message" in answer && answer.message).toContain(
      "files.put.loaderBytes",
    );
  });
});

describe("the operator's guards", () => {
  it("refuses at each guard set in DX_PLUGIN_GUARDS, naming it (6)", async () => {
    const { r2, install, call } = await setup({
      DX_PLUGIN_GUARDS:
        '{"files.fileBytes": 1000, "files.installBytes": 2500, "files.perInstall": 3}',
    });
    const put = (key: string, size: number) =>
      call("program", "files.put", {
        key,
        name: `${key}.bin`,
        mediaType: "application/octet-stream",
        contentBase64: base64Of(randomOf(size)),
      });
    const over = await put("big", 1_001);
    expect(over).toMatchObject({ refused: "too_large" });
    expect("message" in over && over.message).toContain("files.fileBytes");
    expect(await put("a", 1_000)).toMatchObject({ value: { repeated: false } });
    expect(await put("b", 1_000)).toMatchObject({ value: { repeated: false } });
    const bytes = await put("c", 501);
    expect(bytes).toMatchObject({ refused: "limit_reached" });
    expect("message" in bytes && bytes.message).toContain("files.installBytes");
    expect(await put("c", 1)).toMatchObject({ value: { repeated: false } });
    const count = await put("d", 1);
    expect(count).toMatchObject({ refused: "limit_reached" });
    expect("message" in count && count.message).toContain("files.perInstall");
    expect(r2.keys(`plugin-files/${install.pluginId}/`)).toHaveLength(3);
  });
});
