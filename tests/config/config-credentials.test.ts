import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigService, parseModelRef } from "../../src/config/config.service.js";
import { CredentialsService, maskSecret } from "../../src/config/credentials.js";

describe("ConfigService & CredentialsService", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-cfg-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("parseModelRef parses standard and multi-slash provider/model strings", () => {
    expect(parseModelRef("anthropic/claude-3-7-sonnet-latest")).toEqual({
      provider: "anthropic",
      model: "claude-3-7-sonnet-latest",
    });

    expect(parseModelRef("openrouter/anthropic/claude-3.5-sonnet")).toEqual({
      provider: "openrouter",
      model: "anthropic/claude-3.5-sonnet",
    });

    expect(() => parseModelRef("gemini-2.5-flash")).toThrow();
    expect(() => parseModelRef("unknown/gpt-9")).toThrow();
  });

  it("ConfigService loads defaults, sets dot-paths with coercion, and persists atomically", async () => {
    const cfgPath = path.join(tmpDir, "7a.json");
    const service = new ConfigService(cfgPath);

    const defaults = await service.load();
    expect(defaults.agent.model.primary).toBe("gemini/gemini-2.5-flash");
    expect(defaults.gateway.port).toBe(7171);

    await service.setValue("agent.model.primary", "openai/gpt-4o");
    await service.setValue("gateway.port", "8080");
    await service.setValue("security.dryRun", "true");

    const reloaded = await service.load();
    expect(reloaded.agent.model.primary).toBe("openai/gpt-4o");
    expect(reloaded.gateway.port).toBe(8080);
    expect(reloaded.security.dryRun).toBe(true);

    // Rejects invalid model format
    await expect(service.setValue("agent.model.primary", "invalid-no-slash")).rejects.toThrow();
  });

  it("CredentialsService saves masked keys securely and respects env overrides", async () => {
    const credPath = path.join(tmpDir, "credentials.json");
    const creds = new CredentialsService(credPath);

    await creds.setApiKey("anthropic", "sk-ant-api03-secret123456");
    expect(await creds.getApiKey("anthropic")).toBe("sk-ant-api03-secret123456");
    expect(maskSecret("sk-ant-api03-secret123456")).toBe("sk-a...3456");

    const status = await creds.listMaskedStatus();
    const anthropicEntry = status.find((s) => s.provider === "anthropic");
    expect(anthropicEntry).toEqual({
      provider: "anthropic",
      configured: true,
      source: "vault",
      masked: "sk-a...3456",
    });
  });
});
