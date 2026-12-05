import { ThreadMcpConnectionDataSchema, threadAgentName } from "@dx/api";
import {
  CLAUDE_CODE_PROVIDER_ID,
  MAX_MCP_SERVERS_PER_THREAD,
  MAX_MCP_TIMEOUT_MS,
  MAX_MCP_TOOLS_PER_SERVER,
} from "@dx/domain";
import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { toJsonSchema } from "@valibot/to-json-schema";
import { Option, Schema } from "effect";
import * as v from "valibot";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  useInitialData: vi.fn(),
  useAgentFinish: vi.fn(),
  useAgentStart: vi.fn(),
  usePersistentState: vi.fn((_name: string, value: unknown) => [
    value,
    vi.fn(),
  ]),
  // Outside a delivery, as in tooling: no requester.
  useDelivery: vi.fn((): unknown => {
    throw new Error("No delivery.");
  }),
  useDeliveredChat: vi.fn((): readonly string[] => []),
  useMcpConnection: vi.fn(),
  useModel: vi.fn(),
  useResponseStart: vi.fn(),
  usePromptData: vi.fn(() => undefined),
  useSandbox: vi.fn(),
  useTool: vi.fn(),
  useSkill: vi.fn(),
  defineTool: vi.fn((tool: unknown) => tool),
  defineSkill: vi.fn((skill: unknown) => skill),
  InputTooLargeError: class InputTooLargeError extends Error {},
}));
const pluginHost = vi.hoisted(() => ({
  agentPluginHostContext: vi.fn(() => {
    throw new Error("Host context is read only when a tool runs.");
  }),
  agentThreadToolsContext: vi.fn(() => {
    throw new Error("Host context is read only when a tool runs.");
  }),
  resolveAgentPluginTools: vi.fn(),
  resolveAgentBugReportReader: vi.fn(async () => false),
  resolveAgentMailbox: vi.fn(async () => undefined),
  resolveAgentWorkspaceInstructions: vi.fn(async () => ""),
  resolveAgentAdditionalRepositories: vi.fn(async () => []),
  resolveAgentRunner: vi.fn(async () => undefined),
  resolveAgentSpace: vi.fn(async () => undefined),
  resolveAgentStartingSpace: vi.fn(async () => undefined),
  resolveAgentCodePlugins: vi.fn(async () => undefined),
  resolveAgentRepositoryPlugins: vi.fn(async () => undefined),
  resolveAgentOrbThreadState: vi.fn(async () => ({ kind: "thread" })),
}));

const mcp = vi.hoisted(() => ({
  authorizeMcpCall: vi.fn(),
}));
const skills = vi.hoisted(() => ({
  readThreadSkillResources: vi.fn(
    async (
      _thread: string,
      _skill: string,
    ): Promise<
      | {
          readonly instructions: string;
          readonly files: ReadonlyMap<string, string>;
        }
      | undefined
    > => undefined,
  ),
}));
const threadTools = vi.hoisted(() => ({
  createThreadTools: vi.fn((): unknown[] => []),
}));
const automationTools = vi.hoisted(() => ({
  createAutomationTools: vi.fn((): unknown[] => []),
}));
const storageTools = vi.hoisted(() => ({
  createThreadStorageTools: vi.fn((): unknown[] => []),
}));
const bugReportTools = vi.hoisted(() => ({
  createBugReportTools: vi.fn((): unknown[] => []),
}));
const artifactTools = vi.hoisted(() => ({
  ARTIFACTS_EDITED_SIGNAL: "artifacts_edited",
  artifactsEditedByPeopleNote: vi.fn(async () => undefined),
  createArtifactTools: vi.fn((): unknown[] => []),
}));
const manageDxTool = vi.hoisted(() => ({
  createManageDxTool: vi.fn((): unknown => ({
    name: "manage_dx",
    run: () => "",
  })),
}));
const runtime = vi.hoisted(() => ({
  capabilities: "workspace" as "model-only" | "workspace",
  execution: { createSandbox: vi.fn() },
  selectModel: vi.fn(),
  resolvePromptData: vi.fn(),
}));

vi.mock("@flue/runtime", () => hooks);
vi.mock("../runtime/agent-composition.js", () => ({
  agentRuntimeComposition: {
    get capabilities() {
      return runtime.capabilities;
    },
    execution: runtime.execution,
    model: {
      select: runtime.selectModel,
      resolvePromptData: runtime.resolvePromptData,
    },
  },
}));
vi.mock("../settings/mcp-servers/execution.js", () => mcp);
vi.mock("../settings/skills/execution.js", () => skills);
vi.mock("../plugins/agent-context.js", () => pluginHost);
// Plugin code runs in Dynamic Workers; test/worker/plugin-worker-host.test.ts
// covers it in workerd.
vi.mock("../plugins/worker-host/worker.js", () => ({
  callPluginTool: vi.fn(),
  dispatchPluginEvent: vi.fn(),
  logPluginFailure: vi.fn(),
}));
vi.mock("../threads/agent-tools.js", () => threadTools);
vi.mock("../automations/agent-tools.js", () => automationTools);
vi.mock("../thread-storage/agent-tools.js", () => storageTools);
vi.mock("../settings/manage-dx/tool.js", () => manageDxTool);
vi.mock("../thread-artifacts/agent-tools.js", () => artifactTools);
vi.mock("../bug-reports/agent-tools.js", () => bugReportTools);
vi.mock("../portals/prompt.js", () => ({ threadPortalPrompt: () => "" }));
vi.mock("../plugins/code/providers/wasm.js", () => ({ getCodeWasm: vi.fn() }));
// A Space on Claude Code runs on its executor; this deployment has one.
vi.mock("../executor/sandbox.js", async (importActual) => ({
  ...(await importActual<typeof import("../executor/sandbox.js")>()),
  executorAvailable: () => true,
  executorSandbox: () => ({}),
}));

