// Scanner checks: known orphans, text that must be skipped, the private network guard, local scans. Run with `npm test`.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import http from 'node:http';
import dgram from 'node:dgram';
import { measure, discover, scan, launchGuarded, LAUNCH } from './scan.js';
import { isPrivateAddress } from './guard.js';

const html = `<body style="margin:0;font:16px/1.4 Arial">
  <p id="a" style="width:350px">This subtitle has nine words and ends with one orphan</p>
  <h1 style="width:240px;font-size:24px">Four words per line ok</h1>
  <h1 style="width:190px;font-size:32px">Natural wine from small growers, deliveredmonthly to us</h1>
  <p style="width:600px">This sentence has more than seven words in it<br>by hand</p>
  <p style="width:300px">The last line here is made of one very extraordinarilylongword</p>
  <p id="b" style="width:2000px">fits on <a href="#">one line</a> easily</p>
  <h2 style="width:590px;font-size:24px">A heading with many more words than a short title <em>of</em> it</h2>
  <p style="width:200px;display:none">aaaa bbbb cccc dddd eeee ffff gggg hidden</p>
</body>`;

const browser = await chromium.launch(LAUNCH);
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
await page.setContent(html);
const hits = await page.evaluate(measure);

await browser.close();

const texts = hits.map((h) => h.lastLine);
assert.ok(texts.includes('orphan'), 'lone last word found: ' + JSON.stringify(texts));
assert.ok(!hits.some((h) => h.text.startsWith('fits on')), 'one-line paragraph not flagged');
assert.ok(!texts.includes('hidden'), 'hidden paragraph skipped');
assert.ok(hits.some((h) => h.tag === 'h2' && h.words === 2), 'two-word last line through inline <em> found: ' + JSON.stringify(hits));
assert.equal(hits.length, 2, 'short title, stacked title, <br> line and wide last line skipped: ' + JSON.stringify(texts));
console.log('ok', hits.map((h) => `${h.tag}: "${h.lastLine}" (${h.words}w, ${h.lines} lines)`));

// Private addresses, including IPv6 forms that wrap an IPv4 one.
for (const ip of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fd12::1', 'fe90::1', '64:ff9b::a00:1', '2002:a00:1::1', 'x']) assert.ok(isPrivateAddress(ip), ip);
for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.ok(!isPrivateAddress(ip), ip);

// A scanned page must not reach this machine: not by image, frame, fetch, WebSocket, WebRTC or sitemap fetch.
let reached = [];
const canary = http.createServer((req, res) => { reached.push(req.url); res.end('x'); }).on('upgrade', (req, sock) => { reached.push(req.url); sock.destroy(); });
await new Promise((r) => canary.listen(0, r));
const udp = dgram.createSocket('udp4').on('message', () => reached.push('/webrtc'));
await new Promise((r) => udp.bind(0, '127.0.0.1', r));
const port = canary.address().port;
async function attack(b) {
  reached = [];
  const ctx = await b.newContext();
  const p = await ctx.newPage();
  await p.setContent(`<img src="http://127.0.0.1:${port}/img"><iframe src="http://localhost:${port}/frame"></iframe><img src="http://[::1]:${port}/v6">`);
  await p.evaluate(async ([port, udpPort]) => {
    fetch(`http://127.0.0.1:${port}/fetch`, { mode: 'no-cors' }).catch(() => {});
    new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${udpPort}` }] });
    pc.createDataChannel('x');
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((r) => setTimeout(r, 1500));
  }, [port, udp.address().port]);
  await p.goto(`http://127.0.0.1:${port}/goto`).catch(() => {});
  await discover(ctx, `http://127.0.0.1:${port}`);
  await b.close();
  return [...new Set(reached)].filter((u) => u !== '/favicon.ico').sort();
}
const open = await attack(await chromium.launch(LAUNCH));
for (const u of ['/img', '/frame', '/fetch', '/ws', '/goto', '/robots.txt']) assert.ok(open.includes(u), `control: an unguarded browser reaches ${u}: ${open}`);
assert.deepEqual(await attack(await launchGuarded()), []);
console.log('ok guard; unguarded browser reached', open.join(' '));

// A sitemap may only list web pages of the same site.
const fake = { request: { get: async (u) => ({ ok: () => true, dispose: async () => {}, text: async () => (u.endsWith('robots.txt') ? '' : '<urlset><loc>https://a.com/ok</loc><loc>javascript://a.com/%0aalert(1)</loc><loc>file://a.com/etc/hosts</loc><loc>https://b.com/x</loc></urlset>') }) } };
assert.deepEqual((await discover(fake, 'https://a.com')).pages, ['https://a.com/', 'https://a.com/ok']);
canary.close(); canary.closeAllConnections(); udp.close();
console.log('ok sitemap');

// Local scan: the sitemap lists the live address, the pages open on localhost. Without `local` it is refused.
const site = http.createServer((req, res) => {
  if (req.url === '/robots.txt') return res.end('Sitemap: https://live.example/sitemap.xml');
  if (req.url === '/sitemap.xml') return res.end('<urlset><loc>https://live.example/</loc><loc>https://live.example/about</loc></urlset>');
  res.setHeader('Content-Type', 'text/html').end(html);
});
await new Promise((r) => site.listen(0, r));
const home = `http://localhost:${site.address().port}`;
const opened = [];
let shots = 0;
await scan(home, (ev, d) => { if (ev === 'page') opened.push([d.url, d.ok]); if (ev === 'finding' && d.img) shots++; }, undefined, { local: true });
assert.deepEqual(opened.sort(), [[home + '/', true], [home + '/about', true]]);
assert.ok(shots > 0, 'screenshots taken');
await assert.rejects(scan(home.replace('localhost', '127.0.0.1')), /private address/);
site.close(); site.closeAllConnections();
console.log('ok local scan');
