import { offCloudflareLogger } from "../logging.js";
import { type EgressAllowList, parseEgressAllowList } from "./allow-list.js";

/**
 * Settings for running Core off Cloudflare Workers (on OpenOrange), in one
 * place. Every setting and protection here is described, with its default and
 * an example, on wiki/running-dx-off-cloudflare.md; change both together.
 * On Cloudflare Workers nothing here changes behavior.
 */

export type Platform = "cloudflare" | "openorange";

export interface OffCloudflareBindings {
  /** `cloudflare` or `openorange`. Unset: worked out from the runtime. */
  readonly DX_PLATFORM?: string;
  /**
   * Off Cloudflare: the request header the front proxy overwrites with the
   * caller's address, such as `cf-connecting-ip` behind Cloudflare or
   * `x-real-ip` behind nginx. Unset: callers' addresses are unknown.
   */
  readonly DX_CLIENT_ADDRESS_HEADER?: string;
  /**
   * Off Cloudflare: internal hosts (`git.corp.example`, `*.corp.example`)
   * and address ranges (`10.20.0.0/16`) Core may reach through URLs people
   * supply. Unset: none.
   */
  readonly DX_EGRESS_ALLOWED_HOSTS?: string;
  /**
   * Off Cloudflare: where Workers AI runs, everything before the model name:
   * Cloudflare's REST API or an AI Gateway. Set with
   * `DX_WORKERS_AI_API_TOKEN`. Unset: OpenOrange's own `AI` binding.
   */
  readonly DX_WORKERS_AI_URL?: string;
  /** Off Cloudflare: the Cloudflare API token for `DX_WORKERS_AI_URL`. */
  readonly DX_WORKERS_AI_API_TOKEN?: string;
}

/** A feature Core runs differently off Cloudflare, and how. */
export interface PlatformFeature {
  /** A stable name, such as `workers-ai`. */
  readonly name: string;
  /** What serves it here, in plain words. */
  readonly detail: string;
}

export interface Protection {
  /** A stable name, such as `per-address-limits`. */
  readonly name: string;
  readonly on: boolean;
  /** What the protection does or what is missing, in plain words. */
  readonly detail: string;
  /** Off only: how to turn it on. */
  readonly fix?: string;
}

export type OffCloudflareSettings =
  | {
      readonly valid: true;
      readonly platform: Platform;
      /**
       * The header holding the caller's address: `cf-connecting-ip` on
       * Cloudflare, the declared one off it, or none when it is unknown.
       */
      readonly clientAddressHeader: string | undefined;
      /** What `egressFetch` lets through besides public addresses. */
      readonly egressAllowList: EgressAllowList;
      /** Off Cloudflare: Workers AI over Cloudflare's REST API, when set. */
      readonly workersAiRest:
        | { readonly url: string; readonly token: string }
        | undefined;
      /** Empty on Cloudflare, where the platform provides each protection. */
      readonly protections: readonly Protection[];
      /** Empty on Cloudflare, where every feature runs as it always has. */
      readonly features: readonly PlatformFeature[];
    }
  | {
      readonly valid: false;
      /** The setting that is wrong, by name. */
      readonly setting: string;
      /** What is wrong and how to fix it, in plain words, without the value. */
      readonly problem: string;
    };

/**
 * OpenOrange runs Workers on Node and reports Workers' user agent; workerd
 * reports the same user agent with empty Node version strings. Anything else
 * (Node itself, as in unit tests) is not a Workers runtime dx deploys to and
 * counts as Cloudflare, which keeps today's behavior.
 */
export function detectPlatform(
  runtime: { readonly userAgent?: string; readonly v8Version?: string } = {
    userAgent: globalThis.navigator?.userAgent,
    v8Version: globalThis.process?.versions?.v8,
  },
): Platform {
  return runtime.userAgent === "Cloudflare-Workers" &&
    typeof runtime.v8Version === "string" &&
    runtime.v8Version !== ""
    ? "openorange"
    : "cloudflare";
}

const PLATFORMS: ReadonlySet<string> = new Set(["cloudflare", "openorange"]);
const HEADER_NAME = /^[a-z0-9][a-z0-9-]*$/;

