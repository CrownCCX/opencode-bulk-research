import { createHash } from "node:crypto"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { extname, isAbsolute, resolve, sep } from "node:path"

export const DEFAULT_USER_AGENT = "OpenCodeBulkResearch/1.0 (+local bulk research crawler)"
const MAX_PAGES_HARD = 5000
const MAX_CONCURRENCY_HARD = 20
const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_MAX_BYTES = 2000000
const DEFAULT_MAX_CHARS_PER_PAGE = 50000

export interface CrawlOptions {
  urls?: string[]
  urlsFile?: string
  workspaceDir: string
  outDir?: string
  jobId?: string
  maxPages?: number
  maxDepth?: number
  followLinks?: boolean
  scope?: "same-host" | "any"
  concurrency?: number
  delayMs?: number
  timeoutMs?: number
  maxBytesPerPage?: number
  maxCharsPerPage?: number
  respectRobots?: boolean
  userAgent?: string
  includePatterns?: string[]
  excludePatterns?: string[]
  format?: "markdown" | "text" | "html"
  mode?: "crawl" | "sitemap" | "feeds"
  resumeDir?: string
  conditionalRequests?: boolean
  saveImages?: boolean
  maxImagesPerPage?: number
  maxImagesTotal?: number
  maxImageBytes?: number
  writeCsv?: boolean
  signal?: AbortSignal
  onProgress?: (message: string) => void | Promise<void>
}

export type CrawlMode = "crawl" | "sitemap" | "feeds"

export interface ImageRecord {
  src: string
  alt: string
  width: number | null
  height: number | null
  srcset: string[]
  localPath?: string
  bytes?: number
  contentHash?: string
  error?: string
}

export interface HeadingRecord {
  level: number
  text: string
}

export interface StructuredDataRecord {
  type: string
  data: unknown
}

export interface PageRecord {
  url: string
  finalUrl: string
  canonicalUrl: string
  status: number
  contentType: string
  title: string
  description: string
  depth: number
  fetchedAt: string
  links: string[]
  images: ImageRecord[]
  headings: HeadingRecord[]
  structuredData: StructuredDataRecord[]
  assets: string[]
  content: string
  truncated: boolean
  notModified?: boolean
  etag?: string
  lastModified?: string
  contentHash?: string
  error?: string
}

export interface SkippedRecord {
  url: string
  reason: string
}

export interface CrawlResult {
  jobId: string
  outDir: string
  manifestPath: string
  pagesPath: string
  contentPath: string
  csvPath?: string
  stats: {
    seeds: number
    pagesFetched: number
    pagesOk: number
    failed: number
    skipped: number
    deduped: number
    resumed: number
    notModified: number
    imagesSaved: number
    totalChars: number
  }
  pages: PageRecord[]
  skipped: SkippedRecord[]
  failures: { url: string; status: number; error?: string }[]
}

export interface SearchResultItem {
  query: string
  url: string
  title: string
  snippet: string
}

export function makeJobId(): string {
  return `r${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

export function normalizeUrl(raw: string, base?: string): string | null {
  try {
    const url = new URL(raw.trim(), base)
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    url.hash = ""
    url.username = ""
    url.password = ""
    return url.toString()
  } catch {
    return null
  }
}

export function extractUrlsFromText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s"'<>()\[\]{}|\\^,]+/g) ?? []
  const out: string[] = []
  for (const match of matches) {
    const cleaned = match.replace(/[.,;:!?)\]]+$/g, "")
    const normalized = normalizeUrl(cleaned)
    if (normalized) out.push(normalized)
  }
  return out
}

export function resolveInsideWorkspace(workspaceDir: string, relOrAbs: string): string {
  const ws = resolve(workspaceDir)
  const target = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(ws, relOrAbs)
  if (target !== ws && !target.startsWith(ws + sep)) {
    throw new Error(`Path escapes workspace: ${relOrAbs}`)
  }
  return target
}

export async function writeFileInside(workspaceDir: string, relPath: string, content: string): Promise<string> {
  const target = resolveInsideWorkspace(workspaceDir, relPath)
  await mkdir(resolve(target, ".."), { recursive: true })
  await writeFile(target, content, "utf8")
  return target
}

export async function readUrlsFile(workspaceDir: string, urlsFile: string): Promise<string[]> {
  const target = resolveInsideWorkspace(workspaceDir, urlsFile)
  const text = await readFile(target, "utf8")
  return extractUrlsFromText(text)
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  if (items.length === 0) return results
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
}

function collapseWhitespace(input: string): string {
  return input
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export interface ExtractedPage {
  title: string
  description: string
  canonicalUrl: string | null
  headings: HeadingRecord[]
  images: ImageRecord[]
  structuredData: StructuredDataRecord[]
  assets: string[]
  markdown: string
  text: string
  links: string[]
}

export function extractFromHtml(html: string, baseUrl: string): ExtractedPage {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? collapseWhitespace(decodeEntities(titleMatch[1].replace(/<[^>]+>/g, ""))) : ""

  let description = ""
  for (const key of ["description", "og:description", "twitter:description"]) {
    const found = collectMetaContents(html, [key])[0]
    if (found) {
      description = decodeEntities(found).trim()
      break
    }
  }
  const canonicalUrl = extractCanonical(html, baseUrl)
  const headings = extractHeadings(html)
  const images = extractImages(html, baseUrl)
  const structuredData = extractStructuredData(html)
  const assets = extractAssets(html, baseUrl)

  const links: string[] = []
  const seen = new Set<string>()
  const anchorRe = /<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let anchor: RegExpExecArray | null
  while ((anchor = anchorRe.exec(html)) !== null) {
    const normalized = normalizeUrl(decodeEntities(anchor[1]), baseUrl)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      links.push(normalized)
    }
  }

  let body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "")
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, "")
    .replace(/<template[\s\S]*?<\/template>/gi, "")
    .replace(/<head[\s\S]*?<\/head>/gi, "")

  const anchorTextRe = /<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  body = body.replace(anchorTextRe, (_m, href: string, inner: string) => {
    const text = collapseWhitespace(decodeEntities(inner.replace(/<[^>]+>/g, " "))).replace(/\n+/g, " ")
    if (!href || href.startsWith("#")) return text
    const resolved = normalizeUrl(decodeEntities(href), baseUrl) ?? href
    return text ? `[${text}](${resolved})` : ""
  })

  body = body
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => `\n\n${"#".repeat(Number(level))} ${inner.trim()}\n\n`)
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|main|tr|blockquote|pre)>/gi, "\n\n")
    .replace(/<\/td>/gi, " | ")
    .replace(/<[^>]+>/g, "")
  const markdown = collapseWhitespace(decodeEntities(body))
  const text = collapseWhitespace(markdown.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1").replace(/^#{1,6}\s+/gm, ""))
  return { title, description, canonicalUrl, headings, images, structuredData, assets, markdown, text, links }
}

export function stripTag(input: string): string {
  return collapseWhitespace(decodeEntities(input.replace(/<[^>]+>/g, " ")))
}

export function parseAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>()
  const re = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`>]+)))?/g
  let match: RegExpExecArray | null
  while ((match = re.exec(tag)) !== null) {
    const name = match[1].toLowerCase()
    if (name === "a" || name === "img" || name === "meta" || name === "link" || name === "script") continue
    attrs.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ""))
  }
  return attrs
}

export function parseSrcset(value: string): string[] {
  if (!value.trim()) return []
  return value
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0])
    .filter(Boolean)
}

