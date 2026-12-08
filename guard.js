// Keeps the scanner off private networks. Every request a scanned page makes
// (images, frames, scripts, redirects, WebSockets) goes through this local
// proxy. It looks the host up once, refuses private addresses, and connects to
// the address it checked, so a second DNS answer cannot swap in another one.
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [base, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(base, bits, 'ipv4');
// IPv6: only 2000::/3 is public, minus the Teredo and 6to4 ranges that wrap an IPv4 address.
const global6 = new net.BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
blocked.addSubnet('2001::', 32, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) return blocked.check(ip, 'ipv4');
  return !net.isIPv6(ip) || !global6.check(ip, 'ipv6') || blocked.check(ip, 'ipv6');
}

/** Looks a host up and returns its addresses; throws if any of them is private. */
export async function publicAddresses(hostname) {
  let records;
  try { records = await dns.lookup(hostname.replace(/^\[|\]$/g, ''), { all: true, order: 'ipv4first' }); } catch { throw new Error(`Could not find ${hostname}. Check the spelling.`); }
  if (!records.length || records.some((r) => isPrivateAddress(r.address))) throw new Error(`${hostname} resolves to a private address and cannot be scanned.`);
  return records;
}

// Connection options that can only reach the checked addresses.
async function pinned(url) {
  const records = await publicAddresses(url.hostname);
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port) || 80,
    autoSelectFamily: true,
    lookup: (_host, opts, cb) => (opts.all ? cb(null, records) : cb(null, records[0].address, records[0].family)),
  };
}

let ready;
/** Starts the proxy on first use and returns its address. One per process. */
export function guardProxy() {
  return ready ||= new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url);
        if (url.protocol !== 'http:') throw new Error('http only');
        const { 'proxy-connection': _, ...headers } = req.headers;
        const up = http.request({ ...await pinned(url), method: req.method, path: url.pathname + url.search, headers, agent: false }, (r) => {
          res.writeHead(r.statusCode, r.headers);
          r.on('error', () => res.destroy());
          r.pipe(res);
        });
        up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
        res.on('close', () => up.destroy());
        req.pipe(up);
      } catch { res.writeHead(403).end(); }
    });
    // https and WebSockets: an encrypted tunnel to the checked address.
    server.on('connect', async (req, client, head) => {
      client.on('error', () => {});
      try {
        const up = net.connect(await pinned(new URL('http://' + req.url)), () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          up.write(head);
          up.pipe(client).pipe(up);
        });
        up.on('error', () => client.destroy());
        up.on('close', () => client.destroy());
        client.on('close', () => up.destroy());
        if (client.destroyed) up.destroy();
      } catch { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    server.unref();
  });
}
