import type { MiddlewareHandler } from "hono";
import type { AppEnv, Bindings } from "../http/types.js";
import { offCloudflareLogger } from "../logging.js";
import { loadOffCloudflareSettings } from "./settings.js";

/**
 * Off Cloudflare (OpenOrange), Core serves the Web app's static assets
 * itself, with the package's `_headers` and `_redirects` rules: OpenOrange
 * serves assets but applies neither file, so a document would lose its
 * Content Security Policy. The deployment routes every request to Core first
 * (`assets.run_worker_first: true`), and this middleware then does what
 * Cloudflare's asset router does: redirects, then a matching file with its
 * headers, then the Worker. Paths Cloudflare runs the Worker first for keep
 * going straight to Core's routes. On Cloudflare Workers it does nothing.
 *
 * The rules come from `/_dx-static-rules.json`, a copy of both files the
 * production package writes (scripts/production-package.mjs), because
 * OpenOrange does not serve `_headers` or `_redirects` themselves.
 */

export const STATIC_RULES_PATH = "/_dx-static-rules.json";

/** Cloudflare runs the Worker first for these (alchemy.run.ts). */
const WORKER_FIRST = /^\/(?:api\/|v1(?:\/|$))|^\/(?:healthz|readyz)$/;

interface HeaderRule {
  readonly pattern: RegExp;
  readonly detach: readonly string[];
  readonly set: readonly (readonly [string, string])[];
}

interface RedirectRule {
  readonly pattern: RegExp;
  readonly names: readonly string[];
  readonly to: string;
  readonly status: number;
}

export interface StaticRules {
  readonly headers: readonly HeaderRule[];
  readonly redirects: readonly RedirectRule[];
}

const NO_RULES: StaticRules = { headers: [], redirects: [] };

/** A `_headers` or `_redirects` path pattern: `*` is a splat, `:name` a segment. */
const compile = (pattern: string) => {
  const names: string[] = [];
  const source = pattern
    .split(/(\*|:[A-Za-z]\w*)/)
    .map((part) => {
      if (part === "*") {
        names.push("splat");
        return "(.*)";
      }
      if (/^:[A-Za-z]\w*$/.test(part)) {
        names.push(part.slice(1));
        return "([^/]+)";
      }
      return part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return { pattern: new RegExp(`^${source}$`), names };
};

/** Cloudflare's `_headers` format: a path line, then indented header lines. */
export const parseHeaderRules = (text: string): HeaderRule[] => {
  const rules: HeaderRule[] = [];
  let current:
    | { pattern: RegExp; detach: string[]; set: [string, string][] }
    | undefined;
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      // A rule for a full URL (another host) does not apply to Core's paths;
      // its header lines are skipped with it.
      current = line.startsWith("/")
        ? { ...compile(line.trim()), detach: [], set: [] }
        : undefined;
      if (current !== undefined) rules.push(current);
      continue;
    }
    if (current === undefined) continue;
    const entry = line.trim();
    if (entry.startsWith("!")) {
      current.detach.push(entry.slice(1).trim().toLowerCase());
      continue;
    }
    const colon = entry.indexOf(":");
    if (colon > 0)
      current.set.push([
        entry.slice(0, colon).trim().toLowerCase(),
        entry.slice(colon + 1).trim(),
      ]);
  }
  return rules;
};

/** Cloudflare's `_redirects` format: `from to [status]` per line. */
export const parseRedirectRules = (text: string): RedirectRule[] =>
  text.split("\n").flatMap((line) => {
    const [from, to, status] = line.trim().split(/\s+/);
    if (from === undefined || to === undefined || !from.startsWith("/"))
      return [];
    return [{ ...compile(from), to, status: Number(status ?? 302) || 302 }];
  });

/** Every header the rules give `pathname`, as Cloudflare combines them. */
export const headersFor = (
  rules: StaticRules,
  pathname: string,
): Map<string, string> => {
  const headers = new Map<string, string>();
  for (const rule of rules.headers) {
    if (!rule.pattern.test(pathname)) continue;
    for (const name of rule.detach) headers.delete(name);
    for (const [name, value] of rule.set) {
      const previous = headers.get(name);
      headers.set(
        name,
        previous === undefined ? value : `${previous}, ${value}`,
      );
    }
  }
  return headers;
};

