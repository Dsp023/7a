import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../../../src/tools/tool-registry.js";
import { get_current_time } from "../../../src/tools/builtins/get-current-time.tool.js";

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
});