export function extractImages(html: string, baseUrl: string): ImageRecord[] {
  const images: ImageRecord[] = []
  const bySrc = new Map<string, ImageRecord>()
  const re = /<img\b([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttributes(match[1])
    const srcRaw = attrs.get("src") ?? attrs.get("data-src") ?? attrs.get("data-lazy-src") ?? ""
    const resolved = srcRaw ? normalizeUrl(decodeEntities(srcRaw), baseUrl) : null
    if (!resolved || bySrc.has(resolved)) continue
    const srcset = parseSrcset(attrs.get("srcset") ?? "")
      .map((candidate) => normalizeUrl(candidate, baseUrl))
      .filter((value): value is string => value !== null)
    const width = Number.parseInt(attrs.get("width") ?? "", 10)
    const height = Number.parseInt(attrs.get("height") ?? "", 10)
    const record: ImageRecord = {
      src: resolved,
      alt: attrs.get("alt") ?? "",
      width: Number.isFinite(width) ? width : null,
      height: Number.isFinite(height) ? height : null,
      srcset,
    }
    bySrc.set(resolved, record)
    images.push(record)
  }
  for (const content of collectMetaContents(html, ["og:image", "og:image:url", "twitter:image", "twitter:image:src"])) {
    const resolved = normalizeUrl(content, baseUrl)
    if (resolved && !bySrc.has(resolved)) {
      const record: ImageRecord = { src: resolved, alt: "", width: null, height: null, srcset: [] }
      bySrc.set(resolved, record)
      images.push(record)
    }
  }
  return images
}

export function collectMetaContents(html: string, keys: readonly string[]): string[] {
  const values: string[] = []
  const re = /<meta\b([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttributes(match[1])
    const key = (attrs.get("property") ?? attrs.get("name") ?? "").toLowerCase()
    if (keys.includes(key)) {
      const content = attrs.get("content") ?? ""
      if (content) values.push(content)
    }
  }
  return values
}

export function extractCanonical(html: string, baseUrl: string): string | null {
  const re = /<link\b([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttributes(match[1])
    if ((attrs.get("rel") ?? "").toLowerCase().split(/\s+/).includes("canonical")) {
      const href = attrs.get("href") ?? ""
      const resolved = href ? normalizeUrl(href, baseUrl) : null
      if (resolved) return resolved
    }
  }
  return null
}

export function extractHeadings(html: string): HeadingRecord[] {
  const headings: HeadingRecord[] = []
  const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const text = stripTag(match[2])
    if (text) headings.push({ level: Number(match[1]), text })
  }
  return headings
}

export function extractStructuredData(html: string): StructuredDataRecord[] {
  const records: StructuredDataRecord[] = []
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttributes(match[1])
    if ((attrs.get("type") ?? "").toLowerCase() !== "application/ld+json") continue
    const text = match[2].trim()
    if (!text) continue
    try {
      const parsed = JSON.parse(text) as unknown
      const items = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of items) {
        const type =
          item && typeof item === "object" && "@type" in item && typeof (item as { "@type"?: unknown })["@type"] === "string"
            ? String((item as { "@type": string })["@type"])
            : "unknown"
        records.push({ type, data: item })
      }
    } catch {
      records.push({ type: "invalid-json-ld", data: text.slice(0, 2000) })
    }
  }
  return records
}

export function extractAssets(html: string, baseUrl: string): string[] {
  const assets = new Set<string>()
  const patterns = [
    /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi,
    /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi,
  ]
  for (const pattern of patterns) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(html)) !== null) {
      const resolved = normalizeUrl(decodeEntities(match[1]), baseUrl)
      if (resolved) assets.add(resolved)
      pattern.lastIndex = match.index + 1
    }
  }
  return [...assets]
}

export function parseSitemapXml(xml: string, baseUrl: string): string[] {
  const urls = new Set<string>()
  const text = decodeEntities(xml)
  for (const match of text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    const resolved = normalizeUrl(match[1], baseUrl)
    if (resolved) urls.add(resolved)
  }
  return [...urls]
}

export function parseSitemapIndex(xml: string, baseUrl: string): string[] {
  const isIndex = /<sitemapindex\b/i.test(xml)
  if (!isIndex) return []
  return parseSitemapXml(xml, baseUrl)
}

export function parseFeedUrls(xml: string, baseUrl: string): string[] {
  const urls = new Set<string>()
  const text = decodeEntities(xml)
  for (const pattern of [/<link[^>]*\bhref\s*=\s*["']([^"']+)["']/gi, /<link>\s*([^<\s]+)\s*<\/link>/gi]) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text)) !== null) {
      const resolved = normalizeUrl(match[1], baseUrl)
      if (resolved) urls.add(resolved)
    }
  }
  return [...urls]
}

export function parseRobotsSitemaps(text: string, baseUrl: string): string[] {
  const urls: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim()
    const match = line.match(/^sitemap\s*:\s*(.+)$/i)
    if (match) {
      const resolved = normalizeUrl(match[1].trim(), baseUrl)
      if (resolved) urls.push(resolved)
    }
  }
  return urls
}

export function canonicalKey(url: string, canonicalUrl?: string | null): string {
  return normalizeUrl(canonicalUrl ?? url) ?? url
}

export function hashContent(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex")
}

export function csvEscape(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

export function buildCsv(pages: readonly PageRecord[]): string {
  const header = ["url", "finalUrl", "canonicalUrl", "status", "title", "description", "depth", "fetchedAt", "chars", "contentHash", "etag", "lastModified", "error", "headings", "images", "links"]
  const lines = [header.join(",")]
  for (const page of pages) {
    const row = [
      page.url,
      page.finalUrl,
      page.canonicalUrl,
      String(page.status),
      page.title,
      page.description,
      String(page.depth),
      page.fetchedAt,
      String(page.content.length),
      page.contentHash ?? "",
      page.etag ?? "",
      page.lastModified ?? "",
      page.error ?? "",
      page.headings.map((heading) => `${"#".repeat(heading.level)} ${heading.text}`).join("; "),
      page.images.map((image) => image.src).join("; "),
      page.links.join("; "),
    ]
    lines.push(row.map(csvEscape).join(","))
  }
  return lines.join("\n") + "\n"
}

export function isImageContentType(contentType: string): boolean {
  return /^image\/(png|jpe?g|webp|gif|avif|svg\+xml|x-icon|vnd\.microsoft\.icon)/i.test(contentType)
}

export function imageExtension(contentType: string, src: string): string {
  const ext = extname(new URL(src).pathname).toLowerCase()
  if (/^\.(png|jpe?g|webp|gif|avif|svg|ico)$/.test(ext)) return ext === ".jpeg" ? ".jpg" : ext
  if (/png/i.test(contentType)) return ".png"
  if (/jpe?g/i.test(contentType)) return ".jpg"
  if (/webp/i.test(contentType)) return ".webp"
  if (/gif/i.test(contentType)) return ".gif"
  if (/avif/i.test(contentType)) return ".avif"
  if (/svg/i.test(contentType)) return ".svg"
  if (/icon/i.test(contentType)) return ".ico"
  return ".bin"
}

interface RobotsRules {
  disallow: string[]
  allow: string[]
  crawlDelayMs: number
  disallowAll: boolean
  sitemaps: string[]
}

function parseRobots(text: string, origin = ""): RobotsRules {
  const rules: RobotsRules = { disallow: [], allow: [], crawlDelayMs: 0, disallowAll: false, sitemaps: origin ? parseRobotsSitemaps(text, origin) : [] }
  let applies = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim()
    if (!line) continue
    const idx = line.indexOf(":")
    if (idx === -1) continue
    const field = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (field === "user-agent") {
      applies = value === "*" || /opencode/i.test(value)
    } else if (applies && field === "disallow" && value) {
      rules.disallow.push(value)
    } else if (applies && field === "allow" && value) {
      rules.allow.push(value)
    } else if (applies && field === "crawl-delay") {
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds > 0) rules.crawlDelayMs = Math.min(10000, Math.floor(seconds * 1000))
    }
  }
  return rules
}

