import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { z } from "zod";
import { Tool } from "../tool.interface.js";

const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const webFetchSchema = z.object({
  url: z.string().url(),
  maxChars: z.number().int().min(200).max(30_000).default(12_000),
});

const webSearchSchema = z.object({
  query: z.string().min(1).max(300),
  maxResults: z.number().int().min(1).max(15).default(6),
});

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchProvider {
  search(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResult[]>;
}

export interface WebToolDeps {
  fetchFn?: typeof fetch;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
  searchProvider?: WebSearchProvider;
  maxResponseBytes?: number;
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

function expandIpv6Hextets(ip: string): number[] | null {
  const zoneIdx = ip.indexOf("%");
  const clean = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);

  let normalized = clean;
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two hex groups
  const lastColon = clean.lastIndexOf(":");
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes(".")) {
    const ipv4 = clean.slice(lastColon + 1);
    if (!net.isIPv4(ipv4)) return null;
    const octets = ipv4.split(".").map(Number);
    const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    normalized = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  const left = parseGroups(halves[0] ?? "");
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseGroups(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) {
    return isPrivateIpv4(ip);
  }
  if (!net.isIPv6(ip)) {
    return true;
  }
  const h = expandIpv6Hextets(ip);
  if (!h || h.length !== 8) return true;

  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // Unspecified (::) and loopback (::1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 <= 1) {
    return true;
  }
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) {
    return isPrivateIpv4(hextetsToIpv4(h6, h7));
  }
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (h0 === 0x0064 && h1 === 0xff9b && (h2 === 0 || h2 === 1)) {
    return true;
  }
  // 6to4 (2002::/16)
  if (h0 === 0x2002) {
    return true;
  }
  // Teredo (2001:0000::/32)
  if (h0 === 0x2001 && h1 === 0x0000) {
    return true;
  }
  // Discard prefix (100::/64)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }
  // Documentation (2001:db8::/32)
  if (h0 === 0x2001 && h1 === 0x0db8) {
    return true;
  }
  // Unique Local Address (fc00::/7)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }
  // Link-local (fe80::/10)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }
  // Multicast (ff00::/8)
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }
  return false;
}

async function defaultLookup(hostname: string): Promise<Array<{ address: string }>> {
  return dns.lookup(hostname, { all: true });
}

export interface ResolvedPublicTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export async function resolveAndValidatePublicUrl(
  rawUrl: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>> = defaultLookup
): Promise<ResolvedPublicTarget> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("PROTOCOL_NOT_ALLOWED");
  }
  if (parsed.username || parsed.password) {
    throw new Error("SSRF_BLOCKED");
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error("SSRF_BLOCKED");
  }

  const literalFamily = net.isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isPrivateOrBlockedIp(host)) throw new Error("SSRF_BLOCKED");
    return { url: parsed, address: host, family: literalFamily };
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
  const first = records[0]!;
  const family = net.isIP(first.address);
  if (family !== 4 && family !== 6) {
    throw new Error("DNS_RESOLUTION_FAILED");
  }
  return { url: parsed, address: first.address, family };
}

export async function assertSafePublicUrl(
  rawUrl: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>> = defaultLookup
): Promise<URL> {
  const resolved = await resolveAndValidatePublicUrl(rawUrl, lookupFn);
  return resolved.url;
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

export function parseDuckDuckGoHtml(html: string, maxResults: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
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

interface HttpResult {
  finalUrl: string;
  status: number;
  ok: boolean;
  contentType: string;
  bodyText: string;
}

async function readResponseWithCap(res: Response, maxBytes: number): Promise<string> {
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error("RESPONSE_TOO_LARGE");
    }
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf-8") > maxBytes) {
      throw new Error("RESPONSE_TOO_LARGE");
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf-8");
}

function pinnedHttpGet(
  target: ResolvedPublicTarget,
  acceptHeader: string,
  maxBytes: number
): Promise<{ status: number; headers: http.IncomingHttpHeaders; bodyText: string }> {
  const transport = target.url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      target.url,
      {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; 7A-Agent/1.0)",
          Accept: acceptHeader,
          Host: target.url.host,
        },
        lookup: (_hostname, _opts, cb) => {
          cb(null, target.address, target.family);
        },
        timeout: DEFAULT_REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const declared = Number(res.headers["content-length"]);
        if (status < 300 || status >= 400) {
          if (Number.isFinite(declared) && declared > maxBytes) {
            res.destroy();
            reject(new Error("RESPONSE_TOO_LARGE"));
            return;
          }
        } else {
          res.resume();
          resolve({ status, headers: res.headers, bodyText: "" });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            settled = true;
            res.destroy();
            reject(new Error("RESPONSE_TOO_LARGE"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status,
            headers: res.headers,
            bodyText: Buffer.concat(chunks, totalBytes).toString("utf-8"),
          });
        });
        res.on("error", (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("REQUEST_TIMEOUT"));
    });
    req.on("error", reject);
    req.end();
  });
}

