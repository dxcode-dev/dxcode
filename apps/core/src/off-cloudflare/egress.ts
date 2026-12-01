import {
  addressAllowed,
  addressBytes,
  type EgressAllowList,
} from "./allow-list.js";
import {
  detectPlatform,
  loadOffCloudflareSettings,
  type OffCloudflareBindings,
} from "./settings.js";

/**
 * Off Cloudflare, a URL a person supplies (a plugin's fetch host or
 * listener, an MCP server, a model endpoint, a push endpoint, a skill
 * source) could name a private, loopback, link-local, or metadata address
 * inside the company's network. `egressFetch` is `fetch` for those URLs:
 *
 * - On Cloudflare Workers it is `fetch`, unchanged: Workers have no private
 *   network to reach.
 * - On OpenOrange it resolves the name itself, refuses any non-public
 *   address unless the operator allows it (`DX_EGRESS_ALLOWED_HOSTS`), and
 *   connects to the address it checked (Node's `lookup` hook), so DNS cannot
 *   change between the check and the connection. Each redirect it follows
 *   is a new request through the same check.
 *
 * A WebSocket upgrade cannot go through Node's HTTP client and still give
 * Workers' `response.webSocket`, so it is checked by resolving the name
 * first and then handed to the platform's `fetch`: a name that changes its
 * answer between the two can still slip past. wiki/running-dx-off-cloudflare.md
 * says so and names the network rule that closes it.
 */

export class EgressRefused extends Error {
  readonly code = "EGRESS_PRIVATE_ADDRESS";
  constructor(readonly host: string) {
    super(
      `dx did not connect to ${host}: it is a private, loopback, link-local, or metadata address. A deployment operator can allow it with DX_EGRESS_ALLOWED_HOSTS.`,
    );
    this.name = "EgressRefused";
  }
}

type LookupAddress = { address: string; family: number };
type LookupCallback = (
  error: Error | null,
  address?: string | LookupAddress[],
  family?: number,
) => void;
export type Resolver = (host: string) => Promise<LookupAddress[]>;

const systemResolver: Resolver = async (host) => {
  const dns = await import("node:dns/promises");
  return dns.lookup(host, { all: true, verbatim: true });
};

const unbracket = (host: string) => host.replace(/^\[|\]$/g, "").toLowerCase();

/** Every address of `host`, or EgressRefused if any one is not allowed. */
export const checkedAddresses = async (
  host: string,
  allow: EgressAllowList,
  resolve: Resolver = systemResolver,
): Promise<LookupAddress[]> => {
  const name = unbracket(host);
  if (addressBytes(name) !== undefined) {
    if (!addressAllowed(name, name, allow)) throw new EgressRefused(name);
    return [{ address: name, family: name.includes(":") ? 6 : 4 }];
  }
  const addresses = await resolve(name);
  // One private answer refuses the name: a client could be handed either.
  if (
    addresses.length === 0 ||
    addresses.some(({ address }) => !addressAllowed(name, address, allow))
  )
    throw new EgressRefused(name);
  return addresses;
};

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

/**
 * `fetch` over Node's HTTP client, connecting only to checked addresses.
 * Runs only on OpenOrange, where `node:http` is Node's own.
 */
export const pinnedFetch = async (
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  allow: EgressAllowList,
  resolve: Resolver = systemResolver,
): Promise<Response> => {
  let request = new Request(input, init);
  const mode = request.redirect;
  let body: ArrayBuffer | undefined =
    request.body === null ? undefined : await request.arrayBuffer();
  for (let hop = 0; ; hop += 1) {
    const url = new URL(request.url);
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new TypeError(`fetch cannot reach ${url.protocol} URLs.`);
    // An IP literal never reaches the lookup hook, so it is checked here.
    await checkedAddresses(url.hostname, allow, resolve);
    const response = await nodeRequest(url, request, body, allow, resolve);
    if (!REDIRECTS.has(response.status) || mode === "manual") return response;
    if (mode === "error")
      throw new TypeError(`fetch refused a redirect from ${url.origin}.`);
    const location = response.headers.get("location");
    if (location === null) return response;
    if (hop >= MAX_REDIRECTS) throw new TypeError("fetch: too many redirects.");
    await response.body?.cancel();
    const next = new URL(location, url);
    const toGet =
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) &&
        request.method === "POST");
    const headers = new Headers(request.headers);
    if (next.origin !== url.origin) {
      headers.delete("authorization");
      headers.delete("cookie");
    }
    if (toGet) {
      body = undefined;
      headers.delete("content-type");
      headers.delete("content-length");
    }
    request = new Request(next, {
      method: toGet ? "GET" : request.method,
      headers,
      redirect: mode,
      signal: request.signal,
    });
  }
};

const nodeRequest = async (
  url: URL,
  request: Request,
  body: ArrayBuffer | undefined,
  allow: EgressAllowList,
  resolve: Resolver,
): Promise<Response> => {
  const http =
    url.protocol === "https:"
      ? await import("node:https")
      : await import("node:http");
  const { Readable } = await import("node:stream");
  const lookup = (
    host: string,
    options: { all?: boolean } | number,
    callback: LookupCallback,
  ) => {
    checkedAddresses(host, allow, resolve).then(
      (addresses) => {
        const first = addresses[0];
        if (typeof options === "object" && options.all)
          callback(null, addresses);
        else callback(null, first?.address, first?.family);
      },
      (error: Error) => callback(error),
    );
  };
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return new Promise<Response>((settle, fail) => {
    const outgoing = http.request(
      url,
      {
        method: request.method,
        headers,
        lookup: lookup as never,
        signal: request.signal,
      },
      (incoming) => {
        const responseHeaders = new Headers();
        const raw = incoming.rawHeaders;
        for (let index = 0; index + 1 < raw.length; index += 2)
          responseHeaders.append(raw[index] ?? "", raw[index + 1] ?? "");
        const status = incoming.statusCode ?? 502;
        const empty =
          request.method === "HEAD" || status === 204 || status === 304;
        if (empty) incoming.resume();
        settle(
          new Response(
            empty
              ? null
              : (Readable.toWeb(incoming) as unknown as ReadableStream),
            {
              status,
              statusText: incoming.statusMessage ?? "",
              headers: responseHeaders,
            },
          ),
        );
      },
    );
    outgoing.on("error", fail);
    if (body !== undefined) outgoing.write(Buffer.from(body));
    outgoing.end();
  });
};

const upgradesToWebSocket = (input: RequestInfo | URL, init?: RequestInit) =>
  new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  )
    .get("upgrade")
    ?.toLowerCase() === "websocket";

const offCloudflareBindings = async (): Promise<OffCloudflareBindings> =>
  (await import("cloudflare:workers")).env as OffCloudflareBindings;

/**
 * `fetch` for URLs people supply. On Cloudflare Workers it is `fetch`;
 * on OpenOrange it refuses private addresses (see the top of this file).
 */
export const egressFetch: typeof fetch = async (input, init) => {
  if (detectPlatform() === "cloudflare") return fetch(input, init);
  const settings = loadOffCloudflareSettings(await offCloudflareBindings());
  if (!settings.valid) throw new TypeError(settings.problem);
  if (settings.platform === "cloudflare") return fetch(input, init);
  if (upgradesToWebSocket(input, init)) {
    const url = new URL(input instanceof Request ? input.url : String(input));
    await checkedAddresses(url.hostname, settings.egressAllowList);
    return fetch(input, init);
  }
  return pinnedFetch(input, init, settings.egressAllowList);
};