function robotsAllows(rules: RobotsRules, url: string): boolean {
  if (rules.disallowAll) return false
  const parsed = new URL(url)
  const path = parsed.pathname + parsed.search
  let bestLength = -1
  let allowed = true
  for (const prefix of rules.disallow) {
    if (path.startsWith(prefix) && prefix.length > bestLength) {
      bestLength = prefix.length
      allowed = false
    }
  }
  for (const prefix of rules.allow) {
    if (path.startsWith(prefix) && prefix.length >= bestLength) {
      bestLength = prefix.length
      allowed = true
    }
  }
  return allowed
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new Error("Aborted"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(new Error("Aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, external?: AbortSignal): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs)
  const onExternalAbort = () => controller.abort(external?.reason)
  if (external) {
    if (external.aborted) controller.abort(external.reason)
    else external.addEventListener("abort", onExternalAbort, { once: true })
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    external?.removeEventListener("abort", onExternalAbort)
  }
}

async function readBodyBytesCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      total += value.byteLength
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined.subarray(0, maxBytes)
}

async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
  const bytes = await readBodyBytesCapped(response, maxBytes)
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
}

function compilePatterns(patterns: string[] | undefined, label: string): RegExp[] {
  if (!patterns) return []
  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern)
    } catch (error) {
      throw new Error(`Invalid ${label} pattern "${pattern}": ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

function matchesAny(patterns: RegExp[], value: string): boolean {
  return patterns.length === 0 || patterns.some((pattern) => pattern.test(value))
}

export async function crawl(options: CrawlOptions): Promise<CrawlResult> {
  const startedAt = new Date()
  const jobId = options.jobId ?? makeJobId()
  const workspaceDir = resolve(options.workspaceDir)
  const outDirRel = options.outDir ?? `bulk-research/${jobId}`
  const outDir = resolveInsideWorkspace(workspaceDir, outDirRel)

  const maxPages = clampInt(options.maxPages, 200, 1, MAX_PAGES_HARD)
  const maxDepth = clampInt(options.maxDepth, 2, 0, 10)
  const followLinks = options.followLinks ?? true
  const scope = options.scope ?? "same-host"
  const concurrency = clampInt(options.concurrency, 5, 1, MAX_CONCURRENCY_HARD)
  const delayMs = clampInt(options.delayMs, 200, 0, 60000)
  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 120000)
  const maxBytes = clampInt(options.maxBytesPerPage, DEFAULT_MAX_BYTES, 1024, 20000000)
  const maxChars = clampInt(options.maxCharsPerPage, DEFAULT_MAX_CHARS_PER_PAGE, 1024, 1000000)
  const respectRobots = options.respectRobots ?? true
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT
  const format = options.format ?? "markdown"
  const mode: CrawlMode = options.mode ?? "crawl"
  const conditionalRequests = options.conditionalRequests ?? true
  const saveImages = options.saveImages ?? false
  const maxImagesPerPage = clampInt(options.maxImagesPerPage, 20, 0, 200)
  const maxImagesTotal = clampInt(options.maxImagesTotal, 500, 0, 5000)
  const maxImageBytes = clampInt(options.maxImageBytes, 5242880, 1024, 50000000)
  const writeCsv = options.writeCsv ?? false
  const includeRes = compilePatterns(options.includePatterns, "include")
  const excludeRes = compilePatterns(options.excludePatterns, "exclude")
  const signal = options.signal

  const seedInputs: string[] = [...(options.urls ?? [])]
  if (options.urlsFile) seedInputs.push(...(await readUrlsFile(workspaceDir, options.urlsFile)))
  const seedsAll: string[] = []
  for (const raw of seedInputs) {
    const normalized = normalizeUrl(raw) ?? normalizeUrl(raw, "https://placeholder.invalid/")
    if (normalized && !normalized.includes("placeholder.invalid")) seedsAll.push(normalized)
  }
  const seeds = [...new Set(seedsAll)]
  if (seeds.length === 0) throw new Error("crawl needs at least one valid http(s) URL in urls or urlsFile")

  const seedHosts = new Set<string>()
  for (const seed of seeds) {
    try {
      seedHosts.add(new URL(seed).origin)
    } catch {
    }
  }

  const robotsCache = new Map<string, Promise<RobotsRules>>()
  const hostNextAvailable = new Map<string, number>()
  const getRobots = (origin: string): Promise<RobotsRules> => {
    let cached = robotsCache.get(origin)
    if (!cached) {
      cached = (async () => {
        try {
          const response = await fetchWithTimeout(`${origin}/robots.txt`, { headers: { "user-agent": userAgent } }, Math.min(timeoutMs, 10000), signal)
          if (response.status === 401 || response.status === 403) {
            return { disallow: [], allow: [], crawlDelayMs: 0, disallowAll: true, sitemaps: [] }
          }
          if (!response.ok) return { disallow: [], allow: [], crawlDelayMs: 0, disallowAll: false, sitemaps: [] }
          return parseRobots(await readBodyCapped(response, 512000), origin)
        } catch {
          return { disallow: [], allow: [], crawlDelayMs: 0, disallowAll: false, sitemaps: [] }
        }
      })()
      robotsCache.set(origin, cached)
    }
    return cached
  }

  const gateHost = async (origin: string, effectiveDelayMs: number): Promise<void> => {
    if (effectiveDelayMs <= 0) return
    const now = Date.now()
    const jitter = Math.floor(Math.random() * 51)
    const slot = Math.max(now, hostNextAvailable.get(origin) ?? 0)
    hostNextAvailable.set(origin, slot + effectiveDelayMs + jitter)
    await sleep(slot - now, signal)
  }

  const conditionalCache = new Map<string, { etag?: string; lastModified?: string; previous?: PageRecord }>()
  let resumedFromManifest = 0
  if (options.resumeDir) {
    const resumeDir = resolveInsideWorkspace(workspaceDir, options.resumeDir)
    try {
      const manifestText = await readFile(resolve(resumeDir, "manifest.json"), "utf8")
      const manifest = JSON.parse(manifestText) as { pages?: { url?: string; finalUrl?: string; etag?: string; lastModified?: string }[] }
      for (const entry of manifest.pages ?? []) {
        const finalUrl = entry.finalUrl ?? entry.url
        if (typeof finalUrl === "string" && (entry.etag || entry.lastModified)) {
          conditionalCache.set(finalUrl, { etag: entry.etag, lastModified: entry.lastModified })
        }
      }
      const pagesText = await readFile(resolve(resumeDir, "pages.jsonl"), "utf8")
      for (const line of pagesText.split("\n")) {
        if (!line.trim()) continue
        try {
          const record = JSON.parse(line) as PageRecord
          if (record.finalUrl && (record.etag || record.lastModified)) {
            conditionalCache.set(record.finalUrl, {
              etag: record.etag,
              lastModified: record.lastModified,
              previous: record,
            })
          }
        } catch {
        }
      }
      resumedFromManifest = conditionalCache.size
    } catch {
    }
  }

  const imagesSavedHashes = new Set<string>()
  let imagesSavedTotal = 0

  const savePageImages = async (page: PageRecord): Promise<void> => {
    if (!saveImages || page.images.length === 0) return
    const imagesDir = resolve(outDir, "images")
    await mkdir(imagesDir, { recursive: true })
    const selected = page.images.slice(0, maxImagesPerPage)
    const toFetch = page.images.slice(maxImagesPerPage)
    for (const image of toFetch) image.error = "Skipped: maxImagesPerPage reached"
    await mapLimit(selected, Math.min(concurrency, 10), async (image) => {
      if (imagesSavedTotal >= maxImagesTotal) {
        image.error = "Skipped: maxImagesTotal reached"
        return
      }
      const origin = new URL(image.src).origin
      const robots = respectRobots ? await getRobots(origin) : null
      if (robots && !robotsAllows(robots, image.src)) {
        image.error = "Disallowed by robots.txt"
        return
      }
      await gateHost(origin, Math.max(delayMs, robots?.crawlDelayMs ?? 0))
      try {
        const response = await fetchWithTimeout(
          image.src,
          { headers: { "user-agent": userAgent, accept: "image/png,image/jpeg,image/webp,image/gif,image/avif,image/svg+xml,*/*;q=0.5" }, redirect: "follow" },
          timeoutMs,
          signal,
        )
        const contentType = response.headers.get("content-type") ?? ""
        if (!response.ok) {
          image.error = `HTTP ${response.status}`
          return
        }
        if (!isImageContentType(contentType)) {
          image.error = `Skipped non-image content-type: ${contentType}`
          return
        }
        const bytes = await readBodyBytesCapped(response, maxImageBytes)
        const bodyTruncated = bytes.byteLength >= maxImageBytes
        const hash = hashContent(bytes)
        image.contentHash = hash
        image.bytes = bytes.byteLength
        const fileName = `${hash.slice(0, 16)}${imageExtension(contentType, response.url || image.src)}`
        const dest = resolve(imagesDir, fileName)
        if (!imagesSavedHashes.has(hash)) {
          await writeFile(dest, bytes)
          imagesSavedHashes.add(hash)
          imagesSavedTotal++
        }
        image.localPath = `images/${fileName}`
        if (bodyTruncated) image.error = "Truncated at maxImageBytes"
      } catch (error) {
        image.error = error instanceof Error ? error.message : String(error)
      }
    })
  }

  const fetchPage = async (url: string, depth: number): Promise<PageRecord> => {
    const fetchedAt = new Date().toISOString()
    const origin = new URL(url).origin
    const robots = respectRobots ? await getRobots(origin) : null
    const effectiveDelay = Math.max(delayMs, robots?.crawlDelayMs ?? 0)
    let lastError: string | undefined
    let lastStatus = 0

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        if (signal?.aborted) break
        await sleep(600 * attempt, signal)
      }
      await gateHost(origin, effectiveDelay)
      try {
        const headers: Record<string, string> = {
          "user-agent": userAgent,
          accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.8,*/*;q=0.5",
        }
        const cached = conditionalRequests ? conditionalCache.get(url) : undefined
        if (cached?.etag) headers["if-none-match"] = cached.etag
        if (cached?.lastModified) headers["if-modified-since"] = cached.lastModified
        const response = await fetchWithTimeout(url, { headers, redirect: "follow" }, timeoutMs, signal)
        if (response.status === 304 && cached?.previous) {
          await response.body?.cancel().catch(() => undefined)
          return { ...cached.previous, url, fetchedAt, notModified: true }
        }
        const responseEtag = response.headers.get("etag") ?? undefined
        const responseLastModified = response.headers.get("last-modified") ?? undefined
        lastStatus = response.status
        lastError = undefined
        if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
          if (attempt === 0 && !signal?.aborted) {
            await response.body?.cancel().catch(() => undefined)
            continue
          }
        }
        const contentType = response.headers.get("content-type") ?? ""
        const isFetchable =
          contentType === "" ||
          /text\/|application\/(xhtml\+xml|json|xml)/i.test(contentType) ||
          /\+xml|\+json/i.test(contentType)
        if (!isFetchable) {
          return { url, finalUrl: response.url || url, canonicalUrl: response.url || url, status: response.status, contentType, title: "", description: "", depth, fetchedAt, links: [], images: [], headings: [], structuredData: [], assets: [], content: "", truncated: false, etag: responseEtag, lastModified: responseLastModified, contentHash: hashContent(""), error: `Skipped non-text content-type: ${contentType}` }
        }
        const raw = await readBodyCapped(response, maxBytes)
        const bodyTruncated = raw.length >= maxBytes
        if (/\+\s*xml/i.test(contentType) || /application\/xml/i.test(contentType) || /application\/json/i.test(contentType)) {
          const content = raw.slice(0, maxChars)
          return { url, finalUrl: response.url || url, canonicalUrl: response.url || url, status: response.status, contentType, title: "", description: "", depth, fetchedAt, links: [], images: [], headings: [], structuredData: [], assets: [], content, truncated: bodyTruncated || raw.length > maxChars, etag: responseEtag, lastModified: responseLastModified, contentHash: hashContent(content), error: response.ok ? undefined : `HTTP ${response.status}` }
        }
        const extracted = extractFromHtml(raw, response.url || url)
        const full = format === "html" ? raw : format === "text" ? extracted.text : extracted.markdown
        const content = full.slice(0, maxChars)
        const finalUrl = response.url || url
        return {
          url,
          finalUrl,
          canonicalUrl: extracted.canonicalUrl ?? finalUrl,
          status: response.status,
          contentType,
          title: extracted.title,
          description: extracted.description,
          depth,
          fetchedAt,
          links: extracted.links,
          images: extracted.images,
          headings: extracted.headings,
          structuredData: extracted.structuredData,
          assets: extracted.assets,
          content,
          truncated: bodyTruncated || full.length > maxChars,
          etag: responseEtag,
          lastModified: responseLastModified,
          contentHash: hashContent(content),
          error: response.ok ? undefined : `HTTP ${response.status}`,
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        if (signal?.aborted) break
      }
      if (signal?.aborted) break
    }
    return { url, finalUrl: url, canonicalUrl: url, status: lastStatus, contentType: "", title: "", description: "", depth, fetchedAt, links: [], images: [], headings: [], structuredData: [], assets: [], content: "", truncated: false, contentHash: hashContent(""), error: lastError ?? `HTTP ${lastStatus}` }
  }

  const fetchText = async (target: string): Promise<string> => {
    const origin = new URL(target).origin
    await gateHost(origin, delayMs)
    const response = await fetchWithTimeout(target, { headers: { "user-agent": userAgent }, redirect: "follow" }, timeoutMs, signal)
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${target}`)
    return readBodyCapped(response, 20000000)
  }

  const expandSitemapSeeds = async (seedList: readonly string[]): Promise<string[]> => {
    const expanded: string[] = []
    const expandedSeen = new Set<string>()
    const pushExpanded = (value: string): void => {
      if (!expandedSeen.has(value)) {
        expandedSeen.add(value)
        expanded.push(value)
      }
    }
    for (const seed of seedList) {
      const origin = new URL(seed).origin
      const robots = await getRobots(origin)
      const candidates = [
        ...robots.sitemaps,
        `${origin}/sitemap.xml`,
        `${origin}/sitemap_index.xml`,
        `${origin}/sitemap-index.xml`,
        `${origin}/sitemap.txt`,
        seed,
      ]
      const tried = new Set<string>()
      let foundAny = false
      for (const candidateRaw of candidates) {
        const candidate = normalizeUrl(candidateRaw) ?? candidateRaw
        if (tried.has(candidate)) continue
        tried.add(candidate)
        try {
          const xml = await fetchText(candidate)
          const childSitemaps = parseSitemapIndex(xml, candidate)
          if (childSitemaps.length > 0) {
            foundAny = true
            for (const child of childSitemaps) {
              try {
                const childXml = await fetchText(child)
                for (const pageUrl of parseSitemapXml(childXml, child)) pushExpanded(pageUrl)
              } catch {
              }
            }
            continue
          }
          const pageUrls = parseSitemapXml(xml, candidate)
          if (pageUrls.length > 0) {
            foundAny = true
            for (const pageUrl of pageUrls) pushExpanded(pageUrl)
          }
        } catch {
        }
      }
      if (!foundAny) pushExpanded(seed)
    }
    return expanded
  }

  const expandFeedSeeds = async (seedList: readonly string[]): Promise<string[]> => {
    const expanded: string[] = []
    const expandedSeen = new Set<string>()
    const pushExpanded = (value: string): void => {
      if (!expandedSeen.has(value)) {
        expandedSeen.add(value)
        expanded.push(value)
      }
    }
    const feedPaths = ["/feed", "/rss", "/rss.xml", "/atom.xml", "/feed.xml", "/index.xml"]
    for (const seed of seedList) {
      const origin = new URL(seed).origin
      const candidates = [seed, ...feedPaths.map((path) => `${origin}${path}`)]
      let foundAny = false
      for (const candidate of candidates) {
        try {
          const xml = await fetchText(candidate)
          const urls = parseFeedUrls(xml, candidate)
          if (urls.length > 0) {
            foundAny = true
            for (const pageUrl of urls) pushExpanded(pageUrl)
          }
        } catch {
        }
      }
      if (!foundAny) pushExpanded(seed)
    }
    return expanded
  }

  const effectiveSeeds = mode === "sitemap" ? await expandSitemapSeeds(seeds) : mode === "feeds" ? await expandFeedSeeds(seeds) : seeds
  if (effectiveSeeds.length === 0) throw new Error(`crawl mode "${mode}" discovered no URLs from the given seeds`)

  const pages: PageRecord[] = []
  const skipped: SkippedRecord[] = []
  let deduped = 0
  const seen = new Set<string>()
  const seenCanonical = new Set<string>()
  const enqueue = (rawUrl: string, depth: number, queue: { url: string; depth: number }[]): void => {
    const url = normalizeUrl(rawUrl)
    if (!url) return
    if (seen.has(url)) {
      deduped++
      return
    }
    if (!matchesAny(includeRes, url) || excludeRes.some((pattern) => pattern.test(url))) {
      skipped.push({ url, reason: "Filtered by include/exclude patterns" })
      return
    }
    if (scope === "same-host" && depth > 0 && !seedHosts.has(new URL(url).origin)) {
      skipped.push({ url, reason: "Outside same-host scope" })
      return
    }
    seen.add(url)
    queue.push({ url, depth })
  }

  let frontier: { url: string; depth: number }[] = []
  for (const seed of effectiveSeeds) enqueue(seed, 0, frontier)

  await mkdir(outDir, { recursive: true })
  const pagesPath = resolve(outDir, "pages.jsonl")
  await writeFile(pagesPath, "", "utf8")

  while (frontier.length > 0 && pages.length < maxPages) {
    const batch = frontier.slice(0, maxPages - pages.length)
    const overflow = frontier.slice(batch.length)
    const nextFrontier: { url: string; depth: number }[] = []
    const results = await mapLimit(batch, concurrency, async (item) => {
      if (respectRobots) {
        const robots = await getRobots(new URL(item.url).origin)
        if (!robotsAllows(robots, item.url)) {
          skipped.push({ url: item.url, reason: "Disallowed by robots.txt" })
          return null
        }
      }
      return fetchPage(item.url, item.depth)
    })
    for (const record of results) {
      if (!record) continue
      const key = canonicalKey(record.finalUrl, record.canonicalUrl)
      if (seenCanonical.has(key)) {
        deduped++
        skipped.push({ url: record.url, reason: `Canonical duplicate of ${key}` })
        continue
      }
      seenCanonical.add(key)
      seenCanonical.add(normalizeUrl(record.finalUrl) ?? record.finalUrl)
      if (saveImages) await savePageImages(record)
      pages.push(record)
      await appendFile(pagesPath, JSON.stringify(record) + "\n", "utf8")
      if (followLinks && record.depth < maxDepth && record.content) {
        for (const link of record.links) enqueue(link, record.depth + 1, nextFrontier)
      }
    }
    await options.onProgress?.(`Crawled ${pages.length} page(s) at depth ${batch[0]?.depth ?? 0}; ${nextFrontier.length} queued`).catch(() => undefined)
    frontier = [...nextFrontier, ...overflow]
    if (signal?.aborted) break
  }

  const failures = pages.filter((page) => page.error).map((page) => ({ url: page.url, status: page.status, error: page.error }))
  const stats = {
    seeds: effectiveSeeds.length,
    pagesFetched: pages.length,
    pagesOk: pages.filter((page) => !page.error).length,
    failed: failures.length,
    skipped: skipped.length,
    deduped,
    resumed: resumedFromManifest,
    notModified: pages.filter((page) => page.notModified).length,
    imagesSaved: imagesSavedTotal,
    totalChars: pages.reduce((sum, page) => sum + page.content.length, 0),
  }

  const manifestPath = resolve(outDir, "manifest.json")
  const contentPath = resolve(outDir, "content.md")
  const csvPath = writeCsv ? resolve(outDir, "pages.csv") : undefined
  const manifest = {
    jobId,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    options: {
      seeds: effectiveSeeds,
      maxPages,
      maxDepth,
      followLinks,
      scope,
      concurrency,
      delayMs,
      timeoutMs,
      respectRobots,
      format,
      mode,
      conditionalRequests,
      saveImages,
      writeCsv,
      resumeDir: options.resumeDir,
    },
    stats,
    files: {
      manifest: "manifest.json",
      pages: "pages.jsonl",
      content: "content.md",
      ...(csvPath ? { csv: "pages.csv" } : {}),
      ...(saveImages ? { images: "images/" } : {}),
    },
    pages: pages.map((page) => ({
      url: page.url,
      finalUrl: page.finalUrl,
      canonicalUrl: page.canonicalUrl,
      status: page.status,
      contentType: page.contentType,
      title: page.title,
      depth: page.depth,
      chars: page.content.length,
      contentHash: page.contentHash,
      etag: page.etag,
      lastModified: page.lastModified,
      notModified: page.notModified ?? false,
      images: page.images.length,
      headings: page.headings.map((heading) => heading.text),
      error: page.error,
    })),
    skipped,
  }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8")
  if (csvPath) await writeFile(csvPath, buildCsv(pages), "utf8")
  const combined = pages
    .filter((page) => page.content)
    .map((page) => `\n\n---\n\n# ${page.title || page.finalUrl}\n\nURL: ${page.finalUrl}\n\n${page.content}${page.truncated ? "\n\n[...truncated]" : ""}\n`)
    .join("")
  await writeFile(contentPath, combined.trim() ? combined.trim() + "\n" : "", "utf8")

  return { jobId, outDir, manifestPath, pagesPath, contentPath, csvPath, stats, pages, skipped, failures }
}

