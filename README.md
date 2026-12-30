# opencode-crawler

Fast web fetch + bulk research for [OpenCode](https://opencode.ai) V2: instant single searches and page fetches, plus parallel crawls of hundreds of URLs. Results go to files in your workspace — not into the model's context window. Self-contained search (DuckDuckGo/Bing + optional Exa/Tavily keys) — no dependence on OpenCode's websearch providers or their rate limits.

[![npm](https://img.shields.io/npm/v/opencode-crawler)](https://www.npmjs.com/package/opencode-crawler) [![license](https://img.shields.io/npm/l/opencode-crawler)](LICENSE)

## Tools

| Tool | What it does |
|---|---|
| `quick_search` | Fastest single lookup: one query, hedged parallel engines, short timeout, cached, inline results. |
| `fetch` | Fast fetch of one or more URLs inline (cached, no file writes). |
| `crawl` | Scrape many URLs in parallel. BFS from seeds (depth-limited, `same-host` by default, robots.txt respected), bulk-fetch a URL list file, or discover URLs via sitemap/feed modes. |
| `search` | Run many queries in parallel with direct search, dedupe result URLs, write results to files. |
| `search_crawl` | One call: search → dedupe → scrape the result pages (optionally following their links). |

## Install

via npm:

Add `"opencode-crawler"` to the `"plugins"` array in `opencode.json(c)` — OpenCode installs the package for you:

```jsonc
{
  "plugins": ["opencode-crawler"]
}
```

Or install the package globally with the OpenCode CLI: `opencode plugin add opencode-crawler`.

Global (clone into your OpenCode config plugins directory):

```sh
git clone https://github.com/CrownCCX/opencode-bulk-research.git
cp -r opencode-bulk-research ~/.config/opencode/plugins/
```

Project-local: copy the folder under `<project>/.opencode/plugins/`.

OpenCode auto-discovers plugins in those locations — no config changes needed. Optional plugin options (`opencode.json(c)` object form): `concurrency` (5), `searchConcurrency` (3), `delayMs` (200), `userAgent`, `respectRobots` (true).

## Usage

> Use search_crawl with queries ["opencode plugins", "opencode websearch providers"], perQueryLimit 5, maxPages 20, then summarize the findings from content.md.

> Use crawl with urlsFile "data/urls.txt", maxDepth 1, maxPages 200. Summarize the pages.jsonl.

Key `crawl` inputs: `urls` / `urlsFile` (.txt/.csv/.json), `maxPages` (200, cap 5000), `maxDepth` (2), `followLinks`, `scope` (`same-host`|`any`), `concurrency` (≤20), `delayMs` (+ jitter; robots `crawl-delay` wins), `timeoutMs`, `maxBytesPerPage`, `maxCharsPerPage`, `includePatterns`/`excludePatterns`, `format` (`markdown`|`text`|`html`).

Extras: `mode: "sitemap"` (discovers URLs from `sitemap.xml`/indexes/robots `Sitemap:` lines), `mode: "feeds"` (RSS/Atom article URLs), `resumeDir` + conditional requests (unchanged pages reuse the previous record), `saveImages: true` (downloads page images incl. `og:image` into `images/` with hashed deduped filenames), `writeCsv: true`.

Search is self-contained: hedged DuckDuckGo/Bing scraping by default, with optional `EXA_API_KEY` / `TAVILY_API_KEY` env vars (or plugin options `exaApiKey` / `tavilyApiKey`, `searchEngine`) for higher-quality results. It does not call OpenCode's websearch providers, so their rate limits and cooldowns don't apply.

The plugin also registers itself as a websearch provider (`opencode-crawler`, default) and, unless `allowBuiltinWebsearch: true` is set, denies the built-in `websearch` tool with a redirect to the `research` tools — so the model uses this plugin instead. Set `underlyingProvider: "<id>"` only if you explicitly want delegation back to OpenCode providers.

## Output

Jobs write to `bulk-research/<jobId>/` in the workspace (the directory name is historical — the package is now `opencode-crawler`):

- `manifest.json` — job metadata, options, stats, per-page index, skipped URLs with reasons
- `pages.jsonl` — one JSON record per page (written incrementally): url, final/canonical URL, title, description, headings, images, JSON-LD structured data, links, assets, content, content hash, ETag/Last-Modified
- `content.md` — all pages concatenated
- `pages.csv` — optional spreadsheet-friendly metadata index
- `images/` — optional downloaded images (content-hashed, deduped)

Large jobs return only stats + file paths; set `returnContent: true` for a small inline preview.

## Behavior & limits

- **Permissions:** every tool asks first (`webfetch`/`websearch` actions scoped to the exact URLs/queries).
- **Robots.txt:** respected by default; disallowed URLs are skipped and recorded. 401/403 on `/robots.txt` treats the host as fully disallowed.
- **Dedupe:** canonical URLs and redirect aliases collapse to one record.
- **Retries:** one retry on transient failures (429/502/503/504, network errors).
- **Extraction:** dependency-free HTML → markdown/text (headings, lists, links, meta, JSON-LD). No headless browser — JS-rendered pages yield limited text; the crawler stays on raw HTTP for speed.
- **Path safety:** URL-list reads and all outputs are confined to the workspace.

## Development

`index.ts` registers the tools; `core.ts` holds the crawler/search logic with no OpenCode imports, so it can be tested standalone. Requires an OpenCode V2 host (which provides `@opencode/plugin` at runtime — hence the peer dependency).

## License

MIT — see [LICENSE](LICENSE).
