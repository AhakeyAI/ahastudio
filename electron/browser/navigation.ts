import { BlockList, isIP, isIPv4, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { Resolver } from 'node:dns/promises';

const special = new BlockList();
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
]) {
  const [ip, bits] = cidr.split('/');
  special.addSubnet(ip, Number(bits), isIPv4(ip) ? 'ipv4' : 'ipv6');
}
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');

export function publicIP(ip: string): boolean {
  if (isIPv4(ip)) return !special.check(ip);
  return isIPv6(ip) && !ip.includes('%') && global6.check(ip, 'ipv6') && !special.check(ip, 'ipv6');
}

export const localHost = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);

export function permitted(raw: string, socket = false): URL | null {
  try {
    const u = new URL(raw);
    if (!['https:', 'http:'].includes(u.protocol) && !(socket && ['wss:', 'ws:'].includes(u.protocol))) return null;
    if (u.username || u.password) return null;
    if (localHost(u.hostname)) return u;
    const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (isIP(host)) return publicIP(host) ? u : null;
    return host.includes('.') && !/(?:^|\.)(localhost|local|internal|home|lan|arpa|onion)$/i.test(host) ? u : null;
  } catch {
    return null;
  }
}

/** The http(s) origin of a page or socket on this machine, or null. */
export function devOrigin(raw: string) {
  const url = permitted(raw, true);
  if (!url || !localHost(url.hostname)) return null;
  if (url.protocol === 'ws:') url.protocol = 'http:';
  if (url.protocol === 'wss:') url.protocol = 'https:';
  return url.origin;
}

/** What a local development page may load: itself, and what it needs from other local servers (an API, a socket). */
export function devResource(raw: string, page: string, mainFrame: boolean, restricted: (url: URL) => boolean) {
  const origin = devOrigin(raw);
  return !!origin && !restricted(new URL(origin)) && (!mainFrame || origin === page);
}

export type Engine = 'google' | 'bing' | 'off';
export function destination(input: string, engine: Engine): URL | null {
  const s = input.trim();
  if (
    !s ||
    s.length > 4096 ||
    /[\\\r\n\0]|^[/.~]|^(?:sk-|gh[pousr]_|Bearer\s)|(?:password|token|api[_-]?key|secret)\s*[:=]/i.test(s)
  )
    return null;
  if (/^https?:\/\//i.test(s))
    return permitted(s.replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/?#]|$)/i, (_, scheme) => scheme + '127.0.0.1'));
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(s)) {
    return permitted('http://' + s.replace(/^0\.0\.0\.0/, '127.0.0.1'));
  }
  if (/^[^\s/?#:]+\.[^\s/?#:]+(?=[:/?#]|$)/.test(s)) return permitted('https://' + s);
  if (/^[a-z][\w+.-]*:|@|^[\w-]{32,}$/i.test(s) || engine === 'off') return null;
  const result = new URL(engine === 'google' ? 'https://www.google.com/search' : 'https://www.bing.com/search');
  result.searchParams.set('q', s);
  return result;
}

async function resolveHost(host: string) {
  const dns = new Resolver({ timeout: 3000, tries: 2 });
  const empty = (err: NodeJS.ErrnoException): string[] => {
    if (err.code === 'ENODATA') return [];
    throw err;
  };
  const [four, six] = await Promise.all([dns.resolve4(host).catch(empty), dns.resolve6(host).catch(empty)]);
  return [...four, ...six];
}

const ownAddresses = () =>
  new Set(
    Object.values(networkInterfaces())
      .flat()
      .map((i) => i?.address),
  );

// Proxies such as Clash and sing-box may answer every name from this range ("fake-ip") and resolve it themselves.
const fakeRange = new BlockList();
fakeRange.addSubnet('198.18.0.0', 15);
/** The answers without the placeholder IPv6 ones that come with a fake IPv4 address. */
function answers(all: string[]) {
  const four = all.filter(isIPv4);
  const fake = four.length > 0 && four.every((ip) => fakeRange.check(ip));
  return { fake, list: fake ? all.filter((ip) => isIPv4(ip) || !/^fd/i.test(ip)) : all };
}

// Validate every answer and give the connector only a numeric address.
export async function publicAddresses(url: URL, lookup = resolveHost) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (localHost(url.hostname)) throw Error('local');
  const literal = isIP(host) > 0;
  const { fake, list } = answers(literal ? [host] : await lookup(host));
  const own = ownAddresses();
  const usable = (ip: string) => !own.has(ip) && (publicIP(ip) || (!literal && fake && isIPv4(ip)));
  if (!list.length || !list.every(usable)) throw Error('private');
  return [...new Set(list)].sort((a, b) => Number(isIPv4(b)) - Number(isIPv4(a)));
}

const nearby = new BlockList();
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16']) {
  const [ip, bits] = cidr.split('/');
  nearby.addSubnet(ip, Number(bits));
}
for (const [ip, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10]] as const) nearby.addSubnet(ip, bits, 'ipv6');
const inside = (ip: string) => nearby.check(ip, isIPv4(ip) ? 'ipv4' : 'ipv6');

async function anyAnswers(host: string) {
  const dns = new Resolver({ timeout: 800, tries: 1 });
  const all = await Promise.allSettled([dns.resolve4(host), dns.resolve6(host)]);
  return all.flatMap((one) => (one.status === 'fulfilled' ? one.value : []));
}

/**
 * The name an upstream proxy may be asked for. The proxy resolves it: local answers can be wrong or
 * missing where a proxy is needed at all, so they only serve to refuse names that lead to this
 * machine or its network.
 */
export async function proxiedHost(url: URL, lookup = anyAnswers) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return (await publicAddresses(url))[0];
  if (localHost(url.hostname)) throw Error('local');
  const { list } = answers(await lookup(host).catch(() => []));
  const own = ownAddresses();
  if (list.some((ip) => own.has(ip) || inside(ip))) throw Error('private');
  return host;
}

/** Upstreams to try in order from a system route like `PROXY a:1; DIRECT`; null stands for a direct connection. */
export function upstreams(route: string): (string | null)[] {
  return route
    .split(';')
    .map((part) => part.trim())
    .flatMap((part) => {
      if (part === 'DIRECT') return [null];
      const host = /^PROXY ([^\s;]+)$/.exec(part)?.[1];
      return host ? ['http://' + host] : [];
    });
}