const clientAddressProtection = (header: string | undefined): Protection =>
  header === undefined
    ? {
        name: "per-address-limits",
        on: false,
        detail:
          "Core cannot see callers' addresses under OpenOrange, so it keys no limit on them: sign-in, runner pairing, and security reports each share one limit across all callers, and Portals receive no X-Forwarded-For.",
        fix: "Put a proxy in front that overwrites a header with the caller's address, and name that header in DX_CLIENT_ADDRESS_HEADER.",
      }
    : {
        name: "per-address-limits",
        on: true,
        detail: `Callers' addresses come from the ${header} header, which the front proxy overwrites.`,
      };

const egressProtection = (allow: EgressAllowList): Protection => {
  const allowed =
    allow.hosts.size + allow.suffixes.length + allow.ranges.length;
  return {
    name: "private-network-egress",
    on: true,
    detail: `URLs people supply (plugin fetches and listeners, MCP servers, model endpoints, push endpoints, skill sources) reach only public addresses${allowed === 0 ? "" : `, and the ${allowed} ${allowed === 1 ? "entry" : "entries"} in DX_EGRESS_ALLOWED_HOSTS`}. A plugin's WebSocket listener is checked before it connects, not pinned to the checked address.`,
  };
};

const NO_ALLOW_LIST: EgressAllowList = {
  hosts: new Set(),
  suffixes: [],
  ranges: [],
};

const workersAiSetting = (
  bindings: OffCloudflareBindings,
):
  | {
      readonly rest:
        | { readonly url: string; readonly token: string }
        | undefined;
    }
  | { readonly setting: string; readonly problem: string } => {
  const url = bindings.DX_WORKERS_AI_URL?.trim() ?? "";
  const token = bindings.DX_WORKERS_AI_API_TOKEN?.trim() ?? "";
  if (url === "" && token === "") return { rest: undefined };
  if (url === "")
    return {
      setting: "DX_WORKERS_AI_URL",
      problem:
        "DX_WORKERS_AI_API_TOKEN is set without DX_WORKERS_AI_URL. Set both, such as https://api.cloudflare.com/client/v4/accounts/<account id>/ai/run, or neither.",
    };
  if (token === "")
    return {
      setting: "DX_WORKERS_AI_API_TOKEN",
      problem:
        "DX_WORKERS_AI_URL is set without DX_WORKERS_AI_API_TOKEN, a Cloudflare API token with Workers AI Read. Set both, or neither.",
    };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      setting: "DX_WORKERS_AI_URL",
      problem:
        "DX_WORKERS_AI_URL must be a URL, such as https://api.cloudflare.com/client/v4/accounts/<account id>/ai/run.",
    };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    return {
      setting: "DX_WORKERS_AI_URL",
      problem: "DX_WORKERS_AI_URL must be an https:// URL.",
    };
  return { rest: { url, token } };
};

const workersAiFeature = (
  rest: { readonly url: string } | undefined,
): PlatformFeature => ({
  name: "workers-ai",
  detail:
    rest === undefined
      ? "Default models, titles, quick replies, Spaces, and Clef go to OpenOrange's AI binding, which serves only the text and embedding models ORANGE_AI_MODELS maps, through ORANGE_AI_BASE_URL. Set DX_WORKERS_AI_URL and DX_WORKERS_AI_API_TOKEN to use every Workers AI model through Cloudflare."
      : `Workers AI runs through ${new URL(rest.url).host}, with every model the AI binding has, billed to that Cloudflare account.`,
});

