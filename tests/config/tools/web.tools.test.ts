import { describe, expect, it, vi } from "vitest";
import {
  createWebTools,
  isPrivateOrBlockedIp,
  resolveAndValidatePublicUrl,
  type WebSearchProvider,
} from "../../../src/tools/web/web.tools.js";

describe("Web Tools (web_search & web_fetch + SSRF Guard)", () => {
  it("blocks private, loopback, link-local, and metadata IPs/URLs against SSRF", async () => {
    expect(isPrivateOrBlockedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrBlockedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrBlockedIp("10.12.0.5")).toBe(true);
    expect(isPrivateOrBlockedIp("::1")).toBe(true);
    expect(isPrivateOrBlockedIp("93.184.216.34")).toBe(false);

    const [searchTool, fetchTool] = createWebTools({
      lookupFn: async () => [{ address: "127.0.0.1" }],
      fetchFn: vi.fn<typeof fetch>(),
    });

    expect(searchTool?.returnUntrustedContent).toBe(true);
    expect(fetchTool?.returnUntrustedContent).toBe(true);

    expect(await fetchTool!.execute({ url: "http://127.0.0.1:7171/health" })).toEqual({
      success: false,
      error: "SSRF_BLOCKED",
    });
    expect(await fetchTool!.execute({ url: "http://169.254.169.254/latest/meta-data/" })).toEqual({
      success: false,
      error: "SSRF_BLOCKED",
    });
    expect(await fetchTool!.execute({ url: "https://evil-dns-rebind.example.com" })).toEqual({
      success: false,
      error: "SSRF_BLOCKED",
    });
  });

  it("extracts readable text from HTML pages and parses search results safely", async () => {
    const htmlPage =
      "<html><head><title>7A Docs</title><style>body{}</style></head>" +
      "<body><script>alert(1)</script><h1>Welcome to 7A</h1><p>Local-first agent.</p></body></html>";

    const ddgHtml =
      '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Example Docs</a>' +
      '<a class="result__snippet">Official <b>documentation</b> guide.</a></div>';

    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const s = String(url);
      if (s.includes("duckduckgo.com")) {
        return new Response(ddgHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      return new Response(htmlPage, { status: 200, headers: { "Content-Type": "text/html" } });
    });

    const [searchTool, fetchTool] = createWebTools({
      lookupFn: async () => [{ address: "93.184.216.34" }],
      fetchFn: mockFetch,
    });

    const fetchRes = (await fetchTool!.execute({ url: "https://example.com" })) as {
      success: boolean;
      title: string;
      content: string;
    };
    expect(fetchRes.success).toBe(true);
    expect(fetchRes.title).toBe("7A Docs");
    expect(fetchRes.content).toContain("Welcome to 7A");
    expect(fetchRes.content).not.toContain("alert(1)");

    const searchRes = (await searchTool!.execute({ query: "7A docs" })) as {
      success: boolean;
      results: Array<{ title: string; url: string; snippet: string }>;
    };
    expect(searchRes.success).toBe(true);
    expect(searchRes.results[0]).toEqual({
      title: "Example Docs",
      url: "https://example.com/docs",
      snippet: "Official documentation guide.",
    });
  });

  it("blocks URL credentials, NAT64, 6to4, Teredo, and hex-mapped IPv4 addresses", async () => {
    expect(isPrivateOrBlockedIp("::ffff:7f00:1")).toBe(true);
    expect(isPrivateOrBlockedIp("::ffff:7f00:0001")).toBe(true);
    expect(isPrivateOrBlockedIp("::ffff:a9fe:a9fe")).toBe(true);
    expect(isPrivateOrBlockedIp("64:ff9b::1")).toBe(true);
    expect(isPrivateOrBlockedIp("64:ff9b::7f00:1")).toBe(true);
    expect(isPrivateOrBlockedIp("2002:7f00:0001::")).toBe(true);
    expect(isPrivateOrBlockedIp("2001:0000::1")).toBe(true);
    expect(isPrivateOrBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);

    const [, fetchTool] = createWebTools({
      lookupFn: async () => [{ address: "93.184.216.34" }],
      fetchFn: vi.fn<typeof fetch>(),
    });

    expect(await fetchTool!.execute({ url: "https://user:pass@example.com/secret" })).toEqual({
      success: false,
      error: "SSRF_BLOCKED",
    });

    const resolved = await resolveAndValidatePublicUrl(
      "https://example.com/page",
      async () => [{ address: "93.184.216.34" }]
    );
    expect(resolved.address).toBe("93.184.216.34");
    expect(resolved.family).toBe(4);
  });

  it("enforces hard byte cap while streaming response body before decoding text", async () => {
    const chunk = new Uint8Array(600).fill(65); // 'A'
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });

    const [, fetchTool] = createWebTools({
      lookupFn: async () => [{ address: "93.184.216.34" }],
      maxResponseBytes: 1_000,
      fetchFn: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(stream, { status: 200, headers: { "Content-Type": "text/plain" } })
      ),
    });

    const res = await fetchTool!.execute({ url: "https://example.com/big" });
    expect(res).toEqual({
      success: false,
      error: "RESPONSE_TOO_LARGE",
    });
  });

  it("supports a pluggable searchProvider with DDG fallback when empty or failing", async () => {
    const primaryProvider: WebSearchProvider = {
      search: vi.fn().mockResolvedValue([
        { title: "Primary Hit", url: "https://primary.example/1", snippet: "From custom provider" },
      ]),
    };

    const [searchTool] = createWebTools({
      lookupFn: async () => [{ address: "93.184.216.34" }],
      fetchFn: vi.fn<typeof fetch>(),
      searchProvider: primaryProvider,
    });

    const res = (await searchTool!.execute({ query: "hello" })) as {
      success: boolean;
      results: Array<{ title: string; url: string; snippet: string }>;
    };
    expect(res.success).toBe(true);
    expect(res.results).toEqual([
      { title: "Primary Hit", url: "https://primary.example/1", snippet: "From custom provider" },
    ]);

    const failingProvider: WebSearchProvider = {
      search: vi.fn().mockRejectedValue(new Error("PROVIDER_DOWN")),
    };
    const ddgHtml =
      '<div class="result"><a class="result__a" href="https://fallback.example/1">Fallback Hit</a>' +
      '<a class="result__snippet">From DDG</a></div>';
    const [fallbackTool] = createWebTools({
      lookupFn: async () => [{ address: "93.184.216.34" }],
      fetchFn: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(ddgHtml, { status: 200, headers: { "Content-Type": "text/html" } })
      ),
      searchProvider: failingProvider,
    });
    const fbRes = (await fallbackTool!.execute({ query: "hello" })) as {
      success: boolean;
      results: Array<{ title: string; url: string; snippet: string }>;
    };
    expect(fbRes.success).toBe(true);
    expect(fbRes.results[0]?.title).toBe("Fallback Hit");
  });
});
