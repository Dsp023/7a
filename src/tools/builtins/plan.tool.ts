import fs from "node:fs/promises";
import { z } from "zod";
import { Tool, ToolExecutionContext } from "../tool.interface.js";
import { atomicWrite } from "../../workspace/memory-file.js";

export const MAX_PLAN_STEPS = 25;
export const MAX_STEP_TITLE_CHARS = 200;
export const MAX_GOAL_CHARS = 300;

const stepStatusSchema = z.enum(["pending", "in_progress", "done", "failed"]);

const managePlanSchema = z.object({
  action: z.enum(["set", "update", "get"]),
  goal: z.string().min(1).optional(),
  steps: z.array(z.string().min(1)).optional(),
  stepIndex: z.number().int().nonnegative().optional(),
  status: stepStatusSchema.optional(),
  note: z.string().optional(),
});

export interface PlanStep {
  index: number;
  title: string;
  status: z.infer<typeof stepStatusSchema>;
  note?: string;
}

export interface SessionPlan {
  goal: string;
  steps: PlanStep[];
  updatedAt: string;
}

export interface PlanToolOptions {
  storagePath?: string | undefined;
}

function clonePlan(plan: SessionPlan): SessionPlan {
  return {
    goal: plan.goal,
    updatedAt: plan.updatedAt,
    steps: plan.steps.map((step) => ({ ...step })),
  };
}

export interface PlanManager {
  tool: Tool;
  getPlan(sessionId: string): Promise<SessionPlan | null>;
}

/**
 * Per-session structured planning manager enabling multi-step ReAct task tracking
 * across turns with optional atomic disk persistence and read-only inspection.
 */
export function createPlanManager(options?: PlanToolOptions): PlanManager {
  const plansBySession = new Map<string, SessionPlan>();
  const storagePath = options?.storagePath;
  let loaded = storagePath === undefined;
  let writeChain: Promise<void> = Promise.resolve();

  const ensureLoaded = async (): Promise<void> => {
    if (loaded || !storagePath) return;
    loaded = true;
    try {
      const raw = await fs.readFile(storagePath, "utf-8");
      const parsed = JSON.parse(raw) as Record<string, SessionPlan>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [sid, plan] of Object.entries(parsed)) {
          if (plan && Array.isArray(plan.steps) && typeof plan.goal === "string") {
            plansBySession.set(sid, clonePlan(plan));
          }
        }
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      // Corrupted persisted plan file starts clean
    }
  };

  const persist = async (): Promise<void> => {
    if (!storagePath) return;
    const snapshot: Record<string, SessionPlan> = {};
    for (const [sid, plan] of plansBySession.entries()) {
      snapshot[sid] = clonePlan(plan);
    }
    const payload = JSON.stringify(snapshot, null, 2);
    const next = writeChain.then(
      () => atomicWrite(storagePath, payload),
      () => atomicWrite(storagePath, payload)
    );
    writeChain = next.catch(() => undefined);
    await next;
  };

  const tool: Tool = {
    name: "manage_plan",
    description:
      "Create, update, or inspect a structured multi-step execution plan for complex tasks in the current session.",
    schema: managePlanSchema,
    permission: "LOW",
    timeoutMs: 2_000,
    idempotent: false,

    async execute(args: unknown, ctx?: ToolExecutionContext) {
      const parsed = managePlanSchema.parse(args);
      const sessionId = ctx?.sessionId ?? "default";
      await ensureLoaded();

      if (parsed.action === "get") {
        const plan = plansBySession.get(sessionId);
        return plan
          ? { success: true, plan: clonePlan(plan) }
          : { success: true, plan: null, message: "No active plan in this session." };
      }

      if (parsed.action === "set") {
        if (!parsed.steps || parsed.steps.length === 0) {
          return { success: false, error: "Action 'set' requires non-empty 'steps' array." };
        }
        if (parsed.steps.length > MAX_PLAN_STEPS) {
          return {
            success: false,
            error: `Plan exceeds maximum of ${MAX_PLAN_STEPS} steps.`,
          };
        }
        const goal = parsed.goal ?? "Multi-step task";
        if (goal.length > MAX_GOAL_CHARS) {
          return {
            success: false,
            error: `Plan goal exceeds maximum of ${MAX_GOAL_CHARS} characters.`,
          };
        }
        const overlongStep = parsed.steps.find((title) => title.length > MAX_STEP_TITLE_CHARS);
        if (overlongStep !== undefined) {
          return {
            success: false,
            error: `Plan step title exceeds maximum of ${MAX_STEP_TITLE_CHARS} characters.`,
          };
        }
        const plan: SessionPlan = {
          goal,
          steps: parsed.steps.map((title, idx) => ({
            index: idx,
            title,
            status: idx === 0 ? "in_progress" : "pending",
          })),
          updatedAt: new Date().toISOString(),
        };
        plansBySession.set(sessionId, plan);
        await persist();
        return { success: true, plan: clonePlan(plan) };
      }

      const existing = plansBySession.get(sessionId);
      if (!existing) {
        return { success: false, error: "No active plan to update; call action='set' first." };
      }
      if (parsed.stepIndex === undefined || !parsed.status) {
        return { success: false, error: "Action 'update' requires 'stepIndex' and 'status'." };
      }
      if (!existing.steps[parsed.stepIndex]) {
        return { success: false, error: `Invalid stepIndex ${parsed.stepIndex}.` };
      }

      const updated: SessionPlan = {
        goal: existing.goal,
        updatedAt: new Date().toISOString(),
        steps: existing.steps.map((step, idx) => {
          if (idx !== parsed.stepIndex) {
            return { ...step };
          }
          return {
            ...step,
            status: parsed.status!,
            ...(parsed.note !== undefined ? { note: parsed.note } : {}),
          };
        }),
      };
      plansBySession.set(sessionId, updated);
      await persist();
      return { success: true, plan: clonePlan(updated) };
    },
  };

  return {
    tool,
    async getPlan(sessionId: string): Promise<SessionPlan | null> {
      await ensureLoaded();
      const plan = plansBySession.get(sessionId);
      return plan ? clonePlan(plan) : null;
    },
  };
}

export function createPlanTool(options?: PlanToolOptions): Tool {
  return createPlanManager(options).tool;
}
