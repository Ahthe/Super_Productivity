import type { Document } from "../../../utils/atoms/multi-document";
export type Candidate = { id: string; page: string; title: string; from: number; label: string };

function stemToken(word: string): string {
  if (word === "running") return "run";
  if (word === "walking") return "walk";
  if (word === "studying") return "study";
  if (word === "reading") return "read";
  if (word === "writing") return "write";
  if (word === "applying") return "apply";
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function tokens(value: string) {
  return (
    value
      .toLowerCase()
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
    .filter((s) => !["my", "the", "a", "as", "task", "please"].includes(s))
    .map(stemToken);
}

function sevenDaysBefore(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  if (!y || !m || !d) return "";
  const dt = new Date(Date.UTC(y, m - 1, d - 7));
  return dt.toISOString().slice(0, 10);
}

function collectCandidates(pages: Document[], activeId: string, today: string, terms: string[]): Candidate[] {
  return pages.flatMap((p) =>
    (p.tasks ?? [])
      .filter((t) => !t.checked && terms.every((w) => tokens(t.title).includes(w)))
      .map((t) => ({
        id: t.id,
        page: p.id,
        title: t.title,
        from: t.from,
        label:
          t.title +
          " (" +
          (p.id === activeId ? "current page" : p.dateKey === today ? "today" : (p.dateKey ?? "recent page")) +
          ", line " +
          p.content.slice(0, t.from).split("\n").length +
          ")",
      })),
  );
}

export function choices(docs: Document[], activeId: string, today: string, query: string) {
  const terms = tokens(query);
  if (!terms.length) return [];
  // Priority 1: Active page and today's page (exact priority preserved)
  const primaryPages = docs.filter((p) => !p.trashedAt && (p.id === activeId || p.dateKey === today));
  const primary = collectCandidates(primaryPages, activeId, today, terms);
  if (primary.length > 0) return primary;

  // Priority 2: Fallback to recent overdue dated pages (last 7 days) so users can check off overdue tasks by voice
  const cutoff = sevenDaysBefore(today);
  const recentOverduePages = docs
    .filter(
      (p) =>
        !p.trashedAt &&
        p.id !== activeId &&
        Boolean(p.dateKey) &&
        (p.dateKey as string) < today &&
        (!cutoff || (p.dateKey as string) >= cutoff),
    )
    .sort((a, b) => (b.dateKey ?? "").localeCompare(a.dateKey ?? ""));
  return collectCandidates(recentOverduePages, activeId, today, terms);
}
export function clarify(list: Candidate[]) {
  if (!list.length) return "I couldn’t find that open task on this page or today’s page. Nothing was checked off.";
  return (
    "Which one did you finish? " +
    list
      .slice(0, 5)
      .map((c, i) => i + 1 + ". " + c.label)
      .join(". ") +
    (list.length > 5 ? ". There are more matches. Please use the full title." : ". Say the number or title.")
  );
}
export function pick(list: Candidate[], text: string) {
  const value = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "");
  const number = value.match(
    /^(?:the |option |number )?(1|2|3|4|5|one|two|three|four|five|first|second|third|fourth|fifth)(?: one| please)?$/,
  )?.[1];
  if (number)
    return (
      list[Number(number) - 1] ??
      list[["one", "two", "three", "four", "five", "first", "second", "third", "fourth", "fifth"].indexOf(number) % 5]
    );
  const exact = list.filter((c) => tokens(c.title).join(" ") === tokens(value).join(" "));
  return exact.length === 1 ? exact[0] : undefined;
}
export function completionQuery(text: string, fallback: string) {
  const phrase = text
    .trim()
    .match(
      /^(?:(?:hey )?mew[, ]+)?(?:please )?(?:mark|check off|tick off|complete|cross off|i finished|i completed|i(?: am|.m) done with)\s+(.+?)(?:\s+(?:as )?(?:done|completed?|finished))?[.!?]*$/i,
    )?.[1];
  return phrase && !/\band\b/i.test(phrase) ? phrase : fallback;
}