/** Where the rules send `url`, or undefined when no rule matches. */
export const redirectFor = (
  rules: StaticRules,
  url: URL,
): { readonly location: string; readonly status: number } | undefined => {
  for (const rule of rules.redirects) {
    const match = rule.pattern.exec(url.pathname);
    if (match === null) continue;
    let location = rule.to;
    rule.names.forEach((name, index) => {
      location = location.replaceAll(`:${name}`, match[index + 1] ?? "");
    });
    return { location, status: rule.status };
  }
  return undefined;
};

export const withRules = (
  response: Response,
  rules: StaticRules,
  pathname: string,
): Response => {
  const headers = headersFor(rules, pathname);
  if (headers.size === 0) return response;
  const ruled = new Response(response.body, response);
  for (const [name, value] of headers) ruled.headers.set(name, value);
  return ruled;
};

let loading: Promise<StaticRules> | undefined;

const loadRules = (assets: Fetcher, origin: string): Promise<StaticRules> => {
  loading ??= (async () => {
    const response = await assets.fetch(new URL(STATIC_RULES_PATH, origin));
    if (!response.ok) {
      await response.body?.cancel();
      offCloudflareLogger.warn(
        "The static assets have no _dx-static-rules.json, so documents are served without the package's _headers and _redirects rules. Deploy a production package built by scripts/production-package.mjs.",
        { event: "off_cloudflare_static_rules_missing" },
      );
      return NO_RULES;
    }
    const body = (await response.json()) as {
      readonly headers?: unknown;
      readonly redirects?: unknown;
    };
    return {
      headers:
        typeof body.headers === "string" ? parseHeaderRules(body.headers) : [],
      redirects:
        typeof body.redirects === "string"
          ? parseRedirectRules(body.redirects)
          : [],
    };
  })();
  // A failed read is not kept: the next request reads again.
  loading.catch(() => {
    loading = undefined;
  });
  return loading;
};

const offCloudflareAssets = (bindings: Bindings): Fetcher | undefined => {
  const assets = bindings.ASSETS;
  if (assets === undefined) return undefined;
  const settings = loadOffCloudflareSettings(bindings);
  return settings.valid && settings.platform === "openorange"
    ? assets
    : undefined;
};

/**
 * The assets binding the rest of Core reads files through. Off Cloudflare
 * each file it answers carries the package's `_headers` rules, as Cloudflare
 * applies them to its own asset responses.
 */
export const staticAssets = (bindings: Bindings): Fetcher | undefined => {
  const assets = offCloudflareAssets(bindings);
  if (assets === undefined) return bindings.ASSETS;
  return {
    ...assets,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const [file, rules] = await Promise.all([
        assets.fetch(request),
        loadRules(assets, url.origin),
      ]);
      return withRules(file, rules, url.pathname);
    },
  } as Fetcher;
};

/** Serves static assets with their rules off Cloudflare; see the top of this file. */
export const offCloudflareStaticAssets: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  const bindings = context.env;
  const assets =
    bindings === undefined ? undefined : offCloudflareAssets(bindings);
  const { method } = context.req;
  const url = new URL(context.req.url);
  if (
    assets === undefined ||
    (method !== "GET" && method !== "HEAD") ||
    WORKER_FIRST.test(url.pathname)
  )
    return next();
  const rules = await loadRules(assets, url.origin);
  const redirect = redirectFor(rules, url);
  if (redirect !== undefined)
    return new Response(null, {
      status: redirect.status,
      headers: { location: redirect.location },
    });
  const file = await assets.fetch(context.req.raw);
  if (file.status === 404) {
    await file.body?.cancel();
    return next();
  }
  // Cloudflare's default `html_handling` (auto-trailing-slash) redirects a
  // folder to its trailing slash and drops `.html`. Its asset router does
  // that, not the binding; OpenOrange's binding follows those redirects
  // itself and reports where it ended, so Core answers with the redirect.
  const canonical = file.redirected ? new URL(file.url).pathname : undefined;
  if (canonical !== undefined && canonical !== url.pathname) {
    await file.body?.cancel();
    return new Response(null, {
      status: 307,
      headers: { location: `${canonical}${url.search}` },
    });
  }
  return withRules(file, rules, url.pathname);
};
