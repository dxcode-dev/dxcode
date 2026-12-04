import type { Bindings } from "../http/types.js";
import { askOwner } from "../settings/manage-dx/ask.js";

/**
 * Asks the Thread's owner to allow an automation change from a response no
 * person wrote and no automation of theirs delivered (`responseActor`
 * answers nobody: a plugin's post, another Thread), in a Thread where others
 * can write (`othersCanWrite`). Where only the owner writes, the change is
 * the owner's with no card, as on main, and so is any change the owner's
 * own message or own schedule or subscription asks for. The card is dx's
 * own above the composer, the one manage_dx raises, with nothing for the
 * card itself to run: the tool makes the change once the owner applies it.
 * Only the owner can answer, from a signed-in browser. Example: in a Space
 * with members, a plugin's post asks for an hourly schedule; it is saved
 * only once the owner presses Allow, and is then the owner's.
 */
export const confirmByOwner = async (
  context: {
    readonly db: D1Database;
    readonly bindings: Bindings;
    readonly threadId: string;
    readonly signal?: AbortSignal;
  },
  change: { readonly title: string; readonly message: string },
): Promise<"approved" | "declined" | "expired"> => {
  const outcome = await askOwner(
    {
      ...context,
      askedIn:
        "Asked in a turn no person started: a plugin, another Thread, or an outside event.",
    },
    {
      kind: "change",
      title: change.title.slice(0, 120),
      scope: "Automations",
      confirmLabel: "Allow",
      items: [
        {
          label: "Change",
          format: "text",
          content: change.message.slice(0, 4_000),
        },
      ],
      plan: { topic: "automations", operation: "confirm", requests: [] },
    },
  );
  if (outcome === "expired") return "expired";
  return outcome.approved ? "approved" : "declined";
};
