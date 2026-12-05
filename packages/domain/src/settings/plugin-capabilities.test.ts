import { describe, expect, it } from "vitest";
import { pluginPermissionChangeText } from "./plugin-capabilities.js";

// An update that adds a screen to an install already reviewed must say,
// wherever its changes are listed (the update review, an agent's update
// card), that the screen runs as whoever opens it, not only that it shows.
describe("an update's changes", () => {
  it("says a new screen runs as whoever opens it", () => {
    expect(
      pluginPermissionChangeText("views", "Screen: On-call schedule"),
    ).toBe(
      "Screen: On-call schedule. Its screens run in the browser as whoever opens them, and can reach anything that person can in dx, including their personal Threads and other workspaces",
    );
    // A data view is only drawn by dx.
    expect(pluginPermissionChangeText("views", "View: Log Watch (page)")).toBe(
      "View: Log Watch (page)",
    );
  });
});
