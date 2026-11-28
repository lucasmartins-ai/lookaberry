import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import axios from 'axios';
import type { JSDOM as JSDOMClass } from 'jsdom';
import type { Readability as ReadabilityClass } from '@mozilla/readability';
import type TurndownServiceClass from 'turndown';
import type * as CheerioModule from 'cheerio';
import { config } from '../../config/env.js';
import { assertPublicUrl, safeHttpOptions } from '../security/ssrf.js';

export interface ScrapedContent {
  url: string;
  title: string;
  markdown: string;
  rawText: string;
  source: 'lookacrawler_native' | 'lookacrawler_remote' | 'jina' | 'cheerio_fallback';
  tokensSavedPct: number;
}

export interface ExtractedMarkdown {
  title: string;
  markdown: string;
  rawText: string;
  tokensSavedPct: number;
}

// Persistent keep-alive HTTP(S) agents for non-SSRF-guarded service calls (remote LookaCrawler / Jina)
const serviceHttpOptions = {
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 4, timeout: 30_000 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 4, timeout: 30_000 }),
};

// Lazy CJS loader so importing scraper.ts does not eagerly pull jsdom/readability/turndown/cheerio (~93 MB RSS, ~350 ms)
const lazyRequire = createRequire(import.meta.url);

let cachedCheerio: typeof CheerioModule | null = null;
let cachedJSDOM: typeof JSDOMClass | null = null;
let cachedReadability: typeof ReadabilityClass | null = null;
let cachedTurndown: TurndownServiceClass | null = null;

function getCheerio(): typeof CheerioModule {
  if (!cachedCheerio) {
    cachedCheerio = lazyRequire('cheerio') as typeof CheerioModule;
  }
  return cachedCheerio;
}

function getJSDOM(): typeof JSDOMClass {
  if (!cachedJSDOM) {
    const mod = lazyRequire('jsdom') as { JSDOM: typeof JSDOMClass };
    cachedJSDOM = mod.JSDOM;
  }
  return cachedJSDOM;
}

function getReadability(): typeof ReadabilityClass {
  if (!cachedReadability) {
    const mod = lazyRequire('@mozilla/readability') as { Readability: typeof ReadabilityClass };
    cachedReadability = mod.Readability;
  }
  return cachedReadability;
}

/**
 * Return the cached, stateless TurndownService singleton.
 * With default linkStyle ('inlined') and custom 'cleanLinks' rule overriding 'a',
 * TurndownService holds no mutable per-call state.
 */
export function getTurndownService(): TurndownServiceClass {
  if (!cachedTurndown) {
    const TurndownCtor = lazyRequire('turndown') as typeof TurndownServiceClass;
    const service = new TurndownCtor({
      headingStyle: 'atx',
      hr: '---',
      bulletListMarker: '-',
      codeBlockStyle: 'fenced',
    });

    // Remove links with empty text or javascript
    service.addRule('cleanLinks', {
      filter: 'a',
      replacement: (content, node) => {
        const href = (node as HTMLElement).getAttribute('href');
        if (!href || href.startsWith('javascript:') || !content.trim()) {
          return content;
        }
        return `[${content}](${href})`;
      },
    });

    cachedTurndown = service;
  }
  return cachedTurndown;
}

// ─── HTML noise pruning (single-pass direct DOM walk) ───

const NOISE_TAGS = new Set([
  'script', 'style', 'noscript', 'svg', 'iframe', 'canvas', 'object', 'embed',
  'audio', 'video', 'header', 'footer', 'nav', 'aside', 'form', 'input',
  'button', 'select', 'textarea',
]);

const NOISE_ROLES = new Set(['navigation', 'banner', 'contentinfo']);

const NOISE_CLASSES = new Set([
  'nav', 'navbar', 'footer', 'header', 'sidebar', 'menu', 'ad', 'ads',
  'cookie-banner', 'popup',
]);

function hasNoiseClass(classAttr: string): boolean {
  let start = 0;
  const len = classAttr.length;
  while (start < len) {
    while (start < len && classAttr.charCodeAt(start) <= 32) start++;
    if (start >= len) break;
    let end = start;
    while (end < len && classAttr.charCodeAt(end) > 32) end++;
    if (NOISE_CLASSES.has(classAttr.slice(start, end))) return true;
    start = end + 1;
  }
  return false;
}

