import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  isSafeUrl,
  renderSafeMarkdown,
  renderSafeToolOutput,
} from "../../src/ui/sanitize.js";

describe("Web UI XSS sanitization", () => {
  it("escapes HTML special characters in plain text", () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;"
    );
  });

  it("allows only safe URL schemes", () => {
    expect(isSafeUrl("https://example.com/docs")).toBe(true);
    expect(isSafeUrl("http://127.0.0.1:18789/health")).toBe(true);
    expect(isSafeUrl("/api/status")).toBe(true);
    expect(isSafeUrl("#section")).toBe(true);
    expect(isSafeUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeUrl("JaVaScRiPt:alert(1)")).toBe(false);
    expect(isSafeUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeUrl("vbscript:msgbox(1)")).toBe(false);
  });

  it("neutralizes script tags, inline handlers, and unsafe markdown links", () => {
    const payload = [
      `<script>alert(1)</script>`,
      `<img src=x onerror="alert(2)">`,
      `<svg onload=alert(3)>`,
      `[click me](javascript:alert(4))`,
      `[data link](data:text/html;base64,PHNjcmlwdD4=)`,
      `[safe link](https://example.com)`,
    ].join("\n\n");

    const html = renderSafeMarkdown(payload);

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<svg");
    expect(html).not.toMatch(/<[^>]*onerror\s*=/i);
    expect(html).not.toMatch(/<[^>]*onload\s*=/i);
    expect(html).not.toMatch(/href\s*=\s*["']?javascript:/i);
    expect(html).not.toMatch(/href\s*=\s*["']?data:/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(2)&quot;&gt;");
    expect(html).toContain("click me (blocked link)");
    expect(html).not.toContain("click me (blocked link))");
    expect(html).toContain(`href="https://example.com"`);
    expect(html).toContain(`rel="noopener noreferrer"`);
  });

  it("renders fenced code blocks, inline code, headings, and lists safely", () => {
    const md = [
      "## Status",
      "",
      "- Ready with `ok`",
      "",
      "```ts",
      "const x = '<img onerror=alert(1)>';",
      "```",
    ].join("\n");

    const html = renderSafeMarkdown(md);
    expect(html).toContain("<h2>Status</h2>");
    expect(html).toContain("<ul>");
    expect(html).toContain("<code>ok</code>");
    expect(html).toContain("<pre><code>");
    expect(html).toContain("&lt;img onerror=alert(1)&gt;");
  });

  it("escapes untrusted tool output payloads completely", () => {
    const output = renderSafeToolOutput({
      stdout: "<script>evil()</script>",
      nested: "<img src=x onerror=alert(1)>",
    });
    expect(output).not.toContain("<script>");
    expect(output).not.toContain("<img");
    expect(output).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(output).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