import { claudeCodeExecutor } from "../executor/sandbox.js";
import { BUILT_IN_SKILL_NAMES } from "./built-in-skill-names.js";
import { DxAgent } from "./dx-agent.js";
import { DxAgentInitialDataSchema } from "./dx-agent-initial-data.js";
import { dxAgentPrompt } from "./dx-agent-prompt.js";

describe("DxAgent", () => {
  beforeEach(() => {
    runtime.capabilities = "workspace";
    hooks.useSkill.mockReset();
    hooks.useInitialData.mockReset();
    hooks.useMcpConnection.mockReset();
    hooks.useAgentFinish.mockReset();
    hooks.useAgentStart.mockReset();
    hooks.useModel.mockClear();
    hooks.useResponseStart.mockReset();
    hooks.useSandbox.mockClear();
    hooks.useTool.mockReset();
    skills.readThreadSkillResources.mockClear();
    runtime.execution.createSandbox.mockReset().mockResolvedValue({});
    runtime.selectModel.mockReset().mockImplementation(() => ({
      model: "cloudflare/@cf/zai-org/glm-4.7-flash",
      options: undefined,
    }));
  });

  it("always mounts code_exec and adds tool_search only with a reviewed MCP module", () => {
    const connection = {
      id: "mcp_test",
      name: "dx_mcp_test",
      displayName: "Linear",
      endpoint: "https://example.com/mcp",
      authenticated: false,
      timeoutMs: 10_000,
      tools: ["list_issues"],
    };
    for (const [active, connections, expected] of [
      [true, [connection], ["code_exec", "tool_search"]],
      [false, [connection], []],
      [true, [], ["code_exec"]],
      [true, [{ ...connection, tools: [] }], ["code_exec"]],
    ] as const) {
      hooks.useTool.mockClear();
      hooks.usePromptData.mockReturnValueOnce({
        plugins: {
          submissionId: "sub_code",
          tools: active
            ? [
                {
                  kind: "first-party",
                  pluginId: "code",
                  capabilities: ["code.execute"],
                },
              ]
            : [],
          mcpConnections: connections,
        },
      } as never);
      DxAgent({ id: "thr_code" });
      expect(
        hooks.useTool.mock.calls
          .map(([tool]) => (tool as { name: string }).name)
          // manage_dx is built in, mounted in every workspace Thread.
          .filter((name) => name !== "manage_dx"),
      ).toEqual(expected);
    }
  });

  it("mounts first-party Search tools from the submission's resolved tool set", () => {
    const toolNames = () =>
      hooks.useTool.mock.calls
        .map(([tool]) => (tool as { name: string }).name)
        // manage_dx is built in, mounted in every workspace Thread.
        .filter((name) => name !== "manage_dx");
    const submission = (tools: unknown) => ({
      plugins: { submissionId: "sub_1", tools },
    });

    hooks.usePromptData.mockReturnValueOnce(
      submission([
        {
          kind: "first-party",
          pluginId: "search",
          capabilities: ["web.search", "web.read"],
        },
      ]) as never,
    );
    const prompt = DxAgent({ id: "thr_search_enabled" });
    expect(toolNames()).toEqual(["web_search", "read_web_page"]);
    expect(pluginHost.agentPluginHostContext).not.toHaveBeenCalled();
    expect(prompt).toBe(dxAgentPrompt);

    hooks.useTool.mockReset();
    hooks.usePromptData.mockReturnValueOnce(
      submission([
        { kind: "first-party", pluginId: "search", capabilities: ["web.read"] },
      ]) as never,
    );
    DxAgent({ id: "thr_search_read_only" });
    expect(toolNames()).toEqual(["read_web_page"]);

    // Search disabled or unresolvable for this submission: no web tools and
    // no mention of them in the prompt.
    hooks.useTool.mockReset();
    hooks.usePromptData.mockReturnValueOnce(submission([]) as never);
    const disabledPrompt = DxAgent({ id: "thr_search_disabled" });
    expect(toolNames()).toEqual([]);
    expect(disabledPrompt).not.toMatch(/web_search|read_web_page|web search/i);
  });

  it("mounts only dx-workspace through Flue; the other skills are discovered on disk", () => {
    const prompt = DxAgent({ id: "thr_workspace" });
    expect(
      hooks.useSkill.mock.calls.map(
        ([skill]) => (skill as { name: string }).name,
      ),
    ).toEqual(["dx-workspace"]);
    expect(prompt).toContain("activate the dx-workspace skill");

    hooks.useSkill.mockReset();
    runtime.capabilities = "model-only";
    DxAgent({ id: "thr_model_preview" });
    expect(hooks.useSkill).not.toHaveBeenCalled();
  });

  it("mounts the built-in Thread tools in every workspace Thread, with no plugin enabled", () => {
    threadTools.createThreadTools.mockReturnValueOnce([
      { name: "create_thread", run: vi.fn() },
      { name: "send_thread_message", run: vi.fn() },
    ]);
    automationTools.createAutomationTools.mockReturnValueOnce([
      { name: "set_schedule", run: vi.fn() },
    ]);
    storageTools.createThreadStorageTools.mockReturnValueOnce([
      { name: "download_thread_file", run: vi.fn() },
    ]);
    artifactTools.createArtifactTools.mockReturnValueOnce([
      { name: "artifact", run: vi.fn() },
    ]);
    // Artifacts is a bundled plugin, on unless the workspace turned it off.
    hooks.usePromptData.mockReturnValueOnce({
      plugins: {
        submissionId: "sub_1",
        tools: [{ kind: "bundled", pluginId: "artifacts" }],
      },
    } as never);
    const prompt = DxAgent({ id: "thr_existing" });
    expect(artifactTools.createArtifactTools).toHaveBeenCalledWith(
      "thr_existing",
      pluginHost.agentThreadToolsContext,
      "sub_1",
    );
    expect(storageTools.createThreadStorageTools).toHaveBeenCalledWith(
      "thr_existing",
      pluginHost.agentThreadToolsContext,
    );
    // No delivered message names a person here: the list holds no one.
    expect(threadTools.createThreadTools).toHaveBeenCalledWith(
      "thr_existing",
      pluginHost.agentThreadToolsContext,
      "sub_1",
      false,
      expect.anything(),
    );
    expect([
      ...((
        threadTools.createThreadTools.mock.calls.at(-1) as unknown[]
      )[4] as ReadonlyArray<unknown>),
    ]).toEqual([undefined]);
    expect(automationTools.createAutomationTools).toHaveBeenCalledWith(
      "thr_existing",
      pluginHost.agentThreadToolsContext,
      "sub_1",
      expect.anything(),
    );
    expect([
      ...((
        automationTools.createAutomationTools.mock.calls.at(-1) as unknown[]
      )[3] as ReadonlyArray<unknown>),
    ]).toEqual([undefined]);
    expect(
      hooks.useTool.mock.calls.map(([tool]) => (tool as { name: string }).name),
    ).toEqual([
      "create_thread",
      "send_thread_message",
      "download_thread_file",
      "artifact",
      "set_schedule",
      "manage_dx",
    ]);
    // Only a report reader's submission gets the bug report tools.
    expect(bugReportTools.createBugReportTools).not.toHaveBeenCalled();
    expect(pluginHost.agentThreadToolsContext).not.toHaveBeenCalled();
    expect(prompt).toMatch(/create_thread/);

    hooks.useTool.mockReset();
    threadTools.createThreadTools.mockClear();
    runtime.capabilities = "model-only";
    DxAgent({ id: "thr_model_preview" });
    expect(threadTools.createThreadTools).not.toHaveBeenCalled();
    expect(hooks.useTool).not.toHaveBeenCalled();
  });

  it("mounts the bug report tools only for a report reader's submission", () => {
    bugReportTools.createBugReportTools.mockReturnValueOnce([
      { name: "list_bug_reports", run: vi.fn() },
      { name: "read_bug_report", run: vi.fn() },
    ]);
    hooks.usePromptData.mockReturnValueOnce({
      plugins: { submissionId: "sub_1", tools: [] },
      bugReportReader: true,
    } as never);
    DxAgent({ id: "thr_reader" });
    const names = hooks.useTool.mock.calls.map(
      ([tool]) => (tool as { name: string }).name,
    );
    expect(names).toContain("list_bug_reports");
    expect(names).toContain("read_bug_report");
    expect(bugReportTools.createBugReportTools).toHaveBeenCalledWith(
      "thr_reader",
      pluginHost.agentThreadToolsContext,
    );
  });

  it("never mounts plugin tools in the model-only preview", () => {
    runtime.capabilities = "model-only";
    hooks.usePromptData.mockReturnValueOnce({
      plugins: {
        submissionId: "sub_1",
        tools: [
          {
            kind: "first-party",
            pluginId: "search",
            capabilities: ["web.search", "web.read"],
          },
        ],
      },
    } as never);
    DxAgent({ id: "thr_preview_search" });
    expect(hooks.useTool).not.toHaveBeenCalled();
  });

  it("resolves the plugin tool set once per prompt submission and fails visibly", async () => {
    runtime.resolvePromptData.mockResolvedValue({
      model: "cloudflare/@cf/zai-org/glm-4.7-flash",
      thinking: "medium",
    });
    pluginHost.resolveAgentPluginTools.mockResolvedValueOnce({
      submissionId: "sub_1",
      tools: [
        {
          kind: "first-party",
          pluginId: "search",
          capabilities: ["web.search"],
        },
      ],
    });
    const context = {
      instanceId: "thr_1",
      agentName: "dx-agent",
      scope: { kind: "prompt", submissionId: "sub_1" },
      signal: new AbortController().signal,
      recovery: false,
    } as never;
    await expect(
      DxAgent.resolvePromptData?.(undefined, context),
    ).resolves.toEqual({
      route: {
        model: "cloudflare/@cf/zai-org/glm-4.7-flash",
        thinking: "medium",
      },
      plugins: {
        submissionId: "sub_1",
        tools: [
          {
            kind: "first-party",
            pluginId: "search",
            capabilities: ["web.search"],
          },
        ],
      },
    });
    expect(pluginHost.resolveAgentPluginTools).toHaveBeenCalledWith(
      "thr_1",
      "sub_1",
    );

    pluginHost.resolveAgentPluginTools.mockRejectedValueOnce(
      new Error("D1 unavailable"),
    );
    await expect(
      DxAgent.resolvePromptData?.(undefined, context),
    ).rejects.toThrow("D1 unavailable");

    pluginHost.resolveAgentPluginTools.mockClear();
    runtime.capabilities = "model-only";
    runtime.resolvePromptData.mockResolvedValue(undefined);
    await expect(
      DxAgent.resolvePromptData?.(undefined, context),
    ).resolves.toBeUndefined();
    expect(pluginHost.resolveAgentPluginTools).not.toHaveBeenCalled();
  });

  describe("workspace activation in the attempt", () => {
    const context = (instanceId: string) =>
      ({
        instanceId,
        agentName: "dx-agent",
        scope: { kind: "prompt", submissionId: "sub_1" },
        signal: new AbortController().signal,
        recovery: false,
      }) as never;
    const deferred = <T>() => {
      let resolve: (value: T) => void = () => {};
      let reject: (error: unknown) => void = () => {};
      const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
      });
      return { promise, resolve, reject };
    };
    /** The factory the rendered agent hands Flue. */
    const renderedSandbox = (id: string) => {
      hooks.useInitialData.mockReturnValue(undefined);
      DxAgent({ id });
      return hooks.useSandbox.mock.calls.at(-1)?.[0] as {
        createSandbox: (request: { id: string }) => Promise<unknown>;
      };
    };

    beforeEach(() => {
      pluginHost.resolveAgentPluginTools.mockReset().mockResolvedValue({
        submissionId: "sub_1",
        tools: [],
      });
    });

    it("starts while the route resolves and hands Flue that same sandbox", async () => {
      const route = deferred<unknown>();
      runtime.resolvePromptData.mockReturnValueOnce(route.promise);
      const sandbox = { id: "started" };
      runtime.execution.createSandbox.mockResolvedValueOnce(sandbox);

      const resolving = DxAgent.resolvePromptData?.(
        undefined,
        context("thr_overlap"),
      );
      // It starts once the Thread's kind is read, while the route is still
      // resolving.
      await vi.waitFor(() =>
        expect(runtime.execution.createSandbox).toHaveBeenCalledExactlyOnceWith(
          {
            id: "thr_overlap",
          },
        ),
      );
      route.resolve({ model: "test/model", thinking: "medium" });
      await resolving;

      const factory = renderedSandbox("thr_overlap");
      // The started sandbox, with dx's skill directory for Flue's discovery.
      await expect(
        factory.createSandbox({ id: "thr_overlap" }),
      ).resolves.toEqual({
        ...sandbox,
        skillDirectories: ["/home/user/.agents/skills"],
      });
      expect(runtime.execution.createSandbox).toHaveBeenCalledOnce();
      // A later createSandbox in the same attempt activates on its own.
      await factory.createSandbox({ id: "thr_overlap" });
      expect(runtime.execution.createSandbox).toHaveBeenCalledTimes(2);
    });

    it("fails the run with the activation's own error", async () => {
      runtime.resolvePromptData.mockResolvedValueOnce({
        model: "test/model",
        thinking: "medium",
      });
      const failure = new Error("workspace unavailable");
      runtime.execution.createSandbox.mockRejectedValueOnce(failure);

      await expect(
        DxAgent.resolvePromptData?.(undefined, context("thr_failed")),
      ).resolves.toBeDefined();
      await expect(
        renderedSandbox("thr_failed").createSandbox({ id: "thr_failed" }),
      ).rejects.toBe(failure);
    });

    it("fails with the route error and leaves no started sandbox behind", async () => {
      runtime.resolvePromptData.mockRejectedValueOnce(
        new Error("Model routing unavailable: test"),
      );
      await expect(
        DxAgent.resolvePromptData?.(undefined, context("thr_route")),
      ).rejects.toThrow("Model routing unavailable: test");

      const fresh = { id: "fresh" };
      runtime.execution.createSandbox.mockResolvedValueOnce(fresh);
      await expect(
        renderedSandbox("thr_route").createSandbox({ id: "thr_route" }),
      ).resolves.toMatchObject(fresh);
      expect(runtime.execution.createSandbox).toHaveBeenCalledTimes(2);
    });

    it("starts nothing in the model-only preview", async () => {
      runtime.capabilities = "model-only";
      runtime.resolvePromptData.mockResolvedValueOnce(undefined);
      await DxAgent.resolvePromptData?.(undefined, context("thr_preview"));
      expect(runtime.execution.createSandbox).not.toHaveBeenCalled();
    });
  });

  it("hands manage_dx and the automation tools every author the response read, not only the newest (#3040)", () => {
    const owner = "usr_owner";
    const member = "usr_member";
    // The member's message woke the response; the owner's joined it.
    hooks.usePersistentState.mockImplementationOnce(
      (_name: string, _value: unknown) => [
        { submissionId: "sub_joined", people: [member] },
        vi.fn(),
      ],
    );
    hooks.useDelivery.mockReturnValueOnce({
      kind: "user",
      body: `<dx_message_author role="owner" user_id="${owner}" identifier="Alex" />\nthanks`,
    });
    hooks.usePromptData.mockReturnValueOnce({
      plugins: { submissionId: "sub_joined", tools: [] },
    } as never);
    manageDxTool.createManageDxTool.mockClear();
    automationTools.createAutomationTools.mockClear();

    DxAgent({ id: "thr_joined" });

    expect([
      ...((
        manageDxTool.createManageDxTool.mock.calls.at(-1) as unknown[]
      )[2] as ReadonlyArray<unknown>),
    ]).toEqual([member, owner]);
    expect([
      ...((
        automationTools.createAutomationTools.mock.calls.at(-1) as unknown[]
      )[3] as ReadonlyArray<unknown>),
    ]).toEqual([member, owner]);
  });

  it("pins the durable identity", () => {
    expect(DxAgent.agentName).toBe("dx-agent");
    // Clients derive keyed submission IDs from it.
    expect(DxAgent.agentName).toBe(threadAgentName);
  });

  it("registers only Workers AI in the local model preview", () => {
    runtime.capabilities = "model-only";

    const prompt = DxAgent({ id: "thr_model_preview" });

    expect(prompt).toContain("local UI preview");
    expect(hooks.useModel).toHaveBeenCalledOnce();
    expect(hooks.useResponseStart).toHaveBeenCalledOnce();
    expect(hooks.useSandbox).not.toHaveBeenCalled();
    expect(hooks.useTool).not.toHaveBeenCalled();
    expect(hooks.useMcpConnection).not.toHaveBeenCalled();
    expect(hooks.useAgentStart).not.toHaveBeenCalled();
    expect(hooks.useAgentFinish).not.toHaveBeenCalled();
  });

  it("rejects more than ten images before Flue admits a user message", () => {
    expect(() =>
      DxAgent.validateInput?.({
        kind: "user",
        body: "Review these images.",
        attachments: Array.from({ length: 11 }, () => ({
          type: "image",
          data: "aGVsbG8=",
          mimeType: "image/png",
        })),
      }),
    ).toThrow(hooks.InputTooLargeError);
    expect(() =>
      DxAgent.validateInput?.({
        kind: "user",
        body: "Review these images.",
        attachments: Array.from({ length: 10 }, () => ({
          type: "image",
          data: "aGVsbG8=",
          mimeType: "image/png",
        })),
      }),
    ).not.toThrow();
  });

  it("never mounts MCP servers directly; they are reachable only through Code", () => {
    hooks.usePromptData.mockReturnValueOnce({
      plugins: {
        submissionId: "sub_mcp",
        tools: [
          {
            kind: "first-party",
            pluginId: "code",
            capabilities: ["code.execute"],
          },
        ],
        mcpConnections: [
          {
            id: "mcp_00000000-0000-4000-8000-000000000036",
            name: "dx_mcp_00000000-0000-4000-8000-000000000036",
            endpoint: "https://mcp.example.com/mcp",
            timeoutMs: 10_000,
            authenticated: true,
            tools: ["read_status"],
          },
        ],
      },
    } as never);

    DxAgent({ id: "thr_00000000-0000-4000-8000-000000000036" });

    expect(hooks.useMcpConnection).not.toHaveBeenCalled();
    expect(mcp.authorizeMcpCall).not.toHaveBeenCalled();
  });

  it("writes dx's and the Thread's settings skills to ~/.agents/skills before Flue discovers skills", async () => {
    const instruction = "EXACTLY-ONCE-SKILL-INSTRUCTION";
    const settingsSkill = (name: string, index: number) => ({
      id: `skl_00000000-0000-4000-8000-00000000004${index}`,
      version: 3,
      name,
      scope: "workspace" as const,
      integrity: "a".repeat(64),
      description: `${name} guidance.`,
      resources:
        index === 4
          ? [
              {
                path: "resources/private.md",
                mediaType: "text/markdown",
                sizeBytes: 24,
                integrity: "b".repeat(64),
              },
              {
                path: "resources/../escape.md",
                mediaType: "text/markdown",
                sizeBytes: 24,
                integrity: "c".repeat(64),
              },
            ]
          : [],
    });
    hooks.useInitialData.mockReturnValue({
      personalInstructions: "",
      settingsRevision: 0,
      settingsVersion: 1,
      skills: [
        settingsSkill("review-guidelines", 4),
        // dx's built-in skill of this name wins.
        settingsSkill("reviewing-code", 5),
      ],
    });
    // Skill bodies come from storage when the sandbox opens, not with the turn.
    skills.readThreadSkillResources.mockImplementation(
      async (_thread: string, skillId: string) =>
        skillId.endsWith("44")
          ? {
              instructions: `${instruction} review-guidelines`,
              files: new Map([
                ["resources/private.md", "PRIVATE-RESOURCE-BODY"],
              ]),
            }
          : { instructions: `${instruction} reviewing-code`, files: new Map() },
    );
    const written = new Map<string, string>();
    runtime.execution.createSandbox.mockResolvedValue({
      cwd: "/home/user/workspace/repo",
      resolvePath: (path: string) => path,
      readFile: async () => {
        throw new Error("missing");
      },
      writeFile: async (path: string, content: string) => {
        written.set(path, content);
      },
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const threadId = "thr_00000000-0000-4000-8000-000000000044";

    const prompt = DxAgent({ id: threadId });

    // No settings skill is mounted, and no body reaches the prompt.
    expect(
      hooks.useSkill.mock.calls.map(
        ([skill]) => (skill as { name: string }).name,
      ),
    ).toEqual(["dx-workspace"]);
    expect(prompt).not.toContain(instruction);
    expect(skills.readThreadSkillResources).not.toHaveBeenCalled();

    const [factory] = hooks.useSandbox.mock.calls.at(-1) as [
      {
        createSandbox(request: { id: string }): Promise<{
          readonly skillDirectories?: readonly string[];
        }>;
      },
    ];
    const sandbox = await factory.createSandbox({ id: threadId });

    expect(sandbox.skillDirectories).toEqual(["/home/user/.agents/skills"]);
    const filesOf = (script: string) =>
      Object.fromEntries(
        [
          ...script.matchAll(
            /base64 -d > "\$stage\/(.+?)" <<'DX_FILE'\n([\s\S]*?)\nDX_FILE/g,
          ),
        ].map(([, path, encoded]) => [
          path,
          Buffer.from(encoded ?? "", "base64").toString("utf8"),
        ]),
      );
    const builtIn = filesOf(
      written.get("/home/user/.agents/skills/.dx-install.built-in.sh") ?? "",
    );
    expect(Object.keys(builtIn)).toContain("reviewing-code/SKILL.md");
    expect(
      filesOf(
        written.get("/home/user/.agents/skills/.dx-install.settings.sh") ?? "",
      ),
    ).toEqual({
      "review-guidelines/SKILL.md": `---\nname: "review-guidelines"\ndescription: "review-guidelines guidance."\n---\n\n${instruction} review-guidelines\n`,
      "review-guidelines/resources/private.md": "PRIVATE-RESOURCE-BODY",
    });
    expect(skills.readThreadSkillResources).toHaveBeenCalledExactlyOnceWith(
      threadId,
      "skl_00000000-0000-4000-8000-000000000044",
      3,
    );

    // Precedence over repository skills: execution/activation.ts hides a
    // repository skill named like dx's own, and Flue reads the repository's
    // skills before ~/.agents/skills.
  });

  // A Space's main Thread has no Orb, so it lacks only what needs one:
  // dx-workspace (how an Orb sleeps and serves) and the repository's
  // skills. Every other skill an ordinary Thread gets, it gets too, in dx
  // mode and in Claude Code mode alike.
  it("offers a Space's main Thread the same skills as an ordinary Thread, in dx and Claude Code mode", async () => {
    const settingsSkill = {
      id: "skl_00000000-0000-4000-8000-000000000051",
      version: 1,
      name: "team-style",
      scope: "workspace" as const,
      integrity: "d".repeat(64),
      description: "Team style.",
      instructions: "Write like the team.",
      resources: [],
    };
    hooks.useInitialData.mockReturnValue({
      personalInstructions: "",
      settingsRevision: 0,
      settingsVersion: 1,
      skills: [settingsSkill],
    });
    skills.readThreadSkillResources.mockResolvedValue({
      instructions: "Write like the team.",
      files: new Map(),
    });
    const space = {
      spaceName: "Parity",
      goal: null,
      project: null,
      threadUrl: "https://dx.example.com/threads/thr_space",
      origin: "https://dx.example.com",
      ownerName: "Rhea",
    };
    const claudeCode = {
      model: `${CLAUDE_CODE_PROVIDER_ID}/claude-opus-5-5`,
      thinking: "high",
    };
    const dxModel = {
      model: "cloudflare/@cf/zai-org/glm-4.7-flash",
      thinking: "medium",
    };

    // What the agent can load: the skills the dx agent mounts and the skill
    // directories written for it, or those written for Claude Code, which
    // reach Claude only while it keeps its Skill tool.
    const offered = async (
      threadId: string,
      promptData: Record<string, unknown>,
    ) => {
      hooks.useSkill.mockReset();
      hooks.useAgentStart.mockReset();
      hooks.usePromptData.mockReturnValueOnce(promptData as never);
      // Claude Code's view_media reads the deployment's origin at render.
      pluginHost.agentThreadToolsContext.mockReturnValueOnce({
        bindings: {},
      } as never);
      DxAgent({ id: threadId });
      const mounted = hooks.useSkill.mock.calls.map(
        ([skill]) => (skill as { name: string }).name,
      );
      const written = new Map<string, string>();
      const sandbox = {
        readFile: async () => {
          throw new Error("missing");
        },
        writeFile: async (path: string, content: string) => {
          written.set(path, content);
        },
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      };
      // A Thread with an Orb writes them when its sandbox opens; a Space's
      // Claude Code at agent start, on its executor.
      if (promptData.orbFree !== true) {
        runtime.execution.createSandbox.mockResolvedValueOnce({
          ...sandbox,
          cwd: "/home/user/workspace/repo",
          resolvePath: (path: string) => path,
          readdir: async () => [],
        });
        const [factory] = hooks.useSandbox.mock.calls.at(-1) as [
          { createSandbox(request: { id: string }): Promise<unknown> },
        ];
        await factory.createSandbox({ id: threadId });
      }
      for (const [start] of hooks.useAgentStart.mock.calls)
        await start({
          harness: { sandbox },
          log: { error: vi.fn() },
          append: vi.fn(),
        });
      const installed = [...written.values()].flatMap((script) =>
        [...script.matchAll(/"\$stage\/([^/"]+)\/SKILL\.md"/g)].map(
          ([, name]) => name,
        ),
      );
      const builtIns = claudeCodeExecutor(threadId)?.builtInTools;
      const skillTool = builtIns === undefined || builtIns.includes("Skill");
      return promptData.route === claudeCode
        ? skillTool
          ? [...new Set(installed)].sort()
          : []
        : [...new Set([...mounted, ...installed])].sort();
    };

    const thread = (route: unknown) => ({ route });
    const spaceThread = (route: unknown) => ({ route, orbFree: true, space });
    const table = {
      "thread, dx": await offered("thr_parity_thread_dx", thread(dxModel)),
      "Space, dx": await offered("thr_parity_space_dx", spaceThread(dxModel)),
      "thread, Claude Code": await offered(
        "thr_parity_thread_cc",
        thread(claudeCode),
      ),
      "Space, Claude Code": await offered(
        "thr_parity_space_cc",
        spaceThread(claudeCode),
      ),
    };
    const shared = [...BUILT_IN_SKILL_NAMES, "team-style"].sort();
    expect(table).toEqual({
      "thread, dx": ["dx-workspace", ...shared].sort(),
      "Space, dx": shared,
      // Claude Code carries dx-workspace in its prompt instead.
      "thread, Claude Code": shared,
      "Space, Claude Code": shared,
    });
  });

  describe("dx tools the agent sees by name", () => {
    // Two of the catalog's named GitHub tools, as automations builds them.
    const github = (name: string) => ({
      name,
      description: `Does ${name}. The rest of this long description, with every rule, is sent only when the agent is sent the tool in full.`,
      input: v.object({ repository: v.string() }),
      run: vi.fn(),
    });
    const code = {
      kind: "first-party",
      pluginId: "code",
      capabilities: ["code.execute"],
    };
    const dxModel = {
      model: "cloudflare/@cf/zai-org/glm-4.7-flash",
      thinking: "medium",
    };
    const space = {
      spaceName: "Named",
      goal: null,
      project: null,
      threadUrl: "https://dx.example.com/threads/thr_named_space",
      origin: "https://dx.example.com",
      ownerName: "Rhea",
    };
    const mcpConnection = {
      id: "mcp_named",
      name: "dx_mcp_named",
      displayName: "Linear",
      endpoint: "https://example.com/mcp",
      authenticated: false,
      timeoutMs: 10_000,
      tools: ["list_issues"],
    };
    /** The tools a render sends the model, by name. */
    const sent = (threadId: string, promptData: Record<string, unknown>) => {
      hooks.useTool.mockClear();
      hooks.usePromptData.mockReturnValueOnce(promptData as never);
      automationTools.createAutomationTools.mockImplementation(() => [
        github("create_github_subscription"),
        github("link_github_issue"),
      ]);
      try {
        DxAgent({ id: threadId });
      } finally {
        automationTools.createAutomationTools.mockImplementation(() => []);
      }
      return new Map(
        hooks.useTool.mock.calls.map(([tool]) => [
          (tool as { name: string }).name,
          tool as { name: string; description: string },
        ]),
      );
    };
    /** The dx tools tool_search's description lists by name. */
    const listed = (search: { description: string } | undefined) => {
      const lines = search?.description.split("\n") ?? [];
      const heading = lines.findIndex((line) =>
        line.startsWith("dx tools listed by name:"),
      );
      return heading === -1
        ? []
        : (lines[heading + 1] ?? "").split(", ").filter(Boolean);
    };

    it("lists in tool_search only tools the agent is sent: none in a Space, which keeps no GitHub tool", () => {
      const cases = {
        thread: sent("thr_named_thread", {
          route: dxModel,
          plugins: {
            submissionId: "sub_named",
            tools: [code],
            mcpConnections: [],
          },
        }),
        "Space, Code, no MCP server": sent("thr_named_space", {
          route: dxModel,
          orbFree: true,
          space,
          plugins: {
            submissionId: "sub_named",
            tools: [code],
            mcpConnections: [],
          },
        }),
        "Space, Code, an MCP server": sent("thr_named_space_mcp", {
          route: dxModel,
          orbFree: true,
          space,
          plugins: {
            submissionId: "sub_named",
            tools: [code],
            mcpConnections: [mcpConnection],
          },
        }),
      };
      const report = Object.fromEntries(
        Object.entries(cases).map(([name, tools]) => [
          name,
          {
            toolSearch: tools.has("tool_search"),
            listed: listed(tools.get("tool_search")),
            listedNotSent: listed(tools.get("tool_search")).filter(
              (tool) => !tools.has(tool),
            ),
          },
        ]),
      );
      expect(report).toEqual({
        thread: {
          toolSearch: true,
          listed: ["create_github_subscription", "link_github_issue"],
          listedNotSent: [],
        },
        // A Space keeps no GitHub tool, so Code adds no tool_search for them.
        "Space, Code, no MCP server": {
          toolSearch: false,
          listed: [],
          listedNotSent: [],
        },
        "Space, Code, an MCP server": {
          toolSearch: true,
          listed: [],
          listedNotSent: [],
        },
      });
    });

    it("sends a plugin agent a named tool in full unless it also keeps tool_search", () => {
      const agent = (include: ReadonlyArray<string>) => ({
        route: dxModel,
        plugins: {
          submissionId: "sub_named",
          tools: [code],
          mcpConnections: [],
        },
        codePlugins: {
          plugins: [],
          agent: {
            pluginId: "plg_named",
            pluginName: "named",
            pluginDisplayName: "Named",
            definition: {
              kind: "agent-definition",
              name: "github-only",
              instructions: "Link issues.",
              tools: { include },
            },
          },
        },
      });
      const full = github("link_github_issue").description;
      const without = sent("thr_named_agent", agent(["link_github_issue"]));
      const withSearch = sent(
        "thr_named_agent_search",
        agent(["link_github_issue", "tool_search"]),
      );
      expect({
        without: [...without.keys()],
        withoutDescription: without.get("link_github_issue")?.description,
        withSearch: [...withSearch.keys()].sort(),
        withSearchDescription: withSearch.get("link_github_issue")?.description,
        listed: listed(withSearch.get("tool_search")),
      }).toEqual({
        without: ["link_github_issue"],
        withoutDescription: full,
        withSearch: ["link_github_issue", "tool_search"],
        withSearchDescription:
          "Does link_github_issue. Look up its parameters with tool_search before you call it.",
        listed: ["link_github_issue"],
      });
    });

    it("runs a named tool with numbers and booleans the model sent as strings, as pi converts them for every other tool", async () => {
      const subscribe = vi.fn(
        async (_context: { data: unknown }) => "subscribed",
      );
      hooks.useTool.mockClear();
      hooks.usePromptData.mockReturnValueOnce({
        route: dxModel,
        plugins: {
          submissionId: "sub_named",
          tools: [code],
          mcpConnections: [],
        },
      } as never);
      automationTools.createAutomationTools.mockImplementation(() => [
        {
          name: "create_github_subscription",
          description: "Subscribes this thread to a pull request.",
          input: v.object({
            pr_number: v.pipe(v.number(), v.integer()),
            automatic: v.boolean(),
          }),
          run: subscribe,
        },
      ]);
      try {
        DxAgent({ id: "thr_named_coerce" });
      } finally {
        automationTools.createAutomationTools.mockImplementation(() => []);
      }
      const mounted = hooks.useTool.mock.calls
        .map(
          ([tool]) =>
            tool as unknown as {
              name: string;
              description: string;
              input: v.GenericSchema;
              run: (context: { data: unknown }) => Promise<unknown>;
            },
        )
        .find((tool) => tool.name === "create_github_subscription");
      // As the agent loop calls a tool: pi checks the model's arguments
      // against the mounted input's JSON Schema, then the tool runs.
      const call = async (data: JsonObject) =>
        mounted?.run({
          data: validateToolArguments(
            {
              name: mounted.name,
              description: mounted.description,
              parameters: toJsonSchema(mounted.input, {
                errorMode: "ignore",
              }) as never,
            },
            {
              type: "toolCall",
              id: "call_1",
              name: mounted.name,
              arguments: data,
            },
          ),
        });

      expect(await call({ pr_number: "13", automatic: "true" })).toBe(
        "subscribed",
      );
      expect(subscribe.mock.calls.map(([context]) => context.data)).toEqual([
        { pr_number: 13, automatic: true },
      ]);
      await expect(call({ pr_number: "abc", automatic: true })).rejects.toThrow(
        'create_github_subscription does not take that input (× Invalid type: Expected number but received "abc"\n  → at pr_number). Its parameters: create_github_subscription({ "pr_number": number; "automatic": boolean; [key: string]: unknown })',
      );
      expect(subscribe).toHaveBeenCalledTimes(1);
    });
  });

  it("names tool failures whose error has no message", async () => {
    class ToolLimited extends Error {
      override name = "ToolLimited";
    }
    const described = new Error("The input is too large.");
    threadTools.createThreadTools.mockReturnValueOnce([
      {
        name: "silent",
        run: vi.fn(async () => {
          throw new ToolLimited();
        }),
      },
      {
        name: "described",
        run: vi.fn(async () => {
          throw described;
        }),
      },
    ]);
    hooks.useInitialData.mockReturnValue({
      personalInstructions: "",
      settingsRevision: 0,
      settingsVersion: 1,
    });
    DxAgent({ id: "thr_00000000-0000-4000-8000-000000000046" });

    const mounted = hooks.useTool.mock.calls.map(
      ([tool]) =>
        tool as {
          name: string;
          run: (context: unknown) => Promise<unknown>;
        },
    );
    const silent = mounted.find(({ name }) => name === "silent");
    const withMessage = mounted.find(({ name }) => name === "described");
    await expect(silent?.run({})).rejects.toThrow(
      "silent failed: ToolLimited.",
    );
    await expect(withMessage?.run({})).rejects.toBe(described);
  });

  it("requires bounded immutable creation data for new Flue instances", () => {
    expect(
      v.safeParse(DxAgentInitialDataSchema, {
        personalInstructions: "Use targeted checks.",
        settingsRevision: 0,
        settingsVersion: 1,
        selection: { kind: "mode", profileId: "default", mode: "medium" },
      }).success,
    ).toBe(true);
    expect(
      v.safeParse(DxAgentInitialDataSchema, {
        personalInstructions: "x".repeat(10_001),
        settingsRevision: 0,
        settingsVersion: 1,
        selection: { kind: "mode", profileId: "default", mode: "medium" },
      }).success,
    ).toBe(false);
    expect(
      v.safeParse(DxAgentInitialDataSchema, {
        personalInstructions: "",
        settingsRevision: 0,
        settingsVersion: 1,
        mcpConnections: Array.from(
          { length: MAX_MCP_SERVERS_PER_THREAD + 1 },
          (_, index) => ({
            id: `mcp_${index}`,
            name: `server_${index}`,
            endpoint: "https://mcp.example.com/mcp",
            timeoutMs: 10_000,
            authenticated: false,
            tools: [],
          }),
        ),
      }).success,
    ).toBe(false);
    // A large server, such as mcp-grafana's 80 tools with a 5 minute
    // timeout, fits; one tool past the bound does not.
    const largeServer = (count: number) => ({
      personalInstructions: "",
      settingsRevision: 0,
      settingsVersion: 1,
      mcpConnections: [
        {
          id: "mcp_grafana",
          name: "grafana",
          endpoint: "https://mcp.example.com/mcp",
          timeoutMs: MAX_MCP_TIMEOUT_MS,
          authenticated: true,
          tools: Array.from({ length: count }, (_, index) => `tool_${index}`),
          toolDefinitions: Array.from({ length: count }, (_, index) => ({
            name: `tool_${index}`,
            description: "A Grafana tool.",
            inputSchemaJson: '{"type":"object"}',
          })),
        },
      ],
    });
    expect(v.safeParse(DxAgentInitialDataSchema, largeServer(80)).success).toBe(
      true,
    );
    // The Thread data the web reads carries the same list.
    const [grafana] = largeServer(80).mcpConnections;
    expect(
      Option.isSome(
        Schema.decodeUnknownOption(ThreadMcpConnectionDataSchema)({
          id: "mcp_0f6fd8e3-3818-4292-9ea5-3d394b2dfaec",
          name: grafana?.name,
          endpoint: grafana?.endpoint,
          timeoutMs: grafana?.timeoutMs,
          authenticated: true,
          tools: grafana?.tools,
        }),
      ),
    ).toBe(true);
    expect(
      v.safeParse(
        DxAgentInitialDataSchema,
        largeServer(MAX_MCP_TOOLS_PER_SERVER + 1),
      ).success,
    ).toBe(false);
    expect(
      v.safeParse(DxAgentInitialDataSchema, {
        personalInstructions: "",
        settingsRevision: 0,
        settingsVersion: 1,
        skills: Array.from({ length: 21 }, (_, index) => ({
          id: `skl_${index}`,
          version: 1,
          name: `skill-${index}`,
          scope: "personal",
          integrity: "a".repeat(64),
          description: "Bounded skill",
          instructions: "Use bounded behavior.",
          resources: [],
        })),
      }).success,
    ).toBe(false);
    expect(DxAgent.initialData).toBe(DxAgentInitialDataSchema);
  });
});
