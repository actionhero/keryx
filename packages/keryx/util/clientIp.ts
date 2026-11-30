import { BlockList, isIP } from "node:net";

/**
 * How far to trust `X-Forwarded-For` when resolving the client IP.
 *
 * - `false`: ignore `X-Forwarded-For`; the client IP is the socket's peer address.
 * - `true`: trust one proxy hop (same as `1`).
 * - a number `n`: trust `n` proxy hops; the client IP is the `n`th
 *   `X-Forwarded-For` entry counted from the right.
 * - a list of IPs / CIDR ranges: walk from the socket's peer address leftwards
 *   through `X-Forwarded-For`, skipping every address inside these ranges; the
 *   first address outside them is the client.
 */
export type TrustProxySetting = boolean | number | string[];

/**
 * Parse the `WEB_SERVER_TRUST_PROXY` environment string into a {@link TrustProxySetting}.
 *
 * @param raw - The raw value. `""`, `"false"` and `"0"` disable proxy trust;
 *   `"true"` trusts one hop; a non-negative integer (`"2"`) trusts that many hops;
 *   anything else is read as a comma-separated list of IPs and CIDR ranges
 *   (`"10.0.0.0/8, 172.16.0.0/12"`).
 * @returns The parsed setting.
 * @throws {Error} If a list entry is not a valid IP address or CIDR range, so a
 *   typo fails at boot rather than silently trusting nothing.
 */
export function parseTrustProxy(raw: string): TrustProxySetting {
  const value = raw.trim();
  const lower = value.toLowerCase();
  if (lower === "" || lower === "false") return false;
  if (lower === "true") return true;
  if (/^\d+$/.test(value)) {
    const hops = Number.parseInt(value, 10);
    return hops === 0 ? false : hops;
  }

  const ranges = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  // Validate eagerly; buildBlockList throws on a bad entry.
  buildBlockList(ranges);
  return ranges;
}

const blockListCache = new WeakMap<string[], BlockList>();

/**
 * Build a `BlockList` from IP / CIDR entries. Bare addresses are treated as a
 * single-host range (`/32` or `/128`).
 */
function buildBlockList(ranges: string[]): BlockList {
  const list = new BlockList();
  for (const entry of ranges) {
    const [address = "", prefixText] = entry.split("/");
    const family = isIP(address);
    if (family === 0) {
      throw new Error(`Invalid trusted proxy address: "${entry}"`);
    }
    const type = family === 4 ? "ipv4" : "ipv6";
    const maxPrefix = family === 4 ? 32 : 128;
    let prefix = maxPrefix;
    if (prefixText !== undefined) {
      if (!/^\d+$/.test(prefixText)) {
        throw new Error(`Invalid trusted proxy CIDR range: "${entry}"`);
      }
      prefix = Number.parseInt(prefixText, 10);
      if (prefix > maxPrefix) {
        throw new Error(`Invalid trusted proxy CIDR range: "${entry}"`);
      }
    }
    list.addSubnet(address, prefix, type);
  }
  return list;
}

function getBlockList(ranges: string[]): BlockList {
  let list = blockListCache.get(ranges);
  if (!list) {
    list = buildBlockList(ranges);
    blockListCache.set(ranges, list);
  }
  return list;
}

/**
 * Normalize one `X-Forwarded-For` entry to a bare IP address. Strips the port
 * some proxies append (`1.2.3.4:5678`, `[::1]:443`) and surrounding brackets.
 *
 * @returns The address, or `null` if the entry isn't a valid IP.
 */
function normalizeAddress(entry: string): string | null {
  let value = entry.trim();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return null;
    value = value.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) {
    value = value.slice(0, value.lastIndexOf(":"));
  }
  return isIP(value) === 0 ? null : value;
}

function isTrusted(list: BlockList, address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return list.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * Resolve the client IP for a request, honoring `X-Forwarded-For` only as far
 * as `trustProxy` allows.
 *
 * Proxies append the address they received the request from to the right of
 * `X-Forwarded-For`, so only the right-most entries were written by proxies you
 * control; anything to the left of them may have been sent by the client. This
 * function therefore never reads further left than the trusted hops reach.
 *
 * @param socketIp - The peer address of the TCP connection (`server.requestIP()`).
 *   This is the address of the nearest proxy when running behind one.
 * @param forwardedFor - The raw `X-Forwarded-For` header value, or `null` when absent.
 *   Multiple header lines must already be joined with commas (as `Headers.get()` does).
 * @param trustProxy - How far to trust the header. See {@link TrustProxySetting}.
 * @returns The resolved client IP. Falls back to `socketIp` when proxy trust is off,
 *   the header is absent, or the selected entry isn't a valid IP address. When the
 *   header has fewer entries than the trusted hop count, the left-most entry is used.
 */
export function resolveClientIp(
  socketIp: string,
  forwardedFor: string | null,
  trustProxy: TrustProxySetting,
): string {
  if (trustProxy === false || !forwardedFor) return socketIp;

  const entries = forwardedFor
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return socketIp;

  if (Array.isArray(trustProxy)) {
    if (trustProxy.length === 0) return socketIp;
    const list = getBlockList(trustProxy);
    if (!isTrusted(list, socketIp)) return socketIp;

    // Walk right to left, skipping trusted proxies. The first untrusted hop is
    // the client; if every hop is trusted, the left-most one is.
    for (let i = entries.length - 1; i >= 0; i--) {
      const address = normalizeAddress(entries[i] as string);
      if (address === null) return socketIp;
      if (!isTrusted(list, address) || i === 0) return address;
    }
    return socketIp;
  }

  const hops = trustProxy === true ? 1 : Math.floor(trustProxy);
  if (hops <= 0) return socketIp;
  const index = Math.max(entries.length - hops, 0);
  return normalizeAddress(entries[index] as string) ?? socketIp;
}
