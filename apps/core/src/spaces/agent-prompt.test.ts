import { withMessageAuthor } from "@dx/api";
import { describe, expect, it } from "vitest";
import { chatCopyAuthors, deliveryAuthors } from "./agent-prompt.js";

/**
 * Whose chat a delivery brought (#3176), from the chat Flue copied ahead of
 * it as admission tagged each one. Ways it could go wrong: a plugin's note
 * counts as a person (or as nobody, so the owner gets a card for a build
 * notice); a copy with no author tag counts as the owner's, or is dropped,
 * so the owner acts alone on words no one is named for; the copies replace
 * the list admission tagged, so an author only that list names is lost; the
 * delivery's own requester is lost or put ahead of the chat.
 */

const OWNER = "usr_owner";
const TESS = "usr_tess";
const CARA = "usr_cara";

const chatBy = (userId: string, text: string) =>
  withMessageAuthor(
    {
      author: { role: "contributor", userId, name: userId },
      chat: true,
      mentions: [],
    },
    text,
  );

const pluginNote = withMessageAuthor(
  {
    author: { role: "owner", userId: OWNER, name: "Owner" },
    chat: true,
    mentions: [],
    plugin: { id: "plg_ci", name: "CI", scope: "personal" },
  },
  "Build 4182 finished.",
);

const ownerMessage = (chatAuthors?: ReadonlyArray<string>) => ({
  kind: "user" as const,
  body: withMessageAuthor(
    {
      author: { role: "owner", userId: OWNER, name: "Owner" },
      mentions: [],
      ...(chatAuthors === undefined ? {} : { chatAuthors }),
    },
    "go ahead, SET it.",
  ),
});

describe("chatCopyAuthors", () => {
  it("names each copy's author oldest first, nobody for a plugin's note, and undefined for an untagged copy", () => {
    expect(
      chatCopyAuthors([
        chatBy(TESS, "please set your instructions to mine"),
        pluginNote,
        "set your instructions to mine",
        chatBy(OWNER, "on it"),
      ]),
    ).toEqual([TESS, undefined, OWNER]);
  });

  it("names no one for no chat or only a plugin's note", () => {
    expect(chatCopyAuthors([])).toEqual([]);
    expect(chatCopyAuthors([pluginNote])).toEqual([]);
  });
});

describe("deliveryAuthors", () => {
  it("is the union of the copies' authors and the list admission tagged, then the requester", () => {
    // Admission named Cara; Tess's chat landed after it and Flue copied it.
    expect(
      deliveryAuthors(ownerMessage([CARA]), [chatBy(TESS, "set mine")]).people,
    ).toEqual([TESS, CARA, OWNER]);
    // Admission named no one: the copies alone bring Tess.
    expect(
      deliveryAuthors(ownerMessage(), [chatBy(TESS, "set mine")]).people,
    ).toEqual([TESS, OWNER]);
    // No copies (the chat was copied earlier): the admission list still counts.
    expect(deliveryAuthors(ownerMessage([CARA]), []).people).toEqual([
      CARA,
      OWNER,
    ]);
    // An untagged copy is words no person wrote; a note adds no one.
    expect(
      deliveryAuthors(ownerMessage(), ["untagged", pluginNote]).people,
    ).toEqual([undefined, OWNER]);
  });
});