export function loadOffCloudflareSettings(
  bindings: OffCloudflareBindings,
  detected: Platform = detectPlatform(),
): OffCloudflareSettings {
  const declared = bindings.DX_PLATFORM?.trim() ?? "";
  if (declared !== "" && !PLATFORMS.has(declared))
    return {
      valid: false,
      setting: "DX_PLATFORM",
      problem:
        "DX_PLATFORM must be cloudflare or openorange, or unset to detect it.",
    };
  const platform = declared === "" ? detected : (declared as Platform);
  if (platform === "cloudflare")
    return {
      valid: true,
      platform,
      clientAddressHeader: "cf-connecting-ip",
      egressAllowList: NO_ALLOW_LIST,
      workersAiRest: undefined,
      protections: [],
      features: [],
    };

  const header = bindings.DX_CLIENT_ADDRESS_HEADER?.trim().toLowerCase() ?? "";
  if (header !== "" && !HEADER_NAME.test(header))
    return {
      valid: false,
      setting: "DX_CLIENT_ADDRESS_HEADER",
      problem:
        "DX_CLIENT_ADDRESS_HEADER must be one header name, such as cf-connecting-ip or x-real-ip, or unset.",
    };
  const clientAddressHeader = header === "" ? undefined : header;
  const egressAllowList = parseEgressAllowList(
    bindings.DX_EGRESS_ALLOWED_HOSTS,
  );
  if (egressAllowList === undefined)
    return {
      valid: false,
      setting: "DX_EGRESS_ALLOWED_HOSTS",
      problem:
        "DX_EGRESS_ALLOWED_HOSTS must be a comma-separated list of host names (git.corp.example), wildcards (*.corp.example), addresses, or ranges (10.20.0.0/16).",
    };
  const workersAi = workersAiSetting(bindings);
  if ("problem" in workersAi) return { valid: false, ...workersAi };
  return {
    valid: true,
    platform,
    clientAddressHeader,
    egressAllowList,
    workersAiRest: workersAi.rest,
    protections: [
      clientAddressProtection(clientAddressHeader),
      egressProtection(egressAllowList),
    ],
    features: [workersAiFeature(workersAi.rest)],
  };
}

const IPV4 =
  /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6 = /^[0-9a-f:.]+$/i;

/**
 * The caller's address, or undefined when Core cannot know it. Every place
 * that reads a caller's address uses this.
 *
 * On Cloudflare it is `cf-connecting-ip`, as before. On OpenOrange that header
 * is the caller's own when they send one, and Core cannot see the connection,
 * so it trusts only the header an operator names as overwritten by their
 * front proxy, and only when it holds one address. If OpenOrange comes to
 * expose the connection's address, this is the one place to read it.
 */
export function clientAddress(
  headers: Pick<Headers, "get">,
  bindings: OffCloudflareBindings,
): string | undefined {
  const settings = loadOffCloudflareSettings(bindings);
  if (!settings.valid || settings.clientAddressHeader === undefined)
    return undefined;
  const value = headers.get(settings.clientAddressHeader)?.trim();
  if (value === undefined || value === "") return undefined;
  if (settings.platform === "cloudflare") return value;
  return IPV4.test(value) || (value.includes(":") && IPV6.test(value))
    ? value
    : undefined;
}

let reported = false;

/**
 * The headers Better Auth reads the caller's address from: the one
 * `clientAddress` reads, or none, which gives one shared limit per path.
 */
export function clientAddressHeaders(
  bindings: OffCloudflareBindings,
): string[] {
  const settings = loadOffCloudflareSettings(bindings);
  return settings.valid && settings.clientAddressHeader !== undefined
    ? [settings.clientAddressHeader]
    : [];
}

/**
 * Says once per isolate, in plain words, which settings are wrong and which
 * protections are off and how to turn them on. Readiness calls it, so it runs
 * when a deployment's health check first asks; on Cloudflare a valid result
 * logs nothing.
 */
export function reportOffCloudflareSettingsOnce(
  settings: OffCloudflareSettings,
): void {
  if (reported) return;
  reported = true;
  if (!settings.valid) {
    offCloudflareLogger.error(settings.problem, {
      event: "off_cloudflare_setting_invalid",
      setting: settings.setting,
    });
    return;
  }
  for (const feature of settings.features)
    offCloudflareLogger.info(`${feature.name}: ${feature.detail}`, {
      event: "off_cloudflare_feature",
      platform: settings.platform,
      feature: feature.name,
    });
  for (const protection of settings.protections)
    if (!protection.on)
      offCloudflareLogger.warn(
        `${protection.name} is off. ${protection.detail}${protection.fix === undefined ? "" : ` To turn it on: ${protection.fix}`}`,
        {
          event: "off_cloudflare_protection_off",
          platform: settings.platform,
          protection: protection.name,
        },
      );
}
