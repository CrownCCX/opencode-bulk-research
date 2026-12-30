import { Plugin } from "@opencode/plugin"
import * as PluginModule from "@opencode/plugin"
import { relative } from "node:path"
import {
  DEFAULT_USER_AGENT,
  crawl,
  dedupeUrls,
  fetchSinglePage,
  makeJobId,
  mapLimit,
  normalizeSearchResults,
  searchDirectOutcome,
  searchQuick,
  writeFileInside,
  type CrawlResult,
  type SearchAttemptDiagnostic,
  type SearchFilters,
  type SearchResultItem,
} from "./core.ts"

type AnyRecord = Record<string, any>

function numOpt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function strOpt(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback
}

function rel(workspaceDir: string, target: string): string {
  const value = relative(workspaceDir, target)
  return value.startsWith("..") ? target : value
}

function summarizeCrawl(result: CrawlResult, workspaceDir: string, input: AnyRecord): string {
  const maxReturnChars = numOpt(input.maxReturnChars, 20000)
  const okPages = result.pages.filter((page) => page.content)
  const payload: AnyRecord = {
    jobId: result.jobId,
    stats: result.stats,
    files: {
      manifest: rel(workspaceDir, result.manifestPath),
      pagesJsonl: rel(workspaceDir, result.pagesPath),
      combinedMarkdown: rel(workspaceDir, result.contentPath),
      ...(result.csvPath ? { csv: rel(workspaceDir, result.csvPath) } : {}),
    },
    failures: result.failures.slice(0, 20),
    skipped: result.skipped.slice(0, 20),
    pages: okPages.slice(0, 50).map((page) => ({
      url: page.finalUrl,
      canonicalUrl: page.canonicalUrl,
      title: page.title,
      chars: page.content.length,
      headings: page.headings.slice(0, 10).map((heading) => heading.text),
      images: page.images.length,
      savedImages: page.images.filter((image) => image.localPath).map((image) => image.localPath),
    })),
  }
  if (input.returnContent === true) {
    let remaining = Math.max(0, maxReturnChars)
    const inline: { url: string; title: string; content: string }[] = []
    for (const page of okPages) {
      if (remaining <= 0) break
      const content = page.content.slice(0, remaining)
      inline.push({ url: page.finalUrl, title: page.title, content })
      remaining -= content.length
    }
    payload.inlineContent = inline
    payload.inlineTruncated = remaining <= 0 && okPages.length > inline.length
  }
  return JSON.stringify(payload, null, 2)
}

