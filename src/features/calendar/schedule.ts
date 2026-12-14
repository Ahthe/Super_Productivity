import type { Document } from "../../utils/atoms/multi-document";
import type { Block } from "./timeline";

const range =
  /(?:^|\s)@(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*[-–—]\s*@?(\d{1,2})(?::(\d{2}))?\s*(am|pm)|\s+(\d+)\s*([mh]))\s*$/i;
function minutes(hour: string, minute: string | undefined, period: string) {
  const h = Number(hour),
    m = Number(minute ?? 0);
  if (h < 1 || h > 12 || m > 59) return NaN;
  return ((h % 12) + (period.toLowerCase() === "pm" ? 12 : 0)) * 60 + m;
}
export function timeRange(title: string) {
  const m = range.exec(title);
  if (!m) return;
  const start = minutes(m[1], m[2], m[3]);
  const end = m[4] ? minutes(m[4], m[5], m[6]) : start + Number(m[7]) * (m[8].toLowerCase() === "h" ? 60 : 1);
  const finish = m[4] && end < start && end < 720 && start >= 720 ? end + 1440 : end;
  const name = title.slice(0, m.index).trimEnd();
  if (name && finish > start && finish - start <= 1440) return { start, end: finish, title: name };
}
export function scheduledBlocks(pages: Document[]): Block[] {
  const live = new Set(pages.flatMap((p) => p.tasks?.map((t) => t.id) ?? []));
  const retained = pages
    .flatMap((p) => Object.values(p.retainedBlocks ?? {}))
    .filter((b) => !b.taskId || !live.has(b.taskId));
  return retained.concat(
    pages.flatMap((page) =>
      (page.tasks ?? []).flatMap((task) => {
        const times = timeRange(task.title);
        const date = page.scheduleDates?.[task.id] ?? page.dateKey;
        return times && date
          ? [{ ...page.scheduleInstants?.[task.id], ...times, date, taskId: task.id, id: "paper:" + task.id }]
          : [];
      }),
    ),
  );
}
function display(n: number) {
  const hour = Math.floor(n / 60);
  return "@" + (hour % 12 || 12) + ":" + String(n % 60).padStart(2, "0") + (hour < 12 ? "am" : "pm");
}
export function scheduleSuffix(block: Block) {
  return (
    " " +
    display(block.start) +
    (block.end >= 1440 ? " " + (block.end - block.start) + "m" : " - " + display(block.end))
  );
}
