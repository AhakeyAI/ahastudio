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

// Validate every answer and give the connector only a numeric address.
export async function publicAddresses(url: URL, lookup = resolveHost) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (localHost(url.hostname)) throw Error('local');
  const all = isIP(host) ? [host] : await lookup(host);
  const own = new Set(
    Object.values(networkInterfaces())
      .flat()
      .map((i) => i?.address),
  );
  if (!all.length || all.some((ip) => !publicIP(ip) || own.has(ip))) throw Error('private');
  return [...new Set(all)].sort((a, b) => Number(isIPv4(b)) - Number(isIPv4(a)));
}
