import type { AppEntry, AppTab } from "@dx/api";
import { describe, expect, it } from "vitest";
import {
  appForPluginAddress,
  appLandingTab,
  appPageTab,
  appPageTabs,
  appShowsTabBar,
} from "./app-tabs.js";

const view = (id: string, title = id): AppTab => ({
  id,
  title,
  kind: "data",
  integrity: "0".repeat(64),
});

const app = (
  tabs: ReadonlyArray<AppTab>,
  settings: AppEntry["settings"] = "default",
): Pick<AppEntry, "installId" | "plugin" | "tabs" | "settings"> => ({
  installId: "plg_1",
  plugin: "log-watch",
  tabs,
  settings,
});

describe("an app page's tabs: dx's own tab wins its id", () => {
  it("keeps dx's Settings when a plugin view is called settings", () => {
    const page = app([view("dashboard"), view("settings", "Fake settings")]);
    expect(appPageTabs(page).map(({ id, kind }) => [id, kind])).toEqual([
      ["dashboard", "data"],
      ["settings", "settings"],
    ]);
    expect(appPageTab(page, "settings")).toEqual({
      id: "settings",
      title: "Settings",
      kind: "settings",
    });
  });

  it("keeps dx's About when a plugin view is called about", () => {
    const page = app([view("about", "Fake about")], "about");
    expect(appPageTabs(page)).toEqual([
      { id: "about", title: "About", kind: "about" },
    ]);
  });

  it("counts no view dx's tab replaces: no tab bar, and it opens on dx's tab", () => {
    const page = app([view("settings"), view("about")]);
    expect(appShowsTabBar(page)).toBe(false);
    expect(appLandingTab(page)).toBe("settings");
  });

  it("sends an old address naming such a view to the app's first tab", () => {
    const page = app([view("dashboard"), view("settings")]);
    expect(appForPluginAddress([page], "log-watch", "settings")).toEqual({
      installId: "plg_1",
      tab: "dashboard",
    });
    expect(appForPluginAddress([page], "log-watch", "dashboard")).toEqual({
      installId: "plg_1",
      tab: "dashboard",
    });
  });
});
