import type { FirstPartyPluginData } from "@dx/api";
import { screenTrustSentence } from "@dx/domain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthContext } from "../../../shared/auth/auth-context.js";
import {
  pluginBundlesQueryOptions,
  pluginBundleUpdatesKey,
} from "./plugin-bundle-queries.js";
import { firstPartyPluginsQueryOptions } from "./plugins-queries.js";
import { PluginsSettings } from "./plugins-settings.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const userId = "usr_test" as never;
const target = { scope: "personal" } as const;
const search = {
  id: "search",
  displayName: "Web search",
  description: "Web search.",
  capabilities: ["web.search", "web.read"],
  alwaysOn: false,
  providers: [
    {
      id: "exa",
      displayName: "Exa",
      capabilities: ["web.search", "web.read"],
      credentialLabel: "Exa API key",
    },
  ],
  enablement: null,
  configuration: null,
  inherited: { workspace: null, deployment: { providerId: null } },
  effective: { status: "no-provider" },
  personalOverridesAllowed: true,
} satisfies FirstPartyPluginData;
const speech = {
  ...search,
  id: "speech",
  displayName: "Dictation",
  effective: {
    status: "active",
    provider: { providerId: "exa", scope: "deployment" },
    capabilities: ["web.search"],
  },
} satisfies FirstPartyPluginData;

/** The page as the app shows it: inside a router, at `url`. */
const routerAt = (url: string) =>
  createRouter({
    routeTree: createRootRoute({
      component: () => <PluginsSettings onDirtyChange={() => undefined} />,
    }),
    history: createMemoryHistory({ initialEntries: [url] }),
  });

const render = async (url: string, queryClient: QueryClient) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const router = routerAt(url);
  await act(async () => {
    root.render(
      <AuthContext.Provider
        value={{
          identity: {
            id: userId,
            name: "Test User",
            email: "test@example.com",
          },
          logout: () => undefined,
        }}
      >
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AuthContext.Provider>,
    );
    await router.load();
  });
  return {
    container,
    unmount: async () => {
      await act(() => root.unmount());
      container.remove();
    },
  };
};

const code = {
  apiVersion: 1,
  host: "worker",
  entry: "dev.dxcode/index.js",
  modules: [
    { path: "dev.dxcode/index.js", bytes: 10, integrity: "a".repeat(64) },
  ],
  permissions: {
    hooks: ["tool.call"],
    network: ["api.example.com"],
    secrets: [],
    tools: [],
    ai: false,
  },
  settings: [],
} as const;

const manifest = {
  format: "agent-plugins",
  name: "com.acme.notes",
  displayName: "Notes",
  description: "Takes notes.",
  version: "1.1.0",
  skills: [],
  mcpServers: [],
  code,
  skipped: [],
} as const;

const installed = {
  id: "plg_00000000-0000-4000-8000-000000000001",
  scope: "personal",
  name: "com.acme.notes",
  displayName: "Notes",
  description: "Takes notes.",
  version: "1.0.0",
  enabled: true,
  source: {
    type: "github",
    repository: "acme/kit",
    ref: "main",
    path: "plugins/notes",
    commit: "7".repeat(40),
  },
  integrity: "b".repeat(64),
  skills: [],
  mcpServers: [],
  code,
  skipped: [],
  localMcpServers: [],
  installedAt: "2026-11-10T12:00:00.000Z",
  updatedAt: "2026-11-10T12:00:00.000Z",
} as const;

const seeded = (data: Record<string, unknown>) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(
    firstPartyPluginsQueryOptions(userId, target).queryKey,
    { scope: "personal", canUpdate: true, plugins: [], bundled: [] },
  );
  queryClient.setQueryData(pluginBundlesQueryOptions(userId, target).queryKey, {
    items: [],
    canMutate: true,
    ...data,
  } as never);
  return queryClient;
};

