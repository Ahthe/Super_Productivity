import { composeCoachPrompt, inferEdgeIntent, isMewIntent, type MewIntent } from "./prompts/compose.ts";
import { InputValidationError } from "./schema.ts";

export { composeCoachPrompt, inferEdgeIntent, isMewIntent, type MewIntent };

export type ParsedAssistantContext = {
  json: string;
  raw: Record<string, unknown>;
  intent: MewIntent | null;
  hasSources: boolean;
  allowedAliases: string[] | null;
};

function extractAllowedAliases(obj: Record<string, unknown>): string[] | null {
  const aliases = new Set<string>();
  let sawAliasList = false;

  if (Array.isArray(obj.categories)) {
    sawAliasList = true;
    for (const c of obj.categories) {
      if (c && typeof c === "object" && typeof (c as { alias?: unknown }).alias === "string") {
        const a = (c as { alias: string }).alias.trim();
        if (a) aliases.add(a);
      }
    }
  }
  if (Array.isArray(obj.goals)) {
    sawAliasList = true;
    for (const g of obj.goals) {
      if (g && typeof g === "object" && typeof (g as { alias?: unknown }).alias === "string") {
        const a = (g as { alias: string }).alias.trim();
        if (a) aliases.add(a);
      }
    }
  }
  if (Array.isArray(obj.goalAliases)) {
    sawAliasList = true;
    for (const a of obj.goalAliases) {
      if (typeof a === "string" && a.trim()) aliases.add(a.trim());
    }
  }
  return sawAliasList ? [...aliases] : null;
}

export function readAssistantContext(raw: unknown): ParsedAssistantContext | null {
  const context = (raw as Record<string, unknown>).assistant;
  if (context === undefined) return null;
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    throw new InputValidationError("INVALID_INPUT", 400, "Invalid assistant context.");
  }
  const json = JSON.stringify(context);
  if (json.length > 22000) {
    throw new InputValidationError("INVALID_INPUT", 400, "Invalid assistant context.");
  }
  const obj = context as Record<string, unknown>;
  const intent = isMewIntent(obj.intent) ? obj.intent : null;
  const hasSources = Array.isArray(obj.sources) && obj.sources.length > 0;
  const allowedAliases = extractAllowedAliases(obj);
  return { json, raw: obj, intent, hasSources, allowedAliases };
}

export function readContext(raw: unknown): string | null {
  return readAssistantContext(raw)?.json ?? null;
}

export const coach = composeCoachPrompt("coaching", { hasSources: true, includeMemory: true });
