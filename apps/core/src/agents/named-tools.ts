import { agentToolEntry } from "@dx/domain";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@flue/runtime";
import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import {
  type NamedDxTool,
  namedDxToolSignature,
} from "../plugins/code/code.js";

/**
 * dx tools the agent sees by name (wiki/agent-tools.md): the agent tool
 * catalog marks them `loading: "named"`. In dx's own loop each stays mounted
 * under its name with a one-line description and loose input, and Code's
 * tool_search returns its full description and parameters. The call stays a
 * direct call of the same tool. Claude Code defers them itself
 * (`claude-code/dx-tools.ts`).
 */
export const isNamedDxTool = (tool: ToolDefinition): boolean =>
  agentToolEntry(tool.name)?.loading === "named";

/** What tool_search tells the agent about a named tool. */
export const namedDxTool = (tool: ToolDefinition): NamedDxTool => ({
  name: tool.name,
  description: tool.description,
  inputSchema:
    tool.input === undefined
      ? { type: "object", properties: {} }
      : (({ $schema: _, ...rest }) => rest)(
          toJsonSchema(tool.input, { errorMode: "ignore" }),
        ),
});

/** The description's first sentence, or its first line when it has none. */
const firstSentence = (description: string): string => {
  const line = description.trim().split("\n")[0] ?? "";
  const end = line.search(/\.(\s|$)/);
  return end === -1 ? line : line.slice(0, end + 1);
};

/**
 * The call's input converted by its real parameters with pi's rules, as pi
 * converts every other tool's: "13" for an integer becomes 13 and "true" for
 * a boolean becomes true. Loose input has no property types for pi to read.
 * Input that still does not fit is returned as sent, for valibot to refuse.
 */
const coerced = (
  name: string,
  parameters: NamedDxTool["inputSchema"],
  data: unknown,
): unknown => {
  try {
    return validateToolArguments(
      { name, description: "", parameters: parameters as never },
      { type: "toolCall", id: name, name, arguments: data as never },
    );
  } catch {
    return data;
  }
};

/**
 * The tool as the model is sent it: its first sentence and loose input.
 * A call is checked against the real input before it runs, and one that
 * does not fit is answered with the tool's parameters.
 */
export const listedByName = (tool: ToolDefinition): ToolDefinition => {
  const parameters = namedDxTool(tool).inputSchema;
  return {
    ...tool,
    description: `${firstSentence(tool.description)} Look up its parameters with tool_search before you call it.`,
    input: v.looseObject({}),
    run: async (context: { readonly data: unknown }) => {
      if (tool.input === undefined) return tool.run(context as never);
      const parsed = v.safeParse(
        tool.input,
        coerced(tool.name, parameters, context.data),
      );
      if (!parsed.success)
        throw new Error(
          `${tool.name} does not take that input (${v.summarize(parsed.issues)}). Its parameters: ${namedDxToolSignature(namedDxTool(tool))}`,
        );
      return tool.run({ ...context, data: parsed.output } as never);
    },
  } as ToolDefinition;
};
