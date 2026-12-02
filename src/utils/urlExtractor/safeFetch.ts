// src/utils/urlExtractor/safeFetch.ts
// SSRF guard for fetching user-supplied URLs: private-address detection, a DNS-checked
// connection pool, and size-capped body reads.

import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch, type Response } from "undici";

/** Redirect hops followed per request; each hop is re-checked before it is fetched. */
const MAX_REDIRECTS = 3;

/**
 * IPv4 ranges that must never be fetched: "this network", RFC 1918 private space, CGNAT
 * (100.64/10, which cloud metadata services such as Alibaba's 100.100.100.200 sit in),
 * loopback, link-local (169.254/16 holds the AWS/GCP/Azure metadata endpoint), IETF
 * protocol and documentation blocks, the 6to4 relay anycast block, the benchmarking range
 * (198.18/15), multicast (224/4) and the reserved 240/4 block, which also covers the
 * 255.255.255.255 broadcast address.
 */
const V4_BLOCKED: ReadonlyArray<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/**
 * IPv6 ranges blocked outright: the IPv4-compatible block ::/96 (which also holds :: and
 * ::1), discard-only 100::/64, the local-use NAT64 prefix 64:ff9b:1::/48 (its embedded
 * address is operator-defined, so it cannot be checked), Teredo 2001::/32 (the client
 * address is obfuscated), documentation 2001:db8::/32, unique-local fc00::/7, link-local
 * fe80::/10, the retired site-local fec0::/10 and multicast ff00::/8. Ranges that embed a
 * plain IPv4 address (::ffff:0:0/96, 64:ff9b::/96, 2002::/16) are handled by
 * {@link embeddedIPv4} instead, so a public address inside them stays reachable.
 */
const V6_BLOCKED: ReadonlyArray<[string, number]> = [
  ["::", 96],
  ["100::", 64],
  ["64:ff9b:1::", 48],
  ["2001::", 32],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

const v4BlockList = new BlockList();
for (const [net, prefix] of V4_BLOCKED) v4BlockList.addSubnet(net, prefix, "ipv4");
const v6BlockList = new BlockList();
for (const [net, prefix] of V6_BLOCKED) v6BlockList.addSubnet(net, prefix, "ipv6");

/**
 * Expand an IPv6 address into its eight 16-bit groups. Handles `::` compression and a
 * trailing dotted-quad (`::ffff:127.0.0.1`), which is how DNS and some callers write
 * IPv4-mapped addresses even though the URL parser rewrites them to hex.
 * @param ip - A string that {@link isIP} already reported as IPv6.
 * @returns The eight groups, or null when the text does not expand cleanly.
 */
function ipv6Groups(ip: string): number[] | null {
  let text = ip;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const parse = (part: string): number[] =>
    part ? part.split(":").map((g) => parseInt(g, 16)) : [];
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<number>(Math.max(fill, 0)).fill(0), ...right];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

/**
 * Pull the IPv4 address out of the IPv6 forms that carry one verbatim: IPv4-mapped
 * (::ffff:a.b.c.d), well-known NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::). Each
 * is routed to that IPv4 host, so it must pass the IPv4 rules.
 * @param groups - The eight groups from {@link ipv6Groups}.
 * @returns The embedded dotted-quad, or null when the address embeds none.
 */
function embeddedIPv4(groups: number[]): string | null {
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = groups;
  const quad = (hi: number, lo: number): string =>
    [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".");
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return quad(g6, g7);
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return quad(g6, g7);
  }
  if (g0 === 0x2002) return quad(g1 ?? 0, g2 ?? 0);
  return null;
}

/**
 * Decide whether an IP address is loopback, private, link-local, multicast or otherwise
 * not a public unicast host. Anything that is not a valid IP literal counts as private, so
 * a caller that passes a hostname by mistake fails closed.
 * @param ip - IPv4 or IPv6 address; brackets and an IPv6 zone suffix (`%eth0`) are ignored.
 * @returns True when the address must not be connected to.
 */
export function isPrivateAddress(ip: string): boolean {
  const addr = ip.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const family = isIP(addr);
  if (family === 4) return v4BlockList.check(addr, "ipv4");
  if (family !== 6) return true;
  const groups = ipv6Groups(addr.toLowerCase());
  if (!groups) return true;
  const embedded = embeddedIPv4(groups);
  if (embedded) return v4BlockList.check(embedded, "ipv4");
  return v6BlockList.check(addr, "ipv6");
}

