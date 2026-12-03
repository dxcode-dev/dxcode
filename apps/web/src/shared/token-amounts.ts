/**
 * Token counts and prices as people type and read them in model forms:
 * Admin → dx models and a Custom URL model's details.
 */

/** Token counts as people read them: 1048576 → "1M", 200000 → "200K". */
export const formatTokens = (tokens: number) => {
  const units: Array<[number, string]> = [
    [1_000_000, "M"],
    [1_048_576, "M"],
    [1_000, "K"],
    [1_024, "K"],
  ];
  for (const [size, unit] of units)
    if (tokens >= size && tokens % size === 0) return `${tokens / size}${unit}`;
  return tokens.toLocaleString("en-US");
};

/** A token field: "200000", "200K", "1M" or "1,048,576"; undefined when invalid. */
export const parseTokens = (value: string) => {
  const match = /^\s*([\d,_.]+)\s*([kKmM]?)\s*$/.exec(value);
  if (match === null) return undefined;
  const base = Number((match[1] ?? "").replaceAll(/[,_]/g, ""));
  const unit = (match[2] ?? "").toLowerCase();
  const tokens = Math.round(
    base * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1),
  );
  return Number.isFinite(tokens) && tokens >= 1 && tokens <= 100_000_000
    ? tokens
    : undefined;
};

/** A price field: undefined when blank or not an amount of 0 or more. */
export const parseAmount = (value: string) => {
  const amount = Number(value);
  return value.trim() === "" || !(amount >= 0) || !Number.isFinite(amount)
    ? undefined
    : amount;
};
