/**
 * A notification send's refusal takes a limit's code only as a
 * `limitRefusal` built from the table (Core's typecheck compiles this;
 * nothing imports it). Each `@ts-expect-error` fails the typecheck if the
 * line starts to compile.
 */
import { limitRefusal, PLUGIN_LIMITS } from "@dxcode/plugin-api";
import { PluginSendError } from "./plugin-send.js";

export const proofs = [
  new PluginSendError("to must be a list."),
  new PluginSendError("No such Thread.", "thread_not_found"),
  PluginSendError.limit(
    limitRefusal(
      "too_large",
      PLUGIN_LIMITS["notifications.send"].messageChars,
      (most) => `message is at most ${most} characters.`,
    ),
  ),
  // @ts-expect-error A limit's refusal with a hand-written sentence.
  new PluginSendError("At most 9.", "too_large"),
  // @ts-expect-error Nor limit_reached.
  new PluginSendError("At most 9.", "limit_reached"),
];
