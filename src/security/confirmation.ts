import crypto from "node:crypto";
import { redactSecrets } from "./redact.js";
import { Tool } from "../tools/tool.interface.js";

export interface ConfirmationPrompt {
  confirmationId: string;
  sessionId: string;
  tool: string;
  args: unknown;
  expiresAt: string;
}

export type ConfirmationEmitter = (prompt: ConfirmationPrompt) => void;

interface PendingConfirmation {
  sessionId: string;
  toolName: string;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

/**
 * Coordinates interactive user approval prompts over deferred Promises with
 * automatic expiration so paused session lanes never deadlock.
 */
export class ConfirmationService {
  private readonly pending = new Map<string, PendingConfirmation>();
  private readonly timeoutMs: number;
  private emitter: ConfirmationEmitter | undefined;

  constructor(options: { timeoutMs?: number; onPrompt?: ConfirmationEmitter } = {}) {
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.emitter = options.onPrompt;
  }

  setEmitter(emitter: ConfirmationEmitter): void {
    this.emitter = emitter;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  getSessionId(confirmationId: string): string | undefined {
    return this.pending.get(confirmationId)?.sessionId;
  }

  getToolName(confirmationId: string): string | undefined {
    return this.pending.get(confirmationId)?.toolName;
  }

  request(sessionId: string, tool: Tool, args: unknown): Promise<boolean> {
    if (!this.emitter) {
      return Promise.resolve(false);
    }

    const confirmationId = `conf_${crypto.randomUUID().slice(0, 8)}`;
    const expiresAt = new Date(Date.now() + this.timeoutMs).toISOString();
    const safeArgs = redactSecrets(args);

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(confirmationId)) {
          resolve(false);
        }
      }, this.timeoutMs);

      this.pending.set(confirmationId, { sessionId, toolName: tool.name, resolve, timer });

      this.emitter!({
        confirmationId,
        sessionId,
        tool: tool.name,
        args: safeArgs,
        expiresAt,
      });
    });
  }

  resolve(confirmationId: string, approved: boolean, expectedSessionId?: string): boolean {
    const entry = this.pending.get(confirmationId);
    if (!entry) return false;
    if (expectedSessionId !== undefined && entry.sessionId !== expectedSessionId) {
      return false;
    }

    clearTimeout(entry.timer);
    this.pending.delete(confirmationId);
    entry.resolve(approved);
    return true;
  }

  cancelAll(): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve(false);
      this.pending.delete(id);
    }
  }
}
