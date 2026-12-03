import type { UserId } from "@dx/domain";
import type { ReplyDelivery, ReplyHandles } from "../conversations/receive.js";
import { notificationLogger } from "../logging.js";
import {
  type ProviderRow,
  personalProviders,
  providerTakesReplies,
} from "./channels/plugin-channel.js";

/** How long a plugin's `conversation.reply` handler has. */
const REPLY_TIMEOUT_MS = 25_000;

/** What running a reply needs: D1, and the plugin host's event runner. */
export interface ReplyRunnerHandles {
  readonly db: D1Database;
  /** How long the handler has; 25 seconds when unset, as a delivery has. */
  readonly timeoutMs?: number;
  readonly runEvent: (
    provider: ProviderRow,
    event: "conversation.reply",
    payload: unknown,
    timeoutMs?: number,
  ) => Promise<unknown>;
}

/**
 * Runs an install's `conversation.reply` handler for a Thread's owner, as a
 * delivery on a channel runs (`runProviderEvent`): only while the install
 * still runs for them and declares the kind with `updates: ["reply"]`.
 * Example: Acme's Slack install, which Arjun's mention came through, hears
 * the agent's reply to his Thread.
 */
export const conversationReplyRunner =
  ({ db, runEvent, timeoutMs }: ReplyRunnerHandles): ReplyHandles["runReply"] =>
  async ({ pluginId, kind, ownerUserId, payload }): Promise<ReplyDelivery> => {
    const provider = (
      await personalProviders(db, kind, ownerUserId as UserId)
    ).find(({ id }) => id === pluginId);
    if (provider === undefined || !providerTakesReplies(provider, kind))
      return "gone";
    try {
      const answer = await runEvent(
        provider,
        "conversation.reply",
        payload,
        timeoutMs ?? REPLY_TIMEOUT_MS,
      );
      return (answer as { readonly accepted?: unknown } | null)?.accepted ===
        true
        ? "accepted"
        : "refused";
    } catch (cause) {
      notificationLogger.warn("A plugin did not take a conversation's reply.", {
        event: "conversation_reply_threw",
        pluginId,
        kind,
        reason: (cause instanceof Error ? cause.message : String(cause)).slice(
          0,
          300,
        ),
      });
      return "refused";
    }
  };