interface DomNodeLike {
  type?: string;
  name?: string;
  attribs?: Record<string, string>;
  children?: DomNodeLike[];
  prev?: DomNodeLike | null;
  next?: DomNodeLike | null;
  parent?: DomNodeLike | null;
}

function shouldPruneNode(node: DomNodeLike): boolean {
  if (node.type === 'comment') return true;
  if (node.type !== 'tag' && node.type !== 'script' && node.type !== 'style') return false;
  const tagName = node.name;
  if (tagName && NOISE_TAGS.has(tagName)) return true;
  const attribs = node.attribs;
  if (attribs) {
    const role = attribs.role;
    if (role && NOISE_ROLES.has(role)) return true;
    const cls = attribs.class;
    if (cls && hasNoiseClass(cls)) return true;
  }
  return false;
}

function stripNoisyAttributes(attribs: Record<string, string>): void {
  for (const attr in attribs) {
    if (
      attr === 'style' ||
      attr === 'onclick' ||
      attr === 'onload' ||
      attr.startsWith('data-') ||
      attr.startsWith('aria-')
    ) {
      delete attribs[attr];
    }
  }
}

/**
 * Token noise pruning rules inspired by LookaCrawler.
 * Parses HTML with Cheerio's real HTML parser and removes comments, noise elements,
 * and tracking attributes in one single O(N) DOM pass.
 */
export function pruneHtmlNoise(html: string): string {
  const $ = getCheerio().load(html);
  const root = $.root()[0] as unknown as DomNodeLike | undefined;

  if (root?.children?.length) {
    const stack: DomNodeLike[] = [root];
    while (stack.length > 0) {
      const parent = stack.pop()!;
      const children = parent.children;
      if (!children || children.length === 0) continue;

      let write = 0;
      let prevKept: DomNodeLike | null = null;
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (shouldPruneNode(child)) {
          child.parent = null;
          child.prev = null;
          child.next = null;
          continue;
        }
        if (child.attribs) {
          stripNoisyAttributes(child.attribs);
        }
        child.prev = prevKept;
        if (prevKept) prevKept.next = child;
        prevKept = child;
        children[write++] = child;
        if (child.children && child.children.length > 0) {
          stack.push(child);
        }
      }
      if (prevKept) prevKept.next = null;
      children.length = write;
    }
  }

  return $.html();
}

// ─── Optional LookaCrawler Rust Extractor Binary ───

const RUST_EXTRACT_TIMEOUT_MS = 5_000;
const RUST_EXTRACT_MAX_STDOUT_BYTES = 10 * 1024 * 1024;
const TITLE_TAG_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;
const HEADING_LINE_RE = /^#{1,6}\s+(.+)$/m;
const ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

let cachedBinEnvValue: string | undefined;
let cachedRustBinPath: string | null | undefined;

const MAX_UNICODE_CODE_POINT = 0x10ffff;

function decodeBasicEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi, (match, ent: string) => {
    const lower = ent.toLowerCase();
    if (lower in ENTITY_MAP) return ENTITY_MAP[lower]!;
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isInteger(code) && code >= 0 && code <= MAX_UNICODE_CODE_POINT
        ? String.fromCodePoint(code)
        : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= MAX_UNICODE_CODE_POINT
        ? String.fromCodePoint(code)
        : match;
    }
    return match;
  });
}

function extractTitleFromHtmlOrMarkdown(html: string, markdown: string): string {
  const titleMatch = TITLE_TAG_RE.exec(html);
  if (titleMatch?.[1]) {
    const cleaned = decodeBasicEntities(titleMatch[1]).replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned;
  }
  const headingMatch = HEADING_LINE_RE.exec(markdown);
  if (headingMatch?.[1]) {
    const cleaned = headingMatch[1].trim();
    if (cleaned) return cleaned;
  }
  return 'Untitled';
}

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the LookaCrawler Rust extractor binary path (cached).
 * Only enabled when LOOKACRAWLER_EXTRACT_BIN is explicitly set to an executable path
 * (unset, empty, '0', 'false', or 'disabled' disables native binary execution).
 */