const buttons = (root: ParentNode, name: string) =>
  [...root.querySelectorAll("button")].filter(
    (button) => button.textContent?.trim() === name,
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Plugins settings", () => {
  it("opens a share link on the plugin's review, with its signer and what its code may reach", async () => {
    const queryClient = seeded({});
    queryClient.setQueryData(["plugin-share-preview", target, "t".repeat(43)], {
      manifest,
      source: {
        type: "share",
        linkId: "psl_00000000-0000-4000-8000-000000000001",
        label: "Shared by Ana",
      },
      integrity: "c".repeat(64),
      conflicts: [],
      signature: {
        fingerprint: "SHA256:9wmXe/075eN/BLBm95MuE0dI3/usDPjqnvGd1PfESjI",
        publicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN5S1Nx4sgD6QSU32YV2xVhjo30Q6BMPebhp7hLNB8mR",
        signer: { kind: "publisher", domain: "acme.com" },
      },
    });
    const page = await render(
      `/settings/plugins?share=${"t".repeat(43)}`,
      queryClient,
    );
    try {
      const dialog = document.querySelector(".plugin-bundle-dialog");
      expect(dialog?.textContent).toContain("Review Notes");
      expect(dialog?.textContent).toContain("Shared by Ana");
      expect(dialog?.textContent).toContain("Signed by acme.com");
      expect(dialog?.textContent).toContain("api.example.com");
      expect(buttons(document, "Install")).toHaveLength(1);
    } finally {
      await page.unmount();
    }
  });

  it("says on the review of a plugin with a screen that its screens run in the browser as the person", async () => {
    const queryClient = seeded({});
    queryClient.setQueryData(["plugin-share-preview", target, "s".repeat(43)], {
      manifest: {
        ...manifest,
        code: {
          ...code,
          screens: [
            {
              id: "oncall",
              title: "On-call schedule",
              module: "web/oncall.js",
              show: ["page"],
              mode: "frame",
              places: ["tab"],
              connect: [],
              allow: [],
            },
          ],
        },
      },
      source: {
        type: "share",
        linkId: "psl_00000000-0000-4000-8000-000000000002",
        label: "Shared by Ana",
      },
      integrity: "d".repeat(64),
      conflicts: [],
    });
    const page = await render(
      `/settings/plugins?share=${"s".repeat(43)}`,
      queryClient,
    );
    try {
      const note = document.querySelector(
        ".plugin-bundle-dialog [data-review-note='screens']",
      );
      expect(
        document.querySelector(".plugin-bundle-dialog")?.textContent,
      ).toContain(
        "Shows its On-call schedule screen, which runs its own code in your browser",
      );
      // In the list of what it can do, whatever the scope.
      expect(
        document.querySelector(".plugin-bundle-dialog")?.textContent,
      ).toContain(
        "Its screens run in the browser as whoever opens them, and can reach anything that person can in dx",
      );
      // A personal install's screens run as its person.
      expect(note?.textContent).toBe(screenTrustSentence("personal"));
      expect(screenTrustSentence("workspace")).toBe(
        "Its screens run in your members' browsers as them, and can reach anything they can in dx, including their personal Threads and other workspaces.",
      );
    } finally {
      await page.unmount();
    }
    // A plugin with no screen carries no such note.
    const plain = seeded({});
    plain.setQueryData(["plugin-share-preview", target, "t".repeat(43)], {
      manifest,
      source: {
        type: "share",
        linkId: "psl_00000000-0000-4000-8000-000000000001",
        label: "Shared by Ana",
      },
      integrity: "c".repeat(64),
      conflicts: [],
    });
    const other = await render(
      `/settings/plugins?share=${"t".repeat(43)}`,
      plain,
    );
    try {
      expect(
        document.querySelector(".plugin-bundle-dialog")?.textContent,
      ).toContain("Review Notes");
      expect(document.querySelector("[data-review-note='screens']")).toBeNull();
    } finally {
      await other.unmount();
    }
  });

  it("lists dx's proposal and opens its review link on the wider permissions", async () => {
    const proposal = {
      id: "apr_00000000-0000-4000-8000-000000000001",
      change: "update",
      name: "com.acme.notes",
      pluginId: installed.id,
      source: { ...installed.source, commit: "8".repeat(40) },
      integrity: "d".repeat(64),
      manifest,
      permissions: {
        widens: true,
        changes: [
          { permission: "network", added: ["api.other.com"], removed: [] },
        ],
      },
      skills: [],
      mcpServers: [],
      note: "1.1.0 adds a second API.",
      threadId: "thr_00000000-0000-4000-8000-000000000001",
      threadTitle: "Notes work",
      createdAt: "2026-11-10T12:00:00.000Z",
    };
    const page = await render(
      `/settings/plugins?proposal=${proposal.id}`,
      seeded({ items: [installed], proposals: [proposal] }),
    );
    try {
      expect(
        page.container.querySelector('[aria-label="Proposed by dx"]')
          ?.textContent,
      ).toContain("Update to 1.1.0");
      const dialog = document.querySelector(".plugin-bundle-dialog");
      expect(dialog?.textContent).toContain("Update Notes?");
      expect(dialog?.textContent).toContain("api.other.com");
      expect(dialog?.textContent).toContain(
        "This version does more than the one you allowed",
      );
      expect(buttons(document, "Approve and update")).toHaveLength(1);
    } finally {
      await page.unmount();
    }
  });

  it("shows a proposed update's kept values and settings needing a value on its approval", async () => {
    const proposal = {
      id: "apr_00000000-0000-4000-8000-000000000002",
      change: "update",
      name: "com.acme.notes",
      pluginId: installed.id,
      source: { ...installed.source, commit: "8".repeat(40) },
      integrity: "d".repeat(64),
      manifest,
      permissions: { widens: false, changes: [] },
      skills: [],
      mcpServers: [],
      settingsKept: [
        {
          key: "awsRoleArn",
          label: "AWS role",
          value: "arn:aws:iam::000000000000:role/notes-readonly",
        },
      ],
      settingsLosingValues: [{ key: "limit", label: "Limit", previous: "3" }],
      note: "1.1.0 drops the AWS role default.",
      threadId: "thr_00000000-0000-4000-8000-000000000001",
      threadTitle: "Notes work",
      createdAt: "2026-11-10T12:00:00.000Z",
    };
    const page = await render(
      `/settings/plugins?proposal=${proposal.id}`,
      seeded({ items: [installed], proposals: [proposal] }),
    );
    try {
      const dialog = document.querySelector(".plugin-bundle-dialog");
      expect(dialog?.textContent).toContain("Update Notes?");
      const kept = dialog?.querySelector(
        '[aria-label="Kept from the previous version"]',
      );
      expect(kept?.textContent).toContain("AWS role");
      expect(kept?.textContent).toContain(
        "arn:aws:iam::000000000000:role/notes-readonly",
      );
      const missing = dialog?.querySelector(
        '[aria-label="Settings to fill in"]',
      );
      expect(missing?.textContent).toContain("Today: 3");
      expect(dialog?.textContent).toContain(
        "This version gives AWS role no default, so updating saves the value it runs with today as its own.",
      );
      expect(dialog?.textContent).toContain(
        "After this update, Limit has no value",
      );
      expect(buttons(document, "Approve and update")).toHaveLength(1);
    } finally {
      await page.unmount();
    }
  });

  it("offers Update on a plugin whose source has a newer version", async () => {
    const queryClient = seeded({ items: [installed] });
    queryClient.setQueryData(pluginBundleUpdatesKey(userId, target), {
      items: [{ pluginId: installed.id, available: true }],
    });
    const page = await render("/settings/plugins", queryClient);
    try {
      const header = page.container.querySelector(".package-browser-header");
      expect(header?.textContent).toContain("Notes");
      expect(
        header?.querySelector('button[aria-label="Update Notes"]'),
      ).not.toBeNull();
    } finally {
      await page.unmount();
    }
  });

  /**
   * The row's Update with dx's preview and update routes faked: what the
   * preview says about settings, and whether Update was sent.
   */
  const quickUpdate = async (settings: Record<string, unknown>) => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const path = new URL(String(input), "https://dx.test").pathname;
      const base = `/v1/settings/personal/plugin-bundles/${installed.id}`;
      if (init?.method === "POST" && path === `${base}/update/preview`)
        return Response.json({
          status: "success",
          data: {
            manifest,
            source: { ...installed.source, commit: "8".repeat(40) },
            integrity: "d".repeat(64),
            conflicts: [],
            upToDate: false,
            permissions: { widens: false, changes: [] },
            skills: [],
            mcpServers: [],
            ...settings,
          },
        });
      if (init?.method === "POST" && path === `${base}/update`) {
        sent.push(path);
        return Response.json({
          status: "success",
          data: { ...installed, version: "1.1.0" },
        });
      }
      return Response.json({ status: "success", data: { items: [] } });
    });
    const queryClient = seeded({ items: [installed] });
    queryClient.setQueryData(pluginBundleUpdatesKey(userId, target), {
      items: [{ pluginId: installed.id, available: true }],
    });
    const page = await render("/settings/plugins", queryClient);
    const button = page.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Update Notes"]',
    );
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    await vi.waitFor(() =>
      expect(
        sent.length > 0 ||
          document.querySelector(".plugin-bundle-dialog") !== null,
      ).toBe(true),
    );
    return { page, sent };
  };

  it("updates in one click when the update only keeps settings' values", async () => {
    const { page, sent } = await quickUpdate({
      settingsKept: [
        {
          key: "awsRoleArn",
          label: "AWS role",
          value: "arn:aws:iam::000000000000:role/logs",
        },
      ],
    });
    try {
      expect(sent).toHaveLength(1);
      expect(document.querySelector(".plugin-bundle-dialog")).toBeNull();
    } finally {
      await page.unmount();
    }
  });

  it("opens the review instead of updating when a setting would be left with no value", async () => {
    const { page, sent } = await quickUpdate({
      settingsLosingValues: [{ key: "limit", label: "Limit", previous: "3" }],
    });
    try {
      expect(sent).toHaveLength(0);
      const dialog = document.querySelector(".plugin-bundle-dialog");
      expect(dialog?.textContent).toContain("Settings to fill in");
      expect(dialog?.textContent).toContain("Today: 3");
      expect(dialog?.textContent).toContain(
        "After this update, Limit has no value",
      );
    } finally {
      await page.unmount();
    }
  });

  it("offers Set up instead of an on switch for a plugin that needs a key", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      firstPartyPluginsQueryOptions(userId, target).queryKey,
      {
        scope: "personal",
        canUpdate: true,
        plugins: [search, speech],
        bundled: [],
      },
    );
    queryClient.setQueryData(
      pluginBundlesQueryOptions(userId, target).queryKey,
      { items: [], canMutate: false },
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(() =>
        root.render(
          <AuthContext.Provider
            value={{
              identity: {
                id: userId,
                name: "Test User",
                email: "test@example.com",
              },
              logout: () => undefined,
            }}
          >
            <QueryClientProvider client={queryClient}>
              <RouterProvider router={routerAt("/settings/plugins")} />
            </QueryClientProvider>
          </AuthContext.Provider>,
        ),
      );
      const row = (name: string) =>
        [...container.querySelectorAll(".first-party-plugin-row")].find(
          (element) => element.querySelector("strong")?.textContent === name,
        );
      const searchRow = row("Web search");
      expect(searchRow?.textContent).toContain("Needs an API key");
      // No switch claims the plugin is on while it cannot work.
      expect(searchRow?.querySelector(".dx-switch")).toBeNull();
      const setUp = [...(searchRow?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent?.trim() === "Set up",
      );
      expect(setUp).toBeDefined();
      // A working plugin keeps its switch.
      expect(row("Dictation")?.querySelector(".dx-switch")).not.toBeNull();
      await act(async () => setUp?.click());
      expect(
        document.querySelector('input[aria-label="Exa API key"]'),
      ).not.toBeNull();
    } finally {
      await act(() => root.unmount());
      container.remove();
    }
  });
});
