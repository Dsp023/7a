import { z } from "zod";
export type PermissionLevel = "LOW" | "MEDIUM" | "HIGH" | "BLOCKED";
export interface ToolExecutionContext {
    readonly sessionId: string;
    readonly runId: string;
    readonly depth: number;
    readonly activeAllowedTools?: Set<string> | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly untrustedContentSeen?: boolean | undefined;
}

export type ToolSource = "builtin" | "skill" | "mcp";

export interface Tool {
    readonly name : string;
    readonly description: string;
    readonly schema: z.ZodType;
    readonly permission: PermissionLevel;
    readonly timeoutMs: number;
    readonly idempotent: boolean;
    readonly source?: ToolSource | undefined;
    readonly returnUntrustedContent?: boolean;
    readonly writesMemory?: boolean;
    execute(args: unknown, context?: ToolExecutionContext): Promise<unknown>;
}