import { z } from "zod";
import { Tool } from "../tool.interface.js";
const  getTimeSchema = z.object({});

export const get_current_time: Tool = {
name: "get_current_time",
description: "Get the current system date and time in ISO and local formats.",
schema: getTimeSchema,
permission: "LOW",
timeoutMs:2_000,
idempotent: true,
 
async execute(){
    const now = new Date();
    return {
        success: true,
        iso: now.toISOString(),
        timestamp: now.getTime(),
    };
},
};