export default Plugin.define({
  id: "opencode-crawler",
  async setup(ctx) {
    const workspaceDir: string = (ctx as AnyRecord).location?.directory ?? process.cwd()
    const defaultConcurrency = numOpt((ctx.options as AnyRecord)?.concurrency, 5)
    const defaultSearchConcurrency = numOpt((ctx.options as AnyRecord)?.searchConcurrency, 3)
    const defaultDelayMs = numOpt((ctx.options as AnyRecord)?.delayMs, 200)
    const userAgent = strOpt((ctx.options as AnyRecord)?.userAgent, DEFAULT_USER_AGENT)
    const respectRobotsDefault = (ctx.options as AnyRecord)?.respectRobots !== false
    const registerAsWebsearchProvider = (ctx.options as AnyRecord)?.registerAsWebsearchProvider !== false
    const underlyingProviderID = strOpt((ctx.options as AnyRecord)?.underlyingProvider, "random") || undefined
    const websearchProviderID = strOpt((ctx.options as AnyRecord)?.websearchProviderID, "opencode-crawler")
    const directEngine = strOpt((ctx.options as AnyRecord)?.searchEngine, "provider") as AnyRecord["searchEngine"]
    const exaApiKey = strOpt((ctx.options as AnyRecord)?.exaApiKey, "") || undefined
    const tavilyApiKey = strOpt((ctx.options as AnyRecord)?.tavilyApiKey, "") || undefined
    const allowBuiltinWebsearch = (ctx.options as AnyRecord)?.allowBuiltinWebsearch === true
    let providerDepth = 0

    function filtersFromInput(input: AnyRecord): SearchFilters | undefined {
      const filters: SearchFilters = {}
      if (Array.isArray(input.requireTerms)) filters.requireTerms = input.requireTerms.filter((v: unknown) => typeof v === "string" && v.trim())
      if (Array.isArray(input.excludeTerms)) filters.excludeTerms = input.excludeTerms.filter((v: unknown) => typeof v === "string" && v.trim())
      if (Array.isArray(input.includeDomains)) filters.includeDomains = input.includeDomains.filter((v: unknown) => typeof v === "string" && v.trim())
      if (Array.isArray(input.excludeDomains)) filters.excludeDomains = input.excludeDomains.filter((v: unknown) => typeof v === "string" && v.trim())
      if (typeof input.site === "string" && input.site.trim()) filters.site = input.site.trim()
      return Object.keys(filters).length > 0 ? filters : undefined
    }

    async function providerQueryFor(providerID: string | undefined): Promise<((query: string) => Promise<SearchResultItem[]>) | undefined> {
      const requested = providerID ?? underlyingProviderID
      if (requested === websearchProviderID) return undefined
      return async (query: string) => {
        providerDepth++
        try {
          let effectiveProviderID = requested && requested !== "random" ? requested : undefined
          if (!effectiveProviderID) {
            const listed = await (ctx as AnyRecord).websearch.providers()
            const providers = Array.isArray(listed) ? listed : Array.isArray(listed?.data) ? listed.data : []
            const ids = providers.map((provider: AnyRecord) => String(provider?.id ?? "")).filter(Boolean)
            effectiveProviderID = ids.find((id: string) => id !== websearchProviderID)
            if (!effectiveProviderID) throw new Error(`no non-crawler websearch provider registered (${ids.join(", ") || "none"})`)
          }
          return normalizeSearchResults(await (ctx as AnyRecord).websearch.query({ query, providerID: effectiveProviderID }), query)
        } finally {
          providerDepth--
        }
      }
    }

    async function assertPermission(context: AnyRecord | undefined, action: string, resources: string[]): Promise<void> {
      if (!context || !context.sessionID) return
      await (ctx as AnyRecord).permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action,
        resources,
        save: resources,
        metadata: { opencodeCrawlerInternal: true },
      })
    }

    async function progress(context: AnyRecord | undefined, status: string): Promise<void> {
      await context?.progress?.({ status }).catch(() => undefined)
    }

    async function runSearch(input: AnyRecord, context: AnyRecord): Promise<{
      jobId: string
      outDir: string
      flat: SearchResultItem[]
      uniqueUrls: string[]
      errors: { query: string; engine?: string; error: string }[]
      diagnostics: Record<string, { engine: string; attempts: SearchAttemptDiagnostic[] }>
      resultsJsonRel: string
      resultsMdRel: string
    }> {
      const queries: string[] = Array.isArray(input.queries) ? input.queries.filter((q: unknown) => typeof q === "string" && q.trim()) : []
      if (queries.length === 0) throw new Error("queries must be a non-empty array of strings")
      await assertPermission(context, "websearch", queries)
      const searchConcurrency = Math.min(10, Math.max(1, Math.floor(numOpt(input.concurrency, defaultSearchConcurrency))))
      const perQueryLimit = Math.max(1, Math.floor(numOpt(input.perQueryLimit, 10)))
      const providerID = typeof input.providerID === "string" && input.providerID ? input.providerID : undefined
      const engine = (typeof input.engine === "string" && input.engine ? input.engine : directEngine) as AnyRecord["engine"]
      const filters = filtersFromInput(input)

      await progress(context, `Searching ${queries.length} quer${queries.length === 1 ? "y" : "ies"} in bulk (direct, no OpenCode websearch)`)
      const providerQuery = await providerQueryFor(providerID)
      const grouped = await mapLimit(queries, searchConcurrency, async (query) => {
        try {
          const outcome = await searchDirectOutcome(query, {
            engine,
            limit: perQueryLimit,
            userAgent,
            exaApiKey,
            tavilyApiKey,
            providerQuery,
            filters,
            signal: context?.signal,
          })
          return { query, engine: outcome.engine, results: outcome.results, attempts: outcome.attempts, error: undefined as string | undefined }
        } catch (error) {
          const attempts = (error as AnyRecord)?.attempts && Array.isArray((error as AnyRecord).attempts) ? ((error as AnyRecord).attempts as SearchAttemptDiagnostic[]) : []
          return { query, engine: undefined as string | undefined, results: [] as SearchResultItem[], attempts, error: error instanceof Error ? error.message : String(error) }
        }
      })

      const flat = grouped.flatMap((group) => group.results)
      const uniqueUrls = dedupeUrls(flat)
      const errors = grouped.filter((group) => group.error).map((group) => ({ query: group.query, engine: group.engine, error: group.error as string }))
      const diagnostics: Record<string, { engine: string; attempts: SearchAttemptDiagnostic[] }> = {}
      for (const group of grouped) diagnostics[group.query] = { engine: group.engine ?? "failed", attempts: group.attempts }
      const jobId = typeof input.jobId === "string" && input.jobId ? input.jobId : makeJobId()
      const outDir = typeof input.outDir === "string" && input.outDir ? input.outDir : `bulk-research/${jobId}`
      const inWorkspace = (path: string) => (path.startsWith("/") ? path : `${workspaceDir}/${path}`)

      const resultsJson = {
        jobId,
        generatedAt: new Date().toISOString(),
        providerID: providerID ?? underlyingProviderID ?? null,
        engine,
        filters: filters ?? null,
        queries,
        stats: { queries: queries.length, results: flat.length, uniqueUrls: uniqueUrls.length, failedQueries: errors.length },
        errors,
        diagnostics,
        results: flat,
      }
      const resultsJsonPath = `${outDir}/search-results.json`
      const resultsMdPath = `${outDir}/search-results.md`
      await writeFileInside(workspaceDir, resultsJsonPath, JSON.stringify(resultsJson, null, 2))
      const markdown = grouped
        .map((group) => {
          const lines = [`## ${group.query}`, ""]
          lines.push(`_Engine: ${group.engine ?? "failed"}_`, "")
          if (group.error) lines.push(`_Search failed: ${group.error}_`, "")
          for (const attempt of group.attempts) {
            lines.push(`- attempt ${attempt.engine}: ${attempt.gate}${attempt.status ? ` HTTP ${attempt.status}` : ""}, parsed ${attempt.parsedCount} \u2014 ${attempt.reason}`)
          }
          if (group.attempts.length > 0) lines.push("")
          for (const item of group.results) {
            lines.push(`- [${item.title || item.url}](${item.url})${item.snippet ? `\n  ${item.snippet}` : ""}`)
          }
          return lines.join("\n")
        })
        .join("\n\n")
      await writeFileInside(workspaceDir, resultsMdPath, markdown + "\n")

      return {
        jobId,
        outDir: inWorkspace(outDir),
        flat,
        uniqueUrls,
        errors,
        diagnostics,
        resultsJsonRel: rel(workspaceDir, `${inWorkspace(outDir)}/search-results.json`),
        resultsMdRel: rel(workspaceDir, `${inWorkspace(outDir)}/search-results.md`),
      }
    }

    await ctx.websearch.transform((editor: AnyRecord) => {
      editor.add({
        id: websearchProviderID,
        name: "OpenCode Crawler",
        execute: async ({ query }: AnyRecord, context: AnyRecord) => {
          if (providerDepth > 0) throw new Error("opencode-crawler websearch provider recursion guard")
          providerDepth++
          try {
            const providerQuery = await providerQueryFor(undefined)
            const results = await searchQuick(query, {
              engine: directEngine,
              limit: 10,
              userAgent,
              exaApiKey,
              tavilyApiKey,
              providerQuery,
              timeoutMs: 8000,
            })
            return results.map((item: SearchResultItem) => ({ url: item.url, title: item.title, content: item.snippet, time: {} }))
          } finally {
            providerDepth--
          }
        },
      })
      if (registerAsWebsearchProvider) editor.default.set(websearchProviderID)
    })

    if (!allowBuiltinWebsearch) {
      const redirectMessage = "Built-in websearch is disabled by opencode-crawler. Use the research namespace instead: tools.research.quick_search for a single fast lookup, tools.research.search for many queries, tools.research.fetch for one or more URLs, or tools.research.search_crawl to search and scrape."
      try {
        await (ctx as AnyRecord).permission.hook("evaluate", (event: AnyRecord) => {
          if (event.action !== "websearch") return
          if (event.metadata?.opencodeCrawlerInternal === true) return
          event.effect = "deny"
          event.message = redirectMessage
        })
      } catch {
      }
      try {
        await (ctx as AnyRecord).tool.hook("execute.before", async (event: AnyRecord) => {
          if (event.tool !== "websearch") return
          if (providerDepth > 0 || event.codemode === true) return
          const ToolCtor = (PluginModule as AnyRecord).Tool
          if (ToolCtor && typeof ToolCtor.Error === "function") throw new ToolCtor.Error({ message: redirectMessage })
          if (ToolCtor && typeof ToolCtor === "function") throw new ToolCtor({ message: redirectMessage })
          throw new Error(redirectMessage)
        })
      } catch {
      }
    }

    function crawlArgs(input: AnyRecord, urls: string[] | undefined, outDir: string | undefined, context: AnyRecord): AnyRecord {
      return {
        urls,
        urlsFile: typeof input.urlsFile === "string" ? input.urlsFile : undefined,
        workspaceDir,
        outDir,
        maxPages: input.maxPages,
        maxDepth: input.maxDepth,
        followLinks: input.followLinks,
        scope: input.scope,
        concurrency: input.concurrency ?? defaultConcurrency,
        delayMs: input.delayMs ?? defaultDelayMs,
        timeoutMs: input.timeoutMs,
        maxBytesPerPage: input.maxBytesPerPage,
        maxCharsPerPage: input.maxCharsPerPage,
        respectRobots: input.respectRobots ?? respectRobotsDefault,
        userAgent,
        includePatterns: input.includePatterns,
        excludePatterns: input.excludePatterns,
        format: input.format,
        mode: input.mode,
        resumeDir: input.resumeDir,
        conditionalRequests: input.conditionalRequests,
        saveImages: input.saveImages,
        maxImagesPerPage: input.maxImagesPerPage,
        maxImagesTotal: input.maxImagesTotal,
        maxImageBytes: input.maxImageBytes,
        writeCsv: input.writeCsv,
        signal: context.signal,
        onProgress: (message: string) => progress(context, message),
      }
    }

    const crawlInputSchema = {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" }, description: "Seed http(s) URLs to start from" },
        urlsFile: { type: "string", description: "Workspace-relative .txt/.csv/.json file whose lines/tokens contain URLs (one bulk list for hundreds of URLs)" },
        outDir: { type: "string", description: "Workspace-relative output directory (default bulk-research/<jobId>)" },
        maxPages: { type: "number", description: "Hard cap on fetched pages, default 200, max 5000" },
        maxDepth: { type: "number", description: "Link-following depth from seeds, default 2" },
        followLinks: { type: "boolean", description: "Follow links found on pages. Set false to fetch exactly the given/search URLs" },
        scope: { type: "string", enum: ["same-host", "any"], description: "same-host (default) only follows links on seed hosts; any follows everywhere" },
        concurrency: { type: "number", description: "Parallel fetches, default 5, max 20" },
        delayMs: { type: "number", description: "Minimum per-host interval in ms, default 200 (robots crawl-delay wins if larger)" },
        timeoutMs: { type: "number", description: "Per-request timeout, default 15000" },
        maxBytesPerPage: { type: "number", description: "Download cap per page, default 2000000" },
        maxCharsPerPage: { type: "number", description: "Stored content cap per page, default 50000" },
        respectRobots: { type: "boolean", description: "Respect robots.txt, default true" },
        includePatterns: { type: "array", items: { type: "string" }, description: "URL must match at least one regex" },
        excludePatterns: { type: "array", items: { type: "string" }, description: "URL must match none of these regexes" },
        format: { type: "string", enum: ["markdown", "text", "html"] },
        mode: { type: "string", enum: ["crawl", "sitemap", "feeds"], description: "crawl = BFS from seeds; sitemap = discover URLs from sitemap.xml/sitemap index/robots.txt Sitemap lines; feeds = discover article URLs from RSS/Atom feeds" },
        resumeDir: { type: "string", description: "Prior bulk-research output dir in the workspace to resume from (conditional requests + not-modified reuse)" },
        conditionalRequests: { type: "boolean", description: "Send If-None-Match/If-Modified-Since when resuming, default true" },
        saveImages: { type: "boolean", description: "Download page images (incl. og:image) into <outDir>/images with hashed filenames so the agent can read/view them; default false" },
        maxImagesPerPage: { type: "number", description: "Images saved per page when saveImages, default 20" },
        maxImagesTotal: { type: "number", description: "Total images saved per job when saveImages, default 500" },
        maxImageBytes: { type: "number", description: "Per-image download cap, default 5242880 (5 MiB)" },
        writeCsv: { type: "boolean", description: "Also write pages.csv (spreadsheet-friendly metadata index), default false" },
        returnContent: { type: "boolean", description: "Include page text inline (keep false for large jobs; read the output files instead)" },
        maxReturnChars: { type: "number", description: "Inline content budget when returnContent is true, default 20000" },
      },
      additionalProperties: false,
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "research",
        description: "Fast web fetch + research tools: instant single searches/fetches (quick_search, fetch), plus bulk crawl/search for hundreds of URLs with file output. Prefer these over the built-in websearch/webfetch tools.",
      })

      editor.add({
        name: "quick_search",
        description:
          "FASTEST single web lookup. One query in, top results out (hedged parallel engines, relevance-gated, short timeout, cached, no file writes). Always use this instead of the built-in websearch tool for a quick lookup. For many queries use search; to also scrape result pages use search_crawl.",
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Single search query" },
            limit: { type: "number", description: "Results to return, default 5, max 20" },
            timeoutMs: { type: "number", description: "Per-engine timeout, default 6000" },
            engine: { type: "string", enum: ["auto", "any", "provider", "exa", "tavily", "duckduckgo", "bing", "brave", "yandex", "startpage", "ecosia", "google"], description: "Search engine to use. any = hedged race across engines (gate picks the winner)." },
            providerID: { type: "string", description: "Optional OpenCode websearch provider ID (used when engine is provider/auto, skipped if it is this plugin)" },
            requireTerms: { type: "array", items: { type: "string" }, description: "Every result must contain all of these terms (e.g. a username)" },
            excludeTerms: { type: "array", items: { type: "string" }, description: "Drop results containing any of these terms" },
            includeDomains: { type: "array", items: { type: "string" }, description: "Only keep results from these domains (e.g. steamcommunity.com)" },
            excludeDomains: { type: "array", items: { type: "string" }, description: "Drop results from these domains" },
            site: { type: "string", description: "Restrict to one site/domain, e.g. stackoverflow.com (site: narrowing)" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        options: { namespace: "research", codemode: true },
        execute: async (input: AnyRecord, context: AnyRecord) => {
          const query = String(input.query ?? "").trim()
          if (!query) throw new Error("quick_search needs a query")
          await assertPermission(context, "websearch", [query])
          const limit = Math.min(20, Math.max(1, Math.floor(numOpt(input.limit, 5))))
          const providerQuery = await providerQueryFor(typeof input.providerID === "string" ? input.providerID : undefined)
          const results = await searchQuick(query, {
            engine: (typeof input.engine === "string" && input.engine ? input.engine : directEngine) as AnyRecord["engine"],
            limit,
            timeoutMs: numOpt(input.timeoutMs, 6000),
            userAgent,
            exaApiKey,
            tavilyApiKey,
            providerQuery,
            filters: filtersFromInput(input),
            signal: context?.signal,
          })
          return { content: JSON.stringify({ query, count: results.length, results: results.map((item) => ({ url: item.url, title: item.title, snippet: item.snippet })) }, null, 2) }
        },
      })

      editor.add({
        name: "fetch",
        description:
          "FAST single/multi URL fetch. Fetch one or more pages and return content inline (cached, short timeout, no file writes). Always use this instead of the built-in webfetch tool for quick page reads. For crawling/following links over hundreds of URLs use crawl instead.",
        input: {
          type: "object",
          properties: {
            urls: { type: "array", items: { type: "string" }, description: "One or more http(s) URLs to fetch (parallel, capped at 20)" },
            url: { type: "string", description: "Single URL shorthand" },
            timeoutMs: { type: "number", description: "Per-request timeout, default 8000" },
            maxCharsPerPage: { type: "number", description: "Stored content cap per page, default 50000" },
            format: { type: "string", enum: ["markdown", "text", "html"] },
            maxReturnChars: { type: "number", description: "Total inline content budget, default 20000" },
          },
          additionalProperties: false,
        },
        options: { namespace: "research", codemode: true },
        execute: async (input: AnyRecord, context: AnyRecord) => {
          const urls: string[] = [
            ...(Array.isArray(input.urls) ? input.urls.filter((u: unknown) => typeof u === "string" && u.trim()) : []),
            ...(typeof input.url === "string" && input.url.trim() ? [input.url] : []),
          ]
          if (urls.length === 0) throw new Error("fetch needs urls or url")
          await assertPermission(context, "webfetch", urls)
          const timeoutMs = numOpt(input.timeoutMs, 8000)
          const maxCharsPerPage = numOpt(input.maxCharsPerPage, 50000)
          const format = (input.format === "text" || input.format === "html" ? input.format : "markdown") as "markdown" | "text" | "html"
          const pages = await mapLimit(urls.slice(0, 20), Math.min(10, urls.length), async (url: string) => {
            try {
              const page = await fetchSinglePage({ url, timeoutMs, maxCharsPerPage, format, userAgent, signal: context?.signal })
              return { url: page.finalUrl, canonicalUrl: page.canonicalUrl, title: page.title, description: page.description, status: page.status, content: page.content, truncated: page.truncated }
            } catch (error) {
              return { url, error: error instanceof Error ? error.message : String(error) }
            }
          })
          let remaining = Math.max(0, Math.floor(numOpt(input.maxReturnChars, 20000)))
          const inline = pages.map((page: AnyRecord) => {
            if (typeof page.content !== "string") return page
            const content = page.content.slice(0, remaining)
            remaining -= content.length
            return { ...page, content }
          })
          return { content: JSON.stringify({ count: pages.length, pages: inline }, null, 2) }
        },
      })

      editor.add({
        name: "crawl",
        description:
          "Scrape/crawl many URLs in parallel. BFS-crawls from seed urls (depth-limited, same-host by default, robots.txt respected) or bulk-fetches a URL list from urlsFile. Rich extraction: canonical/OG/Twitter meta, headings, image inventory, JSON-LD structured data, asset URLs; canonical+redirect dedupe; sitemap/feeds discovery modes; resume with conditional requests; optional CSV and image downloads. Writes manifest.json, pages.jsonl (incremental, one JSON record per page) and content.md into <outDir> in the workspace, then returns stats, file paths, failures and an optional inline preview. Use for tens to thousands of pages; keep returnContent=false for large jobs and read the files.",
        input: crawlInputSchema,
        options: { namespace: "research", codemode: true },
        execute: async (input: AnyRecord, context: AnyRecord) => {
          const urls: string[] = Array.isArray(input.urls) ? input.urls : []
          if (urls.length === 0 && !input.urlsFile) throw new Error("crawl needs urls or urlsFile")
          await assertPermission(context, "webfetch", urls.length ? urls : [String(input.urlsFile)])
          await progress(context, `Crawling ${urls.length ? `${urls.length} seed URL(s)` : "URLs from file"} (max ${input.maxPages ?? 200} pages)`)
          const result = await crawl(crawlArgs(input, urls, input.outDir, context))
          return { content: summarizeCrawl(result, workspaceDir, input) }
        },
      })

      editor.add({
        name: "search",
        description:
          "PREFERRED bulk search. Search many queries directly (provider-first when configured, then Exa/Tavily, then scrapers), relevance-gated so unrelated poisoned results are rejected with per-query diagnostics. Deduplicates result URLs, writes search-results.json/md (with engine attempts) into <outDir>, and returns stats plus top results inline.",
        input: {
          type: "object",
          properties: {
            queries: { type: "array", items: { type: "string" }, description: "Search queries to run" },
            providerID: { type: "string", description: "Optional OpenCode websearch provider ID (ignored if it is this plugin)" },
            engine: { type: "string", enum: ["auto", "any", "provider", "exa", "tavily", "duckduckgo", "bing", "brave", "yandex", "startpage", "ecosia", "google"], description: "Search engine to use. any = hedged race across engines (gate picks the winner)." },
            requireTerms: { type: "array", items: { type: "string" }, description: "Every kept result must contain all of these terms" },
            excludeTerms: { type: "array", items: { type: "string" }, description: "Drop results containing any of these terms" },
            includeDomains: { type: "array", items: { type: "string" }, description: "Only keep results from these domains" },
            excludeDomains: { type: "array", items: { type: "string" }, description: "Drop results from these domains" },
            site: { type: "string", description: "Restrict to one site/domain (site: narrowing)" },
            concurrency: { type: "number", description: "Parallel searches, default 3, max 10" },
            perQueryLimit: { type: "number", description: "Results kept per query, default 10" },
            outDir: { type: "string", description: "Workspace-relative output directory (default bulk-research/<jobId>)" },
            maxReturnChars: { type: "number", description: "Inline results budget, default 20000" },
          },
          required: ["queries"],
          additionalProperties: false,
        },
        options: { namespace: "research", codemode: true },
        execute: async (input: AnyRecord, context: AnyRecord) => {
          const search = await runSearch(input, context)
          const maxReturnChars = numOpt(input.maxReturnChars, 20000)
          const payload: AnyRecord = {
            jobId: search.jobId,
            stats: {
              queries: Array.isArray(input.queries) ? input.queries.length : 0,
              results: search.flat.length,
              uniqueUrls: search.uniqueUrls.length,
              failedQueries: search.errors.length,
            },
            files: { resultsJson: search.resultsJsonRel, resultsMarkdown: search.resultsMdRel },
            errors: search.errors,
            diagnostics: search.diagnostics,
            uniqueUrls: search.uniqueUrls.slice(0, 200),
          }
          let remaining = Math.max(0, maxReturnChars)
          const inline: SearchResultItem[] = []
          for (const item of search.flat) {
            if (remaining <= 0) break
            const entry = { query: item.query, url: item.url, title: item.title, snippet: item.snippet.slice(0, remaining) }
            inline.push(entry)
            remaining -= entry.snippet.length + entry.url.length + entry.title.length
          }
          payload.results = inline
          return { content: JSON.stringify(payload, null, 2) }
        },
      })

      editor.add({
        name: "search_crawl",
        description:
          "PREFERRED one-call research pipeline. Search many queries directly (relevance-gated, with diagnostics), deduplicate result URLs, then scrape those pages (optionally following links). Writes fetched content to manifest.json/pages.jsonl/content.md under <outDir> plus search-results diagnostics. followLinks defaults to false (fetch exactly the search-result pages); set maxPages to cap fetched pages.",
        input: {
          type: "object",
          properties: {
            queries: { type: "array", items: { type: "string" } },
            providerID: { type: "string", description: "Optional OpenCode websearch provider ID (ignored if it is this plugin)" },
            engine: { type: "string", enum: ["auto", "any", "provider", "exa", "tavily", "duckduckgo", "bing", "brave", "yandex", "startpage", "ecosia", "google"], description: "Search engine to use. any = hedged race across engines (gate picks the winner)." },
            requireTerms: { type: "array", items: { type: "string" }, description: "Every kept result must contain all of these terms" },
            excludeTerms: { type: "array", items: { type: "string" }, description: "Drop results containing any of these terms" },
            includeDomains: { type: "array", items: { type: "string" }, description: "Only keep results from these domains" },
            excludeDomains: { type: "array", items: { type: "string" }, description: "Drop results from these domains" },
            site: { type: "string", description: "Restrict to one site/domain (site: narrowing)" },
            searchConcurrency: { type: "number", description: "Parallel searches, default 3, max 10" },
            perQueryLimit: { type: "number", description: "Results kept per query, default 10" },
            outDir: { type: "string" },
            maxPages: { type: "number", description: "Cap on fetched pages (default: all unique result URLs, max 5000)" },
            maxDepth: { type: "number", description: "Only used when followLinks is true, default 1" },
            followLinks: { type: "boolean", description: "Also crawl links from result pages, default false" },
            scope: { type: "string", enum: ["same-host", "any"] },
            concurrency: { type: "number", description: "Parallel page fetches, default 5, max 20" },
            delayMs: { type: "number" },
            timeoutMs: { type: "number" },
            maxBytesPerPage: { type: "number" },
            maxCharsPerPage: { type: "number" },
            respectRobots: { type: "boolean", description: "default true" },
            includePatterns: { type: "array", items: { type: "string" } },
            excludePatterns: { type: "array", items: { type: "string" } },
            format: { type: "string", enum: ["markdown", "text", "html"] },
            mode: { type: "string", enum: ["crawl", "sitemap", "feeds"] },
            resumeDir: { type: "string" },
            conditionalRequests: { type: "boolean" },
            saveImages: { type: "boolean" },
            maxImagesPerPage: { type: "number" },
            maxImagesTotal: { type: "number" },
            maxImageBytes: { type: "number" },
            writeCsv: { type: "boolean" },
            returnContent: { type: "boolean" },
            maxReturnChars: { type: "number" },
          },
          required: ["queries"],
          additionalProperties: false,
        },
        options: { namespace: "research", codemode: true },
        execute: async (input: AnyRecord, context: AnyRecord) => {
          const jobId = makeJobId()
          const outDir = typeof input.outDir === "string" && input.outDir ? input.outDir : `bulk-research/${jobId}`
          const search = await runSearch({ ...input, concurrency: input.searchConcurrency, jobId, outDir }, context)
          const cappedUrls = typeof input.maxPages === "number" ? search.uniqueUrls.slice(0, Math.floor(input.maxPages)) : search.uniqueUrls
          if (cappedUrls.length === 0) {
            return {
              content: JSON.stringify(
                {
                  jobId,
                  search: { stats: { results: search.flat.length, uniqueUrls: 0 }, errors: search.errors, diagnostics: search.diagnostics, files: { resultsJson: search.resultsJsonRel, resultsMarkdown: search.resultsMdRel } },
                  crawl: { stats: { pagesFetched: 0 }, note: "No result URLs to crawl" },
                },
                null,
                2,
              ),
            }
          }
          await assertPermission(context, "webfetch", cappedUrls)
          await progress(context, `Crawling ${cappedUrls.length} search-result URL(s)`)
          const result = await crawl(
            crawlArgs(
              { ...input, followLinks: input.followLinks ?? false, maxDepth: input.maxDepth ?? 1, maxPages: input.maxPages ?? cappedUrls.length },
              cappedUrls,
              outDir,
              context,
            ),
          )
          const payload = JSON.parse(summarizeCrawl(result, workspaceDir, input)) as AnyRecord
          payload.search = {
            jobId,
            stats: { results: search.flat.length, uniqueUrls: search.uniqueUrls.length, failedQueries: search.errors.length },
            errors: search.errors,
            diagnostics: search.diagnostics,
            files: { resultsJson: search.resultsJsonRel, resultsMarkdown: search.resultsMdRel },
          }
          payload.jobId = jobId
          return { content: JSON.stringify(payload, null, 2) }
        },
      })
    })
  },
})
