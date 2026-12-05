// "New shell" off is today's shell, with nothing more to load: no request
// for the person's Experimental switches and no dock chunk. On, the dock
// draws, still with no such request: the switch comes in the settings
// context the shell already reads (Settings → Experimental, `newShell`).

import type { UserId } from "@dx/domain";
import { QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const dockChunk = vi.hoisted(() => ({ loaded: false }));

vi.mock("../../shared/use-mobile.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/use-mobile.js")>()),
  useMobile: () => false,
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Outlet: () => <p>Page</p>,
  useNavigate: () => () => undefined,
}));
vi.mock("./app-sidebar.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-sidebar.js")>()),
  AppSidebar: () => <aside className="product-sidebar">Threads</aside>,
}));
// The dock's own chunk: this factory runs only when the shell imports it.
vi.mock("./product-dock.js", async (importOriginal) => {
  dockChunk.loaded = true;
  return {
    ...(await importOriginal<typeof import("./product-dock.js")>()),
    ProductDock: () => <nav aria-label="Dock">Dock</nav>,
  };
});

import { AuthContext } from "../../shared/auth/auth-context.js";
import { createQueryClient } from "../../shared/query/query-client.js";
import { ProductShell } from "./product-shell.js";
import { ensureProductShellData } from "./sidebar-width.js";

const userId = "usr_new_shell" as UserId;
let root: Root | undefined;

afterEach(async () => {
  await React.act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  dockChunk.loaded = false;
});

/**
 * A server that answers the sidebar layout and the settings context, with
 * "New shell" as given, and records every request. Every other call hangs,
 * as an unanswered request would.
 */
const fakeServer = (newShell: boolean) => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo) => {
    const url = new URL(String(input), location.href).pathname;
    requests.push(url);
    if (url === "/v1/sidebar-layout")
      return Response.json({ status: "success", data: { entries: [] } });
    if (url === "/v1/settings/personal")
      return Response.json({
        status: "success",
        data: {
          activeScope: "personal",
          dictationAvailable: false,
          ...(newShell ? { newShell } : {}),
        },
      });
    return new Promise<Response>(() => {});
  });
  return requests;
};

/** Loads the shell as the product route does, then mounts it. */
const load = async () => {
  const client = createQueryClient();
  const before = performance.now();
  await ensureProductShellData(client, userId);
  const waited = performance.now() - before;
  const container = document.body.appendChild(document.createElement("div"));
  container.style.width = "1440px";
  container.style.height = "900px";
  root = createRoot(container);
  await React.act(() =>
    root?.render(
      <QueryClientProvider client={client}>
        <AuthContext
          value={{
            identity: { id: userId, name: "Test", email: "t@dx.test" },
            logout: () => undefined,
          }}
        >
          <ProductShell />
        </AuthContext>
      </QueryClientProvider>,
    ),
  );
  await React.act(() => new Promise((resolve) => setTimeout(resolve, 400)));
  return { waited };
};

it("with New shell off, asks for no Experimental switches and loads no dock", async () => {
  const requests = fakeServer(false);
  const { waited } = await load();

  expect(document.querySelector(".product-sidebar")).not.toBeNull();
  expect(document.querySelector('nav[aria-label="Dock"]')).toBeNull();
  expect(dockChunk.loaded).toBe(false);
  expect(requests.filter((url) => url.includes("experimental"))).toEqual([]);
  // The route waits for the sidebar layout alone, as on main.
  expect(requests).toContain("/v1/settings/personal");
  expect(waited).toBeLessThan(100);
});

it("with New shell on, draws the dock from the settings context alone", async () => {
  const requests = fakeServer(true);
  await load();

  await expect
    .poll(() => document.querySelector('nav[aria-label="Dock"]'))
    .not.toBeNull();
  expect(dockChunk.loaded).toBe(true);
  expect(requests.filter((url) => url.includes("experimental"))).toEqual([]);
});