export function normalizeSearchResults(raw: unknown, query: string): SearchResultItem[] {
  const root = (raw as { data?: unknown } | null)?.data ?? raw
  const list =
    (root as { results?: unknown })?.results ??
    (Array.isArray(root) ? root : (root as { data?: unknown })?.data ??
    [])
  if (!Array.isArray(list)) return []
  const out: SearchResultItem[] = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const urlRaw = record.url ?? record.link
    if (typeof urlRaw !== "string") continue
    const url = normalizeUrl(urlRaw)
    if (!url) continue
    const title = typeof record.title === "string" ? record.title : ""
    const snippetRaw = record.content ?? record.snippet ?? record.text ?? record.description ?? ""
    const snippet = typeof snippetRaw === "string" ? snippetRaw.replace(/\s+/g, " ").trim() : ""
    out.push({ query, url, title, snippet })
  }
  return out
}

export function dedupeUrls(items: readonly SearchResultItem[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (!seen.has(item.url)) {
      seen.add(item.url)
      out.push(item.url)
    }
  }
  return out
}

export type SearchEngineName =
  | "auto"
  | "any"
  | "provider"
  | "exa"
  | "tavily"
  | "duckduckgo"
  | "bing"
  | "brave"
  | "yandex"
  | "startpage"
  | "ecosia"
  | "google"

