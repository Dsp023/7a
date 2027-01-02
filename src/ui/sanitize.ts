/**
 * Pure, browser- and Node-compatible HTML escaping and safe Markdown rendering.
 * Neutralizes raw HTML, inline event handlers, and non-allowlisted URL schemes
 * before any markup is produced.
 */

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(input: string): string {
  return String(input).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

export function isSafeUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) {
    return !trimmed.startsWith("//");
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function renderInlineMarkdown(escapedLine: string): string {
  const codeSpans: string[] = [];
  let text = escapedLine.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Links: match already-escaped label/url (including balanced parens) and allowlist schemes strictly.
  text = text.replace(/\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/g, (_match, label: string, rawHref: string) => {
    const unescapedHref = rawHref
      .replace(/&amp;/g, "&")
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"');
    if (!isSafeUrl(unescapedHref)) {
      return `${label} (blocked link)`;
    }
    return `<a href="${escapeHtml(unescapedHref)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");

  return text.replace(/\u0000CODE(\d+)\u0000/g, (_match, idxStr: string) => {
    return codeSpans[Number(idxStr)] ?? "";
  });
}

/**
 * Converts untrusted Markdown into strictly escaped HTML safe for rendering
 * in the local Web UI. All raw HTML tags are escaped before formatting.
 */
export function renderSafeMarkdown(markdown: string): string {
  const normalized = String(markdown ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];

  let inCodeBlock = false;
  let codeLines: string[] = [];
  let inList = false;

  const closeList = (): void => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^```/);
    if (fenceMatch) {
      closeList();
      if (inCodeBlock) {
        out.push(`<pre><code>${codeLines.join("\n")}</code></pre>`);
        codeLines = [];
        inCodeBlock = false;
      } else {
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      codeLines.push(escapeHtml(line));
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      closeList();
      const level = headingMatch[1]!.length;
      out.push(`<h${level}>${renderInlineMarkdown(escapeHtml(headingMatch[2]!))}</h${level}>`);
      continue;
    }

    const listMatch = trimmed.match(/^[-*]\s+(.*)$/);
    if (listMatch) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${renderInlineMarkdown(escapeHtml(listMatch[1]!))}</li>`);
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      closeList();
      out.push(`<blockquote>${renderInlineMarkdown(escapeHtml(quoteMatch[1]!))}</blockquote>`);
      continue;
    }

    closeList();
    out.push(`<p>${renderInlineMarkdown(escapeHtml(line))}</p>`);
  }

  if (inCodeBlock) {
    out.push(`<pre><code>${codeLines.join("\n")}</code></pre>`);
  }
  closeList();

  return out.join("\n");
}

/**
 * Formats untrusted tool output payloads as HTML-escaped preformatted text.
 */
export function renderSafeToolOutput(value: unknown): string {
  let serialized: string;
  if (typeof value === "string") {
    serialized = value;
  } else {
    try {
      serialized = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      serialized = String(value);
    }
  }
  return escapeHtml(serialized);
}
