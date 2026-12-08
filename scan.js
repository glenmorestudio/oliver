import { chromium } from 'playwright-core';
import { guardProxy, publicAddresses } from './guard.js';

// Most common screen sizes, StatCounter Global Stats, September 2026: top 3
// desktop, top 3 mobile, top tablet. Each is used as the CSS viewport.
// ponytail: real browser windows are narrower than the screen (window chrome,
// a 17px scrollbar on Windows). Add those offsets if users report misses.
export const VIEWPORTS = [
  { name: 'Desktop', width: 1920, height: 1080, mobile: false },
  { name: 'Desktop', width: 1536, height: 864, mobile: false },
  { name: 'Desktop', width: 1366, height: 768, mobile: false },
  { name: 'Tablet', width: 768, height: 1024, mobile: true },
  { name: 'Phone', width: 414, height: 896, mobile: true },
  { name: 'Phone', width: 390, height: 844, mobile: true },
  { name: 'Phone', width: 360, height: 800, mobile: true },
];

export const FREE_PAGES = Number(process.env.FREE_PAGES || 10);
const PAGE_CONCURRENCY = Number(process.env.PAGE_CONCURRENCY || 3);
const MAX_SHOTS = Number(process.env.MAX_SHOTS || 500);
// Discovery stops counting here; the largest paid scan is 2,000 pages.
const COUNT_CAP = 50000;
const NAV_TIMEOUT_MS = 25000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const LAUNCH_ARGS = ['--disable-dev-shm-usage'];
// Chromium's sandbox is on, except as root (Docker) or where NO_SANDBOX is set
// because the machine does not allow it. CHROME_PATH picks another Chromium.
export const LAUNCH = {
  args: LAUNCH_ARGS,
  chromiumSandbox: !(process.env.NO_SANDBOX || process.getuid?.() === 0),
  executablePath: process.env.CHROME_PATH || undefined,
};

/** A browser whose every request goes through the guard proxy. `<-loopback>` sends localhost there too; WebRTC may not go around it. */
export async function launchGuarded() {
  return chromium.launch({
    ...LAUNCH,
    args: [...LAUNCH_ARGS, '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    proxy: { server: await guardProxy(), bypass: '<-loopback>' },
  });
}

export function normalizeUrl(input, local = false) {
  const trimmed = String(input || '').trim();
  if (!trimmed) throw new Error('Enter a website address.');
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed;
  let u;
  try { u = new URL(withScheme); } catch { throw new Error(`"${trimmed}" is not a web address.`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https addresses can be scanned.');
  if (!local && !u.hostname.includes('.')) throw new Error(`"${u.hostname}" is not a public domain.`);
  return u;
}

const bareHost = (h) => h.replace(/^www\./, '');

// Fetched through the browser context, so the guard proxy covers redirects too.
async function fetchText(ctx, url) {
  try {
    const r = await ctx.request.get(url, { timeout: 10000 });
    const text = r.ok() ? (await r.text()).slice(0, 5_000_000) : '';
    await r.dispose();
    return text;
  } catch { return ''; }
}

const locs = (xml) => [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi)].map((m) => m[1].replace(/&amp;/g, '&'));

/**
 * List every page in the sitemap, in scan order. A site sitemap is usually an
 * index of child sitemaps (products, pages, posts), so take from each child in
 * turn: the first 10 pages then cover 10 templates instead of 10 products.
 * Returns { pages, source }: source is 'sitemap', or 'links' when there is no
 * sitemap and the home page's links are used.
 */
export async function discover(ctx, origin, homeLinks = [], local = false) {
  const host = bareHost(new URL(origin).hostname);
  // http and https only: javascript://host/ and file://host/ have a matching hostname too.
  const sameSite = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) && bareHost(x.hostname) === host; } catch { return false; } };

  // A local copy's sitemap often lists the live site's addresses: open the same paths locally.
  const list = (xml) => locs(xml).map((u) => {
    if (!local) return u;
    try { const x = new URL(u); return origin + x.pathname + x.search; } catch { return u; }
  });

  const robots = await fetchText(ctx, `${origin}/robots.txt`);
  const declared = [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]).filter(sameSite);
  const roots = declared.length ? declared : [`${origin}/sitemap.xml`];

  const buckets = [];
  for (const root of roots.slice(0, 3)) {
    const xml = await fetchText(ctx, root);
    if (/<sitemapindex/i.test(xml)) {
      for (const child of list(xml).filter(sameSite).slice(0, 60)) buckets.push(list(await fetchText(ctx, child)));
    } else if (xml) buckets.push(list(xml));
  }
  const source = buckets.some((b) => b.length) ? 'sitemap' : 'links';
  if (source === 'links') buckets.push(homeLinks);

  const picked = [origin + '/'];
  const seen = new Set(picked.map(key));
  for (let i = 0; picked.length < COUNT_CAP; i++) {
    let added = false;
    for (const b of buckets) {
      const u = b[i];
      if (!u) continue;
      added = true;
      // Pages only: skip any path with a file extension other than .html.
      if (!sameSite(u) || seen.has(key(u)) || /\.(?!html?$)[a-z0-9]{1,5}$/i.test(new URL(u).pathname)) continue;
      seen.add(key(u));
      picked.push(u);
      if (picked.length >= COUNT_CAP) break;
    }
    if (!added) break;
  }
  return { pages: picked, source };
}

