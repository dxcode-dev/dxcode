import type { UserId } from "@dx/domain";
import type { ResponseAuthors } from "./response-authors.js";

/**
 * Who a response acts for, from everyone whose words it read
 * (`useResponseRequesters`) and the Thread's owner: the first person who is
 * not the owner, so the owner's message joining a member's request leaves
 * it the member's; the owner only when every author is the owner; nobody
 * (undefined) otherwise, as for a response only an automation, another
 * Thread, or a plugin wrote, or one that read such words beside the
 * owner's. Every tool that acts for someone asks this: manage_dx, the
 * automation tools, plugin calls (`ctx.caller`), and the Thread and Space
 * tools.
 */
export const responseActor = (
  ownerUserId: string,
  authors: ReadonlyArray<UserId | undefined>,
): UserId | undefined => {
  const member = authors.find((id) => id !== undefined && id !== ownerUserId);
  if (member !== undefined) return member;
  return authors.length > 0 && authors.every((id) => id === ownerUserId)
    ? (ownerUserId as UserId)
    : undefined;
};

/**
 * Whether a response may use the owner's own authority: it acts for the
 * owner (`responseActor`) and no schedule or subscription firing delivered
 * any of its messages (`byAutomation`). An owner's automation acts for the
 * owner, so what it sets up is theirs, but its words may come from outside
 * (an outsider's issue an `issue-opened` subscription delivers), so it
 * never gets what only the owner's own message gets: manage_dx applying at
 * once, adding a Thread to a Space, or searching beyond a shared family.
 */
export const actsAsOwner = (
  ownerUserId: string,
  authors: ResponseAuthors,
): boolean =>
  responseActor(ownerUserId, authors) === ownerUserId && !authors.byAutomation;
