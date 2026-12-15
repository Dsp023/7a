import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrapWorkspace } from "../../src/bootstrap.js";
import {
  CliRuntimeContext,
  createCliContext,
  migrateLegacyEnvIfNeeded,
  runConfigCommand,
  runDoctorCommand,
  runModelsCommand,
  runOnboardCommand,
} from "../../src/cli/commands.js";

describe("OpenClaw / Hermes Terminal CLI Commands", () => {
  let tmpDir: string;
  let ctx: CliRuntimeContext;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-cli-cmd-"));
    const paths = await bootstrapWorkspace(tmpDir);
    ctx = createCliContext(paths);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("onboard --baseline initializes ~/.7a/7a.json cleanly", async () => {
    const out = await runOnboardCommand(ctx, ["--baseline"]);
    expect(out).toContain("Baseline 7A config written");
    expect(await ctx.configService.exists()).toBe(true);
  });

  it("models set / list and config set / get manage multi-provider settings cleanly", async () => {
    await runOnboardCommand(ctx, ["--baseline"]);

    const setRes = await runModelsCommand(ctx, ["set", "anthropic/claude-3-7-sonnet-latest"]);
    expect(setRes).toContain("Primary model set to anthropic/claude-3-7-sonnet-latest");

    await runModelsCommand(ctx, ["fallbacks", "openai/gpt-4o", "ollama/llama3.2"]);

    await ctx.credentials.setApiKey("anthropic", "sk-ant-demo-9999");
    const listOut = await runModelsCommand(ctx, ["list"]);
    expect(listOut).toContain("Primary model:   anthropic/claude-3-7-sonnet-latest");
    expect(listOut).toContain("openai/gpt-4o, ollama/llama3.2");
    expect(listOut).toContain("sk-a...9999");
    expect(listOut).not.toContain("sk-ant-demo-9999");

    await runConfigCommand(ctx, ["set", "gateway.port", "8181"]);
    const cfgJson = JSON.parse(await runConfigCommand(ctx, ["get"]));
    expect(cfgJson.gateway.port).toBe(8181);
  });

  it("doctor diagnoses healthy mock config and flags missing API keys", async () => {
    await runModelsCommand(ctx, ["set", "mock/mock-v1"]);
    const okDoc = await runDoctorCommand(ctx);
    expect(okDoc.healthy).toBe(true);
    expect(okDoc.report).toContain("Gateway token: present");

    await runModelsCommand(ctx, ["set", "openai/gpt-4o"]);
    const missingKeyDoc = await runDoctorCommand(ctx);
    expect(missingKeyDoc.healthy).toBe(false);
    expect(missingKeyDoc.report).toContain("missing API key");
  });

  it("migrates legacy .env values into 7a.json and credentials.json on first run", async () => {
    const migrated = await migrateLegacyEnvIfNeeded(ctx, {
      LLM_PROVIDER: "gemini",
      LLM_MODEL: "gemini-2.5-flash",
      LLM_API_KEY: "AIzaMigratedKey1234",
      GATEWAY_PORT: 7272,
      MONTHLY_BUDGET_INR: 200,
      DRY_RUN: false,
    });

    expect(migrated.agent.model.primary).toBe("gemini/gemini-2.5-flash");
    expect(migrated.gateway.port).toBe(7272);
    expect(migrated.budget.monthlyBudgetInr).toBe(200);
    expect(await ctx.credentials.getApiKey("gemini")).toBe("AIzaMigratedKey1234");
  });
});
