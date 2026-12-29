import crypto from "node:crypto";
import { AppError } from "../errors/app-error.js";
import { LLMProvider, LLMResponse } from "../llm/llm.interface.js";
import { LaneQueue } from "../queue/lane-queue.js";
import { redactSecrets } from "../security/redact.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { TranscriptMessage, TranscriptService } from "../workspace/transcript.js";
import { RepeatDetector } from "./repeat-detector.js";
import { ContextBuilder } from "./context-builder.js";
import { KillSwitch } from "../security/kill-switch.js";
import { PermissionPolicy } from "../security/permissions.js";
import { QuotaGuard } from "../workspace/budget.js";
import { CompactionService } from "./compaction.js";
import { createNoopLogger, Logger } from "../observability/logger.js";

function wrapUntrusted(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return `<untrusted_content>\n${serialized}\n</untrusted_content>`;
}

function summarizeToolArgs(args: unknown): string | undefined {
  const safe = redactSecrets(args);
  if (!safe || typeof safe !== "object" || Array.isArray(safe)) return undefined;
  const rec = safe as Record<string, unknown>;
  for (const key of ["path", "query", "url", "command", "name", "action", "text"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      const compact = val.replace(/\s+/g, " ").trim();
      return compact.length > 48 ? `${compact.slice(0, 45)}...` : compact;
    }
  }
  return undefined;
}

export type AgentEvent =
  | { type: "turn_started"; sessionId: string; runId: string }
  | {
      type: "llm_usage";
      sessionId: string;
      runId: string;
      iteration: number;
      inputTokens: number;
      outputTokens: number;
    }
  | { type: "tool_started"; sessionId: string; runId: string; tool: string; summary?: string | undefined }
  | {
      type: "tool_completed";
      sessionId: string;
      runId: string;
      tool: string;
      durationMs: number;
      summary?: string | undefined;
    }
  | {
      type: "tool_failed";
      sessionId: string;
      runId: string;
      tool: string;
      error: string;
      durationMs: number;
      summary?: string | undefined;
    }
  | { type: "turn_completed"; sessionId: string; runId: string; iterations: number }
  | { type: "turn_failed"; sessionId: string; runId: string; error: string };

