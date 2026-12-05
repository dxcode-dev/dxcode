import type { UserId } from "@dx/domain";
import {
  useAgentStart,
  useDeliveredChat,
  useDelivery,
  usePersistentState,
} from "@flue/runtime";
import { type DeliveredAuthors, deliveryAuthors } from "../agent-prompt.js";
import { type ResponseAuthors, responseAuthorsOf } from "./response-authors.js";

/** Who wrote each message one response has read, kept in its record stream. */
interface ResponseRequesters {
  readonly submissionId: string;
  /** Each author once; null for words no person wrote. */
  readonly people: ReadonlyArray<string | null>;
  /** A schedule or subscription firing delivered one of the messages. */
  readonly byAutomation?: true;
  /** Another Thread relayed one of the messages for a person. */
  readonly relayed?: true;
}

/** Whose words the delivered message brings; none outside a delivery. */
const delivered = (): DeliveredAuthors => {
  try {
    return deliveryAuthors(useDelivery(), useDeliveredChat());
  } catch {
    return { people: [undefined], byAutomation: false, relayed: false };
  }
};

/**
 * Everyone whose words the current response has read: those of the message
 * that woke it and of each that joined it since, with the chat copied ahead
 * of each (`deliveryAuthors`). `useDelivery` names only the newest, so a
 * member's request would otherwise run as the owner once the owner's
 * message joins the same response. DxAgent hands the list to every tool
 * that acts for someone, and `responseActor` answers for whom. Flue runs
 * `useAgentStart` once per delivered message, after rendering with it and
 * the chat copied ahead of it, and keeps the write with that message, so a
 * resumed attempt still knows every author.
 */
export const useResponseRequesters = (
  /** The submission that woke this response. */
  submissionId: string | undefined,
): ResponseAuthors => {
  const [seen, setSeen] = usePersistentState<ResponseRequesters | null>(
    "dx.space.response-requesters",
    null,
  );
  const now = delivered();
  const people = now.people.map((id) => id ?? null);
  useAgentStart(() => {
    if (submissionId === undefined) return;
    setSeen((previous) => {
      const earlier =
        previous?.submissionId === submissionId ? previous : undefined;
      const next = [...new Set([...(earlier?.people ?? []), ...people])];
      const byAutomation = earlier?.byAutomation === true || now.byAutomation;
      const relayed = earlier?.relayed === true || now.relayed;
      return earlier !== undefined &&
        next.length === earlier.people.length &&
        (earlier.byAutomation === true) === byAutomation &&
        (earlier.relayed === true) === relayed
        ? earlier
        : {
            submissionId,
            people: next,
            ...(byAutomation ? { byAutomation: true as const } : {}),
            ...(relayed ? { relayed: true as const } : {}),
          };
    });
  });
  const earlier =
    submissionId !== undefined && seen?.submissionId === submissionId
      ? seen
      : undefined;
  return responseAuthorsOf(
    [...new Set([...(earlier?.people ?? []), ...people])].map(
      (id) => (id ?? undefined) as UserId | undefined,
    ),
    {
      byAutomation: earlier?.byAutomation === true || now.byAutomation,
      relayed: earlier?.relayed === true || now.relayed,
    },
  );
};
