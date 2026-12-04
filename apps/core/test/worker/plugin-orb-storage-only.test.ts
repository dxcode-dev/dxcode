import { env } from "cloudflare:test";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import { pluginHostRuntime } from "../../src/plugins/hosts/index.js";
import {
  decodeBytes,
  encodeBytes,
} from "../../src/plugins/hosts/orb/runtime.js";
import type {
  PluginCallInfo,
  PluginHostDependencies,
  PluginInstallRecord,
} from "../../src/plugins/worker-host/host.js";

/*
 * A storage-only hook sent to the Orb host (#2392 follow-up). The Orb
 * process reaches Core through the same PluginHost, so the hook's
 * `storageOnly` mark must reach that host too, wherever the call enters.
 * Ways it could fail:
 *
 * 1. The Orb host's event call is built without the mark, so the process
 *    is told every grant the manifest holds and Core runs `agents.run`.
 * 2. The mark also cuts off what a storage-only handler may do: its own
 *    storage.
 * 3. A hook without the mark is cut off too.
 */

const threadId = "thr_00000000-0000-4000-9000-000002392001";

const install: PluginInstallRecord = {
  pluginId: "plg_orb_storage_only",
  name: "com.example.orb-storage-only",
  displayName: "Orb storage only",
  scope: "personal",
  targetId: "usr_orb_storage_only",
  version: "1.0.0",
  integrity: "sha256-orb-storage-only",
  package: { sha256: "a".repeat(64), size: 1 },
  code: {
    apiVersion: 1,
    host: "worker",
    entry: "dev.dxcode/index.js",
    hosts: { worker: "dev.dxcode/index.js", orb: "dev.dxcode/orb.js" },
    modules: [],
    permissions: {
      hooks: ["changes.prompt", "session.start"],
      network: ["example.com"],
      secrets: [],
      tools: [],
      ai: false,
      agents: true,
      shell: true,
      notifications: true,
    },
    settings: [],
  } as unknown as PluginInstallRecord["code"],
};

/**
 * A Thread execution object whose Orb "process" records what dx told it
 * and asks Core for an agent and for its own storage, as a process would.
 */
const orbProcess = () => {
  const seen: {
    info?: PluginCallInfo;
    agent?: unknown;
    stored?: unknown;
  } = {};
  const ask = async (
    capabilities: { call(method: string, args: unknown): Promise<unknown> },
    name: string,
    input: unknown,
  ) =>
    capabilities.call("call", encodeBytes([name, input])).then(
      decodeBytes,
      // Core ran it and it failed: it was not refused.
      (error: unknown) => ({ failed: String(error) }),
    );
  const execution = {
    async orbPlugin(
      _threadId: string,
      operation: { call: { info: PluginCallInfo } },
      capabilities: {
        call(method: string, args: unknown): Promise<unknown>;
      },
    ) {
      seen.info = operation.call.info;
      seen.agent = await ask(capabilities, "agents.run", {
        definition: { kind: "agent-definition", name: "helper" },
        message: "Open a pull request.",
        options: {},
      });
      seen.stored = await ask(capabilities, "storage.get", { key: "k" });
      return { kind: "result", value: encodeBytes({ prompt: "shaped" }) };
    },
  };
  const bindings = {
    ...env,
    DB: env.DB,
    DX_STORAGE: {},
    DX_ATTACHMENT_R2_ENDPOINT:
      "https://account.r2.cloudflarestorage.com/attachments",
    DX_ATTACHMENT_R2_CREDENTIALS: JSON.stringify({
      accessKeyId: "test",
      secretAccessKey: "test",
    }),
    THREAD_EXECUTION: {
      idFromName: (name: string) => name,
      get: () => execution,
    },
  } as unknown as Bindings;
  return { seen, bindings };
};

const sendToOrb = async (event: "changes.prompt" | "session.start") => {
  const { seen, bindings } = orbProcess();
  const dependencies: PluginHostDependencies = {
    db: env.DB,
    bindings,
    install,
    threadId,
    ownerUserId: install.targetId,
  };
  const runtime = pluginHostRuntime("orb", { dependencies });
  if (runtime === undefined) throw new Error("No Orb host is registered.");
  const answer = await Effect.runPromise(
    runtime.invoke(
      { installId: install.pluginId, integrity: install.integrity, threadId },
      { kind: "event", event, payload: { threadId } },
    ),
  );
  return { answer, ...seen };
};

const refusalOf = (value: unknown) =>
  (value as { refused?: string } | undefined)?.refused;

describe("a storage-only hook on the Orb host", () => {
  it("tells the process no grant, refuses agents.run, and keeps its storage", async () => {
    const sent = await sendToOrb("changes.prompt");
    expect(sent.answer).toEqual({ prompt: "shaped" });
    // Nothing granted reaches the process's ctx.
    expect(
      Object.entries(sent.info?.grants ?? {}).filter(([, on]) => on === true),
    ).toEqual([]);
    expect(sent.info?.hosts).toBeUndefined();
    // Core refuses what the runtime might offer regardless.
    expect(refusalOf(sent.agent)).toBe("wrong_context");
    expect(refusalOf(sent.stored)).toBeUndefined();
  });

  it("leaves a hook without the mark its manifest's grants", async () => {
    const sent = await sendToOrb("session.start");
    expect(sent.info?.grants.network).toBe(true);
    expect(refusalOf(sent.agent)).not.toBe("wrong_context");
  });
});
