import { z } from "zod";
import { AppError  } from "../errors/app-error.js";
export const AuthFrameSchema = z.object({
  type: z.literal("auth"),
  token: z.string().min(1),
});

export const MessageFrameSchema = z.object({
  type: z.literal("message"),
  sessionId: z.string().min(1),
  text: z.string().min(1),
});

export const ConfirmFrameSchema = z.object({
  type: z.literal("confirm"),
  confirmationId: z.string().min(1),
  approved: z.boolean(),
});

export const StopFrameSchema = z.object({
  type: z.literal("stop"),
  sessionId: z.string().min(1).optional(),
});

export const HistoryFrameSchema = z.object({
  type: z.literal("history"),
  sessionId: z.string().min(1),
  limit: z.number().int().positive().max(200).optional(),
});

export const ToolsListFrameSchema = z.object({
  type: z.literal("tools_list"),
});
export const ClientFrameSchema = z.discriminatedUnion("type",
    [
        AuthFrameSchema,
        MessageFrameSchema,
        ConfirmFrameSchema,
        StopFrameSchema,
        HistoryFrameSchema,
        ToolsListFrameSchema,
        
    ]);
export type ClientFrame = z.infer<typeof ClientFrameSchema>;
export type ServerFrame = 
| {type:"auth_ok"}
| {type:"auth_error";message:string}
| {type: "queued";sessionId:string;position:number}
| {type:"assistant_final";sessionId:string;runId:string;text:string}
| {
    type:"tool_event";
    sessionId:string;
    tool:string;
    status:"started"|"completed" | "failed";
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
    tools: Array<{ name: string; permission: string; description: string }>;
}
| {
    type: "history_result";
    sessionId: string;
    messages: Array<{ role: string; content: string; ts?: string | undefined }>;
}
| {type:"error";code:string;message:string};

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
