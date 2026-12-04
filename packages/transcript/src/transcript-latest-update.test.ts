/**
 * `plainUpdate` runs on every render of a running turn and in Core on the
 * agent's text, so a slow pattern freezes every viewer's tab (#3118).
 *
 * Ways it can fail, each covered below:
 *  1. A pattern retries from every `[`, `<`, or emphasis mark to the end of
 *     the text, so twice the text takes four times as long: 100 KB of `[`
 *     or ` _a` took seconds.
 *  2. A link loses its label, or an image, HTML, or a code block stays.
 *  3. An emphasis mark stays, or an underscore inside a name goes.
 *  4. An input the linear patterns read differently from the old ones
 *     changes without anyone deciding it (listed in the last tests).
 */
import { describe, expect, it } from "vitest";
import { plainUpdate } from "./transcript-latest-update.js";

declare const performance: { now(): number };

/**
 * How much longer one run of `large`, four times the length of `small`,
 * takes than four runs of `small`: about 1 in linear time, about 4 in
 * quadratic time. Each side is the fastest of nine, taken in turns and
 * equally long, so a busy machine slows both alike.
 */
const growth = (
  run: (text: string) => unknown,
  small: string,
  large: string,
) => {
  run(large);
  let fastSmall = Number.POSITIVE_INFINITY;
  let fastLarge = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 9; attempt++) {
    let started = performance.now();
    for (let copy = 0; copy < 4; copy++) run(small);
    fastSmall = Math.min(fastSmall, performance.now() - started);
    started = performance.now();
    run(large);
    fastLarge = Math.min(fastLarge, performance.now() - started);
  }
  return fastLarge / fastSmall;
};

/** `pattern` repeated to `size` characters. */
const flood = (pattern: string, size: number) =>
  pattern.repeat(Math.ceil(size / pattern.length));

describe("plainUpdate", () => {
  // Four times the text takes about four times as long in linear time and
  // sixteen times in quadratic time. Before #3118, in Node, 100 KB took:
  // `[` 6.6 s, ` _a` 3.6 s, `<` 7.2 s, `![` 6.5 s, `[](` 2.4 s, `[a](`
  // 1.9 s. After: under 10 ms each.
  it.each(["[", "![", "[](", "[a](", "<", " _a", " *a", "**a", "_ "])(
    "reads %j in linear time: 128 KB takes under 2.5 times four runs of 32 KB",
    (pattern) => {
      expect(
        growth(plainUpdate, flood(pattern, 32_000), flood(pattern, 128_000)),
      ).toBeLessThan(2.5);
    },
  );

  it("keeps the words a person reads", () => {
    expect(
      plainUpdate(
        "## Done\n\nSee [the PR](https://github.com/a/b/pull/1) and ![shot](x.png) <br> `code`.\n\n```ts\nconst x = 1;\n```\n**Bold**, *em*, _also_ and reports_v1 stay readable.",
      ),
    ).toBe(
      "Done See the PR and code. Bold, em, also and reports_v1 stay readable.",
    );
  });

  // Inputs that read differently since #3118. Each pattern stops where
  // another attempt would start, so these keep their marks.
  describe("reads differently since #3118", () => {
    it("keeps the underscores around emphasis that holds an underscore", () => {
      // Before: "see reports_v1 here".
      expect(plainUpdate("_see reports_v1 here_")).toBe(
        "_see reports_v1 here_",
      );
    });

    it("keeps the asterisks around emphasis that holds an asterisk", () => {
      // Before: "a * b".
      expect(plainUpdate("*a * b*")).toBe("*a * b*");
    });

    it("keeps a link or image whose URL holds [ as written", () => {
      // Before: "label" and "done".
      expect(plainUpdate("[label](https://x.dev/a[1])")).toBe(
        "[label](https://x.dev/a[1])",
      );
      expect(plainUpdate("![shot](https://x.dev/a[1].png) done")).toBe(
        "![shot](https://x.dev/a[1].png) done",
      );
    });

    it("keeps a link's [ that a later [ reopens", () => {
      // Before: "a [b".
      expect(plainUpdate("[a [b](u)")).toBe("[a b");
    });

    it("keeps a < that the next tag's < reopens", () => {
      // Before: "1 3", which dropped "< 2" as if it were a tag.
      expect(plainUpdate("1 < 2 <br> 3")).toBe("1 < 2 3");
    });
  });
});
