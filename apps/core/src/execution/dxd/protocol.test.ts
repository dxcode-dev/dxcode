import {
  THREAD_FILES_MAX_EDITABLE_BYTES,
  THREAD_FILES_MAX_TREE_PAGE_SIZE,
  THREAD_SANDBOX_FILE_MAX_CHUNK_BYTES,
} from "@dx/api";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  DxdClientTerminalControl,
  DxdCoreTerminalControl,
  DxdEnvironmentActivateOperation,
  DxdFilesListOperation,
  DxdFilesListResult,
  DxdFilesReadResult,
  DxdFilesSaveOperation,
  DxdU64,
  decodeDxdSandboxChunkFrame,
  decodeDxdTerminalFrame,
  dxdGitHostsField,
  encodeDxdTerminalFrame,
  environmentActivationDigest,
  isDxdSandboxChunkFrame,
  TerminalGeneration,
} from "./protocol.js";

const version = `sha256:${"a".repeat(64)}`;

describe("dxd Files protocol", () => {
  it("bounds paths and decoded pagination state", () => {
    expect(() =>
      Schema.decodeUnknownSync(DxdFilesListOperation)({
        operation: "files.list",
        path: "a".repeat(1_024),
        cursor: { version, index: 10_000 },
      }),
    ).not.toThrow();
    for (const operation of [
      { operation: "files.list", path: "a".repeat(1_025) },
      {
        operation: "files.list",
        path: null,
        cursor: { version, index: 10_001 },
      },
    ])
      expect(() =>
        Schema.decodeUnknownSync(DxdFilesListOperation)(operation),
      ).toThrow();
  });

  it("bounds list pages and complete read content", () => {
    const entries = Array.from(
      { length: THREAD_FILES_MAX_TREE_PAGE_SIZE },
      (_, index) => ({ name: `file-${index}`, kind: "file", sizeBytes: 0 }),
    );
    expect(() =>
      Schema.decodeUnknownSync(DxdFilesListResult)({
        kind: "tree",
        version,
        entries,
        nextIndex: 100,
      }),
    ).not.toThrow();
    expect(() =>
      Schema.decodeUnknownSync(DxdFilesListResult)({
        kind: "tree",
        version,
        entries: [...entries, { name: "overflow", kind: "file" }],
      }),
    ).toThrow();

    const content = "a".repeat(THREAD_FILES_MAX_EDITABLE_BYTES);
    expect(() =>
      Schema.decodeUnknownSync(DxdFilesReadResult)({
        kind: "editable",
        version,
        content,
        sizeBytes: THREAD_FILES_MAX_EDITABLE_BYTES,
      }),
    ).not.toThrow();
    for (const invalid of [`${content}a`, "contains\0nul"])
      expect(() =>
        Schema.decodeUnknownSync(DxdFilesReadResult)({
          kind: "editable",
          version,
          content: invalid,
          sizeBytes: invalid.length,
        }),
      ).toThrow();
  });

  it("bounds a typed save and carries only its resident Changes refresh", () => {
    const operation = {
      operation: "files.save",
      path: "src/main.ts",
      expectedVersion: version,
      content: "newest\n",
      refresh: {
        type: "changes-refresh",
        token: "opaque-refresh-token",
        source: { baseline: "b".repeat(40), defaultBranch: "main" },
        expectedFingerprint: "c".repeat(64),
      },
    };
    expect(
      Schema.decodeUnknownSync(DxdFilesSaveOperation)(operation, {
        onExcessProperty: "error",
      }),
    ).toEqual(operation);
    for (const invalid of [
      {
        ...operation,
        content: "a".repeat(THREAD_FILES_MAX_EDITABLE_BYTES + 1),
      },
      { ...operation, content: "contains\0nul" },
      { ...operation, providerId: "forbidden" },
      {
        ...operation,
        refresh: { ...operation.refresh, command: "git status" },
      },
    ])
      expect(() =>
        Schema.decodeUnknownSync(DxdFilesSaveOperation)(invalid, {
          onExcessProperty: "error",
        }),
      ).toThrow();
    expect(JSON.stringify(operation)).not.toMatch(
      /provider|sandbox|credential|history|daemonSecret|command/i,
    );
  });
});

