// React rendering tests run here, compiled by the app's own plugins (React
// Compiler included) in headless Chromium. Name them `*.browser.test.tsx`.
// Pure logic stays in the root node project.
//
// Chromium is the Playwright 1.55 headless shell (build 1193). Install it once
// with `pnpm --filter @dx/web exec playwright install chromium-headless-shell`,
// or point DX_TEST_CHROMIUM at another Chromium binary.
import { createHash } from "node:crypto";
import { playwright } from "@vitest/browser-playwright";
import type { BrowserContext } from "playwright";
import { configDefaults, defineProject } from "vitest/config";
import { appPlugins } from "./vite.config.js";

const root = import.meta.dirname;

// Two checkouts running at once must not fight over Vitest's fixed default
// port, so each checkout gets its own in 41000-48999. Vitest still moves to
// the next free port when two runs share a checkout.
const checkoutPort =
  41_000 + (createHash("sha256").update(root).digest().readUInt32BE(0) % 8000);

// Vitest mocks modules with Playwright routes: each file's `vi.mock` turns
// Chromium's request interception on, and its cleanup turns it off again.
// With that switching, a page's module requests sometimes stayed pending
// forever and the run hung on the next file's import (#1241). A route that
// lasts the whole context keeps interception on; mock routes, added later,
// still answer first.
const chromium = playwright({
  launchOptions: {
    executablePath: process.env.DX_TEST_CHROMIUM || undefined,
    // Tests must not reach the network; only the test server resolves.
    args: [
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ],
  },
});
const createProvider = chromium.providerFactory;
chromium.providerFactory = (project) => {
  const provider = createProvider(project) as ReturnType<
    typeof createProvider
  > & {
    createContext?: (...args: unknown[]) => Promise<BrowserContext>;
  };
  const createContext = provider.createContext?.bind(provider);
  if (createContext === undefined)
    throw new Error(
      "@vitest/browser-playwright no longer has createContext; move the always-on route in vitest.browser.config.ts.",
    );
  const routed = new WeakSet<BrowserContext>();
  provider.createContext = async (...args) => {
    const context = await createContext(...args);
    if (!routed.has(context)) {
      routed.add(context);
      await context.route(
        () => true,
        (route) => route.continue(),
      );
    }
    return context;
  };
  return provider;
};

/**
 * Files that put the tab in a phone's touch mode with CDP touch emulation.
 * Turning it on or off leaves headless Chrome with no hover-capable pointer
 * (`hover: none`) for the rest of the tab's life, and test files take turns
 * in a tab, so a hover-only control such as a message's ⋯ then never shows
 * for whichever file comes next. They run in their own project and browser.
 */
export const touchScreenTests = [
  "src/features/artifacts/editor/artifact-editor-selection.browser.test.tsx",
  "src/features/projects/project-phone-title.browser.test.tsx",
  "src/features/spaces/space-page.browser.test.tsx",
  "src/features/threads/changes/changes-phone-range.browser.test.tsx",
  "src/features/threads/files/file-editor-phone.browser.test.tsx",
  "src/features/threads/new-thread-phone-composer.browser.test.tsx",
  "src/features/threads/transcript-selection-phone.browser.test.tsx",
];

/** How long a browser test waits for a condition by default. */
const BROWSER_WAIT_MS = 5_000;

export const browserProject = ({
  name,
  include,
  exclude = [],
  port,
}: {
  readonly name: string;
  readonly include: string[];
  readonly exclude?: string[];
  readonly port: number;
}) =>
  defineProject({
    root,
    plugins: appPlugins(),
    define: { "import.meta.env.DX_ENV": JSON.stringify("") },
    // Vitest's importOriginal keeps only the default export of a pre-bundled
    // ESM dependency, so a mock that spreads react-markdown loses its named
    // exports. Serving it unbundled keeps every export; its CommonJS
    // dependencies still need pre-bundling.
    optimizeDeps: {
      exclude: ["react-markdown"],
      include: [
        "react-markdown > hast-util-to-jsx-runtime > style-to-js",
        "react-markdown > remark-parse > unified > extend",
        "react-markdown > remark-parse > mdast-util-from-markdown > micromark > debug",
      ],
    },
    test: {
      name,
      include,
      exclude: [...configDefaults.exclude, ...exclude],
      setupFiles: ["./src/testing/browser-test-setup.ts"],
      // Waits for what renders eventually, such as a component whose chunk
      // loads on first use, get 5 s inside a test's 15 s, not 1 s. Every test
      // file loads the app's chunks cold and unbundled in its own frame; on
      // a loaded four-core release runner a first load passed 1 s, and
      // tests failed waiting for code, not for behavior. A wait still ends
      // as soon as its condition holds (browser-test-setup.ts does the same
      // for vi.waitFor and vi.waitUntil).
      expect: { poll: { timeout: BROWSER_WAIT_MS } },
      // Chromium running beside the node tests starved their timing-sensitive
      // cases on a four-core machine, so this project runs after them.
      sequence: { groupOrder: 1 },
      browser: {
        enabled: true,
        headless: true,
        screenshotFailures: false,
        // Vitest's default 414px frame is a phone; tests that want the phone
        // layout ask for it.
        viewport: { width: 1280, height: 800 },
        api: { host: "127.0.0.1", port },
        provider: chromium,
        instances: [{ browser: "chromium" }],
        // A page sends its latest console lines, so a test file stuck past
        // every timeout still shows where it stopped (StuckTestRecorder in
        // the root vitest.config.mts reads them from the global object).
        commands: {
          dxConsoleTail: (context, lines: string[]) => {
            if (context.testPath === undefined) return;
            const holder = globalThis as {
              __dxConsoleTails?: Map<string, string[]>;
            };
            holder.__dxConsoleTails ??= new Map();
            holder.__dxConsoleTails.set(context.testPath, lines);
          },
        },
      },
    },
  });

export default browserProject({
  name: "web-browser",
  include: ["src/**/*.browser.test.{ts,tsx}"],
  exclude: touchScreenTests,
  port: checkoutPort,
});
