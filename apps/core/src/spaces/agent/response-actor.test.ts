import type { UserId } from "@dx/domain";
import { describe, expect, it } from "vitest";
import { actsAsOwner, soleAuthor } from "./response-actor.js";
import { responseAuthorsOf } from "./response-authors.js";

// "The person asked for this themselves" is one predicate, `soleAuthor`,
// and the owner's own authority, `actsAsOwner`, is that predicate compared
// with the owner. Ways they could drift apart: one of them forgets that an
// automation's wake (`byAutomation`) or another Thread's relay (`relayed`)
// is no person asking, so a relayed owner request would manage settings at
// once while its plugin calls read `member`, or the reverse.

const ben = "usr_ben" as UserId;
const cara = "usr_cara" as UserId;
type Authors = ReadonlyArray<UserId | undefined>;

/** The author lists the unit tests use (turn-caller.test.ts and here). */
const listsInTests: ReadonlyArray<Authors> = [
  [cara, ben],
  [cara, undefined],
  [ben, undefined],
  [undefined],
  [],
  [ben],
  [cara],
  [cara, cara],
];

/** Every list of up to three authors from Ben, Cara, and nobody. */
const everyList = (): Authors[] => {
  const people = [ben, cara, undefined];
  const lists: Authors[] = [[]];
  for (let length = 1; length <= 3; length += 1)
    for (const list of lists.filter((one) => one.length === length - 1))
      for (const person of people) lists.push([...list, person]);
  return lists;
};

const flags = [
  { byAutomation: false, relayed: false },
  { byAutomation: true, relayed: false },
  { byAutomation: false, relayed: true },
  { byAutomation: true, relayed: true },
];

describe("soleAuthor and actsAsOwner", () => {
  it("are one predicate: actsAsOwner is soleAuthor compared with the owner, for every list", () => {
    const lists = [...listsInTests, ...everyList()];
    expect(lists.length).toBeGreaterThan(40);
    for (const authors of lists)
      for (const flag of flags) {
        const list = responseAuthorsOf(authors, flag);
        for (const owner of [ben, cara])
          expect(
            actsAsOwner(owner, list),
            `${JSON.stringify(authors)} ${JSON.stringify(flag)} owner ${owner}`,
          ).toBe(soleAuthor(list) === owner);
      }
  });

  it("names no one when an automation delivered a message or another Thread relayed one", () => {
    for (const authors of listsInTests)
      for (const flag of flags.filter(
        ({ byAutomation, relayed }) => byAutomation || relayed,
      ))
        expect(soleAuthor(responseAuthorsOf(authors, flag))).toBeUndefined();
    // A relayed owner request: the owner's own authority does not pass.
    expect(actsAsOwner(ben, responseAuthorsOf([ben], { relayed: true }))).toBe(
      false,
    );
    expect(actsAsOwner(ben, responseAuthorsOf([ben]))).toBe(true);
  });
});