describe("dxd Terminal protocol v1", () => {
  const resident = Schema.decodeUnknownSync(TerminalGeneration)(
    "AQAAAAAAAAAAAAAAAAAAAA",
  );
  const attachment = Schema.decodeUnknownSync(TerminalGeneration)(
    "AgAAAAAAAAAAAAAAAAAAAA",
  );
  const sequence = Schema.decodeUnknownSync(DxdU64)("42");
  const strict = { onExcessProperty: "error" } as const;

  it("strictly decodes the open, attach, resize, and detach controls", () => {
    const controls = [
      {
        terminalVersion: 1,
        type: "terminal.open",
        terminal: "default",
        mode: "open-if-absent",
        dimensions: { columns: 80, rows: 20 },
      },
      {
        terminalVersion: 1,
        type: "terminal.open",
        terminal: "default",
        mode: "restart-exited",
        expectedResidentGeneration: resident,
        dimensions: { columns: 80, rows: 20 },
      },
      {
        terminalVersion: 1,
        type: "terminal.attach",
        terminal: "default",
        residentGeneration: resident,
        attachmentGeneration: attachment,
        resizeOrdinal: "1",
        dimensions: { columns: 120, rows: 40 },
      },
      {
        terminalVersion: 1,
        type: "terminal.resize",
        terminal: "default",
        residentGeneration: resident,
        attachmentGeneration: attachment,
        resizeOrdinal: "2",
        dimensions: { columns: 132, rows: 43 },
      },
      {
        terminalVersion: 1,
        type: "terminal.detach",
        terminal: "default",
        residentGeneration: resident,
        attachmentGeneration: attachment,
        reason: "browser-detached",
      },
    ];
    for (const control of controls)
      expect(
        Schema.decodeUnknownSync(DxdCoreTerminalControl)(control, strict),
      ).toEqual(control);
  });

  it("rejects wrong versions, fields, bounds, and non-canonical identities", () => {
    for (const invalid of [
      {
        terminalVersion: 2,
        type: "terminal.open",
        terminal: "default",
        mode: "open-if-absent",
        dimensions: { columns: 80, rows: 20 },
      },
      {
        terminalVersion: 1,
        type: "terminal.open",
        terminal: "default",
        mode: "open-if-absent",
        expectedResidentGeneration: resident,
        dimensions: { columns: 80, rows: 20 },
      },
      {
        terminalVersion: 1,
        type: "terminal.open",
        terminal: "default",
        mode: "restart-exited",
        dimensions: { columns: 80, rows: 20 },
      },
      {
        terminalVersion: 1,
        type: "terminal.detach",
        terminal: "default",
        residentGeneration: resident,
        attachmentGeneration: attachment,
        reason: "browser-detached",
        providerId: "forbidden",
      },
    ])
      expect(() =>
        Schema.decodeUnknownSync(DxdCoreTerminalControl)(invalid, strict),
      ).toThrow();
    for (const invalid of [
      "AAAAAAAAAAAAAAAAAAAAAA",
      "AQAAAAAAAAAAAAAAAAAAA=",
      "AQAAAAAAAAAAAAAAAAAAA_",
      "AQAAAAAAAAAAAAAAAAAAAAA",
    ])
      expect(() =>
        Schema.decodeUnknownSync(TerminalGeneration)(invalid),
      ).toThrow();
  });

  it("strictly decodes resident output controls", () => {
    const replayStart = {
      terminalVersion: 1,
      type: "terminal.replay-start",
      residentGeneration: resident,
      attachmentGeneration: attachment,
      firstOutputSequence: "1",
      throughOutputSequence: "2",
      replayBytes: 12,
      truncated: false,
    };
    expect(
      Schema.decodeUnknownSync(DxdClientTerminalControl)(replayStart, strict),
    ).toEqual(replayStart);
    expect(() =>
      Schema.decodeUnknownSync(DxdClientTerminalControl)(
        { ...replayStart, replayBytes: 0 },
        strict,
      ),
    ).toThrow();
  });

  it("round-trips input, targeted replay, and live DXT1 frames", () => {
    for (const frame of [
      {
        kind: 1 as const,
        residentGeneration: resident,
        attachmentGeneration: attachment,
        sequence,
        payload: Uint8Array.of(1, 2, 3),
      },
      {
        kind: 2 as const,
        residentGeneration: resident,
        attachmentGeneration: attachment,
        sequence,
        payload: Uint8Array.of(4, 5),
      },
      {
        kind: 3 as const,
        residentGeneration: resident,
        sequence,
        payload: Uint8Array.of(6),
      },
    ]) {
      const encoded = encodeDxdTerminalFrame(frame);
      expect(encoded.byteLength).toBe(50 + frame.payload.byteLength);
      expect(decodeDxdTerminalFrame(encoded)).toEqual(frame);
    }
  });

  it("rejects malformed DXT1 framing", () => {
    const valid = encodeDxdTerminalFrame({
      kind: 1,
      residentGeneration: resident,
      attachmentGeneration: attachment,
      sequence,
      payload: Uint8Array.of(1),
    });
    const mutations = [
      (bytes: Uint8Array) => {
        bytes[0] = 0;
      },
      (bytes: Uint8Array) => {
        bytes[5] = 1;
      },
      (bytes: Uint8Array) => {
        bytes.fill(0, 22, 38);
      },
      (bytes: Uint8Array) => {
        new DataView(bytes.buffer).setUint32(46, 2);
      },
    ];
    for (const mutate of mutations) {
      const invalid = valid.slice();
      mutate(invalid);
      expect(() => decodeDxdTerminalFrame(invalid)).toThrow();
    }
    expect(() => decodeDxdTerminalFrame(valid.subarray(0, 50))).toThrow();
  });
});