function key(u) {
  const x = new URL(u);
  return bareHost(x.hostname) + (x.pathname.replace(/\/$/, '') || '/');
}

/**
 * Runs inside the page. Groups every visible text node under its nearest
 * non-inline ancestor (one paragraph, heading, button...), lays each word out
 * with a Range, and reads which line it landed on. A block whose last line
 * holds 1 or 2 words is reported, unless that looks fine or intended:
 *   - the text is under MIN_WORDS words (short titles, labels, buttons)
 *   - the last line starts at a <br> (the line was broken by hand)
 *   - it is a stacked title: up to 15 words, 3 or fewer per line
 *   - the last line is at least 40% as wide as the widest line
 * ponytail: a block that mixes its own text with child blocks is treated as
 * one paragraph. Split on child blocks if that shows false hits.
 */
export function measure() {
  const MIN_WORDS = 7;
  const vw = window.innerWidth;
  document.querySelectorAll('[data-orphan]').forEach((e) => e.removeAttribute('data-orphan'));
  const skip = 'script,style,noscript,svg,textarea,select,option,code,pre,[hidden],[aria-hidden="true"]';
  const groups = new Map();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.data.trim() ? 1 : 2) });
  for (let n; (n = walker.nextNode());) {
    const el = n.parentElement;
    if (!el || el.closest(skip)) continue;
    let b = el;
    while (b.parentElement && b !== document.body) {
      const d = getComputedStyle(b).display;
      if (d !== 'inline' && d !== 'contents') break;
      b = b.parentElement;
    }
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(n);
  }

  // Short CSS path (up to 3 levels, stops at an id) so a developer can find the element.
  const selectorOf = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 3; e = e.parentElement) {
      let p = e.tagName.toLowerCase();
      if (e.id) { parts.unshift(`${p}#${CSS.escape(e.id)}`); break; }
      const cls = [...e.classList].filter((c) => !/\d{3,}|:|^(is|has|js)-/.test(c)).slice(0, 2);
      if (cls.length) p += '.' + cls.map((c) => CSS.escape(c)).join('.');
      parts.unshift(p);
    }
    return parts.join(' > ');
  };

  const out = [];
  const range = document.createRange();
  for (const [block, nodes] of groups) {
    if (!block.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const br = block.getBoundingClientRect();
    if (br.width < 1 || br.right <= 0 || br.left >= vw) continue;

    const brs = [...block.querySelectorAll('br')].filter((b) => getComputedStyle(b).display !== 'none');
    const follows = (a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
    const lines = [];
    let last = null, prev = null;
    for (const n of nodes) {
      for (const m of n.data.matchAll(/\S+/g)) {
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const rects = range.getClientRects();
        const r = rects[rects.length - 1];
        if (!r || r.width === 0) continue;
        if (!last || r.top > last.top + r.height * 0.5) {
          // Text after a <br> is measured on its own.
          if (prev && prev !== n && brs.some((b) => follows(prev, b) && follows(b, n))) lines.length = 0;
          last = { top: r.top, words: [] };
          lines.push(last);
        }
        last.words.push({ text: m[0], rect: r });
        prev = n;
      }
    }
    if (lines.length < 2) continue;
    const tail = lines[lines.length - 1].words;
    // A trailing lone punctuation mark or emoji is not a word.
    const real = (line) => line.filter((w) => /[\p{L}\p{N}]/u.test(w.text));
    const words = real(tail);
    if (!words.length || words.length > 2) continue;

    const total = lines.reduce((sum, l) => sum + real(l.words).length, 0);
    if (total < MIN_WORDS) continue;
    if (total <= 15 && (total - words.length) / (lines.length - 1) <= 3) continue;
    const width = (line) => Math.max(...line.map((w) => w.rect.right)) - Math.min(...line.map((w) => w.rect.left));
    if (width(tail) >= 0.4 * Math.max(...lines.map((l) => width(l.words)))) continue;

    // Closed accordions and drawers keep their text laid out but clipped by an
    // ancestor with overflow hidden. Skip a hit whose last word is clipped away.
    const lw = tail[tail.length - 1].rect;
    let clipped = false;
    for (let a = block; a && a !== document.body && !clipped; a = a.parentElement) {
      if (getComputedStyle(a).overflow === 'visible') continue;
      const ar = a.getBoundingClientRect();
      clipped = lw.bottom <= ar.top + 1 || lw.top >= ar.bottom - 1 || lw.right <= ar.left + 1 || lw.left >= ar.right - 1;
    }
    if (clipped) continue;

    const box = tail.reduce((a, w) => ({
      left: Math.min(a.left, w.rect.left), top: Math.min(a.top, w.rect.top),
      right: Math.max(a.right, w.rect.right), bottom: Math.max(a.bottom, w.rect.bottom),
    }), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });

    // Tag the block so the screenshot step can find it again after scrolling.
    block.setAttribute('data-orphan', out.length);
    out.push({
      tag: block.tagName.toLowerCase(),
      selector: selectorOf(block),
      text: block.innerText.replace(/\s+/g, ' ').trim().slice(0, 400),
      lastLine: tail.map((w) => w.text).join(' '),
      words: words.length,
      lines: lines.length,
      // Last line box, relative to the block's top-left corner.
      word: { x: box.left - br.left, y: box.top - br.top, w: box.right - box.left, h: box.bottom - box.top },
    });
  }
  return out;
}

