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

export interface AgentDependencies {
  llm: LLMProvider;
  registry: ToolRegistry;
  queue: LaneQueue;
  contextBuilder?: ContextBuilder;
  transcript: TranscriptService;
  auditlog: AuditLogService;
  maxIterations?: number;
  dryRun?: boolean;
}
export interface AgentRunResult {
  success: boolean;
  runId: string;
  message?: string;
  error?: string;
  iterations: number;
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
  constructor(private readonly deps: AgentDependencies) {
    this.maxIterations = deps.maxIterations ?? 10;
    this.dryRun = deps.dryRun ?? false;
  }
  async runTurn(
    sessionId: string,
    userText: string,
    allowedTools?: Set<string>
  ): Promise<AgentRunResult> {
    return this.deps.queue.enqueue(`session:${sessionId}`, async () => {
      const runId = `run_${crypto.randomUUID().slice(0, 8)}`;
      const messages = await this.deps.transcript.read(sessionId);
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
      const repeatDetector = new RepeatDetector(3);
      const observe = async (
        callId: string,
        observation: unknown,
        untrusted = false,
      ): Promise<void> => {
        const safeObs = redactSecrets(observation);
        const toolMsg: TranscriptMessage = {
          sessionId,
          runId,
          role: "tool",
          toolCallId: callId,
          trust: untrusted ? "untrusted" : "trusted",
          content: JSON.stringify(safeObs),
        }
        messages.push(toolMsg);
        await this.deps.transcript.append(sessionId, toolMsg);

      };
      for (let i = 0; i < this.maxIterations; i++) {
        const iteration = i + 1;
        let response: LLMResponse;
        try {
          const promptMessages = this.deps.contextBuilder
            ? await this.deps.contextBuilder.buildMessages(sessionId, userText, messages)
            : messages;

          response = await this.deps.llm.generateResponse({
            messages: promptMessages,
            tools: this.deps.registry.toDefinitions(allowedTools),
          });
                }
        catch (err: unknown) {
        console.error("[AgentLoop] LLM call failed:", redactSecrets(err));
        return {
          success: false,
          runId,
          error: "LLM_UNAVAILABLE",
          iterations: iteration,
        };
      }
        await this.deps.auditlog.append({
          event: "llm_response",
          sessionId,
          runId,
          metadata: { iteration, usage: response.usage },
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

          return {
            success: true,
            runId,
            message: response.content,
            iterations: iteration,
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
          if (!tool || (allowedTools && !allowedTools.has(call.name))) {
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
            return { success: false, runId, error: "REPEATED_TOOL_LOOP", iterations: iteration };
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
          try {
            const result = await executeWithTimeout(
              () => tool.execute(parsed.data),
              tool.timeoutMs
            );
            await this.deps.auditlog.append({
              event: "tool_completed",
              sessionId,
              runId,
              tool: tool.name,
              arguments: parsed.data,
              result: JSON.stringify(redactSecrets(result)),
              durationMs: Date.now() - startedAt,
            });
            await observe(call.id, result, Boolean(tool.returnUntrustedContent));
          } catch (err: unknown) {
            const code = err instanceof AppError ? err.code : "TOOL_EXECUTION_FAILED";
            await this.deps.auditlog.append({
              event: "tool_failed",
              sessionId,
              runId,
              tool: tool.name,
              arguments: parsed.data,
              error: code,
              durationMs: Date.now() - startedAt,
            });
            await observe(call.id, { success: false, error: code });
          }
        }
      }




      return {
        success: false,
        runId,
        error: "MAX_ITERATIONS_REACHED",
        iterations: this.maxIterations,
      };
    });
  }
}   