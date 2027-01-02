import fs from 'node:fs/promises';
import path from 'node:path';
import { createNoopLogger, Logger } from '../observability/logger.js';
import { redactSecrets } from '../security/redact.js';

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';
export type TrustLevel = 'trusted' | 'untrusted';
export type TranscriptRecordType = 'message' | 'compaction_checkpoint';

export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
  thoughtSignature?: string | undefined;
}

export interface TranscriptMessage {
  v?: number;
  seq?: number;
  ts?: string;
  recordType?: TranscriptRecordType | undefined;
  coversUpToSeq?: number | undefined;
  sessionId: string;
  runId?: string | undefined;
  role: MessageRole;
  trust?: TrustLevel;
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export interface AppendCheckpointInput {
  summary: string;
  coversUpToSeq: number;
  trust?: TrustLevel | undefined;
  runId?: string | undefined;
}

export class TranscriptService {
  private readonly logger: Logger;
  private readonly nextSeqBySession = new Map<string, number>();
  private readonly writeChains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly sessionsDir: string,
    logger?: Logger
  ) {
    this.logger = logger ?? createNoopLogger();
  }

  private getSessionPath(sessionId: string): string {
    const safeId = path.basename(sessionId);
    return path.join(this.sessionsDir, `${safeId}.jsonl`);
  }

  private enqueueSessionWrite<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const key = path.basename(sessionId);
    const prev = this.writeChains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.writeChains.set(
      key,
      next.catch(() => undefined)
    );
    return next;
  }

  private async resolveNextSeq(sessionId: string): Promise<number> {
    const key = path.basename(sessionId);
    const cached = this.nextSeqBySession.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const existing = await this.read(sessionId);
    let maxSeq = 0;
    for (const msg of existing) {
      if (typeof msg.seq === 'number' && msg.seq > maxSeq) {
        maxSeq = msg.seq;
      }
    }
    const seeded = maxSeq > 0 ? maxSeq + 1 : existing.length + 1;
    this.nextSeqBySession.set(key, seeded);
    return seeded;
  }

  async append(sessionId: string, message: TranscriptMessage): Promise<TranscriptMessage> {
    return this.enqueueSessionWrite(sessionId, async () => {
      await fs.mkdir(this.sessionsDir, { recursive: true, mode: 0o700 });

      const seq = await this.resolveNextSeq(sessionId);
      const entry: TranscriptMessage = {
        ...message,
        v: 1,
        seq,
        recordType: message.recordType ?? 'message',
        sessionId,
        ts: message.ts ?? new Date().toISOString(),
        trust: message.trust ?? 'trusted',
      };

      const safeEntry = redactSecrets(entry) as TranscriptMessage;
      const line = JSON.stringify(safeEntry) + '\n';

      await fs.appendFile(this.getSessionPath(sessionId), line, {
        encoding: 'utf-8',
        mode: 0o600,
      });

      this.nextSeqBySession.set(path.basename(sessionId), seq + 1);
      return safeEntry;
    });
  }

  async appendCheckpoint(
    sessionId: string,
    params: AppendCheckpointInput
  ): Promise<TranscriptMessage> {
    return this.append(sessionId, {
      sessionId,
      role: 'system',
      recordType: 'compaction_checkpoint',
      coversUpToSeq: params.coversUpToSeq,
      trust: params.trust ?? 'trusted',
      ...(params.runId !== undefined ? { runId: params.runId } : {}),
      content: `[Prior context summary]: ${params.summary}`,
    });
  }

  async read(sessionId: string): Promise<TranscriptMessage[]> {
    let rawContent: string;

    try {
      rawContent = await fs.readFile(this.getSessionPath(sessionId), 'utf-8');
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }

    const lines = rawContent.split('\n');
    const messages: TranscriptMessage[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line) {
        continue;
      }

      try {
        const parsed = JSON.parse(line) as TranscriptMessage;
        messages.push(parsed);
      } catch {
        this.logger.warn('Skipping malformed JSONL line in transcript', {
          sessionId,
          lineNumber: i + 1,
        });
      }
    }

    return messages;
  }

  async readActiveWindow(sessionId: string): Promise<TranscriptMessage[]> {
    const all = await this.read(sessionId);
    let checkpointIdx = -1;
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i]?.recordType === 'compaction_checkpoint') {
        checkpointIdx = i;
        break;
      }
    }

    if (checkpointIdx === -1) {
      return all;
    }

    const checkpoint = all[checkpointIdx]!;
    const after = all.slice(checkpointIdx + 1).filter((msg) => {
      if (
        typeof checkpoint.coversUpToSeq === 'number' &&
        typeof msg.seq === 'number'
      ) {
        return msg.seq > checkpoint.coversUpToSeq;
      }
      return true;
    });

    return [checkpoint, ...after];
  }
}
