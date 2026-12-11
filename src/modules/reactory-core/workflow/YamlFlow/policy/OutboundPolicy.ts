/**
 * Outbound address policy for HTTP requests made by restricted workflow runs.
 *
 * A restricted (user-authored) definition may call `api_call`. Every request it
 * makes goes through `restrictedRequest`, which:
 *
 *   1. accepts `http:` and `https:` URLs only;
 *   2. accepts the protocol's default port only (80, 443), unless the host is on
 *      the run's client allowlist (see below);
 *   3. resolves the host once, classifies every address in the answer, and
 *      refuses the request if any of them is not allowed. Numeric spellings of an
 *      address (`2130706433`, `0x7f.1`, `[::ffff:7f00:1]`) are normalised by the
 *      URL parser and then classified like any other address;
 *   4. connects to the address it checked. The request carries the original host
 *      name (Host header, TLS server name), but the socket's lookup is pinned to
 *      the checked address, so a second, different DNS answer is never used;
 *   5. follows redirects itself, at most OUTBOUND_MAX_REDIRECTS, and applies
 *      steps 1 to 4 to every hop;
 *   6. stops after an overall timeout and refuses a response body larger than a
 *      size cap.
 *
 * Address classes. Only `public` addresses are allowed by default. A host on the
 * client allowlist may also resolve to `loopback` or `private` addresses and use
 * any port. `link-local`, `metadata`, `unspecified`, `multicast` and `reserved`
 * addresses are refused for every host, allowlisted or not.
 *
 * Client allowlist. The client setting `workflow.restricted.outbound` holds
 * `{ allowedHosts: string[] }`. Each entry is a host name or address, optionally
 * with a port: `api.internal.example`, `api.internal.example:8443`,
 * `10.0.4.12:9000`, `[fd12::1]:8080`. Host names match exactly, without
 * wildcards. An entry without a port allows any port on that host.
 *
 * Trusted runs never come here: `api_call` keeps its previous behaviour for them.
 */

import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import { promises as dnsPromises } from 'dns';
import {
  OUTBOUND_MAX_REDIRECTS,
  outboundMaxResponseBytes,
  outboundTimeoutMs,
} from './RestrictedLimits';

// ── Errors ──────────────────────────────────────────────────────────────────

export type OutboundErrorCode =
  | 'OUTBOUND_REFUSED'
  | 'OUTBOUND_TIMEOUT'
  | 'OUTBOUND_TOO_LARGE'
  | 'OUTBOUND_TOO_MANY_REDIRECTS';

export class OutboundPolicyError extends Error {
  constructor(
    public readonly code: OutboundErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OutboundPolicyError';
  }
}

// ── Address classification ──────────────────────────────────────────────────

export type AddressClass =
  | 'public'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'metadata'
  | 'unspecified'
  | 'multicast'
  | 'reserved';

/** Classes a host on the client allowlist may additionally resolve to. */
const ALLOWLIST_EXTRA_CLASSES: ReadonlySet<AddressClass> = new Set<AddressClass>(['loopback', 'private']);

const ipv4 = (a: number, b: number, c: number, d: number): number => ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;

/** [network, prefix length] */
type V4Range = [number, number];

const inV4Range = (address: number, [network, prefix]: V4Range): boolean => {
  if (prefix === 0) return true;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1)) >>> 0;
  return ((address & mask) >>> 0) === ((network & mask) >>> 0);
};

/** Instance metadata and credential endpoints of the common cloud platforms. */
const V4_METADATA: number[] = [
  ipv4(169, 254, 169, 254),
  ipv4(169, 254, 170, 2),
  ipv4(169, 254, 170, 23),
  ipv4(100, 100, 100, 200),
  ipv4(192, 0, 0, 192),
];

