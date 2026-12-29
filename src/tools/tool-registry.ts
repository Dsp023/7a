import { AppError } from "../errors/app-error.js";
import { Tool } from "./tool.interface.js";
import { ToolDefinition } from "../llm/llm.interface.js";
import { z } from "zod";

export interface RegisterToolOptions {
  override?: boolean | undefined;
}

export interface IToolRegistry {
  register(tool: Tool, options?: RegisterToolOptions): void;
  unregister(name: string): boolean;
  setEnabled(name: string, enabled: boolean): boolean;
  isEnabled(name: string): boolean;
  get(name: string): Tool | undefined;
  has(name: string): boolean;
  list(allowedNames?: Set<string>): Tool[];
  toDefinitions(allowedNames?: Set<string>): ToolDefinition[];
}

export class ToolRegistry implements IToolRegistry {
  private readonly tools = new Map<string, Tool>();
  private readonly disabled = new Set<string>();
  private readonly schemaCache = new Map<string, unknown>();

  register(tool: Tool, options?: RegisterToolOptions): void {
    if (this.tools.has(tool.name) && !options?.override) {
      throw new AppError(
        `Tool '${tool.name}' is already registered.`,
        409,
        "VALIDATION_ERROR"
      );
    }
    this.tools.set(tool.name, tool);
    this.disabled.delete(tool.name);
    this.schemaCache.set(tool.name, z.toJSONSchema(tool.schema));
  }

  unregister(name: string): boolean {
    const removed = this.tools.delete(name);
    this.disabled.delete(name);
    this.schemaCache.delete(name);
    return removed;
  }

  setEnabled(name: string, enabled: boolean): boolean {
    if (!this.tools.has(name)) {
      return false;
    }
    if (enabled) {
      this.disabled.delete(name);
    } else {
      this.disabled.add(name);
    }
    return true;
  }

  isEnabled(name: string): boolean {
    return this.tools.has(name) && !this.disabled.has(name);
  }

  get(name: string): Tool | undefined {
    if (this.disabled.has(name)) {
      return undefined;
    }
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(allowedNames?: Set<string>): Tool[] {
    const enabled = Array.from(this.tools.values()).filter(
      (tool) => !this.disabled.has(tool.name)
    );
    if (!allowedNames) return enabled;
    return enabled.filter((tool) => allowedNames.has(tool.name));
  }

  toDefinitions(allowedNames?: Set<string>): ToolDefinition[] {
    return this.list(allowedNames).map((tool) => {
      let parameters = this.schemaCache.get(tool.name);
      if (parameters === undefined) {
        parameters = z.toJSONSchema(tool.schema);
        this.schemaCache.set(tool.name, parameters);
      }
      return {
        name: tool.name,
        description: tool.description,
        parameters,
      };
    });
  }
}
