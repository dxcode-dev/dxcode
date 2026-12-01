import { expandIpv6, isPublicIpAddress, parseIpv4 } from "../http/egress.js";

/**
 * `DX_EGRESS_ALLOWED_HOSTS`: the internal hosts and address ranges an
 * operator lets Core reach off Cloudflare (wiki/running-dx-off-cloudflare.md).
 */
export interface EgressAllowList {
  readonly hosts: ReadonlySet<string>;
  readonly suffixes: readonly string[];
  readonly ranges: readonly {
    readonly bytes: readonly number[];
    readonly prefix: number;
  }[];
}

export const addressBytes = (address: string): number[] | undefined => {
  const ipv4 = parseIpv4(address);
  if (ipv4 !== undefined) return [...ipv4];
  const ipv6 = expandIpv6(address);
  return ipv6?.flatMap((group) => [group >> 8, group & 255]);
};

/** Parses `DX_EGRESS_ALLOWED_HOSTS`; undefined when an entry is not valid. */
export const parseEgressAllowList = (
  value: string | undefined,
): EgressAllowList | undefined => {
  const hosts = new Set<string>();
  const suffixes: string[] = [];
  const ranges: { bytes: number[]; prefix: number }[] = [];
  for (const raw of (value ?? "").split(",")) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    const [address, prefixText] = entry.split("/");
    const bytes = addressBytes(address ?? "");
    if (bytes !== undefined) {
      const prefix =
        prefixText === undefined ? bytes.length * 8 : Number(prefixText);
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > bytes.length * 8)
        return undefined;
      ranges.push({ bytes, prefix });
    } else if (prefixText !== undefined) return undefined;
    else if (/^\*\.[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(entry))
      suffixes.push(entry.slice(1));
    else if (/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(entry)) hosts.add(entry);
    else return undefined;
  }
  return { hosts, suffixes, ranges };
};

const inRange = (
  bytes: readonly number[],
  range: EgressAllowList["ranges"][number],
) => {
  if (bytes.length !== range.bytes.length) return false;
  let bits = range.prefix;
  for (let index = 0; index < bytes.length && bits > 0; index += 1) {
    const take = Math.min(8, bits);
    const mask = (0xff << (8 - take)) & 0xff;
    if (((bytes[index] ?? 0) & mask) !== ((range.bytes[index] ?? 0) & mask))
      return false;
    bits -= take;
  }
  return true;
};

const hostAllowed = (host: string, allow: EgressAllowList) =>
  allow.hosts.has(host) ||
  allow.suffixes.some((suffix) => host.endsWith(suffix));

/** Whether Core may connect to `address`, reached through `host`. */
export const addressAllowed = (
  host: string,
  address: string,
  allow: EgressAllowList,
): boolean => {
  if (isPublicIpAddress(address) || hostAllowed(host, allow)) return true;
  const bytes = addressBytes(address);
  return (
    bytes !== undefined && allow.ranges.some((range) => inRange(bytes, range))
  );
};
