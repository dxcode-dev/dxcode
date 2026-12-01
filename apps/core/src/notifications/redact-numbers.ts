/**
 * Phone numbers are personal data that never reach a log or a stored error.
 * A plugin that provides a channel is handed people's numbers, so whatever
 * it writes to dx's logs, throws, or answers passes through here first.
 * Anything shaped like a number (six or more digits, with the separators
 * numbers are written with) is masked; so is a long run of digits a plugin
 * turned into a JSON number.
 */

const NUMBER = /\+?\d[\d\s().-]{4,}\d/g;

export const withoutNumbers = (text: string) =>
  text.replace(NUMBER, "[number]");

/** `value` with every string, key, and long number masked. */
export const redactNumbers = <A>(value: A): A => {
  if (typeof value === "string") return withoutNumbers(value) as A;
  if (typeof value === "number")
    return (Math.abs(value) >= 100_000 ? "[number]" : value) as A;
  if (Array.isArray(value)) return value.map(redactNumbers) as A;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        withoutNumbers(key),
        redactNumbers(item),
      ]),
    ) as A;
  return value;
};

/** Whether an install is handed people's addresses: it provides a channel. */
export const receivesAddresses = (code: {
  readonly channels?: ReadonlyArray<unknown>;
}) => (code.channels?.length ?? 0) > 0;

/**
 * `error` with any number in its message masked: the same error when there
 * is none, so checks on what was thrown still hold; else a copy keeping its
 * name and code.
 */
export const withoutNumbersIn = (error: unknown): unknown => {
  if (!(error instanceof Error)) return redactNumbers(error);
  const message = withoutNumbers(error.message);
  if (message === error.message) return error;
  const masked = new Error(message);
  masked.name = error.name;
  const code = (error as Error & { code?: unknown }).code;
  if (code !== undefined) (masked as Error & { code?: unknown }).code = code;
  return masked;
};