export interface SearchFilters {
  requireTerms?: string[]
  excludeTerms?: string[]
  includeDomains?: string[]
  excludeDomains?: string[]
  site?: string
}

export interface DirectSearchOptions {
  engine?: SearchEngineName
  limit?: number
  timeoutMs?: number
  userAgent?: string
  exaApiKey?: string
  tavilyApiKey?: string
  providerQuery?: (query: string) => Promise<SearchResultItem[]>
  filters?: SearchFilters
  signal?: AbortSignal
}

export interface SearchAttemptDiagnostic {
  engine: string
  status?: number
  parsedCount: number
  gate: "pass" | "fail" | "error"
  reason: string
}

export interface SearchOutcome {
  engine: string
  results: SearchResultItem[]
  attempts: SearchAttemptDiagnostic[]
}

const SEARCH_STOPWORDS = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is", "are", "how", "what", "why", "when", "where", "who", "best", "top"])

export function normalizeQueryTokens(query: string): string[] {
  const spaced = query
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
  const tokens = spaced.match(/[a-z0-9]+/g) ?? []
  const seen = new Set<string>()
  const out: string[] = []
  for (const token of tokens) {
    if (token.length < 2 || SEARCH_STOPWORDS.has(token) || seen.has(token)) continue
    seen.add(token)
    out.push(token)
  }
  return out
}

export function extractQuotedPhrases(query: string): string[] {
  const phrases: string[] = []
  for (const match of query.matchAll(/"([^"]+)"/g)) {
    const phrase = match[1].trim().toLowerCase()
    if (phrase) phrases.push(phrase)
  }
  return phrases
}

export function isIdLikeQuery(query: string): boolean {
  return /\d{5,}/.test(query) || /[A-Za-z]+[0-9]+[A-Za-z0-9]*/.test(query) || extractQuotedPhrases(query).length > 0
}

export function relevanceGate(query: string, results: readonly SearchResultItem[]): { pass: boolean; reason: string } {
  if (results.length === 0) return { pass: false, reason: "no results" }
  const top = results.slice(0, 5)
  const haystack = (item: SearchResultItem) => `${item.title} ${item.url} ${item.snippet}`.toLowerCase()
  const phrases = extractQuotedPhrases(query)
  if (phrases.length > 0) {
    const hit = top.some((item) => phrases.some((phrase) => haystack(item).includes(phrase)))
    return hit
      ? { pass: true, reason: "exact phrase matched in top results" }
      : { pass: false, reason: `no top result contains quoted phrase ${JSON.stringify(phrases[0])}` }
  }
  const tokens = normalizeQueryTokens(query)
  if (tokens.length === 0) return { pass: true, reason: "no discriminative tokens" }
  const tokenPresent = (token: string, item: SearchResultItem) => {
    const text = haystack(item)
    if (/\d/.test(token)) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(text)
    }
    return text.includes(token)
  }
  const strongest = [...tokens].sort((a, b) => {
    const aScore = (/\d/.test(a) ? 100 : 0) + a.length
    const bScore = (/\d/.test(b) ? 100 : 0) + b.length
    return bScore - aScore
  })[0]
  const inTop = (token: string) => top.some((item) => tokenPresent(token, item))
  if (!inTop(strongest)) {
    return { pass: false, reason: `no top result shares the rarest query token (${strongest})` }
  }
  const digitTokens = tokens.filter((token) => /\d/.test(token) && token !== strongest)
  for (const token of digitTokens) {
    if (!inTop(token)) {
      return { pass: false, reason: `no top result contains digit token (${token}) alongside rarest (${strongest})` }
    }
  }
  const rare = tokens.filter((token) => token.length >= 4 || /\d/.test(token))
  const required = rare.length > 0 ? rare : tokens
  const scored = top.map((item) => required.filter((token) => tokenPresent(token, item)).length)
  const best = Math.max(0, ...scored)
  const union = new Set<string>()
  for (const item of top) {
    for (const token of required) {
      if (tokenPresent(token, item)) union.add(token)
    }
  }
  const coverage = required.length > 0 ? union.size / required.length : 1
  if (required.length >= 3 && coverage < 0.5) {
    return { pass: false, reason: `top results cover only ${union.size}/${required.length} rare tokens (${[...union].join(", ") || "none"})` }
  }
  const idLike = isIdLikeQuery(query)
  if (idLike && best < Math.min(2, required.length)) {
    return { pass: false, reason: `ID-like query needs >=${Math.min(2, required.length)} rare tokens in a top result, best=${best}` }
  }
  return { pass: true, reason: `rarest token present (${strongest}), best=${best}, coverage=${union.size}/${required.length}` }
}