/**
 * Pre-filter a URL hostname before any request is made. Catches the names that always
 * mean "this machine or this LAN" and IP literals, which the connection-time DNS check in
 * {@link guardedLookup} never sees because Node skips the lookup for literals. A public
 * name passes here and is checked again against every address it resolves to.
 * @param hostname - Hostname from a parsed URL (IPv6 literals keep their brackets).
 * @returns True when the host must not be fetched.
 */
export function isPrivateHost(hostname: string): boolean {
  // A trailing dot marks a fully qualified name ("localhost.") and resolves identically
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!host) return true;
  if (isIP(host)) return isPrivateAddress(host);
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  );
}

/**
 * DNS lookup used for every connection the guarded agent opens. It resolves all addresses
 * and refuses the connection if any is private, so a name pointing at a LAN host (such as
 * 127.0.0.1.nip.io) is blocked, and because the check runs at connect time against the
 * address actually dialled, DNS rebinding between a pre-check and the request cannot slip
 * through. Node calls this with `all: true` when happy-eyeballs is on and without it
 * otherwise, so both callback shapes are answered.
 * @param hostname - Name being connected to.
 * @param options - Lookup options supplied by net/tls.
 * @param callback - Node-style callback taking either an address list or one address.
 */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, "");
      return;
    }
    const blocked = addresses.find((a) => isPrivateAddress(a.address));
    if (blocked || !addresses[0]) {
      const error: NodeJS.ErrnoException = new Error(
        blocked
          ? `Blocked ${hostname}: resolves to private address ${blocked.address}`
          : `No addresses for ${hostname}`,
      );
      error.code = blocked ? "ERR_PRIVATE_ADDRESS" : "ENOTFOUND";
      callback(error, "");
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

/** Connection pool for untrusted URLs; every socket it opens goes through {@link guardedLookup}. */
const guardedAgent = new Agent({ connect: { lookup: guardedLookup } });

/** Options for {@link safeFetch}. */
export interface SafeFetchOptions {
  /** Total time allowed for the request, redirect hop and body read combined. */
  timeoutMs: number;
  /** Extra request headers. */
  headers?: Record<string, string>;
}

/**
 * Throw unless a URL is an http(s) URL whose host passes {@link isPrivateHost}.
 * @param url - Parsed request or redirect target.
 */
function assertFetchable(url: URL): void {
  if (!/^https?:$/.test(url.protocol)) throw new Error(`Blocked protocol ${url.protocol}`);
  if (isPrivateHost(url.hostname)) throw new Error(`Blocked private host ${url.hostname}`);
}

/**
 * Fetch a user-supplied URL without letting it reach the private network. The hostname is
 * pre-filtered, the connection itself is DNS-checked by the guarded agent, and redirects
 * are followed by hand (at most {@link MAX_REDIRECTS}) so each target is re-checked - a
 * public URL could otherwise 302 to a LAN address. undici's own fetch is used rather than
 * the global one because a dispatcher from a separately installed undici is not
 * guaranteed to work with the copy bundled into Node.
 * @param url - Absolute URL to fetch.
 * @param options - Timeout and headers.
 * @returns The final response, with its body unread and still bound to the timeout.
 */
export async function safeFetch(url: string, options: SafeFetchOptions): Promise<Response> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let target = new URL(url);
  for (let hop = 0; ; hop++) {
    assertFetchable(target);
    const res = await undiciFetch(target, {
      redirect: "manual",
      signal,
      headers: options.headers,
      dispatcher: guardedAgent,
    });
    if (res.status < 300 || res.status >= 400) return res;

    await res.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects from ${url}`);
    const location = res.headers.get("location");
    if (!location) throw new Error(`Redirect ${res.status} without Location`);
    target = new URL(location, target);
  }
}

/**
 * Read a response body into memory, stopping as soon as it passes a byte cap rather than
 * buffering the whole thing first. The Content-Length header is only advisory - a server
 * can omit it or lie - so the running count is what enforces the limit.
 * @param res - Response whose body has not been read.
 * @param maxBytes - Largest body accepted.
 * @param truncate - When true, return the first `maxBytes` bytes instead of throwing.
 * @returns The body bytes.
 */
export async function readBodyCapped(
  res: Response,
  maxBytes: number,
  truncate = false,
): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel();
        if (!truncate) throw new Error(`Body exceeds ${maxBytes} bytes`);
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}
