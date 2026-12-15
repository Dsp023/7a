import { describe, expect, it, vi } from "vitest";
import {
  createWebTools,
  isPrivateOrBlockedIp,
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
});