export function resolveRustExtractorBinary(): string | null {
  const configured = process.env.LOOKACRAWLER_EXTRACT_BIN ?? config.LOOKACRAWLER_EXTRACT_BIN ?? '';
  if (cachedRustBinPath !== undefined && cachedBinEnvValue === configured) {
    return cachedRustBinPath;
  }

  cachedBinEnvValue = configured;
  const trimmed = configured.trim();
  if (!trimmed || trimmed === '0' || trimmed.toLowerCase() === 'false' || trimmed.toLowerCase() === 'disabled') {
    cachedRustBinPath = null;
    return null;
  }

  cachedRustBinPath = isExecutableFile(trimmed) ? trimmed : null;
  return cachedRustBinPath;
}

export function _resetRustExtractorCache(): void {
  cachedBinEnvValue = undefined;
  cachedRustBinPath = undefined;
}

/**
 * Run the native Rust lookacrawler-extract binary asynchronously via stdin/stdout (no shell).
 * Returns null if the binary is unavailable, fails, times out, or produces empty output.
 */
export async function extractCleanMarkdownWithRust(
  html: string,
  url: string,
  timeoutMs = RUST_EXTRACT_TIMEOUT_MS,
): Promise<ExtractedMarkdown | null> {
  if (url.includes('\0')) return null;

  const binPath = resolveRustExtractorBinary();
  if (!binPath) return null;

  return new Promise<ExtractedMarkdown | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: ExtractedMarkdown | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };

    let child;
    try {
      child = spawn(binPath, ['--url', url], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH ?? '', LANG: 'C.UTF-8' },
      });
    } catch {
      finish(null);
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > RUST_EXTRACT_MAX_STDOUT_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore kill error
        }
        finish(null);
        return;
      }
      chunks.push(chunk);
    });

    child.on('error', () => finish(null));
    child.stdin.on('error', () => {
      // Child may exit early before consuming all of stdin
    });

    child.on('close', (code) => {
      try {
        if (code !== 0) {
          finish(null);
          return;
        }
        const markdown = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
        if (!markdown) {
          finish(null);
          return;
        }
        const originalSize = html.length;
        const tokensSavedPct =
          originalSize > 0
            ? Math.max(0, Math.round(((originalSize - markdown.length) / originalSize) * 100))
            : 0;
        finish({
          title: extractTitleFromHtmlOrMarkdown(html, markdown),
          markdown,
          rawText: markdown.replace(/\s+/g, ' ').trim(),
          tokensSavedPct,
        });
      } catch {
        finish(null);
      }
    });

    child.stdin.end(html, 'utf8');
  });
}

/**
 * Extract clean Markdown from HTML using Readability + Turndown (LookaCrawler native JS engine)
 */
export function extractCleanMarkdown(html: string, url: string): ExtractedMarkdown {
  const originalSize = html.length;
  const prunedHtml = pruneHtmlNoise(html);

  const JSDOM = getJSDOM();
  const Readability = getReadability();
  const dom = new JSDOM(prunedHtml, { url });

  let title = 'Untitled';
  let contentHtml = prunedHtml;
  let rawText = '';

  try {
    const reader = new Readability(dom.window.document);
    const article = reader.parse();

    title = article?.title || dom.window.document.title || 'Untitled';
    contentHtml = article?.content || prunedHtml;
    rawText = article?.textContent || dom.window.document.body?.textContent || '';
  } finally {
    dom.window.close();
  }

  const markdown = getTurndownService().turndown(contentHtml).trim();
  const finalSize = markdown.length;
  const tokensSavedPct =
    originalSize > 0
      ? Math.max(0, Math.round(((originalSize - finalSize) / originalSize) * 100))
      : 0;

  return {
    title,
    markdown,
    rawText: rawText.replace(/\s+/g, ' ').trim(),
    tokensSavedPct,
  };
}

/**
 * Async LookaCrawler native extractor: prefers the compiled Rust binary when available,
 * seamlessly falling back to the lazy-loaded JS Readability + Turndown engine.
 */
