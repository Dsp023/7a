import { z } from "zod";
import { StringValidation } from "zod/v3";
export type PermissionLevel = "LOW" | "MEDIUM" | "HIGH" | " BLOCKED";
export interface Tool {
    readonly name : string;
    readonly description: string;
    readonly schema: z.ZodType;
    readonly permission: PermissionLevel;
    readonly timeoutMs: number;
    readonly idempotent: boolean;
    readonly returnUntrustedContent?: boolean;
    readonly writesmemory?: boolean;
    execute(args: unknown): Promise<unknown>;
}