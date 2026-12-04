import { AGENT_TOOL_NAMES } from "@dx/domain";
import type { Sandbox } from "@flue/runtime";
import { describe, expect, it, vi } from "vitest";
import { createAutomationTools } from "../automations/agent-tools.js";
import { createBugReportTools } from "../bug-reports/agent-tools.js";
import { createClaudeCodeViewMediaTool } from "../claude-code/view-media.js";
import { createMailTools } from "../mail/agent-tools.js";
import { createCodeTools } from "../plugins/code/code.js";
import { createPluginToolTool } from "../plugins/drafts/plugin-tool.js";
import { createFileTools } from "../plugins/execution/files/tools.js";
import { createViewMediaTool } from "../plugins/execution/media/view-media.js";
import { createShellTools } from "../plugins/execution/shell/tools.js";
import { createWebTools } from "../plugins/web/web.js";
import { createManageDxTool } from "../settings/manage-dx/tool.js";
import { createSkillFileTool } from "../settings/skills/skill-file-tool.js";
import { NO_RESPONSE_AUTHORS } from "../spaces/agent/response-authors.js";
import { createSpaceTools } from "../spaces/agent/tools.js";
import { createArtifactTools } from "../thread-artifacts/agent-tools.js";
import { createThreadStorageTools } from "../thread-storage/agent-tools.js";
import { createThreadTools } from "../threads/agent-tools.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  RpcTarget: class {},
  WorkerEntrypoint: class {},
  env: {},
}));

// Every tool dx defines for an agent, built by its own factory with a
// context it never reads while building, and every name the catalog
// (packages/domain/src/agent-tools/catalog.ts) lists. The two must be the
// same set: a tool mounted under a name the catalog lacks escapes every list
// derived from it, and a catalog name no factory builds is a stale entry.
const unused = <T>(): T => {
  throw new Error("A tool factory read its context while building");
};
const sandbox = {} as Sandbox;
type CodeToolsParameters = Parameters<typeof createCodeTools>;

const factoryToolNames = (): string[] =>
  [
    ...createThreadTools("thr_catalog", unused),
    ...createThreadStorageTools("thr_catalog", unused),
    ...createArtifactTools("thr_catalog", unused),
    ...createAutomationTools("thr_catalog", unused),
    ...createBugReportTools("thr_catalog", unused),
    ...createMailTools("thr_catalog", unused),
    createManageDxTool("thr_catalog", unused, NO_RESPONSE_AUTHORS),
    createSkillFileTool("thr_catalog", unused, []),
    ...createWebTools(["web.search", "web.read"], unused),
    // tool_search is built only beside an MCP connection.
    ...createCodeTools(
      [
        { id: "mcp_catalog", name: "catalog", local: {} },
      ] as unknown as CodeToolsParameters[0],
      { threadId: "thr_catalog" } as unknown as CodeToolsParameters[1],
      {
        capabilities: ["code.execute"],
      } as unknown as CodeToolsParameters[2],
      unused,
    ),
    ...createShellTools(sandbox),
    ...createFileTools(sandbox),
    createViewMediaTool(
      sandbox,
      {} as Parameters<typeof createViewMediaTool>[1],
    ),
    createClaudeCodeViewMediaTool({
      deps: {} as Parameters<typeof createClaudeCodeViewMediaTool>[0]["deps"],
      token: unused,
    }),
    createPluginToolTool({
      refresh: unused,
      runtime: unused,
      threadTools: unused,
    }),
    ...createSpaceTools("thr_catalog", unused),
  ].map(({ name }) => name);

describe("agent tool catalog", () => {
  it("lists exactly the tools dx's factories build", () => {
    const built = new Set(factoryToolNames());
    expect([...built].sort()).toEqual([...AGENT_TOOL_NAMES].sort());
  });
});
