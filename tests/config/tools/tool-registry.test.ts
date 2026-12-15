import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../../../src/tools/tool-registry.js";
import { get_current_time } from "../../../src/tools/builtins/get-current-time.tool.js";
import { get_system_info } from "../../../src/tools/builtins/get-system-info.tool.js";

describe("ToolRegistry & get_current_time", () => {
  it("registers, retrieves, and filters tools by allowedNames", () => {
    const registry = new ToolRegistry();
    registry.register(get_current_time);

    expect(registry.has("get_current_time")).toBe(true);
    expect(registry.get("get_current_time")).toBe(get_current_time);
    expect(registry.list()).toHaveLength(1);
    expect(registry.list(new Set(["other_tool"]))).toHaveLength(0);
    expect(registry.toDefinitions()[0]?.name).toBe("get_current_time");
  });

  it("executes get_current_time and returns an ISO timestamp", async () => {
    const result = (await get_current_time.execute({})) as {
      success: boolean;
      iso: string;
      timestamp: number;
    };

    expect(result.success).toBe(true);
    expect(typeof result.iso).toBe("string");
    expect(typeof result.timestamp).toBe("number");
  });

  it("executes get_system_info without permission prompts and returns RAM stats", async () => {
    expect(get_system_info.permission).toBe("LOW");
    const info = (await get_system_info.execute({})) as {
      success: boolean;
      memory: { totalGb: number; usedGb: number; freeGb: number; usedPercent: number };
      cpuCount: number;
    };

    expect(info.success).toBe(true);
    expect(info.memory.totalGb).toBeGreaterThan(0);
    expect(info.memory.usedPercent).toBeGreaterThanOrEqual(0);
    expect(info.cpuCount).toBeGreaterThan(0);
  });
});