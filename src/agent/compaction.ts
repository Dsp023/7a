import { LLMProvider } from "../llm/llm.interface.js";
import { redactSecrets } from "../security/redact.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { AddFactInput, MemoryFileService } from "../workspace/memory-file.js";
import { SqliteIndexService } from "../workspace/sqlite-index.js";
import { TranscriptMessage, TranscriptService } from "../workspace/transcript.js";

export function estimateTokens(messages: TranscriptMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content ?? "").length;
    if (m.toolCalls) {
      chars += JSON.stringify(m.toolCalls).length;
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Selects the oldest segment of messages (~targetTokens) aligned strictly to turn
 * boundaries so an assistant toolCalls message is NEVER split from its tool results.
 * Leaves at least the most recent message untouched.
 */
export function selectOldestTurnAlignedSegment(
  messages: TranscriptMessage[],
  targetTokens: number
): TranscriptMessage[] {
  if (messages.length <= 1) return [];

  const units: TranscriptMessage[][] = [];
  let idx = 0;

  while (idx < messages.length) {
    const current = messages[idx]!;
    const unit: TranscriptMessage[] = [current];
    idx += 1;

    if (current.role === "assistant" && current.toolCalls && current.toolCalls.length > 0) {
      while (idx < messages.length && messages[idx]!.role === "tool") {
        unit.push(messages[idx]!);
        idx += 1;
      }
    }
    units.push(unit);
  }

  // Keep at least the newest unit in active context
  if (units.length <= 1) return [];

  const selected: TranscriptMessage[] = [];
  let tokenSum = 0;

  for (let u = 0; u < units.length - 1; u++) {
    const unit = units[u]!;
    selected.push(...unit);
    tokenSum += estimateTokens(unit);
    if (tokenSum >= targetTokens) break;
  }

  return selected;
}

export interface CompactionDependencies {
  llm: LLMProvider;
  memoryFile: MemoryFileService;
  sqliteIndex?: SqliteIndexService;
  transcript: TranscriptService;
  auditlog: AuditLogService;
  contextLimitTokens?: number;
}

interface ParsedCompactionOutput {
  facts: AddFactInput[];
  summary: string;
}

function parseCompactionResponse(rawContent: string): ParsedCompactionOutput {
  const cleaned = rawContent
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");

  try {
    const parsed = JSON.parse(cleaned) as {
      facts?: Array<{ text?: unknown; category?: unknown; importance?: unknown }>;
      summary?: unknown;
    };
    const facts: AddFactInput[] = Array.isArray(parsed.facts)
      ? parsed.facts
          .filter((f) => typeof f?.text === "string" && f.text.trim().length > 0)
          .map((f) => ({
            text: String(f.text).trim(),
            category: typeof f.category === "string" ? f.category : "general",
            importance: typeof f.importance === "number" ? f.importance : 6,
            source: "compaction" as const,
          }))
      : [];
    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : cleaned.slice(0, 600);
    return { facts, summary };
  } catch {
    return { facts: [], summary: rawContent.trim().slice(0, 600) };
  }
}

/**
 * Extracts durable facts before trimming old turns in RAM when context exceeds 70%.
 * Tainted segments quarantine candidate facts into MEMORY.pending.md instead of MEMORY.md.
 */
export class CompactionService {
  private readonly contextLimitTokens: number;

  constructor(private readonly deps: CompactionDependencies) {
    this.contextLimitTokens = deps.contextLimitTokens ?? 8_000;
  }

  async maybeFlush(
    sessionId: string,
    messages: TranscriptMessage[]
  ): Promise<TranscriptMessage[]> {
    if (estimateTokens(messages) < this.contextLimitTokens * 0.7) {
      return messages;
    }

    const segment = selectOldestTurnAlignedSegment(
      messages,
      this.contextLimitTokens * 0.3
    );
    if (segment.length === 0) return messages;

    const safeSegment = redactSecrets(segment) as TranscriptMessage[];
    const tainted = segment.some((m) => m.trust === "untrusted");

    let output: ParsedCompactionOutput = {
      facts: [],
      summary: `Compacted ${segment.length} earlier messages.`,
    };

    try {
      const res = await this.deps.llm.generateResponse({
        messages: [
          {
            sessionId,
            role: "system",
            trust: "trusted",
            content:
              'Extract durable user facts and summarize the segment. Reply strictly as JSON: {"facts":[{"text":"...","category":"general","importance":6}],"summary":"..."}',
          },
          {
            sessionId,
            role: "user",
            trust: tainted ? "untrusted" : "trusted",
            content: JSON.stringify(safeSegment),
          },
        ],
      });

      if (res.content) {
        output = parseCompactionResponse(res.content);
      }

      if (output.facts.length > 0) {
        if (tainted) {
          await this.deps.memoryFile.appendPending(output.facts);
        } else {
          for (const fact of output.facts) {
            const saved = await this.deps.memoryFile.addFact(fact);
            this.deps.sqliteIndex?.upsertFact(saved, "MEMORY.md");
          }
        }
      }
    } catch {
      // Fall back to safe truncation summary even if extraction fails
    }

    await this.deps.auditlog.append({
      event: "compaction_flushed",
      sessionId,
      metadata: {
        compactedMessages: segment.length,
        extractedFacts: output.facts.length,
        quarantined: tainted,
      },
    });

    const summaryMsg: TranscriptMessage = {
      sessionId,
      role: "system",
      trust: tainted ? "untrusted" : "trusted",
      content: `[Prior context summary]: ${output.summary}`,
    };

    await this.deps.transcript.append(sessionId, summaryMsg);

    return [summaryMsg, ...messages.slice(segment.length)];
  }
}