export async function extractCleanMarkdownAsync(html: string, url: string): Promise<ExtractedMarkdown> {
  const rustResult = await extractCleanMarkdownWithRust(html, url);
  if (rustResult) return rustResult;
  return extractCleanMarkdown(html, url);
}

/**
 * Scrapes a website using LookaCrawler pipeline with fallback strategies
 */
export async function scrapeWebsite(targetUrl: string): Promise<ScrapedContent> {
  // Validate and format URL
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl.startsWith('http') ? targetUrl : `https://${targetUrl}`);
  } catch {
    throw new Error(`Invalid website URL: ${targetUrl}`);
  }

  const url = parsedUrl.toString();
  // SSRF guard: refuse internal/metadata targets before any strategy (incl. remote crawler) touches the URL
  await assertPublicUrl(url);

  // Strategy 1: Remote LookaCrawler service if configured
  if (config.LOOKACRAWLER_URL) {
    try {
      const res = await axios.post(
        `${config.LOOKACRAWLER_URL}/extract`,
        { url, mode: 'fast' },
        { timeout: 15000, ...serviceHttpOptions },
      );
      if (res.data && res.data.markdown) {
        return {
          url,
          title: res.data.title || parsedUrl.hostname,
          markdown: res.data.markdown,
          rawText: res.data.text || '',
          source: 'lookacrawler_remote',
          tokensSavedPct: res.data.tokensSavedPct || 75,
        };
      }
    } catch {
      console.warn(`LookaCrawler remote failed for ${url}, falling back to native extraction...`);
    }
  }

  // Strategy 2: LookaCrawler Native Engine (HTTP GET + Rust binary or JS Readability + Turndown)
  try {
    const response = await axios.get(url, {
      headers: {
        'User-Agent': 'LookaBerry-Crawler/1.0 (Mozilla/5.0 compatible; Bot for GTM Research; +https://github.com/lucasmartins-ai/lookacrawler)',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,pt-BR;q=0.8,pt;q=0.7',
      },
      timeout: 15000,
      ...safeHttpOptions,
    });

    if (typeof response.data === 'string' && response.data.length > 50) {
      const extracted = await extractCleanMarkdownAsync(response.data, url);
      return {
        url,
        title: extracted.title,
        markdown: extracted.markdown,
        rawText: extracted.rawText,
        source: 'lookacrawler_native',
        tokensSavedPct: extracted.tokensSavedPct,
      };
    }
  } catch (err: any) {
    console.warn(`Native crawler failed for ${url}: ${err.message}. Trying Jina fallback...`);
  }

  // Strategy 3: Jina Reader Fallback (https://r.jina.ai/{url})
  try {
    const jinaHeaders: Record<string, string> = {
      Accept: 'text/plain',
    };
    if (config.JINA_API_KEY) {
      jinaHeaders['Authorization'] = `Bearer ${config.JINA_API_KEY}`;
    }

    const jinaResponse = await axios.get(`https://r.jina.ai/${url}`, {
      headers: jinaHeaders,
      timeout: 15000,
      ...serviceHttpOptions,
    });

    if (jinaResponse.data && typeof jinaResponse.data === 'string') {
      return {
        url,
        title: parsedUrl.hostname,
        markdown: jinaResponse.data,
        rawText: jinaResponse.data,
        source: 'jina',
        tokensSavedPct: 70,
      };
    }
  } catch (jinaErr: any) {
    console.warn(`Jina Reader fallback failed for ${url}: ${jinaErr.message}. Trying Cheerio fallback...`);
  }

  // Strategy 4: Minimal Cheerio Fallback (lazy-loaded)
  try {
    const response = await axios.get(url, { timeout: 10000, ...safeHttpOptions });
    const $ = getCheerio().load(response.data);
    const title = $('title').text().trim() || parsedUrl.hostname;
    $('script, style, svg, nav, footer').remove();
    const text = $('body').text().replace(/\s+/g, ' ').trim();

    return {
      url,
      title,
      markdown: `# ${title}\n\n${text.substring(0, 4000)}`,
      rawText: text,
      source: 'cheerio_fallback',
      tokensSavedPct: 50,
    };
  } catch (finalErr: any) {
    throw new Error(`Failed to scrape ${url}: ${finalErr.message}`);
  }
}
