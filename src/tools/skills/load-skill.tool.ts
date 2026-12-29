import { z } from "zod";
import { SkillLoader } from "../../skills/skill-loader.js";
import { Tool } from "../tool.interface.js";

const loadSkillSchema = z.object({
  name: z.string().min(1),
});

export function createLoadSkillTool(skillLoader: SkillLoader): Tool {
  return {
    name: "load_skill",
    description:
      "Load full step-by-step instructions and allowedTools for an approved workspace skill.",
    schema: loadSkillSchema,
    permission: "LOW",
    timeoutMs: 3_000,
    idempotent: true,

    async execute(args: unknown) {
      const parsed = loadSkillSchema.parse(args);
      const skill = await skillLoader.loadSkill(parsed.name);
      return {
        success: true,
        name: skill.name,
        description: skill.description,
        allowedTools: skill.allowedTools,
        allowedToolsNarrowing: skill.allowedTools,
        instructions: skill.body,
      };
    },
  };
}
