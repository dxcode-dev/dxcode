import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEgressAllowList } from "./allow-list.js";
import { EgressRefused, pinnedFetch, type Resolver } from "./egress.js";

// Ways the guard could fail, each checked below against a real local server:
// an IP literal skips DNS; a name resolves to a private address; one of several
// answers is private; the connection goes somewhere other than the checked
// address; a redirect leads to a private host; the allow list lets through
// more, or less, than it names.

let server: Server;
let port = 0;
let hits = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    hits += 1;
    if (request.url === "/redirect-private") {
      response.writeHead(302, {
        location: `http://private.test:${port}/ok`,
      });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`ok ${request.method} ${request.headers.host}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  port = typeof address === "object" && address !== null ? address.port : 0;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const none = parseEgressAllowList("");
const answers =
  (table: Record<string, string[]>): Resolver =>
  async (host) =>
    (table[host] ?? []).map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));

const refusedWithoutConnecting = async (request: Promise<Response>) => {
  const before = hits;
  await expect(request).rejects.toBeInstanceOf(EgressRefused);
  expect(hits).toBe(before);
};

describe("egress guard off Cloudflare", () => {
  if (none === undefined) throw new Error("empty allow list must parse");

  it("refuses loopback, private, and metadata addresses without connecting", async () => {
    await refusedWithoutConnecting(
      pinnedFetch(`http://127.0.0.1:${port}/`, undefined, none),
    );
    await refusedWithoutConnecting(
      pinnedFetch(
        `http://metadata.test:${port}/`,
        undefined,
        none,
        answers({ "metadata.test": ["169.254.169.254"] }),
      ),
    );
    await refusedWithoutConnecting(
      pinnedFetch(
        `http://mixed.test:${port}/`,
        undefined,
        none,
        answers({ "mixed.test": ["93.184.215.14", "10.0.0.7"] }),
      ),
    );
  });

  it("connects to the address it checked, for an allowed internal host", async () => {
    const allow = parseEgressAllowList("*.corp.test");
    if (allow === undefined) throw new Error("allow list must parse");
    // Only the guard's own lookup knows this name, so a 200 proves the
    // connection went to the checked address.
    const response = await pinnedFetch(
      `http://git.corp.test:${port}/`,
      { method: "POST", body: "x" },
      allow,
      answers({ "git.corp.test": ["127.0.0.1"] }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`ok POST git.corp.test:${port}`);
  });

  it("allows an address range and nothing outside it", async () => {
    const allow = parseEgressAllowList("127.0.0.0/8");
    if (allow === undefined) throw new Error("allow list must parse");
    expect(
      (await pinnedFetch(`http://127.0.0.1:${port}/`, undefined, allow)).status,
    ).toBe(200);
    await refusedWithoutConnecting(
      pinnedFetch(
        `http://other.test:${port}/`,
        undefined,
        allow,
        answers({ "other.test": ["10.0.0.1"] }),
      ),
    );
  });

  it("checks every redirect it follows and returns manual ones as they are", async () => {
    const allow = parseEgressAllowList("start.test");
    if (allow === undefined) throw new Error("allow list must parse");
    const resolve = answers({
      "start.test": ["127.0.0.1"],
      "private.test": ["127.0.0.1"],
    });
    const url = `http://start.test:${port}/redirect-private`;
    await expect(
      pinnedFetch(url, undefined, allow, resolve),
    ).rejects.toBeInstanceOf(EgressRefused);
    const manual = await pinnedFetch(
      url,
      { redirect: "manual" },
      allow,
      resolve,
    );
    expect(manual.status).toBe(302);
  });

  it("rejects an allow list entry it cannot read", () => {
    expect(parseEgressAllowList("git.corp.test, 10.0.0.0/8")).toBeDefined();
    expect(parseEgressAllowList("10.0.0.0/33")).toBeUndefined();
    expect(parseEgressAllowList("http://git.corp.test")).toBeUndefined();
  });
});
