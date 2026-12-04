import type {
  TranscriptRow,
  TranscriptViewModel,
} from "./transcript-view-model.js";

/**
 * A running turn's latest update: the last message the agent finished
 * writing, as the plain words a one-line status shows, such as "14 files
 * use the old SDK. Updating them now." The web's Simple view puts it on its
 * working line, and Core sends it on the turn's wire item, so every client
 * shows the same words.
 */

/** A fenced dx-view, or a Markdown image (which also plays video). */
const VIEW_OR_MEDIA = /```dx-view\b|!\[[^\]]*\]\([^)\s]+/;

/** A message that carries a view or media, which a view shows as itself. */
export const carriesViewOrMedia = (text: string) => VIEW_OR_MEDIA.test(text);

/** At most this many characters of a message make the update. */
export const LATEST_UPDATE_CHARACTERS = 280;

/**
 * A message as the words a person reads in one line: code blocks, images,
 * and HTML drop, links keep their label, and Markdown marks and line
 * breaks go.
 */
export const plainUpdate = (markdown: string) => {
  const text = markdown
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, " ")
    // No pattern scans past where another attempt would start (a `[`, a
    // `<`, the next mark), so a message of `[` or ` _a` repeated takes
    // linear time, not the seconds each frame it took at 100 KB (#3118).
    .replace(/!\[[^\][]*\]\([^)[]*\)/g, " ")
    .replace(/\[([^\][]*)\]\([^)[]*\)/g, "$1")
    .replace(/<[^<>]+>/g, " ")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/`+/g, "")
    // Emphasis marks go; an underscore inside a name such as reports_v1
    // stays.
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?=[^\w*]|$)/g, "$1$2")
    .replace(/(^|[^\w*])_([^\s_](?:[^_\n]*[^\s_])?)_(?=[^\w*]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > LATEST_UPDATE_CHARACTERS
    ? `${text.slice(0, LATEST_UPDATE_CHARACTERS - 1).trimEnd()}…`
    : text;
};

type ProseRow = Extract<
  TranscriptRow,
  { readonly kind: "assistant-prose" | "final-answer" }
>;

const isProse = (row: TranscriptRow): row is ProseRow =>
  row.kind === "assistant-prose" || row.kind === "final-answer";

/**
 * The latest update of one turn, from its rows in order: the last finished
 * message. Undefined before the agent's first message, while its only
 * message is still streaming, and when that message carries a view or
 * media, which the view shows already.
 */
export const latestUpdate = (
  turn: TranscriptViewModel["turns"][number],
  rows: ReadonlyArray<TranscriptRow>,
): string | undefined => {
  const last = rows.findLast(
    (row): row is ProseRow => isProse(row) && !row.streaming,
  );
  if (last === undefined) return undefined;
  if (
    turn.intermediateRowIds.includes(last.id) &&
    carriesViewOrMedia(last.text)
  )
    return undefined;
  const update = plainUpdate(last.text);
  return update === "" ? undefined : update;
};
