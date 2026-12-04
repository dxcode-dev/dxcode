import type { AppEntry } from "@dx/api";

/**
 * Answers `GET /v1/apps` for one story: with these apps, never ("pending"),
 * or with the route's 503 ("error"). Returns the restore.
 */
export const answerApps =
  (answer: ReadonlyArray<AppEntry> | "pending" | "error") => () => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
        window.location.origin,
      );
      if (url.pathname !== "/v1/apps") return original(input, init);
      if (answer === "pending") return new Promise<Response>(() => undefined);
      if (answer === "error")
        return Response.json(
          {
            status: "error",
            data: {
              code: "APPS_UNAVAILABLE",
              message: "Apps are unavailable.",
              requestId: "req",
            },
          },
          { status: 503 },
        );
      return Response.json({ status: "success", data: { apps: answer } });
    };
    return () => {
      window.fetch = original;
    };
  };