export interface AgentDependencies {
  llm: LLMProvider;
  registry: ToolRegistry;
  queue: LaneQueue;
  contextBuilder?: ContextBuilder;
  transcript: TranscriptService;
  auditlog: AuditLogService;
  killSwitch?: KillSwitch;
  permissions?: PermissionPolicy;
  quota?: QuotaGuard;
  compaction?: CompactionService;
  logger?: Logger;
  modelName?: string;
  maxIterations?: number;
  dryRun?: boolean;
}
export interface AgentRunResult {
  success: boolean;
  runId: string;
  message?: string;
  error?: string;
  iterations: number;
  untrustedContentSeen?: boolean;
}
export async function executeWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new AppError(`Tools timed out after ${timeoutMs}ms`,
        408, "TOOL_TIMEOUT"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export class AgentLoop {
  private readonly maxIterations: number;
  private readonly dryRun: boolean;
  private readonly logger: Logger;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  constructor(private readonly deps: AgentDependencies) {
    this.maxIterations = deps.maxIterations ?? 25;
    this.dryRun = deps.dryRun ?? false;
    this.logger = deps.logger ?? createNoopLogger();
  }

  addEventListener(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never allow telemetry listeners to break agent execution
      }
    }
  }
  async runTurn(
    sessionId: string,
    userText: string,
    allowedTools?: Set<string>,
    depth = 0
  ): Promise<AgentRunResult> {
    return this.deps.queue.enqueue(`session:${sessionId}`, async () => {
      const turnController = this.deps.killSwitch?.startTurn(sessionId);
      try {
      const runId = `run_${crypto.randomUUID().slice(0, 8)}`;
      let messages = await this.deps.transcript.read(sessionId);
      const userMsg: TranscriptMessage = {
        sessionId,
        runId,
        role: "user",
        content: userText,
        trust: "trusted",
      };
      messages.push(userMsg);
      await this.deps.transcript.append(sessionId, userMsg);
      await this.deps.auditlog.append({
        event: "agent_started",
        sessionId,
        runId,
      });
      this.emit({ type: "turn_started", sessionId, runId });
      const repeatDetector = new RepeatDetector(3);
      let untrustedContentSeen = false;
      let activeAllowedTools = allowedTools ? new Set(allowedTools) : undefined;
      const observe = async (
        callId: string,
        observation: unknown,
        untrusted = false,
      ): Promise<void> => {
        const safeObs = redactSecrets(observation);
        const content = untrusted
          ? wrapUntrusted(safeObs)
          : JSON.stringify(safeObs);
        const toolMsg: TranscriptMessage = {
          sessionId,
          runId,
          role: "tool",
          toolCallId: callId,
          trust: untrusted ? "untrusted" : "trusted",
          content,
        }
        messages.push(toolMsg);
        await this.deps.transcript.append(sessionId, toolMsg);

      };
      for (let i = 0; i < this.maxIterations; i++) {
        const iteration = i + 1;

        if (this.deps.killSwitch?.isActive(sessionId)) {
          await this.deps.auditlog.append({
            event: "kill_switch_triggered",
            sessionId,
            runId,
            metadata: { iteration },
          });
          this.emit({ type: "turn_failed", sessionId, runId, error: "STOPPED_BY_KILL_SWITCH" });
          return {
            success: false,
            runId,
            error: "STOPPED_BY_KILL_SWITCH",
            iterations: iteration,
          };
        }

        if (this.deps.quota?.isDailyExceeded()) {
          this.emit({ type: "turn_failed", sessionId, runId, error: "QUOTA_EXCEEDED" });
          return {
            success: false,
            runId,
            error: "QUOTA_EXCEEDED",
            iterations: iteration,
          };
        }

        if (this.deps.compaction) {
          messages = await this.deps.compaction.maybeFlush(sessionId, messages);
        }

        let response: LLMResponse;
        try {
          const promptMessages = this.deps.contextBuilder
            ? await this.deps.contextBuilder.buildMessages(sessionId, userText, messages)
            : messages;

          response = await this.deps.llm.generateResponse({
            messages: promptMessages,
            tools: this.deps.registry.toDefinitions(activeAllowedTools),
          });
        } catch (err: unknown) {
          this.logger.error("LLM call failed", { sessionId, runId, err });
          this.emit({ type: "turn_failed", sessionId, runId, error: "LLM_UNAVAILABLE" });
          return {
            success: false,
            runId,
            error: "LLM_UNAVAILABLE",
            iterations: iteration,
          };
        }
        await this.deps.quota?.record({
          sessionId,
          runId,
          provider: this.deps.llm.name,
          model: this.deps.modelName ?? this.deps.llm.name,
          usage: response.usage,
        });

        await this.deps.auditlog.append({
          event: "llm_response",
          sessionId,
          runId,
          metadata: { iteration, usage: response.usage },
        });
        this.emit({
          type: "llm_usage",
          sessionId,
          runId,
          iteration,
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
        });

        if (response.type === "final") {
          const assistantMsg: TranscriptMessage = {
            sessionId,
            runId,
            role: "assistant",
            content: response.content,
            trust: "trusted",
          };
          messages.push(assistantMsg);
          await this.deps.transcript.append(sessionId, assistantMsg);

          await this.deps.auditlog.append({
            event: "agent_completed",
            sessionId,
            runId,
            metadata: { iterations: iteration },
          });
          this.emit({ type: "turn_completed", sessionId, runId, iterations: iteration });

          return {
            success: true,
            runId,
            message: response.content,
            iterations: iteration,
            untrustedContentSeen,
          };
        }
        const assistantCallMsg: TranscriptMessage = {
          sessionId,
          runId,
          role: "assistant",
          content: response.content ?? "",
          toolCalls: response.calls,
          trust: "trusted",
        };
        messages.push(assistantCallMsg);
        await this.deps.transcript.append(sessionId, assistantCallMsg);

        for (const call of response.calls) {
          const tool = this.deps.registry.get(call.name);
          if (!tool || (activeAllowedTools && !activeAllowedTools.has(call.name))) {
            await observe(call.id, { success: false, error: `Unknown or disallowed tool: ${call.name}` });
            continue;
          }

          const parsed = tool.schema.safeParse(call.arguments);
          if (!parsed.success) {
            await observe(call.id, { success: false, error: "INVALID_ARGUMENTS" });
            continue;
          }

          if (repeatDetector.record(call.name, parsed.data)) {
            await observe(call.id, { success: false, error: "REPEATED_TOOL_LOOP" });
            this.emit({ type: "turn_failed", sessionId, runId, error: "REPEATED_TOOL_LOOP" });
            return { success: false, runId, error: "REPEATED_TOOL_LOOP", iterations: iteration };
          }

          if (this.deps.permissions) {
            try {
              await this.deps.permissions.check(tool, parsed.data, {
                sessionId,
                untrustedContentSeen,
              });
            } catch (err: unknown) {
              const code = err instanceof AppError ? err.code : "ACTION_CANCELLED";
              await this.deps.auditlog.append({
                event: "confirmation_denied_or_blocked",
                sessionId,
                runId,
                tool: tool.name,
                arguments: parsed.data,
                error: code,
              });
              await observe(call.id, { success: false, error: code });
              continue;
            }
          }

          if (this.dryRun) {
            await this.deps.auditlog.append({
              event: "tool_dry_run",
              sessionId,
              runId,
              tool: tool.name,
              arguments: parsed.data,
            });
            await observe(call.id, { success: true, dryRun: true });
            continue;
          }

          const startedAt = Date.now();
          const argSummary = summarizeToolArgs(parsed.data);
          this.emit({
            type: "tool_started",
            sessionId,
            runId,
            tool: tool.name,
            ...(argSummary ? { summary: argSummary } : {}),
          });
          try {
            const result = await executeWithTimeout(
              () =>
                tool.execute(parsed.data, {
                  sessionId,
                  runId,
                  depth,
                  activeAllowedTools,
                  ...(turnController ? { signal: turnController.signal } : {}),
                }),
              tool.timeoutMs
            );
            const durationMs = Date.now() - startedAt;
            await this.deps.auditlog.append({
              event: "tool_completed",
              sessionId,
              runId,
              tool: tool.name,
              arguments: parsed.data,
              result: JSON.stringify(redactSecrets(result)),
              durationMs,
            });
            this.emit({
              type: "tool_completed",
              sessionId,
              runId,
              tool: tool.name,
              durationMs,
              ...(argSummary ? { summary: argSummary } : {}),
            });
            const resultTainted = Boolean(
              tool.returnUntrustedContent ||
                (result &&
                  typeof result === "object" &&
                  (result as { untrustedContentSeen?: unknown }).untrustedContentSeen === true)
            );
            if (resultTainted) {
              untrustedContentSeen = true;
            }
            // Narrow activeAllowedTools when load_skill succeeds (never escalate permissions)
            if (
              tool.name === "load_skill" &&
              result &&
              typeof result === "object" &&
              Array.isArray((result as { allowedTools?: unknown }).allowedTools)
            ) {
              const skillTools = (result as { allowedTools: string[] }).allowedTools;
              if (activeAllowedTools) {
                activeAllowedTools = new Set(
                  skillTools.filter((name) => activeAllowedTools!.has(name))
                );
              } else {
                const registered = new Set(
                  this.deps.registry.list().map((t) => t.name)
                );
                activeAllowedTools = new Set(
                  skillTools.filter((name) => registered.has(name))
                );
              }
            }
            await observe(call.id, result, resultTainted);
          } catch (err: unknown) {
            const code = err instanceof AppError ? err.code : "TOOL_EXECUTION_FAILED";
            const durationMs = Date.now() - startedAt;
            await this.deps.auditlog.append({
              event: "tool_failed",
              sessionId,
              runId,
              tool: tool.name,
              arguments: parsed.data,
              error: code,
              durationMs,
            });
            this.emit({
              type: "tool_failed",
              sessionId,
              runId,
              tool: tool.name,
              error: code,
              durationMs,
              ...(argSummary ? { summary: argSummary } : {}),
            });
            await observe(call.id, { success: false, error: code });
          }
        }
      }

      this.emit({ type: "turn_failed", sessionId, runId, error: "MAX_ITERATIONS_REACHED" });
      return {
        success: false,
        runId,
        error: "MAX_ITERATIONS_REACHED",
        iterations: this.maxIterations,
      };
      } finally {
        this.deps.killSwitch?.endTurn(sessionId);
      }
    });
  }
}