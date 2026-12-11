import { Tool } from "./tool.interface.js";
import { ToolDefinition } from "../llm/llm.interface.js";
import { z } from "zod";
export class ToolRegistry{
    private readonly tools = new Map<string,Tool>();
    register(tool: Tool): void {
        this.tools.set(tool.name,tool);
    }
    get(name: string):Tool | undefined {
        return this.tools.get(name);
    }
    has(name: string): boolean{
        return this.tools.has(name);
    }
    list(allowedNames?: Set<string>): Tool[]{
        const all = Array.from(this.tools.values());
        if(!allowedNames) return all;
        return all.filter((tool)=>
            allowedNames.has(tool.name));
    }
    toDefinitions(allowedNames?: Set<string>):
    ToolDefinition[] {
        return this.list(allowedNames).map((tool)=>({
            name: tool.name,
            description: tool.description,
            parameters: z.toJSONSchema(tool.schema),
        }));
    }
}
