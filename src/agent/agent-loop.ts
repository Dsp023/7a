import crypto from "node:crypto";
import { AppError } from "../errors/app-error.js";
import { LLMError, LLMProvider, LLMResponse } from "../llm/llm.interface.js";
import { LaneQueue } from "../queue/lane-queue.js";
import { redactSecrets } from "../security/redact.js";
import { IToolRegistry } from "../tools/tool-registry.js";
import { formatZodIssues, normalizeToolResult } from "../tools/tool-result.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { TranscriptMessage, TranscriptService, ToolCall } from "../workspace/transcript.js";
import { RepeatDetector } from "./repeat-detector.js";
import { ContextBuilder } from "./context-builder.js";
import { KillSwitch } from "../security/kill-switch.js";
import { PermissionPolicy } from "../security/permissions.js";
import { QuotaGuard } from "../workspace/budget.js";
import { CompactionService } from "./compaction.js";
import { createNoopLogger, Logger } from "../observability/logger.js";
import { Tool } from "../tools/tool.interface.js";

const MAX_PARALLEL_TOOLS = 4;

function wrapUntrusted(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const escaped = serialized.replace(/<\/(\s*untrusted_content\s*>)/gi, "&lt;/$1");
  return `<untrusted_content>\n${escaped}\n</untrusted_content>`;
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

export interface AgentRunOptions {
  parentTainted?: boolean | undefined;
}

interface PreparedToolCall {
  call: ToolCall;
  tool: Tool;
  args: unknown;
  argSummary: string | undefined;
}

type ToolOutcome =
  | {
      kind: "completed";
      item: PreparedToolCall;
      result: unknown;
      durationMs: number;
    }
  | {
      kind: "failed";
      item: PreparedToolCall;
      code: string;
      durationMs: number;
    }
  | {
      kind: "killed";
      item: PreparedToolCall;
    };

export type AgentEvent =
  | { type: "turn_started"; sessionId: string; runId: string }
  | { type: "llm_request"; sessionId: string; runId: string; iteration: number }
  | { type: "assistant_delta"; sessionId: string; runId: string; text: string }
  | {
      type: "llm_usage";
      sessionId: string;
      runId: string;
      iteration: number;
      inputTokens: number;
      outputTokens: number;
      provider?: string | undefined;
      cachedInputTokens?: number | undefined;
    }
  | {
      type: "tool_requested";
      sessionId: string;
      runId: string;
      tool: string;
      callId: string;
      summary?: string | undefined;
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
  | { type: "memory_written"; sessionId: string; runId: string; tool: string }
  | { type: "memory_retrieved"; sessionId: string; runId: string; count: number }
  | { type: "turn_completed"; sessionId: string; runId: string; iterations: number }
  | { type: "turn_failed"; sessionId: string; runId: string; error: string };

export interface AgentDependencies {
  llm: LLMProvider;
  registry: IToolRegistry;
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

  private applyToolNarrowing(
    result: unknown,
    currentAllowed: Set<string> | undefined
  ): Set<string> | undefined {
    if (!result || typeof result !== "object") return currentAllowed;
    const raw = (result as { allowedToolsNarrowing?: unknown }).allowedToolsNarrowing;
    if (!Array.isArray(raw)) return currentAllowed;
    const requested = raw.filter((name): name is string => typeof name === "string");
    if (currentAllowed) {
      return new Set(requested.filter((name) => currentAllowed.has(name)));
    }
    const registered = new Set(this.deps.registry.list().map((t) => t.name));
    return new Set(requested.filter((name) => registered.has(name)));
  }

  private async runToolItem(
    item: PreparedToolCall,
    sessionId: string,
    runId: string,
    depth: number,
    activeAllowedTools: Set<string> | undefined,
    untrustedContentSeen: boolean,
    signal: AbortSignal | undefined
  ): Promise<ToolOutcome> {
    if (this.deps.killSwitch?.isActive(sessionId)) {
      return { kind: "killed", item };
    }
    const startedAt = Date.now();
    this.emit({
      type: "tool_started",
      sessionId,
      runId,
      tool: item.tool.name,
      ...(item.argSummary ? { summary: item.argSummary } : {}),
    });
    try {
      const result = await executeWithTimeout(
        () =>
          item.tool.execute(item.args, {
            sessionId,
            runId,
            depth,
            activeAllowedTools,
            untrustedContentSeen,
            ...(signal ? { signal } : {}),
          }),
        item.tool.timeoutMs
      );
      return {
        kind: "completed",
        item,
        result,
        durationMs: Date.now() - startedAt,
      };
    } catch (err: unknown) {
      const code = err instanceof AppError ? err.code : "TOOL_EXECUTION_FAILED";
      return {
        kind: "failed",
        item,
        code,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  private async runToolBatch(
    batch: PreparedToolCall[],
    sessionId: string,
    runId: string,
    depth: number,
    activeAllowedTools: Set<string> | undefined,
    untrustedContentSeen: boolean,
    signal: AbortSignal | undefined
  ): Promise<ToolOutcome[]> {
    const outcomes = new Array<ToolOutcome>(batch.length);
    let nextIndex = 0;
    const workerCount = Math.min(MAX_PARALLEL_TOOLS, batch.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex;
        if (current >= batch.length) return;
        nextIndex += 1;
        const item = batch[current]!;
        outcomes[current] = await this.runToolItem(
          item,
          sessionId,
          runId,
          depth,
          activeAllowedTools,
          untrustedContentSeen,
          signal
        );
      }
    });
    await Promise.all(workers);
    return outcomes;
  }

  async runTurn(
    sessionId: string,
    userText: string,
    allowedTools?: Set<string>,
    depth = 0,
    options?: AgentRunOptions
  ): Promise<AgentRunResult> {
    return this.deps.queue.enqueue(`session:${sessionId}`, async () => {
      const turnController = this.deps.killSwitch?.startTurn(sessionId);
      try {
        const runId = `run_${crypto.randomUUID().slice(0, 8)}`;
        let messages = await this.deps.transcript.readActiveWindow(sessionId);
        let untrustedContentSeen =
          Boolean(options?.parentTainted) ||
          messages.some((m) => m.trust === "untrusted");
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
        let activeAllowedTools = allowedTools ? new Set(allowedTools) : undefined;
        let turnTokens = 0;

        const observe = async (
          callId: string,
          observation: unknown,
          untrusted = false
        ): Promise<void> => {
          const envelope = normalizeToolResult(observation);
          const content = untrusted
            ? wrapUntrusted(envelope)
            : JSON.stringify(envelope);
          const toolMsg: TranscriptMessage = {
            sessionId,
            runId,
            role: "tool",
            toolCallId: callId,
            trust: untrusted ? "untrusted" : "trusted",
            content,
          };
          messages.push(toolMsg);
          await this.deps.transcript.append(sessionId, toolMsg);
        };

        const abortByKillSwitch = async (iteration: number): Promise<AgentRunResult> => {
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
        };

        const applyOutcome = async (outcome: ToolOutcome): Promise<void> => {
          const { item } = outcome;
          if (outcome.kind === "completed") {
            await this.deps.auditlog.append({
              event: "tool_completed",
              sessionId,
              runId,
              tool: item.tool.name,
              arguments: item.args,
              result: JSON.stringify(redactSecrets(outcome.result)),
              durationMs: outcome.durationMs,
            });
            this.emit({
              type: "tool_completed",
              sessionId,
              runId,
              tool: item.tool.name,
              durationMs: outcome.durationMs,
              ...(item.argSummary ? { summary: item.argSummary } : {}),
            });
            if (item.tool.writesMemory) {
              this.emit({
                type: "memory_written",
                sessionId,
                runId,
                tool: item.tool.name,
              });
            }
            const resultTainted = Boolean(
              item.tool.returnUntrustedContent ||
                (outcome.result &&
                  typeof outcome.result === "object" &&
                  (outcome.result as { untrustedContentSeen?: unknown }).untrustedContentSeen ===
                    true)
            );
            if (resultTainted) {
              untrustedContentSeen = true;
            }
            activeAllowedTools = this.applyToolNarrowing(outcome.result, activeAllowedTools);
            await observe(item.call.id, outcome.result, resultTainted);
          } else if (outcome.kind === "failed") {
            await this.deps.auditlog.append({
              event: "tool_failed",
              sessionId,
              runId,
              tool: item.tool.name,
              arguments: item.args,
              error: outcome.code,
              durationMs: outcome.durationMs,
            });
            this.emit({
              type: "tool_failed",
              sessionId,
              runId,
              tool: item.tool.name,
              error: outcome.code,
              durationMs: outcome.durationMs,
              ...(item.argSummary ? { summary: item.argSummary } : {}),
            });
            await observe(item.call.id, { success: false, error: outcome.code });
          }
        };

        for (let i = 0; i < this.maxIterations; i++) {
          const iteration = i + 1;

          if (this.deps.killSwitch?.isActive(sessionId)) {
            return await abortByKillSwitch(iteration);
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

          const preTurnCheck = this.deps.quota?.isTurnExceeded({
            turnTokens,
            steps: iteration,
          });
          if (preTurnCheck?.exceeded) {
            const reason = preTurnCheck.reason ?? "TURN_STEP_LIMIT_EXCEEDED";
            this.emit({ type: "turn_failed", sessionId, runId, error: reason });
            return {
              success: false,
              runId,
              error: reason,
              iterations: iteration,
            };
          }

          if (this.deps.compaction) {
            messages = await this.deps.compaction.maybeFlush(sessionId, messages, {
              runId,
              ...(turnController ? { signal: turnController.signal } : {}),
            });
          }

          let response: LLMResponse | undefined;
          let compactedForContextError = false;
          for (let llmAttempt = 0; llmAttempt < 2; llmAttempt++) {
            try {
              let promptMessages = messages;
              let staticSystemPrefix: string | undefined;

              if (this.deps.contextBuilder) {
                const parts = await this.deps.contextBuilder.buildPromptParts(
                  sessionId,
                  userText,
                  {
                    ...(activeAllowedTools ? { allowedTools: activeAllowedTools } : {}),
                    onMemoryRetrieved: (items) => {
                      this.emit({
                        type: "memory_retrieved",
                        sessionId,
                        runId,
                        count: items.length,
                      });
                    },
                  }
                );
                staticSystemPrefix = parts.staticPrefix;
                const combinedSystem = parts.dynamicSuffix
                  ? `${parts.staticPrefix}\n\n${parts.dynamicSuffix}`
                  : parts.staticPrefix;
                promptMessages = [
                  {
                    sessionId,
                    role: "system",
                    trust: "trusted",
                    content: combinedSystem,
                  },
                  ...messages,
                ];
              }

              this.emit({ type: "llm_request", sessionId, runId, iteration });
              const llmRequest = {
                messages: promptMessages,
                tools: this.deps.registry.toDefinitions(activeAllowedTools),
                ...(turnController ? { signal: turnController.signal } : {}),
                ...(staticSystemPrefix !== undefined ? { staticSystemPrefix } : {}),
              };
              if (this.deps.llm.generateStream) {
                let streamedResponse: LLMResponse | undefined;
                for await (const chunk of this.deps.llm.generateStream(llmRequest)) {
                  if (chunk.type === "delta" && chunk.text.length > 0) {
                    this.emit({
                      type: "assistant_delta",
                      sessionId,
                      runId,
                      text: chunk.text,
                    });
                  } else if (chunk.type === "done") {
                    streamedResponse = chunk.response;
                  }
                }
                response = streamedResponse;
              } else {
                response = await this.deps.llm.generateResponse(llmRequest);
              }
              break;
            } catch (err: unknown) {
              if (
                err instanceof LLMError &&
                err.kind === "aborted" &&
                this.deps.killSwitch?.isActive(sessionId)
              ) {
                return await abortByKillSwitch(iteration);
              }
              if (
                err instanceof LLMError &&
                err.kind === "context_length" &&
                !compactedForContextError &&
                this.deps.compaction
              ) {
                compactedForContextError = true;
                messages = await this.deps.compaction.maybeFlush(sessionId, messages, {
                  runId,
                  ...(turnController ? { signal: turnController.signal } : {}),
                  force: true,
                });
                continue;
              }
              this.logger.error("LLM call failed", { sessionId, runId, err });
              this.emit({ type: "turn_failed", sessionId, runId, error: "LLM_UNAVAILABLE" });
              return {
                success: false,
                runId,
                error: "LLM_UNAVAILABLE",
                iterations: iteration,
              };
            }
          }

          if (!response) {
            this.emit({ type: "turn_failed", sessionId, runId, error: "LLM_UNAVAILABLE" });
            return {
              success: false,
              runId,
              error: "LLM_UNAVAILABLE",
              iterations: iteration,
            };
          }

          const servedProvider = response.provider ?? this.deps.llm.name;
          const servedModel = response.model ?? this.deps.modelName ?? this.deps.llm.name;

          await this.deps.quota?.record({
            sessionId,
            runId,
            provider: servedProvider,
            model: servedModel,
            usage: response.usage,
          });
          turnTokens += response.usage.inputTokens + response.usage.outputTokens;

          await this.deps.auditlog.append({
            event: "llm_response",
            sessionId,
            runId,
            metadata: {
              iteration,
              usage: response.usage,
              provider: servedProvider,
              model: servedModel,
              ...(response.fallbackFrom !== undefined
                ? { fallbackFrom: response.fallbackFrom }
                : {}),
              ...(response.latencyMs !== undefined ? { latencyMs: response.latencyMs } : {}),
              ...(response.finishReason !== undefined
                ? { finishReason: response.finishReason }
                : {}),
              ...(response.cachedInputTokens !== undefined
                ? { cachedInputTokens: response.cachedInputTokens }
                : {}),
            },
          });
          this.emit({
            type: "llm_usage",
            sessionId,
            runId,
            iteration,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            provider: servedProvider,
            ...(response.cachedInputTokens !== undefined
              ? { cachedInputTokens: response.cachedInputTokens }
              : {}),
          });

          const postTurnCheck = this.deps.quota?.isTurnExceeded({
            turnTokens,
            steps: iteration,
          });
          if (postTurnCheck?.exceeded) {
            const reason = postTurnCheck.reason ?? "TURN_TOKEN_LIMIT_EXCEEDED";
            this.emit({ type: "turn_failed", sessionId, runId, error: reason });
            return {
              success: false,
              runId,
              error: reason,
              iterations: iteration,
            };
          }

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

          let pendingParallel: PreparedToolCall[] = [];
          const flushParallel = async (): Promise<AgentRunResult | null> => {
            if (pendingParallel.length === 0) return null;
            const batch = pendingParallel;
            pendingParallel = [];
            const outcomes = await this.runToolBatch(
              batch,
              sessionId,
              runId,
              depth,
              activeAllowedTools,
              untrustedContentSeen,
              turnController?.signal
            );
            for (const outcome of outcomes) {
              if (outcome.kind === "killed") {
                return await abortByKillSwitch(iteration);
              }
              await applyOutcome(outcome);
            }
            return null;
          };

          for (const call of response.calls) {
            const tool = this.deps.registry.get(call.name);
            if (!tool || (activeAllowedTools && !activeAllowedTools.has(call.name))) {
              const aborted = await flushParallel();
              if (aborted) return aborted;
              if (this.deps.killSwitch?.isActive(sessionId)) {
                return await abortByKillSwitch(iteration);
              }
              await observe(call.id, {
                success: false,
                error: `Unknown or disallowed tool: ${call.name}`,
              });
              continue;
            }

            const parsed = tool.schema.safeParse(call.arguments);
            if (!parsed.success) {
              const aborted = await flushParallel();
              if (aborted) return aborted;
              if (this.deps.killSwitch?.isActive(sessionId)) {
                return await abortByKillSwitch(iteration);
              }
              const issuesText = formatZodIssues(parsed.error)
                .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
                .join("; ");
              await observe(call.id, {
                success: false,
                code: "INVALID_ARGUMENTS",
                error: issuesText ? `INVALID_ARGUMENTS: ${issuesText}` : "INVALID_ARGUMENTS",
              });
              continue;
            }

            const repeat = repeatDetector.inspect(call.name, parsed.data);
            if (repeat.action === "abort") {
              const aborted = await flushParallel();
              if (aborted) return aborted;
              await observe(call.id, { success: false, error: "REPEATED_TOOL_LOOP" });
              this.emit({ type: "turn_failed", sessionId, runId, error: "REPEATED_TOOL_LOOP" });
              return { success: false, runId, error: "REPEATED_TOOL_LOOP", iterations: iteration };
            }
            if (repeat.action === "warn") {
              this.logger.warn("Repeated tool call detected", {
                sessionId,
                runId,
                tool: tool.name,
                reason: repeat.reason,
                count: repeat.count,
              });
            }

            if (this.deps.permissions) {
              const aborted = await flushParallel();
              if (aborted) return aborted;
              if (this.deps.killSwitch?.isActive(sessionId)) {
                return await abortByKillSwitch(iteration);
              }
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
              const aborted = await flushParallel();
              if (aborted) return aborted;
              if (this.deps.killSwitch?.isActive(sessionId)) {
                return await abortByKillSwitch(iteration);
              }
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

            const argSummary = summarizeToolArgs(parsed.data);
            this.emit({
              type: "tool_requested",
              sessionId,
              runId,
              tool: tool.name,
              callId: call.id,
              ...(argSummary ? { summary: argSummary } : {}),
            });

            const item: PreparedToolCall = {
              call,
              tool,
              args: parsed.data,
              argSummary,
            };

            if (tool.idempotent) {
              pendingParallel.push(item);
              continue;
            }

            const aborted = await flushParallel();
            if (aborted) return aborted;
            const outcome = await this.runToolItem(
              item,
              sessionId,
              runId,
              depth,
              activeAllowedTools,
              untrustedContentSeen,
              turnController?.signal
            );
            if (outcome.kind === "killed") {
              return await abortByKillSwitch(iteration);
            }
            await applyOutcome(outcome);
          }

          const abortedAtEnd = await flushParallel();
          if (abortedAtEnd) return abortedAtEnd;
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