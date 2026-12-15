import dns from "node:dns/promises";
import net from "node:net";
import { z } from "zod";
import { Tool } from "../tool.interface.js";

const webFetchSchema = z.object({
  url: z.string().url(),
  maxChars: z.number().int().min(200).max(30_000).default(12_000),
});

const webSearchSchema = z.object({
  query: z.string().min(1).max(300),
  maxResults: z.number().int().min(1).max(15).default(6),
});

export interface WebToolDeps {
  fetchFn?: typeof fetch;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

export function isPrivateOrBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (ip.startsWith("::ffff:")) {
    return isPrivateIpv4(ip.slice("::ffff:".length));
  }
  if (net.isIPv4(ip)) {
    return isPrivateIpv4(ip);
  }
  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // Unique local
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return true; // Link-local
    }
    return false;
  }
  return true;
}

async function defaultLookup(hostname: string): Promise<Array<{ address: string }>> {
  return dns.lookup(hostname, { all: true });
}

export async function assertSafePublicUrl(
  rawUrl: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>> = defaultLookup
): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("PROTOCOL_NOT_ALLOWED");
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error("SSRF_BLOCKED");
  }

  if (net.isIP(host)) {
    if (isPrivateOrBlockedIp(host)) throw new Error("SSRF_BLOCKED");
    return parsed;
  }

  const records = await lookupFn(host);
  if (records.length === 0) {
    throw new Error("DNS_RESOLUTION_FAILED");
  }
  for (const rec of records) {
    if (isPrivateOrBlockedIp(rec.address)) {
      throw new Error("SSRF_BLOCKED");
    }
  }
  return parsed;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)));
}

export function extractReadableText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/g, " ").trim()) : "";

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(br|hr)\b[^>]*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(cleaned)
    .replace(/[ \t\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, text: decoded };
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  const full = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  try {
    const u = new URL(full, "https://html.duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) return uddg;
    return u.toString();
  } catch {
    return rawHref;
  }
}

export function parseDuckDuckGoHtml(
  html: string,
  maxResults: number
): Array<{ title: string; url: string; snippet: string }> {
  const results: Array<{ title: string; url: string; snippet: string }> = [];
  const anchorRe =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe =
    /<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;

  const anchors = Array.from(html.matchAll(anchorRe));
  const snippets = Array.from(html.matchAll(snippetRe));

  for (let i = 0; i < anchors.length && results.length < maxResults; i++) {
    const m = anchors[i]!;
    const rawHref = m[1] ?? "";
    const rawTitle = (m[2] ?? "").replace(/<[^>]+>/g, " ");
    const rawSnippet = (snippets[i]?.[1] ?? "").replace(/<[^>]+>/g, " ");

    const url = unwrapDuckDuckGoUrl(rawHref);
    const title = decodeHtmlEntities(rawTitle).replace(/\s+/g, " ").trim();
    const snippet = decodeHtmlEntities(rawSnippet).replace(/\s+/g, " ").trim();
    if (!title || !url.startsWith("http")) continue;
    results.push({ title, url, snippet });
  }

  return results;
}

async function fetchPublicWithSafeRedirects(
  startUrl: string,
  fetchFn: typeof fetch,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>>,
  acceptHeader: string
): Promise<{ finalUrl: string; res: Response }> {
  let currentUrl = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    const safeUrl = await assertSafePublicUrl(currentUrl, lookupFn);
    const res = await fetchFn(safeUrl.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; 7A-Agent/1.0)",
        Accept: acceptHeader,
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { finalUrl: safeUrl.toString(), res };
      currentUrl = new URL(loc, safeUrl).toString();
      continue;
    }

    return { finalUrl: safeUrl.toString(), res };
  }

  throw new Error("TOO_MANY_REDIRECTS");
}

