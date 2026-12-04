import type { PluginBundleSettingData } from "@dx/api";
import type { PluginId } from "@dx/domain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { pluginBundleSettingsQueryOptions } from "./plugin-bundle-queries.js";
import { PluginBundleSettingsForm } from "./plugin-bundle-settings-form.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const target = { scope: "personal" } as const;
const pluginId = "plg_00000000-0000-4000-8000-000000000001" as PluginId;
const api = "prj_7a3c1e2b-4d5f-4a6b-8c9d-000000000002";
const web = "prj_7a3c1e2b-4d5f-4a6b-8c9d-000000000001";

const render = async (settings: ReadonlyArray<PluginBundleSettingData>) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(
    pluginBundleSettingsQueryOptions(target, pluginId).queryKey,
    settings,
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PluginBundleSettingsForm
          target={target}
          pluginId={pluginId}
          canMutate
        />
      </QueryClientProvider>,
    );
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
};

describe("Plugin settings form", () => {
  it("offers a Project setting the Projects dx listed for the install, and saving becomes possible once one is picked", async () => {
    const page = await render([
      {
        key: "home",
        label: "Project for new Threads",
        type: "project",
        required: false,
        options: [
          { value: api, label: "api-server" },
          { value: web, label: "web" },
        ],
      },
    ]);
    try {
      const select = page.container.querySelector<HTMLSelectElement>(
        'select[aria-label="Project for new Threads"]',
      );
      expect(select).not.toBeNull();
      expect(
        [...(select?.options ?? [])].map(({ value, text }) => [value, text]),
      ).toEqual([
        ["", "No Project"],
        [api, "api-server"],
        [web, "web"],
      ]);
      expect(select?.value).toBe("");
      const save = () =>
        [...page.container.querySelectorAll("button")].find(
          (button) => button.textContent === "Save settings",
        );
      expect(save()?.disabled).toBe(true);
      await act(async () => {
        if (select === null) return;
        select.value = web;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(select?.value).toBe(web);
      expect(save()?.disabled).toBe(false);
    } finally {
      await page.unmount();
    }
  });

  it("shows a saved Project as picked", async () => {
    const page = await render([
      {
        key: "home",
        label: "Project for new Threads",
        type: "project",
        required: false,
        value: api,
        options: [{ value: api, label: "api-server" }],
      },
    ]);
    try {
      expect(
        page.container.querySelector<HTMLSelectElement>("select")?.value,
      ).toBe(api);
    } finally {
      await page.unmount();
    }
  });
});
