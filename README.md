# Oliver

Finds orphans: words left alone on the last line of a paragraph. Oliver opens each page of a website in Chromium at 7 common screen sizes, reads which line each word lands on, and lists the text that ends in a short line of 1 or 2 words.

Named after Oliver Twist. To scan a site without installing anything, use [oliver.glenmorestudio.com](https://oliver.glenmorestudio.com): 10 pages are free, whole sites are paid.

## Install

Needs Node 22 or newer.

```
npm install
npm run setup
```

`npm run setup` downloads Chromium.

## Use

```
node cli.js example.com
node cli.js localhost:3000 --pages 50 --shots shots
```

- `--pages` is the number of pages to scan. The default is 10. Pages come from the sitemap, or from the home page's links when there is no sitemap.
- `--shots` saves a screenshot of each orphan in that folder.
- The exit code is 0 when nothing is found, 1 when orphans are found and 2 when the scan or a page fails, so a build can stop on it.

When you scan localhost, Oliver opens the sitemap's paths on localhost, even if the sitemap lists your live address.

## What it skips

- Text under 7 words.
- Stacked titles: up to 15 words, 3 or fewer per line.
- Lines broken by hand with `<br>`.
- Last lines at least 40% as wide as the widest line.

## How to fix an orphan

- Paragraphs: add `text-wrap: pretty` to their CSS.
- Headings: add `text-wrap: balance`.
- A line that still breaks: join its last 2 or 3 words with `&nbsp;`.

## Running it on a server

`guard.js` sends the browser's requests through a local proxy that refuses private network addresses. `scan()` uses it unless you pass `local: true`. Never pass `local: true` for an address that came from someone else.

Chromium's sandbox is on, except when Oliver runs as root. If Chromium cannot start because the machine does not allow the sandbox, set `NO_SANDBOX=1` and scan only sites you trust.

## License

MIT