describe("dxd sandbox chunk frames", () => {
  const header = {
    generation: "gen_1",
    requestId: "request_12345678",
    version,
    sizeBytes: 10,
    offset: 4,
  };
  const frame = (
    value: unknown,
    payload: Uint8Array,
    headerLength?: number,
  ) => {
    const encoded = new TextEncoder().encode(JSON.stringify(value));
    const bytes = new Uint8Array(8 + encoded.byteLength + payload.byteLength);
    bytes.set([0x44, 0x58, 0x46, 0x31]);
    new DataView(bytes.buffer).setUint32(4, headerLength ?? encoded.byteLength);
    bytes.set(encoded, 8);
    bytes.set(payload, 8 + encoded.byteLength);
    return bytes;
  };

  it("decodes raw bytes as a view without copying or base64", () => {
    const source = frame(header, new Uint8Array([1, 2, 255]));
    const decoded = decodeDxdSandboxChunkFrame(source);
    expect(decoded.header).toEqual(header);
    expect([...decoded.bytes]).toEqual([1, 2, 255]);
    expect(decoded.bytes.buffer).toBe(source.buffer);
  });

  it("distinguishes DXF1 chunks from DXT1 terminal frames", () => {
    expect(isDxdSandboxChunkFrame(frame(header, new Uint8Array()))).toBe(true);
    expect(
      isDxdSandboxChunkFrame(
        new Uint8Array([0x44, 0x58, 0x54, 0x31, 0, 0, 0, 0]),
      ),
    ).toBe(false);
  });

  it.each([
    ["past the end of the file", frame(header, new Uint8Array(7))],
    ["an oversized header length", frame(header, new Uint8Array(1), 1_000_000)],
    [
      "an extra header field",
      frame({ ...header, extra: 1 }, new Uint8Array(1)),
    ],
    [
      "a malformed version",
      frame({ ...header, version: "v1" }, new Uint8Array(1)),
    ],
    [
      "more than one chunk of bytes",
      frame(
        {
          ...header,
          offset: 0,
          sizeBytes: THREAD_SANDBOX_FILE_MAX_CHUNK_BYTES + 1,
        },
        new Uint8Array(THREAD_SANDBOX_FILE_MAX_CHUNK_BYTES + 1),
      ),
    ],
  ])("rejects a frame with %s", (_name, bytes) =>
    expect(() => decodeDxdSandboxChunkFrame(bytes)).toThrow(),
  );
});

