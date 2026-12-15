import { z } from "zod";

export const envSchema  = z.object({
    NODE_ENV :z.enum(["development","production","test"]).default("development"),
    GATEWAY_PORT : z.coerce.number().default(7171),
    WORKSPACE_DIR:z.string().min(1).default("~/.7a/workspace"),
    LLM_PROVIDER:z.enum(["mock","gemini","ollama"]).default("mock"),
    MONTHLY_BUDGET_INR:z.coerce.number().nullable().default(null),
    LLM_API_KEY: z.string().trim().optional(),
    LLM_MODEL: z
      .string()
      .transform((v) => v.trim().replace(/^["']|["']$/g, ""))
      .pipe(z.string().min(1))
      .catch("gemini-2.5-flash"),
    DRY_RUN:z.coerce.boolean().default(false)

})

export type Env = z.infer<typeof envSchema>
// Load .env if present (ignore if missing during tests or CI)
try {
  process.loadEnvFile();
} catch {
  // No .env file present; rely on process.env defaults
}
export const env = envSchema.parse(process.env);
