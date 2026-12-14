import { tags } from "../goals/model";
import { parseTasks } from "../goals/parse";

export const registry = {
  heatmap: { name: "Heatmap", aliases: ["activity"] },
  dashboard: { name: "Dashboard", aliases: ["stats"] },
  calendar: { name: "Calendar", aliases: ["agenda"] },
  progress: { name: "Goal progress", aliases: ["goal"] },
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
};
export function slashMatch(prefix: string, suffix: string) {
  if (suffix) return null;
  const start = prefix.lastIndexOf("\n") + 1;
  const match = /^([ \t]*)\/([a-z]*)$/i.exec(prefix.slice(start));
  if (!match) return null;
  const from = start + match[1].length;
  // Resolve fences and indentation exactly as the task system does.
  const task = parseTasks(prefix.slice(0, from) + "- [ ] context", tags()).at(-1);
  if (task?.from !== start) return null;
  const { categoryId, goalId } = task;
  const query = match[2].toLowerCase();
  const kinds = (Object.keys(registry) as Kind[]).filter((k) =>
    [k, ...registry[k].aliases].some((alias) => alias.startsWith(query)),
  );
  return kinds.length ? { from, categoryId, goalId, kinds, index: 0 } : null;
}
