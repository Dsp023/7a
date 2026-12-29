import crypto from "node:crypto";
import { AppError } from "../errors/app-error.js";
import { KillSwitch } from "../security/kill-switch.js";
import { redactSecrets } from "../security/redact.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { AgentRunResult } from "./agent-loop.js";

export interface SpawnSubAgentParams {
  parentSessionId: string;
  parentDepth: number;
  parentAllowedTools?: Set<string> | undefined;
  parentTainted?: boolean | undefined;
  task: string;
  requestedTools?: string[] | undefined;
}

export interface SubAgentResult {
  success: boolean;
  subSessionId: string;
  summary: string;
  untrustedContentSeen: boolean;
  error?: string | undefined;
}

export interface ChildRunnerOptions {
  parentTainted?: boolean | undefined;
}

export type ChildRunner = (
  childSessionId: string,
  task: string,
  allowedTools: Set<string>,
  depth: number,
  options?: ChildRunnerOptions
) => Promise<AgentRunResult>;

/**
 * Orchestrates isolated child sub-agent sessions with strict depth=1 limit,
 * max 2 concurrent children per parent, shrinking permissions, and taint propagation.
 */
export class SubAgentManager {
  private readonly activeByParent = new Map<string, number>();
  private readonly maxConcurrentPerParent: number;
  private readonly maxSummaryChars: number;

  constructor(
    private readonly deps: {
      runChild: ChildRunner;
      allToolNames: () => string[];
      auditlog: AuditLogService;
      killSwitch?: KillSwitch;
      maxConcurrentPerParent?: number;
      maxSummaryChars?: number;
    }
  ) {
    this.maxConcurrentPerParent = deps.maxConcurrentPerParent ?? 2;
    this.maxSummaryChars = deps.maxSummaryChars ?? 2_000;
  }

  getActiveCount(parentSessionId: string): number {
    return this.activeByParent.get(parentSessionId) ?? 0;
  }

  async spawn(params: SpawnSubAgentParams): Promise<SubAgentResult> {
    // 1. Enforce depth limit 1
    if (params.parentDepth >= 1) {
      throw new AppError(
        "Sub-agents cannot spawn further sub-agents (max depth = 1).",
        403,
        "PERMISSION_DENIED"
      );
    }

    // 2. Enforce concurrency cap per parent
    const currentActive = this.getActiveCount(params.parentSessionId);
    if (currentActive >= this.maxConcurrentPerParent) {
      throw new AppError(
        `Max concurrent sub-agents (${this.maxConcurrentPerParent}) reached for session '${params.parentSessionId}'.`,
        429,
        "QUEUE_FULL"
      );
    }

    // 3. Compute strictly shrinking child tool allowlist (never includes sessions_spawn)
    const parentPool = params.parentAllowedTools
      ? new Set(params.parentAllowedTools)
      : new Set(this.deps.allToolNames());
    parentPool.delete("sessions_spawn");

    const childTools = params.requestedTools
      ? new Set(params.requestedTools.filter((t) => parentPool.has(t)))
      : parentPool;

    const subId = crypto.randomUUID().slice(0, 6);
    const subSessionId = `${params.parentSessionId}.sub_${subId}`;
    const parentTainted = Boolean(params.parentTainted);

    this.activeByParent.set(params.parentSessionId, currentActive + 1);
    this.deps.killSwitch?.registerParent(subSessionId, params.parentSessionId);

    await this.deps.auditlog.append({
      event: "subagent_spawned",
      sessionId: params.parentSessionId,
      metadata: {
        subSessionId,
        depth: params.parentDepth + 1,
        allowedTools: Array.from(childTools),
        parentTainted,
      },
    });

    try {
      const childResult = await this.deps.runChild(
        subSessionId,
        params.task,
        childTools,
        params.parentDepth + 1,
        { parentTainted }
      );

      const rawSummary = childResult.message ?? childResult.error ?? "";
      const redactedSummary = String(redactSecrets(rawSummary)).slice(
        0,
        this.maxSummaryChars
      );

      return {
        success: childResult.success,
        subSessionId,
        summary: redactedSummary,
        untrustedContentSeen: Boolean(parentTainted || childResult.untrustedContentSeen),
        ...(childResult.error !== undefined ? { error: childResult.error } : {}),
      };
    } finally {
      this.deps.killSwitch?.unregisterChild(subSessionId);
      const remaining = (this.activeByParent.get(params.parentSessionId) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeByParent.delete(params.parentSessionId);
      } else {
        this.activeByParent.set(params.parentSessionId, remaining);
      }
    }
  }
}
