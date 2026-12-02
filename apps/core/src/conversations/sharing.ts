/**
 * Who a Thread started from an outside conversation is shared with
 * (decided 2026-12-02, wiki/plugin-api-design.md, "Decided: access follows
 * the conversation"): a channel's Thread, through a workspace install, with
 * that workspace for Contribute without end; a direct message's Thread, or
 * a personal install's, with no one. People are told once, when they
 * connect their account (`CHANNEL_THREAD_NOTICE`), and never asked again.
 */

/** The workspace a new Thread from this conversation is shared with. */
export const channelThreadWorkspace = (
  place: "direct" | "channel",
  install: {
    readonly scope: "personal" | "workspace";
    readonly targetId: string;
  },
): string | null =>
  place === "channel" && install.scope === "workspace"
    ? install.targetId
    : null;

/**
 * What Connect says, once, for a workspace install whose kind brings
 * conversations in; its words live with the response that carries them.
 */
export { CHANNEL_THREAD_NOTICE } from "@dx/api";