const V4_CLASSES: Array<[V4Range, AddressClass]> = [
  [[ipv4(0, 0, 0, 0), 8], 'unspecified'],
  [[ipv4(127, 0, 0, 0), 8], 'loopback'],
  [[ipv4(10, 0, 0, 0), 8], 'private'],
  [[ipv4(172, 16, 0, 0), 12], 'private'],
  [[ipv4(192, 168, 0, 0), 16], 'private'],
  [[ipv4(100, 64, 0, 0), 10], 'private'], // shared address space (carrier-grade NAT)
  [[ipv4(169, 254, 0, 0), 16], 'link-local'],
  [[ipv4(224, 0, 0, 0), 4], 'multicast'],
  [[ipv4(240, 0, 0, 0), 4], 'reserved'], // includes the broadcast address
  [[ipv4(192, 0, 0, 0), 24], 'reserved'], // IETF protocol assignments
  [[ipv4(192, 0, 2, 0), 24], 'reserved'], // documentation
  [[ipv4(198, 51, 100, 0), 24], 'reserved'], // documentation
  [[ipv4(203, 0, 113, 0), 24], 'reserved'], // documentation
  [[ipv4(198, 18, 0, 0), 15], 'reserved'], // benchmarking
  [[ipv4(192, 88, 99, 0), 24], 'reserved'], // former 6to4 relay anycast
];

function parseIPv4(text: string): number | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function classifyIPv4Number(address: number): AddressClass {
  if (V4_METADATA.includes(address)) return 'metadata';
  for (const [range, cls] of V4_CLASSES) {
    if (inV4Range(address, range)) return cls;
  }
  return 'public';
}

/** Eight 16-bit groups, or null when the text is not an IPv6 address. */
function parseIPv6(text: string): number[] | null {
  let input = text;
  const zone = input.indexOf('%');
  if (zone >= 0) input = input.slice(0, zone);
  if (!input.includes(':')) return null;

  // A trailing dotted IPv4 part becomes the last two groups.
  let tail: number[] = [];
  const lastColon = input.lastIndexOf(':');
  const last = input.slice(lastColon + 1);
  if (last.includes('.')) {
    const v4 = parseIPv4(last);
    if (v4 === null) return null;
    tail = [v4 >>> 16, v4 & 0xffff];
    input = `${input.slice(0, lastColon + 1)}${tail.length ? '0:0' : ''}`;
  }

  const halves = input.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    const out: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  if (head === null || rest === null) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array(missing).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  if (tail.length) {
    groups[6] = tail[0];
    groups[7] = tail[1];
  }
  return groups;
}

const embeddedV4 = (high: number, low: number): number => ((high << 16) >>> 0) + low;

/** An embedded IPv4 address keeps its own class, so a mapped loopback is loopback. */
const viaEmbedded = (high: number, low: number): AddressClass => classifyIPv4Number(embeddedV4(high, low));

function classifyIPv6Groups(g: number[]): AddressClass {
  const zeroUpTo = (n: number) => g.slice(0, n).every((x) => x === 0);

  if (g.every((x) => x === 0)) return 'unspecified';
  if (zeroUpTo(7) && g[7] === 1) return 'loopback';
  // fd00:ec2::254, the IPv6 instance metadata endpoint.
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x254) {
    return 'metadata';
  }
  // ::ffff:a.b.c.d, IPv4-mapped.
  if (zeroUpTo(5) && g[5] === 0xffff) return viaEmbedded(g[6], g[7]);
  // ::a.b.c.d, the deprecated IPv4-compatible form, and anything else in ::/96.
  if (zeroUpTo(6)) return 'reserved';
  // ::ffff:0:a.b.c.d, IPv4-translated.
  if (zeroUpTo(4) && g[4] === 0xffff && g[5] === 0) return viaEmbedded(g[6], g[7]);
  // 64:ff9b::/96, NAT64 well-known prefix: the embedded address decides.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return viaEmbedded(g[6], g[7]);
  }
  // 64:ff9b:1::/48, local-use NAT64.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return 'private';
  // 2002::/16, 6to4: the embedded address decides.
  if (g[0] === 0x2002) return viaEmbedded(g[1], g[2]);
  if ((g[0] & 0xff00) === 0xff00) return 'multicast';
  if ((g[0] & 0xffc0) === 0xfe80) return 'link-local';
  if ((g[0] & 0xffc0) === 0xfec0) return 'private'; // deprecated site-local
  if ((g[0] & 0xfe00) === 0xfc00) return 'private'; // unique local
  // 2001::/23, IETF protocol assignments (Teredo and others).
  if (g[0] === 0x2001 && g[1] < 0x0200) return 'reserved';
  if (g[0] === 0x2001 && g[1] === 0x0db8) return 'reserved'; // documentation
  if (g[0] === 0x3fff && g[1] < 0x1000) return 'reserved'; // documentation
  // Global unicast is 2000::/3; everything outside it is not routable.
  if ((g[0] & 0xe000) !== 0x2000) return 'reserved';
  return 'public';
}