async function fetchPublicWithSafeRedirects(
  startUrl: string,
  fetchFn: typeof fetch | undefined,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>>,
  acceptHeader: string,
  maxBytes: number
): Promise<HttpResult> {
  let currentUrl = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    const resolved = await resolveAndValidatePublicUrl(currentUrl, lookupFn);

    if (fetchFn) {
      const res = await fetchFn(resolved.url.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; 7A-Agent/1.0)",
          Accept: acceptHeader,
        },
        signal: AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS),
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => undefined);
        if (!loc) {
          return {
            finalUrl: resolved.url.toString(),
            status: res.status,
            ok: res.ok,
            contentType: res.headers.get("content-type") ?? "",
            bodyText: "",
          };
        }
        currentUrl = new URL(loc, resolved.url).toString();
        continue;
      }

      const bodyText = await readResponseWithCap(res, maxBytes);
      return {
        finalUrl: resolved.url.toString(),
        status: res.status,
        ok: res.ok,
        contentType: res.headers.get("content-type") ?? "",
        bodyText,
      };
    }

    const res = await pinnedHttpGet(resolved, acceptHeader, maxBytes);
    if (res.status >= 300 && res.status < 400) {
      const locHeader = res.headers.location;
      const loc = Array.isArray(locHeader) ? locHeader[0] : locHeader;
      if (!loc) {
        const ct = res.headers["content-type"];
        return {
          finalUrl: resolved.url.toString(),
          status: res.status,
          ok: res.status >= 200 && res.status < 300,
          contentType: Array.isArray(ct) ? (ct[0] ?? "") : (ct ?? ""),
          bodyText: "",
        };
      }
      currentUrl = new URL(loc, resolved.url).toString();
      continue;
    }

    const ct = res.headers["content-type"];
    return {
      finalUrl: resolved.url.toString(),
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      contentType: Array.isArray(ct) ? (ct[0] ?? "") : (ct ?? ""),
      bodyText: res.bodyText,
    };
  }

  throw new Error("TOO_MANY_REDIRECTS");
}

export function createWebTools(deps: WebToolDeps = {}): Tool[] {
  const fetchFn = deps.fetchFn;
  const lookupFn = deps.lookupFn ?? defaultLookup;
  const maxResponseBytes = deps.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const searchProvider = deps.searchProvider;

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
      let fetched: HttpResult;
      try {
        fetched = await fetchPublicWithSafeRedirects(
          parsed.url,
          fetchFn,
          lookupFn,
          "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
          maxResponseBytes
        );
      } catch (err: unknown) {
        return {
          success: false,
          error: err instanceof Error ? err.message : "WEB_FETCH_FAILED",
        };
      }

      const { finalUrl, status, ok, contentType, bodyText } = fetched;
      if (!ok) {
        return {
          success: false,
          url: finalUrl,
          status,
          error: `HTTP_${status}`,
        };
      }

      if (contentType.includes("html")) {
        const { title, text } = extractReadableText(bodyText);
        return {
          success: true,
          url: finalUrl,
          status,
          title,
          contentType,
          truncated: text.length > parsed.maxChars,
          content: text.slice(0, parsed.maxChars),
        };
      }

      return {
        success: true,
        url: finalUrl,
        status,
        title: "",
        contentType,
        truncated: bodyText.length > parsed.maxChars,
        content: bodyText.slice(0, parsed.maxChars),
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

      if (searchProvider) {
        try {
          const provided = await searchProvider.search(
            parsed.query,
            parsed.maxResults,
            AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)
          );
          if (provided.length > 0) {
            return {
              success: true,
              query: parsed.query,
              count: provided.length,
              results: provided.slice(0, parsed.maxResults),
            };
          }
        } catch {
          // Fall through to DDG fallback on provider error
        }
      }

      const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(parsed.query)}`;

      try {
        const ddgRes = await fetchPublicWithSafeRedirects(
          searchUrl,
          fetchFn,
          lookupFn,
          "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          maxResponseBytes
        );
        if (ddgRes.ok) {
          const results = parseDuckDuckGoHtml(ddgRes.bodyText, parsed.maxResults);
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
          "application/json",
          maxResponseBytes
        );
        if (!iaRes.ok) {
          return { success: false, error: `HTTP_${iaRes.status}` };
        }
        const json = JSON.parse(iaRes.bodyText) as {
          AbstractText?: string;
          AbstractURL?: string;
          Heading?: string;
          RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
        };
        const fallbackResults: WebSearchResult[] = [];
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