export function detectPoisonedHtml(html: string, engine: string): string | null {
  const lower = html.toLowerCase()
  if (engine === "duckduckgo") {
    if (/anomaly|are you a robot|captcha|please complete the security check|unusual traffic/.test(lower)) {
      return "duckduckgo anomaly/captcha page"
    }
    if (!lower.includes("result__a")) return "duckduckgo page has no result anchors (anomaly?)"
  }
  if (engine === "bing") {
    if (/are you a robot|captcha|verify you are human|unusual traffic/.test(lower)) return "bing captcha page"
  }
  if (engine === "brave") {
    if (/captcha|are you a robot|verify you are human/.test(lower) && !lower.includes("result-header")) return "brave captcha/block page"
  }
  if (engine === "google") {
    if (/our systems have detected unusual traffic|are you a robot|captcha/.test(lower)) return "google unusual-traffic/captcha page"
  }
  if (engine === "yandex") {
    if (/captcha|showcaptcha|are you a robot/.test(lower)) return "yandex captcha page"
  }
  if (engine === "startpage") {
    if (/captcha|are you a robot/.test(lower)) return "startpage captcha page"
  }
  return null
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "")
  } catch {
    return ""
  }
}

function domainMatches(host: string, pattern: string): boolean {
  const clean = pattern.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].split(":")[0]
  return host === clean || host.endsWith(`.${clean}`)
}

export function applySearchFilters(results: readonly SearchResultItem[], filters?: SearchFilters): SearchResultItem[] {
  if (!filters) return [...results]
  const requireTerms = (filters.requireTerms ?? []).map((term) => term.toLowerCase()).filter(Boolean)
  const excludeTerms = (filters.excludeTerms ?? []).map((term) => term.toLowerCase()).filter(Boolean)
  const includeDomains = filters.includeDomains ?? []
  const excludeDomains = filters.excludeDomains ?? []
  const site = filters.site?.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].split(":")[0]
  return results.filter((item) => {
    const text = `${item.title} ${item.url} ${item.snippet}`.toLowerCase()
    if (requireTerms.some((term) => !text.includes(term))) return false
    if (excludeTerms.some((term) => text.includes(term))) return false
    const host = hostnameOf(item.url)
    if (site && !domainMatches(host, site)) return false
    if (includeDomains.length > 0 && !includeDomains.some((pattern) => domainMatches(host, pattern))) return false
    if (excludeDomains.some((pattern) => domainMatches(host, pattern))) return false
    if (site && excludeDomains.some((pattern) => domainMatches(host, pattern))) return false
    return true
  })
}

export function parseBraveHtml(html: string, query: string, limit: number): SearchResultItem[] {
  const out: SearchResultItem[] = []
  const seen = new Set<string>()
  const anchorRe = /<a[^>]*href\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorRe.exec(html)) !== null) {
    const url = normalizeUrl(decodeEntities(match[1]))
    if (!url || seen.has(url)) continue
    const title = stripTag(match[2])
    if (!title || title.length < 3) continue
    if (/bing\.com|duckduckgo\.com|brave\.com\/search/.test(url)) continue
    seen.add(url)
    const rest = html.slice(anchorRe.lastIndex, anchorRe.lastIndex + 3000)
    const snippetMatch = rest.match(/<div[^>]*class="[^"]*snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i) || rest.match(/<p[^>]*>([\s\S]*?)<\/p>/i)
    out.push({ query, url, title, snippet: snippetMatch ? stripTag(snippetMatch[1]) : "" })
    if (out.length >= limit) break
  }
  return out
}

export function parseYandexHtml(html: string, query: string, limit: number): SearchResultItem[] {
  const out: SearchResultItem[] = []
  const seen = new Set<string>()
  const anchorRe = /<a[^>]*class="[^"]*OrganicTitle[^"]*"[^>]*href\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorRe.exec(html)) !== null) {
    const url = normalizeUrl(decodeEntities(match[1]))
    if (!url || seen.has(url)) continue
    seen.add(url)
    const rest = html.slice(anchorRe.lastIndex, anchorRe.lastIndex + 3000)
    const snippetMatch = rest.match(/<div[^>]*class="[^"]*OrganicText[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
    out.push({ query, url, title: stripTag(match[2]), snippet: snippetMatch ? stripTag(snippetMatch[1]) : "" })
    if (out.length >= limit) break
  }
  if (out.length === 0) {
    const generic = /<a[^>]*href\s*=\s*"(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
    while ((match = generic.exec(html)) !== null) {
      const url = normalizeUrl(decodeEntities(match[1]))
      if (!url || seen.has(url) || /yandex\./i.test(url)) continue
      const title = stripTag(match[2])
      if (title.length < 3) continue
      seen.add(url)
      out.push({ query, url, title, snippet: "" })
      if (out.length >= limit) break
    }
  }
  return out
}

export function parseStartpageHtml(html: string, query: string, limit: number): SearchResultItem[] {
  const out: SearchResultItem[] = []
  const seen = new Set<string>()
  const anchorRe = /<a[^>]*class="[^"]*w-gl__result-title[^"]*"[^>]*href\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorRe.exec(html)) !== null) {
    const url = normalizeUrl(decodeEntities(match[1]))
    if (!url || seen.has(url)) continue
    seen.add(url)
    const rest = html.slice(anchorRe.lastIndex, anchorRe.lastIndex + 3000)
    const snippetMatch = rest.match(/<p[^>]*class="[^"]*w-gl__description[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
    out.push({ query, url, title: stripTag(match[2]), snippet: snippetMatch ? stripTag(snippetMatch[1]) : "" })
    if (out.length >= limit) break
  }
  return out
}

export function parseEcosiaHtml(html: string, query: string, limit: number): SearchResultItem[] {
  return parseBingHtml(html, query, limit)
}

export function parseGoogleHtml(html: string, query: string, limit: number): SearchResultItem[] {
  const out: SearchResultItem[] = []
  const seen = new Set<string>()
  const anchorRe = /<a[^>]*href\s*=\s*"\/url\?q=([^"&]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorRe.exec(html)) !== null) {
    let decoded = match[1]
    try { decoded = decodeURIComponent(decoded) } catch {}
    const url = normalizeUrl(decoded)
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push({ query, url, title: stripTag(match[2]), snippet: "" })
    if (out.length >= limit) break
  }
  return out
}

function unwrapDdgRedirect(href: string): string {
  try {
    const url = new URL(href, "https://duckduckgo.com/")
    const uddg = url.searchParams.get("uddg")
    if (uddg) return uddg
    const ru = url.searchParams.get("ru")
    if (ru) return ru
    return url.toString()
  } catch {
    return href
  }
}

export function unwrapBingRedirect(href: string): string {
  try {
    const url = new URL(href, "https://www.bing.com/")
    if (!/\/ck\/a/i.test(url.pathname)) return url.toString()
    const u = url.searchParams.get("u")
    if (!u) return url.toString()
    const encoded = u.startsWith("a1") ? u.slice(2) : u
    const decoded = Buffer.from(encoded, "base64").toString("utf8")
    return decoded.startsWith("http") ? decoded : url.toString()
  } catch {
    return href
  }
}

export function parseDuckDuckGoHtml(html: string, query: string, limit: number): SearchResultItem[] {
  const out: SearchResultItem[] = []
  const seen = new Set<string>()
  const anchorRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorRe.exec(html)) !== null) {
    const tag = match[0]
    const hrefMatch = tag.match(/href\s*=\s*"([^"]+)"/i) || tag.match(/href\s*=\s*'([^']+)'/i)
    if (!hrefMatch) continue
    const url = normalizeUrl(unwrapDdgRedirect(decodeEntities(hrefMatch[1])))
    if (!url || seen.has(url)) continue
    seen.add(url)
    const rest = html.slice(anchorRe.lastIndex, anchorRe.lastIndex + 4000)
    const snippetMatch = rest.match(/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i)
    const snippet = snippetMatch ? stripTag(snippetMatch[1]) : ""
    out.push({ query, url, title: stripTag(match[1]), snippet })
    if (out.length >= limit) break
  }
  return out
}

export function parseBingHtml(html: string, query: string, limit: number): SearchResultItem[] {
  const out: SearchResultItem[] = []
  const seen = new Set<string>()
  const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/gi
  let block: RegExpExecArray | null
  while ((block = blockRe.exec(html)) !== null) {
    const chunk = block[0]
    const hrefMatch = chunk.match(/<h2[^>]*>\s*<a[^>]*href\s*=\s*"([^"]+)"/i)
    if (!hrefMatch) continue
    const url = normalizeUrl(unwrapBingRedirect(decodeEntities(hrefMatch[1])))
    if (!url || seen.has(url)) continue
    seen.add(url)
    const titleMatch = chunk.match(/<h2[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/i)
    const snippetMatch = chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i)
    out.push({
      query,
      url,
      title: titleMatch ? stripTag(titleMatch[1]) : "",
      snippet: snippetMatch ? stripTag(snippetMatch[1]) : "",
    })
    if (out.length >= limit) break
  }
  return out
}

