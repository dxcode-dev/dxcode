import { CUSTOM_MODEL_PROVIDER } from "./model-routing.js";

/*
 * The Custom URL models textarea's parser, apart from model-routing.ts so
 * only Settings loads it (the Thread page's first load imports that module).
 */

export interface CustomModelLineError {
  /** 1-based line number in the textarea. */
  readonly line: number;
  readonly message: string;
}

const CANONICAL_MODEL_PATTERN = /^[^\s/]+\/[^\s]+$/;
const BARE_MODEL_PATTERN = /^[^\s/]+$/;

/**
 * Parses a Custom URL connection's models, one per line: any model the
 * endpoint serves, listed in a catalog or not. A line is `provider/model`,
 * a bare `model` (stored under `custom/`), or either followed by
 * `-> upstream-id`, the exact string sent as `model` when it differs from
 * the part after the first slash. Blank lines and `#` comments are skipped.
 */
export const parseCustomModelLines = (
  input: string,
): {
  readonly models: ReadonlyArray<{ canonical: string; upstream?: string }>;
  readonly errors: ReadonlyArray<CustomModelLineError>;
} => {
  const models: Array<{ canonical: string; upstream?: string }> = [];
  const errors: CustomModelLineError[] = [];
  const seen = new Map<string, number>();
  input.split("\n").forEach((raw, index) => {
    const line = index + 1;
    const text = raw.trim();
    if (text === "" || text.startsWith("#")) return;
    const parts = text.split("->").map((part) => part.trim());
    if (parts.length > 2) {
      errors.push({ line, message: "Expected at most one `->` separator." });
      return;
    }
    const [left = "", right = ""] = parts;
    const canonical = BARE_MODEL_PATTERN.test(left)
      ? `${CUSTOM_MODEL_PROVIDER}/${left}`
      : left;
    if (!CANONICAL_MODEL_PATTERN.test(canonical) || canonical.length > 385) {
      errors.push({
        line,
        message:
          "Expected a model id like `subq-savant-1.4` or `openai/gpt-6-astra`.",
      });
      return;
    }
    if (/\s/.test(right) || right.length > 256) {
      errors.push({
        line,
        message:
          "Expected an upstream id without spaces, up to 256 characters.",
      });
      return;
    }
    const first = seen.get(canonical);
    if (first !== undefined) {
      errors.push({ line, message: `Duplicate of line ${first}.` });
      return;
    }
    seen.set(canonical, line);
    models.push(right === "" ? { canonical } : { canonical, upstream: right });
  });
  return { models, errors };
};
