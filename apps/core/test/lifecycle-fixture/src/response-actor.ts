import { parseMessageAuthor } from "@dx/api";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { setProvider } from "@flue/runtime";

/**
 * The model of the response-actor case, which decides each step from what
 * it was sent, so the step count never depends on timing. In the response's
 * messages (those after the last final answer): a message saying HOLD runs
 * `hold-until-released` first, so a message sent meanwhile joins the same
 * response; then it calls `response_actor` once; a message saying SET then
 * calls manage_dx to set the owner's personal instructions; then it answers.
 */

type Block = { type: string; text?: string; name?: string };
type Message = { role: string; content: unknown; toolName?: string };

const blocks = (content: unknown): Block[] =>
  typeof content === "string"
    ? [{ type: "text", text: content }]
    : Array.isArray(content)
      ? (content as Block[])
      : [];

const step = (context: { readonly messages: ReadonlyArray<Message> }) => {
  const { messages } = context;
  const lastAnswer = messages.findLastIndex(
    (message) =>
      message.role === "assistant" &&
      !blocks(message.content).some(({ type }) => type === "toolCall"),
  );
  const response = messages.slice(lastAnswer + 1);
  const said = response
    .filter(({ role }) => role === "user")
    .map(
      (message) =>
        parseMessageAuthor(
          blocks(message.content)
            .map(({ text }) => text ?? "")
            .join(""),
        ).text,
    )
    .join(" ");
  const ran = new Set(
    response.flatMap((message) =>
      message.role === "toolResult" && message.toolName !== undefined
        ? [message.toolName]
        : [],
    ),
  );
  const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage([fauxToolCall(name, input)], {
      stopReason: "toolUse",
    });
  if (said.includes("HOLD") && !ran.has("bash"))
    return call("bash", { command: "hold-until-released" });
  if (!ran.has("response_actor")) return call("response_actor", {});
  if (said.includes("SET") && !ran.has("manage_dx"))
    return call("manage_dx", {
      topic: "instructions",
      operation: "set",
      instructions: `Set in a response that read: ${said.slice(0, 200)}`,
    });
  return fauxAssistantMessage("actor-complete");
};

const faux = fauxProvider({
  provider: "actor-fixture",
  models: [{ id: "actor-1", contextWindow: 100_000_000 }],
});
faux.setResponses(Array.from({ length: 500 }, () => step));
setProvider(faux.provider);