interface EngineRun {
  results: SearchResultItem[]
  status?: number
}

async function directFetchTextWithStatus(url: string, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<{ text: string; status: number }> {
  const response = await fetchWithTimeout(url, { headers, redirect: "follow" }, timeoutMs, signal)
  const text = await readBodyCapped(response, 2000000)
  return { text, status: response.status }
}

async function searchViaDuckDuckGo(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
  const { text, status } = await directFetchTextWithStatus(url, { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/html" }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal)
  const poison = detectPoisonedHtml(text, "duckduckgo")
  if (poison) throw new Error(`${poison} (HTTP ${status})`)
  return { results: parseDuckDuckGoHtml(text, query, limit), status }
}

async function searchViaBing(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${Math.min(50, Math.max(limit, 10))}`
  const { text, status } = await directFetchTextWithStatus(url, { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/html" }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal)
  const poison = detectPoisonedHtml(text, "bing")
  if (poison) throw new Error(`${poison} (HTTP ${status})`)
  return { results: parseBingHtml(text, query, limit), status }
}

async function searchViaBrave(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const url = `https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`
  const { text, status } = await directFetchTextWithStatus(url, { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/html" }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal)
  const poison = detectPoisonedHtml(text, "brave")
  if (poison) throw new Error(`${poison} (HTTP ${status})`)
  return { results: parseBraveHtml(text, query, limit), status }
}

async function searchViaYandex(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const url = `https://yandex.com/search/?text=${encodeURIComponent(query)}`
  const { text, status } = await directFetchTextWithStatus(url, { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/html" }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal)
  const poison = detectPoisonedHtml(text, "yandex")
  if (poison) throw new Error(`${poison} (HTTP ${status})`)
  return { results: parseYandexHtml(text, query, limit), status }
}

async function searchViaStartpage(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const url = `https://www.startpage.com/sp/search?query=${encodeURIComponent(query)}`
  const { text, status } = await directFetchTextWithStatus(url, { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/html" }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal)
  const poison = detectPoisonedHtml(text, "startpage")
  if (poison) throw new Error(`${poison} (HTTP ${status})`)
  return { results: parseStartpageHtml(text, query, limit), status }
}

async function searchViaEcosia(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const url = `https://www.ecosia.org/search?q=${encodeURIComponent(query)}`
  const { text, status } = await directFetchTextWithStatus(url, { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/html" }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal)
  return { results: parseEcosiaHtml(text, query, limit), status }
}

async function searchViaGoogle(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&num=${Math.min(30, Math.max(limit, 10))}`
  const { text, status } = await directFetchTextWithStatus(url, { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/html" }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal)
  const poison = detectPoisonedHtml(text, "google")
  if (poison) throw new Error(`${poison} (HTTP ${status})`)
  return { results: parseGoogleHtml(text, query, limit), status }
}

function exaSearchType(query: string): string {
  return isIdLikeQuery(query) ? "keyword" : "auto"
}

async function searchViaExa(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const key = opts.exaApiKey || process.env.EXA_API_KEY
  if (!key) throw new Error("EXA_API_KEY not set")
  const siteDomain = opts.filters?.site
  const response = await fetchWithTimeout(
    "https://api.exa.ai/search",
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify({
        query,
        numResults: limit,
        type: exaSearchType(query),
        ...(siteDomain ? { includeDomains: [siteDomain] } : {}),
        contents: { text: { maxCharacters: 500 } },
      }),
    },
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    opts.signal,
  )
  if (!response.ok) throw new Error(`Exa HTTP ${response.status}`)
  const data = (await response.json()) as { results?: { url?: string; title?: string; text?: string; snippet?: string }[] }
  const results = (data.results ?? []).map((item) => ({
    query,
    url: normalizeUrl(item.url ?? "") ?? String(item.url ?? ""),
    title: item.title ?? "",
    snippet: (item.snippet ?? item.text ?? "").replace(/\s+/g, " ").trim().slice(0, 1000),
  })).filter((item) => item.url)
  return { results, status: response.status }
}

async function searchViaTavily(query: string, limit: number, opts: DirectSearchOptions): Promise<EngineRun> {
  const key = opts.tavilyApiKey || process.env.TAVILY_API_KEY
  if (!key) throw new Error("TAVILY_API_KEY not set")
  const siteDomain = opts.filters?.site
  const response = await fetchWithTimeout(
    "https://api.tavily.com/search",
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        query,
        max_results: limit,
        search_depth: isIdLikeQuery(query) ? "advanced" : "basic",
        include_answer: false,
        ...(siteDomain ? { include_domains: [siteDomain] } : {}),
      }),
    },
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    opts.signal,
  )
  if (!response.ok) throw new Error(`Tavily HTTP ${response.status}`)
  const data = (await response.json()) as { results?: { url?: string; title?: string; content?: string }[] }
  const results = (data.results ?? []).map((item) => ({
    query,
    url: normalizeUrl(item.url ?? "") ?? String(item.url ?? ""),
    title: item.title ?? "",
    snippet: (item.content ?? "").replace(/\s+/g, " ").trim().slice(0, 1000),
  })).filter((item) => item.url)
  return { results, status: response.status }
}

export class SearchFailedError extends Error {
  attempts: SearchAttemptDiagnostic[]
  constructor(message: string, attempts: SearchAttemptDiagnostic[]) {
    super(message)
    this.name = "SearchFailedError"
    this.attempts = attempts
  }
}

function gatedRun(engine: string, query: string, run: EngineRun, filters?: SearchFilters): { diag: SearchAttemptDiagnostic; results: SearchResultItem[] } {
  const filtered = applySearchFilters(run.results, filters)
  const gate = relevanceGate(query, filtered)
  return {
    diag: {
      engine,
      status: run.status,
      parsedCount: run.results.length,
      gate: gate.pass ? "pass" : "fail",
      reason: gate.pass ? gate.reason : `${gate.reason}; filtered ${run.results.length}->${filtered.length}`,
    },
    results: gate.pass ? filtered : [],
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const parts = [error.message, (error as AnyRecord).name, (error as AnyRecord).cause ? describeError((error as AnyRecord).cause) : ""].filter(Boolean)
    return parts.join(": ") || error.name || "unknown error"
  }
  if (typeof error === "string") return error
  try {
    const text = JSON.stringify(error)
    return text && text !== "{}" ? text.slice(0, 500) : String(error)
  } catch {
    return String(error)
  }
}

function errorDiag(engine: string, error: unknown): SearchAttemptDiagnostic {
  return { engine, parsedCount: 0, gate: "error", reason: describeError(error) }
}

export async function searchWithDiagnostics(query: string, opts: DirectSearchOptions = {}): Promise<SearchOutcome> {
  const limit = clampInt(opts.limit, 10, 1, 50)
  const engine = opts.engine ?? "auto"
  const attempts: SearchAttemptDiagnostic[] = []
  const runEngine = async (name: string, fn: () => Promise<EngineRun>): Promise<SearchResultItem[] | null> => {
    try {
      const run = await fn()
      const { diag, results } = gatedRun(name, query, run, opts.filters)
      attempts.push(diag)
      return diag.gate === "pass" ? results.slice(0, limit) : null
    } catch (error) {
      attempts.push(errorDiag(name, error))
      return null
    }
  }
  const runProvider = async (): Promise<SearchResultItem[] | null> => {
    if (!opts.providerQuery) {
      attempts.push({ engine: "provider", parsedCount: 0, gate: "error", reason: "no providerQuery configured" })
      return null
    }
    try {
      const raw = await opts.providerQuery(query)
      const { diag, results } = gatedRun("provider", query, { results: raw }, opts.filters)
      attempts.push(diag)
      return diag.gate === "pass" ? results.slice(0, limit) : null
    } catch (error) {
      attempts.push(errorDiag("provider", error))
      return null
    }
  }
  const fail = (): never => {
    const detail = attempts.map((a) => `${a.engine}=${a.gate}(${a.reason})`).join("; ")
    throw new SearchFailedError(`Search failed for "${query}": ${detail}. Set EXA_API_KEY/TAVILY_API_KEY or plugin option underlyingProvider, or retry.`, [...attempts])
  }
  if (engine !== "auto" && engine !== "any") {
    let results: SearchResultItem[] | null = null
    if (engine === "provider") results = await runProvider()
    else if (engine === "exa") results = await runEngine("exa", () => searchViaExa(query, limit, opts))
    else if (engine === "tavily") results = await runEngine("tavily", () => searchViaTavily(query, limit, opts))
    else if (engine === "duckduckgo") results = await runEngine("duckduckgo", () => searchViaDuckDuckGo(query, limit, opts))
    else if (engine === "bing") results = await runEngine("bing", () => searchViaBing(query, limit, opts))
    else if (engine === "brave") results = await runEngine("brave", () => searchViaBrave(query, limit, opts))
    else if (engine === "yandex") results = await runEngine("yandex", () => searchViaYandex(query, limit, opts))
    else if (engine === "startpage") results = await runEngine("startpage", () => searchViaStartpage(query, limit, opts))
    else if (engine === "ecosia") results = await runEngine("ecosia", () => searchViaEcosia(query, limit, opts))
    else if (engine === "google") results = await runEngine("google", () => searchViaGoogle(query, limit, opts))
    if (!results) fail()
    return { engine, results: results as SearchResultItem[], attempts }
  }
  const ordered: { name: string; run: () => Promise<SearchResultItem[] | null> }[] = []
  if (opts.providerQuery) ordered.push({ name: "provider", run: runProvider })
  if (opts.exaApiKey || process.env.EXA_API_KEY) ordered.push({ name: "exa", run: () => runEngine("exa", () => searchViaExa(query, limit, opts)) })
  if (opts.tavilyApiKey || process.env.TAVILY_API_KEY) ordered.push({ name: "tavily", run: () => runEngine("tavily", () => searchViaTavily(query, limit, opts)) })
  ordered.push({ name: "duckduckgo", run: () => runEngine("duckduckgo", () => searchViaDuckDuckGo(query, limit, opts)) })
  ordered.push({ name: "bing", run: () => runEngine("bing", () => searchViaBing(query, limit, opts)) })
  ordered.push({ name: "brave", run: () => runEngine("brave", () => searchViaBrave(query, limit, opts)) })
  ordered.push({ name: "yandex", run: () => runEngine("yandex", () => searchViaYandex(query, limit, opts)) })
  ordered.push({ name: "ecosia", run: () => runEngine("ecosia", () => searchViaEcosia(query, limit, opts)) })
  ordered.push({ name: "startpage", run: () => runEngine("startpage", () => searchViaStartpage(query, limit, opts)) })
  if (opts.engine === "google") ordered.unshift({ name: "google", run: () => runEngine("google", () => searchViaGoogle(query, limit, opts)) })
  if (engine === "any") {
    const raced = await Promise.allSettled(ordered.map((entry) => entry.run()))
    for (let i = 0; i < ordered.length; i++) {
      const settled = raced[i]
      if (settled.status === "fulfilled" && settled.value && settled.value.length > 0) {
        return { engine: ordered[i].name, results: settled.value, attempts }
      }
    }
    return fail()
  }
  for (const entry of ordered) {
    const results = await entry.run()
    if (results && results.length > 0) return { engine: entry.name, results, attempts }
  }
  return fail()
}

export async function searchDirect(query: string, opts: DirectSearchOptions = {}): Promise<SearchResultItem[]> {
  const outcome = await searchWithDiagnostics(query, opts)
  return outcome.results
}

export async function searchDirectOutcome(query: string, opts: DirectSearchOptions = {}): Promise<SearchOutcome> {
  return searchWithDiagnostics(query, opts)
}

const QUICK_SEARCH_CACHE = new Map<string, { at: number; results: SearchResultItem[] }>()
const QUICK_CACHE_TTL_MS = 60000
const QUICK_CACHE_MAX = 200

export function quickCacheKey(query: string, limit: number, engine: string, filters?: SearchFilters): string {
  const filterPart = filters
    ? JSON.stringify([filters.requireTerms ?? [], filters.excludeTerms ?? [], filters.includeDomains ?? [], filters.excludeDomains ?? [], filters.site ?? ""])
    : ""
  return `${engine}|${limit}|${filterPart}|${query.trim().toLowerCase()}`
}

export async function searchQuick(query: string, opts: DirectSearchOptions & { hedgeMs?: number } = {}): Promise<SearchResultItem[]> {
  const limit = clampInt(opts.limit, 5, 1, 20)
  const engine = opts.engine ?? "any"
  const key = quickCacheKey(query, limit, engine, opts.filters)
  const cached = QUICK_SEARCH_CACHE.get(key)
  if (cached && Date.now() - cached.at < QUICK_CACHE_TTL_MS && cached.results.length > 0) return cached.results
  const timeoutMs = opts.timeoutMs ?? 6000
  const outcome = await searchWithDiagnostics(query, { ...opts, engine, limit, timeoutMs })
  const trimmed = outcome.results.slice(0, limit)
  if (QUICK_SEARCH_CACHE.size >= QUICK_CACHE_MAX) {
    const oldest = QUICK_SEARCH_CACHE.keys().next().value
    if (oldest) QUICK_SEARCH_CACHE.delete(oldest)
  }
  QUICK_SEARCH_CACHE.set(key, { at: Date.now(), results: trimmed })
  return trimmed
}

export interface FetchPageOptions {
  url: string
  timeoutMs?: number
  maxBytesPerPage?: number
  maxCharsPerPage?: number
  userAgent?: string
  format?: "markdown" | "text" | "html"
  signal?: AbortSignal
}

export interface FetchedPage {
  url: string
  finalUrl: string
  canonicalUrl: string
  status: number
  contentType: string
  title: string
  description: string
  content: string
  truncated: boolean
  contentHash: string
  etag?: string
  lastModified?: string
}

const FETCH_CACHE = new Map<string, { at: number; page: FetchedPage }>()
const FETCH_CACHE_TTL_MS = 120000
const FETCH_CACHE_MAX = 100

export async function fetchSinglePage(opts: FetchPageOptions): Promise<FetchedPage> {
  const normalized = normalizeUrl(opts.url)
  if (!normalized) throw new Error(`Invalid URL: ${opts.url}`)
  const timeoutMs = clampInt(opts.timeoutMs, 8000, 1000, 120000)
  const maxBytes = clampInt(opts.maxBytesPerPage, DEFAULT_MAX_BYTES, 1024, 20000000)
  const maxChars = clampInt(opts.maxCharsPerPage, DEFAULT_MAX_CHARS_PER_PAGE, 1024, 1000000)
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT
  const format = opts.format ?? "markdown"
  const cacheKey = `${normalized}|${format}|${maxChars}`
  const cached = FETCH_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.at < FETCH_CACHE_TTL_MS) return cached.page
  const response = await fetchWithTimeout(
    normalized,
    { headers: { "user-agent": userAgent, accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.8,*/*;q=0.5" }, redirect: "follow" },
    timeoutMs,
    opts.signal,
  )
  const contentType = response.headers.get("content-type") ?? ""
  const finalUrl = response.url || normalized
  const etag = response.headers.get("etag") ?? undefined
  const lastModified = response.headers.get("last-modified") ?? undefined
  const raw = await readBodyCapped(response, maxBytes)
  const bodyTruncated = raw.length >= maxBytes
  let content: string
  let title = ""
  let description = ""
  let canonicalUrl = finalUrl
  if (/\+\s*xml/i.test(contentType) || /application\/xml/i.test(contentType) || /application\/json/i.test(contentType)) {
    content = raw.slice(0, maxChars)
  } else if (/text\/|application\/(xhtml\+xml|json|xml)/i.test(contentType) || contentType === "" || /\+xml|\+json/i.test(contentType)) {
    const extracted = extractFromHtml(raw, finalUrl)
    title = extracted.title
    description = extracted.description
    canonicalUrl = extracted.canonicalUrl ?? finalUrl
    content = (format === "html" ? raw : format === "text" ? extracted.text : extracted.markdown).slice(0, maxChars)
  } else {
    throw new Error(`Skipped non-text content-type: ${contentType}`)
  }
  const page: FetchedPage = {
    url: normalized,
    finalUrl,
    canonicalUrl,
    status: response.status,
    contentType,
    title,
    description,
    content,
    truncated: bodyTruncated || content.length >= maxChars,
    contentHash: hashContent(content),
    etag,
    lastModified,
  }
  if (FETCH_CACHE.size >= FETCH_CACHE_MAX) {
    const oldest = FETCH_CACHE.keys().next().value
    if (oldest) FETCH_CACHE.delete(oldest)
  }
  FETCH_CACHE.set(cacheKey, { at: Date.now(), page })
  return page
}
