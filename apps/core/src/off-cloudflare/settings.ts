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
      /** Empty on Cloudflare, where the platform provides each protection. */
      readonly protections: readonly Protection[];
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
      protections: [],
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
  return {
    valid: true,
    platform,
    clientAddressHeader,
    egressAllowList,
    protections: [
      clientAddressProtection(clientAddressHeader),
      egressProtection(egressAllowList),
    ],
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
