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
 * Whether a response may use the owner's own authority: the owner asked
 * for it themselves (`soleAuthor` is the owner), so no schedule or
 * subscription firing delivered any of its messages (`byAutomation`) and no
 * other Thread relayed one (`relayed`: a hop never carries the owner's own
 * authority). An owner's automation acts for the owner, so what it sets up
 * is theirs, but its words may come from outside
 * (an outsider's issue an `issue-opened` subscription delivers), so it
 * never gets what only the owner's own message gets: manage_dx applying at
 * once, adding a Thread to a Space, or searching beyond a shared family.
 */
export const actsAsOwner = (
  ownerUserId: string,
  authors: ResponseAuthors,
): boolean => soleAuthor(authors) === ownerUserId;

/**
 * The one person who asked for this themselves: who wrote every word a
 * response read, with no schedule or subscription firing delivering any of
 * them (`byAutomation`) and no other Thread relaying one (`relayed`);
 * undefined otherwise. Only that person may lend the response their own
 * standing: their role over a plugin's install (`ctx.caller.role`), and for
 * the owner, the owner's own authority (`actsAsOwner` is this predicate
 * compared with the owner). `responseActor` names who the response acts for
 * even when others' words joined; this asks the stricter question. Example:
 * Cara (workspace admin) writes in Ben's shared Thread, and Ben's message or
 * a plugin's post joins the same response: `[cara, ben]` and
 * `[cara, undefined]` give undefined, so the plugin reads `member`; `[cara]`
 * alone gives Cara. A coordinator relaying Cara's request to a child gives
 * undefined there too: the child acts for Cara, but she did not write its
 * words.
 */
export const soleAuthor = (authors: ResponseAuthors): UserId | undefined => {
  if (authors.byAutomation || authors.relayed) return undefined;
  const [first] = authors;
  return first !== undefined && authors.every((id) => id === first)
    ? first
    : undefined;
};