// Modals, age gates and cookie walls cover the copy and often lock scrolling.
// Hide any fixed element over 30% of the screen and unlock the page.
function unblock() {
  for (const el of [document.documentElement, document.body]) el.style.setProperty('overflow', 'visible', 'important');
  const area = innerWidth * innerHeight * 0.3;
  for (const el of document.querySelectorAll('body *')) {
    if (getComputedStyle(el).position !== 'fixed') continue;
    const r = el.getBoundingClientRect();
    if (r.width * r.height > area) el.style.setProperty('display', 'none', 'important');
  }
}

// Reveal-on-scroll and lazy sections stay at opacity 0 until scrolled past.
async function settle(page) {
  await page.evaluate(unblock).catch(() => {});
  await page.evaluate(async () => {
    const step = innerHeight * 0.8;
    for (let y = 0; y < document.body.scrollHeight && y < 40000; y += step) {
      scrollTo({ top: y, behavior: 'instant' });
      await new Promise((r) => setTimeout(r, 60));
    }
    scrollTo({ top: 0, behavior: 'instant' });
    await document.fonts.ready;
  }).catch(() => {});
  await page.waitForTimeout(600);
}

// Crop: the last line plus up to 200px of the block above it, with the last
// line outlined. Sticky headers are hidden for the shot so they do not cover it.
async function shoot(page, i, f, vp) {
  const box = await page.evaluate(({ i, word }) => {
    const el = document.querySelector(`[data-orphan="${i}"]`);
    if (!el) return null;
    let r = el.getBoundingClientRect();
    // Instant: on a site with smooth scrolling the shot was taken before the page arrived.
    scrollBy({ top: r.top + word.y - innerHeight / 2, behavior: 'instant' });
    r = el.getBoundingClientRect();
    window.__orphanHidden = [];
    for (const n of document.querySelectorAll('body *')) {
      const p = getComputedStyle(n).position;
      if ((p === 'fixed' || p === 'sticky') && !n.contains(el)) {
        window.__orphanHidden.push([n, n.style.visibility]);
        n.style.visibility = 'hidden';
      }
    }
    const m = document.createElement('div');
    m.id = '__orphan_mark';
    Object.assign(m.style, {
      position: 'fixed', left: r.left + word.x - 3 + 'px', top: r.top + word.y - 2 + 'px', width: word.w + 6 + 'px', height: word.h + 4 + 'px',
      outline: '3px solid #e5341b', background: 'rgba(229,52,27,.14)', zIndex: 2147483647, pointerEvents: 'none', borderRadius: '3px',
    });
    document.body.appendChild(m);
    return { left: r.left, right: r.right, top: r.top, bottom: r.top + word.y + word.h, wordTop: r.top + word.y };
  }, { i, word: f.word }).catch(() => null);
  if (!box) return null;

  const pad = 16;
  const x = Math.max(0, box.left - pad);
  const right = Math.min(vp.width, box.right + pad);
  const y = Math.max(0, box.top - 40, box.wordTop - 200);
  const bottom = Math.min(vp.height, box.bottom + pad);
  let img = null;
  if (bottom - y > 8 && right - x > 8) {
    img = await page.screenshot({ type: 'jpeg', quality: 70, scale: 'css', clip: { x, y, width: right - x, height: bottom - y } }).catch(() => null);
  }
  await page.evaluate(() => {
    document.getElementById('__orphan_mark')?.remove();
    for (const [n, v] of window.__orphanHidden || []) n.style.visibility = v;
  }).catch(() => {});
  return img;
}

