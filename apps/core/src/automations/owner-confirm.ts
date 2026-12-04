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
  change: {
    readonly title: string;
    readonly message: string;
    /**
     * Every value the change sets, each in full on its own item. A card
     * that can't show them all is refused (`askOwner`), never cut: Allow
     * saves exactly these. Example: a schedule's whole 30,000-character
     * prompt, not its first 400 characters.
     */
    readonly fields?: Readonly<Record<string, unknown>>;
  },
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
        { label: "Change", format: "text", content: change.message },
        ...Object.entries(change.fields ?? {}).flatMap(([label, value]) =>
          value === undefined
            ? []
            : [
                {
                  label,
                  format: "text" as const,
                  content:
                    typeof value === "string"
                      ? value
                      : JSON.stringify(value, null, 2),
                },
              ],
        ),
      ],
      plan: { topic: "automations", operation: "confirm", requests: [] },
    },
  );
  if (outcome === "expired") return "expired";
  return outcome.approved ? "approved" : "declined";
};

/**
 * What an automation create, change, or delete asks for, as the owner's
 * card rule reads it (`creator` in agent-tools.ts).
 */
export type AutomationChange =
  /** Stopping: clear, delete, or pause (enabled false and nothing else). */
  | { readonly stops: true; readonly describe: string }
  | {
      readonly stops?: false;
      /** What the card says it does. */
      readonly describe: string;
      /**
       * Every value the change sets, each shown in full on the card
       * (`confirmByOwner`, #3144): Allow saves exactly these.
       */
      readonly fields?: Readonly<Record<string, unknown>>;
      /** What it makes; a schedule always carries its own prompt. */
      readonly makes:
        | { readonly kind: "schedule" }
        | {
            readonly kind: "subscription";
            /** What it watches: `ci`, `pr-comments`, `issue-opened`, … */
            readonly filterKind: string;
            readonly automatic: boolean;
            readonly instructions: string | null;
            readonly destination: "this-thread" | "new-thread";
            /** The Thread it delivers to. */
            readonly threadId: string;
          };
    };

/**
 * Whether what a change makes has no instructions of its own: an automatic
 * CI subscription, with no instructions, delivered to the calling Thread,
 * the follow-up after a push. It reports only a commit's check results,
 * which no person writes, back to the Thread that asked, so even a response
 * no person asked for may make it without the owner's card. A schedule
 * always carries its prompt. A subscription to anything but CI does not
 * qualify, automatic or not: a PR's comments, an issue, or an event carry
 * other people's words into the owner's agent, for up to a year. Nor does
 * one that is not automatic, carries instructions, or delivers elsewhere
 * (another Thread, or a new Thread per event).
 */
export const noInstructionsOfItsOwn = (
  makes: Extract<AutomationChange, { readonly makes: unknown }>["makes"],
  callingThreadId: string,
) =>
  makes.kind === "subscription" &&
  makes.filterKind === "ci" &&
  makes.automatic &&
  (makes.instructions ?? "").trim() === "" &&
  makes.destination === "this-thread" &&
  makes.threadId === callingThreadId;