/**
 * Class of an IP address in any notation the resolver or URL parser produces.
 * Text that is not an IP address is `reserved`, so it is never allowed.
 */
export function classifyAddress(address: string): AddressClass {
  const text = stripBrackets(String(address || '').trim().toLowerCase());
  const v4 = parseIPv4(text);
  if (v4 !== null) return classifyIPv4Number(v4);
  const v6 = parseIPv6(text);
  if (v6 !== null) return classifyIPv6Groups(v6);
  return 'reserved';
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

// ── Client allowlist ────────────────────────────────────────────────────────

/** Name of the per-client setting that holds the restricted outbound allowlist. */
export const OUTBOUND_SETTING_NAME = 'workflow.restricted.outbound';

export interface OutboundClientSetting {
  allowedHosts?: string[];
}

interface AllowlistEntry {
  host: string;
  port: number | null;
}

function parseAllowlistEntry(raw: string): AllowlistEntry | null {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return null;
  // [v6] or [v6]:port
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(text);
  if (bracketed) {
    return { host: bracketed[1], port: bracketed[2] ? Number(bracketed[2]) : null };
  }
  // A bare IPv6 address has more than one colon and no port.
  if ((text.match(/:/g) || []).length > 1) return { host: text, port: null };
  const withPort = /^([^:]+):(\d{1,5})$/.exec(text);
  if (withPort) return { host: withPort[1], port: Number(withPort[2]) };
  if (text.includes(':')) return null;
  return { host: text, port: null };
}

/** The allowlist entries that name this host and permit this port. */
function isAllowlisted(host: string, port: number, allowedHosts: readonly string[]): boolean {
  for (const raw of allowedHosts) {
    const entry = parseAllowlistEntry(raw);
    if (!entry) continue;
    if (entry.host !== host) continue;
    if (entry.port === null || entry.port === port) return true;
  }
  return false;
}

/**
 * The allowlist of the run's client, from the client setting
 * `workflow.restricted.outbound`. Read through `partner.getSetting`, like other
 * client settings; it is never created when absent. Anything malformed reads as
 * an empty list.
 */
export function readClientAllowedHosts(reactoryContext: any): string[] {
  const partner = reactoryContext?.partner;
  if (!partner || typeof partner.getSetting !== 'function') return [];
  try {
    const setting = partner.getSetting(OUTBOUND_SETTING_NAME, { allowedHosts: [] }, false);
    const hosts = setting?.data?.allowedHosts;
    return Array.isArray(hosts) ? hosts.filter((h: unknown): h is string => typeof h === 'string') : [];
  } catch {
    return [];
  }
}

// ── Resolution and transport (replaceable in tests) ─────────────────────────

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type OutboundResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface TransportRequest {
  url: URL;
  /** The checked address the connection must use. */
  address: string;
  family: 4 | 6;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface OutboundResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Buffer;
  /** The URL that produced this response, after redirects. */
  url: string;
  redirects: number;
}

export type OutboundTransport = (request: TransportRequest) => Promise<Omit<OutboundResponse, 'url' | 'redirects'>>;

const defaultResolver: OutboundResolver = async (hostname) => {
  const answers = await dnsPromises.lookup(hostname, { all: true, verbatim: true });
  return answers.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

/**
 * A lookup function for `http.request` that always answers with the checked
 * address. Node calls it with `all: true` when it may try several addresses.
 */
export function pinnedLookup(address: string, family: 4 | 6) {
  return (_hostname: string, options: any, callback?: any): void => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : options || {};
    if (opts.all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
}

function flattenHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** The node http(s) transport: one request, pinned to the checked address. */
const nodeTransport: OutboundTransport = (request) =>
  new Promise((resolve, reject) => {
    const isHttps = request.url.protocol === 'https:';
    const hostname = stripBrackets(request.url.hostname);
    // `lookup` is passed through to the socket; the pinned lookup is what makes
    // the connection use the checked address.
    const options: https.RequestOptions & { lookup: unknown } = {
      protocol: request.url.protocol,
      hostname,
      port: request.url.port || (isHttps ? 443 : 80),
      path: `${request.url.pathname || '/'}${request.url.search || ''}`,
      method: request.method,
      headers: request.headers,
      agent: false,
      lookup: pinnedLookup(request.address, request.family),
    };
    if (isHttps && !net.isIP(hostname)) options.servername = hostname;

    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    // Reject first, then tear the connection down. Once a response has started,
    // whether `destroy(err)` emits 'error', and whether the response still emits
    // 'end' for data already parsed, differs between Node versions (Node 24
    // emits no 'error' and does emit 'end'), so the outcome must never depend on
    // events that follow the destroy.
    const fail = (err: Error) => {
      settle(() => reject(err));
      client.destroy(err);
    };

    const client = (isHttps ? https : http).request(options as https.RequestOptions, (res) => {
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > request.maxResponseBytes) {
        fail(tooLarge(request.maxResponseBytes));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > request.maxResponseBytes) {
          fail(tooLarge(request.maxResponseBytes));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        // A response that ends short of its declared length was cut off.
        // `complete` is missing from the installed Node typings but present at run time.
        if (!(res as http.IncomingMessage & { complete?: boolean }).complete) {
          fail(new Error('the connection closed before the response was complete'));
          return;
        }
        settle(() =>
          resolve({
            status: res.statusCode || 0,
            statusText: res.statusMessage || '',
            headers: flattenHeaders(res.headers),
            body: Buffer.concat(chunks),
          }),
        );
      });
      res.on('error', (err) => fail(err));
      res.on('close', () => {
        if (!settled) fail(new Error('the connection closed before the response was complete'));
      });
    });

    const timer = setTimeout(() => fail(timedOut(request.timeoutMs)), Math.max(1, request.timeoutMs));
    client.on('error', (err) => settle(() => reject(err)));
    client.on('close', () => {
      if (!settled) settle(() => reject(new Error('the connection closed before a response was received')));
    });
    if (request.body) client.write(request.body);
    client.end();
  });

let resolver: OutboundResolver = defaultResolver;
let transport: OutboundTransport = nodeTransport;

/** Replace DNS resolution or the transport. For tests. */
export function configureOutboundPolicy(overrides: { resolve?: OutboundResolver; transport?: OutboundTransport }): void {
  if (overrides.resolve) resolver = overrides.resolve;
  if (overrides.transport) transport = overrides.transport;
}

export function resetOutboundPolicy(): void {
  resolver = defaultResolver;
  transport = nodeTransport;
}

/** The node transport, for tests that wrap it. */
export const defaultOutboundTransport: OutboundTransport = nodeTransport;

// ── Checks ──────────────────────────────────────────────────────────────────

const refused = (message: string) => new OutboundPolicyError('OUTBOUND_REFUSED', message);
const tooLarge = (max: number) =>
  new OutboundPolicyError('OUTBOUND_TOO_LARGE', `the response is larger than the ${max} byte limit for restricted workflows`);
const timedOut = (ms: number) =>
  new OutboundPolicyError('OUTBOUND_TIMEOUT', `the request did not complete within ${ms}ms`);

const DEFAULT_PORTS: Record<string, number> = { 'http:': 80, 'https:': 443 };

export interface OutboundPolicyOptions {
  /** Entries of the client allowlist. */
  allowedHosts?: readonly string[];
}

/**
 * Check a URL against the policy and return the address to connect to.
 * Throws OutboundPolicyError('OUTBOUND_REFUSED') when it is not allowed.
 */
export async function checkOutboundDestination(url: URL, options: OutboundPolicyOptions = {}): Promise<ResolvedAddress> {
  const defaultPort = DEFAULT_PORTS[url.protocol];
  if (defaultPort === undefined) {
    throw refused(`the ${url.protocol} scheme is not allowed; use http or https`);
  }
  const host = stripBrackets(url.hostname.toLowerCase());
  if (!host) throw refused('the URL has no host');
  const port = url.port ? Number(url.port) : defaultPort;
  const allowlisted = isAllowlisted(host, port, options.allowedHosts || []);
  if (port !== defaultPort && !allowlisted) {
    throw refused(`port ${port} is not allowed for ${host}; only the default port is, unless the client allowlist names the host`);
  }

  let answers: ResolvedAddress[];
  const literal = net.isIP(host);
  if (literal) {
    answers = [{ address: host, family: literal === 6 ? 6 : 4 }];
  } else {
    try {
      answers = await resolver(host);
    } catch (err) {
      throw refused(`${host} could not be resolved: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!Array.isArray(answers) || answers.length === 0) throw refused(`${host} did not resolve to any address`);

  // Every address in the answer must be allowed, not just the first.
  for (const answer of answers) {
    const cls = classifyAddress(answer.address);
    const allowed = cls === 'public' || (allowlisted && ALLOWLIST_EXTRA_CLASSES.has(cls));
    if (!allowed) {
      const which = literal ? `${host} is` : `${host} resolves to`;
      const hint = ALLOWLIST_EXTRA_CLASSES.has(cls) ? ' unless the client allowlist names the host' : '';
      throw refused(`${which} a ${cls} address, which restricted workflows may not reach${hint}`);
    }
  }
  const first = answers[0];
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

// ── Requests ────────────────────────────────────────────────────────────────

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Headers that must not follow a redirect to another origin. */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

export interface RestrictedRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Follow redirects (default true). When false a 3xx response is returned as it is. */
  followRedirects?: boolean;
  /** Requested timeout; capped at the configured maximum. */
  timeoutMs?: number;
}

function lowerCaseHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = String(value);
  return out;
}

/**
 * Make an HTTP request under the outbound policy. See the file comment.
 */
export async function restrictedRequest(
  rawUrl: string,
  init: RestrictedRequestInit = {},
  options: OutboundPolicyOptions = {},
): Promise<OutboundResponse> {
  const maxTimeout = outboundTimeoutMs();
  const timeoutMs = typeof init.timeoutMs === 'number' && init.timeoutMs > 0 ? Math.min(init.timeoutMs, maxTimeout) : maxTimeout;
  const maxResponseBytes = outboundMaxResponseBytes();
  const deadline = Date.now() + timeoutMs;
  const followRedirects = init.followRedirects !== false;

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw refused(`"${rawUrl}" is not a valid URL`);
  }
  let method = String(init.method || 'GET').toUpperCase();
  let headers = lowerCaseHeaders(init.headers);
  let body: Buffer | undefined = init.body === undefined || init.body === null ? undefined : Buffer.from(init.body);

  const remaining = () => {
    const left = deadline - Date.now();
    if (left <= 0) throw timedOut(timeoutMs);
    return left;
  };

  for (let redirects = 0; ; redirects++) {
    const destination = await withDeadline(checkOutboundDestination(url, options), remaining(), timeoutMs);
    const response = await transport({
      url,
      address: destination.address,
      family: destination.family,
      method,
      headers,
      body,
      timeoutMs: remaining(),
      maxResponseBytes,
    });

    const location = response.headers.location;
    if (!followRedirects || !REDIRECT_STATUSES.has(response.status) || !location) {
      return { ...response, url: url.toString(), redirects };
    }
    if (redirects >= OUTBOUND_MAX_REDIRECTS) {
      throw new OutboundPolicyError(
        'OUTBOUND_TOO_MANY_REDIRECTS',
        `more than ${OUTBOUND_MAX_REDIRECTS} redirects; the last pointed to ${location}`,
      );
    }

    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw refused(`the redirect target "${location}" is not a valid URL`);
    }
    if (next.origin !== url.origin) {
      headers = { ...headers };
      for (const name of CREDENTIAL_HEADERS) delete headers[name];
    }
    const toGet = (response.status === 303 && method !== 'HEAD') || ((response.status === 301 || response.status === 302) && method === 'POST');
    if (toGet) {
      method = 'GET';
      body = undefined;
      headers = { ...headers };
      delete headers['content-type'];
      delete headers['content-length'];
    }
    url = next;
  }
}

async function withDeadline<T>(promise: Promise<T>, ms: number, totalMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(timedOut(totalMs)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
