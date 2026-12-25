import { createHmac, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class AdapterSecurityError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'AdapterSecurityError';
  }
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

async function defaultLookup(hostname: string): Promise<Array<{ address: string }>> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({ address: record.address }));
}

function ipv4ToInt(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

export function isPrivateOrReservedIp(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  const family = isIP(normalized);
  if (family === 4) {
    const value = ipv4ToInt(normalized);
    if (value === null) return true;
    const octets = normalized.split('.').map(Number);
    const [a, b] = octets;
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) ||
      a >= 224;
  }
  if (family === 6) {
    if (normalized === '::1' || normalized === '::') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
    if (mapped) return isPrivateOrReservedIp(mapped[1]);
    const firstHextet = Number.parseInt(normalized.split(':')[0] || '0', 16);
    return (firstHextet & 0xfe00) === 0xfc00 || // unique-local fc00::/7
      (firstHextet & 0xffc0) === 0xfe80 || // link-local fe80::/10
      (firstHextet & 0xff00) === 0xff00; // multicast ff00::/8
  }
  return true;
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

/**
 * SSRF guard for operator-configured adapter endpoints. HTTPS is required
 * except for loopback HTTP in non-production. Hostnames are resolved and
 * rejected when any returned address is private/reserved, which blocks
 * DNS-rebinding style public-name-to-private-IP endpoints.
 */
export async function assertSafeAdapterEndpoint(
  value: string,
  opts: { lookupFn?: DnsLookupFn; allowLoopbackHttpInDev?: boolean; nodeEnv?: string } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AdapterSecurityError('Adapter endpoint URL is invalid');
  }
  if (url.username || url.password) {
    throw new AdapterSecurityError('Adapter endpoint URL must not contain credentials');
  }
  const environment = opts.nodeEnv ?? process.env.NODE_ENV;
  const loopbackHttpAllowed = (opts.allowLoopbackHttpInDev ?? environment !== 'production') && isLoopbackHostname(url.hostname);
  if (url.protocol === 'http:') {
    if (!loopbackHttpAllowed) {
      throw new AdapterSecurityError('Adapter endpoint must use HTTPS');
    }
  } else if (url.protocol !== 'https:') {
    throw new AdapterSecurityError('Adapter endpoint scheme is not allowed');
  }
  if (isLoopbackHostname(url.hostname) && !loopbackHttpAllowed) {
    throw new AdapterSecurityError('Adapter endpoint host is not allowed');
  }
  if (isIP(url.hostname)) {
    if (isPrivateOrReservedIp(url.hostname) && !loopbackHttpAllowed) {
      throw new AdapterSecurityError('Adapter endpoint resolves to a non-public address');
    }
    return url;
  }
  if (!loopbackHttpAllowed && url.hostname.toLowerCase() === 'localhost') {
    throw new AdapterSecurityError('Adapter endpoint host is not allowed');
  }
  if (!loopbackHttpAllowed) {
    let records: Array<{ address: string }>;
    try {
      records = await (opts.lookupFn ?? defaultLookup)(url.hostname);
    } catch {
      throw new AdapterSecurityError('Adapter endpoint hostname could not be resolved');
    }
    if (!records.length || records.some((record) => isPrivateOrReservedIp(record.address))) {
      throw new AdapterSecurityError('Adapter endpoint resolves to a non-public address');
    }
  }
  return url;
}

export function signAdapterWebhook(args: {
  secret: string;
  rawBody: Buffer | string;
  timestamp?: number;
}): string {
  const timestamp = args.timestamp ?? Math.floor(Date.now() / 1000);
  const body = Buffer.isBuffer(args.rawBody) ? args.rawBody : Buffer.from(args.rawBody, 'utf8');
  const signature = createHmac('sha256', args.secret)
    .update(Buffer.from(`${timestamp}.`, 'utf8'))
    .update(body)
    .digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

export function verifyAdapterWebhook(args: {
  secret: string;
  rawBody: Buffer | string;
  header: string | null;
  toleranceSeconds?: number;
  now?: number;
}): boolean {
  if (!args.secret || !args.header || args.header.length > 512) return false;
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i.exec(args.header.trim());
  if (!match) return false;
  const timestamp = Number(match[1]);
  const now = args.now ?? Math.floor(Date.now() / 1000);
  const tolerance = args.toleranceSeconds ?? 300;
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > tolerance) return false;
  const expected = signAdapterWebhook({ secret: args.secret, rawBody: args.rawBody, timestamp });
  const expectedSignature = /v1=([0-9a-f]{64})$/i.exec(expected)?.[1] ?? '';
  const provided = Buffer.from(match[2].toLowerCase(), 'hex');
  const wanted = Buffer.from(expectedSignature, 'hex');
  return provided.length === wanted.length && timingSafeEqual(provided, wanted);
}

/** HMAC used for outbound adapter request signing. */
export function signAdapterRequest(secret: string, rawBody: Buffer | string): string {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  return createHmac('sha256', secret).update(body).digest('hex');
}
