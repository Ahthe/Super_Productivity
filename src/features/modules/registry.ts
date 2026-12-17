import { isValidDurationMinutes } from "../focus/types";
import { tags } from "../goals/model";
import { parseTasks } from "../goals/parse";

export const registry: Record<
  "heatmap" | "dashboard" | "calendar" | "progress" | "gym" | "pomodoro" | "rain" | "ambience" | "deepwork",
  { name: string; aliases: string[]; ephemeral?: boolean; acceptsMinutes?: boolean }
> = {
  heatmap: { name: "Heatmap", aliases: ["activity"] },
  dashboard: { name: "Dashboard", aliases: ["stats"] },
  calendar: { name: "Calendar", aliases: ["agenda"] },
  progress: { name: "Goal progress", aliases: ["goal"] },
  gym: { name: "Gym & Calories", aliases: ["fitness", "calories", "workout", "weight"] },
  pomodoro: { name: "Pomodoro", aliases: ["focus", "timer"], ephemeral: true },
  rain: { name: "Rain", aliases: [], ephemeral: true },
  ambience: { name: "Ambience", aliases: ["sound", "sounds", "noise"], ephemeral: true },
  deepwork: { name: "Deep Work", aliases: ["dw"], ephemeral: true, acceptsMinutes: true },
};
export type Kind = keyof typeof registry;
export type Module = {
  id: string;
  at: number;
  kind: Kind;
  categoryId?: string;
  goalId?: string;
  pinned?: boolean;
  collapsed?: boolean;
  period?: "weekly" | "monthly";
  argMinutes?: number;
};

/**
 * Matches slash commands at the start of a line (optionally indented), plus an optional
 * whole-minute argument for commands that accept one (e.g. `/deepwork 90`).
 * Strictly preserves literal `/ ` (slash + space), paths, ordinary Markdown, and code fences.
 */
export function slashMatch(prefix: string, suffix: string) {
  if (suffix) return null;
  const start = prefix.lastIndexOf("\n") + 1;
  const line = prefix.slice(start);
  const match = /^([ \t]*)\/([a-z]*)([ \t]+(\d*))?$/i.exec(line);
  if (!match) return null;

  const query = match[2].toLowerCase();
  const hasArgSpace = Boolean(match[3]);
  const rawArg = match[4] ?? "";

  // Preserve literal `/ ` (slash followed by space with no command text).
  if (hasArgSpace && !query) return null;

  let argMinutes: number | undefined;
  if (rawArg.length > 0) {
    if (rawArg.length > 3) return null;
    const parsed = Number.parseInt(rawArg, 10);
    if (!isValidDurationMinutes(parsed)) return null;
    argMinutes = parsed;
  }

  const from = start + match[1].length;
  // Resolve fences and indentation exactly as the task system does.
  const task = parseTasks(`${prefix.slice(0, from)}- [ ] context`, tags()).at(-1);
  if (task?.from !== start) return null;
  const { categoryId, goalId } = task;

  const kinds = (Object.keys(registry) as Kind[]).filter((k) => {
    if (hasArgSpace && !registry[k].acceptsMinutes) return false;
    return [k, ...registry[k].aliases].some((alias) =>
      hasArgSpace ? alias === query : alias.startsWith(query),
    );
  });

  return kinds.length ? { from, categoryId, goalId, kinds, index: 0, argMinutes } : null;
}