describe("dxd environment Git hosts", () => {
  const git = {
    authorName: "Ada",
    authorEmail: "ada@example.com",
    threadUrl:
      "https://dx.example/threads/thr_0123abcd-4567-4abc-8def-0123456789ab",
    signingEnabled: false,
  };
  const github = {
    host: "github.com",
    sshToHttps: true,
    runnerCredentialFallback: true,
  };
  const bitbucket = {
    host: "bitbucket.org",
    sshToHttps: true,
    runnerCredentialFallback: false,
  };
  const operation = (extra: Record<string, unknown>) => ({
    operation: "environment.activate",
    generation: 1,
    entries: [{ name: "A", valueBase64Url: "MQ" }],
    git: { ...git, ...extra },
  });

  // dxd's `digest_matches_cores_with_and_without_git_hosts` pins the same
  // values, so the two sides cannot drift apart.
  it("digests as dxd does, with and without hosts", async () => {
    const digest = (extra: Record<string, unknown>) =>
      environmentActivationDigest(
        Schema.decodeUnknownSync(DxdEnvironmentActivateOperation)(
          operation(extra),
        ),
      );
    await expect(digest({})).resolves.toBe(
      "658d13dd2a3176ccac569289884f672be757dc2108e83fdfd44f8af0006821a2",
    );
    await expect(
      digest({ bitbucketGateway: { origin: "https://dx.example" } }),
    ).resolves.toBe(
      "3f7084387941aad183916ce2b00a2f040412be66eb035495f7edf1249c8b5c0a",
    );
    await expect(digest({ hosts: [github, bitbucket] })).resolves.toBe(
      "9a6fa88fe6d26d22d2da31f3ff36dee5c90cf371c84110ffe9e22cfc1daf88e2",
    );
    await expect(
      digest({ hosts: [], coAuthor: "dxcodeagent <agent@dxcode.dev>" }),
    ).resolves.toBe(
      "67bb56d044249efa697ebf2b7118c49c783f2c097265865f1e606abc7658c820",
    );
  });

  it("gives a daemon before the Git hosts release only what it accepts", () => {
    for (const release of ["0.15.0", "0.16.0-rc.1", undefined]) {
      expect(dxdGitHostsField([github], release, "https://dx.example")).toEqual(
        {},
      );
      expect(
        dxdGitHostsField([github, bitbucket], release, "https://dx.example"),
      ).toEqual({ bitbucketGateway: { origin: "https://dx.example" } });
      // As before, a local Core on HTTP sends no gateway.
      expect(
        dxdGitHostsField([github, bitbucket], release, "http://localhost:8787"),
      ).toEqual({});
      expect(
        dxdGitHostsField(
          [github, { ...bitbucket, sshToHttps: false }],
          release,
          "https://dx.example",
        ),
      ).toEqual({});
    }
    for (const release of ["0.16.0", "0.16.3", "1.0.0"]) {
      const hosts = [github, { ...bitbucket, host: "gitlab.example.com" }];
      expect(dxdGitHostsField(hosts, release, "https://dx.example")).toEqual({
        hosts,
      });
    }
  });

  it("rejects hosts dxd would reject", () => {
    const decode = (extra: Record<string, unknown>) =>
      Schema.decodeUnknownSync(DxdEnvironmentActivateOperation)(
        operation(extra),
      );
    expect(() => decode({ hosts: [github, bitbucket] })).not.toThrow();
    expect(() =>
      decode({
        hosts: Array.from({ length: 16 }, (_, index) => ({
          ...bitbucket,
          host: `h${index}.example`,
        })),
      }),
    ).not.toThrow();
    for (const host of [
      "",
      "GitHub.com",
      "github.com\n[core]",
      'github.com"',
      "git hub.com",
      "github.com:22",
      "user@github.com",
      ".github.com",
      "github.com-",
      "a".repeat(254),
    ])
      expect(() => decode({ hosts: [{ ...github, host }] }), host).toThrow();
    expect(() => decode({ hosts: [github, github] })).toThrow();
    expect(() =>
      decode({
        hosts: Array.from({ length: 17 }, (_, index) => ({
          ...bitbucket,
          host: `h${index}.example`,
        })),
      }),
    ).toThrow();
    expect(() =>
      decode({
        hosts: [github],
        bitbucketGateway: { origin: "https://dx.example" },
      }),
    ).toThrow();
  });
});
