import { getDefaultStore } from "jotai";
import type { Document } from "../../utils/atoms/multi-document";
import { goalsAtom } from "../goals/model";
import { timeRange } from "../calendar/schedule";
import { DAY } from "../calendar/timeline";

function formatShortTime(minutes: number, suffix = true): string {
  const hour = Math.floor((minutes % DAY) / 60);
  return (
    String(hour % 12 || 12) +
    ":" +
    String(minutes % 60).padStart(2, "0") +
    (suffix ? (hour >= 12 ? " PM" : " AM") : "")
  );
}

/**
 * Formats raw markdown paper text into clean human-readable preview text for
 * page cards and search results without ever mutating the underlying Markdown.
 */
export function humanPreview(content: string, maxLines = 4, maxChars = 140): string {
  if (!content.trim()) return "";
  const data = getDefaultStore().get(goalsAtom);
  const names = new Map(
    [...data.categories, ...data.goals.filter((g) => !g.archived)].map((g) => [g.alias.toLowerCase(), g.name]),
  );

  const out: string[] = [];
  let inFence = false;
  for (const rawLine of content.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    let text = trimmed;
    const taskMatch = text.match(/^[-*]\s+\[([ xX])\]\s*(.*)$/);
    let prefix = "";
    if (taskMatch) {
      prefix = taskMatch[1].toLowerCase() === "x" ? "✓ " : "○ ";
      text = taskMatch[2];
    } else if (/^#{1,6}\s+/.test(text)) {
      text = text.replace(/^#{1,6}\s+/, "");
    }

    // Replace trailing recognized #tag with display name
    const tagMatch = text.match(/(?:^|\s)#(\S+)$/);
    if (tagMatch) {
      const resolved = names.get(tagMatch[1].toLowerCase());
      if (resolved) {
        text = (text.slice(0, tagMatch.index).trimEnd() + (tagMatch.index ? " · " : "") + resolved).trim();
      }
    }

    // Format recognized @time syntax cleanly
    const parsedTime = timeRange(taskMatch ? text : "Time " + text);
    if (parsedTime && (taskMatch || parsedTime.title === "Time")) {
      const formatted =
        formatShortTime(parsedTime.start, Math.floor(parsedTime.start / 720) !== Math.floor(parsedTime.end / 720)) +
        "–" +
        formatShortTime(parsedTime.end);
      text = taskMatch ? `${parsedTime.title} · ${formatted}`.trim() : formatted;
    }

    const lineOut = (prefix + text).trim();
    if (lineOut) out.push(lineOut);
    if (out.length >= maxLines) break;
  }

  const joined = out.join("\n");
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1).trimEnd()}…` : joined;
}

export function dockIndices(pinned: boolean[], active: number): number[] {
  const fixed: number[] = [];
  const others: number[] = [];
  pinned.forEach((pin, i) => {
    if (pin && fixed.length < 4) fixed.push(i);
    else others.push(i);
  });
  const slots = 5 - fixed.length;
  const start = Math.max(0, others.indexOf(active) - slots + 1);
  return [...fixed, ...others.slice(start, start + slots)];
}

export function dateKey(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function dayLabel(key: string): string {
  const date = new Date(key + "T12:00:00");
  if (dateKey(date) !== key) return key;
  return date.toLocaleDateString(undefined, { dateStyle: "full" });
}

export function pageTitle(page: Document) {
  return page.dateKey
    ? dayLabel(page.dateKey)
    : page.title || page.content.trim().split("\n")[0]?.slice(0, 72) || "Untitled";
}

export const pageCommands = {
  dashboard: "Dashboard",
  calendar: "Calendar",
  goals: "Manage goals",
  fitness: "Gym & Calories",
  unfinished: "Review unfinished",
  new: "New page",
  browse: "Browse pages",
  today: "Jump to today",
} as const;
export type PageAction = keyof typeof pageCommands;
export type OpenPage = (action: PageAction) => void;
