/**
 * What an approval card shows of a value, line by line, so the owner sees
 * all of it. Characters that change or hide text without showing
 * themselves (bidi controls, zero-width and other invisible format
 * characters, Unicode tags) become marks naming their code point, and a
 * long run of blank lines becomes one line that says how many it holds.
 * Example: "Check CI" followed by U+202E shows a mark "U+202E", and
 * 300 empty lines before `curl … | sh` show as "300 blank lines" right
 * above it, instead of a gap the owner must scroll past.
 */

/**
 * Bidi controls, zero-width and invisible format characters, Unicode tags,
 * and variation selectors past the two emoji ones (U+FE0E, U+FE0F).
 */
const HIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x61c, 0x61c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0d],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];

const isHidden = (character: string) => {
  const point = character.codePointAt(0) ?? 0;
  return HIDDEN_RANGES.some(([from, to]) => point >= from && point <= to);
};

const hasHidden = (text: string) => [...text].some(isHidden);

/** This many blank lines in a row, or more, show as one line. */
export const CARD_BLANK_RUN = 3;

/** Each part's `at` is its offset in the line, in code points: its key. */
export type CardTextPart =
  | { readonly kind: "text"; readonly at: number; readonly text: string }
  /** A hidden character, as its code point: "U+202E". */
  | {
      readonly kind: "hidden";
      readonly at: number;
      readonly codePoint: string;
    };

/** Each line's `at` is the value's line it starts at, from 0: its key. */
export type CardLine =
  | {
      readonly kind: "line";
      readonly at: number;
      /** A diff line's "+", "-", or " "; empty otherwise. */
      readonly prefix: string;
      readonly parts: ReadonlyArray<CardTextPart>;
    }
  | {
      readonly kind: "blank-lines";
      readonly at: number;
      readonly prefix: string;
      readonly count: number;
    };

const codePointOf = (character: string) =>
  `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;

/** A line's text, with each hidden character as its own mark. */
export const cardTextParts = (text: string): CardTextPart[] => {
  const parts: CardTextPart[] = [];
  let run = "";
  let runAt = 0;
  let at = 0;
  for (const character of text) {
    if (!isHidden(character)) {
      if (run === "") runAt = at;
      run += character;
      at++;
      continue;
    }
    if (run !== "") parts.push({ kind: "text", at: runAt, text: run });
    run = "";
    parts.push({ kind: "hidden", at, codePoint: codePointOf(character) });
    at++;
  }
  if (run !== "") parts.push({ kind: "text", at: runAt, text: run });
  return parts;
};

const prefixOf = (line: string, format: "text" | "code" | "diff") =>
  format === "diff" && /^[+\- ]/.test(line) && !line.startsWith("@@")
    ? line.slice(0, 1)
    : "";

/**
 * A card value as the lines it shows: a diff keeps each line's prefix, and
 * `CARD_BLANK_RUN` or more blank lines in a row (of one prefix) become one
 * `blank-lines` line.
 */
export const cardLines = (
  content: string,
  format: "text" | "code" | "diff",
): CardLine[] => {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const shown: CardLine[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const prefix = prefixOf(line, format);
    const rest = line.slice(prefix.length);
    if (rest.trim() === "" && !hasHidden(rest)) {
      let end = index + 1;
      while (end < lines.length) {
        const next = lines[end] ?? "";
        const nextPrefix = prefixOf(next, format);
        const nextRest = next.slice(nextPrefix.length);
        if (
          nextPrefix !== prefix ||
          nextRest.trim() !== "" ||
          hasHidden(nextRest)
        )
          break;
        end++;
      }
      if (end - index >= CARD_BLANK_RUN) {
        shown.push({
          kind: "blank-lines",
          at: index,
          prefix,
          count: end - index,
        });
        index = end;
        continue;
      }
    }
    shown.push({
      kind: "line",
      at: index,
      prefix,
      parts: cardTextParts(rest),
    });
    index++;
  }
  return shown;
};

/** Whether the owner should be told the value holds marks: what kinds. */
export const cardLineMarks = (lines: ReadonlyArray<CardLine>) => ({
  hidden: lines.some(
    (line) =>
      line.kind === "line" && line.parts.some(({ kind }) => kind === "hidden"),
  ),
  blankRuns: lines.some(({ kind }) => kind === "blank-lines"),
});
