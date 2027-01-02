import { z } from "zod";
import { AppError } from "../errors/app-error.js";

export const MAX_MESSAGE_TEXT_LENGTH = 32_768;

export const SessionIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const RequestIdSchema = z.string().min(1).max(64).optional();

export const AuthFrameSchema = z.object({
  type: z.literal("auth"),
  token: z.string().min(1),
});

export const MessageFrameSchema = z.object({
  type: z.literal("message"),
  sessionId: SessionIdSchema,
  text: z.string().min(1).max(MAX_MESSAGE_TEXT_LENGTH),
});

export const ConfirmFrameSchema = z.object({
  type: z.literal("confirm"),
  confirmationId: z.string().min(1),
  approved: z.boolean(),
  scope: z.enum(["once", "session"]).optional(),
  sessionId: SessionIdSchema.optional(),
});

export const StopFrameSchema = z.object({
  type: z.literal("stop"),
  sessionId: SessionIdSchema.optional(),
});

export const HistoryFrameSchema = z.object({
  type: z.literal("history"),
  sessionId: SessionIdSchema,
  limit: z.number().int().positive().max(200).optional(),
});

export const ToolsListFrameSchema = z.object({
  type: z.literal("tools_list"),
  requestId: RequestIdSchema,
});

export const SessionsListFrameSchema = z.object({
  type: z.literal("sessions_list"),
  requestId: RequestIdSchema,
});

export const SkillsListFrameSchema = z.object({
  type: z.literal("skills_list"),
  requestId: RequestIdSchema,
});

export const CompactFrameSchema = z.object({
  type: z.literal("compact"),
  sessionId: SessionIdSchema,
  requestId: RequestIdSchema,
});

export const StatusFrameSchema = z.object({
  type: z.literal("status"),
  requestId: RequestIdSchema,
});

export const PendingListFrameSchema = z.object({
  type: z.literal("pending_list"),
  requestId: RequestIdSchema,
});

export const PendingApproveFrameSchema = z.object({
  type: z.literal("pending_approve"),
  id: z.string().min(1).max(128),
  requestId: RequestIdSchema,
});

export const PendingRejectFrameSchema = z.object({
  type: z.literal("pending_reject"),
  id: z.string().min(1).max(128),
  requestId: RequestIdSchema,
});

export const ClientFrameSchema = z.discriminatedUnion("type", [
  AuthFrameSchema,
  MessageFrameSchema,
  ConfirmFrameSchema,
  StopFrameSchema,
  HistoryFrameSchema,
  ToolsListFrameSchema,
  SessionsListFrameSchema,
  SkillsListFrameSchema,
  CompactFrameSchema,
  StatusFrameSchema,
  PendingListFrameSchema,
  PendingApproveFrameSchema,
  PendingRejectFrameSchema,
]);

export type ClientFrame = z.infer<typeof ClientFrameSchema>;

export interface PendingFactSummary {
  id: string;
  text: string;
  category: string;
  source: string;
  importance: number;
  date: string;
}

export interface SessionSummary {
  sessionId: string;
  messageCount: number;
  updatedAt: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  approved: boolean;
}

export type ServerFrame =
  | { type: "auth_ok" }
  | { type: "auth_error"; message: string }
  | { type: "queued"; sessionId: string; position: number }
  | { type: "turn_started"; sessionId: string; runId: string }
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
  | { type: "assistant_final"; sessionId: string; runId: string; text: string }
  | { type: "turn_completed"; sessionId: string; runId: string; iterations: number }
  | { type: "turn_failed"; sessionId: string; runId: string; error: string }
  | {
      type: "tool_event";
      sessionId: string;
      tool: string;
      status: "started" | "completed" | "failed";
      summary?: string;
      durationMs?: number;
    }
  | {
      type: "confirmation_request";
      confirmationId: string;
      sessionId: string;
      tool: string;
      args: unknown;
      expiresAt: string;
    }
  | {
      type: "tools_result";
      requestId?: string | undefined;
      tools: Array<{ name: string; permission: string; description: string }>;
    }
  | {
      type: "sessions_result";
      requestId?: string | undefined;
      sessions: SessionSummary[];
    }
  | {
      type: "skills_result";
      requestId?: string | undefined;
      skills: SkillSummary[];
    }
  | {
      type: "compact_result";
      requestId?: string | undefined;
      sessionId: string;
      compacted: boolean;
      messageCount: number;
      summary?: string | undefined;
    }
  | {
      type: "status_result";
      requestId?: string | undefined;
      status: Record<string, unknown>;
    }
  | {
      type: "history_result";
      sessionId: string;
      messages: Array<{ role: string; content: string; ts?: string | undefined }>;
    }
  | {
      type: "pending_result";
      action: "list" | "approve" | "reject";
      requestId?: string | undefined;
      facts?: PendingFactSummary[] | undefined;
      factId?: string | undefined;
      ok?: boolean | undefined;
    }
  | {
      type: "error";
      code: string;
      message: string;
      sessionId?: string | undefined;
      runId?: string | undefined;
    };

export function parseClientFrame(raw: string): ClientFrame {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new AppError("Invalid JSON frame.", 400, "VALIDATION_ERROR");
  }

  const parsed = ClientFrameSchema.safeParse(json);
  if (!parsed.success) {
    throw new AppError("Invalid WebSocket frame schema.", 400, "VALIDATION_ERROR");
  }

  return parsed.data;
}