async function scanPage(contexts, url, state, emit) {
  // Page lists saved by older versions were not filtered by scheme.
  if (!/^https?:/i.test(url)) throw new Error('Not a web page address');
  const findings = [];
  for (const [mobile, ctx] of contexts) {
    const page = await ctx.newPage();
    try {
      const vps = VIEWPORTS.filter((v) => v.mobile === mobile);
      await page.setViewportSize({ width: vps[0].width, height: vps[0].height });
      const resp = await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
      if (resp && resp.status() >= 400) throw new Error(`HTTP ${resp.status()}`);
      if (!state.local) await publicAddresses(new URL(page.url()).hostname);
      await page.waitForTimeout(1200);
      for (const vp of vps) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await settle(page);
        const found = await page.evaluate(measure);
        for (const [i, f] of found.entries()) {
          const id = `${vp.width}|${f.text}`;
          // Headers and footers repeat on every page; screenshot them once.
          const first = !state.seen.has(id);
          state.seen.add(id);
          const buf = first && state.shots < state.maxShots ? await shoot(page, i, f, vp) : null;
          let img = null;
          if (buf) { state.shots++; img = await state.shot(buf); }
          const hit = { id, url, viewport: `${vp.width}x${vp.height}`, device: vp.name, tag: f.tag, selector: f.selector, text: f.text, lastLine: f.lastLine, words: f.words, lines: f.lines, img };
          findings.push(hit);
          emit('finding', hit);
        }
      }
    } finally {
      await page.close().catch(() => {});
    }
  }
  return findings;
}

export const SIZES = VIEWPORTS.map((v) => ({ size: `${v.width}x${v.height}`, device: v.name }));
const dataUrl = (buf) => 'data:image/jpeg;base64,' + buf.toString('base64');

/**
 * opts (all optional):
 *   limit        pages to scan (default FREE_PAGES)
 *   concurrency  pages open at once
 *   pages        page list from an earlier run; skips discovery (resume)
 *   skip         Set of URLs already scanned (resume)
 *   seen, shots  screenshot state from an earlier run (resume)
 *   maxShots     screenshot cap
 *   local        scan a private address, such as localhost, without the guard. For your own
 *                machine only: never set it from a web request.
 *   shot         async (jpegBuffer) => img src; default inlines a data URL
 */
export async function scan(input, emit = () => {}, aborted = () => false, opts = {}) {
  const local = opts.local === true;
  const target = normalizeUrl(input, local);
  if (!local) await publicAddresses(target.hostname);
  const browser = local ? await chromium.launch(LAUNCH) : await launchGuarded();
  try {
    const contexts = [
      [false, await browser.newContext({ userAgent: UA, locale: 'en-US' })],
      [true, await browser.newContext({ userAgent: UA_MOBILE, locale: 'en-US', isMobile: true, hasTouch: true, deviceScaleFactor: 2 })],
    ];
    const state = { local, seen: opts.seen || new Set(), shots: opts.shots || 0, maxShots: opts.maxShots || MAX_SHOTS, shot: opts.shot || dataUrl };
    const limit = opts.limit || FREE_PAGES;
    let pages = opts.pages;

    if (!pages) {
      const found = await discoverFrom(target, contexts[0][1], emit, local);
      pages = found.list.slice(0, limit);
      emit('pages', { origin: found.origin, total: found.list.length, source: found.source, pages, viewports: SIZES });
    }

    const queue = pages.filter((u) => !opts.skip?.has(u));
    let done = pages.length - queue.length;
    const worker = async () => {
      for (let url; !aborted() && (url = queue.shift());) {
        try {
          await scanPage(contexts, url, state, emit);
          emit('page', { url, ok: true, done: ++done, total: pages.length });
        } catch (err) {
          // A dead browser fails every page that follows; stop instead of reporting them all.
          if (!browser.isConnected()) throw err;
          emit('page', { url, ok: false, error: err.message.split('\n')[0], done: ++done, total: pages.length });
        }
      }
    };
    await Promise.all(Array.from({ length: opts.concurrency || PAGE_CONCURRENCY }, worker));
    return { pages: pages.length };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function discoverFrom(target, ctx, emit, local) {
  emit('status', { message: `Opening ${target.hostname}` });
  const home = await ctx.newPage();
  let origin = target.origin;
  let links = [];
  try {
    await home.goto(target.href, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    origin = new URL(home.url()).origin;
    links = await home.$$eval('a[href]', (as) => as.map((a) => a.href.split('#')[0]));
  } catch (err) {
    throw new Error(`Could not open ${target.hostname}: ${err.message.split('\n')[0]}`);
  } finally { await home.close(); }
  if (!local) await publicAddresses(new URL(origin).hostname);

  const { pages, source } = await discover(ctx, origin, links, local);
  return { origin, source, list: pages };
}
