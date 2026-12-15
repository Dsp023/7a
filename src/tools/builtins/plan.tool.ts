import { z } from "zod";
import { Tool, ToolExecutionContext } from "../tool.interface.js";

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

/**
 * Per-session structured planning tool enabling multi-step ReAct task tracking across turns.
 */
export function createPlanTool(): Tool {
  const plansBySession = new Map<string, SessionPlan>();

  return {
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

      if (parsed.action === "get") {
        const plan = plansBySession.get(sessionId);
        return plan
          ? { success: true, plan }
          : { success: true, plan: null, message: "No active plan in this session." };
      }

      if (parsed.action === "set") {
        if (!parsed.steps || parsed.steps.length === 0) {
          return { success: false, error: "Action 'set' requires non-empty 'steps' array." };
        }
        const plan: SessionPlan = {
          goal: parsed.goal ?? "Multi-step task",
          steps: parsed.steps.map((title, idx) => ({
            index: idx,
            title,
            status: idx === 0 ? "in_progress" : "pending",
          })),
          updatedAt: new Date().toISOString(),
        };
        plansBySession.set(sessionId, plan);
        return { success: true, plan };
      }

      const plan = plansBySession.get(sessionId);
      if (!plan) {
        return { success: false, error: "No active plan to update; call action='set' first." };
      }
      if (parsed.stepIndex === undefined || !parsed.status) {
        return { success: false, error: "Action 'update' requires 'stepIndex' and 'status'." };
      }
      const step = plan.steps[parsed.stepIndex];
      if (!step) {
        return { success: false, error: `Invalid stepIndex ${parsed.stepIndex}.` };
      }
      step.status = parsed.status;
      if (parsed.note !== undefined) {
        step.note = parsed.note;
      }
      plan.updatedAt = new Date().toISOString();
      return { success: true, plan };
    },
  };
}
