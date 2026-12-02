// Whether a failure means D1 was briefly unreachable rather than a bug.
//
// D1 reports these only in its error messages, listed in Cloudflare's "Debug
// D1" page as "retry the operation". D1 already retries read-only queries up
// to twice before throwing one, so by then the outage has lasted seconds and
// another attempt here would only add to the wait. `@effect/sql-d1` wraps
// the error under its own message a few `cause` links down; raw `D1Database`
// calls throw it directly, and Core's `PersistenceUnavailable` keeps it as
// its cause. Every shape matches; any other failure, such as a bug in a
// query, does not.
const UNAVAILABLE =
  /^D1_ERROR: .*(Network connection lost|internal error|storage caused object to be reset|reset because its code was updated|Replica disconnected from primary|overloaded)/i;

export const isD1Unavailable = (cause: unknown): boolean => {
  const seen = new Set<unknown>();
  let current = cause;
  while (
    typeof current === "object" &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    const { message } = current as { message?: unknown };
    if (typeof message === "string" && UNAVAILABLE.test(message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
};