export function createWebTools(deps: WebToolDeps = {}): Tool[] {
  const fetchFn = deps.fetchFn ?? fetch;
  const lookupFn = deps.lookupFn ?? defaultLookup;

  const webFetchTool: Tool = {
    name: "web_fetch",
    description:
      "Fetch and extract readable text from a public http/https webpage (blocks localhost and private/internal IPs).",
    schema: webFetchSchema,
    permission: "LOW",
    timeoutMs: 12_000,
    idempotent: true,
    returnUntrustedContent: true,

    async execute(args: unknown) {
      const parsed = webFetchSchema.parse(args);
      let fetched: { finalUrl: string; res: Response };
      try {
        fetched = await fetchPublicWithSafeRedirects(
          parsed.url,
          fetchFn,
          lookupFn,
          "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8"
        );
      } catch (err: unknown) {
        return {
          success: false,
          error: err instanceof Error ? err.message : "WEB_FETCH_FAILED",
        };
      }

      const { finalUrl, res } = fetched;
      const contentType = res.headers.get("content-type") ?? "";
      const rawBody = await res.text();

      if (!res.ok) {
        return {
          success: false,
          url: finalUrl,
          status: res.status,
          error: `HTTP_${res.status}`,
        };
      }

      if (contentType.includes("html")) {
        const { title, text } = extractReadableText(rawBody);
        return {
          success: true,
          url: finalUrl,
          status: res.status,
          title,
          contentType,
          truncated: text.length > parsed.maxChars,
          content: text.slice(0, parsed.maxChars),
        };
      }

      return {
        success: true,
        url: finalUrl,
        status: res.status,
        title: "",
        contentType,
        truncated: rawBody.length > parsed.maxChars,
        content: rawBody.slice(0, parsed.maxChars),
      };
    },
  };

  const webSearchTool: Tool = {
    name: "web_search",
    description:
      "Search the live internet for up-to-date information and return top titles, URLs, and snippets.",
    schema: webSearchSchema,
    permission: "LOW",
    timeoutMs: 12_000,
    idempotent: true,
    returnUntrustedContent: true,

    async execute(args: unknown) {
      const parsed = webSearchSchema.parse(args);
      const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(parsed.query)}`;

      try {
        const { res } = await fetchPublicWithSafeRedirects(
          searchUrl,
          fetchFn,
          lookupFn,
          "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"
        );
        if (res.ok) {
          const html = await res.text();
          const results = parseDuckDuckGoHtml(html, parsed.maxResults);
          if (results.length > 0) {
            return {
              success: true,
              query: parsed.query,
              count: results.length,
              results,
            };
          }
        }

        // Fallback: DuckDuckGo Instant Answer JSON API
        const iaUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(parsed.query)}&format=json&no_html=1&skip_disambig=1`;
        const iaRes = await fetchPublicWithSafeRedirects(
          iaUrl,
          fetchFn,
          lookupFn,
          "application/json"
        );
        if (!iaRes.res.ok) {
          return { success: false, error: `HTTP_${iaRes.res.status}` };
        }
        const json = (await iaRes.res.json()) as {
          AbstractText?: string;
          AbstractURL?: string;
          Heading?: string;
          RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
        };
        const fallbackResults: Array<{ title: string; url: string; snippet: string }> = [];
        if (json.AbstractText && json.AbstractURL) {
          fallbackResults.push({
            title: json.Heading || parsed.query,
            url: json.AbstractURL,
            snippet: json.AbstractText,
          });
        }
        for (const t of json.RelatedTopics ?? []) {
          if (fallbackResults.length >= parsed.maxResults) break;
          if (t.Text && t.FirstURL) {
            fallbackResults.push({
              title: t.Text.split(" - ")[0] ?? t.Text.slice(0, 60),
              url: t.FirstURL,
              snippet: t.Text,
            });
          }
        }
        return {
          success: true,
          query: parsed.query,
          count: fallbackResults.length,
          results: fallbackResults,
        };
      } catch (err: unknown) {
        return {
          success: false,
          error: err instanceof Error ? err.message : "WEB_SEARCH_FAILED",
        };
      }
    },
  };

  return [webSearchTool, webFetchTool];
}
