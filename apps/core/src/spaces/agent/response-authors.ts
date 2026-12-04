import type { UserId } from "@dx/domain";

declare const responseAuthorsBrand: unique symbol;

/**
 * Everyone whose words one response has read, oldest first, undefined for
 * words no person wrote. DxAgent gets it only from `useResponseRequesters`
 * (response-requesters.ts); this module holds the type and its builders
 * apart from that hook, with no Flue import, so the tools that take it load
 * no hook. Every tool factory that acts for someone takes this
 * type, so the newest author alone (`authors.at(-1)`) or one delivery's
 * authors (`deliveryAuthors`) does not compile where it is expected; the
 * architecture rule agent-newest-requester checks dx-agent.ts by name too.
 * `responseActor` answers who the response acts for.
 */
export type ResponseAuthors = ReadonlyArray<UserId | undefined> & {
  readonly [responseAuthorsBrand]: true;
  /**
   * A schedule or subscription firing delivered one of the messages, which
   * names the person who set it up (the owner's own included). manage_dx
   * still waits on the owner's card in such a response, as it always has.
   */
  readonly byAutomation: boolean;
  /**
   * Another Thread relayed one of the messages for a person
   * (`on_behalf_of`): the response acts for them, but never with the
   * owner's own authority (`actsAsOwner`), whatever the hops.
   */
  readonly relayed: boolean;
};

const brand = (
  people: ReadonlyArray<UserId | undefined>,
  byAutomation: boolean,
  relayed: boolean,
): ResponseAuthors =>
  Object.assign([...people], {
    byAutomation,
    relayed,
  }) as unknown as ResponseAuthors;

/** A response that read no one's words, as a tool built outside a turn. */
export const NO_RESPONSE_AUTHORS: ResponseAuthors = brand([], false, false);

/**
 * A response's authors as given: `useResponseRequesters` builds them so,
 * and tests and fixtures that stand in for a response. DxAgent never calls
 * it (agent-newest-requester).
 */
export const responseAuthorsOf = (
  people: ReadonlyArray<UserId | undefined>,
  options: { readonly byAutomation?: boolean; readonly relayed?: boolean } = {},
): ResponseAuthors =>
  brand(people, options.byAutomation === true, options.relayed === true);
