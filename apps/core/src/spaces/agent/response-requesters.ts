import type { UserId } from "@dx/domain";
import { useAgentStart, usePersistentState } from "@flue/runtime";

/** Who wrote each message one response has read, kept in its record stream. */
interface ResponseRequesters {
  readonly submissionId: string;
  /** Each author once; null for a message no person wrote. */
  readonly people: ReadonlyArray<string | null>;
}

/**
 * Everyone whose message the current response has read: the one that woke
 * it and each that joined it since, undefined for a message no person wrote
 * (`deliveryRequester`). `useDelivery` names only the newest, so a member's
 * request would otherwise run as the owner once the owner's message joins
 * the same response. DxAgent reads it in every Thread for the tools that
 * act as the owner: manage_dx, the automation tools, and the Space tools.
 * Flue runs `useAgentStart` once per delivered message,
 * after rendering with it, and keeps the write with that message, so a
 * resumed attempt still knows every author.
 */
export const useResponseRequesters = (
  /** The submission that woke this response. */
  submissionId: string | undefined,
  /** The author of the message this render answers. */
  requester: UserId | undefined,
): ReadonlyArray<UserId | undefined> => {
  const [seen, setSeen] = usePersistentState<ResponseRequesters | null>(
    "dx.space.response-requesters",
    null,
  );
  const person = requester ?? null;
  useAgentStart(() => {
    if (submissionId === undefined) return;
    setSeen((previous) =>
      previous?.submissionId !== submissionId
        ? { submissionId, people: [person] }
        : previous.people.includes(person)
          ? previous
          : { submissionId, people: [...previous.people, person] },
    );
  });
  const earlier =
    submissionId !== undefined && seen?.submissionId === submissionId
      ? seen.people
      : [];
  return [...new Set([...earlier, person])].map(
    (id) => (id ?? undefined) as UserId | undefined,
  );
};
